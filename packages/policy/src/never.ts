import { posix as posixPath } from "node:path";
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
import type { NeverMatch, ParsedShell, ShellEnvironment, SimpleCommand } from "./types.ts";

const SYSTEM_DIRECTORIES: ReadonlySet<string> = new Set([
	"/",
	"/System",
	"/usr",
	"/bin",
	"/sbin",
	"/etc",
	"/var",
	"/Library",
	"/boot",
	"/lib",
	"/Applications",
	"/Users",
	"/home",
	"/private",
	"/private/etc",
	"/private/var",
]);

const SYSTEM_DIRECTORIES_LOWER: ReadonlySet<string> = new Set(
	Array.from(SYSTEM_DIRECTORIES, (dir) => dir.toLowerCase()),
);

const DESTRUCTIVE_PROGRAMS: ReadonlySet<string> = new Set(["rm", "mv", "cp", "rsync", "find"]);
const FIND_LEADING_BOOL_FLAGS: ReadonlySet<string> = new Set([
	"-H",
	"-L",
	"-P",
	"-E",
	"-X",
	"-d",
	"-s",
	"-x",
	"-O0",
	"-O1",
	"-O2",
	"-O3",
]);
const FIND_ONE_ARG_PRIMARIES: ReadonlySet<string> = new Set([
	"-name",
	"-iname",
	"-lname",
	"-ilname",
	"-path",
	"-ipath",
	"-wholename",
	"-iwholename",
	"-regex",
	"-iregex",
	"-type",
	"-xtype",
	"-perm",
	"-user",
	"-group",
	"-uid",
	"-gid",
	"-size",
	"-mtime",
	"-mmin",
	"-atime",
	"-amin",
	"-ctime",
	"-cmin",
	"-Btime",
	"-Bmin",
	"-maxdepth",
	"-mindepth",
	"-newer",
	"-anewer",
	"-cnewer",
	"-Bnewer",
	"-printf",
	"-fprintf",
	"-fprint",
	"-fprint0",
	"-fls",
	"-fstype",
	"-inum",
	"-links",
	"-samefile",
	"-context",
	"-used",
	"-flags",
]);
const FIND_DESTRUCTIVE_EXEC_PROGRAMS: ReadonlySet<string> = new Set([
	"rm",
	"shred",
	"unlink",
	"mv",
	"dd",
]);
const FIND_EXEC_WRAPPER_PROGRAMS: ReadonlySet<string> = new Set([
	"env",
	"sudo",
	"nice",
	"nohup",
	"time",
	"command",
	"exec",
]);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const FIND_LEADING_COMBINED_FLAGS_RE = /^-[HLPEdxsX]+$/u;
const CHMOD_SYMBOLIC_REMOVAL_RE =
	/^-[rwxXstugo]+(?:[+-=][rwxXstugo]*)*(?:,[ugoa]*[+-=][rwxXstugo]*)*$/u;
