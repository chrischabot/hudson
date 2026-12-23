import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

const [stateDir, binary, ...argv] = process.argv.slice(2);
if (!stateDir || !binary)
	throw new Error("engine double needs its state directory and binary name");
const apple = basename(binary) === "container";

interface Box {
	id: string;
	name: string;
	image: string;
	command: string[];
	labels: Record<string, string>;
	volumes: { source: string; target: string }[];
	binds: { source: string; target: string }[];
	env: Record<string, string>;
	cpus?: string;
	memory?: string;
	running: boolean;
	pid?: number;
}
interface State {
	boxes: Record<string, Box>;
	volumes: string[];
}

const statePath = join(stateDir, `${basename(binary)}-state.json`);
const lockPath = join(stateDir, `${basename(binary)}.lock`);
const volumeDir = (name: string) => join(stateDir, "volumes", name);
const hudson = join(stateDir, "hudson");

appendFileSync(join(stateDir, `${basename(binary)}.log`), `${JSON.stringify(argv)}\n`);

let holdingLock = false;

const fail = (message: string, code = 1): never => {
	if (holdingLock) {
		holdingLock = false;
		rmSync(lockPath, { recursive: true, force: true });
	}
	process.stderr.write(`Error: ${message}\n`);
	process.exit(code);
};

async function locked<T>(work: (state: State) => T | Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			mkdirSync(lockPath);
			holdingLock = true;
			break;
		} catch {
			if (attempt > 400) fail("engine state is locked");
			await Bun.sleep(25);
		}
	}
	try {
		const state: State = existsSync(statePath)
			? JSON.parse(readFileSync(statePath, "utf8"))
			: { boxes: {}, volumes: [] };
		const result = await work(state);
		writeFileSync(`${statePath}.tmp`, JSON.stringify(state));
		Bun.spawnSync(["mv", `${statePath}.tmp`, statePath]);
		return result;
	} finally {
		if (holdingLock) {
			holdingLock = false;
			rmSync(lockPath, { recursive: true, force: true });
		}
	}
}

