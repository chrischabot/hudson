declare const HUDSON_VERSION: string | undefined;
declare const HUDSON_COMMIT: string | undefined;
declare const HUDSON_BUILD_TIME: string | undefined;
declare const HUDSON_LIBC: string | undefined;

const HUDSON_CLI_VERSION = "0.1.0";

export const HUDSON_CLI_PROTOCOL_SUMMARY = Object.freeze({
	sspMajor: 1,
	sspMinor: 2,
	sspMinMinor: 0,
	rpVersion: "1.0",
	bpVersion: "1.0",
	hubSubprotocol: "hudson.hub.v1",
});

export const CLI_EXIT_CODES = Object.freeze({
	clean: 0,
	failed: 1,
	usage: 64,
	releaseInvalid: 65,
	serviceUnavailable: 69,
	storageFailure: 70,
	threadLocked: 73,
	cannotWrite: 74,
	temporaryFailure: 75,
	handshakeRefused: 76,
	incompatible: 78,
	executableUnusable: 126,
	commandNotFound: 127,
	sigint: 130,
});

export const BASELINE_CLI_ROOT_VERBS = [
	"init",
	"attach",
	"thread",
	"harness",
	"inference",
	"approval",
	"stop",
	"pause",
	"resume",
	"daemon",
	"service",
	"status",
	"update",
	"uninstall",
	"runner",
	"broker",
	"sandbox",
	"container",
	"container-init",
	"guest-link",
	"hub",
	"login",
	"recover",
	"join",
	"enrol",
	"identity",
	"codex-token",
	"project",
	"memory",
	"channel",
	"events",
	"export",
	"audit",
	"bugreport",
	"symbolicate",
	"doctor",
	"env",
	"proxy",
	"helper",
	"sqlite-reader",
	"git-credential",
	"git-output",
	"gh-proxy",
	"ssh-askpass",
] as const;

export type BaselineCliRootVerb = (typeof BASELINE_CLI_ROOT_VERBS)[number];

const INTERACTIVE_CLI_VERBS = ["tui"] as const;
type InteractiveCliVerb = (typeof INTERACTIVE_CLI_VERBS)[number];

type CliRootVerb = BaselineCliRootVerb | InteractiveCliVerb;

export const CLI_ROOT_SWITCHES = ["-h", "--help", "--version"] as const;

export const RUNNER_MAINT_OPERATIONS = [
	"capabilities",
	"fork-copy",
	"patch",
	"release",
	"tombstone",
	"check",
	"export",
	"import-verify",
	"inspect-custody",
	"salvage",
	"owner-export",
	"set-epoch",
	"activate",
] as const;

export type RunnerMaintOperation = (typeof RUNNER_MAINT_OPERATIONS)[number];

type CliVerbCategory =
	| "Conversations"
	| "Host and service"
	| "Account and devices"
	| "Projects and channels"
	| "Diagnostics";

interface CliVerbDescriptor {
	readonly name: CliRootVerb;
	readonly category: CliVerbCategory;
	readonly summary: string;
	readonly internal?: true;
}

