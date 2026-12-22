import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const DEFAULT_PATH = process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin";

const SAFE_GIT_REMOTE_ENV_BASE = {
	LC_ALL: "C",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: NULL_DEVICE,
	GIT_CONFIG_PARAMETERS: "",
	GIT_PAGER: "cat",
	GIT_ATTR_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_NO_LAZY_FETCH: "1",
	GIT_OPTIONAL_LOCKS: "0",
} as const;

export const SAFE_GIT_ENV_BASE = {
	...SAFE_GIT_REMOTE_ENV_BASE,
	GIT_PROTOCOL_FROM_USER: "0",
	GIT_ALLOW_PROTOCOL: "",
	GIT_SSH_COMMAND: "false",
} as const;

const COMMON_SAFE_ARGS: readonly string[] = [
	"--no-replace-objects",
	...`core.hooksPath=${NULL_DEVICE}|core.fsmonitor=false|core.untrackedCache=false|commit.gpgSign=false|tag.gpgSign=false|log.showSignature=false|merge.verifySignatures=false|gpg.program=false|gpg.openpgp.program=false|gpg.ssh.program=false|gpg.x509.program=false|gpg.ssh.defaultKeyCommand=|core.sshCommand=false|core.askPass=|core.pager=cat|core.editor=false|core.gitProxy=|core.alternateRefsCommand=|credential.helper=|gc.auto=0|maintenance.auto=false|gc.recentObjectsHook=|protocol.ext.allow=never`
		.split("|")
		.flatMap((entry) => ["-c", entry]),
];

const DIFF_SUBCOMMANDS = new Set([
	"diff",
	"show",
	"log",
	"diff-tree",
	"diff-index",
	"diff-files",
	"whatchanged",
]);

export function withNoExtDiffArgs(args: readonly string[]): readonly string[] {
	if (args.includes("--no-ext-diff")) return args;
	for (let i = 0; i < args.length; i++) {
		const token = args[i] ?? "";
		if (token === "--") break;
		if (
			token === "-C" ||
			token === "-c" ||
			token === "--git-dir" ||
			token === "--work-tree" ||
			token === "--config-env"
		) {
			i += 1;
			continue;
		}
		if (token.startsWith("-")) continue;
		if (DIFF_SUBCOMMANDS.has(token)) {
			return [...args.slice(0, i + 1), "--no-ext-diff", ...args.slice(i + 1)];
		}
		break;
	}
	return args;
}

const SAFE_GIT_REMOTE_CONFIG_ARGS: readonly string[] = COMMON_SAFE_ARGS;
export const SAFE_GIT_CONFIG_ARGS: readonly string[] = [
	...COMMON_SAFE_ARGS,
	"-c",
	"protocol.file.allow=never",
];

const DISALLOWED_CONFIG_KEY_RE =
	/^(?:diff\.external|diff\..*\.(?:command|textconv)|merge\..*\.driver|core\.(?:fsmonitor|hookspath|sshcommand|askpass|editor|alternaterefscommand|gitproxy|worktree)|gpg(?:\..+)?\.program|gpg\.ssh\.defaultkeycommand|gc\.recentobjectshook|remote\..*\.(?:uploadpack|receivepack|proxy|vcs))$/su;
const LFS_CLEAN_RE = /^git-lfs\s+clean(?:\s+--)?\s+%f$/u;
const LFS_SMUDGE_RE = /^git-lfs\s+smudge(?:\s+--skip)?(?:\s+--)?\s+%f$/u;
const LFS_PROCESS_RE = /^git-lfs\s+filter-process(?:\s+--skip)?$/u;

interface GitConfigEntry {
	readonly key: string;
	readonly value: string | undefined;
}

function isSafeGitLfsFilter(key: string, value: string | undefined): boolean {
	if (value === undefined) return false;
	const k = key.trim().toLowerCase();
	const v = value.trim();
	if (k === "filter.lfs.clean") return LFS_CLEAN_RE.test(v);
	if (k === "filter.lfs.smudge") return LFS_SMUDGE_RE.test(v);
	if (k === "filter.lfs.process") return LFS_PROCESS_RE.test(v);
	return k === "filter.lfs.required" && (v === "true" || v === "false");
}

export function isDisallowedGitConfigEntry(key: string, value?: string): boolean {
	const k = key.trim().toLowerCase();
	if (/^filter\..*\.(?:clean|smudge|process)$/su.test(k)) return !isSafeGitLfsFilter(k, value);
	if (k === "protocol.ext.allow" && value?.trim().toLowerCase() !== "never") return true;
	return DISALLOWED_CONFIG_KEY_RE.test(k);
}

export function isIncludePathKey(key: string): boolean {
	const k = key.trim().toLowerCase();
	return k === "include.path" || /^includeif\..*\.path$/su.test(k);
}

