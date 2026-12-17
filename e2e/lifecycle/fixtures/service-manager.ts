import { spawn } from "node:child_process";
import {
	appendFileSync,
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";

const [tool = "", ...args] = Bun.argv.slice(2);
const dir = process.env.FAKE_SERVICE_DIR ?? "";
const unitDir = process.env.FAKE_UNIT_DIR ?? "";
const statePath = join(dir, "manager.json");

interface ManagerState {
	readonly plist?: string | undefined;
	readonly pid?: number | undefined;
}

const log = (line: string) => appendFileSync(join(dir, "ctl.log"), `${line}\n`);
const load = (): ManagerState =>
	existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as ManagerState) : {};
const save = (state: ManagerState) => writeFileSync(statePath, JSON.stringify(state));
const alive = (pid: number | undefined) => {
	if (pid === undefined) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

interface Unit {
	readonly argv: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly out: string;
	readonly err: string;
}

const xml = (value: string) =>
	value
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'")
		.replaceAll("&amp;", "&");

function launchdUnit(path: string): Unit {
	const text = readFileSync(path, "utf8");
	const section = (key: string, tag: string) =>
		new RegExp(`<key>${key}</key>\\s*<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)?.[1] ?? "";
	const strings = (body: string) =>
		[...body.matchAll(/<(key|string)>([\s\S]*?)<\/\1>/g)].map((m) => xml(m[2] ?? ""));
	const pairs = strings(section("EnvironmentVariables", "dict"));
	const env: Record<string, string> = {};
	for (let i = 0; i + 1 < pairs.length; i += 2) env[pairs[i] ?? ""] = pairs[i + 1] ?? "";
	return {
		argv: strings(section("ProgramArguments", "array")),
		env,
		out: xml(section("StandardOutPath", "string")),
		err: xml(section("StandardErrorPath", "string")),
	};
}

function systemdUnit(): Unit {
	const text = readFileSync(join(unitDir, "hudson-host.service"), "utf8");
	const env: Record<string, string> = {};
	for (const m of text.matchAll(/^Environment="([^=]+)=(.*)"$/gm))
		env[m[1] ?? ""] = (m[2] ?? "").replaceAll('\\"', '"');
	const exec = /^ExecStart=(.*)$/m.exec(text)?.[1] ?? "";
	return {
		argv: exec.split(" "),
		env,
		out: join(dir, "daemon.out.log"),
		err: join(dir, "daemon.err.log"),
	};
}

async function stop() {
	const state = load();
	if (!alive(state.pid)) return;
	process.kill(state.pid ?? 0, "SIGTERM");
	const deadline = Date.now() + 30_000;
	while (alive(state.pid) && Date.now() < deadline) await Bun.sleep(50);
	if (alive(state.pid)) process.kill(state.pid ?? 0, "SIGKILL");
	save({ ...state, pid: undefined });
}

async function watchTrial(unit: Unit, pid: number, exited: () => boolean) {
	const home = unit.env.HUDSON_HOME ?? "";
	if (!existsSync(join(home, "service.json"))) return;
	const service = JSON.parse(readFileSync(join(home, "service.json"), "utf8")) as {
		pending?: { trialId: string; phase: string } | null;
	};
	if (service.pending?.phase !== "trial") return;
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline && !exited()) {
		const record = existsSync(join(home, "daemon.json"))
			? (JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as {
					pid: number;
					ownerSock: string;
					ownerToken: string;
					trial?: { trialId: string; phase: string };
				})
			: undefined;
		if (record?.pid === pid && record.trial?.trialId === service.pending.trialId) {
			const outcome = await openOwnerSocket(record)("host.identity", {}).then(
				() => "answered",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			log(`probe ${record.trial.trialId} ${record.trial.phase}: ${outcome}`);
			return;
		}
		await Bun.sleep(50);
	}
	log(`probe ${service.pending.trialId}: candidate never prepared`);
}

async function start(unit: Unit) {
	const state = load();
	if (alive(state.pid)) return;
	const [file = "", ...rest] = unit.argv;
	const out = openSync(unit.out, "a");
	const err = openSync(unit.err, "a");
	const child = spawn(file, rest, {
		detached: true,
		stdio: ["ignore", out, err],
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...unit.env },
	});
	closeSync(out);
	closeSync(err);
	let gone = false;
	child.once("exit", () => {
		gone = true;
	});
	save({ ...state, pid: child.pid });
	await watchTrial(unit, child.pid ?? 0, () => gone);
	child.unref();
}

log(`${tool} ${args.join(" ")}`);
const verb = tool === "systemctl" ? args.filter((a) => a !== "--user")[0] : args[0];
if (tool === "systemctl") {
	if (verb === "enable" || verb === "start") await start(systemdUnit());
	else if (verb === "restart") {
		await stop();
		await start(systemdUnit());
	} else if (verb === "disable" || verb === "stop") await stop();
} else if (tool === "launchctl") {
	if (verb === "bootstrap") {
		const plist = args[2] ?? "";
		save({ ...load(), plist });
		await start(launchdUnit(plist));
	} else if (verb === "kickstart") {
		if (args.includes("-k")) await stop();
		await start(launchdUnit(load().plist ?? ""));
	} else if (verb === "bootout") await stop();
}
process.exit(0);
