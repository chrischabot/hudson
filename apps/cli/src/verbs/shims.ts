import { connect } from "node:net";
import { delimiter, resolve } from "node:path";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import {
	formatStderrWithheldNotice,
	inspectStderrWithholding,
	scrubEnvSecrets,
} from "@hudson/runner/stderr-withhold";
import { createRedactor } from "@hudson/telemetry/redact";
import { readStdinBytes, type VerbHandlers, writeErrLine } from "./support.ts";

const GIT_GRAMMAR = 2;
const MAX_CREDENTIAL_INPUT = 64 * 1024;
const HELPER_TIMEOUT_MS = 30_000;
const OWNER_PROMPT_TIMEOUT_MS = 330_000;
const SAFE_VALUE = /^[^\n\0]*$/u;

const exchange = (
	socketPath: string,
	request: Record<string, unknown>,
	timeoutMs = HELPER_TIMEOUT_MS,
) =>
	new Promise<Record<string, unknown> | undefined>((done) => {
		let reply = "";
		const socket = connect(socketPath);
		const timer = setTimeout(() => socket.destroy(), timeoutMs);
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", (chunk: string) => {
			reply += chunk;
			if (reply.length > MAX_CREDENTIAL_INPUT) socket.destroy();
		});
		socket.on("error", () => undefined);
		socket.on("close", () => {
			clearTimeout(timer);
			try {
				const parsed = JSON.parse(reply.trim()) as unknown;
				done(
					typeof parsed === "object" && parsed !== null
						? (parsed as Record<string, unknown>)
						: undefined,
				);
			} catch {
				done(undefined);
			}
		});
	});

const credentialFor = async (env: NodeJS.ProcessEnv, host: string, path = "") => {
	const socketPath = env.HUDSON_HELPER_SOCKET;
	if (!socketPath) return undefined;
	const token = env.HUDSON_HELPER_TOKEN;
	const reply = await exchange(
		socketPath,
		token ? { op: "git.credential", token, host, path } : { op: "git.credential", host, path },
	);
	return typeof reply?.username === "string" &&
		typeof reply.password === "string" &&
		SAFE_VALUE.test(reply.username) &&
		SAFE_VALUE.test(reply.password)
		? { username: reply.username, password: reply.password }
		: undefined;
};

const parseCredentialInput = (text: string) => {
	const fields = new Map<string, string>();
	for (const line of text.split("\n")) {
		if (line === "") break;
		const split = line.indexOf("=");
		if (split <= 0) return undefined;
		fields.set(line.slice(0, split), line.slice(split + 1));
	}
	return fields;
};

const hostOfRemote = (remote: string) => {
	const scp = /^(?:[^@/\s:]+@)?([^:/\s@]+):[^/]/u.exec(remote);
	if (scp?.[1] && !remote.includes("://")) return scp[1];
	try {
		return new URL(remote).hostname || undefined;
	} catch {
		return undefined;
	}
};

const ghHost = (args: readonly string[], env: NodeJS.ProcessEnv, cwd: string) => {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[index + 1];
		if (arg === "--hostname" || arg.startsWith("--hostname=")) return value;
		if (arg === "--repo" || arg === "-R" || arg.startsWith("--repo=")) {
			const parts = (value ?? "").split("/");
			if (parts.length === 3 && parts[0]) return parts[0];
		}
	}
	if (env.GH_HOST) return env.GH_HOST;
	const origin = Bun.spawnSync(["git", "config", "--get", "remote.origin.url"], { cwd, env });
	return (origin.exitCode === 0 && hostOfRemote(origin.stdout.toString().trim())) || "github.com";
};