export const parseGitConfigNull = (buf: Buffer | string): readonly GitConfigEntry[] =>
	(typeof buf === "string" ? buf : buf.toString("utf8"))
		.split("\0")
		.filter(Boolean)
		.map((rec) => {
			const nl = rec.indexOf("\n");
			return nl === -1
				? { key: rec, value: undefined }
				: { key: rec.slice(0, nl), value: rec.slice(nl + 1) };
		});

const STATIC_NEUTRALIZED: readonly (readonly [string, string])[] =
	`core.fsmonitor=false|core.hooksPath=${NULL_DEVICE}|core.sshCommand=false|gpg.program=false|gpg.openpgp.program=false|gpg.ssh.program=false|gpg.x509.program=false|gpg.ssh.defaultKeyCommand=|gc.auto=0|maintenance.auto=false|gc.recentObjectsHook=|protocol.ext.allow=never|credential.helper=`
		.split("|")
		.map((item) => {
			const eq = item.indexOf("=");
			return [item.slice(0, eq), item.slice(eq + 1)] as const;
		});

function buildDynamicGitConfigEnv(
	entries: readonly GitConfigEntry[],
	baseEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(baseEnv ?? {})) {
		if (v !== undefined && k !== "GIT_CONFIG_COUNT" && !/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(k)) {
			out[k] = v;
		}
	}
	const overrides = new Map<string, string>(STATIC_NEUTRALIZED);
	for (const { key, value } of entries) {
		const lower = key.trim().toLowerCase();
		if (lower === "credential.helper" || /^credential\..*\.helper$/su.test(lower)) {
			overrides.set(key.trim(), "");
		} else if (/^filter\.([^.]+)\.(clean|smudge|process)$/su.test(lower)) {
			if (!isSafeGitLfsFilter(lower, value)) {
				overrides.set(key.trim(), "");
				overrides.set(
					`filter.${lower.slice("filter.".length, lower.lastIndexOf("."))}.required`,
					"false",
				);
			}
		} else if (
			/^diff\..*\.(?:textconv|command)$/su.test(lower) ||
			/^merge\..*\.driver$/su.test(lower) ||
			/^remote\..*\.(?:uploadpack|receivepack|proxy|vcs)$/su.test(lower)
		) {
			overrides.set(key.trim(), "");
		} else if (lower === "diff.external" || /^gpg\..+\.program$/su.test(lower)) {
			overrides.set(key.trim(), "false");
		}
	}
	// external(git-config-count): git -c splits on the first '=', so URL-scoped keys with '=' must use GIT_CONFIG_COUNT.
	let idx = 0;
	for (const [k, v] of overrides) {
		out[`GIT_CONFIG_KEY_${idx}`] = k;
		out[`GIT_CONFIG_VALUE_${idx}`] = v;
		idx += 1;
	}
	out.GIT_CONFIG_COUNT = String(idx);
	return out;
}

export function inspectAndNeutralizeGitEnvSync(
	cwd: string,
	options?: {
		readonly gitDir?: string;
		readonly allowRemoteTransport?: boolean;
		readonly extraEnv?: Readonly<Record<string, string | undefined>>;
	},
): { readonly argsPrefix: readonly string[]; readonly env: Record<string, string> } {
	const remote = options?.allowRemoteTransport === true;
	const env: Record<string, string | undefined> = {
		PATH: DEFAULT_PATH,
		...(remote ? SAFE_GIT_REMOTE_ENV_BASE : SAFE_GIT_ENV_BASE),
		...options?.extraEnv,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: NULL_DEVICE,
		GIT_CONFIG_PARAMETERS: "",
		...(remote
			? {}
			: { GIT_ALLOW_PROTOCOL: "", GIT_PROTOCOL_FROM_USER: "0", GIT_SSH_COMMAND: "false" }),
	};
	delete env.GIT_EXTERNAL_DIFF;
	delete env.GIT_SSH;
	const target = options?.gitDir ? ["--git-dir", options.gitDir] : ["-C", cwd];
	const qArgs = [
		...SAFE_GIT_CONFIG_ARGS,
		...target,
		"config",
		"--local",
		"--includes",
		"--list",
		"--null",
	];
	const queryRes = spawnSync("git", qArgs, {
		env: { PATH: DEFAULT_PATH, ...SAFE_GIT_ENV_BASE },
		maxBuffer: 8 * 1024 * 1024,
		timeout: 5_000,
	});
	const entries =
		queryRes.status === 0 && queryRes.stdout ? parseGitConfigNull(queryRes.stdout) : [];
	return {
		argsPrefix: remote ? SAFE_GIT_REMOTE_CONFIG_ARGS : SAFE_GIT_CONFIG_ARGS,
		env: buildDynamicGitConfigEnv(entries, env),
	};
}