export const CLI_VERB_DESCRIPTORS: readonly CliVerbDescriptor[] = Object.freeze([
	{
		name: "init",
		category: "Conversations",
		summary: "Start Hudson, sign in, and set up your account with its Chief.",
	},
	{
		name: "tui",
		category: "Conversations",
		summary: "Open the terminal interface.",
	},
	{
		name: "attach",
		category: "Conversations",
		summary: "Show a thread's conversation and follow new messages as they arrive.",
	},
	{
		name: "thread",
		category: "Conversations",
		summary: "List, create, message, rename, fork, rewind, move, export and delete threads.",
	},
	{
		name: "approval",
		category: "Conversations",
		summary: "List and answer the approvals Hudson is waiting for.",
	},
	{
		name: "stop",
		category: "Conversations",
		summary: "Stop the run in progress in a thread.",
	},
	{
		name: "pause",
		category: "Conversations",
		summary: "Pause all agent work on this host, or one thread, agent, staff member or project.",
	},
	{
		name: "resume",
		category: "Conversations",
		summary: "Resume work paused with hudson pause.",
	},
	{
		name: "harness",
		category: "Conversations",
		summary:
			"List the coding harnesses (Hudson, Codex, Claude, Antigravity), sign them in, and switch a thread between them.",
	},
	{
		name: "inference",
		category: "Account and devices",
		summary: "Sign in to or out of your ChatGPT subscription and show its status.",
	},
	{
		name: "status",
		category: "Host and service",
		summary: "Show whether Hudson is running and set up, with thread and approval counts.",
	},
	{
		name: "daemon",
		category: "Host and service",
		summary: "Run the Hudson daemon in the foreground, or show whether it is running.",
	},
	{
		name: "service",
		category: "Host and service",
		summary: "Install, remove, start, stop or restart the background service, or show its status.",
	},
	{
		name: "update",
		category: "Host and service",
		summary: "Check for, apply or roll back Hudson updates.",
	},
	{
		name: "uninstall",
		category: "Host and service",
		summary:
			"Stop Hudson and remove its service and binaries, keeping your data; --purge --yes also deletes the Hudson home.",
	},
	{
		name: "container",
		category: "Host and service",
		summary: "List container engines and manage container hosts.",
	},
	{
		name: "runner",
		category: "Host and service",
		summary: "Per-thread worker the daemon starts.",
		internal: true,
	},
	{
		name: "broker",
		category: "Host and service",
		summary: "Capability broker the daemon starts.",
		internal: true,
	},
	{
		name: "sandbox",
		category: "Host and service",
		summary: "Manage remote sandbox keepers, checkpoints, and lifecycle state.",
		internal: true,
	},
	{
		name: "container-init",
		category: "Host and service",
		summary: "Bootstrap a container guest before handing off to the daemon.",
		internal: true,
	},
	{
		name: "guest-link",
		category: "Host and service",
		summary: "Relay mission traffic between a container guest and its parent host.",
		internal: true,
	},
	{
		name: "login",
		category: "Account and devices",
		summary: "Sign this host in to your Hudson account with a device code.",
	},
	{
		name: "join",
		category: "Account and devices",
		summary: "Join an existing Hudson account from a new host with an invitation.",
	},
	{
		name: "recover",
		category: "Account and devices",
		summary: "Recover this host's account membership with a recovery code.",
	},
	{
		name: "enrol",
		category: "Account and devices",
		summary: "Enrol this host from an enrolment document on standard input.",
	},
	{
		name: "hub",
		category: "Account and devices",
		summary: "Show or manage this host's link to your Hudson account.",
	},
	{
		name: "identity",
		category: "Account and devices",
		summary: "Show this host's identity and key fingerprint.",
	},
	{
		name: "codex-token",
		category: "Account and devices",
		summary: "Print the Codex subscription grant for the Codex harness.",
		internal: true,
	},
	{
		name: "project",
		category: "Projects and channels",
		summary: "List projects, read and operate on them, and open the owner room in a browser.",
	},
	{
		name: "memory",
		category: "Projects and channels",
		summary: "List the memory entries of your account or a project.",
	},
	{
		name: "channel",
		category: "Projects and channels",
		summary: "Connect messaging channels and manage who can reach Hudson through them.",
	},
	{
		name: "events",
		category: "Projects and channels",
		summary:
			"Create webhook event sources and the rules that route, mute, or reshape their events.",
	},
	{
		name: "export",
		category: "Projects and channels",
		summary: "Export your account or one thread as JSON with SHA-256 checksums.",
	},
	{
		name: "doctor",
		category: "Diagnostics",
		summary: "Check the daemon, storage, sign-in, and channels for problems.",
	},
	{
		name: "bugreport",
		category: "Diagnostics",
		summary: "Write a redacted diagnostic bundle to attach to a bug report.",
	},
	{
		name: "audit",
		category: "Diagnostics",
		summary: "Query, verify, or purge the signed audit log.",
	},
	{
		name: "env",
		category: "Diagnostics",
		summary: "Show where Hudson keeps its files, or rediscover installed tools.",
	},
	{
		name: "symbolicate",
		category: "Diagnostics",
		summary: "Rewrite the stack frames in a crash record using a release's source maps.",
	},
	{
		name: "proxy",
		category: "Diagnostics",
		summary: "Transport proxy for remote host sessions.",
		internal: true,
	},
	{
		name: "helper",
		category: "Diagnostics",
		summary: "Bundled helpers for policy budgets, toolbox resolution and child pipes.",
		internal: true,
	},
	{
		name: "sqlite-reader",
		category: "Diagnostics",
		summary: "Read-only SQLite snapshot reader the daemon starts.",
		internal: true,
	},
	{
		name: "git-credential",
		category: "Diagnostics",
		summary: "Git credential helper used inside workspaces.",
		internal: true,
	},
	{
		name: "git-output",
		category: "Diagnostics",
		summary: "Git output filter used by brokered repository operations.",
		internal: true,
	},
	{
		name: "gh-proxy",
		category: "Diagnostics",
		summary: "GitHub CLI proxy enforcing repository grants.",
		internal: true,
	},
	{
		name: "ssh-askpass",
		category: "Diagnostics",
		summary: "SSH askpass helper for brokered host credentials.",
		internal: true,
	},
]);

const BASELINE_VERB_SET: ReadonlySet<string> = new Set(BASELINE_CLI_ROOT_VERBS);
const RUNNER_MAINT_SET: ReadonlySet<string> = new Set(RUNNER_MAINT_OPERATIONS);

function isBaselineCliRootVerb(value: string): value is BaselineCliRootVerb {
	return BASELINE_VERB_SET.has(value);
}

export function isRunnerMaintOperation(value: string): value is RunnerMaintOperation {
	return RUNNER_MAINT_SET.has(value);
}

export const usage = [
	"Usage: hudson <command> [arguments]",
	"       hudson <command> --help",
	"       hudson --version [--json]",
	"       hudson --help",
].join("\n");

