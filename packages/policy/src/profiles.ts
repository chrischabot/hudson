import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	FilesystemConfig,
	FilesystemPathEntry,
	SandboxRuntimeConfig,
} from "@anthropic-ai/sandbox-runtime";
import { CommandId, ThreadId } from "@hudson/protocol/ids";
import { args } from "@hudson/protocol/schema";

import * as Schema from "effect/Schema";
import {
	type AccessContract,
	type AccessSetting,
	type CompiledProfile,
	type DirectNetworkConfig,
	type HostWriteClosed,
	ProfileConflictError,
	SandboxProfileNameSchema,
	SHA256_HEX_RE,
	UnrepresentableProfileError,
} from "./types.ts";

const DEVELOPMENT_DOMAIN_ROOTS = [
	"alpinelinux.org",
	"anaconda.com",
	"apache.org",
	"apt.llvm.org",
	"archlinux.org",
	"azure.com",
	"bitbucket.org",
	"bower.io",
	"bun.com",
	"bun.sh",
	"centos.org",
	"cocoapods.org",
	"continuum.io",
	"cpan.org",
	"crates.io",
	"debian.org",
	"docker.com",
	"docker.io",
	"dot.net",
	"dotnet.microsoft.com",
	"eclipse.org",
	"fedoraproject.org",
	"gcr.io",
	"ghcr.io",
	"github.com",
	"githubusercontent.com",
	"gitlab.com",
	"golang.org",
	"google.com",
	"goproxy.io",
	"gradle.org",
	"hashicorp.com",
	"haskell.org",
	"hex.pm",
	"java.com",
	"java.net",
	"jcenter.bintray.com",
	"json-schema.org",
	"json.schemastore.org",
	"k8s.io",
	"launchpad.net",
	"maven.org",
	"mcr.microsoft.com",
	"metacpan.org",
	"microsoft.com",
	"nodejs.org",
	"npmjs.com",
	"npmjs.org",
	"nuget.org",
	"oracle.com",
	"packagecloud.io",
	"packages.microsoft.com",
	"packagist.org",
	"pkg.go.dev",
	"ppa.launchpad.net",
	"pub.dev",
	"pypa.io",
	"pypi.org",
	"pypi.python.org",
	"pythonhosted.org",
	"quay.io",
	"ruby-lang.org",
	"rubyforge.org",
	"rubygems.org",
	"rubyonrails.org",
	"rustup.rs",
	"rvm.io",
	"sourceforge.net",
	"spring.io",
	"swift.org",
	"ubuntu.com",
	"visualstudio.com",
	"yarnpkg.com",
] as const;

const developmentDomains: readonly string[] = DEVELOPMENT_DOMAIN_ROOTS.flatMap((domain) => [
	domain,
	`*.${domain}`,
]);

const CODE_HOST_RE = /^(?:\*\.)?(github\.com|githubusercontent\.com|gitlab\.com|bitbucket\.org)$/u;
const codeHostDomains: readonly string[] = developmentDomains.filter((name) =>
	CODE_HOST_RE.test(name),
);

export const PROTECTED_HOME_RELATIVE_PATHS = [
	".ssh",
	".codex",
	".gnupg",
	".aws",
	".config/gh",
	".kube",
	".docker/config.json",
	".npmrc",
	".netrc",
	".pypirc",
	"Library/Keychains",
	".local/share/keyrings",
] as const;

const PROTECTED_WORKSPACE_RELATIVE_PATHS = [
	".git/hooks",
	".gitconfig",
	".gitmodules",
	".bashrc",
	".bash_profile",
	".zshrc",
	".zprofile",
	".profile",
	".ripgreprc",
	".mcp.json",
] as const;

export function defaultProtectedRoots(
	userHome: string,
	workspaces: readonly string[] = [],
): readonly string[] {
	const out: string[] = [];
	for (const rel of PROTECTED_HOME_RELATIVE_PATHS) {
		out.push(join(userHome, rel));
	}
	for (const ws of workspaces) {
		for (const rel of PROTECTED_WORKSPACE_RELATIVE_PATHS) {
			out.push(join(ws, rel));
		}
	}
	return out;
}

const NonEmptyPathSchema = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));

const LiteralPathEntrySchema = args({
	path: NonEmptyPathSchema,
	literal: Schema.Literal(true),
});

const FilesystemPathEntrySchema = Schema.Union([NonEmptyPathSchema, LiteralPathEntrySchema]);

const DirectNetworkSchema = args({
	mode: Schema.Literal("open"),
	allowLocalBinding: Schema.Boolean,
	allowUnixSockets: Schema.optionalKey(Schema.Array(NonEmptyPathSchema)),
});

const DirectFilesystemSchema = args({
	denyRead: Schema.Array(FilesystemPathEntrySchema),
	allowWrite: Schema.Array(FilesystemPathEntrySchema),
	denyWrite: Schema.Array(FilesystemPathEntrySchema),
	allowRead: Schema.optionalKey(Schema.Array(FilesystemPathEntrySchema)),
	allowGitConfig: Schema.optionalKey(Schema.Boolean),
	disabled: Schema.optionalKey(Schema.Boolean),
});

const SeccompSchema = args({
	argv0: Schema.optionalKey(NonEmptyPathSchema),
	applyPath: Schema.optionalKey(NonEmptyPathSchema),
});

const DirectProfileSchema = args({
	filesystem: DirectFilesystemSchema,
	network: DirectNetworkSchema,
	seccomp: Schema.optionalKey(SeccompSchema),
});

const CustomRuleSchema = args({
	path: NonEmptyPathSchema,
	access: Schema.Literals(["read", "write", "deny"]),
});

const CustomDomainsSchema = Schema.Record(Schema.String, Schema.Literals(["allow", "deny"])).pipe(
	Schema.check(Schema.makeFilter((record) => Object.keys(record).every((key) => key.length > 0))),
);

const CustomNetworkSchema = args({
	mode: Schema.Literals(["open", "allowlist", "none"]),
	domains: CustomDomainsSchema,
	sets: Schema.Array(Schema.Literals(["dev-defaults", "code-hosts"])),
	allowLocalBinding: Schema.Boolean,
	unixSockets: Schema.Array(NonEmptyPathSchema),
});

