import type { AuditUpdateAttempt } from "@hudson/protocol/release";
import type { SqlTransaction } from "@hudson/shared/sql";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

export const AUDIT_SCHEMA_VERSION = 1;
export const AUDIT_GENESIS_HASH = "0".repeat(64);
export const AUDIT_CHECKPOINT_EVERY = 100;
export const AUDIT_CHECKPOINT_INTERVAL_MS = 600_000;
export const AUDIT_SIGNER_TIMEOUT_MS = 30_000;
export const AUDIT_DEFAULT_SEGMENT_BYTES = 256 * 1024 * 1024;
export const AUDIT_QUERY_MAX_LIMIT = 500;
export const AUDIT_QUEUE_MAX_RECORDS = 10_000;
export const AUDIT_QUEUE_MAX_BYTES = 8 * 1024 * 1024;
export const AUDIT_QUEUE_BATCH_SIZE = 500;
export const AUDIT_QUEUE_FLUSH_INTERVAL_MS = 1_000;
export const AUDIT_MIN_SIGNATURE_BYTES = 32;

export const AUDIT_SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS audit_schema (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	version INTEGER NOT NULL CHECK (version >= 1),
	created_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS audit_records (
	seq INTEGER PRIMARY KEY,
	prev_hash BLOB NOT NULL,
	hash BLOB NOT NULL,
	at TEXT NOT NULL,
	kind TEXT NOT NULL,
	thread TEXT,
	conversation TEXT,
	agent TEXT,
	project TEXT,
	request_id TEXT NOT NULL UNIQUE,
	entry_id TEXT,
	record TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS audit_records_kind_time ON audit_records(kind, julianday(at), seq);
CREATE INDEX IF NOT EXISTS audit_records_time ON audit_records(julianday(at), seq);
CREATE INDEX IF NOT EXISTS audit_records_thread ON audit_records(thread, seq);
CREATE INDEX IF NOT EXISTS audit_records_project_kind ON audit_records(project, kind, seq);
CREATE INDEX IF NOT EXISTS audit_records_action_entry ON audit_records(thread, entry_id) WHERE kind = 'action' AND entry_id IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS audit_records_no_update BEFORE UPDATE ON audit_records BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_records_no_delete BEFORE DELETE ON audit_records BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_records_no_replace BEFORE INSERT ON audit_records WHEN EXISTS(SELECT 1 FROM audit_records WHERE seq = NEW.seq OR request_id = NEW.request_id) BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TABLE IF NOT EXISTS audit_checkpoints (
	seq INTEGER PRIMARY KEY,
	hash BLOB NOT NULL,
	signed_at TEXT NOT NULL,
	signature BLOB NOT NULL,
	published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1))
) STRICT;
CREATE TABLE IF NOT EXISTS audit_segments (
	segment_id TEXT PRIMARY KEY,
	first_seq INTEGER NOT NULL CHECK (first_seq >= 1),
	last_seq INTEGER NOT NULL CHECK (last_seq >= first_seq),
	first_at_ms INTEGER,
	last_at_ms INTEGER,
	tip_hash BLOB NOT NULL,
	sealed_at TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('sealing', 'sealed', 'purged'))
) STRICT;
CREATE TABLE IF NOT EXISTS audit_cursor (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	pending_checkpoint_since_ms INTEGER,
	daemon_cursor_seq INTEGER NOT NULL DEFAULT 0 CHECK (daemon_cursor_seq >= 0),
	last_reconciled_at TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS audit_purge_log (
	seq INTEGER PRIMARY KEY REFERENCES audit_records(seq),
	before_date TEXT NOT NULL,
	segments_removed INTEGER NOT NULL CHECK (segments_removed >= 0),
	through_seq INTEGER NOT NULL CHECK (through_seq >= 0),
	through_hash BLOB NOT NULL,
	by_device TEXT NOT NULL,
	request_id TEXT NOT NULL UNIQUE,
	created_at TEXT NOT NULL
) STRICT;
`;

export type AuditErrorCode =
	| "invalid_input"
	| "invalid_range"
	| "locked"
	| "closed"
	| "corrupt"
	| "future_schema_version"
	| "request_conflict"
	| "signer_timeout"
	| "signer_failed"
	| "storage_failed"
	| "verification_failed"
	| "purge_conflict"
	| "host_mismatch";

export class AuditError extends Data.TaggedError("AuditError")<{
	readonly code: AuditErrorCode;
	readonly message: string;
	readonly seq?: number;
	readonly cause?: unknown;
}> {}

export class AuditFault extends Error {
	readonly seq: number;
	constructor(seq: number, message: string) {
		super(message);
		this.name = "AuditFault";
		this.seq = seq;
	}
}

export type AuditKind =
	| "action"
	| "approval"
	| "guard"
	| "rule"
	| "access"
	| "secret_use"
	| "spend"
	| "ingress"
	| "capability"
	| "halt"
	| "resume"
	| "cap"
	| "move"
	| "export"
	| "delete"
	| "diagnostics"
	| "update"
	| "checkpoint";

export type AuditOutcome =
	| "done"
	| "failed"
	| "unknown"
	| "denied_by_rule"
	| "asked"
	| "approved"
	| "declined";

export interface AuditContext {
	readonly at: string;
	readonly thread?: string;
	readonly conversation?: string;
	readonly agent?: string;
	readonly agentKind?: string;
	readonly project?: string;
	readonly run?: string;
}

export interface AuditComputerAction {
	readonly route: "computer";
	readonly scriptHash: string;
	readonly script: string;
	readonly truncated: boolean;
}

export interface AuditAction {
	readonly computer?: AuditComputerAction;
	readonly reversible?: "yes" | "with_effort" | "no";
	readonly route?: string;
	readonly tool: string;
	readonly class?: string;
	readonly unclassified?: boolean;
	readonly audience?: string;
	readonly principal?: string;
	readonly destination?: string;
	readonly amount?: number;
	readonly currency?: string;
	readonly argsDigest: string;
	readonly preview: string;
}

export type AuditProfileSettingField =
	| "label"
	| "planTier"
	| "maxConcurrentRuns"
	| "pacing"
	| "defaultProfile";

export interface AuditInference {
	readonly profileId: string;
	readonly deviceKeyId?: string;
	readonly textVersion?: number;
	readonly changedFields?: readonly AuditProfileSettingField[];
	readonly lessee?: string;
}

export interface AuditGuardAnswer {
	readonly interaction: string;
	readonly answer: "allow" | "pre-authorise" | "deny" | "lapsed";
	readonly source: "money" | "message" | "judge" | "unjudged" | "owner_rule";
	readonly by: string;
	readonly via: string;
	readonly at: number;
}

export interface AuditGuardVerdict {
	readonly asked: number;
	readonly regret: number;
	readonly scopeFit: number;
	readonly messageRegret?: number;
	readonly asWritten?: number;
	readonly ms: number;
}

export interface AuditGuard {
	readonly pattern: string;
	readonly path?: string;
	readonly verdict?: AuditGuardVerdict;
}

export interface AuditSpend {
	readonly state: "settled" | "failed" | "unknown";
	readonly merchant?: string;
	readonly what?: string;
	readonly amount?: { readonly minor: number; readonly currency: string };
	readonly instrument?: string;
	readonly authorisedBy?: string;
	readonly receiptDigest?: string;
}

export interface AuditCapabilityUndo {
	readonly method: "capability.skill.install";
	readonly params: {
		readonly source: string;
		readonly scope: "owner" | "project" | "role";
		readonly scopeRef?: string;
	};
}

export interface AuditPurge {
	readonly before: string;
	readonly segments: number;
	readonly throughSeq: number;
	readonly throughHash: string;
}

export interface AuditDraft extends AuditContext {
	readonly kind: AuditKind;
	readonly undo?: AuditCapabilityUndo;
	readonly spend?: AuditSpend;
	readonly update?: AuditUpdateAttempt;
	readonly guardAnswer?: AuditGuardAnswer;
	readonly guard?: AuditGuard;
	readonly inference?: AuditInference;
	readonly entry?: string;
	readonly action?: AuditAction;
	readonly cause?: { readonly originClass: string; readonly originPrincipal?: string };
	readonly outcome?: AuditOutcome;
	readonly rule?: string;
	readonly by?: { readonly kind: "owner_device" | "owner_channel" | "agent"; readonly id: string };
	readonly reason?: string;
	readonly hookError?: string;
	readonly effectKey?: string;
	readonly receipt?: {
		readonly digest: string;
		readonly amount?: { readonly minor: number; readonly currency: string };
	};
}

export interface AuditRecord extends AuditDraft {
	readonly purge?: AuditPurge;
	readonly requestId: string;
	readonly seq: number;
	readonly prevHash: string;
	readonly host: string;
}

export interface AuditInput {
	readonly requestId: string;
	readonly record: AuditDraft;
}

export interface AuditReceipt {
	readonly requestId: string;
	readonly seq: number;
	readonly duplicate: boolean;
	readonly conflict?: boolean;
}

export type AuditAfter = (
	tx: SqlTransaction,
	receipts: readonly AuditReceipt[],
) => Effect.Effect<void, unknown>;

export interface AuditTip {
	readonly seq: number;
	readonly hash: string;
}

export interface AuditSegment {
	readonly path: string;
	readonly first: number;
	readonly last: number;
}

export interface AuditSegmentBounds extends AuditSegment {
	readonly firstAtMs: number | null;
	readonly lastAtMs: number | null;
	readonly minRequestId: string | null;
	readonly maxRequestId: string | null;
	readonly actionThreads: ReadonlySet<string>;
}

export interface SignedAuditCheckpoint extends AuditTip {
	readonly host: string;
	readonly signature: string;
}

export type AuditSignatureVerifier = (
	point: SignedAuditCheckpoint,
	signal: AbortSignal,
) => Promise<boolean> | Effect.Effect<boolean, unknown>;

export interface AuditWitnesses {
	readonly host: string;
	readonly checkpoints: readonly SignedAuditCheckpoint[];
	readonly verify: AuditSignatureVerifier;
}

export interface AuditVerification {
	readonly ok: boolean;
	readonly seq: number;
	readonly hash: string;
	readonly witnessVerified: boolean;
	readonly purgeSignatureVerified?: boolean;
	readonly checkpointsVerified?: number;
	readonly firstInvalidSeq?: number;
	readonly reason?: string;
}

export interface AuditFilter {
	readonly rewindWindow?: {
		readonly conversation: number;
		readonly first: number;
		readonly last: number;
	};
	readonly thread?: string;
	readonly agent?: string;
	readonly project?: string;
	readonly rule?: string;
	readonly kind?: string;
	readonly since?: string;
	readonly fromSeq?: number;
	readonly limit?: number;
}

export interface AuditQueryResult {
	readonly records: readonly AuditRecord[];
	readonly nextSeq?: number;
}

export interface AuditPurgeResult {
	readonly segments: number;
	readonly throughSeq: number;
}

export interface AuditNotice {
	readonly kind: "damaged" | "unwritable" | "recovered" | "purge_anchor_ignored";
	readonly seq?: number;
	readonly reason?: string;
}

export interface AuditLedgerOptions {
	readonly home: string;
	readonly host: string;
	readonly sign: (
		point: { readonly host: string; readonly seq: number; readonly hash: string },
		signal: AbortSignal,
	) => Promise<Uint8Array> | Effect.Effect<Uint8Array, unknown>;
	readonly verifySignature?: AuditSignatureVerifier;
	readonly checkpointCommitted?: (point: SignedAuditCheckpoint) => void;
	readonly configure?: (connection: SqliteConnection) => Effect.Effect<void, unknown>;
	readonly notice?: (notice: AuditNotice) => void;
	readonly segmentBytes?: number;
	readonly checkpointIntervalMs?: number;
	readonly signerTimeoutMs?: number;
	readonly availableBytes?: () => bigint;
}

export interface SourceActionInput {
	readonly project?: string;
	readonly cause?: { readonly originClass: string; readonly originPrincipal?: string };
	readonly agent?: string;
	readonly guardAnswer?: AuditGuardAnswer;
	readonly entry: string;
	readonly conversation?: string;
	readonly run?: string;
	readonly effectKey?: string;
	readonly tool: string;
	readonly class?: string;
	readonly unclassified?: boolean;
	readonly argsDigest: string;
	readonly preview: {
		readonly title: string;
		readonly fields?: readonly { readonly label: string; readonly value: string }[];
		readonly payload?: {
			readonly kind: string;
			readonly body: string;
			readonly truncated: boolean;
		};
	};
	readonly outcome: string;
	readonly rule?: string;
	readonly guard?: unknown;
	readonly matches?: readonly string[];
	readonly hookError?: string;
	readonly receipt?: {
		readonly digest: string;
		readonly amount?: { readonly minor: number; readonly currency: string };
	};
	readonly descriptor?: {
		readonly reversible?: AuditAction["reversible"];
		readonly route?: string | null;
		readonly audience: string;
		readonly principal: string;
		readonly destination?: string;
		readonly amount?: {
			readonly minor: number;
			readonly currency: string;
			readonly known: boolean;
		};
	};
}

export interface DaemonUpdateAuditInput {
	readonly id: string;
	readonly phase: "staged" | "stopping" | "trial" | "committed" | "rolled_back";
	readonly fromVersion: string;
	readonly toVersion: string;
	readonly committedAt?: number;
}

export interface AuditQueueNotice {
	readonly kind: "audit_unwritable" | "audit_recovered" | "audit_watermark_persist_failed";
	readonly queued: number;
	readonly replayRequired: boolean;
	readonly cause?: unknown;
}

export interface AuditQueueOptions<T extends { readonly requestId: string } = AuditInput> {
	readonly writer: {
		readonly append: (inputs: readonly T[]) => Effect.Effect<unknown, unknown>;
		readonly availableBytes?: () => bigint;
	};
	readonly availableBytes?: () => bigint;
	readonly replay: Stream.Stream<readonly T[], unknown>;
	readonly notice: (event: AuditQueueNotice) => void;
	readonly onPoisonRecord?: (item: T, error: unknown) => T | undefined;
	readonly initialReplayWatermark?: {
		readonly replayRequired: boolean;
		readonly generation: number;
	};
	readonly persistReplayWatermark?: (state: {
		readonly replayRequired: boolean;
		readonly generation: number;
	}) => void;
	readonly maxRecords?: number;
	readonly maxBytes?: number;
	readonly batchSize?: number;
	readonly flushIntervalMs?: number;
}

export interface AuditQueueService<T extends { readonly requestId: string } = AuditInput> {
	readonly offer: (inputs: readonly T[]) => void;
	readonly flush: () => Effect.Effect<void, AuditError>;
	readonly recover: () => Effect.Effect<void, AuditError>;
	readonly queued: () => number;
	readonly queuedBytes: () => number;
	readonly replayRequired: () => boolean;
	readonly replayGeneration: () => number;
	readonly unwritable: () => boolean;
	readonly close: () => Effect.Effect<void, AuditError>;
}

export interface AuditLedgerService {
	readonly host: string;
	readonly home: string;
	readonly append: (
		inputs: readonly AuditInput[],
		after?: AuditAfter,
	) => Effect.Effect<readonly AuditReceipt[], AuditError>;
	readonly query: (filter?: AuditFilter) => Effect.Effect<AuditQueryResult, AuditError>;
	readonly records: (filter?: AuditFilter) => Effect.Effect<readonly AuditRecord[], AuditError>;
	readonly explain: (
		seq: number,
	) => Effect.Effect<
		{ readonly seq: number; readonly explanation: string } | undefined,
		AuditError
	>;
	readonly receipt: (requestId: string) => Effect.Effect<AuditReceipt | undefined, AuditError>;
	readonly checkpoints: (
		afterSeq: number,
		limit: number,
	) => Effect.Effect<{ readonly checkpoints: readonly SignedAuditCheckpoint[] }, AuditError>;
	readonly markCheckpointsPublished: (throughSeq: number) => Effect.Effect<void, AuditError>;
	readonly seal: () => Effect.Effect<void, AuditError>;
	readonly purge: (
		before: string,
		requestId: string,
		by: string,
	) => Effect.Effect<AuditPurgeResult, AuditError>;
	readonly verify: (witnesses?: AuditWitnesses) => Effect.Effect<AuditVerification, AuditError>;
	readonly latestActionEntry: (thread: string) => Effect.Effect<string | undefined, AuditError>;
	readonly reconnectCursor: (
		thread: string,
		daemonCursorEntry: string | undefined,
	) => Effect.Effect<string | undefined, AuditError>;
	readonly resumePendingCheckpoint: () => Effect.Effect<void, AuditError>;
	readonly availableBytes: () => bigint;
	readonly isCheckpointUnwritable: () => boolean;
	readonly isSealDeferred: () => boolean;
	readonly close: () => Effect.Effect<void, AuditError>;
}

export class AuditLedger extends Context.Service<AuditLedger, AuditLedgerService>()(
	"@hudson/telemetry/AuditLedger",
) {}

export interface AuditCheckpointDestination {
	readonly acknowledged: (
		host: string,
		signal: AbortSignal,
	) => Promise<number> | Effect.Effect<number, unknown>;
	readonly store: (
		host: string,
		points: readonly SignedAuditCheckpoint[],
		signal: AbortSignal,
	) => Promise<void> | Effect.Effect<void, unknown>;
}

export interface AuditSspCallRequest {
	readonly method: string;
	readonly params: unknown;
	readonly body: Uint8Array;
	readonly projectGrant?: unknown;
	readonly principal?: { readonly kind: string; readonly principalId: string };
}