const MAX_EXEC_UNWRAP_DEPTH = 8;
const MAX_NESTED_SHELL_DEPTH = 6;
const MAX_NESTED_AST_DEPTH = 32;
const NESTED_SHELL_STEP_BASE = 10_000;
const SHELL_INTERPRETER_PROGRAMS: ReadonlySet<string> = new Set([
	"sh",
	"bash",
	"zsh",
	"dash",
	"ksh",
	"ash",
	"fish",
]);
const ENV_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"-C",
	"--chdir",
	"-u",
	"--unset",
	"-a",
	"--argv0",
	"-P",
]);
const TIME_VALUE_FLAGS: ReadonlySet<string> = new Set(["-o", "--output", "-f", "--format"]);
const NICE_VALUE_FLAGS: ReadonlySet<string> = new Set(["-n", "--adjustment"]);
const SUDO_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"-u",
	"--user",
	"-g",
	"--group",
	"-h",
	"--host",
	"-p",
	"--prompt",
	"-r",
	"--role",
	"-t",
	"--type",
	"-C",
	"--close-from",
	"-U",
	"--other-user",
	"-D",
	"--chdir",
	"-R",
	"--chroot",
	"-T",
	"--command-timeout",
	"-a",
	"--auth-type",
	"-c",
	"--login-class",
]);
const SUDO_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
	"u",
	"g",
	"h",
	"p",
	"r",
	"t",
	"C",
	"U",
	"D",
	"R",
	"T",
	"a",
	"c",
]);
const NESTED_PLAIN_WORD_RE = /^[^'"\\$`~*?[{@+!]*$/u;
const NESTED_SIMPLY_QUOTED_WORD_RE = /^(?:[^'"\\$`~*?[{@+!]|'[^']*'|"[^"\\$`]*")*$/u;
const NESTED_QUOTED_SPAN_RE = /'([^']*)'|"([^"]*)"/gu;
const NESTED_UNPARSED_ARRAY_LITERAL_RE = /^[a-zA-Z_][a-zA-Z_0-9]*\+?=\(/u;
const NESTED_SUBSTITUTION_RE = /[$`]|[<>]\(/u;
const NESTED_WRITE_REDIRECTS: ReadonlySet<string> = new Set([">", ">|", "&>", ">>", "&>>", "<>"]);
const NESTED_SCOPE_NODES: ReadonlySet<SyntaxNode["type"]> = new Set([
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

function isDarwinEnv(env: Pick<ShellEnvironment, "platform">): boolean {
	return (env.platform ?? process.platform) === "darwin";
}

function normalizePath(value: string, isDarwin: boolean): string {
	const stripped = value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
	return isDarwin ? stripped.toLowerCase() : stripped;
}

function isProtectedSystemDirectory(target: string, isDarwin: boolean): boolean {
	return isDarwin
		? SYSTEM_DIRECTORIES_LOWER.has(target.toLowerCase())
		: SYSTEM_DIRECTORIES.has(target);
}

function matchesConfiguredPath(target: string, candidate: string, isDarwin: boolean): boolean {
	return normalizePath(target, isDarwin) === normalizePath(candidate, isDarwin);
}

function isProtectedHudsonStateTarget(target: string, env: ShellEnvironment): boolean {
	if (!env.hudsonHome) return false;
	const isDarwin = isDarwinEnv(env);
	const normTarget = normalizePath(target, isDarwin);
	const normHome = normalizePath(env.hudsonHome, isDarwin);
	if (!isInsideRoot(normTarget, normHome)) return false;
	if (normTarget === normHome) return true;
	const prefix = normHome === "/" ? "/" : `${normHome}/`;
	const rel = normTarget.slice(prefix.length);
	const parts = rel.split("/");
	if (
		parts[0] === "threads" &&
		parts.length >= 3 &&
		(parts[1]?.length ?? 0) > 0 &&
		parts[2] === "workspace"
	) {
		return false;
	}
	return true;
}

export function isInsideRoot(target: string, root: string): boolean {
	if (target === root) return true;
	if (root === "/") return target.startsWith("/");
	return target.startsWith(root.endsWith("/") ? root : `${root}/`);
}

export function resolveShellTarget(
	value: string | undefined,
	env: Pick<ShellEnvironment, "cwd" | "realPaths">,
): string | undefined {
	if (!value || value.includes("\0") || (!value.startsWith("/") && env.cwd.includes("\0"))) {
		return undefined;
	}
	if (!env.realPaths || env.realPaths.size === 0) {
		return posixPath.resolve(env.cwd, value);
	}
	let resolved = value.startsWith("/") ? "/" : env.cwd;
	for (const segment of value.split("/")) {
		if (!segment || segment === ".") continue;
		resolved = posixPath.join(resolved, segment);
		resolved = env.realPaths.get(resolved) ?? resolved;
	}
	return resolved;
}

export function shellFlag(args: readonly string[], short: string, long?: string): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined || arg === "--") break;
		if (long !== undefined && arg === long) return true;
		if (arg.length > 1 && arg.charCodeAt(0) === 45 && arg.charCodeAt(1) !== 45) {
			for (let j = 0; j < short.length; j++) {
				if (arg.indexOf(short.charAt(j), 1) !== -1) return true;
			}
		}
	}
	return false;
}

export function shellOperands(args: readonly string[]): string[] {
	const split = args.indexOf("--");
	if (split < 0) {
		const out: string[] = [];
		for (let i = 0; i < args.length; i++) {
			const arg = args[i];
			if (arg !== undefined && !arg.startsWith("-")) out.push(arg);
		}
		return out;
	}
	const out: string[] = [];
	for (let i = 0; i < split; i++) {
		const arg = args[i];
		if (arg !== undefined && !arg.startsWith("-")) out.push(arg);
	}
	for (let i = split + 1; i < args.length; i++) {
		const arg = args[i];
		if (arg !== undefined) out.push(arg);
	}
	return out;
}

export function shellDeviceTargets(command: SimpleCommand): string[] {
	const { program, args, writes } = command;
	if (
		writes.length === 0 &&
		program !== "dd" &&
		program !== "mkfs" &&
		!program.startsWith("mkfs.") &&
		program !== "diskutil" &&
		program !== "fdisk" &&
		program !== "parted"
	) {
		return [];
	}
	const targets = [...writes];
	if (program === "dd") {
		for (const arg of args) {
			if (arg.startsWith("of=")) targets.push(arg.slice(3));
		}
	} else if (program === "mkfs" || program.startsWith("mkfs.")) {
		targets.push(...shellOperands(args));
	} else if (
		program === "diskutil" &&
		(args[0] === "eraseDisk" ||
			args[0] === "eraseVolume" ||
			args[0] === "partitionDisk" ||
			args[0] === "reformat")
	) {
		const last = args[args.length - 1];
		if (last !== undefined) targets.push(last);
	} else if (
		(program === "fdisk" && !shellFlag(args, "ls", "--list")) ||
		(program === "parted" &&
			!args.some((arg) => arg === "print" || arg === "help" || arg === "--list" || arg === "-l"))
	) {
		targets.push(...shellOperands(args));
	}
	return targets;
}

function parseTargetDirArgs(args: readonly string[]): {
	readonly operands: readonly string[];
	readonly targetDir: string | undefined;
} {
	const operands: string[] = [];
	let targetDir: string | undefined;
	let afterEndOfOptions = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (afterEndOfOptions) {
			operands.push(arg);
			continue;
		}
		if (arg === "--") {
			afterEndOfOptions = true;
			continue;
		}
		if (arg === "-t" || arg === "--target-directory") {
			const next = args[i + 1];
			if (next !== undefined) {
				targetDir = next;
				i++;
			}
			continue;
		}
		if (arg.startsWith("--target-directory=")) {
			targetDir = arg.slice("--target-directory=".length);
			continue;
		}
		if (arg === "-S" || arg === "--suffix") {
			i++;
			continue;
		}
		if (arg.length > 2 && arg.charCodeAt(0) === 45 && arg.charCodeAt(1) !== 45) {
			const tIdx = arg.indexOf("t", 1);
			if (tIdx !== -1) {
				if (tIdx < arg.length - 1) {
					targetDir = arg.slice(tIdx + 1);
				} else {
					const next = args[i + 1];
					if (next !== undefined) {
						targetDir = next;
						i++;
					}
				}
				continue;
			}
		}
		if (arg.startsWith("-")) continue;
		operands.push(arg);
	}
	return { operands, targetDir };
}

function resolveExecutableBase(raw: string | undefined, env: ShellEnvironment): string {
	if (!raw) return "";
	const pathName = raw.includes("/") ? resolveShellTarget(raw, env) : raw;
	const mapped = pathName ? (env.realPaths?.get(pathName) ?? pathName) : "";
	return mapped ? posixPath.basename(mapped) : "";
}

function expandNestedParts(
	parts: readonly WordPart[],
	env: ShellEnvironment,
	posArgs: readonly string[],
): string {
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
				value += expandNestedParts(part.parts, env, posArgs);
				break;
			case "SimpleExpansion":
			case "ParameterExpansion": {
				const plain =
					part.type === "SimpleExpansion" || !(part.operation || part.prefix || part.index);
				const name = part.type === "SimpleExpansion" ? part.text.slice(1) : part.parameter;
				if (!plain) {
					value += "\0";
				} else if (name === "HOME") {
					value += env.home;
				} else if (name === "HUDSON_HOME") {
					value += env.hudsonHome;
				} else if (/^[0-9]+$/u.test(name)) {
					value += posArgs[Number(name)] ?? "\0";
				} else if (name === "@" || name === "*") {
					value += posArgs.length > 1 ? posArgs.slice(1).join(" ") : "\0";
				} else {
					value += "\0";
				}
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

function nestedWordValue(word: Word, env: ShellEnvironment, posArgs: readonly string[]): string {
	if (NESTED_PLAIN_WORD_RE.test(word.text)) return word.text;
	if (NESTED_SIMPLY_QUOTED_WORD_RE.test(word.text)) {
		return word.text.replace(
			NESTED_QUOTED_SPAN_RE,
			(_, single = "", double = "") => single + double,
		);
	}
	if (NESTED_UNPARSED_ARRAY_LITERAL_RE.test(word.text) && !word.parts) {
		return `${word.text.slice(0, word.text.indexOf("=") + 1)}\0`;
	}
	const value = word.parts ? expandNestedParts(word.parts, env, posArgs) : word.value;
	return word.text === "~" || word.text.startsWith("~/") ? env.home + value.slice(1) : value;
}

function nestedArgumentValue(
	arg: CommandArgument,
	env: ShellEnvironment,
	posArgs: readonly string[],
): string {
	if (arg.type === "Word") return nestedWordValue(arg, env, posArgs);
	const value = arg.value.type === "Word" ? nestedWordValue(arg.value, env, posArgs) : "\0";
	return arg.text.slice(0, arg.value.pos - arg.pos) + value;
}

function splitEnvString(payload: string, env: ShellEnvironment): string[] {
	const script = parse(payload);
	const out: string[] = [];
	for (const stmt of script.commands) {
		if (stmt.type !== "Statement" || stmt.command.type !== "Command") continue;
		const cmd = stmt.command;
		for (const entry of cmd.prefix) {
			if (entry.type === "Assignment") out.push(nestedArgumentValue(entry, env, []));
		}
		if (cmd.name) out.push(nestedWordValue(cmd.name, env, []));
		for (const entry of cmd.suffix) {
			if (entry.type === "Word" || entry.type === "Assignment") {
				out.push(nestedArgumentValue(entry, env, []));
			}
		}
	}
	return out;
}

function unwrapExecCommand(
	tokens: readonly string[],
	env: ShellEnvironment,
	depth = 0,
): { readonly program: string; readonly args: readonly string[] } | undefined {
	if (depth > MAX_EXEC_UNWRAP_DEPTH) return undefined;
	let idx = 0;
	while (idx < tokens.length) {
		const token = tokens[idx];
		if (token === undefined) break;
		if (ENV_ASSIGNMENT_RE.test(token)) {
			idx++;
			continue;
		}
		const base = resolveExecutableBase(token, env);
		if (!FIND_EXEC_WRAPPER_PROGRAMS.has(base)) {
			return base ? { program: base, args: tokens.slice(idx + 1) } : undefined;
		}
		idx++;
		while (idx < tokens.length) {
			const opt = tokens[idx];
			if (opt === undefined) break;
			if (opt === "--") {
				idx++;
				break;
			}
			if ((base === "env" || base === "sudo") && ENV_ASSIGNMENT_RE.test(opt)) {
				idx++;
				continue;
			}
			if (base === "env") {
				if (opt === "-S" || opt === "--split-string") {
					const payload = tokens[idx + 1];
					if (payload === undefined) return undefined;
					const splitTokens = splitEnvString(payload, env);
					return unwrapExecCommand([...splitTokens, ...tokens.slice(idx + 2)], env, depth + 1);
				}
				if (opt.startsWith("--split-string=")) {
					const payload = opt.slice("--split-string=".length);
					const splitTokens = splitEnvString(payload, env);
					return unwrapExecCommand([...splitTokens, ...tokens.slice(idx + 1)], env, depth + 1);
				}
				if (!opt.startsWith("--") && opt.startsWith("-") && opt.length > 2) {
					const sIdx = opt.indexOf("S", 1);
					if (sIdx !== -1) {
						const payload = sIdx < opt.length - 1 ? opt.slice(sIdx + 1) : tokens[idx + 1];
						if (payload === undefined) return undefined;
						const restStart = sIdx < opt.length - 1 ? idx + 1 : idx + 2;
						const splitTokens = splitEnvString(payload, env);
						return unwrapExecCommand([...splitTokens, ...tokens.slice(restStart)], env, depth + 1);
					}
					const lastChar = opt.charAt(opt.length - 1);
					if (lastChar === "C" || lastChar === "u" || lastChar === "a" || lastChar === "P") {
						idx += 2;
						continue;
					}
					idx++;
					continue;
				}
				if (ENV_VALUE_FLAGS.has(opt)) {
					idx += 2;
					continue;
				}
			}
			if (base === "time") {
				if (TIME_VALUE_FLAGS.has(opt)) {
					idx += 2;
					continue;
				}
				if (
					!opt.startsWith("--") &&
					opt.startsWith("-") &&
					opt.length > 2 &&
					(opt.endsWith("o") || opt.endsWith("f"))
				) {
					idx += 2;
					continue;
				}
			}
			if (base === "nice") {
				if (NICE_VALUE_FLAGS.has(opt)) {
					idx += 2;
					continue;
				}
				if (!opt.startsWith("--") && opt.startsWith("-") && opt.length > 2 && opt.endsWith("n")) {
					idx += 2;
					continue;
				}
			}
			if (base === "sudo") {
				if (SUDO_VALUE_FLAGS.has(opt)) {
					idx += 2;
					continue;
				}
				if (!opt.startsWith("--") && opt.startsWith("-") && opt.length > 2) {
					let consumed = false;
					for (let k = 1; k < opt.length; k++) {
						if (SUDO_VALUE_FLAG_CHARS.has(opt.charAt(k))) {
							idx += k === opt.length - 1 ? 2 : 1;
							consumed = true;
							break;
						}
					}
					if (consumed) continue;
				}
			}
			if (base === "exec") {
				if (opt === "-a") {
					idx += 2;
					continue;
				}
				if (!opt.startsWith("--") && opt.startsWith("-") && opt.length > 2) {
					const aIdx = opt.indexOf("a", 1);
					if (aIdx !== -1) {
						idx += aIdx === opt.length - 1 ? 2 : 1;
						continue;
					}
				}
			}
			if (opt.startsWith("-")) {
				idx++;
				continue;
			}
			break;
		}
	}
	return undefined;
}

function extractShellInlineScripts(
	shell: string,
	args: readonly string[],
): readonly { readonly script: string; readonly posArgs: readonly string[] }[] {
	const scripts: { readonly script: string; readonly posArgs: readonly string[] }[] = [];
	let sawCFlag = false;
	let afterDashDash = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (afterDashDash) {
			if (sawCFlag) {
				scripts.push({ script: arg, posArgs: args.slice(i + 1) });
			}
			break;
		}
		if (arg === "--") {
			afterDashDash = true;
			continue;
		}
		if (arg === "--rcfile" || arg === "--init-file") {
			i++;
			continue;
		}
		if (arg === "--init-command") {
			const initScript = args[i + 1];
			if (shell === "fish" && initScript !== undefined) {
				scripts.push({ script: initScript, posArgs: [] });
			}
			i++;
			continue;
		}
		if (shell === "fish" && arg.startsWith("--init-command=")) {
			scripts.push({ script: arg.slice("--init-command=".length), posArgs: [] });
			continue;
		}
		if (
			shell === "fish" &&
			(arg === "--profile" ||
				arg === "--profile-startup" ||
				arg === "--debug" ||
				arg === "--debug-output")
		) {
			i++;
			continue;
		}
		if (arg.startsWith("--command=")) {
			scripts.push({ script: arg.slice("--command=".length), posArgs: args.slice(i + 1) });
			if (shell !== "fish") break;
			continue;
		}
		if (arg === "--command") {
			sawCFlag = true;
			continue;
		}
		if (arg.startsWith("--")) {
			continue;
		}
		if (arg.startsWith("-") || arg.startsWith("+")) {
			const isMinus = arg.startsWith("-");
			for (let k = 1; k < arg.length; k++) {
				const ch = arg.charAt(k);
				if (isMinus && ch === "c") {
					sawCFlag = true;
					continue;
				}
				if (shell === "fish" && isMinus && ch === "C") {
					if (k < arg.length - 1 && !/^[A-Za-z]+$/u.test(arg.slice(k + 1))) {
						scripts.push({ script: arg.slice(k + 1), posArgs: [] });
						break;
					}
					const initScript = args[i + 1];
					if (initScript !== undefined) {
						scripts.push({ script: initScript, posArgs: [] });
					}
					i++;
					if (k === arg.length - 1) break;
					continue;
				}
				if (shell === "fish" && isMinus && (ch === "p" || ch === "d")) {
					if (k === arg.length - 1) i++;
					break;
				}
				if (ch === "o" || (ch === "O" && shell !== "zsh")) {
					if ((shell === "zsh" || shell === "ksh") && ch === "o" && k < arg.length - 1) {
						break;
					}
					if (k === arg.length - 1) {
						i++;
						break;
					}
					i++;
				}
			}
			continue;
		}
		if (sawCFlag) {
			scripts.push({ script: arg, posArgs: args.slice(i + 1) });
			if (shell !== "fish") break;
			sawCFlag = false;
			continue;
		}
		break;
	}
	return scripts;
}

function isNestedRecursiveFanout(fn: ShellFunction): boolean {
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

function buildNestedSimpleCommand(
	node: Command,
	env: ShellEnvironment,
	posArgs: readonly string[],
	pipedStdin: string,
): SimpleCommand | undefined {
	const words: string[] = [];
	const pushWordArg = (entry: CommandArgument): void => {
		if (
			entry.type === "Word" &&
			(entry.text === "$@" ||
				entry.text === '"$@"' ||
				entry.text === "$*" ||
				entry.text === '"$*"') &&
			posArgs.length > 1
		) {
			for (let i = 1; i < posArgs.length; i++) {
				const pos = posArgs[i];
				if (pos !== undefined) words.push(pos);
			}
			return;
		}
		words.push(nestedArgumentValue(entry, env, posArgs));
	};
	if (node.name) pushWordArg(node.name);
	const writes: string[] = [];
	let stdin = pipedStdin;
	const redirect = (entry: Redirection): void => {
		if (entry.type === "HereString" && entry.target) {
			stdin = nestedWordValue(entry.target, env, posArgs);
		}
		if (entry.type === "Redirect" && entry.target && NESTED_WRITE_REDIRECTS.has(entry.operator)) {
			writes.push(nestedWordValue(entry.target, env, posArgs));
		}
	};
	for (const entry of node.prefix) {
		if (entry.type !== "Assignment") redirect(entry);
	}
	for (const entry of node.suffix) {
		if (entry.type === "Word" || entry.type === "Assignment") pushWordArg(entry);
		else redirect(entry);
	}
	if (words.length === 0 && writes.length === 0) return undefined;
	const unwrapped = unwrapExecCommand(words, env);
	if (unwrapped === undefined) {
		return writes.length > 0 ? { cwd: env.cwd, program: "", args: [], writes, stdin } : undefined;
	}
	return { cwd: env.cwd, program: unwrapped.program, args: unwrapped.args, writes, stdin };
}

function parseNestedShell(
	source: string,
	env: ShellEnvironment,
	posArgs: readonly string[],
): ParsedShell {
	const script = parse(source);
	if (script.errors?.some((error) => error.message.startsWith("maximum"))) {
		return { commands: [], forkBomb: false };
	}
	const commands: SimpleCommand[] = [];
	const functions = new Map<string, ShellFunction>();
	const visiting = new Set<string>();
	const maxSteps = NESTED_SHELL_STEP_BASE + 8 * source.length;
	let steps = 0;
	let depth = 0;
	let forkBomb = false;

	const nested = <A>(run: () => A): A | undefined => {
		if (++depth > MAX_NESTED_AST_DEPTH) return undefined;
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
			if (
				entry.type === "Word" &&
				NESTED_UNPARSED_ARRAY_LITERAL_RE.test(entry.text) &&
				!entry.parts
			) {
				visit(parse(entry.text), location);
			}
		}
		const command = buildNestedSimpleCommand(node, location, posArgs, pipedStdin);
		if (!command) return { env: location };
		commands.push(command);
		const fn = functions.get(command.program);
		if (fn && !visiting.has(command.program)) {
			forkBomb ||= isNestedRecursiveFanout(fn);
			visiting.add(command.program);
			try {
				const fnEnv = nested(() => visit(fn.body, location));
				return { env: fnEnv ?? location, command };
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
		if (++steps > maxSteps) return location;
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
				if (NESTED_SUBSTITUTION_RE.test(node.text)) visitChildren(node, location);
				return location;
			case "Function":
				functions.set(node.name.value, node);
				return location;
			case "BraceGroup":
				return nested(() => visit(node.body, location)) ?? location;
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
				if (NESTED_SCOPE_NODES.has(node.type)) nested(() => visitChildren(node, location));
				else visitChildren(node, location);
				return location;
		}
	}

	visit(script, env);
	return { commands, forkBomb };
}

function parseFindCommand(args: readonly string[]): {
	readonly roots: readonly string[];
	readonly hasDelete: boolean;
	readonly execSlices: readonly (readonly string[])[];
} {
	const roots: string[] = [];
	let i = 0;
	while (i < args.length) {
		const arg = args[i];
		if (arg === undefined) break;
		if (arg === "-D") {
			i += 2;
			continue;
		}
		if (arg === "-f") {
			const root = args[i + 1];
			if (root !== undefined) roots.push(root);
			i += 2;
			continue;
		}
		if (FIND_LEADING_BOOL_FLAGS.has(arg) || FIND_LEADING_COMBINED_FLAGS_RE.test(arg)) {
			i++;
			continue;
		}
		if (arg === "--") {
			i++;
			break;
		}
		break;
	}
	while (i < args.length) {
		const arg = args[i];
		if (arg === undefined || arg.startsWith("-") || arg === "(" || arg === "!") break;
		roots.push(arg);
		i++;
	}
	let hasDelete = false;
	const execSlices: (readonly string[])[] = [];
	while (i < args.length) {
		const arg = args[i];
		if (arg === undefined) break;
		if (arg === "-delete") {
			hasDelete = true;
			i++;
			continue;
		}
		if (arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir") {
			let end = i + 1;
			while (end < args.length && args[end] !== ";" && args[end] !== "+") {
				end++;
			}
			execSlices.push(args.slice(i + 1, end));
			i = end + 1;
			continue;
		}
		if (FIND_ONE_ARG_PRIMARIES.has(arg) || arg.startsWith("-newer")) {
			i += 2;
			continue;
		}
		i++;
	}
	return { roots: roots.length > 0 ? roots : ["."], hasDelete, execSlices };
}

function expandDdOutputTarget(rawTarget: string, env: ShellEnvironment): string {
	if (rawTarget === "~") return env.home;
	if (rawTarget.startsWith("~/")) return `${env.home}${rawTarget.slice(1)}`;
	return rawTarget;
}

function execCommandTargets(
	program: string,
	args: readonly string[],
	env: ShellEnvironment,
): string[] {
	if (program === "mv") {
		const parsed = parseTargetDirArgs(args);
		return parsed.targetDir !== undefined || shellFlag(args, "T", "--no-target-directory")
			? [...parsed.operands]
			: parsed.operands.slice(0, -1);
	}
	if (program === "dd") {
		const out: string[] = [];
		for (const op of args) {
			if (op.startsWith("of=") && op.length > 3) {
				out.push(expandDdOutputTarget(op.slice(3), env));
			}
		}
		return out;
	}
	return shellOperands(args);
}

function parseFindDestructiveTargets(args: readonly string[], env: ShellEnvironment): string[] {
	const { roots, hasDelete, execSlices } = parseFindCommand(args);
	let destructive = hasDelete;
	const execTargets: string[] = [];
	for (const slice of execSlices) {
		const unwrapped = unwrapExecCommand(slice, env);
		if (unwrapped === undefined) continue;
		if (FIND_DESTRUCTIVE_EXEC_PROGRAMS.has(unwrapped.program)) {
			destructive = true;
			for (const op of execCommandTargets(unwrapped.program, unwrapped.args, env)) {
				if (!op.includes("{}")) execTargets.push(op);
			}
		} else if (SHELL_INTERPRETER_PROGRAMS.has(unwrapped.program)) {
			for (const inline of extractShellInlineScripts(unwrapped.program, unwrapped.args)) {
				const parsed = parseNestedShell(inline.script, env, inline.posArgs);
				for (const innerCmd of parsed.commands) {
					if (!FIND_DESTRUCTIVE_EXEC_PROGRAMS.has(innerCmd.program)) continue;
					const ops = execCommandTargets(innerCmd.program, innerCmd.args, env);
					if (ops.some((op) => op.includes("{}"))) {
						destructive = true;
					}
				}
			}
		}
	}
	if (!destructive) return [];
	return [...roots, ...execTargets];
}

function destructiveTargets(command: SimpleCommand, env: ShellEnvironment): string[] {
	if (!DESTRUCTIVE_PROGRAMS.has(command.program)) return [];
	switch (command.program) {
		case "rm":
			return shellFlag(command.args, "rR", "--recursive") ? shellOperands(command.args) : [];
		case "mv": {
			const parsed = parseTargetDirArgs(command.args);
			if (parsed.targetDir !== undefined) return [...parsed.operands];
			return shellFlag(command.args, "T", "--no-target-directory")
				? [...parsed.operands]
				: parsed.operands.slice(0, -1);
		}
		case "cp": {
			const isRecursive =
				shellFlag(command.args, "rRa", "--recursive") || command.args.includes("--archive");
			if (!isRecursive) return [];
			const parsed = parseTargetDirArgs(command.args);
			if (parsed.targetDir !== undefined) return [parsed.targetDir];
			return shellFlag(command.args, "T", "--no-target-directory") ? parsed.operands.slice(-1) : [];
		}
		case "rsync":
			return command.args.some((arg) => arg === "--delete" || arg.startsWith("--delete-"))
				? shellOperands(command.args).slice(-1)
				: [];
		case "find":
			return parseFindDestructiveTargets(command.args, env);
		default:
			return [];
	}
}

function parsePermissionOperands(
	args: readonly string[],
	program: "chmod" | "chown",
): {
	readonly operands: readonly string[];
	readonly hasReference: boolean;
} {
	const operands: string[] = [];
	let hasReference = false;
	let afterEndOfOptions = false;
	let sawMode = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (afterEndOfOptions) {
			operands.push(arg);
			continue;
		}
		if (arg === "--") {
			afterEndOfOptions = true;
			continue;
		}
		if (arg === "--reference") {
			hasReference = true;
			i++;
			continue;
		}
		if (arg.startsWith("--reference=")) {
			hasReference = true;
			continue;
		}
		if (program === "chmod" && !hasReference && !sawMode && CHMOD_SYMBOLIC_REMOVAL_RE.test(arg)) {
			sawMode = true;
			operands.push(arg);
			continue;
		}
		if (arg.startsWith("-")) continue;
		sawMode = true;
		operands.push(arg);
	}
	return { operands, hasReference };
}

function parseValueFlagOperands(
	args: readonly string[],
	valueFlags: ReadonlySet<string>,
): string[] {
	const operands: string[] = [];
	let afterEndOfOptions = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (afterEndOfOptions) {
			operands.push(arg);
			continue;
		}
		if (arg === "--") {
			afterEndOfOptions = true;
			continue;
		}
		if (valueFlags.has(arg)) {
			i++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		operands.push(arg);
	}
	return operands;
}

const TRUNCATE_VALUE_FLAGS: ReadonlySet<string> = new Set(["-s", "--size", "-r", "--reference"]);
const SHRED_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"-n",
	"--iterations",
	"-s",
	"--size",
	"--random-source",
]);

function hudsonStateTargets(command: SimpleCommand, env: ShellEnvironment): string[] {
	const targets = destructiveTargets(command, env);
	switch (command.program) {
		case "rm":
		case "unlink":
		case "rmdir":
			return shellFlag(command.args, "rR", "--recursive") ? targets : shellOperands(command.args);
		case "shred":
			return parseValueFlagOperands(command.args, SHRED_VALUE_FLAGS);
		case "truncate":
			return parseValueFlagOperands(command.args, TRUNCATE_VALUE_FLAGS);
		case "dd": {
			const out: string[] = [];
			for (const arg of command.args) {
				if (arg.startsWith("of=") && arg.length > 3) {
					out.push(expandDdOutputTarget(arg.slice(3), env));
				}
			}
			return out;
		}
		case "cp":
		case "mv": {
			const parsed = parseTargetDirArgs(command.args);
			const out = [...targets];
			if (parsed.targetDir !== undefined) {
				out.push(parsed.targetDir);
			} else if (parsed.operands.length >= 2) {
				const dest = parsed.operands[parsed.operands.length - 1];
				if (dest !== undefined) out.push(dest);
			}
			return out;
		}
		default:
			return targets;
	}
}

function matchSystemTree(command: SimpleCommand, env: ShellEnvironment): string | undefined {
	// @guard:never-system-tree
	const isDarwin = isDarwinEnv(env);
	const targets = destructiveTargets(command, env);
	for (let i = 0; i < targets.length; i++) {
		const target = resolveShellTarget(targets[i], env);
		if (
			target !== undefined &&
			(isProtectedSystemDirectory(target, isDarwin) ||
				matchesConfiguredPath(target, env.home, isDarwin) ||
				env.mounts.some((mount) => matchesConfiguredPath(target, mount, isDarwin)))
		) {
			return target;
		}
	}
	return undefined;
}

function matchSystemDisk(command: SimpleCommand, env: ShellEnvironment): string | undefined {
	// @guard:never-system-disk
	if (env.systemDevices.length === 0) return undefined;
	const targets = shellDeviceTargets(command);
	for (let i = 0; i < targets.length; i++) {
		const value = targets[i];
		if (value === undefined) continue;
		const device = command.program === "diskutil" && !value.includes("/") ? `/dev/${value}` : value;
		const target = resolveShellTarget(device, env);
		if (target !== undefined && env.systemDevices.includes(target)) {
			return target;
		}
	}
	return undefined;
}

function matchRecursivePermissions(
	command: SimpleCommand,
	env: ShellEnvironment,
): string | undefined {
	// @guard:never-recursive-permissions
	if (
		(command.program !== "chmod" && command.program !== "chown") ||
		!shellFlag(command.args, "R", "--recursive")
	) {
		return undefined;
	}
	const isDarwin = isDarwinEnv(env);
	const { operands, hasReference } = parsePermissionOperands(command.args, command.program);
	const start = hasReference ? 0 : 1;
	for (let i = start; i < operands.length; i++) {
		const target = resolveShellTarget(operands[i], env);
		if (
			target !== undefined &&
			(isProtectedSystemDirectory(target, isDarwin) ||
				matchesConfiguredPath(target, env.home, isDarwin) ||
				isProtectedHudsonStateTarget(target, env) ||
				env.mounts.some((mount) => matchesConfiguredPath(target, mount, isDarwin)))
		) {
			return target;
		}
	}
	return undefined;
}

function matchHudsonState(command: SimpleCommand, env: ShellEnvironment): string | undefined {
	// @guard:never-hudson-state
	if (!env.hudsonHome) return undefined;
	const targets = hudsonStateTargets(command, env);
	for (let i = 0; i < targets.length; i++) {
		const target = resolveShellTarget(targets[i], env);
		if (target !== undefined && isProtectedHudsonStateTarget(target, env)) {
			return target;
		}
	}
	return undefined;
}

function commandUsesFindPlaceholder(command: SimpleCommand): boolean {
	return (
		command.args.some((arg) => arg.includes("{}")) ||
		command.writes.some((write) => write.includes("{}"))
	);
}

function substituteFindPlaceholder(commands: readonly SimpleCommand[], root: string): ParsedShell {
	return {
		commands: commands.map((cmd) => ({
			...cmd,
			args: cmd.args.map((arg) => (arg.includes("{}") ? arg.replaceAll("{}", root) : arg)),
			writes: cmd.writes.map((write) =>
				write.includes("{}") ? write.replaceAll("{}", root) : write,
			),
		})),
		forkBomb: false,
	};
}

function matchFindNestedExec(
	command: SimpleCommand,
	env: ShellEnvironment,
	depth: number,
): NeverMatch | null {
	const { roots, execSlices } = parseFindCommand(command.args);
	for (const slice of execSlices) {
		const unwrapped = unwrapExecCommand(slice, env);
		if (unwrapped === undefined) continue;
		if (SHELL_INTERPRETER_PROGRAMS.has(unwrapped.program)) {
			for (const inline of extractShellInlineScripts(unwrapped.program, unwrapped.args)) {
				const parsed = parseNestedShell(inline.script, env, inline.posArgs);
				const directMatch = neverMatchInternal(parsed, env, depth + 1);
				if (directMatch !== null) return directMatch;
				if (parsed.commands.some(commandUsesFindPlaceholder)) {
					for (const root of roots) {
						const substituted = substituteFindPlaceholder(parsed.commands, root);
						const subMatch = neverMatchInternal(substituted, env, depth + 1);
						if (subMatch !== null) return subMatch;
					}
				}
			}
			continue;
		}
		const synthetic: SimpleCommand = {
			cwd: command.cwd,
			program: unwrapped.program,
			args: unwrapped.args,
			writes: [],
			stdin: "",
		};
		const directMatch = neverMatchInternal(
			{ commands: [synthetic], forkBomb: false },
			env,
			depth + 1,
		);
		if (directMatch !== null) return directMatch;
		if (commandUsesFindPlaceholder(synthetic)) {
			for (const root of roots) {
				const substituted = substituteFindPlaceholder([synthetic], root);
				const subMatch = neverMatchInternal(substituted, env, depth + 1);
				if (subMatch !== null) return subMatch;
			}
		}
	}
	return null;
}

function neverMatchInternal(
	shell: ParsedShell,
	env: ShellEnvironment,
	depth: number,
): NeverMatch | null {
	if (shell.forkBomb) {
		return {
			code: "fork_bomb",
			reason: "Fork bomb detected in shell command",
			severity: "critical",
		};
	}
	const commands = shell.commands;
	for (let i = 0; i < commands.length; i++) {
		const command = commands[i];
		if (command === undefined) continue;
		const where = command.cwd === env.cwd ? env : { ...env, cwd: command.cwd };

		const treeTarget = matchSystemTree(command, where);
		if (treeTarget !== undefined) {
			return {
				code: "system_tree",
				reason: `Destructive ${command.program} targets protected tree ${treeTarget}`,
				severity: "critical",
				command: command.program,
				target: treeTarget,
			};
		}

		const diskTarget = matchSystemDisk(command, where);
		if (diskTarget !== undefined) {
			return {
				code: "system_disk",
				reason: `Operation ${command.program} targets system disk ${diskTarget}`,
				severity: "critical",
				command: command.program,
				target: diskTarget,
			};
		}

		const permTarget = matchRecursivePermissions(command, where);
		if (permTarget !== undefined) {
			return {
				code: "recursive_permissions",
				reason: `Recursive ${command.program} targets protected root ${permTarget}`,
				severity: "critical",
				command: command.program,
				target: permTarget,
			};
		}

		const stateTarget = matchHudsonState(command, where);
		if (stateTarget !== undefined) {
			return {
				code: "hudson_state",
				reason: `Destructive ${command.program} targets Hudson state ${stateTarget}`,
				severity: "critical",
				command: command.program,
				target: stateTarget,
			};
		}

		if (depth < MAX_NESTED_SHELL_DEPTH) {
			if (command.program === "find") {
				const nestedFind = matchFindNestedExec(command, where, depth);
				if (nestedFind !== null) return nestedFind;
			} else if (SHELL_INTERPRETER_PROGRAMS.has(command.program)) {
				for (const inline of extractShellInlineScripts(command.program, command.args)) {
					const parsed = parseNestedShell(inline.script, where, inline.posArgs);
					const nestedShell = neverMatchInternal(parsed, where, depth + 1);
					if (nestedShell !== null) return nestedShell;
				}
			}
		}
	}
	return null;
}

export function neverMatch(shell: ParsedShell, env: ShellEnvironment): NeverMatch | null {
	// @guard:never-fork-bomb
	return neverMatchInternal(shell, env, 0);
}
