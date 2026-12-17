import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type HostSpec = {
	readonly home: string;
	readonly bare?: boolean;
	readonly password?: string;
	readonly fingerprint?: string;
};

const [stateDir, ...argv] = process.argv.slice(2);
if (!stateDir) throw new Error("ssh double needs its state directory");
const WITH_VALUE = new Set(["-o", "-p", "-i", "-l", "-F", "-J", "-E", "-S", "-b", "-c", "-m"]);
const options = new Map<string, string>();
let i = 0;
for (; i < argv.length; i++) {
	const arg = argv[i] as string;
	if (arg === "--") {
		i++;
		break;
	}
	if (arg === "-o") {
		const [key, ...value] = (argv[i + 1] ?? "").split("=");
		options.set((key ?? "").toLowerCase(), value.join("="));
	}
	if (WITH_VALUE.has(arg)) i++;
	else if (!arg.startsWith("-")) break;
}
const destination = argv[i] ?? "";
const command = argv.slice(i + 1).join(" ");
const hosts = JSON.parse(readFileSync(join(stateDir, "ssh-hosts.json"), "utf8")) as Record<
	string,
	string | HostSpec
>;
const host = destination.split("@").at(-1) ?? "";
const user = destination.includes("@") ? destination.split("@")[0] : "owner";
const entry = hosts[host];
const spec: HostSpec | undefined = typeof entry === "string" ? { home: entry } : entry;
appendFileSync(join(stateDir, "ssh.log"), `${JSON.stringify({ destination, command })}\n`);
if (spec === undefined) {
	process.stderr.write(
		`ssh: Could not resolve hostname ${destination}: Name or service not known\n`,
	);
	process.exit(255);
}

const deny = (message: string): never => {
	process.stderr.write(`${message}\n`);
	process.exit(255);
};
const interactive =
	options.get("batchmode") !== "yes" &&
	process.env.SSH_ASKPASS_REQUIRE === "force" &&
	!!process.env.SSH_ASKPASS;
const askpass = (prompt: string) => {
	appendFileSync(join(stateDir, "askpass.log"), `${JSON.stringify({ host, prompt })}\n`);
	const asked = Bun.spawnSync([process.env.SSH_ASKPASS as string, prompt], {
		env: process.env,
		stdout: "pipe",
		stderr: "ignore",
	});
	return asked.exitCode === 0 ? asked.stdout.toString().replace(/\n$/u, "") : undefined;
};
const controlPath = options.get("controlpath");
const multiplexed =
	controlPath !== undefined &&
	existsSync(controlPath) &&
	readFileSync(controlPath, "utf8") === stateDir;
if (!multiplexed) {
	const known = join(stateDir, `known-${host}`);
	if (spec.fingerprint !== undefined && !existsSync(known)) {
		if (!interactive) deny("Host key verification failed.");
		const answer = askpass(
			`The authenticity of host '${host} (127.0.0.1)' can't be established.\nED25519 key fingerprint is ${spec.fingerprint}.\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? `,
		);
		if (answer !== "yes" && answer !== spec.fingerprint) deny("Host key verification failed.");
		writeFileSync(known, spec.fingerprint);
	}
	if (spec.password !== undefined) {
		const refused = `${user}@${host}: Permission denied (publickey,password).`;
		if (!interactive) deny(refused);
		let accepted = false;
		for (let attempt = 0; attempt < 3 && !accepted; attempt++) {
			const answer = askpass(`${user}@${host}'s password: `);
			if (answer === undefined) break;
			accepted = answer === spec.password;
			if (!accepted) process.stderr.write("Permission denied, please try again.\n");
		}
		if (!accepted) deny(refused);
	}
	if (
		controlPath !== undefined &&
		options.get("controlmaster") === "auto" &&
		options.has("controlpersist")
	)
		writeFileSync(controlPath, stateDir);
}
const child = Bun.spawn(["/bin/sh", "-c", command], {
	cwd: spec.home,
	env: {
		PATH: spec.bare ? "/usr/bin:/bin:/usr/sbin:/sbin" : (process.env.PATH ?? "/usr/bin:/bin"),
		LANG: "en_US.UTF-8",
		HOME: spec.home,
		HUDSON_HOME: spec.home,
		SHELL: "/bin/sh",
	},
	stdin: "inherit",
	stdout: "inherit",
	stderr: "inherit",
});
process.exit(await child.exited);
