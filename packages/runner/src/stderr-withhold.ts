import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface StderrWithholdingAssessment {
	readonly withhold: boolean;
	readonly reasons: readonly string[];
	readonly sshHostsChecked: readonly string[];
}

interface InspectStderrWithholdingInput {
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly command?: string;
	readonly argv?: readonly string[];
	readonly maxProxyJumpHops?: number;
}

const DEFAULT_MAX_PROXY_JUMP_HOPS = 8;

const SECRET_KEY_PARTS = [
	"TOKEN",
	"SECRET",
	"KEY",
	"PASSWORD",
	"PASS",
	"AUTH",
	"CREDENTIAL",
	"COOKIE",
	"SESSION",
	"BEARER",
	"PRIVATE",
] as const;

const URL_CREDENTIALS_RE = /https?:\/\/[^/\s@]+@|ssh:\/\/[^/\s:@]+:[^/\s@]+@/iu;
const SSH_VERBOSE_RE =
	/(?:^|\s)-(?:v+|o\s*LogLevel\s*=\s*DEBUG\d*|\S*oLogLevel=DEBUG\d*)|LogLevel\s*=?\s*DEBUG/iu;
const SSH_ARG_FLAGS = new Set([
	"B",
	"b",
	"c",
	"D",
	"E",
	"e",
	"F",
	"I",
	"i",
	"J",
	"L",
	"l",
	"m",
	"O",
	"o",
	"p",
	"Q",
	"R",
	"S",
	"W",
	"w",
]);
const SSH_EXEC_OPT_RE = /\b(?:ProxyCommand|LocalCommand)\b/iu;
const GIT_INVOKE_RE = /(?:^|[\s/;|&()])(?:git|gh)(?:\s|$)/u;
const SSH_INVOKE_RE = /(?:^|[\s/;|&()])(?:ssh|scp|sftp|rsync)(?:\s|$)/u;
const INLINE_TOKEN_PATTERNS: readonly RegExp[] = [
	/\bgh[pousr]_[A-Za-z0-9_]{12,}\b/gu,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
	/\bsk-[A-Za-z0-9_-]{16,}\b/gu,
	/\bAKIA[0-9A-Z]{16}\b/gu,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/giu,
	/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/giu,
];

function isTruthyFlag(val: string | undefined): boolean {
	if (val === undefined) return false;
	const norm = val.trim().toLowerCase();
	return norm !== "" && norm !== "0" && norm !== "false" && norm !== "no" && norm !== "off";
}

function findGitDir(startCwd: string): string | undefined {
	let cur = resolve(startCwd);
	for (let depth = 0; depth < 32; depth++) {
		const candidate = join(cur, ".git");
		try {
			if (existsSync(candidate)) {
				const st = statSync(candidate);
				if (st.isDirectory()) return candidate;
				if (st.isFile()) {
					const text = readFileSync(candidate, "utf8").trim();
					const m = /^gitdir:\s*(.+)$/mu.exec(text);
					if (m?.[1]) return resolve(cur, m[1].trim());
				}
			}
		} catch {}
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return undefined;
}

function inspectGitRemotesFiles(gitDir: string, reasons: Set<string>): void {
	const remotesDir = join(gitDir, "remotes");
	try {
		if (!existsSync(remotesDir) || !statSync(remotesDir).isDirectory()) return;
		for (const entry of readdirSync(remotesDir)) {
			try {
				const content = readFileSync(join(remotesDir, entry), "utf8");
				if (URL_CREDENTIALS_RE.test(content) || /\bAuthorization:\s*/iu.test(content)) {
					reasons.add("git_remotes_dir_credentials");
				}
			} catch {}
		}
	} catch {}
}

function spawnTextSync(
	argv: readonly [string, ...string[]],
	cwd: string,
	env: Readonly<Record<string, string | undefined>>,
	timeoutMs = 750,
): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
	try {
		const cleanEnv: Record<string, string> = {};
		for (const [k, v] of Object.entries(env)) {
			if (v !== undefined) cleanEnv[k] = v;
		}
		const res = Bun.spawnSync([...argv], {
			cwd,
			env: cleanEnv,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: timeoutMs,
		});
		return {
			exitCode: res.exitCode ?? 1,
			stdout: res.stdout.toString(),
			stderr: res.stderr.toString(),
		};
	} catch {
		return { exitCode: 1, stdout: "", stderr: "" };
	}
}

