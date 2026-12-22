import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentKind } from "@hudson/agent/types";
import { assertNoAmbientApiKey } from "@hudson/inference/types";
import type {
	ExternalHarnessKind,
	HarnessKind,
	ThinkingLevel,
} from "@hudson/protocol/harness-models";
import type { HostId, InferenceProfileId, ProjectId, ThreadId } from "@hudson/protocol/ids";
import type { CopyServiceContract, ForkThreadRequest, ForkThreadResult } from "@hudson/store/copy";
import type { PlacementState, StorageFailure } from "@hudson/store/errors";
import type {
	ColdCopyRequest,
	ColdCopyResult,
	LiveSnapshotRequest,
	MoveExportServiceContract,
	QuiesceInventory,
} from "@hudson/store/export";
import { ensurePrivateDirectorySync, openPrivateFileSync } from "@hudson/store/fs";
import type {
	DocumentForkMode,
	DocumentHistoryMode,
	DocumentScopeKind,
	OpenThreadJournalOptions,
	ThreadEntryRow,
	ThreadInteractionRow,
	ThreadJournalService,
	ThreadMetaRow,
	ThreadTaskRow,
} from "@hudson/store/journal";
import type {
	InspectSchemaReply,
	IsolatedReaderService,
	MemoryHealthReply,
	QuickCheckReply,
	SnapshotReply,
} from "@hudson/store/reader-child";
import type {
	ActivateImportedThreadRequest,
	ActivateImportedThreadResult,
	RecoveryServiceContract,
} from "@hudson/store/recovery";
import type { ThreadInitMeta } from "@hudson/store/schema-v1";
import type { DurabilityProfile } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { type RunnerBootRecord, RunnerError, type RunnerMode } from "./types.ts";