export const shimsVerbs = {
	"git-credential": async ({ args, io }) => {
		const action = args[0];
		if (args.length !== 1 || (action !== "get" && action !== "store" && action !== "erase")) {
			writeErrLine(io, "Usage: hudson git-credential <get|store|erase>");
			return GIT_GRAMMAR;
		}
		const input = await readStdinBytes(io.stdin);
		if (input.byteLength > MAX_CREDENTIAL_INPUT) {
			writeErrLine(io, "Credential request is too large.");
			return GIT_GRAMMAR;
		}
		if (action !== "get") return processExitCodes.clean;
		const fields = parseCredentialInput(new TextDecoder().decode(input));
		if (!fields) {
			writeErrLine(io, "Malformed credential request.");
			return GIT_GRAMMAR;
		}
		const host = fields.get("host");
		if (fields.get("protocol") !== "https" || !host) return processExitCodes.clean;
		const credential = await credentialFor(io.env, host, fields.get("path"));
		if (credential)
			io.stdout(`username=${credential.username}\npassword=${credential.password}\n\n`);
		return processExitCodes.clean;
	},
	"git-output": async ({ io }) => {
		const withholding = inspectStderrWithholding({
			cwd: io.cwd,
			env: io.env,
			command: "git",
		});
		if (withholding.withhold) {
			io.stdout(formatStderrWithheldNotice(withholding.reasons));
			return processExitCodes.clean;
		}
		const rawBytes = await readStdinBytes(io.stdin);
		const redactor = createRedactor();
		const inputText = new TextDecoder().decode(rawBytes);
		const scrubbed = scrubEnvSecrets(redactor.diagnostic(inputText), io.env);
		if (scrubbed.length > 0) {
			io.stdout(scrubbed);
		}
		return processExitCodes.clean;
	},
	"gh-proxy": async ({ args, io }) => {
		const helperDir = io.env.HUDSON_HELPER_DIR;
		if (!helperDir) {
			writeErrLine(io, "gh-proxy runs only inside a Hudson command environment.");
			return GIT_GRAMMAR;
		}
		const shim = resolve(helperDir);
		const path = (io.env.PATH ?? "")
			.split(delimiter)
			.filter((entry) => entry !== "" && resolve(entry) !== shim)
			.join(delimiter);
		const gh = Bun.which("gh", { PATH: path });
		if (!gh) {
			writeErrLine(io, "gh is not installed.");
			return 127;
		}
		const host = ghHost(args, io.env, io.cwd);
		const credential = host ? await credentialFor(io.env, host) : undefined;
		const env: Record<string, string | undefined> = { ...io.env, PATH: path };
		if (credential && host === "github.com") env.GH_TOKEN = credential.password;
		else if (credential && host)
			Object.assign(env, { GH_HOST: host, GH_ENTERPRISE_TOKEN: credential.password });
		const withholding = inspectStderrWithholding({
			cwd: io.cwd,
			env,
			command: "gh",
			argv: [gh, ...args],
		});
		const child = Bun.spawn([gh, ...args], {
			cwd: io.cwd,
			env,
			stdin: "inherit",
			stdout: "inherit",
			stderr: "pipe",
		});
		if (withholding.withhold) {
			await child.stderr.cancel().catch(() => undefined);
			io.stderr(formatStderrWithheldNotice(withholding.reasons));
		} else {
			const stderrText = await new Response(child.stderr).text();
			const redactor = createRedactor();
			const cleaned = scrubEnvSecrets(redactor.diagnostic(stderrText), env);
			if (cleaned.length > 0) {
				io.stderr(cleaned);
			}
		}
		const code = await child.exited;
		return Number.isInteger(code) ? code : processExitCodes.failed;
	},
	"ssh-askpass": async ({ args, io }) => {
		const socketPath = io.env.HUDSON_SSH_ASKPASS_SOCKET;
		const prompt = args[0] ?? "";
		if (args.length !== 1 || prompt.trim() === "" || !socketPath) {
			writeErrLine(io, "ssh-askpass needs one prompt and a foreground SSH session.");
			return processExitCodes.failed;
		}
		const reply = await exchange(
			socketPath,
			{ op: "ssh.askpass", prompt },
			OWNER_PROMPT_TIMEOUT_MS,
		);
		if (
			reply?.accepted !== true ||
			typeof reply.answer !== "string" ||
			!SAFE_VALUE.test(reply.answer)
		)
			return processExitCodes.failed;
		io.stdout(`${reply.answer}\n`);
		return processExitCodes.clean;
	},
} satisfies VerbHandlers;