type ParsedCliCommand =
	| { readonly kind: "version"; readonly json: boolean }
	| { readonly kind: "help" }
	| { readonly kind: "tui"; readonly args: readonly string[] }
	| {
			readonly kind: "verb";
			readonly command: BaselineCliRootVerb;
			readonly args: readonly string[];
	  }
	| { readonly kind: "usage"; readonly exitCode: 64; readonly reason: string };

export function parseCommand(argv: readonly string[]): ParsedCliCommand {
	const first = argv[0];
	const rest = argv.slice(1);
	if (first === undefined) {
		return {
			kind: "usage",
			exitCode: 64,
			reason: "No command specified.",
		};
	}
	if (first === "-h" || first === "--help") {
		if (rest.length > 0) {
			return {
				kind: "usage",
				exitCode: 64,
				reason: `Unexpected argument for ${first}: ${rest[0]}`,
			};
		}
		return { kind: "help" };
	}
	if (first === "--version") {
		if (rest.length === 0) {
			return { kind: "version", json: false };
		}
		if (rest.length === 1 && rest[0] === "--json") {
			return { kind: "version", json: true };
		}
		return {
			kind: "usage",
			exitCode: 64,
			reason: `Unexpected argument for --version: ${rest.join(" ")}`,
		};
	}
	if (first === "version") {
		return {
			kind: "usage",
			exitCode: 64,
			reason: "Use 'hudson --version' (or 'hudson --version --json') instead of 'hudson version'.",
		};
	}
	if (first === "tui") {
		return { kind: "tui", args: rest };
	}
	if (isBaselineCliRootVerb(first)) {
		return { kind: "verb", command: first, args: rest };
	}
	if (first.startsWith("-")) {
		return {
			kind: "usage",
			exitCode: 64,
			reason: `Unknown switch: ${first}`,
		};
	}
	return {
		kind: "usage",
		exitCode: 64,
		reason: `Unknown command: ${first}`,
	};
}

export function resolveCliVersion(): string {
	return typeof HUDSON_VERSION === "string" && HUDSON_VERSION.length > 0
		? HUDSON_VERSION
		: HUDSON_CLI_VERSION;
}

interface CliVersionPayload {
	readonly version: string;
	readonly commit: string;
	readonly rp: string;
	readonly bp: string;
	readonly hubSubprotocol: string;
	readonly ssp: {
		readonly major: number;
		readonly min: number;
		readonly max: number;
	};
	readonly bun: string;
	readonly revision: string;
	readonly platform: NodeJS.Platform;
	readonly arch: string;
	readonly libc: string;
	readonly buildTime: string | null;
	readonly nodeEnv: string;
}

function buildVersionPayload(version = resolveCliVersion()): CliVersionPayload {
	const bunRuntime = (
		globalThis as { readonly Bun?: { readonly version?: string; readonly revision?: string } }
	).Bun;
	return {
		version,
		commit: typeof HUDSON_COMMIT === "string" ? HUDSON_COMMIT : "development",
		rp: HUDSON_CLI_PROTOCOL_SUMMARY.rpVersion,
		bp: HUDSON_CLI_PROTOCOL_SUMMARY.bpVersion,
		hubSubprotocol: HUDSON_CLI_PROTOCOL_SUMMARY.hubSubprotocol,
		ssp: {
			major: HUDSON_CLI_PROTOCOL_SUMMARY.sspMajor,
			min: HUDSON_CLI_PROTOCOL_SUMMARY.sspMinMinor,
			max: HUDSON_CLI_PROTOCOL_SUMMARY.sspMinor,
		},
		bun: bunRuntime?.version ?? "unknown",
		revision: bunRuntime?.revision ?? "unknown",
		platform: process.platform,
		arch: process.arch,
		libc:
			typeof HUDSON_LIBC === "string"
				? HUDSON_LIBC
				: process.platform === "darwin"
					? "libSystem"
					: "unknown",
		buildTime: typeof HUDSON_BUILD_TIME === "string" ? HUDSON_BUILD_TIME : null,
		nodeEnv: process.env.NODE_ENV ?? "development",
	};
}

export function formatVersionText(version: string, json: boolean): string {
	const info = buildVersionPayload(version);
	if (json) {
		return JSON.stringify(info);
	}
	return [
		`Hudson ${info.version} (${info.commit}), RP/${info.rp}, SSP/${info.ssp.major} minors ${info.ssp.min}-${info.ssp.max}`,
		`Bun ${info.bun}+${info.revision}, ${info.platform} ${info.arch} ${info.libc}, ${info.nodeEnv}, built ${info.buildTime ?? "from source"}`,
	].join("\n");
}

export function formatHelpText(): string {
	const categories: readonly CliVerbCategory[] = [
		"Conversations",
		"Host and service",
		"Account and devices",
		"Projects and channels",
		"Diagnostics",
	];
	const lines: string[] = [`Hudson ${resolveCliVersion()}`, "", usage];
	for (const category of categories) {
		lines.push("", `${category}:`);
		for (const verb of CLI_VERB_DESCRIPTORS) {
			if (verb.category !== category || verb.internal) continue;
			lines.push(`  ${verb.name.padEnd(12)} ${verb.summary}`);
		}
	}
	lines.push("", "Start with hudson init, then hudson tui or hudson project open.");
	return lines.join("\n");
}