const VALID_RUNNER_MODES = new Set<RunnerMode>(["work", "view", "maintenance"]);
const VALID_AGENT_KINDS = new Set<AgentKind>([
	"thread",
	"staff",
	"ops",
	"mission",
	"manager",
	"chief",
	"errand",
	"helper",
]);
const VALID_HARNESS_KINDS = new Set<HarnessKind>(["native", "codex", "claude", "antigravity"]);
const VALID_THINKING_LEVELS = new Set<ThinkingLevel>([
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);
const CONTROL_CHAR_RE = /\p{Cc}/u;

export interface RunnerBootMetrics {
	readonly s0ProcessStartMs: number;
	readonly s1BootValidatedMs: number;
	readonly s2JournalOpenedMs: number;
	readonly s3HelloReadyMs: number;
	readonly rssBytes: number;
	readonly loadedModuleCount: number;
}

export interface RunnerHelloSummary {
	readonly mode: RunnerMode;
	readonly threadId: ThreadId;
	readonly hostId: HostId;
	readonly runnerInstanceId: string;
	readonly runnerVersion: string;
	readonly writerEpoch: number;
	readonly placementEpoch: number;
	readonly placementState: PlacementState;
	readonly kind: AgentKind;
	readonly harness: HarnessKind;
	readonly mountedNames: readonly string[];
	readonly rpcNames: readonly string[];
	readonly documentKinds: readonly string[];
}

export interface RunnerMountDocumentSpec {
	readonly kind: string;
	readonly version: number;
	readonly scopeKind?: DocumentScopeKind;
	readonly historyMode?: DocumentHistoryMode;
	readonly forkMode?: DocumentForkMode;
}

export interface RunnerMountRpcSpec {
	readonly name: string;
	readonly version?: number;
	readonly handler?: (
		payload: unknown,
		context: RunnerMountContext,
	) => Effect.Effect<unknown, RunnerError>;
}

export interface RunnerMountSnapshot {
	readonly mounts: readonly {
		readonly name: string;
		readonly version: number;
		readonly rpcs: readonly string[];
		readonly documents: readonly RunnerMountDocumentSpec[];
	}[];
	readonly rpcs: readonly string[];
	readonly documents: Readonly<Record<string, RunnerMountDocumentSpec>>;
}

export interface RunnerMountContext {
	readonly record: RunnerBootRecord;
	readonly journal: ThreadJournalService;
	readonly registry: MountRegistryService;
}

export interface RunnerMountDescriptor {
	readonly name: string;
	readonly version: number;
	readonly modes?: readonly RunnerMode[];
	readonly documents?: readonly RunnerMountDocumentSpec[];
	readonly rpcs?: readonly RunnerMountRpcSpec[];
	readonly install?: (context: RunnerMountContext) => Effect.Effect<void, RunnerError, Scope.Scope>;
	readonly rollback?: (context: RunnerMountContext) => Effect.Effect<void>;
	readonly dispose?: Effect.Effect<void>;
}

export interface InstalledMountRecord {
	readonly name: string;
	readonly version: number;
	readonly rpcs: readonly string[];
	readonly documents: readonly RunnerMountDocumentSpec[];
}

export interface MountRegistryService {
	readonly listMounts: () => readonly InstalledMountRecord[];
	readonly hasMount: (name: string) => boolean;
	readonly hasRpc: (name: string) => boolean;
	readonly getRpc: (
		name: string,
	) => { readonly mountName: string; readonly spec: RunnerMountRpcSpec } | undefined;
	readonly getDocumentSpec: (
		kind: string,
	) => { readonly mountName: string; readonly spec: RunnerMountDocumentSpec } | undefined;
	readonly snapshot: () => RunnerMountSnapshot;
	readonly install: (
		mounts: readonly RunnerMountDescriptor[],
		context: Omit<RunnerMountContext, "registry">,
	) => Effect.Effect<readonly InstalledMountRecord[], RunnerError, Scope.Scope>;
}

export class MountRegistry extends Context.Service<MountRegistry, MountRegistryService>()(
	"@hudson/runner/MountRegistry",
) {}

export interface RunnerViewSnapshot {
	readonly threadId: ThreadId;
	readonly conversationId: number;
	readonly writerEpoch: number;
	readonly placementEpoch: number;
	readonly placementState: PlacementState;
	readonly batchSeq: number;
	readonly capturedAtMs: number;
	readonly meta: ThreadMetaRow;
	readonly entries: readonly ThreadEntryRow[];
	readonly tasks: readonly ThreadTaskRow[];
	readonly openInteractions: readonly ThreadInteractionRow[];
}

export type RunnerMaintenanceOperation =
	| {
			readonly op: "quick_check";
			readonly immutable?: boolean;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
	  }
	| {
			readonly op: "inspect_schema";
			readonly immutable?: boolean;
			readonly supportedVersion?: number;
			readonly supportedCapabilities?: Readonly<Record<string, number>>;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
	  }
	| {
			readonly op: "memory_health";
			readonly immutable?: boolean;
			readonly stuckCutoff?: number;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
	  }
	| {
			readonly op: "export";
			readonly kind: "live_snapshot";
			readonly request: Omit<LiveSnapshotRequest, "databasePath"> & {
				readonly databasePath?: string;
			};
	  }
	| {
			readonly op: "export";
			readonly kind: "cold_copy";
			readonly request: ColdCopyRequest;
	  }
	| {
			readonly op: "export";
			readonly kind: "quiesce_inventory";
	  }
	| {
			readonly op: "export";
			readonly kind: "custom";
			readonly run: (
				service: MoveExportServiceContract,
				journal: ThreadJournalService,
			) => Effect.Effect<unknown, StorageFailure | RunnerError>;
	  }
	| {
			readonly op: "fork_copy";
			readonly request?: ForkThreadRequest;
			readonly run?: (
				service: CopyServiceContract,
				journal: ThreadJournalService,
			) => Effect.Effect<unknown, StorageFailure | RunnerError>;
	  }
	| {
			readonly op: "activation";
			readonly request?: ActivateImportedThreadRequest;
			readonly run?: (
				service: RecoveryServiceContract,
				journal: ThreadJournalService,
			) => Effect.Effect<unknown, StorageFailure | RunnerError>;
	  };

export type RunnerMaintenanceResult =
	| { readonly op: "quick_check"; readonly reply: QuickCheckReply }
	| { readonly op: "inspect_schema"; readonly reply: InspectSchemaReply }
	| { readonly op: "memory_health"; readonly reply: MemoryHealthReply }
	| {
			readonly op: "export";
			readonly kind: "live_snapshot";
			readonly result: SnapshotReply & { readonly path: string };
	  }
	| { readonly op: "export"; readonly kind: "cold_copy"; readonly result: ColdCopyResult }
	| { readonly op: "export"; readonly kind: "quiesce_inventory"; readonly result: QuiesceInventory }
	| { readonly op: "export"; readonly kind: "custom"; readonly result: unknown }
	| { readonly op: "fork_copy"; readonly result: ForkThreadResult | unknown }
	| { readonly op: "activation"; readonly result: ActivateImportedThreadResult | unknown };

export interface RunnerWorkBootContext {
	readonly record: RunnerBootRecord;
	readonly journal: ThreadJournalService;
	readonly mounts: MountRegistryService;
}

export interface RunnerExternalWorkBootContext extends RunnerWorkBootContext {
	readonly externalHarness: ExternalHarnessKind;
}

export interface RunnerBootJournalConfig {
	readonly profile?: DurabilityProfile;
	readonly create?: boolean;
	readonly init?: ThreadInitMeta;
	readonly allowedPlacementStates?: readonly PlacementState[];
	readonly supportedCapabilities?: Readonly<Record<string, number>>;
	readonly skipDirtyPreflight?: boolean;
	readonly dirtyPreflightTimeoutMs?: number;
	readonly reader?: IsolatedReaderService;
}

export interface RunnerBootPorts<TNative = unknown, TExternal = unknown> {
	readonly processStartMs?: number;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly openJournal?: (
		options: OpenThreadJournalOptions,
	) => Effect.Effect<ThreadJournalService, StorageFailure, Scope.Scope>;
	readonly journalConfig?: RunnerBootJournalConfig;
	readonly mounts?: readonly RunnerMountDescriptor[];
	readonly view?: {
		readonly conversationId?: number;
		readonly entryLimit?: number;
		readonly includeTasks?: boolean;
		readonly onReady?: (
			snapshot: RunnerViewSnapshot,
			journal: ThreadJournalService,
		) => Effect.Effect<void, RunnerError>;
	};
	readonly maintenance?: RunnerMaintenanceOperation;
	readonly loadNativeWork?: (
		context: RunnerWorkBootContext,
	) => Effect.Effect<TNative, RunnerError, Scope.Scope>;
	readonly loadExternalWork?: (
		context: RunnerExternalWorkBootContext,
	) => Effect.Effect<TExternal, RunnerError, Scope.Scope>;
	readonly onHelloReady?: (hello: RunnerHelloSummary) => Effect.Effect<void, RunnerError>;
	readonly measureLoadedModules?: () => number;
}

export type RunnerBootDispatchResult<TNative = unknown, TExternal = unknown> =
	| {
			readonly mode: "view";
			readonly record: RunnerBootRecord;
			readonly journal: ThreadJournalService;
			readonly mounts: MountRegistryService;
			readonly snapshot: RunnerViewSnapshot;
			readonly hello: RunnerHelloSummary;
			readonly metrics: RunnerBootMetrics;
	  }
	| {
			readonly mode: "maintenance";
			readonly record: RunnerBootRecord;
			readonly journal: ThreadJournalService;
			readonly mounts: MountRegistryService;
			readonly maintenance: RunnerMaintenanceResult;
			readonly hello: RunnerHelloSummary;
			readonly metrics: RunnerBootMetrics;
	  }
	| {
			readonly mode: "work";
			readonly branch: "native";
			readonly harness: "native";
			readonly record: RunnerBootRecord;
			readonly journal: ThreadJournalService;
			readonly mounts: MountRegistryService;
			readonly runtime: TNative;
			readonly hello: RunnerHelloSummary;
			readonly metrics: RunnerBootMetrics;
	  }
	| {
			readonly mode: "work";
			readonly branch: "external";
			readonly harness: ExternalHarnessKind;
			readonly record: RunnerBootRecord;
			readonly journal: ThreadJournalService;
			readonly mounts: MountRegistryService;
			readonly runtime: TExternal;
			readonly hello: RunnerHelloSummary;
			readonly metrics: RunnerBootMetrics;
	  };

function invalidBoot(message: string): never {
	throw new RunnerError({ code: "invalid_boot", message });
}

function assertNonEmptyField(
	value: unknown,
	field: string,
	options?: { readonly allowControl?: boolean },
): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		invalidBoot(`Boot record field "${field}" must be a non-empty string`);
	}
	if (value.includes("\0")) {
		invalidBoot(`Boot record field "${field}" must not contain NUL bytes`);
	}
	if (!options?.allowControl && CONTROL_CHAR_RE.test(value)) {
		invalidBoot(`Boot record field "${field}" must not contain control characters`);
	}
	return value;
}