function inspectGitConfig(
	cwd: string,
	env: Readonly<Record<string, string | undefined>>,
	reasons: Set<string>,
	sshTargets: Set<string>,
): void {
	const gitBin = Bun.which("git", { PATH: env.PATH ?? process.env.PATH ?? "" });
	if (!gitBin) return;

	const cfg = spawnTextSync([gitBin, "config", "-z", "--list"], cwd, env);
	if (cfg.exitCode === 0 && cfg.stdout.length > 0) {
		for (const record of cfg.stdout.split("\0")) {
			if (!record) continue;
			const nl = record.indexOf("\n");
			const rawKey = (nl >= 0 ? record.slice(0, nl) : record).toLowerCase();
			const val = nl >= 0 ? record.slice(nl + 1) : "";
			if (/^http\.(?:.+\.)?extraheader$/u.test(rawKey)) {
				reasons.add("git_http_extraheader");
			}
			if (
				/^url\..+\.(?:insteadof|pushinsteadof)$/u.test(rawKey) &&
				(URL_CREDENTIALS_RE.test(rawKey) || URL_CREDENTIALS_RE.test(val))
			) {
				reasons.add("git_insteadof_credentials");
			}
			if (/^remote\..+\.(?:url|pushurl)$/u.test(rawKey)) {
				if (URL_CREDENTIALS_RE.test(val)) {
					reasons.add("git_remote_url_credentials");
				}
				const sshHost = extractSshHostFromUrl(val);
				if (sshHost) sshTargets.add(sshHost);
			}
			if (rawKey === "core.sshcommand" && (SSH_VERBOSE_RE.test(val) || SSH_EXEC_OPT_RE.test(val))) {
				reasons.add("git_core_sshcommand_debug");
			}
			if (rawKey === "credential.helper" || /^credential\..+\.helper$/u.test(rawKey)) {
				if (val.startsWith("!") && !/\bhudson\b/u.test(val)) {
					reasons.add("git_credential_helper_exec");
				}
			}
			if (rawKey.startsWith("trace.") && isTruthyFlag(val)) {
				reasons.add("git_trace_config");
			}
		}
	}

	const remotes = spawnTextSync([gitBin, "remote", "-v"], cwd, env);
	if (remotes.exitCode === 0 && remotes.stdout.length > 0) {
		for (const line of remotes.stdout.split("\n")) {
			if (!line) continue;
			if (URL_CREDENTIALS_RE.test(line)) {
				reasons.add("git_remote_insteadof_credentials");
			}
			const sshHost = extractSshHostFromUrl(line);
			if (sshHost) sshTargets.add(sshHost);
		}
	}
}

function extractSshHostFromUrl(text: string): string | undefined {
	const sshUrl = /ssh:\/\/(?:[^@/\s]+@)?([^:/\s]+)(?::\d+)?/iu.exec(text);
	if (sshUrl?.[1]) return sshUrl[1];
	const scpLike = /(?:^|\s)(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}):[^\s/]/u.exec(text);
	if (scpLike?.[1] && !scpLike[1].startsWith("http")) return scpLike[1];
	return undefined;
}