const isContained = (rootReal: string, candidate: string): boolean => {
	const rel = relative(rootReal, candidate);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
};

export function createTwoStepWorktreeSync(options: {
	readonly repoTop: string;
	readonly worktreeDest: string;
	readonly targetRef: string;
	readonly branchName?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
}): { readonly checkout: string; readonly head: string } {
	const repoReal = realpathSync(options.repoTop);
	const base = inspectAndNeutralizeGitEnvSync(
		repoReal,
		options.env ? { extraEnv: options.env } : undefined,
	);
	const run = (cwd: string, args: readonly string[]) => {
		const res = spawnSync("git", [...base.argsPrefix, "-C", cwd, ...args], {
			env: base.env,
			maxBuffer: 8 * 1024 * 1024,
			timeout: 30_000,
		});
		if (res.error || res.status !== 0)
			throw new Error(
				res.stderr?.toString("utf8").trim() || res.error?.message || `git ${args[0]} failed`,
			);
		return res.stdout?.toString("utf8").trim() ?? "";
	};
	const head = run(repoReal, [
		"rev-parse",
		"--verify",
		"--quiet",
		"--end-of-options",
		`${options.targetRef}^{commit}`,
	]);
	run(
		repoReal,
		options.branchName
			? ["worktree", "add", "--no-checkout", "-b", options.branchName, options.worktreeDest, head]
			: ["worktree", "add", "--no-checkout", "--detach", options.worktreeDest, head],
	);
	try {
		const wtReal = realpathSync(options.worktreeDest);
		const wtGitDirRaw = run(wtReal, ["rev-parse", "--git-dir"]);
		const wtGitDir = realpathSync(
			isAbsolute(wtGitDirRaw) ? wtGitDirRaw : resolve(wtReal, wtGitDirRaw),
		);
		const wtConfigPath = join(wtGitDir, "config.worktree");
		if (
			existsSync(wtConfigPath) &&
			lstatSync(wtConfigPath).isSymbolicLink() &&
			!isContained(wtGitDir, realpathSync(wtConfigPath))
		) {
			throw new Error("Unsafe config.worktree symlink");
		}
		const cfgQueries: (readonly string[])[] = [
			[
				...SAFE_GIT_CONFIG_ARGS,
				"-C",
				wtReal,
				"config",
				"--local",
				"--includes",
				"--list",
				"--null",
			],
			...(existsSync(wtConfigPath)
				? [
						[
							"--no-replace-objects",
							"config",
							"--file",
							wtConfigPath,
							"--includes",
							"--list",
							"--null",
						],
					]
				: []),
		];
		for (const cfgArgs of cfgQueries) {
			const cfgRes = spawnSync("git", cfgArgs, {
				env: { PATH: DEFAULT_PATH, ...SAFE_GIT_ENV_BASE },
				maxBuffer: 8 * 1024 * 1024,
				timeout: 5_000,
			});
			if (cfgRes.status !== 0) throw new Error("Failed to inspect worktree git configuration");
			for (const entry of parseGitConfigNull(cfgRes.stdout ?? Buffer.alloc(0))) {
				const lower = entry.key.trim().toLowerCase();
				if (lower === "core.worktree" && entry.value !== undefined) {
					if (realpathSync(resolve(wtGitDir, entry.value)) !== wtReal)
						throw new Error("Unsafe core.worktree target");
					continue;
				}
				if (isDisallowedGitConfigEntry(entry.key, entry.value))
					throw new Error(`Disallowed worktree git config key: ${entry.key}`);
				if (isIncludePathKey(entry.key) && entry.value !== undefined) {
					const inc = resolve(dirname(wtConfigPath), entry.value);
					if (!isContained(wtGitDir, inc) && !isContained(dirname(wtGitDir), inc))
						throw new Error(`Unsafe worktree include path: ${entry.value}`);
				}
			}
		}
		run(wtReal, ["reset", "--hard", head]);
		const indexRel = run(wtReal, ["rev-parse", "--git-path", "index"]);
		if (!existsSync(isAbsolute(indexRel) ? indexRel : resolve(wtReal, indexRel)))
			throw new Error("Worktree index missing after checkout");
		return { checkout: wtReal, head };
	} catch (error) {
		for (const rmArgs of [
			["worktree", "remove", "--force", options.worktreeDest],
			...(options.branchName ? [["branch", "-D", options.branchName]] : []),
		])
			spawnSync("git", [...base.argsPrefix, "-C", repoReal, ...rmArgs], {
				env: base.env,
				timeout: 15_000,
			});
		try {
			rmSync(options.worktreeDest, { recursive: true, force: true });
		} catch {}
		throw error;
	}
}