export function validateBootRecordSync(raw: unknown): RunnerBootRecord {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		invalidBoot("Boot record must be a plain object");
	}
	const input = raw as Record<string, unknown>;

	const mode = input.mode;
	if (typeof mode !== "string" || !VALID_RUNNER_MODES.has(mode as RunnerMode)) {
		invalidBoot(`Boot record field "mode" must be one of work|view|maintenance`);
	}

	const threadId = assertNonEmptyField(input.threadId, "threadId") as ThreadId;
	const directory = assertNonEmptyField(input.directory, "directory");
	const hostId = assertNonEmptyField(input.hostId, "hostId") as HostId;
	const runnerInstanceId = assertNonEmptyField(input.runnerInstanceId, "runnerInstanceId");
	const runnerVersion = assertNonEmptyField(input.runnerVersion, "runnerVersion");
	const spawnSecret = assertNonEmptyField(input.spawnSecret, "spawnSecret", { allowControl: true });

	const expectedPlacementEpoch = input.expectedPlacementEpoch;
	if (
		typeof expectedPlacementEpoch !== "number" ||
		!Number.isSafeInteger(expectedPlacementEpoch) ||
		expectedPlacementEpoch < 0
	) {
		invalidBoot(`Boot record field "expectedPlacementEpoch" must be a non-negative safe integer`);
	}

	const kind = input.kind;
	if (typeof kind !== "string" || !VALID_AGENT_KINDS.has(kind as AgentKind)) {
		invalidBoot(
			`Boot record field "kind" must be one of thread|staff|manager|chief|errand|helper|ops|mission`,
		);
	}

	const harness = input.harness;
	if (typeof harness !== "string" || !VALID_HARNESS_KINDS.has(harness as HarnessKind)) {
		invalidBoot(`Boot record field "harness" must be one of native|codex|claude|antigravity`);
	}

	let profileId: InferenceProfileId | undefined;
	if (input.profileId !== undefined) {
		profileId = assertNonEmptyField(input.profileId, "profileId") as InferenceProfileId;
	}

	let projectId: ProjectId | undefined;
	if (input.projectId !== undefined) {
		projectId = assertNonEmptyField(input.projectId, "projectId") as ProjectId;
	}

	let cwd: string | undefined;
	if (input.cwd !== undefined) {
		cwd = assertNonEmptyField(input.cwd, "cwd");
	}

	let model: string | undefined;
	if (input.model !== undefined) {
		model = assertNonEmptyField(input.model, "model");
	}

	let thinkingLevel: ThinkingLevel | undefined;
	if (input.thinkingLevel !== undefined) {
		if (
			typeof input.thinkingLevel !== "string" ||
			!VALID_THINKING_LEVELS.has(input.thinkingLevel as ThinkingLevel)
		) {
			invalidBoot(
				`Boot record field "thinkingLevel" must be one of none|minimal|low|medium|high|xhigh|max`,
			);
		}
		thinkingLevel = input.thinkingLevel as ThinkingLevel;
	}

	let maxTurns: number | undefined;
	if (input.maxTurns !== undefined) {
		if (
			typeof input.maxTurns !== "number" ||
			!Number.isSafeInteger(input.maxTurns) ||
			input.maxTurns < 1
		) {
			invalidBoot(`Boot record field "maxTurns" must be a positive safe integer`);
		}
		maxTurns = input.maxTurns;
	}

	return {
		mode: mode as RunnerMode,
		threadId,
		directory,
		hostId,
		runnerInstanceId,
		runnerVersion,
		spawnSecret,
		expectedPlacementEpoch,
		kind: kind as AgentKind,
		harness: harness as HarnessKind,
		...(profileId !== undefined ? { profileId } : {}),
		...(projectId !== undefined ? { projectId } : {}),
		...(cwd !== undefined ? { cwd } : {}),
		...(model !== undefined ? { model } : {}),
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(maxTurns !== undefined ? { maxTurns } : {}),
	};
}