const CustomProfileDefinitionSchema = args({
	id: SandboxProfileNameSchema,
	extends: Schema.optionalKey(NonEmptyPathSchema),
	enforcement: Schema.Literals(["managed", "external"]),
	filesystem: Schema.Array(CustomRuleSchema),
	network: Schema.optionalKey(CustomNetworkSchema),
});

const CustomProfileDefinitionsSchema = Schema.Array(CustomProfileDefinitionSchema);

type CustomRule = Schema.Schema.Type<typeof CustomRuleSchema>;
type CustomNetwork = Schema.Schema.Type<typeof CustomNetworkSchema>;
type CustomProfileDefinition = Schema.Schema.Type<typeof CustomProfileDefinitionSchema>;

interface ResolvedCustomEntry {
	readonly path: string;
	readonly anchor: string;
	readonly glob: boolean;
	readonly access: CustomRule["access"];
}

interface ResolvedCustomSandbox {
	readonly base: string | undefined;
	readonly entries: readonly ResolvedCustomEntry[];
	readonly network:
		| {
				readonly mode: CustomNetwork["mode"];
				readonly allowLocalBinding: boolean;
				readonly unixSockets: readonly string[];
				readonly allowedDomains: readonly string[];
				readonly deniedDomains: readonly string[];
		  }
		| undefined;
}

interface LazySandboxRuntime {
	readonly FilesystemConfigSchema: { parse(value: unknown): FilesystemConfig };
	readonly SandboxRuntimeConfigSchema: { parse(value: unknown): SandboxRuntimeConfig };
	readonly getDefaultWritePaths: (fs: {
		denyRead: FilesystemPathEntry[];
		allowRead?: FilesystemPathEntry[];
	}) => string[];
}

let cachedSandboxRuntimePromise: Promise<LazySandboxRuntime> | undefined;

async function loadSandboxRuntime(): Promise<LazySandboxRuntime> {
	cachedSandboxRuntimePromise ??= import("@anthropic-ai/sandbox-runtime").then((mod) => ({
		FilesystemConfigSchema: mod.FilesystemConfigSchema,
		SandboxRuntimeConfigSchema: mod.SandboxRuntimeConfigSchema,
		getDefaultWritePaths: mod.getDefaultWritePaths,
	}));
	return cachedSandboxRuntimePromise;
}

function withinProfileRoot(target: string, root: string): boolean {
	const sub = relative(root, target);
	return sub !== ".." && !sub.startsWith(`..${sep}`) && !isAbsolute(sub);
}

function isMissingErrno(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function canonicalProfilePath(input: string): Promise<string> {
	if (!isAbsolute(input) || input.split(sep).includes("..")) {
		throw new ProfileConflictError({
			path: input,
			reason: "Expected an absolute profile path without parent traversal",
			code: "invalid_path",
		});
	}
	const resolvedInput = resolve(input);
	try {
		return await realpath(resolvedInput);
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			(error.code === "EOPNOTSUPP" || error.code === "ENOTSUP")
		) {
			let target = resolvedInput;
			const seen = new Set<string>();
			for (;;) {
				if (seen.has(target)) {
					throw new ProfileConflictError({
						path: resolvedInput,
						reason: "Symbolic link cycle in socket path",
						code: "symlink_cycle",
					});
				}
				seen.add(target);
				const parent = await realpath(dirname(target));
				const leaf = join(parent, basename(target));
				const item = await lstat(leaf);
				if (item.isSocket()) return leaf;
				if (!item.isSymbolicLink()) throw error;
				target = resolve(parent, await readlink(leaf));
			}
		}
		if (!isMissingErrno(error)) throw error;
	}
	const item = await lstat(resolvedInput).catch((error: unknown) => {
		if (!isMissingErrno(error)) throw error;
		return undefined;
	});
	if (item?.isSymbolicLink()) {
		throw new ProfileConflictError({
			path: resolvedInput,
			reason: "Unresolved symbolic link in profile",
			code: "dangling_symlink",
		});
	}
	const parent = dirname(resolvedInput);
	if (parent === resolvedInput) {
		throw new ProfileConflictError({
			path: resolvedInput,
			reason: "Missing filesystem root",
			code: "missing_root",
		});
	}
	return join(await canonicalProfilePath(parent), basename(resolvedInput));
}

function uniqueSorted(paths: readonly string[]): string[] {
	return [...new Set(paths)].sort();
}

const TEXT_CHARACTERS = new Set(["-", ".", "^", "$", "+", "{", "}", "(", ")", "|", "]", "\\"]);
const SET_MEMBERS = 8;
const NAME_RANGES: readonly (readonly [string, string])[] = [
	["0", "9"],
	["A", "Z"],
	["a", "z"],
];

