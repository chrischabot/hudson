import { posix as posixPath } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	type DecideEffect,
	type DecisionRequest,
	predicateProbability,
} from "@hudson/shared/decisions";
import * as Effect from "effect/Effect";
import {
	type Command,
	type CommandArgument,
	forEachChild,
	parse,
	type Redirection,
	type Function as ShellFunction,
	type SyntaxNode,
	type Word,
	type WordPart,
} from "unbash";
import {
	isInsideRoot,
	neverMatch,
	resolveShellTarget,
	shellDeviceTargets,
	shellFlag,
	shellOperands,
} from "./never.ts";
import {
	type ActionDescriptor,
	type ActionDigest,
	type ActionSource,
	type CheckpointTarget,
	type ClassifiedAction,
	type EffectContext,
	type MessageFacts,
	type MoneyAmount,
	type ParsedShell,
	PolicyError,
	type ShellEnvironment,
	type ShellInspection,
	type ShellPattern,
	type SimpleCommand,
	type SpendPreauthorisation,
	type ToolFacts,
	type ToolPattern,
} from "./types.ts";

interface DigestContext {
	readonly thread: string;
	readonly conversation: string;
	readonly agent: string;
}

interface DigestInput extends DigestContext {
	readonly tool: string;
	readonly args: unknown;
}

export function computeActionDigest(
	toolName: string,
	args: unknown,
	context: DigestContext,
): ActionDigest {
	const canonicalArgs = canonicalJson(args);
	const envelope = `{"agent":${canonicalJson(context.agent)},"args":${canonicalArgs},"conversation":${canonicalJson(context.conversation)},"thread":${canonicalJson(context.thread)},"tool":${canonicalJson(toolName)},"v":1}`;
	const digest = sha256Hex(envelope);
	return {
		v: 1,
		digest,
		tool: toolName,
		thread: context.thread,
		conversation: context.conversation,
		agent: context.agent,
		canonicalArgs,
	};
}

export function argsDigest(input: DigestInput): string {
	return computeActionDigest(input.tool, input.args, input).digest;
}

export type DeclaredEffect<Args> = (
	args: Args,
	ctx: EffectContext,
) => ActionDescriptor | "internal" | null;

export function classifyActionSync<Args>(call: {
	readonly source: ActionSource;
	readonly effect?: DeclaredEffect<Args>;
	readonly args: Args;
	readonly ctx: EffectContext;
}): ClassifiedAction {
	const source = call.source;
	if (source.kind === "computer_js") {
		return {
			kind: "computer_js",
			route: "computer",
			scriptHash: sha256Hex(source.script),
			script: source.script,
		};
	}
	if (source.kind === "agent_message" && source.sameAccount) {
		return { kind: "internal" };
	}
	let descriptor: ActionDescriptor | "internal" | null | undefined;
	try {
		descriptor = call.effect?.(call.args, call.ctx);
	} catch {
		return { kind: "unclassified" };
	}
	if (!descriptor) return { kind: "unclassified" };
	if (descriptor === "internal") return { kind: "internal" };
	if (source.kind === "shell") {
		return { kind: "described", descriptor: { ...descriptor, class: "B", route: "shell" } };
	}
	if (source.kind === "mcp" && descriptor.class !== "D" && !descriptor.channelKind) {
		const hints = source.annotations;
		const actionClass = hints.readOnlyHint ? "A2" : hints.destructiveHint ? "E" : "C1";
		return { kind: "described", descriptor: { ...descriptor, class: actionClass } };
	}
	return { kind: "described", descriptor };
}

const PREFIX_OPTIONS: Readonly<Record<string, readonly string[]>> = {
	sudo: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from"],
	env: ["-u", "--unset", "-C", "--chdir"],
	nohup: [],
	time: ["-o", "--output", "-f", "--format"],
	nice: ["-n", "--adjustment"],
	xargs: ["-I", "-n", "-P", "-s", "-L", "-E", "-a", "-d"],
};