function extractSshInvocationDetails(
	command: string | undefined,
	argv: readonly string[] | undefined,
): { readonly hosts: string[]; readonly configFile?: string; readonly hasVerboseFlag: boolean } {
	const hosts: string[] = [];
	let configFile: string | undefined;
	let hasVerboseFlag = false;
	const tokens: string[] =
		argv && argv.length > 0 ? [...argv] : command ? command.split(/\s+/u) : [];
	const joined = tokens.join(" ");
	if (joined && SSH_VERBOSE_RE.test(joined)) {
		hasVerboseFlag = true;
	}
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i] ?? "";
		if (tok === "--") {
			for (let j = i + 1; j < tokens.length; j++) {
				const post = tokens[j] ?? "";
				const atIdx = post.lastIndexOf("@");
				const candidate = atIdx >= 0 ? post.slice(atIdx + 1) : post;
				if (candidate && /^[A-Za-z0-9._-]+$/u.test(candidate) && hosts.length === 0) {
					hosts.push(candidate);
				}
			}
			break;
		}
		if (tok === "-F" && tokens[i + 1]) {
			configFile = tokens[i + 1];
			i++;
			continue;
		}
		if (tok.startsWith("-F") && tok.length > 2) {
			configFile = tok.slice(2);
			continue;
		}
		if (tok.startsWith("-") && tok.length > 1) {
			const rest = tok.slice(1);
			if (/^[A-Za-z]*v+[A-Za-z]*$/u.test(rest)) {
				hasVerboseFlag = true;
			}
			let argFlagIdx = -1;
			for (let j = 0; j < rest.length; j++) {
				if (SSH_ARG_FLAGS.has(rest[j] ?? "")) {
					argFlagIdx = j;
					break;
				}
			}
			if (argFlagIdx >= 0) {
				const flagChar = rest[argFlagIdx] ?? "";
				const attached = rest.slice(argFlagIdx + 1);
				const optArg = attached.length > 0 ? attached : tokens[i + 1];
				if (attached.length === 0 && tokens[i + 1] !== undefined) i++;
				if (flagChar === "F" && optArg) configFile = optArg;
				if (
					flagChar === "o" &&
					optArg &&
					(SSH_VERBOSE_RE.test(optArg) || SSH_EXEC_OPT_RE.test(optArg))
				) {
					hasVerboseFlag = true;
				}
				if (flagChar === "J" && optArg) {
					for (const part of optArg.split(",")) {
						const jumpHost = normalizeJumpHost(part);
						if (jumpHost) hosts.push(jumpHost);
					}
				}
			}
			continue;
		}
		const sshHost = extractSshHostFromUrl(tok);
		if (sshHost) {
			hosts.push(sshHost);
			continue;
		}
		if (
			(tokens[0] === "ssh" || tokens.includes("ssh")) &&
			i > 0 &&
			!tok.startsWith("/") &&
			!tok.includes("=") &&
			tok !== "ssh" &&
			hosts.length === 0
		) {
			const atIdx = tok.lastIndexOf("@");
			const candidate = atIdx >= 0 ? tok.slice(atIdx + 1) : tok;
			if (candidate && /^[A-Za-z0-9._-]+$/u.test(candidate)) hosts.push(candidate);
		}
	}
	return { hosts, ...(configFile ? { configFile } : {}), hasVerboseFlag };
}

function normalizeJumpHost(jumpSpec: string): string | undefined {
	let target = jumpSpec.trim();
	if (!target || target === "none") return undefined;
	const at = target.lastIndexOf("@");
	if (at >= 0) target = target.slice(at + 1);
	const colon = target.lastIndexOf(":");
	if (colon > 0 && /^\d+$/u.test(target.slice(colon + 1))) target = target.slice(0, colon);
	return target || undefined;
}

function inspectSshWithholding(options: {
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly hosts: readonly string[];
	readonly configFile?: string;
	readonly maxHops: number;
	readonly reasons: Set<string>;
	readonly checkedHosts: string[];
}): void {
	const sshBin = Bun.which("ssh", { PATH: options.env.PATH ?? process.env.PATH ?? "" });
	if (!sshBin || options.hosts.length === 0) return;

	const queue: Array<{ readonly host: string; readonly hops: number }> = options.hosts.map(
		(host) => ({
			host,
			hops: 0,
		}),
	);
	const visited = new Set<string>();
	const baseConfigArgs = options.configFile ? ["-F", options.configFile] : [];

	while (queue.length > 0) {
		const next = queue.shift();
		if (!next || visited.has(next.host)) continue;
		visited.add(next.host);
		options.checkedHosts.push(next.host);

		const pass1 = spawnTextSync(
			[sshBin, ...baseConfigArgs, "-G", "-o", "BatchMode=yes", "--", next.host],
			options.cwd,
			options.env,
		);
		const pass2 = spawnTextSync(
			[sshBin, ...baseConfigArgs, "-v", "-G", "-o", "BatchMode=yes", "--", next.host],
			options.cwd,
			options.env,
		);

		const combinedDiag = `${pass1.stderr}\n${pass2.stderr}`;
		if (
			/^debug\d+:\s+Executing(?:\s+command)?:/mu.test(combinedDiag) ||
			/Match\s+exec/iu.test(combinedDiag)
		) {
			options.reasons.add("ssh_match_exec");
		}
		if (/^debug\d+:/mu.test(pass1.stderr)) {
			options.reasons.add("ssh_verbose_stderr");
		}

		if (pass1.exitCode === 0 && pass1.stdout.length > 0) {
			let localCommand: string | undefined;
			let permitLocalCommand = false;
			for (const line of pass1.stdout.split("\n")) {
				const idx = line.indexOf(" ");
				if (idx < 0) continue;
				const key = line.slice(0, idx).trim().toLowerCase();
				const val = line.slice(idx + 1).trim();
				if (key === "loglevel" && /^debug/iu.test(val)) {
					options.reasons.add("ssh_loglevel_debug");
				} else if (key === "proxycommand" && val !== "" && val.toLowerCase() !== "none") {
					options.reasons.add("ssh_proxycommand");
				} else if (key === "localcommand" && val !== "" && val.toLowerCase() !== "none") {
					localCommand = val;
				} else if (key === "permitlocalcommand" && val.toLowerCase() === "yes") {
					permitLocalCommand = true;
				} else if (
					key === "proxyjump" &&
					val !== "" &&
					val.toLowerCase() !== "none" &&
					next.hops < options.maxHops
				) {
					for (const part of val.split(",")) {
						const jumpHost = normalizeJumpHost(part);
						if (jumpHost && !visited.has(jumpHost)) {
							queue.push({ host: jumpHost, hops: next.hops + 1 });
						}
					}
				}
			}
			if (localCommand && permitLocalCommand) {
				options.reasons.add("ssh_localcommand");
			}
		}
	}
}