function characterSetExcept(kept: ReadonlySet<string>): string[] {
	const excluded =
		process.platform === "darwin"
			? new Set(
					[...kept].flatMap((character) => [character.toLowerCase(), character.toUpperCase()]),
				)
			: kept;
	const members: string[] = [];
	for (const [from, to] of NAME_RANGES) {
		let start: string | undefined;
		let last: string | undefined;
		for (let code = from.charCodeAt(0); code <= to.charCodeAt(0) + 1; code++) {
			const character = String.fromCharCode(code);
			if (code <= to.charCodeAt(0) && !excluded.has(character)) {
				start ??= character;
				last = character;
			} else if (start !== undefined && last !== undefined) {
				members.push(start === last ? start : `${start}-${last}`);
				start = undefined;
			}
		}
	}
	for (let code = 0x20; code < 0x7f; code++) {
		const character = String.fromCharCode(code);
		if (
			!/[0-9A-Za-z/[]/u.test(character) &&
			!TEXT_CHARACTERS.has(character) &&
			!excluded.has(character)
		) {
			members.push(character);
		}
	}
	const sets: string[] = [];
	for (let index = 0; index < members.length; index += SET_MEMBERS) {
		sets.push(members.slice(index, index + SET_MEMBERS).join(""));
	}
	return sets;
}

function exactName(name: string): string {
	const last = name.at(-1) ?? "";
	return TEXT_CHARACTERS.has(last) || last === "[" ? name : `${name.slice(0, -1)}[${last}-${last}]`;
}

function namesExcept(directory: string, kept: readonly string[]): string[] {
	const patterns: string[] = [];
	const visit = (prefix: string, names: readonly string[]) => {
		if (prefix !== "" && !names.includes(prefix)) {
			patterns.push(join(directory, exactName(prefix)));
		}
		const next = new Set<string>();
		for (const name of names) {
			if (name.length > prefix.length) {
				const ch = name[prefix.length];
				if (ch !== undefined) next.add(ch);
			}
		}
		if (next.size === 0) {
			patterns.push(join(directory, `${prefix}?*`));
			return;
		}
		for (const others of characterSetExcept(next)) {
			patterns.push(join(directory, `${prefix}[${others}]*`));
		}
		if (!next.has("[")) patterns.push(join(directory, `${prefix}[[-[]*`));
		for (const character of TEXT_CHARACTERS) {
			if (!next.has(character)) patterns.push(join(directory, `${prefix}${character}*`));
		}
		for (const character of [...next].sort()) {
			visit(
				prefix + character,
				names.filter((name) => name.startsWith(prefix + character)),
			);
		}
	};
	visit("", kept);
	return patterns;
}

function channelExclusion(active: string, exceptions: readonly string[]): string[] {
	type Node = Map<string, Node | true>;
	const tree: Node = new Map();
	for (const exception of exceptions) {
		const parts = relative(active, exception).split(sep);
		let node = tree;
		for (const [index, part] of parts.entries()) {
			const child = node.get(part);
			if (child === true) break;
			if (index === parts.length - 1) {
				node.set(part, true);
				break;
			}
			const next: Node = child ?? new Map();
			node.set(part, next);
			node = next;
		}
	}
	const patterns: string[] = [];
	const walk = (directory: string, node: Node) => {
		patterns.push(...namesExcept(directory, [...node.keys()].sort()));
		for (const [name, child] of node) {
			if (child !== true) walk(join(directory, name), child);
		}
	};
	walk(active, tree);
	return patterns;
}

interface ComposeWriteRootsInput {
	readonly writable: readonly string[];
	readonly runtimeWritable: readonly string[];
	readonly workspace: string;
	readonly additionalWorkspaces?: readonly string[];
	readonly temporary: string;
	readonly writeClosed?: HostWriteClosed;
}

async function composeProfileWriteRoots(
	input: ComposeWriteRootsInput,
	signal: AbortSignal,
): Promise<{
	readonly allowWrite: readonly string[];
	readonly denyWrite: readonly string[];
	readonly excludeWrite: readonly string[];
}> {
	signal.throwIfAborted();
	const closed = input.writeClosed;
	const writable = await Promise.all(input.writable.map(canonicalProfilePath));
	if (!closed) return { allowWrite: uniqueSorted(writable), denyWrite: [], excludeWrite: [] };

	const closedHostPaths = [...closed.servicePaths, ...closed.socketDirectories];
	const [active, homes, fixed, workspaces, temporary, runtimeWritable] = await Promise.all([
		canonicalProfilePath(closed.activeHome),
		Promise.all(closed.channelHomes.map(canonicalProfilePath)),
		Promise.all(closedHostPaths.map(canonicalProfilePath)),
		Promise.all([input.workspace, ...(input.additionalWorkspaces ?? [])].map(canonicalProfilePath)),
		canonicalProfilePath(input.temporary),
		Promise.all(
			input.runtimeWritable.map((path) =>
				withinProfileRoot(path, "/dev") ? path : canonicalProfilePath(path),
			),
		),
	]);
	if (!homes.includes(active)) {
		throw new ProfileConflictError({
			path: active,
			reason: "Active channel is absent from signed homes",
			code: "active_home_missing",
		});
	}
	const parsedThreadId = Schema.decodeUnknownSync(ThreadId)(closed.threadId);
	const thread = join(active, "threads", parsedThreadId);
	const tmp = join(thread, "tmp");
	if (temporary !== tmp || (await canonicalProfilePath(tmp)) !== tmp) {
		throw new ProfileConflictError({
			path: input.temporary,
			reason: "Temporary directory must belong to the bound thread",
			code: "temporary_mismatch",
		});
	}
	const exceptions: string[] = [tmp];
	if (closed.commandId !== undefined) {
		const parsedCommandId = Schema.decodeUnknownSync(CommandId)(closed.commandId);
		const journal = join(thread, "commands", parsedCommandId);
		if ((await canonicalProfilePath(journal)) !== journal) {
			throw new ProfileConflictError({
				path: journal,
				reason: "Command journal resolves outside its signed location",
				code: "journal_escape",
			});
		}
		exceptions.push(journal);
	}
	for (const [index, workspace] of workspaces.entries()) {
		const original =
			index === 0 ? input.workspace : (input.additionalWorkspaces?.[index - 1] ?? workspace);
		const insideHome = homes.some((home) => withinProfileRoot(workspace, home));
		const lexicalHome = closed.channelHomes.some((home) => withinProfileRoot(original, home));
		if (!insideHome && !lexicalHome) continue;
		const checkout = ["work", "worktrees"].some((name) => {
			const parent = join(active, name);
			return workspace !== parent && withinProfileRoot(workspace, parent);
		});
		if (!checkout) {
			throw new ProfileConflictError({
				path: original,
				reason: "Expected the bound checkout beneath work or worktrees",
				code: "invalid_checkout_location",
			});
		}
		exceptions.push(workspace);
	}
	for (const path of exceptions) {
		if (
			fixed.some((root) => withinProfileRoot(path, root)) ||
			homes.some((home) => home !== active && withinProfileRoot(path, home))
		) {
			throw new ProfileConflictError({
				path,
				reason: "Thread exception overlaps another write-closed path",
				code: "exception_overlap",
			});
		}
	}
	for (const [index, path] of input.writable.entries()) {
		if (closedHostPaths.some((root) => withinProfileRoot(path, root))) {
			throw new ProfileConflictError({
				path,
				reason: "Write grant opens a protected host location",
				code: "protected_host_location",
			});
		}
		const resolvedPath = writable[index];
		if (
			resolvedPath !== undefined &&
			closed.channelHomes.some((home, homeIndex) => {
				const resolvedHome = homes[homeIndex];
				return (
					resolvedHome !== undefined &&
					withinProfileRoot(path, home) &&
					!withinProfileRoot(resolvedPath, resolvedHome)
				);
			})
		) {
			throw new ProfileConflictError({
				path,
				reason: "Write grant follows a link out of a protected channel",
				code: "channel_symlink_escape",
			});
		}
	}
	const implicitDenies = runtimeWritable.filter(
		(path) =>
			withinProfileRoot(path, active) && !exceptions.some((root) => withinProfileRoot(path, root)),
	);
	for (const path of runtimeWritable) {
		if (implicitDenies.includes(path) && exceptions.some((root) => withinProfileRoot(root, path))) {
			throw new UnrepresentableProfileError({
				path,
				reason: "Runtime write root encloses a thread exception",
			});
		}
	}
	const allowWrite = uniqueSorted([...writable, ...workspaces, ...exceptions]);
	const enclosing = [...allowWrite, ...runtimeWritable].some(
		(path) => path !== active && withinProfileRoot(active, path),
	);
	for (const path of allowWrite) {
		if (path === active) {
			throw new ProfileConflictError({
				path,
				reason: "Write grant opens the active channel",
				code: "active_channel_write",
			});
		}
		if (
			homes.some((home) => home !== active && withinProfileRoot(path, home)) ||
			(withinProfileRoot(path, active) && !exceptions.some((root) => withinProfileRoot(path, root)))
		) {
			throw new ProfileConflictError({
				path,
				reason: "Write grant opens a protected channel location",
				code: "protected_channel_location",
			});
		}
		if (fixed.some((root) => withinProfileRoot(path, root))) {
			throw new ProfileConflictError({
				path,
				reason: "Write grant opens a protected host location",
				code: "protected_host_location",
			});
		}
	}
	signal.throwIfAborted();
	return {
		allowWrite,
		denyWrite: uniqueSorted([
			...homes.filter((home) => home !== active),
			...fixed,
			...implicitDenies,
		]),
		excludeWrite: enclosing ? channelExclusion(active, exceptions) : [],
	};
}

function globPrefixAnchor(pattern: string): string | undefined {
	const at = pattern.search(/[?*[{]/u);
	return at < 0 ? undefined : dirname(`${pattern.slice(0, at)}_`);
}

interface CustomSandboxRoots {
	readonly workspace: string;
	readonly additionalWorkspaces?: readonly string[];
	readonly temporary: string;
	readonly caches: readonly string[];
	readonly userHome: string;
	readonly platform?: NodeJS.Platform;
}

async function expandCustomEntry(
	entry: CustomRule,
	roots: CustomSandboxRoots,
	signal: AbortSignal,
): Promise<ResolvedCustomEntry[]> {
	const names: Record<string, readonly string[]> = {
		":workspace": [roots.workspace, ...(roots.additionalWorkspaces ?? [])],
		":tmp": [roots.temporary],
		":caches": roots.caches,
		":home": [roots.userHome],
	};
	const symbol = entry.path.split("/", 1)[0] ?? "";
	const named = names[symbol];
	if (!named && !isAbsolute(entry.path)) {
		throw new UnrepresentableProfileError({
			path: entry.path,
			reason: "Unknown sandbox path",
		});
	}
	const requested = named
		? named.map((root) => join(root, entry.path.slice(symbol.length)))
		: [entry.path];
	const out: ResolvedCustomEntry[] = [];
	const platform = roots.platform ?? process.platform;
	for (const candidate of requested) {
		signal.throwIfAborted();
		if (entry.path.split("/").includes("..")) {
			throw new ProfileConflictError({
				path: entry.path,
				reason: "Parent traversal in sandbox profile",
				code: "parent_traversal",
			});
		}
		const subtree =
			candidate.endsWith("/**") && !globPrefixAnchor(candidate.slice(0, -3))
				? candidate.slice(0, -3) || "/"
				: candidate;
		const prefix = globPrefixAnchor(subtree);
		const anchor = await canonicalProfilePath(prefix ?? subtree);
		if (prefix && platform !== "darwin") {
			throw new UnrepresentableProfileError({
				path: candidate,
				reason: "This platform cannot enforce this filesystem glob",
				platform,
			});
		}
		out.push({
			path: prefix ? join(anchor, relative(prefix, subtree)) : anchor,
			anchor,
			glob: prefix !== undefined,
			access: entry.access,
		});
	}
	return out;
}

async function resolveCustomSandbox(
	source: unknown,
	selection: string,
	roots: CustomSandboxRoots,
	signal: AbortSignal,
): Promise<ResolvedCustomSandbox> {
	signal.throwIfAborted();
	let records: readonly CustomProfileDefinition[];
	try {
		records = Schema.decodeUnknownSync(CustomProfileDefinitionsSchema)(source);
	} catch (error) {
		throw new UnrepresentableProfileError({
			path: selection,
			reason: error instanceof Error ? error.message : "Invalid custom sandbox profile definitions",
		});
	}
	const profiles = new Map<string, CustomProfileDefinition>();
	for (const record of records) {
		if (profiles.has(record.id)) {
			throw new ProfileConflictError({
				path: selection,
				reason: "Duplicate sandbox profile identifier",
				code: "duplicate_profile_id",
			});
		}
		profiles.set(record.id, record);
	}
	const chain: CustomProfileDefinition[] = [];
	const visited = new Set<string>();
	let id: string | undefined = selection;
	while (id && !id.startsWith(":")) {
		if (visited.has(id)) {
			throw new ProfileConflictError({
				path: id,
				reason: "Cyclic sandbox profile inheritance",
				code: "cyclic_inheritance",
			});
		}
		visited.add(id);
		const profile = profiles.get(id);
		if (!profile) {
			throw new UnrepresentableProfileError({
				path: id,
				reason: "Unknown sandbox profile",
			});
		}
		if (profile.enforcement === "external") {
			throw new UnrepresentableProfileError({
				path: id,
				reason: "External enforcement requires a provider-managed host",
			});
		}
		chain.unshift(profile);
		id = profile.extends;
	}
	if (id && id !== ":workspace" && id !== ":sealed") {
		throw new UnrepresentableProfileError({
			path: id,
			reason: "Unknown managed base profile",
		});
	}
	const paths = new Map<string, ResolvedCustomEntry>();
	let configured: CustomNetwork | undefined;
	for (const profile of chain) {
		if (profile.network) configured = profile.network;
		for (const entry of profile.filesystem) {
			for (const row of await expandCustomEntry(entry, roots, signal)) {
				paths.set(row.path, row);
			}
		}
	}
	const entries = [...paths.values()].sort((a, b) => a.path.length - b.path.length);
	for (const entry of entries) {
		const ancestors = entries.filter(
			(row) =>
				row.path !== entry.path &&
				withinProfileRoot(entry.anchor, row.glob ? row.anchor : row.path),
		);
		const decisions = [...ancestors, entry].map((row) => row.access === "deny");
		let changes = 0;
		for (let i = 1; i < decisions.length; i++) {
			if (decisions[i] !== decisions[i - 1]) changes++;
		}
		if (
			changes > 1 ||
			(entry.access === "write" && ancestors.some((row) => row.access === "deny"))
		) {
			throw new UnrepresentableProfileError({
				path: entry.path,
				reason: "Sandbox entry requires a third filesystem rule level",
			});
		}
	}
	const domains = new Map<string, "allow" | "deny">();
	for (const set of configured?.sets ?? []) {
		const listed = set === "dev-defaults" ? developmentDomains : codeHostDomains;
		for (const domain of listed) domains.set(domain, "allow");
	}
	for (const [domain, decision] of Object.entries(configured?.domains ?? {})) {
		domains.set(domain, decision);
	}
	return {
		base: id,
		entries,
		network: configured
			? {
					mode: configured.mode,
					allowLocalBinding: configured.allowLocalBinding,
					unixSockets: configured.unixSockets,
					allowedDomains: [...domains]
						.filter(([, choice]) => choice === "allow")
						.map(([domain]) => domain),
					deniedDomains: [...domains]
						.filter(([, choice]) => choice === "deny")
						.map(([domain]) => domain),
				}
			: undefined,
	};
}

function stripTrailingGlobSuffix(pattern: string): string {
	return pattern.endsWith("/**") ? pattern.slice(0, -3) || "/" : pattern;
}

function hasGlobMeta(pattern: string): boolean {
	return /[*?[\]]/u.test(pattern);
}

type GlobToken =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "separator" }
	| { readonly kind: "anyChar" }
	| { readonly kind: "star" }
	| { readonly kind: "globstar" }
	| { readonly kind: "globstarSlash" }
	| { readonly kind: "set"; readonly ranges: readonly (readonly [number, number])[] };

function parseSetRanges(members: string): readonly (readonly [number, number])[] | undefined {
	if (members === "") return undefined;
	const ranges: (readonly [number, number])[] = [];
	for (let i = 0; i < members.length; i++) {
		const isRange = members[i + 1] === "-" && i + 2 < members.length;
		const from = members.charCodeAt(i);
		if (isRange) i += 2;
		const to = members.charCodeAt(i);
		if (to < from) return undefined;
		ranges.push([from, to]);
	}
	return ranges;
}

function parseGlobTokens(pattern: string): readonly GlobToken[] {
	// external(@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js): mirrors parseGlob token collapsing and literal bracket rules without regex backtracking
	const tokens: GlobToken[] = [];
	let textStart = 0;
	const endText = (at: number) => {
		if (textStart < at) {
			tokens.push({ kind: "text", text: pattern.slice(textStart, at) });
		}
	};
	const addWildcard = (kind: "star" | "globstar" | "globstarSlash") => {
		const kindAt = (fromEnd: number) => tokens[tokens.length - fromEnd]?.kind;
		if (kindAt(1) === "globstar" || kindAt(1) === kind) return;
		const isGlobstar =
			kind === "globstar" ||
			(kindAt(2) === kind && (kindAt(1) === "star" || kindAt(1) === "globstarSlash"));
		if (!isGlobstar) {
			tokens.push({ kind });
			return;
		}
		while (kindAt(1) === "star" || kindAt(1) === "globstarSlash") tokens.pop();
		tokens.push({ kind: "globstar" });
	};

	let bracketsAreTextUntil = 0;
	let i = 0;
	while (i < pattern.length) {
		const ch = pattern[i];
		if (ch === "/") {
			endText(i);
			tokens.push({ kind: "separator" });
			textStart = ++i;
		} else if (ch === "?") {
			endText(i);
			tokens.push({ kind: "anyChar" });
			textStart = ++i;
		} else if (ch === "*") {
			endText(i);
			const start = i;
			while (pattern[i] === "*") i++;
			const withSeparator = i - start >= 2 && pattern[i] === "/";
			const rest = i - start - (withSeparator ? 2 : 0);
			if (rest >= 2) addWildcard("globstar");
			if (rest === 1) addWildcard("star");
			if (withSeparator) addWildcard("globstarSlash");
			textStart = withSeparator ? ++i : i;
		} else if (ch === "[") {
			if (i < bracketsAreTextUntil) {
				i++;
				continue;
			}
			const close = pattern.indexOf("]", i + 1);
			if (close === -1) {
				bracketsAreTextUntil = pattern.length;
				i++;
				continue;
			}
			const members = pattern.slice(i + 1, close);
			const ranges = parseSetRanges(members);
			if (ranges === undefined) {
				bracketsAreTextUntil = close + 1;
				i++;
				continue;
			}
			endText(i);
			tokens.push({ kind: "set", ranges });
			textStart = i = close + 1;
		} else {
			i++;
		}
	}
	endText(i);
	return tokens;
}

function matchesSetRanges(code: number, ranges: readonly (readonly [number, number])[]): boolean {
	for (let i = 0; i < ranges.length; i++) {
		const range = ranges[i];
		if (range !== undefined && code >= range[0] && code <= range[1]) return true;
	}
	return false;
}

function compileGlobMatcher(pattern: string, deny: boolean): (target: string) => boolean {
	const tokens = parseGlobTokens(pattern);
	return (target: string) => {
		const len = target.length;
		let curr = new Uint8Array(len + 1);
		let next = new Uint8Array(len + 1);
		curr[0] = 1;
		let hasState = true;

		for (let t = 0; t < tokens.length && hasState; t++) {
			const token = tokens[t];
			if (!token) continue;
			next.fill(0);
			hasState = false;

			switch (token.kind) {
				case "text": {
					const text = token.text;
					const tlen = text.length;
					for (let pos = 0; pos <= len - tlen; pos++) {
						if (curr[pos] === 1 && target.startsWith(text, pos)) {
							next[pos + tlen] = 1;
							hasState = true;
						}
					}
					break;
				}
				case "separator": {
					for (let pos = 0; pos < len; pos++) {
						if (curr[pos] === 1 && target.charCodeAt(pos) === 47) {
							next[pos + 1] = 1;
							hasState = true;
						}
					}
					break;
				}
				case "anyChar": {
					for (let pos = 0; pos < len; pos++) {
						if (curr[pos] === 1 && target.charCodeAt(pos) !== 47) {
							next[pos + 1] = 1;
							hasState = true;
						}
					}
					break;
				}
				case "set": {
					const ranges = token.ranges;
					for (let pos = 0; pos < len; pos++) {
						if (curr[pos] === 1 && matchesSetRanges(target.charCodeAt(pos), ranges)) {
							next[pos + 1] = 1;
							hasState = true;
						}
					}
					break;
				}
				case "star": {
					for (let pos = 0; pos <= len; pos++) {
						if (curr[pos] !== 1) continue;
						let k = pos;
						while (k <= len) {
							if (next[k] === 0) {
								next[k] = 1;
								hasState = true;
							}
							if (k === len || target.charCodeAt(k) === 47) break;
							k++;
						}
					}
					break;
				}
				case "globstar": {
					let minPos = -1;
					for (let pos = 0; pos <= len; pos++) {
						if (curr[pos] === 1) {
							minPos = pos;
							break;
						}
					}
					if (minPos >= 0) {
						next.fill(1, minPos);
						hasState = true;
					}
					break;
				}
				case "globstarSlash": {
					let minPos = -1;
					for (let pos = 0; pos <= len; pos++) {
						if (curr[pos] === 1) {
							if (minPos < 0) minPos = pos;
							next[pos] = 1;
							hasState = true;
						}
					}
					if (minPos >= 0) {
						for (let k = minPos; k < len; k++) {
							if (target.charCodeAt(k) === 47) {
								next[k + 1] = 1;
								hasState = true;
							}
						}
					}
					break;
				}
			}

			const swap = curr;
			curr = next;
			next = swap;
		}

		if (!hasState) return false;
		if (curr[len] === 1) return true;
		if (!deny) return false;
		for (let pos = 0; pos < len; pos++) {
			if (curr[pos] === 1 && target.charCodeAt(pos) === 47) return true;
		}
		return false;
	};
}

const filesystemMatcherCache = new WeakMap<
	FilesystemConfig,
	(target: string, access: "read" | "write") => boolean
>();

function buildFilesystemMatcher(
	filesystem: FilesystemConfig,
): (target: string, access: "read" | "write") => boolean {
	const compileList = (entries: readonly FilesystemPathEntry[], deny: boolean) => {
		const roots: string[] = [];
		const matchers: ((target: string) => boolean)[] = [];
		for (const entry of entries) {
			const raw = typeof entry === "string" ? stripTrailingGlobSuffix(entry) : entry.path;
			if (typeof entry === "string" && hasGlobMeta(raw)) {
				matchers.push(compileGlobMatcher(raw, deny));
			} else {
				roots.push(raw);
			}
		}
		return (target: string) => {
			for (let i = 0; i < roots.length; i++) {
				const root = roots[i];
				if (root !== undefined && withinProfileRoot(target, root)) return true;
			}
			for (let i = 0; i < matchers.length; i++) {
				if (matchers[i]?.(target)) return true;
			}
			return false;
		};
	};
	const deniedRead = compileList(filesystem.denyRead, true);
	const allowedRead = compileList(filesystem.allowRead ?? [], false);
	const deniedWrite = compileList(filesystem.denyWrite, true);
	const allowedWrite = compileList(filesystem.allowWrite, false);
	return (target: string, access: "read" | "write") =>
		access === "write"
			? allowedWrite(target) && !deniedWrite(target)
			: !deniedRead(target) || allowedRead(target);
}

export function allowsProfilePath(
	profile: CompiledProfile,
	target: string,
	access: "read" | "write",
): boolean {
	if (profile.filesystem.disabled || !isAbsolute(target)) return false;
	let evaluate = filesystemMatcherCache.get(profile.filesystem);
	if (!evaluate) {
		evaluate = buildFilesystemMatcher(profile.filesystem);
		filesystemMatcherCache.set(profile.filesystem, evaluate);
	}
	return evaluate(target, access);
}

async function parseCompiledProfileAsync(value: unknown): Promise<CompiledProfile | null> {
	if (value === null) return null;
	const runtime = await loadSandboxRuntime();
	const network =
		typeof value === "object" && value !== null && "network" in value
			? (value as Record<string, unknown>).network
			: undefined;
	if (typeof network === "object" && network !== null && "mode" in network) {
		const parsed = Schema.decodeUnknownSync(DirectProfileSchema)(value);
		const filesystem = runtime.FilesystemConfigSchema.parse(parsed.filesystem);
		if (filesystem.disabled) {
			throw new UnrepresentableProfileError({
				path: "<filesystem>",
				reason: "A managed filesystem cannot be disabled",
			});
		}
		return { filesystem, network: parsed.network as DirectNetworkConfig };
	}
	const managed = runtime.SandboxRuntimeConfigSchema.parse(value);
	if (managed.filesystem.disabled) {
		throw new UnrepresentableProfileError({
			path: "<filesystem>",
			reason: "A managed filesystem cannot be disabled",
		});
	}
	return managed;
}

interface SkillRevisionRoots {
	readonly directory: string;
	readonly revisions: readonly string[];
}

interface ManagedProfileInputs {
	readonly customProfiles?: { readonly definitions: unknown; readonly userHome: string };
	readonly skills?: SkillRevisionRoots;
	readonly setting: AccessSetting;
	readonly workspace: string;
	readonly additionalWorkspaces?: readonly string[];
	readonly temporary: string;
	readonly caches: readonly string[];
	readonly credentialPaths: readonly string[];
	readonly protectedWritePaths?: readonly string[];
	readonly toolchainRead?: readonly string[];
	readonly systemRead?: readonly string[];
	readonly projectDomains?: readonly string[];
	readonly unixSockets?: readonly string[];
	readonly enforcement?: "managed" | "external";
	readonly platform?: NodeJS.Platform;
	readonly writeClosed?: HostWriteClosed;
}

async function resolveUniquePaths(paths: readonly string[]): Promise<string[]> {
	return uniqueSorted(await Promise.all(paths.map(canonicalProfilePath)));
}

async function linuxDenies(
	paths: readonly string[],
	signal: AbortSignal,
): Promise<FilesystemPathEntry[]> {
	const entries = new Set<string>();
	async function visit(target: string, depth: number): Promise<void> {
		signal.throwIfAborted();
		if (entries.has(target)) return;
		entries.add(target);
		if (!depth) return;
		try {
			if (!(await lstat(target)).isDirectory()) return;
			for (const name of await readdir(target)) {
				await visit(join(target, name), depth - 1);
			}
		} catch (error) {
			if (!isMissingErrno(error)) throw error;
		}
	}
	for (const target of paths) await visit(target, 3);
	return [...entries].sort().map((path) => ({ path, literal: true as const }));
}

async function withSkillRevisionRoots(
	profile: CompiledProfile,
	skills: SkillRevisionRoots,
	signal: AbortSignal,
): Promise<CompiledProfile> {
	signal.throwIfAborted();
	const parent = await canonicalProfilePath(dirname(skills.directory));
	const root = join(parent, basename(skills.directory));
	if (root !== (await canonicalProfilePath(skills.directory))) {
		throw new ProfileConflictError({
			path: skills.directory,
			reason: "Skill store resolves outside its host location",
			code: "skill_store_escape",
		});
	}
	const pins = await Promise.all(
		[...new Set(skills.revisions)].sort().map(async (revision) => {
			if (!SHA256_HEX_RE.test(revision)) {
				throw new ProfileConflictError({
					path: root,
					reason: "Invalid pinned skill revision",
					code: "invalid_skill_revision",
				});
			}
			const revisionPath = join(root, revision);
			if (revisionPath !== (await canonicalProfilePath(revisionPath))) {
				throw new ProfileConflictError({
					path: revisionPath,
					reason: "Skill revision resolves outside its store location",
					code: "skill_revision_escape",
				});
			}
			return { path: revisionPath, literal: true as const };
		}),
	);
	signal.throwIfAborted();
	const pathOf = (entry: FilesystemPathEntry) => (typeof entry === "string" ? entry : entry.path);
	const outside = (entry: FilesystemPathEntry) =>
		pathOf(entry) !== root && !pathOf(entry).startsWith(`${root}${sep}`);
	const store = { path: root, literal: true as const };
	const fs = profile.filesystem;
	return {
		...profile,
		filesystem: {
			...fs,
			denyRead: [...fs.denyRead.filter((entry) => pathOf(entry) !== root), store],
			allowRead: [...(fs.allowRead ?? []).filter(outside), ...pins],
			allowWrite: fs.allowWrite.filter(outside),
			denyWrite: [...fs.denyWrite.filter((entry) => pathOf(entry) !== root), store],
		},
	};
}

export async function compileManagedProfile(
	input: ManagedProfileInputs,
	signal: AbortSignal,
): Promise<CompiledProfile | null> {
	signal.throwIfAborted();
	const { setting } = input;
	if (setting.level === "full" || input.enforcement === "external") return null;

	const custom = setting.profile
		? await resolveCustomSandbox(
				input.customProfiles?.definitions,
				setting.profile,
				{
					workspace: input.workspace,
					...(input.additionalWorkspaces !== undefined
						? { additionalWorkspaces: input.additionalWorkspaces }
						: {}),
					temporary: input.temporary,
					caches: input.caches,
					userHome: input.customProfiles?.userHome ?? input.workspace,
					...(input.platform !== undefined ? { platform: input.platform } : {}),
				},
				signal,
			)
		: undefined;

	const sealed = custom ? custom.base !== ":workspace" : setting.level === "sealed";
	const hostDefaults = !custom || Boolean(custom.base);
	const customEntries = custom?.entries ?? [];
	const declared = new Map(customEntries.map((entry) => [entry.path, entry]));
	const denied = customEntries.filter((entry) => entry.access === "deny");
	const permitted = customEntries.filter((entry) => entry.access !== "deny");
	const wirePath = (entry: ResolvedCustomEntry): FilesystemPathEntry =>
		entry.glob ? entry.path : { path: entry.path, literal: true as const };

	const roots = setting.add?.roots ?? [];
	const linux = (input.platform ?? process.platform) === "linux";
	const applyPath =
		(sealed || custom?.network?.mode === "none" || custom?.network?.mode === "allowlist") && linux
			? await realpath(
					fileURLToPath(
						// external(@anthropic-ai/sandbox-runtime): no public entrypoint exports vendor/seccomp binary path
						import.meta.resolve(
							`@anthropic-ai/sandbox-runtime/vendor/seccomp/${process.arch}/apply-seccomp`,
						),
					),
				)
			: undefined;

	const [readable, credentials, protectedWrites] = await Promise.all([
		resolveUniquePaths([
			...(hostDefaults
				? [input.workspace, ...(input.additionalWorkspaces ?? []), ...input.caches]
				: []),
			input.temporary,
			...(input.toolchainRead ?? []),
			...(input.systemRead ?? []),
			...roots.map((root) => root.path),
			...(applyPath ? [applyPath] : []),
		]),
		resolveUniquePaths(input.credentialPaths),
		input.protectedWritePaths?.length
			? Promise.all(
					input.protectedWritePaths.map((p) =>
						canonicalProfilePath(p).catch((error: unknown) => {
							if (
								error instanceof Error &&
								"code" in error &&
								(error.code === "ENOTDIR" || error.code === "dangling_symlink")
							) {
								return resolve(p);
							}
							throw error;
						}),
					),
				).then(uniqueSorted)
			: Promise.resolve<string[]>([]),
	]);
	if (!credentials.length) {
		throw new UnrepresentableProfileError({
			path: "<credentials>",
			reason: "Managed profiles require the host credential paths",
		});
	}

	const deny: FilesystemPathEntry[] = linux
		? await linuxDenies(credentials, signal)
		: credentials.map((path) => ({ path, literal: true as const }));
	const literal = (paths: readonly string[]): FilesystemPathEntry[] =>
		paths.map((path) => ({ path, literal: true as const }));

	for (const entry of permitted) {
		if (
			credentials.some(
				(root) =>
					withinProfileRoot(entry.anchor, root) ||
					(entry.glob && withinProfileRoot(root, entry.anchor)),
			)
		) {
			throw new ProfileConflictError({
				path: entry.path,
				reason: "Profile grant overlaps a managed credential location",
				code: "credential_overlap",
			});
		}
	}

	if (sealed || denied.length > 0) {
		const openRoots = [
			...(sealed ? readable.filter((path) => declared.get(path)?.access !== "deny") : []),
			...permitted
				.filter(
					(entry) => sealed || denied.some((root) => withinProfileRoot(entry.anchor, root.anchor)),
				)
				.map((entry) => entry.anchor),
		];
		for (const root of credentials) {
			const opened = openRoots.find((allow) => withinProfileRoot(allow, root));
			if (opened !== undefined) {
				throw new ProfileConflictError({
					path: opened,
					reason: "Profile grant overlaps a managed credential location",
					code: "credential_overlap",
				});
			}
		}
		for (const root of [...credentials, ...denied.map((entry) => entry.anchor)]) {
			if (openRoots.some((allow) => withinProfileRoot(root, allow))) {
				throw new UnrepresentableProfileError({
					path: root,
					reason: "Protected read requires a third filesystem rule level",
				});
			}
		}
	}

	const readRules: {
		denyRead: FilesystemPathEntry[];
		allowRead?: FilesystemPathEntry[];
	} = {
		denyRead: [
			...(sealed ? [{ path: "/", literal: true as const }] : []),
			...deny,
			...denied.map(wirePath),
		],
		...((sealed || denied.length > 0) && {
			allowRead: [
				...(sealed
					? literal(readable.filter((path) => declared.get(path)?.access !== "deny"))
					: []),
				...permitted
					.filter(
						(entry) =>
							sealed || denied.some((root) => withinProfileRoot(entry.anchor, root.anchor)),
					)
					.map(wirePath),
			],
		}),
	};

	const baseWrite = hostDefaults
		? [input.workspace, ...(input.additionalWorkspaces ?? []), ...input.caches]
		: [];
	const customWrite = permitted.filter((entry) => entry.access === "write");
	const inheritedWrites = custom ? await resolveUniquePaths(baseWrite) : baseWrite;
	const literalGrants = [
		...inheritedWrites.filter(
			(path) => !declared.has(path) || declared.get(path)?.access === "write",
		),
		input.temporary,
		...roots.filter((root) => root.access === "write").map((root) => root.path),
		...customWrite.filter((entry) => !entry.glob).map((entry) => entry.path),
	];
	const literalWrites = custom ? await resolveUniquePaths(literalGrants) : literalGrants;
	const availableWrites = [
		...new Set([
			...literalWrites,
			...customWrite.filter((entry) => entry.glob).map((entry) => entry.anchor),
		]),
	];

	const runtime = await loadSandboxRuntime();
	const write = await composeProfileWriteRoots(
		{
			workspace: input.workspace,
			...(input.additionalWorkspaces !== undefined
				? { additionalWorkspaces: input.additionalWorkspaces }
				: {}),
			temporary: input.temporary,
			...(input.writeClosed !== undefined ? { writeClosed: input.writeClosed } : {}),
			writable: availableWrites,
			runtimeWritable: input.writeClosed ? runtime.getDefaultWritePaths(readRules) : [],
		},
		signal,
	);
	const hostJournal = input.writeClosed?.commandId
		? join(
				input.writeClosed.activeHome,
				"threads",
				input.writeClosed.threadId,
				"commands",
				input.writeClosed.commandId,
			)
		: undefined;
	const allowedWrites = custom
		? write.allowWrite.filter((path) => literalWrites.includes(path) || path === hostJournal)
		: write.allowWrite;

	const filesystem: FilesystemConfig = {
		...readRules,
		allowWrite: [
			...literal(allowedWrites),
			...customWrite.filter((entry) => entry.glob).map(wirePath),
		],
		denyWrite: [
			...deny,
			...denied.map(wirePath),
			...literal(uniqueSorted([...write.denyWrite, ...protectedWrites])),
			...write.excludeWrite,
			...(applyPath ? literal([applyPath]) : []),
		],
		allowGitConfig: true,
	};

	signal.throwIfAborted();
	const sockets = custom?.network?.unixSockets ?? input.unixSockets;
	const local = sockets ? { allowUnixSockets: await resolveUniquePaths(sockets) } : {};
	if (local.allowUnixSockets?.length && input.writeClosed) {
		const blocked = await resolveUniquePaths(input.writeClosed.socketDirectories);
		for (const socket of local.allowUnixSockets) {
			for (const directory of blocked) {
				if (withinProfileRoot(socket, directory)) {
					throw new ProfileConflictError({
						path: socket,
						reason: "Hudson control sockets cannot be allowed",
						code: "control_socket_denied",
					});
				}
			}
		}
	}
	if (linux && local.allowUnixSockets?.length && input.writeClosed) {
		if (custom?.network ? custom.network.mode === "open" : !sealed) {
			filesystem.denyRead = [
				...(filesystem.denyRead ?? []),
				...literal(await resolveUniquePaths(input.writeClosed.socketDirectories)),
			];
		}
	}

	signal.throwIfAborted();
	const chosenNetwork = custom?.network;
	const network = chosenNetwork
		? chosenNetwork.mode === "open"
			? { mode: "open" as const, allowLocalBinding: chosenNetwork.allowLocalBinding, ...local }
			: {
					allowedDomains:
						chosenNetwork.mode === "none"
							? []
							: [
									...new Set([
										...chosenNetwork.allowedDomains,
										...(input.projectDomains ?? []),
										...(setting.add?.domains ?? []),
									]),
								],
					deniedDomains: [...chosenNetwork.deniedDomains],
					allowLocalBinding: chosenNetwork.allowLocalBinding,
					...local,
				}
		: sealed
			? {
					allowedDomains: [
						...new Set([
							...developmentDomains,
							...(input.projectDomains ?? []),
							...(setting.add?.domains ?? []),
						]),
					],
					deniedDomains: [] as string[],
					...local,
				}
			: { mode: "open" as const, allowLocalBinding: true, ...local };

	const profile = await parseCompiledProfileAsync({
		filesystem,
		network,
		...(applyPath ? { seccomp: { applyPath } } : {}),
	});
	return profile && input.skills ? withSkillRevisionRoots(profile, input.skills, signal) : profile;
}

export async function compileAccessContractProfile(
	contract: AccessContract,
	input: Omit<ManagedProfileInputs, "setting" | "enforcement">,
	signal: AbortSignal,
): Promise<CompiledProfile | null> {
	return compileManagedProfile(
		{
			...input,
			setting: contract.setting,
			enforcement: contract.enforcement,
		},
		signal,
	);
}