export function validateBootRecord(raw: unknown): Effect.Effect<RunnerBootRecord, RunnerError> {
	return Effect.try({
		try: () => validateBootRecordSync(raw),
		catch: (error) =>
			error instanceof RunnerError
				? error
				: new RunnerError({
						code: "invalid_boot",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

function measureRssBytes(): number {
	const mem = process.memoryUsage;
	if (typeof mem.rss === "function") {
		return mem.rss();
	}
	return mem().rss;
}

function defaultMeasureLoadedModules(dynamicLoads: number): number {
	if (typeof require === "function" && require.cache && typeof require.cache === "object") {
		const count = Object.keys(require.cache).length;
		return Math.max(count, dynamicLoads);
	}
	return dynamicLoads;
}

function mapStorageErrorToRunnerError(error: StorageFailure): RunnerError {
	switch (error._tag) {
		case "FenceSupersededError":
			return new RunnerError({
				code: "fence_lost",
				message: error.message,
			});
		case "LockHeldError":
		case "BusyBeforeBeginError":
			return new RunnerError({
				code: "busy",
				message: error.message,
			});
		default:
			return new RunnerError({
				code: "storage_failed",
				message: error.message,
			});
	}
}

function documentsCompatible(
	existing: RunnerMountDocumentSpec,
	incoming: RunnerMountDocumentSpec,
): boolean {
	if (existing.version !== incoming.version) return false;
	if (
		existing.scopeKind !== undefined &&
		incoming.scopeKind !== undefined &&
		existing.scopeKind !== incoming.scopeKind
	) {
		return false;
	}
	if (
		existing.historyMode !== undefined &&
		incoming.historyMode !== undefined &&
		existing.historyMode !== incoming.historyMode
	) {
		return false;
	}
	if (
		existing.forkMode !== undefined &&
		incoming.forkMode !== undefined &&
		existing.forkMode !== incoming.forkMode
	) {
		return false;
	}
	return true;
}

export function makeMountRegistry(): MountRegistryService {
	const mounts = new Map<string, InstalledMountRecord>();
	const rpcs = new Map<string, { readonly mountName: string; readonly spec: RunnerMountRpcSpec }>();
	const documents = new Map<
		string,
		{ readonly mountName: string; readonly spec: RunnerMountDocumentSpec }
	>();

	const registry: MountRegistryService = {
		listMounts: () => Array.from(mounts.values()),
		hasMount: (name) => mounts.has(name),
		hasRpc: (name) => rpcs.has(name),
		getRpc: (name) => rpcs.get(name),
		getDocumentSpec: (kind) => documents.get(kind),
		snapshot: () => {
			const docsObj: Record<string, RunnerMountDocumentSpec> = {};
			for (const [kind, entry] of documents.entries()) {
				docsObj[kind] = entry.spec;
			}
			return {
				mounts: Array.from(mounts.values()),
				rpcs: Array.from(rpcs.keys()),
				documents: docsObj,
			};
		},
		install: (descriptors, baseContext) =>
			Effect.gen(function* () {
				const parentScope = yield* Scope.Scope;
				const stagedMounts = new Map<string, InstalledMountRecord>();
				const stagedRpcs = new Map<
					string,
					{ readonly mountName: string; readonly spec: RunnerMountRpcSpec }
				>();
				const stagedDocs = new Map<
					string,
					{ readonly mountName: string; readonly spec: RunnerMountDocumentSpec }
				>();

				for (const desc of descriptors) {
					if (typeof desc.name !== "string" || desc.name.trim().length === 0) {
						return yield* Effect.fail(
							new RunnerError({
								code: "mount_conflict",
								message: "Mount descriptor name must be a non-empty string",
							}),
						);
					}
					if (!Number.isSafeInteger(desc.version) || desc.version < 1) {
						return yield* Effect.fail(
							new RunnerError({
								code: "mount_conflict",
								message: `Mount "${desc.name}" version must be a positive safe integer`,
							}),
						);
					}
					if (mounts.has(desc.name) || stagedMounts.has(desc.name)) {
						return yield* Effect.fail(
							new RunnerError({
								code: "mount_conflict",
								message: `Duplicate runner mount name "${desc.name}"`,
							}),
						);
					}

					const mountRpcNames: string[] = [];
					for (const rpc of desc.rpcs ?? []) {
						if (typeof rpc.name !== "string" || rpc.name.trim().length === 0) {
							return yield* Effect.fail(
								new RunnerError({
									code: "mount_conflict",
									message: `Mount "${desc.name}" declares an empty RPC name`,
								}),
							);
						}
						const existingRpc = rpcs.get(rpc.name) ?? stagedRpcs.get(rpc.name);
						if (existingRpc) {
							return yield* Effect.fail(
								new RunnerError({
									code: "mount_conflict",
									message: `Duplicate RPC "${rpc.name}" declared by mount "${desc.name}" (already owned by "${existingRpc.mountName}")`,
								}),
							);
						}
						stagedRpcs.set(rpc.name, { mountName: desc.name, spec: rpc });
						mountRpcNames.push(rpc.name);
					}

					const mountDocs: RunnerMountDocumentSpec[] = [];
					for (const doc of desc.documents ?? []) {
						if (typeof doc.kind !== "string" || doc.kind.trim().length === 0) {
							return yield* Effect.fail(
								new RunnerError({
									code: "mount_conflict",
									message: `Mount "${desc.name}" declares an empty document kind`,
								}),
							);
						}
						if (!Number.isSafeInteger(doc.version) || doc.version < 1) {
							return yield* Effect.fail(
								new RunnerError({
									code: "mount_conflict",
									message: `Mount "${desc.name}" document "${doc.kind}" version must be a positive safe integer`,
								}),
							);
						}
						const existingDoc = documents.get(doc.kind) ?? stagedDocs.get(doc.kind);
						if (existingDoc && !documentsCompatible(existingDoc.spec, doc)) {
							return yield* Effect.fail(
								new RunnerError({
									code: "mount_conflict",
									message: `Document "${doc.kind}" version/mode conflict between mount "${existingDoc.mountName}" (v${existingDoc.spec.version}) and mount "${desc.name}" (v${doc.version})`,
								}),
							);
						}
						if (!existingDoc) {
							stagedDocs.set(doc.kind, { mountName: desc.name, spec: doc });
						}
						mountDocs.push(doc);
					}

					stagedMounts.set(desc.name, {
						name: desc.name,
						version: desc.version,
						rpcs: mountRpcNames,
						documents: mountDocs,
					});
				}

				const batchScope = yield* Scope.make();
				const fullContext: RunnerMountContext = {
					record: baseContext.record,
					journal: baseContext.journal,
					registry,
				};

				const appliedDescriptors: RunnerMountDescriptor[] = [];
				const installedRecords: InstalledMountRecord[] = [];
				const newlyAddedDocs: string[] = [];
				const newlyAddedRpcs: string[] = [];

				const rollbackApplied = (failureExit: Exit.Exit<unknown, unknown>): Effect.Effect<void> =>
					Effect.uninterruptible(
						Effect.gen(function* () {
							for (let i = appliedDescriptors.length - 1; i >= 0; i--) {
								const desc = appliedDescriptors[i];
								if (!desc) continue;
								if (desc.rollback) {
									yield* Effect.ignore(desc.rollback(fullContext));
								}
							}
							yield* Scope.close(batchScope, failureExit);
							for (const rec of installedRecords) {
								mounts.delete(rec.name);
							}
							for (const rpcName of newlyAddedRpcs) {
								rpcs.delete(rpcName);
							}
							for (const docKind of newlyAddedDocs) {
								documents.delete(docKind);
							}
						}),
					);

				for (const desc of descriptors) {
					const rec = stagedMounts.get(desc.name);
					if (!rec) continue;
					mounts.set(rec.name, rec);
					installedRecords.push(rec);
					for (const rpc of desc.rpcs ?? []) {
						rpcs.set(rpc.name, { mountName: desc.name, spec: rpc });
						newlyAddedRpcs.push(rpc.name);
					}
					for (const doc of desc.documents ?? []) {
						if (!documents.has(doc.kind)) {
							documents.set(doc.kind, { mountName: desc.name, spec: doc });
							newlyAddedDocs.push(doc.kind);
						}
					}

					if (desc.dispose) {
						yield* Scope.addFinalizer(batchScope, desc.dispose);
					}

					if (desc.install) {
						const installExit = yield* Effect.exit(
							desc.install(fullContext).pipe(Effect.provideService(Scope.Scope, batchScope)),
						);
						if (Exit.isFailure(installExit)) {
							// invariant(02-agent-runner-inference-and-harnesses §Runner): roll back all prior mounts in reverse order when any mount install fails so no partial registry or leaked scope finalizers survive.
							yield* rollbackApplied(installExit);
							return yield* Effect.failCause(installExit.cause);
						}
					}
					appliedDescriptors.push(desc);
				}

				yield* Scope.addFinalizerExit(parentScope, (exit) =>
					Effect.uninterruptible(
						Effect.gen(function* () {
							yield* Scope.close(batchScope, exit);
							for (const rec of installedRecords) {
								mounts.delete(rec.name);
							}
							for (const rpcName of newlyAddedRpcs) {
								rpcs.delete(rpcName);
							}
							for (const docKind of newlyAddedDocs) {
								documents.delete(docKind);
							}
						}),
					),
				);

				return installedRecords;
			}),
	};

	return registry;
}

export function installRunnerMounts(
	registry: MountRegistryService,
	mounts: readonly RunnerMountDescriptor[],
	context: Omit<RunnerMountContext, "registry">,
): Effect.Effect<readonly InstalledMountRecord[], RunnerError, Scope.Scope> {
	const eligible = mounts.filter(
		(mount) => mount.modes === undefined || mount.modes.includes(context.record.mode),
	);
	return registry.install(eligible, context);
}

function readViewSnapshot(
	record: RunnerBootRecord,
	journal: ThreadJournalService,
	options: RunnerBootPorts["view"],
): Effect.Effect<RunnerViewSnapshot, RunnerError> {
	return Effect.gen(function* () {
		const capturedAtMs = yield* Clock.currentTimeMillis;
		const batchSeq = yield* journal.currentBatchSeq;
		const includeTasks = options?.includeTasks ?? true;
		const entryLimit = options?.entryLimit;

		const projected = yield* journal
			.read((tx) => {
				const meta = tx.getMeta();
				const conversationId = options?.conversationId ?? meta.active_conversation_id;
				const entries = tx.listEntries(
					conversationId,
					entryLimit !== undefined ? { limit: entryLimit } : undefined,
				);
				const tasks = includeTasks ? tx.listTasks({ conversationId }) : [];
				const openInteractions = tx.all<ThreadInteractionRow>(
					"SELECT * FROM thread_interactions WHERE conversation_id = ? AND status = 'open' ORDER BY created_ms ASC, id ASC",
					conversationId,
				);
				return {
					meta,
					conversationId,
					entries,
					tasks,
					openInteractions,
				};
			})
			.pipe(Effect.mapError(mapStorageErrorToRunnerError));

		return {
			threadId: record.threadId,
			conversationId: projected.conversationId,
			writerEpoch: journal.writerEpoch,
			placementEpoch: journal.placementEpoch(),
			placementState: journal.placementState(),
			batchSeq,
			capturedAtMs,
			meta: projected.meta,
			entries: projected.entries,
			tasks: projected.tasks,
			openInteractions: projected.openInteractions,
		};
	});
}

function executeMaintenanceOperation(
	record: RunnerBootRecord,
	journal: ThreadJournalService,
	operation: RunnerMaintenanceOperation,
	onDynamicLoad: () => void,
): Effect.Effect<RunnerMaintenanceResult, RunnerError> {
	const databasePath = join(record.directory, "thread.sqlite");

	switch (operation.op) {
		case "quick_check":
			return Effect.gen(function* () {
				onDynamicLoad();
				const readerMod = yield* Effect.tryPromise({
					try: () => import("@hudson/store/reader-child"),
					catch: (error) =>
						new RunnerError({
							code: "storage_failed",
							message: `Failed to load isolated reader module: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
				const reader = readerMod.makeIsolatedReaderService();
				const reply = yield* reader
					.quickCheck({
						databasePath,
						...(operation.immutable !== undefined ? { immutable: operation.immutable } : {}),
						...(operation.timeoutMs !== undefined ? { timeoutMs: operation.timeoutMs } : {}),
						...(operation.signal !== undefined ? { signal: operation.signal } : {}),
					})
					.pipe(Effect.mapError(mapStorageErrorToRunnerError));
				return { op: "quick_check" as const, reply };
			});

		case "inspect_schema":
			return Effect.gen(function* () {
				onDynamicLoad();
				const readerMod = yield* Effect.tryPromise({
					try: () => import("@hudson/store/reader-child"),
					catch: (error) =>
						new RunnerError({
							code: "storage_failed",
							message: `Failed to load isolated reader module: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
				const reader = readerMod.makeIsolatedReaderService();
				const reply = yield* reader
					.inspectSchema({
						databasePath,
						...(operation.immutable !== undefined ? { immutable: operation.immutable } : {}),
						...(operation.supportedVersion !== undefined
							? { supportedVersion: operation.supportedVersion }
							: {}),
						...(operation.supportedCapabilities !== undefined
							? { supportedCapabilities: operation.supportedCapabilities }
							: {}),
						...(operation.timeoutMs !== undefined ? { timeoutMs: operation.timeoutMs } : {}),
						...(operation.signal !== undefined ? { signal: operation.signal } : {}),
					})
					.pipe(Effect.mapError(mapStorageErrorToRunnerError));
				return { op: "inspect_schema" as const, reply };
			});

		case "memory_health":
			return Effect.gen(function* () {
				onDynamicLoad();
				const readerMod = yield* Effect.tryPromise({
					try: () => import("@hudson/store/reader-child"),
					catch: (error) =>
						new RunnerError({
							code: "storage_failed",
							message: `Failed to load isolated reader module: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
				const reader = readerMod.makeIsolatedReaderService();
				const reply = yield* reader
					.memoryHealth({
						databasePath,
						...(operation.immutable !== undefined ? { immutable: operation.immutable } : {}),
						...(operation.stuckCutoff !== undefined ? { stuckCutoff: operation.stuckCutoff } : {}),
						...(operation.timeoutMs !== undefined ? { timeoutMs: operation.timeoutMs } : {}),
						...(operation.signal !== undefined ? { signal: operation.signal } : {}),
					})
					.pipe(Effect.mapError(mapStorageErrorToRunnerError));
				return { op: "memory_health" as const, reply };
			});

		case "export":
			return Effect.gen(function* () {
				onDynamicLoad();
				const exportMod = yield* Effect.tryPromise({
					try: () => import("@hudson/store/export"),
					catch: (error) =>
						new RunnerError({
							code: "storage_failed",
							message: `Failed to load export module: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
				const exportService = exportMod.makeMoveExportService();
				switch (operation.kind) {
					case "live_snapshot": {
						const result = yield* exportService
							.createLiveSnapshot({
								...operation.request,
								databasePath: operation.request.databasePath ?? databasePath,
							})
							.pipe(Effect.mapError(mapStorageErrorToRunnerError));
						return { op: "export" as const, kind: "live_snapshot" as const, result };
					}
					case "cold_copy": {
						const result = yield* exportService
							.createColdCopy(operation.request)
							.pipe(Effect.mapError(mapStorageErrorToRunnerError));
						return { op: "export" as const, kind: "cold_copy" as const, result };
					}
					case "quiesce_inventory": {
						const result = yield* exportService
							.collectQuiesceInventory(journal.connection)
							.pipe(Effect.mapError(mapStorageErrorToRunnerError));
						return { op: "export" as const, kind: "quiesce_inventory" as const, result };
					}
					case "custom": {
						const result = yield* operation
							.run(exportService, journal)
							.pipe(
								Effect.mapError((error) =>
									error instanceof RunnerError ? error : mapStorageErrorToRunnerError(error),
								),
							);
						return { op: "export" as const, kind: "custom" as const, result };
					}
				}
			});

		case "fork_copy":
			return Effect.gen(function* () {
				onDynamicLoad();
				const copyMod = yield* Effect.tryPromise({
					try: () => import("@hudson/store/copy"),
					catch: (error) =>
						new RunnerError({
							code: "storage_failed",
							message: `Failed to load copy module: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
				const copyService = copyMod.makeCopyService();
				if (operation.run) {
					const result = yield* operation
						.run(copyService, journal)
						.pipe(
							Effect.mapError((error) =>
								error instanceof RunnerError ? error : mapStorageErrorToRunnerError(error),
							),
						);
					return { op: "fork_copy" as const, result };
				}
				if (!operation.request) {
					return yield* Effect.fail(
						new RunnerError({
							code: "invalid_boot",
							message: "Maintenance fork_copy operation requires request or run callback",
						}),
					);
				}
				const result = yield* copyService
					.forkThread(operation.request)
					.pipe(Effect.mapError(mapStorageErrorToRunnerError));
				return { op: "fork_copy" as const, result };
			});

		case "activation":
			return Effect.gen(function* () {
				onDynamicLoad();
				const recoveryMod = yield* Effect.tryPromise({
					try: () => import("@hudson/store/recovery"),
					catch: (error) =>
						new RunnerError({
							code: "storage_failed",
							message: `Failed to load recovery module: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
				const recoveryService = recoveryMod.makeRecoveryService();
				if (operation.run) {
					const result = yield* operation
						.run(recoveryService, journal)
						.pipe(
							Effect.mapError((error) =>
								error instanceof RunnerError ? error : mapStorageErrorToRunnerError(error),
							),
						);
					return { op: "activation" as const, result };
				}
				if (!operation.request) {
					return yield* Effect.fail(
						new RunnerError({
							code: "invalid_boot",
							message: "Maintenance activation operation requires request or run callback",
						}),
					);
				}
				const result = yield* recoveryService
					.activateImportedThread(operation.request)
					.pipe(Effect.mapError(mapStorageErrorToRunnerError));
				return { op: "activation" as const, result };
			});
	}
}

export interface DefaultNativeWorkLoaderOptions
	extends Pick<
		import("./scheduler.ts").PromptAuthorityPorts,
		"attestDreamContext" | "promptPublication" | "promptSources" | "admitModelTurn"
	> {
	readonly provider: import("@hudson/inference/types").InferenceProviderService;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly redact?: import("@hudson/agent/result").ToolResultRedactor;
	readonly spillOutput?: import("@hudson/agent/result").ToolResultSpillCallback;
	readonly recoverKeyedEffect?: import("./engine.ts").ThreadEngineConfig["recoverKeyedEffect"];
	readonly reattachTool?: import("./engine.ts").ThreadEngineConfig["reattachTool"];
	readonly toolPorts?: import("@hudson/agent/tools").ToolRuntimePorts;
	readonly principalRole?: string;
	readonly liveMount?: NonNullable<import("@hudson/agent/tools").ToolRegistryOptions["liveMount"]>;
	readonly extraTools?: readonly import("@hudson/agent/types").RegisteredTool[];
	readonly hooks?: import("./engine.ts").ThreadEngineConfig["hooks"];
	readonly release?: string;
	readonly promptRole?: import("@hudson/agent/prompts").PromptRoleInput;
	readonly promptCapabilities?: import("@hudson/agent/catalogues").CapabilityCatalogueInput;
	readonly promptSkills?:
		| import("@hudson/agent/catalogues").SkillCatalogueInput
		| readonly import("@hudson/agent/catalogues").SkillCatalogueItem[];
	readonly promptMemory?: { readonly text: string };
	readonly promptContext?: import("@hudson/agent/prompts").ContextSnapshots;
	readonly repositoryInstructions?: string;
	readonly repositorySkills?: string;
	readonly instructionsFile?: string;
	readonly scratchpad?: string;
	readonly userHome?: string;
	readonly promptCodeMode?: string;
	readonly codemodeEnabled?: boolean;
	readonly enabledOverlays?: Readonly<Partial<Record<"utility" | "vision" | "reasoning", boolean>>>;
	readonly shell?: string;
	readonly timezone?: string;
	readonly accessDescription?: string;
}

export interface DefaultNativeWorkRuntime {
	readonly engine: import("./types.ts").ThreadEngineService;
	readonly tools: import("@hudson/agent/types").ToolRegistryService;
	readonly openCodeModeRuntime: () => Effect.Effect<
		import("@hudson/agent/types").CodeModeRuntimeService,
		RunnerError,
		Scope.Scope
	>;
	readonly openImageProcessor: () => Effect.Effect<
		import("@hudson/agent/types").ImageProcessorService,
		RunnerError,
		Scope.Scope
	>;
}

export function createDefaultNativeWorkLoader(
	options: DefaultNativeWorkLoaderOptions,
): NonNullable<RunnerBootPorts<DefaultNativeWorkRuntime>["loadNativeWork"]> {
	return (ctx) =>
		Effect.gen(function* () {
			// invariant(ADR-E06): dynamically import work-mode engine, tools, context, and compaction only when native work boot actually executes, keeping S1-S3 free of heavy runtime modules.
			const [engineMod, toolsMod, compactionMod, contextMod, promptsMod, executive, bootPromptMod] =
				yield* Effect.tryPromise({
					try: () =>
						Promise.all([
							import("./engine.ts"),
							import("@hudson/agent/tools"),
							import("@hudson/agent/compaction"),
							import("@hudson/agent/context"),
							import("@hudson/agent/prompts"),
							import("@hudson/agent/executive-tools"),
							import("./boot-prompt-loader.ts"),
						]),
					catch: (error) =>
						new RunnerError({
							code: "invalid_boot",
							message: `Failed loading native work runtime modules: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});

			const kind = ctx.record.kind;
			promptsMod.registerRuntimeKind(kind);
			const allowedNames = executive.resolveExecutiveAllowedNames(kind, options.principalRole);
			const frontstage = kind === "chief" || kind === "manager";
			const core = toolsMod.createCoreLocalTools(options.toolPorts, frontstage, kind === "errand");
			const tools = yield* toolsMod
				.makeToolRegistry({
					...(options.liveMount ? { liveMount: options.liveMount } : {}),
					residentBudget: { frontstagePresentation: frontstage },
					initialTools: [...core, ...(options.extraTools ?? [])],
					...(allowedNames ? { allowedNames } : {}),
				})
				.pipe(
					Effect.mapError(
						(error) =>
							new RunnerError({
								code: "invalid_boot",
								message: `Failed initializing tool registry: ${error.message}`,
							}),
					),
				);
			const compactionController = compactionMod.makeCompactionController();
			const effectiveCwd = ctx.record.cwd ?? ctx.record.directory;
			const renderEnvironment = (nowMs: number) =>
				contextMod.renderEnvironment(
					{
						host: ctx.record.hostId,
						kind: ctx.record.kind,
						os: process.platform,
						arch: process.arch,
						cwd: effectiveCwd,
						shell: options.shell ?? process.env.SHELL ?? "/bin/sh",
						access: options.accessDescription ?? "Access: workspace.",
						blobDirectory: join(ctx.record.directory, "blobs"),
						hasRipgrep: true,
						selfKept: false,
					},
					nowMs,
					options.timezone ?? "UTC",
				);
			const blobDirectory = join(ctx.record.directory, "blobs");
			const readAttachmentBlob = (sha256: string, maxBytes: number) =>
				Effect.sync(() => {
					if (!/^[a-f0-9]{64}$/u.test(sha256) || maxBytes <= 0) return undefined;
					try {
						const fd = openPrivateFileSync(
							join(blobDirectory, sha256.slice(0, 2), sha256),
							constants.O_RDONLY,
							blobDirectory,
						);
						try {
							const totalBytes = fstatSync(fd).size;
							const toRead = Math.min(totalBytes, maxBytes);
							const buf = new Uint8Array(toRead);
							let offset = 0;
							while (offset < toRead) {
								const n = readSync(fd, buf, offset, toRead - offset, offset);
								if (n <= 0) break;
								offset += n;
							}
							return { bytes: offset === toRead ? buf : buf.subarray(0, offset), totalBytes };
						} finally {
							closeSync(fd);
						}
					} catch {
						return undefined;
					}
				});
			const liveMount = options.liveMount;
			const resolvedPromptContext = yield* bootPromptMod.prepareBootPromptContext(ctx.journal, {
				cwd: effectiveCwd,
				...(options.userHome !== undefined ? { userHome: options.userHome } : {}),
				...(options.instructionsFile !== undefined
					? { instructionsFile: options.instructionsFile }
					: {}),
				...(options.scratchpad !== undefined ? { scratchpad: options.scratchpad } : {}),
				...(options.repositoryInstructions !== undefined
					? { repositoryInstructions: options.repositoryInstructions }
					: {}),
				...(options.repositorySkills !== undefined
					? { repositorySkills: options.repositorySkills }
					: {}),
				...(options.promptContext !== undefined ? { promptContext: options.promptContext } : {}),
			});
			const engine = yield* engineMod.makeThreadEngine({
				journal: ctx.journal,
				provider: options.provider,
				readAttachmentBlob,
				...(options.recoverKeyedEffect ? { recoverKeyedEffect: options.recoverKeyedEffect } : {}),
				...(options.reattachTool ? { reattachTool: options.reattachTool } : {}),
				tools,
				threadId: ctx.record.threadId,
				hostId: ctx.record.hostId,
				cwd: effectiveCwd,
				agentKind: ctx.record.kind,
				...(ctx.record.model !== undefined ? { defaultModel: ctx.record.model } : {}),
				...(ctx.record.thinkingLevel !== undefined
					? { defaultThinkingLevel: ctx.record.thinkingLevel }
					: {}),
				...(ctx.record.maxTurns !== undefined ? { maxTurns: ctx.record.maxTurns } : {}),
				...(options.release !== undefined ? { release: options.release } : {}),
				...(options.promptRole !== undefined ? { promptRole: options.promptRole } : {}),
				...(options.promptCapabilities !== undefined
					? { promptCapabilities: options.promptCapabilities }
					: {}),
				...(options.promptSkills !== undefined ? { promptSkills: options.promptSkills } : {}),
				...(options.promptMemory !== undefined ? { promptMemory: options.promptMemory } : {}),
				...(options.attestDreamContext ? { attestDreamContext: options.attestDreamContext } : {}),
				...(options.promptPublication ? { promptPublication: options.promptPublication } : {}),
				...(options.promptSources ? { promptSources: options.promptSources } : {}),
				...(options.admitModelTurn ? { admitModelTurn: options.admitModelTurn } : {}),
				...(liveMount
					? { forgetWatermark: () => liveMount().pipe(Effect.map((m) => m.watermark)) }
					: {}),
				...(resolvedPromptContext ? { promptContext: resolvedPromptContext } : {}),
				...(resolvedPromptContext?.environment ? {} : { renderEnvironment }),
				...(options.promptCodeMode !== undefined ? { promptCodeMode: options.promptCodeMode } : {}),
				...(options.codemodeEnabled !== undefined
					? { codemodeEnabled: options.codemodeEnabled }
					: {}),
				...(options.enabledOverlays !== undefined
					? { enabledOverlays: options.enabledOverlays }
					: {}),
				...(options.env !== undefined ? { env: options.env } : {}),
				...(options.redact !== undefined ? { redact: options.redact } : {}),
				...(options.spillOutput !== undefined ? { spillOutput: options.spillOutput } : {}),
				...(options.hooks !== undefined ? { hooks: options.hooks } : {}),
				compactionController,
			});

			return {
				engine,
				tools,
				openCodeModeRuntime: () =>
					Effect.gen(function* () {
						const codeModeMod = yield* Effect.tryPromise({
							try: () => import("@hudson/agent/codemode"),
							catch: (error) =>
								new RunnerError({
									code: "invalid_boot",
									message: `Failed lazy-loading CodeModeRuntime: ${error instanceof Error ? error.message : String(error)}`,
								}),
						});
						return yield* codeModeMod.makeCodeModeRuntime((name) =>
							tools.get(name).pipe(Effect.map((tool) => tool !== undefined)),
						);
					}),
				openImageProcessor: () =>
					Effect.gen(function* () {
						const imagesMod = yield* Effect.tryPromise({
							try: () => import("@hudson/agent/images"),
							catch: (error) =>
								new RunnerError({
									code: "invalid_boot",
									message: `Failed lazy-loading ImageProcessor: ${error instanceof Error ? error.message : String(error)}`,
								}),
						});
						return yield* imagesMod.makeImageProcessor();
					}),
			};
		});
}

export interface DefaultExternalWorkLoaderOptions
	extends Omit<
		import("./external-runtime.ts").ExternalHarnessRuntimeConfig,
		"threadId" | "hostId" | "journal" | "cwdForConversation"
	> {
	readonly workspace?: string;
}

export function createDefaultExternalWorkLoader(
	options: DefaultExternalWorkLoaderOptions,
): NonNullable<
	RunnerBootPorts<
		unknown,
		import("./external-runtime.ts").ExternalHarnessRuntimeService
	>["loadExternalWork"]
> {
	return (ctx) =>
		Effect.gen(function* () {
			const extMod = yield* Effect.tryPromise({
				try: () => import("./external-runtime.ts"),
				catch: (error) =>
					new RunnerError({
						code: "invalid_boot",
						message: `Failed loading external harness runtime: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});
			const workspace = options.workspace ?? join(ctx.record.directory, "workspace");
			yield* Effect.try({
				try: () =>
					ensurePrivateDirectorySync(workspace, { recursive: true, stopAt: dirname(workspace) }),
				catch: () =>
					new RunnerError({ code: "invalid_boot", message: "External workspace unavailable." }),
			});
			const { workspace: _workspace, ...runtime } = options;
			return yield* extMod.makeExternalHarnessRuntime({
				...runtime,
				threadId: ctx.record.threadId,
				hostId: ctx.record.hostId,
				journal: ctx.journal,
				cwdForConversation: () => Effect.succeed(workspace),
			});
		});
}

export function dispatchRunnerBoot<TNative = unknown, TExternal = unknown>(
	rawRecord: unknown,
	ports: RunnerBootPorts<TNative, TExternal> = {},
): Effect.Effect<RunnerBootDispatchResult<TNative, TExternal>, RunnerError, Scope.Scope> {
	return Effect.gen(function* () {
		let dynamicLoads = 0;
		const s0ProcessStartMs = ports.processStartMs ?? (yield* Clock.currentTimeMillis);

		// invariant(01-inference-and-credentials §492, §1379): refuse startup with exit 78 whenever ambient OPENAI_API_KEY is present, even when empty.
		yield* assertNoAmbientApiKey(ports.env ?? process.env).pipe(
			Effect.mapError(
				(error) =>
					new RunnerError({
						code: "ambient_api_key",
						...(error.exitCode !== undefined ? { exitCode: error.exitCode } : { exitCode: 78 }),
						message: error.message,
					}),
			),
		);

		// invariant(ADR-E06): validate boot record before importing storage or role-specific modules so invalid boots fail in S1 with minimal RSS.
		const record = yield* validateBootRecord(rawRecord);
		const s1BootValidatedMs = yield* Clock.currentTimeMillis;

		const openOptions: OpenThreadJournalOptions = {
			directory: record.directory,
			runner: {
				hostId: record.hostId,
				runnerInstanceId: record.runnerInstanceId,
				runnerVersion: record.runnerVersion,
			},
			expectedPlacementEpoch: record.expectedPlacementEpoch,
			...(ports.journalConfig?.profile !== undefined
				? { profile: ports.journalConfig.profile }
				: {}),
			...(ports.journalConfig?.create !== undefined ? { create: ports.journalConfig.create } : {}),
			...(ports.journalConfig?.init !== undefined ? { init: ports.journalConfig.init } : {}),
			...(ports.journalConfig?.allowedPlacementStates !== undefined
				? { allowedPlacementStates: ports.journalConfig.allowedPlacementStates }
				: {}),
			...(ports.journalConfig?.supportedCapabilities !== undefined
				? { supportedCapabilities: ports.journalConfig.supportedCapabilities }
				: {}),
			...(ports.journalConfig?.skipDirtyPreflight !== undefined
				? { skipDirtyPreflight: ports.journalConfig.skipDirtyPreflight }
				: {}),
			...(ports.journalConfig?.dirtyPreflightTimeoutMs !== undefined
				? { dirtyPreflightTimeoutMs: ports.journalConfig.dirtyPreflightTimeoutMs }
				: {}),
			...(ports.journalConfig?.reader !== undefined ? { reader: ports.journalConfig.reader } : {}),
		};

		const journal = ports.openJournal
			? yield* ports.openJournal(openOptions).pipe(Effect.mapError(mapStorageErrorToRunnerError))
			: yield* Effect.gen(function* () {
					dynamicLoads += 1;
					const journalMod = yield* Effect.tryPromise({
						try: () => import("@hudson/store/journal"),
						catch: (error) =>
							new RunnerError({
								code: "storage_failed",
								message: `Failed to load journal module: ${error instanceof Error ? error.message : String(error)}`,
							}),
					});
					return yield* journalMod
						.openThreadJournal(openOptions)
						.pipe(Effect.mapError(mapStorageErrorToRunnerError));
				});

		const s2JournalOpenedMs = yield* Clock.currentTimeMillis;

		const mounts = makeMountRegistry();
		if (ports.mounts && ports.mounts.length > 0) {
			yield* installRunnerMounts(mounts, ports.mounts, { record, journal });
		}

		const mountSnapshot = mounts.snapshot();
		const hello: RunnerHelloSummary = {
			mode: record.mode,
			threadId: record.threadId,
			hostId: record.hostId,
			runnerInstanceId: record.runnerInstanceId,
			runnerVersion: record.runnerVersion,
			writerEpoch: journal.writerEpoch,
			placementEpoch: journal.placementEpoch(),
			placementState: journal.placementState(),
			kind: record.kind,
			harness: record.harness,
			mountedNames: mountSnapshot.mounts.map((mount) => mount.name),
			rpcNames: mountSnapshot.rpcs,
			documentKinds: Object.keys(mountSnapshot.documents),
		};

		const finalizeMetrics = (): Effect.Effect<RunnerBootMetrics> =>
			Effect.gen(function* () {
				const s3HelloReadyMs = yield* Clock.currentTimeMillis;
				return {
					s0ProcessStartMs,
					s1BootValidatedMs,
					s2JournalOpenedMs,
					s3HelloReadyMs,
					rssBytes: measureRssBytes(),
					loadedModuleCount: ports.measureLoadedModules
						? ports.measureLoadedModules()
						: defaultMeasureLoadedModules(dynamicLoads),
				};
			});

		switch (record.mode) {
			case "view": {
				const snapshot = yield* readViewSnapshot(record, journal, ports.view);
				if (ports.view?.onReady) {
					yield* ports.view.onReady(snapshot, journal);
				}
				if (ports.onHelloReady) yield* ports.onHelloReady(hello);
				const metrics = yield* finalizeMetrics();
				return { mode: "view", record, journal, mounts, snapshot, hello, metrics };
			}

			case "maintenance": {
				const op: RunnerMaintenanceOperation = ports.maintenance ?? { op: "quick_check" };
				const maintenance = yield* executeMaintenanceOperation(record, journal, op, () => {
					dynamicLoads += 1;
				});
				if (ports.onHelloReady) yield* ports.onHelloReady(hello);
				const metrics = yield* finalizeMetrics();
				return { mode: "maintenance", record, journal, mounts, maintenance, hello, metrics };
			}

			case "work": {
				if (record.harness === "native") {
					if (!ports.loadNativeWork) {
						return yield* Effect.fail(
							new RunnerError({
								code: "invalid_boot",
								message: "Native work mode requires loadNativeWork port",
							}),
						);
					}
					dynamicLoads += 1;
					const runtime = yield* ports.loadNativeWork({ record, journal, mounts });
					if (ports.onHelloReady) yield* ports.onHelloReady(hello);
					const metrics = yield* finalizeMetrics();
					return {
						mode: "work",
						branch: "native",
						harness: "native",
						record,
						journal,
						mounts,
						runtime,
						hello,
						metrics,
					};
				}

				if (record.kind === "chief" || record.kind === "manager")
					return yield* new RunnerError({
						code: "invalid_boot",
						message: "Frontstage grants require the scoped native registry.",
					});
				if (!ports.loadExternalWork) {
					return yield* Effect.fail(
						new RunnerError({
							code: "invalid_boot",
							message: `External work mode (${record.harness}) requires loadExternalWork port`,
						}),
					);
				}
				dynamicLoads += 1;
				const runtime = yield* ports.loadExternalWork({
					record,
					journal,
					mounts,
					externalHarness: record.harness,
				});
				if (ports.onHelloReady) yield* ports.onHelloReady(hello);
				const metrics = yield* finalizeMetrics();
				return {
					mode: "work",
					branch: "external",
					harness: record.harness,
					record,
					journal,
					mounts,
					runtime,
					hello,
					metrics,
				};
			}
		}
	});
}