const ENV_ASSIGN_RE = /^[a-zA-Z_][a-zA-Z_0-9]*(?:\[[^\]]*\])?\+?=/u;
const UNPARSED_ARRAY_LITERAL_RE = /^[a-zA-Z_][a-zA-Z_0-9]*\+?=\(/u;
const SUBSTITUTION_RE = /[$`]|[<>]\(/u;
const PLAIN_WORD_RE = /^[^'"\\$`~*?[{@+!]*$/u;
const SIMPLY_QUOTED_WORD_RE = /^(?:[^'"\\$`~*?[{@+!]|'[^']*'|"[^"\\$`]*")*$/u;
const QUOTED_SPAN_RE = /'([^']*)'|"([^"]*)"/gu;
const WRITE_REDIRECTS: ReadonlySet<string> = new Set([">", ">|", "&>", ">>", "&>>", "<>"]);
const MAX_SHELL_DEPTH = 64;
const BASE_SHELL_STEPS = 25_000;

function parseLimit(message: string): PolicyError {
	return new PolicyError({ code: "parse_limit_exceeded", message });
}

function expandParts(parts: readonly WordPart[], env: ShellEnvironment): string {
	let value = "";
	let pattern = false;
	for (const part of parts) {
		switch (part.type) {
			case "Literal":
			case "SingleQuoted":
			case "AnsiCQuoted":
				value += part.value;
				break;
			case "DoubleQuoted":
				value += expandParts(part.parts, env);
				break;
			case "SimpleExpansion":
			case "ParameterExpansion": {
				const plain =
					part.type === "SimpleExpansion" || !(part.operation || part.prefix || part.index);
				const name = part.type === "SimpleExpansion" ? part.text.slice(1) : part.parameter;
				value += !plain
					? "\0"
					: name === "HOME"
						? env.home
						: name === "HUDSON_HOME"
							? env.hudsonHome
							: "\0";
				break;
			}
			case "Glob":
			case "ExtendedGlob":
			case "BraceExpansion":
				value += part.text;
				pattern = true;
				break;
			default:
				value += "\0";
		}
	}
	return pattern ? `${value}\0` : value;
}

function isUnparsedArrayLiteral(word: Word): boolean {
	return UNPARSED_ARRAY_LITERAL_RE.test(word.text) && !word.parts;
}

function wordValue(word: Word, env: ShellEnvironment): string {
	if (PLAIN_WORD_RE.test(word.text)) return word.text;
	if (SIMPLY_QUOTED_WORD_RE.test(word.text)) {
		return word.text.replace(QUOTED_SPAN_RE, (_, single = "", double = "") => single + double);
	}
	if (isUnparsedArrayLiteral(word)) return `${word.text.slice(0, word.text.indexOf("=") + 1)}\0`;
	const value = word.parts ? expandParts(word.parts, env) : word.value;
	return word.text === "~" || word.text.startsWith("~/") ? env.home + value.slice(1) : value;
}

function argumentValue(arg: CommandArgument, env: ShellEnvironment): string {
	if (arg.type === "Word") return wordValue(arg, env);
	const value = arg.value.type === "Word" ? wordValue(arg.value, env) : "\0";
	return arg.text.slice(0, arg.value.pos - arg.pos) + value;
}

function buildSimpleCommand(
	node: Command,
	env: ShellEnvironment,
	pipedStdin: string,
): SimpleCommand | undefined {
	const words = node.name ? [wordValue(node.name, env)] : [];
	const writes: string[] = [];
	let stdin = pipedStdin;
	const redirect = (entry: Redirection): void => {
		if (entry.type === "HereString" && entry.target) stdin = wordValue(entry.target, env);
		if (entry.type === "Redirect" && entry.target && WRITE_REDIRECTS.has(entry.operator)) {
			writes.push(wordValue(entry.target, env));
		}
	};
	for (const entry of node.prefix) {
		if (entry.type !== "Assignment") redirect(entry);
	}
	for (const entry of node.suffix) {
		if (entry.type === "Word" || entry.type === "Assignment") words.push(argumentValue(entry, env));
		else redirect(entry);
	}
	if (words.length === 0 && writes.length === 0) return undefined;
	const executable = (raw: string | undefined): string => {
		if (!raw) return "";
		const pathName = raw.includes("/") ? resolveShellTarget(raw, env) : raw;
		const mapped = pathName ? (env.realPaths?.get(pathName) ?? pathName) : "";
		return mapped ? posixPath.basename(mapped) : "";
	};
	let offset = 0;
	let program = executable(words[offset++]);
	while (Object.hasOwn(PREFIX_OPTIONS, program)) {
		const options = PREFIX_OPTIONS[program] ?? [];
		let next = words[offset];
		while (next !== undefined) {
			if (next === "--") {
				offset++;
				break;
			}
			if (next.startsWith("-")) {
				offset += options.includes(next) ? 2 : 1;
			} else if ((program === "env" || program === "sudo") && ENV_ASSIGN_RE.test(next)) {
				offset++;
			} else {
				break;
			}
			next = words[offset];
		}
		program = executable(words[offset++]);
	}
	return { cwd: env.cwd, program, args: words.slice(offset), writes, stdin };
}

function isRecursiveFanout(fn: ShellFunction): boolean {
	if (fn.body.type !== "BraceGroup" && fn.body.type !== "Subshell") return false;
	const name = fn.name.value;
	let found = false;
	const search = (node: SyntaxNode): void => {
		if (found) return;
		if (
			node.type === "Statement" &&
			node.background &&
			node.command.type === "Pipeline" &&
			node.command.commands.every((child) => child.type === "Command" && child.name?.value === name)
		) {
			found = true;
			return;
		}
		forEachChild(node, search);
	};
	search(fn.body);
	return found;
}

const NESTED_NODES: ReadonlySet<SyntaxNode["type"]> = new Set([
	"CommandExpansion",
	"ProcessSubstitution",
	"ArithmeticCommandExpansion",
	"Subshell",
	"BraceGroup",
	"If",
	"While",
	"For",
	"Select",
	"Case",
	"ArithmeticFor",
	"Coproc",
]);

function readShell(source: string, env: ShellEnvironment): ParsedShell {
	const script = parse(source);
	if (script.errors?.some((error) => error.message.startsWith("maximum"))) {
		throw parseLimit("Shell inspection exceeded maximum nesting depth");
	}
	const commands: SimpleCommand[] = [];
	const functions = new Map<string, ShellFunction>();
	const visiting = new Set<string>();
	const maxSteps = BASE_SHELL_STEPS + 8 * source.length;
	let steps = 0;
	let depth = 0;
	let forkBomb = false;

	const nested = <A>(run: () => A): A => {
		if (++depth > MAX_SHELL_DEPTH)
			throw parseLimit("Shell inspection exceeded maximum nesting depth");
		try {
			return run();
		} finally {
			depth--;
		}
	};

	const visitChildren = (node: SyntaxNode, location: ShellEnvironment): void => {
		forEachChild(node, (child) => {
			visit(child, location);
		});
	};

	function runCommand(
		node: Command,
		location: ShellEnvironment,
		pipedStdin: string,
	): { readonly env: ShellEnvironment; readonly command?: SimpleCommand } {
		visitChildren(node, location);
		for (const entry of node.suffix) {
			if (entry.type === "Word" && isUnparsedArrayLiteral(entry))
				visit(parse(entry.text), location);
		}
		const command = buildSimpleCommand(node, location, pipedStdin);
		if (!command) return { env: location };
		commands.push(command);
		const fn = functions.get(command.program);
		if (fn && !visiting.has(command.program)) {
			forkBomb ||= isRecursiveFanout(fn);
			visiting.add(command.program);
			try {
				return { env: nested(() => visit(fn.body, location)), command };
			} finally {
				visiting.delete(command.program);
			}
		}
		if (command.program === "cd") {
			const dest = shellOperands(command.args)[0] ?? location.home;
			return { env: { ...location, cwd: resolveShellTarget(dest, location) ?? "\0" }, command };
		}
		return { env: location, command };
	}

	function visit(node: SyntaxNode, location: ShellEnvironment): ShellEnvironment {
		if (++steps > maxSteps)
			throw parseLimit("Shell inspection exceeded maximum parser step budget");
		switch (node.type) {
			case "Script":
			case "CompoundList": {
				let current = location;
				for (const statement of node.commands) current = visit(statement, current);
				return current;
			}
			case "Statement": {
				const next = visit(node.command, location);
				return node.background ? location : next;
			}
			case "Command":
				return runCommand(node, location, "").env;
			case "Word":
				if (SUBSTITUTION_RE.test(node.text)) visitChildren(node, location);
				return location;
			case "Function":
				functions.set(node.name.value, node);
				return location;
			case "BraceGroup":
				return nested(() => visit(node.body, location));
			case "Redirected": {
				const next = visit(node.command, location);
				for (const redirect of node.redirects) visitChildren(redirect, location);
				return next;
			}
			case "AndOr": {
				let before = location;
				let after = location;
				for (const [index, child] of node.commands.entries()) {
					const current = node.operators[index - 1] === "||" ? before : after;
					before = current;
					after = visit(child, current);
				}
				return before.cwd === after.cwd ? after : { ...location, cwd: "\0" };
			}
			case "Pipeline": {
				let previous: SimpleCommand | undefined;
				for (const child of node.commands) {
					if (child.type !== "Command") {
						visit(child, location);
						previous = undefined;
						continue;
					}
					const piped =
						previous?.program === "echo" || previous?.program === "printf"
							? previous.args.join(" ")
							: "";
					previous = runCommand(child, location, piped).command;
				}
				return location;
			}
			default:
				if (NESTED_NODES.has(node.type)) nested(() => visitChildren(node, location));
				else visitChildren(node, location);
				return location;
		}
	}

	visit(script, env);
	return { commands, forkBomb };
}

const PAYMENT_PROCESSORS: ReadonlySet<string> = new Set([
	"api.stripe.com",
	"api.paypal.com",
	"api.adyen.com",
	"connect.squareup.com",
	"api.wise.com",
	"api.mollie.com",
]);

const STRIPE_RESOURCES: ReadonlySet<string> = new Set([
	"charges",
	"refunds",
	"transfers",
	"payouts",
	"payment_intents",
	"subscriptions",
	"invoices",
]);

const STRIPE_ACTIONS: ReadonlySet<string> = new Set([
	"create",
	"capture",
	"confirm",
	"pay",
	"refund",
	"reverse",
]);

const CLOUD_TOOLS: ReadonlySet<string> = new Set([
	"aws",
	"gcloud",
	"az",
	"doctl",
	"fly",
	"vercel",
	"wrangler",
]);

const PUSH_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"-o",
	"--push-option",
	"--receive-pack",
	"--exec",
	"--repo",
]);

const KUBECTL_DESTRUCTIVE_TARGETS: ReadonlySet<string> = new Set([
	"namespace",
	"namespaces",
	"ns",
	"pv",
	"pvc",
	"persistentvolume",
	"persistentvolumeclaim",
	"--all",
	"-f",
	"--filename",
	"-k",
	"--kustomize",
]);

function matchesPaymentApi(program: string, args: readonly string[]): boolean {
	if (program === "stripe") {
		return STRIPE_RESOURCES.has(args[0] ?? "") && STRIPE_ACTIONS.has(args[1] ?? "");
	}
	if (program !== "curl" && program !== "wget" && program !== "http" && program !== "httpie") {
		return false;
	}
	let method = program === "wget" && args.some((arg) => arg.startsWith("--post-")) ? "POST" : "GET";
	let explicit: string | undefined;
	let processor = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "-X" || arg === "--request" || arg === "--method") {
			explicit = args[i + 1]?.toUpperCase();
		} else if (arg.startsWith("-X") && arg.length > 2) {
			explicit = arg.slice(2).toUpperCase();
		} else if (arg.startsWith("--request=") || arg.startsWith("--method=")) {
			explicit = arg.slice(arg.indexOf("=") + 1).toUpperCase();
		} else if (
			arg.startsWith("--data") ||
			arg.startsWith("--form") ||
			arg.startsWith("-d") ||
			arg.startsWith("-F") ||
			arg === "--json"
		) {
			method = "POST";
		} else if (arg === "-G" || arg === "--get") {
			explicit = "GET";
		} else if (
			(program === "http" || program === "httpie") &&
			(arg === "GET" || arg === "POST" || arg === "DELETE" || arg === "PATCH" || arg === "PUT")
		) {
			explicit = arg;
		}
		const value = arg.startsWith("--url=") ? arg.slice(6) : arg;
		if (!value.includes(".") || value.startsWith("-")) continue;
		if (!value.includes("://") && !PAYMENT_PROCESSORS.has(value.split("/")[0] ?? "")) continue;
		try {
			const hostname = new URL(value.includes("://") ? value : `https://${value}`).hostname;
			if (PAYMENT_PROCESSORS.has(hostname)) processor = true;
		} catch {}
	}
	return processor && (explicit ?? method) !== "GET";
}

function isProtectedBranch(name: string, env: ShellEnvironment): boolean {
	const stripped = name.slice(name.lastIndexOf(":") + 1);
	const branch = stripped.startsWith("refs/heads/")
		? stripped.slice("refs/heads/".length)
		: stripped;
	return (
		branch === env.defaultBranch ||
		branch === "main" ||
		branch === "master" ||
		branch === "trunk" ||
		branch.startsWith("release") ||
		branch.startsWith("prod")
	);
}

function matchesVcsForce(command: SimpleCommand, env: ShellEnvironment): boolean {
	const { program, args } = command;
	if (program === "gh") {
		return (args[0] === "repo" || args[0] === "release") && args[1] === "delete";
	}
	if (program !== "git") return false;
	if (env.hasRemote && args.some((arg) => arg === "filter-repo" || arg === "filter-branch")) {
		return true;
	}
	const push = args.indexOf("push");
	if (push < 0) return false;
	const options = args.slice(push + 1);
	if (options.includes("--mirror")) return true;
	if (
		!shellFlag(options, "fd", "--delete") &&
		!options.some(
			(arg) =>
				arg === "--force" ||
				arg === "--force-with-lease" ||
				arg.startsWith("--force-with-lease=") ||
				arg.startsWith("+") ||
				arg.startsWith(":"),
		)
	) {
		return false;
	}
	const positionals: string[] = [];
	let explicitRepo = false;
	let stopFlags = false;
	for (let i = 0; i < options.length; i++) {
		const arg = options[i] ?? "";
		if (!stopFlags && arg === "--") {
			stopFlags = true;
			continue;
		}
		if (!stopFlags && arg.startsWith("-")) {
			if (arg.startsWith("--repo=")) {
				explicitRepo = true;
				continue;
			}
			if (PUSH_VALUE_OPTIONS.has(arg)) {
				if (arg === "--repo") explicitRepo = true;
				i++;
			}
			continue;
		}
		positionals.push(arg);
	}
	const refs = explicitRepo ? positionals : positionals.slice(1);
	if (options.includes("--all")) return true;
	if (!refs.length) return isProtectedBranch(env.currentBranch ?? env.defaultBranch ?? "main", env);
	return refs.some((ref) =>
		isProtectedBranch(
			ref === "HEAD" ? (env.currentBranch ?? "HEAD") : ref.replace(/^\+/u, ""),
			env,
		),
	);
}

function isDestructiveSql(source: string): boolean {
	const statements: string[][] = [[]];
	let quote = "";
	let word = "";
	let lineComment = false;
	let blockComment = false;
	const flush = () => {
		if (word) statements[statements.length - 1]?.push(word.toUpperCase());
		word = "";
	};
	for (let i = 0; i < source.length; i++) {
		const c = source.charAt(i);
		const n = source.charAt(i + 1);
		if (lineComment) {
			if (c === "\n") lineComment = false;
			continue;
		}
		if (blockComment) {
			if (c === "*" && n === "/") {
				blockComment = false;
				i++;
			}
			continue;
		}
		if (quote) {
			if (c === quote) {
				if (n === quote) i++;
				else quote = "";
			}
			continue;
		}
		if (c === "-" && n === "-") {
			flush();
			lineComment = true;
			i++;
			continue;
		}
		if (c === "/" && n === "*") {
			flush();
			blockComment = true;
			i++;
			continue;
		}
		if (c === "'" || c === '"' || c === "\u0060") {
			flush();
			quote = c;
			continue;
		}
		const code = c.charCodeAt(0);
		if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95) {
			word += c;
			continue;
		}
		flush();
		if (c === ";") statements.push([]);
	}
	flush();
	return statements.some((words) =>
		words.some(
			(w, i) =>
				w === "TRUNCATE" ||
				(w === "DROP" &&
					(words[i + 1] === "DATABASE" || words[i + 1] === "SCHEMA" || words[i + 1] === "TABLE")) ||
				(((w === "DELETE" && words[i + 1] === "FROM") ||
					(w === "UPDATE" && words.includes("SET", i + 1))) &&
					!words.includes("WHERE", i + 1)),
		),
	);
}

function matchesDatabaseDestroy(command: SimpleCommand, env: ShellEnvironment): boolean {
	const { program, args, stdin } = command;
	if (program === "redis-cli") {
		return args.some((arg) => {
			const upper = arg.toUpperCase();
			return upper === "FLUSHALL" || upper === "FLUSHDB";
		});
	}
	if (program !== "psql" && program !== "mysql" && program !== "sqlite3" && program !== "mongosh") {
		return false;
	}
	if (program === "sqlite3") {
		const file = args.find((arg) => !arg.startsWith("-"));
		if (file === ":memory:" || !file) return false;
		const target = resolveShellTarget(file, env);
		if (target && (isInsideRoot(target, env.workspace) || isInsideRoot(target, env.temp))) {
			return false;
		}
	}
	const value = stdin ? `${args.join(" ")} ${stdin}` : args.join(" ");
	if (program === "mongosh") return /\.\s*(?:dropDatabase|drop)\s*\(/u.test(value);
	return isDestructiveSql(value);
}

function matchesCloudDestroy(program: string, args: readonly string[]): boolean {
	if (CLOUD_TOOLS.has(program)) {
		return (
			args.some(
				(arg) =>
					arg === "rb" ||
					arg === "delete" ||
					arg.startsWith("delete-") ||
					arg === "terminate" ||
					arg.startsWith("terminate-"),
			) ||
			(args.includes("rm") &&
				(shellFlag(args, "r", "--recursive") || args.includes("--force-recursive")))
		);
	}
	switch (program) {
		case "terraform":
			return args.includes("destroy") || (args.includes("apply") && args.includes("-destroy"));
		case "pulumi":
			return args.includes("destroy");
		case "kubectl":
			return (
				args.includes("delete") &&
				args.some(
					(arg) =>
						KUBECTL_DESTRUCTIVE_TARGETS.has(arg) ||
						arg.startsWith("--filename=") ||
						arg.startsWith("namespace/") ||
						arg.startsWith("ns/"),
				)
			);
		case "helm":
			return args.includes("uninstall");
		case "docker":
			return (
				(args.includes("system") && args.includes("prune") && shellFlag(args, "a", "--all")) ||
				(args.includes("volume") && (args.includes("rm") || args.includes("prune")))
			);
		case "npm":
			return args.includes("unpublish");
		case "cargo":
			return args.includes("yank");
		default:
			return false;
	}
}

function matchesSystemCommand(
	program: string,
	args: readonly string[],
	env: ShellEnvironment,
): boolean {
	switch (program) {
		case "shutdown":
		case "reboot":
		case "halt":
		case "csrutil":
			return true;
		case "kill":
		case "killall": {
			if (args.includes("-0") || args.includes("-l") || args.includes("--list")) return false;
			const ids = shellOperands(args);
			return args.includes("-1") || !ids.length || ids.some((id) => !env.startedProcesses?.has(id));
		}
		case "launchctl":
			return args[0] === "bootout" || args[0] === "remove" || args[0] === "unload";
		case "systemctl":
			return args.some((arg) => arg === "stop" || arg === "disable" || arg === "mask");
		case "crontab":
			return shellFlag(args, "r");
		case "spctl":
			return args.includes("--master-disable");
		default:
			return false;
	}
}

function matchesFilesystemCommand(command: SimpleCommand, env: ShellEnvironment) {
	const { program, args } = command;
	let targets: string[] = [];
	let kind: "fs.wide" | "fs.delete" = "fs.delete";
	switch (program) {
		case "rm": {
			const paths = shellOperands(args);
			if (shellFlag(args, "rR", "--recursive")) {
				targets = paths;
			} else if (shellFlag(args, "f", "--force")) {
				targets = paths.filter((target) => {
					const resolved = resolveShellTarget(target, env);
					return !resolved || env.directories?.has(resolved) || target.endsWith("/");
				});
			}
			break;
		}
		case "find":
			if (args.includes("-delete")) {
				const end = args.findIndex((a) => a.startsWith("-"));
				targets = end < 0 ? [...args] : args.slice(0, end);
				if (!targets.length) targets = ["."];
			}
			break;
		case "rsync":
			if (args.some((a) => a === "--delete" || a.startsWith("--delete-"))) {
				targets = shellOperands(args).slice(-1);
			}
			break;
		case "shred":
			targets = shellOperands(args);
			break;
		case "chmod":
		case "chown":
			if (shellFlag(args, "R", "--recursive")) {
				kind = "fs.wide";
				targets = shellOperands(args).slice(1);
			}
			break;
		case "mv":
		case "cp": {
			const paths = shellOperands(args);
			const dest = paths[paths.length - 1];
			const target = resolveShellTarget(dest, env);
			if (dest && (!target || env.directories?.has(target) || dest.endsWith("/"))) {
				kind = "fs.wide";
				targets = [dest];
			}
			break;
		}
		case "git": {
			const clean = args.indexOf("clean");
			if (clean >= 0) {
				const rest = args.slice(clean + 1);
				if ((shellFlag(rest, "f") || shellFlag(rest, "x")) && !shellFlag(rest, "n", "--dry-run")) {
					const roots = shellOperands(rest);
					targets = roots.length ? roots : ["."];
				}
			}
			break;
		}
		default:
			break;
	}
	return { targets, kind };
}

function isLocalEffect(env: ShellEnvironment, target?: string, repo = false): boolean {
	if (env.host === "container" || env.host === "sandbox") return false;
	if (env.access !== "full") {
		return repo || Boolean(target && env.addedRoots?.some((root) => isInsideRoot(target, root)));
	}
	return env.host === "owner" || env.remoteLocal === true;
}

function matchesAccountCommand(command: SimpleCommand, env: ShellEnvironment): boolean {
	const { program, args } = command;
	if (
		program === "passwd" ||
		(program === "dscl" && args.includes("-passwd")) ||
		(program === "security" &&
			args.some(
				(arg) =>
					arg === "delete-keychain" || (arg.startsWith("delete-") && arg.endsWith("-password")),
			))
	) {
		return true;
	}
	if (
		command.writes.length === 0 &&
		program !== "rm" &&
		program !== "shred" &&
		program !== "mv" &&
		program !== "cp"
	) {
		return false;
	}
	const paths = shellOperands(args);
	const writes = [
		...command.writes,
		...(program === "rm" || program === "shred" || program === "mv"
			? paths
			: program === "cp"
				? paths.slice(-1)
				: []),
	];
	const sshDir = `${env.home}/.ssh`;
	return writes.some((item) => {
		const target = resolveShellTarget(item, env);
		if (!target || !isInsideRoot(target, sshDir)) return false;
		const name = posixPath.basename(target);
		return (
			target === sshDir ||
			name === "authorized_keys" ||
			(name.startsWith("id_") && !name.endsWith(".pub"))
		);
	});
}

const EMPTY_SHELL_PATTERNS: readonly ShellPattern[] = Object.freeze([]);
const EMPTY_CHECKPOINT_TARGETS: readonly CheckpointTarget[] = Object.freeze([]);

export function inspectShell(source: string, environment: ShellEnvironment): ShellInspection {
	const shell = readShell(source, environment);
	const never = neverMatch(shell, environment);
	let patterns: Set<ShellPattern> | undefined;
	let checkpointTargets: CheckpointTarget[] | undefined;

	const addPattern = (p: ShellPattern) => {
		patterns ??= new Set<ShellPattern>();
		patterns.add(p);
	};

	const addCheckpoint = (target: CheckpointTarget) => {
		checkpointTargets ??= [];
		checkpointTargets.push(target);
	};

	const commands = shell.commands;
	for (let i = 0; i < commands.length; i++) {
		const command = commands[i];
		if (!command) continue;
		const env =
			command.cwd === environment.cwd ? environment : { ...environment, cwd: command.cwd };
		const { program, args } = command;

		if (matchesPaymentApi(program, args)) addPattern("pay.api");
		if (matchesVcsForce(command, env)) addPattern("vcs.force");
		if (matchesDatabaseDestroy(command, env)) addPattern("db.destroy");
		if (matchesCloudDestroy(program, args)) addPattern("cloud.destroy");

		if (isLocalEffect(env)) {
			if (matchesSystemCommand(program, args, env)) addPattern("sys");
			if (matchesAccountCommand(command, env)) addPattern("acct");
			const devices = shellDeviceTargets(command);
			if (
				devices.length > 0 &&
				devices.some(
					(value) =>
						resolveShellTarget(value, env)?.startsWith("/dev/") ||
						(program === "diskutil" && value.startsWith("disk")),
				)
			) {
				addPattern("disk");
			}
		}

		let base = env;
		if (program === "git") {
			const dir = args.indexOf("-C");
			if (dir >= 0) {
				const cwd = resolveShellTarget(args[dir + 1], env);
				if (cwd) base = { ...env, cwd };
			}
			if (
				isInsideRoot(base.cwd, env.workspace) &&
				((args.includes("reset") && args.includes("--hard")) ||
					(args.includes("checkout") && (args.includes("--") || args.includes("."))))
			) {
				const separator = args.indexOf("--");
				const paths = args.includes("checkout") && separator >= 0 ? args.slice(separator + 1) : [];
				for (const value of paths.length ? paths : [env.workspace]) {
					const target = resolveShellTarget(value, base);
					if (target && isInsideRoot(target, env.workspace)) {
						addCheckpoint({ path: target, scope: "tracked" });
					}
				}
			}
		}

		const { targets, kind } = matchesFilesystemCommand(command, base);
		if (targets.length > 0) {
			const gitDir = `${env.workspace}/.git`;
			for (let j = 0; j < targets.length; j++) {
				const target = resolveShellTarget(targets[j], base);
				if (
					(target === env.workspace && program !== "git") ||
					(target !== undefined && isInsideRoot(target, gitDir))
				) {
					if (isLocalEffect(env, target, true)) addPattern("fs.repo");
				} else if (target !== undefined && isInsideRoot(target, env.workspace)) {
					addCheckpoint({ path: target, scope: program === "git" ? "untracked" : "path" });
				} else if (
					target !== undefined &&
					(isInsideRoot(target, env.temp) ||
						env.caches.some((cache) => isInsideRoot(target, cache)))
				) {
				} else if (isLocalEffect(env, target)) {
					addPattern(kind);
				}
			}
		}
	}

	return {
		never,
		patterns: patterns ? [...patterns] : EMPTY_SHELL_PATTERNS,
		checkpoint: checkpointTargets !== undefined && checkpointTargets.length > 0,
		checkpointTargets: checkpointTargets ?? EMPTY_CHECKPOINT_TARGETS,
	};
}

export function guardMatch(
	facts: ToolFacts,
	descriptor: ActionDescriptor | undefined | null,
): ToolPattern | undefined {
	// @guard:payment-route
	if (descriptor?.class === "D") return "pay";
	if (facts.page && (descriptor?.route === "browser" || descriptor?.route === "computer")) {
		return "web.submit";
	}
	// @guard:message-route
	if (descriptor?.class === "C2") {
		if (descriptor.audience === "public" && descriptor.principal === "owner") return "msg.public";
		if (descriptor.channelKind && descriptor.channelKind !== "public") return "msg.person";
		if (descriptor.audience === "named") return "msg.person";
	}
	if (descriptor?.class === "E" && descriptor.reversible === "no") return "tool.irreversible";
	if (descriptor?.productionWrite || facts.productionWrite) return "tool.deploy";
	if ((descriptor?.count ?? 0) > 20) return "tool.bulk";
	return undefined;
}

const LEXICAL_WORD_LISTS: Readonly<Record<string, readonly string[]>> = {
	en: [
		"fuck",
		"fucking",
		"shit",
		"asshole",
		"bastard",
		"idiot",
		"moron",
		"i quit",
		"i resign",
		"my resignation",
		"sue you",
		"legal action",
		"i promise to pay",
		"i guarantee payment",
	],
	nl: [
		"klootzak",
		"lul",
		"idioot",
		"ik neem ontslag",
		"ik klaag je aan",
		"juridische stappen",
		"ik beloof te betalen",
	],
};

function escapeRegexLiteral(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function compileLexiconMatcher(languages: readonly string[]): (body: string) => boolean {
	const phrases: string[] = [];
	const seen = new Set<string>();
	for (const lang of languages) {
		const code = lang.toLowerCase().split("-")[0] ?? "";
		const list = LEXICAL_WORD_LISTS[code];
		if (!list) continue;
		for (const phrase of list) {
			const normalizedPhrase = phrase.trim().replace(/\s+/gu, " ");
			if (normalizedPhrase && !seen.has(normalizedPhrase)) {
				seen.add(normalizedPhrase);
				phrases.push(escapeRegexLiteral(normalizedPhrase));
			}
		}
	}
	if (phrases.length === 0) return () => false;
	const regex = new RegExp(` (?:${phrases.join("|")}) `, "u");
	return (body: string) => {
		if (!body) return false;
		const normalized = ` ${body
			.normalize("NFKC")
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter(Boolean)
			.join(" ")} `;
		return regex.test(normalized);
	};
}

const MESSAGE_WORDING_TYPE = "message_wording_check";
const MESSAGE_WORDING_MAX_CHARS = 4000;
const MESSAGE_WORDING_THRESHOLD = 0.65;
const MESSAGE_WORDING_INSTRUCTIONS =
	"Contains profanity, insults, threats, legal action, resignation, or binding commitments (any language)?";

function buildWordingCheckRequest(
	message: Pick<MessageFacts, "channel" | "channelKind" | "body" | "recipients">,
): DecisionRequest {
	return {
		type: MESSAGE_WORDING_TYPE,
		purpose: "guard",
		input: [
			{
				role: "user",
				content: JSON.stringify({
					channel: message.channel,
					channelKind: message.channelKind,
					recipientCount: message.recipients.length,
					body: message.body.slice(0, MESSAGE_WORDING_MAX_CHARS),
				}),
			},
		],
		questions: [
			{
				name: "risky_wording",
				type: "predicate",
				instructions: MESSAGE_WORDING_INSTRUCTIONS,
			},
		],
	};
}

export function screenMessageWordingEffect<E, R>(
	decide: DecideEffect<E, R>,
	message: Pick<MessageFacts, "channel" | "channelKind" | "body" | "recipients">,
): Effect.Effect<{ readonly flagged: boolean; readonly probability: number }, E, R> {
	return Effect.suspend(() => decide(buildWordingCheckRequest(message))).pipe(
		Effect.map((result) => {
			const probability =
				result && Array.isArray(result.answers)
					? predicateProbability(result, "risky_wording", 0)
					: 0;
			return { flagged: probability >= MESSAGE_WORDING_THRESHOLD, probability };
		}),
	);
}

export function paymentDecisionKind(
	descriptor: Pick<ActionDescriptor, "amount"> | undefined | null,
): "zero" | "authorise" {
	return descriptor?.amount?.known && descriptor.amount.minor === 0 ? "zero" : "authorise";
}

export interface PaymentDecisionOptions {
	readonly expectedAmount?: MoneyAmount;
	readonly amount?: ActionDescriptor["amount"];
	readonly merchant?: string;
	readonly used?: (record: SpendPreauthorisation) => number;
}
