import { constants } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import { isTrustedPathPermissionsSync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { escapeXmlAttr } from "./catalogues.ts";
import { CONTEXT_ROLE_MAP, escapeReservedTags } from "./prompts.ts";
import {
	canonicalTempDirectorySet,
	isTrustedInstructionDirSync,
	isTrustedInstructionFileSync,
} from "./skills-trust.ts";
import {
	CONTEXT_ROLE_ORDER,
	ContextError,
	type ContextFragment,
	type ContextRole,
	type PrivateInputProvenance,
	REPO_INSTRUCTION_FILE_MAX_BYTES,
	REPO_INSTRUCTION_TOTAL_MAX_CHARS,
} from "./types.ts";

export const SELF_KEPT_ENVIRONMENT_GUIDANCE =
	"Sandbox replaces its machine periodically; running commands interrupt and can rerun. Notice precedes turnover; use sandbox_turnover to pick timing.";

export const MOVE_NOTICE = "Thread moved hosts; re-check files before relying on them.";

export const REPO_INSTRUCTION_FILENAMES = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"] as const;

export const REPO_INSTRUCTION_INTRO = "Directory build, test, and style instructions:";

export const IMMEDIATE_NOTICE_KINDS = new Set<string>([
	"tools_unavailable",
	"checks",
	"turnover_due",
	"turned_over",
	"restored",
]);

export interface EnvironmentInfo {
	readonly host: string;
	readonly kind: string;
	readonly os: string;
	readonly arch: string;
	readonly cwd: string;
	readonly shell: string;
	readonly access: string;
	readonly blobDirectory: string;
	readonly hasRipgrep: boolean;
	readonly languageServer?: string;
	readonly selfKept: boolean;
}

export function renderEnvironment(info: EnvironmentInfo, at: number, timezone: string): string {
	const date = new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(at);
	return [
		`Host: ${info.host} (${info.kind}); ${info.os} ${info.arch}.`,
		`Working directory: ${info.cwd}. Shell: ${info.shell}.`,
		info.access,
		`HUDSON_BLOBS: ${info.blobDirectory}. ripgrep: ${info.hasRipgrep ? "available" : "unavailable"}. Language server: ${info.languageServer ?? "unavailable"}.`,
		...(info.selfKept ? [SELF_KEPT_ENVIRONMENT_GUIDANCE] : []),
		`<current_date tz="${escapeXmlAttr(timezone)}">${date}</current_date> ${new Intl.DateTimeFormat("en", { timeZone: timezone, weekday: "long" }).format(at)}`,
	].join("\n");
}

export const renderEnvironmentNow = (
	info: EnvironmentInfo,
	timezone: string,
): Effect.Effect<string> =>
	Effect.map(Clock.currentTimeMillis, (now) => renderEnvironment(info, now, timezone));

export interface WorkspaceServiceInfo {
	readonly name: string;
	readonly address: string;
}

export interface WorkspaceStatusInfo {
	readonly repository: string;
	readonly worktreeOf?: string;
	readonly branch: string;
	readonly base: string;
	readonly revision: string;
	readonly ahead: number;
	readonly behind: number;
	readonly changed: number;
	readonly publishing: string;
	readonly changeRequest?: string;
	readonly services: readonly WorkspaceServiceInfo[];
}

export function renderWorkspace(info: WorkspaceStatusInfo): string {
	const services = info.services
		.map((service) => `${JSON.stringify(service.name)} running at ${service.address}`)
		.join(", ");
	return [
		`Repository: ${info.repository}${info.worktreeOf ? ` (worktree of ${info.worktreeOf})` : ""}`,
		`Branch: ${info.branch}, based on ${info.base} at ${info.revision} (${info.ahead} commits ahead, ${info.behind} behind); ${info.changed ? `${info.changed} files changed, uncommitted` : "clean"}`,
		`Publishing: ${info.publishing}`,
		...(info.changeRequest ? [`Change request: ${info.changeRequest}`] : []),
		...(services ? [`Services: ${services}`] : []),
	].join("\n");
}

export { escapeXmlAttr };

export type FragmentPlacement = "run_boundary" | "before_next_request";

export type RenderableFragment =
	| ContextFragment
	| {
			readonly tag: "hudson_context" | "hudson_notice";
			readonly kind: string;
			readonly rev?: number;
			readonly replaces?: number;
			readonly text: string;
	  };

export function renderFragmentTag(fragment: RenderableFragment): string {
	const tag = "tag" in fragment ? fragment.tag : "hudson_context";
	const body = "text" in fragment ? fragment.text : fragment.value;
	const attrs = [
		`kind="${escapeXmlAttr(fragment.kind)}"`,
		...(fragment.rev === undefined ? [] : [`rev="${fragment.rev}"`]),
		...(fragment.replaces === undefined ? [] : [`replaces="${fragment.replaces}"`]),
	];
	return `<${tag} ${attrs.join(" ")}>\n${escapeReservedTags(body)}\n</${tag}>`;
}

export interface BusEnvelopeFields {
	readonly type: string;
	readonly from: string;
	readonly to: string;
	readonly authority: string;
	readonly channel?: string;
	readonly status?: string;
	readonly work_item?: string;
	readonly waits?: boolean;
	readonly sent_at: string;
	readonly id: string;
}

const BUS_ENVELOPE_KEYS = [
	"type",
	"from",
	"to",
	"authority",
	"channel",
	"status",
	"work_item",
	"waits",
	"sent_at",
	"id",
] as const;

export function renderBusEnvelope(fields: BusEnvelopeFields, body: string): string {
	const attrs: string[] = [];
	for (const key of BUS_ENVELOPE_KEYS) {
		const value = fields[key];
		if (value !== undefined) {
			attrs.push(`${key}="${escapeXmlAttr(String(value))}"`);
		}
	}
	return `<hudson_message ${attrs.join(" ")}>\n${escapeReservedTags(body)}\n</hudson_message>`;
}

export interface StoredContextSnapshot {
	readonly rev: number;
	readonly value: string;
	readonly hash: string;
}

export interface LegacyContextSnapshot {
	readonly rev: number;
	readonly text: string;
	readonly digest: string;
}

export type ContextSnapshotRecord = StoredContextSnapshot | LegacyContextSnapshot;

export interface PendingContextUpdate {
	readonly text: string;
	readonly moved: boolean;
}

export interface EmittedContextFragment extends ContextFragment {
	readonly placement: FragmentPlacement;
	readonly rendered: string;
}

export type ContextUpdates = Partial<Record<ContextRole, string>>;

export type MachineNotice =
	| { readonly type: "turnover_due"; readonly turnoverId: string; readonly at: number }
	| {
			readonly type: "turned_over";
			readonly turnoverId: string;
			readonly at: number;
			readonly generation: number;
	  }
	| {
			readonly type: "restored";
			readonly at: number;
			readonly headEntryId: number;
			readonly lost?: readonly string[];
	  };

export interface InterruptedSession {
	readonly session: number;
	readonly command: string;
}

export type AgentNoticeKind =
	| "exec_exit"
	| "helper_done"
	| "interaction_answered"
	| "approval_declined"
	| "approval_expired"
	| "tools_unavailable"
	| "capabilities_update"
	| "skills_update"
	| "checks"
	| "app_context"
	| MachineNotice["type"];

export type AgentNotice =
	| MachineNotice
	| {
			readonly type: "command_finished";
			readonly cmdId: string;
			readonly session: number;
			readonly exitCode: number | null;
			readonly durationMs: number;
			readonly outputBlob?: string;
	  }
	| {
			readonly type: "interaction_answered" | "approval_declined";
			readonly interactionId: string;
			readonly callId?: string;
			readonly via: Record<string, unknown> | string;
			readonly note?: string;
			readonly result?: Record<string, unknown>;
	  }
	| {
			readonly type: "approval_expired";
			readonly interactionId: string;
			readonly callId?: string;
			readonly via: "lapsed";
	  }
	| ({
			readonly type:
				| "helper_done"
				| "tools_unavailable"
				| "capabilities_update"
				| "skills_update"
				| "checks"
				| "app_context";
	  } & Readonly<Record<string, unknown>>);

export interface StagedNotice {
	readonly kind: AgentNoticeKind;
	readonly text: string;
	readonly fields: Readonly<Record<string, unknown>>;
}

export interface EmittedNotice {
	readonly kind: AgentNoticeKind;
	readonly dataType: string;
	readonly role: "developer";
	readonly placement: FragmentPlacement;
	readonly text: string;
	readonly rendered: string;
	readonly fields: Readonly<Record<string, unknown>>;
	readonly timestamp?: number;
}

export interface ContextState {
	readonly snapshots: Readonly<Partial<Record<ContextRole, ContextSnapshotRecord>>>;
	readonly pending: Readonly<Partial<Record<ContextRole, PendingContextUpdate>>>;
	readonly notices: readonly StagedNotice[];
	readonly touchedDirectories: readonly string[];
}

export function createContextState(initial?: Partial<ContextState>): ContextState {
	return {
		snapshots: initial?.snapshots ?? {},
		pending: initial?.pending ?? {},
		notices: initial?.notices ?? [],
		touchedDirectories: initial?.touchedDirectories ?? [],
	};
}

function lineFieldKey(line: string): string {
	if (line.startsWith("<current_date ")) return "current_date";
	const idx = line.indexOf(":");
	return idx < 0 ? line : line.slice(0, idx);
}

export function computeContextDelta(
	kind: ContextRole,
	full: string,
	prior?: string,
	moved?: boolean,
): string {
	const isMovedEnvironment = kind === "environment" && moved === true;
	const computeBody = (previousValue: string | undefined): string => {
		if (!full) return `No ${kind} information is in scope.`;
		if (!previousValue || kind === "instructions") return full;
		if (kind === "environment" || kind === "workspace" || kind === "directory") {
			const priorLines = previousValue.split("\n");
			const priorSet = new Set(priorLines);
			const nextLines = full.split("\n");
			const nextFields = new Set(nextLines.map(lineFieldKey));
			const changed = nextLines.filter((line) => !priorSet.has(line));
			const removed = priorLines.filter((line) => !nextFields.has(lineFieldKey(line)));
			const delta = [...changed, ...removed.map((line) => `Removed from ${kind}: ${line}`)].join(
				"\n",
			);
			return delta || full;
		}
		return full;
	};
	if (isMovedEnvironment) {
		return [MOVE_NOTICE, computeBody(undefined)].join("\n");
	}
	return computeBody(prior);
}

function normalizeStoredSnapshot(record: ContextSnapshotRecord): StoredContextSnapshot {
	if ("value" in record) return record;
	return {
		rev: record.rev,
		value: record.text,
		hash: record.digest,
	};
}

export function updateContextSnapshot(
	state: ContextState,
	updates: ContextUpdates,
	options: {
		readonly baseline?: boolean;
		readonly moved?: boolean;
		readonly provenance?: PrivateInputProvenance;
	} = {},
): {
	readonly state: ContextState;
	readonly emitted: readonly EmittedContextFragment[];
} {
	const nextSnapshots: Partial<Record<ContextRole, StoredContextSnapshot>> = {};
	for (const kind of CONTEXT_ROLE_ORDER) {
		const existing = state.snapshots[kind];
		if (existing) {
			nextSnapshots[kind] = normalizeStoredSnapshot(existing);
		}
	}

	const emitted: EmittedContextFragment[] = [];

	for (const kind of CONTEXT_ROLE_ORDER) {
		const text = updates[kind];
		if (text === undefined) continue;
		const previous = nextSnapshots[kind];
		const hash = sha256Hex(text);
		const moved = kind === "environment" && options.moved === true;
		if ((previous?.hash === hash && !moved) || (!previous && !text)) {
			continue;
		}
		const rev = (previous?.rev ?? 0) + 1;
		nextSnapshots[kind] = { rev, value: text, hash };

		if (!options.baseline) {
			const body = computeContextDelta(kind, text, moved ? undefined : previous?.value, moved);
			const placement: FragmentPlacement = moved ? "before_next_request" : "run_boundary";
			const fragment: ContextFragment = {
				kind,
				role: CONTEXT_ROLE_MAP[kind],
				rev,
				...(previous ? { replaces: previous.rev } : {}),
				hash,
				value: body,
				...(moved ? { moved: true } : {}),
				...(options.provenance ? { provenance: options.provenance } : {}),
			};
			emitted.push({
				...fragment,
				placement,
				rendered: renderFragmentTag(fragment),
			});
		}
	}

	return {
		state: {
			...state,
			snapshots: nextSnapshots,
		},
		emitted,
	};
}

export function stageContextUpdate(
	state: ContextState,
	updates: ContextUpdates,
	options: { readonly moved?: boolean } = {},
): ContextState {
	const nextPending: Partial<Record<ContextRole, PendingContextUpdate>> = { ...state.pending };
	for (const kind of CONTEXT_ROLE_ORDER) {
		const text = updates[kind];
		if (text === undefined) continue;
		const existing = nextPending[kind];
		nextPending[kind] = {
			text,
			moved: kind === "environment" && (options.moved === true || existing?.moved === true),
		};
	}
	return {
		...state,
		pending: nextPending,
	};
}

export function flushContextUpdates(
	state: ContextState,
	placement: FragmentPlacement,
): {
	readonly state: ContextState;
	readonly emitted: readonly EmittedContextFragment[];
} {
	const remainingPending: Partial<Record<ContextRole, PendingContextUpdate>> = { ...state.pending };
	let currentState: ContextState = state;
	const emitted: EmittedContextFragment[] = [];

	for (const kind of CONTEXT_ROLE_ORDER) {
		const update = state.pending[kind];
		if (!update) continue;
		if (placement === "before_next_request" && !update.moved) continue;
		const step = updateContextSnapshot(
			currentState,
			{ [kind]: update.text },
			{ moved: update.moved },
		);
		currentState = step.state;
		emitted.push(...step.emitted);
		delete remainingPending[kind];
	}

	return {
		state: {
			...currentState,
			pending: remainingPending,
		},
		emitted,
	};
}

export interface RepositoryInstructionAccess {
	readonly root: string;
	readonly allows: (path: string) => boolean;
}

export interface ScanRepositoryInstructionsInput {
	readonly cwd: string;
	readonly touchedDirectories?: readonly string[];
	readonly access?: RepositoryInstructionAccess;
	readonly signal?: AbortSignal;
}

export interface RepositoryInstructionFile {
	readonly relativePath: string;
	readonly canonicalPath: string;
	readonly text: string;
	readonly clipped: boolean;
}

export interface RepositoryInstructionsResult {
	readonly root: string;
	readonly cwd: string;
	readonly text: string;
	readonly files: readonly RepositoryInstructionFile[];
	readonly omitted: readonly string[];
}

const VIRTUAL_PATH_PREFIX_RE = /^(?:blob:|cmd:)/u;
const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/gu;

const isErrno = (error: unknown, code: string): boolean =>
	error instanceof Error && "code" in error && error.code === code;
const isMissingErrno = (error: unknown): boolean =>
	isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR");
const isBeneath = (parent: string, child: string): boolean => {
	const rel = relative(parent, child);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
function directoryAncestry(root: string, leaf: string): readonly string[] {
	const dirs = [root];
	let current = root;
	for (const segment of relative(root, leaf).split(sep).filter(Boolean)) {
		current = join(current, segment);
		dirs.push(current);
	}
	return dirs;
}

export function normalizeTouchedDirectories(
	cwd: string,
	touches: readonly { readonly path: string; readonly directory?: boolean }[],
): readonly string[] {
	const work = resolve(cwd);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const touch of touches) {
		if (!touch.path || VIRTUAL_PATH_PREFIX_RE.test(touch.path)) continue;
		const leaf = resolve(work, touch.path);
		const dir = touch.directory ? leaf : dirname(leaf);
		if (!isBeneath(work, dir)) continue;
		const rel = relative(work, dir);
		if (!seen.has(rel)) {
			seen.add(rel);
			out.push(rel);
		}
	}
	return out;
}

async function findRepositoryRootAsync(
	work: string,
	accessRoot: string | undefined,
	access: RepositoryInstructionAccess | undefined,
	signal: AbortSignal | undefined,
): Promise<string> {
	const tempDirs = canonicalTempDirectorySet();
	for (let dir = work; ; dir = dirname(dir)) {
		signal?.throwIfAborted();
		if (tempDirs.has(dir) || !isTrustedPathPermissionsSync(dir)) return work;
		const gitPath = join(dir, ".git");
		if (access && !access.allows(gitPath)) return work;
		try {
			await stat(gitPath);
			return dir;
		} catch (error) {
			if (!isMissingErrno(error)) {
				throw new ContextError({
					code: "io_failed",
					message: `Failed to inspect git marker at ${gitPath}: ${error instanceof Error ? error.message : String(error)}`,
				});
			}
		}
		if (dir === dirname(dir) || (accessRoot !== undefined && dir === accessRoot)) {
			return work;
		}
	}
}

async function readInstructionFileInDir(
	root: string,
	directory: string,
	access: RepositoryInstructionAccess | undefined,
	signal: AbortSignal | undefined,
): Promise<
	| {
			readonly candidate: string;
			readonly canonicalPath: string;
			readonly text: string;
			readonly clipped: boolean;
	  }
	| undefined
> {
	let canonicalDir: string;
	try {
		canonicalDir = await realpath(directory);
	} catch (error) {
		if (isMissingErrno(error)) return undefined;
		throw new ContextError({
			code: "io_failed",
			message: `Failed to canonicalize directory ${directory}: ${error instanceof Error ? error.message : String(error)}`,
		});
	}
	if (
		!isBeneath(root, canonicalDir) ||
		!isTrustedInstructionDirSync(canonicalDir) ||
		(access && !access.allows(canonicalDir))
	) {
		return undefined;
	}

	for (const filename of REPO_INSTRUCTION_FILENAMES) {
		signal?.throwIfAborted();
		const candidate = join(canonicalDir, filename);
		if (access && !access.allows(candidate)) continue;

		let handle: FileHandle;
		try {
			handle = await open(
				candidate,
				constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
			);
		} catch (error) {
			if (isMissingErrno(error)) continue;
			if (isErrno(error, "ELOOP")) {
				throw new ContextError({
					code: "symlink_forbidden",
					message: `Symbolic link rejected for repository instruction file: ${candidate}`,
				});
			}
			if (isErrno(error, "EISDIR")) continue;
			throw new ContextError({
				code: "io_failed",
				message: `Failed to open repository instruction file ${candidate}: ${error instanceof Error ? error.message : String(error)}`,
			});
		}

		try {
			const info = await handle.stat();
			if (!info.isFile() || !isTrustedInstructionFileSync(candidate)) continue;
			const targetLength = Math.min(REPO_INSTRUCTION_FILE_MAX_BYTES, info.size);
			const buffer = new Uint8Array(targetLength);
			let bytesRead = 0;
			while (bytesRead < buffer.byteLength) {
				signal?.throwIfAborted();
				const chunk = await handle.read(
					buffer,
					bytesRead,
					buffer.byteLength - bytesRead,
					bytesRead,
				);
				if (chunk.bytesRead <= 0) break;
				bytesRead += chunk.bytesRead;
			}
			const clipped = info.size > bytesRead;
			const decoded = new TextDecoder().decode(buffer.subarray(0, bytesRead), { stream: clipped });
			const cleaned = decoded.replace(HTML_COMMENT_RE, "").trim();
			return {
				candidate: join(directory, filename),
				canonicalPath: candidate,
				text: cleaned,
				clipped,
			};
		} finally {
			await handle.close();
		}
	}

	return undefined;
}

async function scanRepositoryInstructionsAsync(
	input: ScanRepositoryInstructionsInput,
): Promise<RepositoryInstructionsResult> {
	const { signal, access } = input;
	signal?.throwIfAborted();
	if (!input.cwd?.trim()) {
		throw new ContextError({
			code: "invalid_path",
			message: "Working directory path must be non-empty",
		});
	}

	let work: string;
	try {
		work = await realpath(input.cwd);
	} catch (error) {
		throw new ContextError({
			code: isMissingErrno(error) ? "invalid_path" : "io_failed",
			message: `Failed to resolve working directory ${input.cwd}: ${error instanceof Error ? error.message : String(error)}`,
		});
	}

	let canonicalAccessRoot: string | undefined;
	if (access) {
		try {
			canonicalAccessRoot = await realpath(access.root);
		} catch {
			canonicalAccessRoot = resolve(access.root);
		}
		if (!isBeneath(canonicalAccessRoot, work)) {
			throw new ContextError({
				code: "outside_access_root",
				message: `Working directory ${work} is outside access root ${canonicalAccessRoot}`,
			});
		}
	}

	const root = await findRepositoryRootAsync(work, canonicalAccessRoot, access, signal);
	const directories = new Set<string>(directoryAncestry(root, work));

	for (const rawDir of input.touchedDirectories ?? []) {
		if (!rawDir || VIRTUAL_PATH_PREFIX_RE.test(rawDir)) continue;
		const resolvedDir = resolve(work, rawDir);
		if (!isBeneath(work, resolvedDir)) continue;
		for (const parent of directoryAncestry(work, resolvedDir)) {
			directories.add(parent);
		}
	}

	const sections: string[] = [REPO_INSTRUCTION_INTRO];
	const files: RepositoryInstructionFile[] = [];
	const omitted: string[] = [];
	let totalLength = REPO_INSTRUCTION_INTRO.length;

	for (const directory of directories) {
		const found = await readInstructionFileInDir(root, directory, access, signal);
		if (!found?.text) continue;
		const label = relative(root, found.canonicalPath).split(sep).join("/");
		const block = `${label}\n${found.text}${found.clipped ? "\n[File exceeds the per-file instruction limit.]" : ""}`;
		if (totalLength + 2 + block.length > REPO_INSTRUCTION_TOTAL_MAX_CHARS) {
			omitted.push(label);
			continue;
		}
		sections.push(block);
		totalLength += 2 + block.length;
		files.push({
			relativePath: label,
			canonicalPath: found.canonicalPath,
			text: found.text,
			clipped: found.clipped,
		});
	}

	let text: string;
	if (omitted.length > 0) {
		const note = `Omitted scopes: ${omitted.join(", ")}.`;
		const room =
			REPO_INSTRUCTION_TOTAL_MAX_CHARS -
			Math.min(note.length, REPO_INSTRUCTION_TOTAL_MAX_CHARS) -
			2;
		text = [sections.join("\n\n").slice(0, Math.max(0, room)), note]
			.filter(Boolean)
			.join("\n\n")
			.slice(0, REPO_INSTRUCTION_TOTAL_MAX_CHARS);
	} else {
		text = sections.length > 1 ? sections.join("\n\n") : "";
	}

	return {
		root,
		cwd: work,
		text,
		files,
		omitted,
	};
}

export function scanRepositoryInstructions(
	input: ScanRepositoryInstructionsInput,
): Effect.Effect<RepositoryInstructionsResult, ContextError> {
	return Effect.tryPromise({
		try: () => scanRepositoryInstructionsAsync(input),
		catch: (error) =>
			error instanceof ContextError
				? error
				: new ContextError({
						code: "io_failed",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

export type ProvenanceAudience = PrivateInputProvenance["audience"];
export type SourceAccess = "sealed" | "unsealed" | "unknown";

const AUDIENCE_RANK: Readonly<Record<ProvenanceAudience, number>> = {
	public: 0,
	workspace: 1,
	owner: 2,
	unknown: 3,
	sealed: 4,
};

export function narrowAudience(
	left: ProvenanceAudience,
	right: ProvenanceAudience,
): ProvenanceAudience {
	return AUDIENCE_RANK[left] >= AUDIENCE_RANK[right] ? left : right;
}

export function isStandingDataSealed(provenance: PrivateInputProvenance): boolean {
	return provenance.audience === "sealed";
}

export interface ProvenanceEntryInput {
	readonly kind:
		| "input"
		| "message"
		| "wake"
		| "memory_snapshot"
		| "memory_refresh"
		| "assistant"
		| "tool_result"
		| "reset"
		| "checkpoint"
		| "compaction"
		| "fork";
	readonly sourceAccess?: SourceAccess;
	readonly audience?: ProvenanceAudience;
	readonly privateStanding?: boolean;
	readonly privateRead?: boolean;
	readonly accountRecord?: boolean;
	readonly toolName?: string;
	readonly isError?: boolean;
	readonly details?: Readonly<Record<string, unknown>>;
	readonly sourceLabels?: readonly string[];
	readonly provenance?: Partial<PrivateInputProvenance> & { readonly version?: number };
}

function isPrivateMemoryRecall(entry: ProvenanceEntryInput): boolean {
	if (entry.privateRead === true) return true;
	const details = entry.details;
	if (details?.privateRead === true || details?.privateMemory === true) return true;
	if (
		(entry.toolName === "memory_read" ||
			entry.toolName === "memory_search" ||
			entry.toolName === "history_read" ||
			entry.toolName === "history_search") &&
		details?.scope !== "public" &&
		details?.private !== false
	) {
		return details?.private === true || details?.privateMemory === true;
	}
	return false;
}

export function mergePrivateProvenance(
	base: PrivateInputProvenance | undefined,
	incoming: (Partial<PrivateInputProvenance> & { readonly version?: number }) | undefined,
): PrivateInputProvenance {
	let audience: ProvenanceAudience = base?.audience ?? "public";
	let privateRead = base?.privateRead ?? false;
	let standing = base?.standing ?? false;
	let accountRecord = base?.accountRecord ?? false;
	const labels = new Set<string>(base?.sourceLabels ?? []);

	if (incoming?.version !== 2) {
		audience = narrowAudience(audience, "unknown");
	} else {
		if (incoming.audience) {
			audience = narrowAudience(audience, incoming.audience);
		}
		if (incoming.privateRead) {
			privateRead = true;
			audience = narrowAudience(audience, "owner");
		}
		if (incoming.standing) {
			standing = true;
			audience = narrowAudience(audience, "owner");
		}
		if (incoming.accountRecord) {
			accountRecord = true;
			privateRead = true;
			audience = narrowAudience(audience, "owner");
		}
		for (const label of incoming.sourceLabels ?? []) {
			labels.add(label);
		}
	}

	return {
		version: 2,
		audience,
		privateRead,
		standing,
		...(accountRecord ? { accountRecord: true } : {}),
		...(labels.size > 0 ? { sourceLabels: [...labels] } : {}),
	};
}

export function propagatePrivateProvenance(
	entries: readonly ProvenanceEntryInput[],
	initial?: PrivateInputProvenance,
): PrivateInputProvenance {
	let audience: ProvenanceAudience = initial?.audience ?? "public";
	let privateRead = initial?.privateRead ?? false;
	let standing = initial?.standing ?? false;
	let accountRecord = initial?.accountRecord ?? false;
	const labels = new Set<string>(initial?.sourceLabels ?? []);

	const addLabels = (sourceLabels: readonly string[] | undefined): void => {
		for (const label of sourceLabels ?? []) {
			labels.add(label);
		}
	};

	const inheritRecord = (
		record: (Partial<PrivateInputProvenance> & { readonly version?: number }) | undefined,
	): void => {
		if (record?.version !== 2) {
			audience = narrowAudience(audience, "unknown");
			return;
		}
		if (record.audience) {
			audience = narrowAudience(audience, record.audience);
		}
		if (record.privateRead) {
			privateRead = true;
			audience = narrowAudience(audience, "owner");
		}
		if (record.standing) {
			standing = true;
			audience = narrowAudience(audience, "owner");
		}
		if (record.accountRecord) {
			accountRecord = true;
			privateRead = true;
			audience = narrowAudience(audience, "owner");
		}
		addLabels(record.sourceLabels);
	};

	for (const entry of entries) {
		addLabels(entry.sourceLabels);
		switch (entry.kind) {
			case "input":
			case "message":
			case "wake": {
				if (entry.sourceAccess === "sealed") {
					audience = narrowAudience(audience, "sealed");
				} else if (entry.sourceAccess === "unsealed") {
					if (entry.audience) audience = narrowAudience(audience, entry.audience);
				} else {
					audience = narrowAudience(audience, "unknown");
				}
				break;
			}
			case "memory_snapshot":
			case "memory_refresh": {
				if (entry.privateStanding === true) {
					standing = true;
					audience = narrowAudience(audience, "owner");
				} else if (entry.privateStanding !== false) {
					audience = narrowAudience(audience, "unknown");
				}
				break;
			}
			case "assistant":
			case "reset":
			case "checkpoint":
			case "compaction":
			case "fork": {
				inheritRecord(entry.provenance);
				if (entry.audience) {
					audience = narrowAudience(audience, entry.audience);
				}
				break;
			}
			case "tool_result": {
				if (entry.provenance !== undefined) {
					inheritRecord(entry.provenance);
				}
				if (entry.sourceAccess === "sealed") {
					audience = narrowAudience(audience, "sealed");
				} else if (entry.sourceAccess === "unknown") {
					audience = narrowAudience(audience, "unknown");
				}
				if (!entry.isError) {
					const isAccountRecord =
						entry.accountRecord === true ||
						(entry.toolName === "account_snapshot" && entry.details?.accountRecord === true);
					if (isAccountRecord) {
						accountRecord = true;
						privateRead = true;
						audience = narrowAudience(audience, entry.audience ?? "owner");
					}
					if (isPrivateMemoryRecall(entry)) {
						privateRead = true;
						audience = narrowAudience(audience, entry.audience ?? "owner");
					}
				}
				break;
			}
		}
	}

	return {
		version: 2,
		audience,
		privateRead,
		standing,
		...(accountRecord ? { accountRecord: true } : {}),
		...(labels.size > 0 ? { sourceLabels: [...labels] } : {}),
	};
}

export function formatMachineNotice(
	fact: MachineNotice,
	options: {
		readonly now: number;
		readonly timezone: string;
		readonly interrupted: readonly InterruptedSession[];
	},
): string {
	const time = new Intl.DateTimeFormat("en-GB", {
		timeZone: options.timezone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(fact.at);

	if (fact.type === "turnover_due") {
		const minutes = Math.max(0, Math.ceil((fact.at - options.now) / 60_000));
		const remaining = [
			...(minutes >= 60 ? [`${Math.floor(minutes / 60)} h`] : []),
			...(minutes % 60 || minutes < 60 ? [`${minutes % 60} min`] : []),
		].join(" ");
		return `Machine replaces at ${time} (${remaining}); running commands will interrupt and can rerun.`;
	}

	const headline =
		fact.type === "turned_over"
			? "New machine after planned turnover."
			: `Restored on a new machine from ${time} checkpoint; check for missing work.`;
	const sessions = options.interrupted.map((row) => `session ${row.session} (\`${row.command}\`)`);
	return sessions.length > 0 ? `${headline} Interrupted: ${sessions.join(", ")}.` : headline;
}

export function stageNotice(state: ContextState, fact: AgentNotice, text: string): ContextState {
	const { type, ...fields } = fact;
	const kind: AgentNoticeKind = type === "command_finished" ? "exec_exit" : type;
	let nextNotices = state.notices;
	if (
		kind === "app_context" &&
		"appInstanceId" in fields &&
		typeof fields.appInstanceId === "string"
	) {
		const appInstanceId = fields.appInstanceId;
		nextNotices = nextNotices.filter(
			(pending) => pending.kind !== "app_context" || pending.fields.appInstanceId !== appInstanceId,
		);
	}
	return {
		...state,
		notices: [...nextNotices, { kind, text, fields }],
	};
}

export function flushNotices(
	state: ContextState,
	placement: FragmentPlacement,
	options: {
		readonly now?: number;
		readonly run?: number | { readonly current: number };
	} = {},
): {
	readonly state: ContextState;
	readonly emitted: readonly EmittedNotice[];
} {
	if (state.notices.length === 0) {
		return { state, emitted: [] };
	}

	const remaining: StagedNotice[] = [];
	const emitted: EmittedNotice[] = [];
	const appOnly = typeof options.run === "number";
	const currentRun = appOnly ? options.run : options.run?.current;

	for (const item of state.notices) {
		if (
			(appOnly && item.kind !== "app_context") ||
			(currentRun !== undefined &&
				item.kind === "app_context" &&
				item.fields.afterRun === currentRun)
		) {
			remaining.push(item);
			continue;
		}
		const itemPlacement: FragmentPlacement = IMMEDIATE_NOTICE_KINDS.has(item.kind)
			? "before_next_request"
			: "run_boundary";
		if (placement === "before_next_request" && itemPlacement !== "before_next_request") {
			remaining.push(item);
			continue;
		}
		const rendered = renderFragmentTag({
			tag: "hudson_notice",
			kind: item.kind,
			text: item.text,
		});
		emitted.push({
			kind: item.kind,
			dataType: item.kind === "exec_exit" ? "command_finished" : item.kind,
			role: "developer",
			placement: itemPlacement,
			text: item.text,
			rendered,
			fields: item.fields,
			...(options.now !== undefined ? { timestamp: options.now } : {}),
		});
	}

	return {
		state: {
			...state,
			notices: remaining,
		},
		emitted,
	};
}