const alive = (pid: number | undefined) => {
	if (pid === undefined) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const running = (box: Box) => box.running && (box.pid === undefined || alive(box.pid));

const guestHome = (box: Box) => {
	const home = box.volumes.find((v) => v.target === "/var/lib/hudson");
	return home ? volumeDir(home.source) : fail(`container ${box.name} has no home volume`);
};

const halt = async (box: Box) => {
	if (box.pid !== undefined && alive(box.pid)) {
		process.kill(box.pid, "SIGTERM");
		for (let i = 0; i < 200 && alive(box.pid); i++) await Bun.sleep(25);
		if (alive(box.pid)) process.kill(box.pid, "SIGKILL");
	}
	box.running = false;
	delete box.pid;
};

const find = (state: State, ref: string) =>
	state.boxes[ref] ?? Object.values(state.boxes).find((b) => b.id === ref);

const [verb, ...rest] = argv;

if (verb === "info") {
	process.stdout.write(
		JSON.stringify({
			ServerVersion: "27.1.0",
			OperatingSystem: "Engine double",
			OSType: "linux",
			Architecture: "aarch64",
			SecurityOptions: [],
		}),
	);
	process.exit(0);
}

if (verb === "system" && rest[0] === "status") {
	process.stdout.write(JSON.stringify({ version: "0.6.0", apiVersion: "1" }));
	process.exit(0);
}

if (verb === "create") {
	const box: Box = {
		id: crypto.randomUUID().replaceAll("-", ""),
		name: "",
		image: "",
		command: [],
		labels: {},
		volumes: [],
		binds: [],
		env: {},
		running: false,
	};
	let i = 0;
	const value = () => rest[++i] ?? fail(`${rest[i - 1]} needs a value`);
	for (; i < rest.length; i++) {
		const flag = rest[i] as string;
		if (!flag.startsWith("--")) break;
		if (flag === "--name") box.name = value();
		else if (flag === "--label") {
			const [key, ...v] = value().split("=");
			box.labels[key as string] = v.join("=");
		} else if (flag === "--volume") {
			const [source, target] = value().split(":");
			box.volumes.push({ source: source as string, target: target as string });
		} else if (flag === "--mount") {
			const fields = Object.fromEntries(
				value()
					.split(",")
					.map((p) => p.split("=")),
			);
			box.binds.push({ source: fields.source, target: fields.target });
		} else if (flag === "--env") {
			const [key, ...v] = value().split("=");
			box.env[key as string] = v.join("=");
		} else if (flag === "--cpus") box.cpus = value();
		else if (flag === "--memory") box.memory = value();
		else if (flag === "--privileged") continue;
		else value();
	}
	box.image = rest[i] ?? fail("create needs an image");
	box.command = rest.slice(i + 1);
	await locked((state) => {
		if (state.boxes[box.name])
			fail(`Conflict. The container name "/${box.name}" is already in use`);
		for (const volume of box.volumes) {
			mkdirSync(volumeDir(volume.source), { recursive: true });
			if (!state.volumes.includes(volume.source)) state.volumes.push(volume.source);
		}
		state.boxes[box.name] = box;
	});
	process.stdout.write(`${box.id}\n`);
	process.exit(0);
}

if (verb === "start") {
	await locked((state) => {
		const box = find(state, rest[0] ?? "") ?? fail(`No such container: ${rest[0]}`);
		if (running(box)) return;
		if (box.command[0] === "hudson") {
			const child = Bun.spawn([hudson, ...box.command.slice(1)], {
				env: {
					...box.env,
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					LANG: "en_US.UTF-8",
					HUDSON_HOME: guestHome(box),
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: Bun.file(join(stateDir, `${box.name}.stderr`)),
			});
			child.unref();
			box.pid = child.pid;
		}
		box.running = true;
	});
	if (existsSync(join(stateDir, "slow-start"))) {
		writeFileSync(join(stateDir, "slow-start-reached"), "");
		const present = () => {
			const state: State = JSON.parse(readFileSync(statePath, "utf8"));
			return find(state, rest[0] ?? "") !== undefined;
		};
		for (let i = 0; i < 120 && present(); i++) await Bun.sleep(25);
		writeFileSync(join(stateDir, "slow-start-ended"), present() ? "kept" : "removed");
	}
	process.exit(0);
}

if (verb === "stop") {
	await locked(async (state) => {
		const box = find(state, rest[0] ?? "") ?? fail(`No such container: ${rest[0]}`);
		await halt(box);
	});
	process.exit(0);
}

if (verb === "rm" || verb === "delete") {
	const ref = rest.filter((a) => !a.startsWith("-"))[0] ?? "";
	await locked(async (state) => {
		const box = find(state, ref) ?? fail(`No such container: ${ref}`);
		await halt(box);
		delete state.boxes[box.name];
	});
	process.exit(0);
}

if (verb === "volume") {
	const [action, name = ""] = rest;
	await locked((state) => {
		if (!state.volumes.includes(name)) fail(`No such volume: ${name}`);
		if (action === "inspect") {
			process.stdout.write(JSON.stringify([{ Name: name, Mountpoint: volumeDir(name) }]));
			return;
		}
		if (Object.values(state.boxes).some((b) => b.volumes.some((v) => v.source === name)))
			fail(`remove ${name}: volume is in use`);
		state.volumes = state.volumes.filter((v) => v !== name);
		rmSync(volumeDir(name), { recursive: true, force: true });
	});
	process.exit(0);
}

if (verb === "inspect") {
	const ref = rest.filter((a, i) => !a.startsWith("-") && rest[i - 1] !== "--type")[0] ?? "";
	const box = await locked((state) => find(state, ref) ?? fail(`No such object: ${ref}`));
	process.stdout.write(
		JSON.stringify([
			apple
				? {
						status: running(box) ? "running" : "stopped",
						configuration: { id: box.id, labels: box.labels },
					}
				: { Id: box.id, State: { Running: running(box) }, Config: { Labels: box.labels } },
		]),
	);
	process.exit(0);
}

if (verb === "top") {
	const ref = rest[0] ?? "";
	const box = await locked((state) => find(state, ref) ?? fail(`No such container: ${ref}`));
	if (!running(box)) fail(`container ${ref} is not running`);
	const busy = existsSync(join(stateDir, "running"))
		? readdirSync(join(stateDir, "running")).filter((f) => f.startsWith(`${box.name}.`))
		: [];
	process.stdout.write(["PID", "1", ...busy.map((f) => f.split(".").at(-1))].join("\n"));
	process.exit(0);
}

if (verb === "update") {
	const ref = rest.at(-1) ?? "";
	await locked((state) => {
		const box = find(state, ref) ?? fail(`No such container: ${ref}`);
		const cpus = rest.indexOf("--cpus");
		const memory = rest.indexOf("--memory");
		if (cpus >= 0) box.cpus = rest[cpus + 1] as string;
		if (memory >= 0) box.memory = rest[memory + 1] as string;
	});
	process.exit(0);
}

if (verb === "exec") {
	let i = 0;
	let workdir: string | undefined;
	for (; i < rest.length; i++) {
		const flag = rest[i] as string;
		if (flag === "--workdir" || flag === "-w") workdir = rest[++i];
		else if (!flag.startsWith("-")) break;
	}
	const ref = rest[i] ?? "";
	const command = rest.slice(i + 1);
	const box = await locked((state) => find(state, ref) ?? fail(`No such container: ${ref}`));
	if (!running(box)) fail(`container ${ref} is not running`);
	appendFileSync(
		join(stateDir, "exec.log"),
		`${JSON.stringify({ container: box.name, workdir: workdir ?? null, command })}\n`,
	);
	if (workdir && !box.binds.some((b) => workdir.startsWith(b.target)))
		fail(`workdir ${workdir} is not mounted in ${box.name}`);
	const marker = join(stateDir, "running", `${box.name}.${process.pid}`);
	mkdirSync(join(stateDir, "running"), { recursive: true });
	writeFileSync(marker, "");
	const child = Bun.spawn(command[0] === "hudson" ? [hudson, ...command.slice(1)] : command, {
		cwd: workdir ?? stateDir,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			LANG: "en_US.UTF-8",
			...(command[0] === "hudson" && box.volumes.some((v) => v.target === "/var/lib/hudson")
				? { HUDSON_HOME: guestHome(box) }
				: {}),
		},
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	const code = await child.exited;
	rmSync(marker, { force: true });
	process.exit(code);
}

fail(`${binary} double does not implement ${verb}`);