export function inspectStderrWithholding(
	input: InspectStderrWithholdingInput,
): StderrWithholdingAssessment {
	const reasons = new Set<string>();
	const checkedHosts: string[] = [];

	for (const [key, val] of Object.entries(input.env)) {
		if ((key.startsWith("GIT_TRACE") || key.startsWith("GCM_TRACE")) && isTruthyFlag(val)) {
			reasons.add(`env_${key}`);
		} else if (key === "GIT_CURL_VERBOSE" && isTruthyFlag(val)) {
			reasons.add("env_GIT_CURL_VERBOSE");
		} else if (key === "GH_DEBUG" && isTruthyFlag(val)) {
			reasons.add("env_GH_DEBUG");
		} else if (
			(key === "GIT_SSH_COMMAND" || key === "GIT_SSH") &&
			val !== undefined &&
			(SSH_VERBOSE_RE.test(val) || SSH_EXEC_OPT_RE.test(val))
		) {
			reasons.add(`env_${key}`);
		}
	}

	const combinedCmd = [input.command ?? "", ...(input.argv ?? [])].join(" ");
	const gitDir = findGitDir(input.cwd);
	if (gitDir) {
		inspectGitRemotesFiles(gitDir, reasons);
	}

	const sshTargets = new Set<string>();
	if (gitDir || GIT_INVOKE_RE.test(combinedCmd)) {
		inspectGitConfig(input.cwd, input.env, reasons, sshTargets);
	}

	const sshDetails = extractSshInvocationDetails(input.command, input.argv);
	if (sshDetails.hasVerboseFlag && SSH_INVOKE_RE.test(combinedCmd)) {
		reasons.add("ssh_cli_verbose");
	}
	for (const h of sshDetails.hosts) sshTargets.add(h);

	if (sshTargets.size > 0 && (SSH_INVOKE_RE.test(combinedCmd) || GIT_INVOKE_RE.test(combinedCmd))) {
		inspectSshWithholding({
			cwd: input.cwd,
			env: input.env,
			hosts: [...sshTargets],
			...(sshDetails.configFile !== undefined ? { configFile: sshDetails.configFile } : {}),
			maxHops: input.maxProxyJumpHops ?? DEFAULT_MAX_PROXY_JUMP_HOPS,
			reasons,
			checkedHosts,
		});
	}

	return {
		withhold: reasons.size > 0,
		reasons: [...reasons],
		sshHostsChecked: checkedHosts,
	};
}

export function formatStderrWithheldNotice(reasons: readonly string[]): string {
	const label = reasons.length > 0 ? reasons.join(", ") : "credential_risk";
	return `[stderr withheld: ${label}]\n`;
}

export function scrubEnvSecrets(
	text: string,
	env: Readonly<Record<string, string | undefined>>,
): string {
	if (text.length === 0) return text;
	let out = text;
	for (const pattern of INLINE_TOKEN_PATTERNS) {
		out = out.replace(pattern, (...args) => {
			if (args.length >= 4 && typeof args[1] === "string" && args[1].startsWith("http")) {
				return `${args[1]}***:***@`;
			}
			return "[REDACTED]";
		});
	}
	for (const [key, value] of Object.entries(env)) {
		if (!value || value.length < 8) continue;
		const upper = key.toUpperCase();
		if (!SECRET_KEY_PARTS.some((part) => upper.includes(part))) continue;
		out = out.replaceAll(value, "[REDACTED]");
		const jsonEscaped = JSON.stringify(value).slice(1, -1);
		if (jsonEscaped !== value) {
			out = out.replaceAll(jsonEscaped, "[REDACTED]");
		}
		const b64 = Buffer.from(value, "utf8").toString("base64");
		if (b64.length >= 8) {
			out = out.replaceAll(b64, "[REDACTED]");
		}
	}
	return out;
}
