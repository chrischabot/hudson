import { dlopen, FFIType, type Pointer, read } from "bun:ffi";
import { Database } from "bun:sqlite";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	realpathSync,
} from "node:fs";
import { basename, dirname, join, parse as parsePath, resolve as resolvePath } from "node:path";
import { canonicalJson, type JsonValue, signedBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	derivedKey,
	p256Sign,
	p256Verify,
} from "@hudson/protocol/crypto";
import type { EffectBinding } from "@hudson/protocol/executive-effects";
import type {
	AccountId,
	HostId,
	InteractionId,
	OwnerRuleId,
	PreauthorisationId,
	ThreadId,
} from "@hudson/protocol/ids";
import { NonNegativeInt } from "@hudson/protocol/ids";
import { stored } from "@hudson/protocol/schema";
import type { DecideEffect } from "@hudson/shared/decisions";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { type AccessChangeInput, type AccessChangeOutcome, applyAccessChange } from "./access.ts";
import { computeActionDigest, screenMessageWordingEffect } from "./classify.ts";
import {
	derivePolicyEffectKey,
	EffectJournalError,
	type EffectReplay,
	ensureEffectSchema,
	makePolicyEffectService,
	type PolicyEffectService,
} from "./effect.ts";
import { type EffectCapability, executiveDescriptor, executiveFloor } from "./executive-floors.ts";
import {
	ensureGuardSchema,
	type GuardJudgeBackend,
	GuardJudgeError,
	type GuardJudgeService,
	type JudgeContext,
	type JudgePattern,
	judgeFallback,
	makeGuardJudge,
} from "./guard.ts";
import {
	appendBudgetAuditInTxSync,
	appendRuleAuditInTxSync,
	ensureHaltSchema,
	type HaltCommand,
	type HaltPrincipal,
	makePolicyHaltService,
	type PolicyHaltConfig,
	type PolicyHaltService,
} from "./halt.ts";
import {
	authoriseHireRequests,
	ensureHeldSchema,
	type HeldApprovalSource,
	type HeldCall,
	type HeldConfirmCard,
	HeldError,
	type HeldRecord,
	type HeldWaitResult,
	type HireGrantTerm,
	makePolicyHeldService,
	type PolicyHeldService,
	renderCancelledHoldResult,
	renderPolicyResult,
	verifyHeldRowInTx,
} from "./held.ts";
import { ownerNeededForRuleChange, type RuleMembership, validRuleDestinations } from "./rules.ts";
import {
	compilePolicySnapshot,
	evaluatePreflightFast,
	makePolicyPreflight,
	type PolicyPreflightService,
	type PolicySnapshot,
	type PreflightInput,
} from "./snapshot.ts";
import {
	budgetRequiresOwnerEntry,
	type CapChange,
	clearBudgetCrossingsInTxSync,
	ensureSpendSchema,
	makePolicySpendService,
	type Payment,
	type PaymentTerms,
	type PolicySpendService,
	paymentLabels,
	releaseSpendReservationInTxSync,
	replaceBudget,
	type SpendDecision,
	SpendError,
} from "./spend.ts";
import {
	type AccessContract,
	AccessContractSchema,
	type ActionRecord,
	type BeforeToolDecision,
	type Cap,
	defaultGuardSettings,
	type GuardPattern,
	type OwnerSettings,
	OwnerSettingsSchema,
	type PolicyAgentIdentity,
	type PolicyRule,
	PolicyRuleSchema,
	type PolicySnapshotData,
	type PolicyVerdict,
	type Preauthorisation,
	PreauthorisationSchema,
	type PreflightResult,
	type Preview,
	SHA256_HEX_RE,
	type ShellEnvironment,
} from "./types.ts";

const AUDIT_CHECKPOINT_DOMAIN = "hudson/audit-checkpoint/v1";

class PolicyServiceError extends Schema.TaggedError<PolicyServiceError>()("PolicyServiceError", {
	code: Schema.Literals([
		"owner_only",
		"not_authorised",
		"invalid",
		"busy",
		"conflict",
		"unavailable",
		"aborted",
		"storage_error",
	]),
	message: Schema.String,
}) {}

const AuditCheckpointSchema = stored({
	host: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	seq: NonNegativeInt,
	hash: Schema.String.pipe(Schema.check(Schema.isPattern(SHA256_HEX_RE))),
});

interface AuditCheckpoint {
	readonly host: HostId | string;
	readonly seq: number;
	readonly hash: string;
}

interface SignedAuditCheckpoint extends AuditCheckpoint {
	readonly signature: string;
}

export function signAuditCheckpoint(
	checkpoint: AuditCheckpoint,
	privateKey: Uint8Array,
): SignedAuditCheckpoint {
	const validated = Schema.decodeUnknownSync(AuditCheckpointSchema)(checkpoint);
	const sig = p256Sign(privateKey, signedBytes(AUDIT_CHECKPOINT_DOMAIN, validated), "raw");
	return {
		host: validated.host,
		seq: validated.seq,
		hash: validated.hash,
		signature: base64UrlEncode(sig),
	};
}

export function verifyAuditCheckpoint(
	point: SignedAuditCheckpoint,
	publicKey: Uint8Array,
): boolean {
	try {
		const validated = Schema.decodeUnknownSync(AuditCheckpointSchema)({
			host: point.host,
			seq: point.seq,
			hash: point.hash,
		});
		const sig = base64UrlDecode(point.signature);
		return p256Verify(publicKey, signedBytes(AUDIT_CHECKPOINT_DOMAIN, validated), sig, "raw");
	} catch {
		return false;
	}
}

const SERVICE_SQL_SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS policy_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	rev INTEGER NOT NULL,
	body TEXT NOT NULL,
	received_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS policy_access_state (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	contract_json TEXT NOT NULL,
	updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS policy_host_revision (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	rev INTEGER NOT NULL,
	changed_at TEXT
) STRICT;

INSERT OR IGNORE INTO policy_host_revision (id, rev, changed_at) VALUES (1, 0, NULL);

CREATE TABLE IF NOT EXISTS policy_owner_requests (
	request_id TEXT PRIMARY KEY NOT NULL,
	digest TEXT NOT NULL,
	result_json TEXT NOT NULL,
	created_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS policy_settings_distribution (
	delivery_key TEXT PRIMARY KEY NOT NULL,
	target_host TEXT NOT NULL,
	settings_rev INTEGER NOT NULL,
	payload_json TEXT NOT NULL,
	created_ms INTEGER NOT NULL,
	delivered_ms INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_policy_settings_dist_pending
	ON policy_settings_distribution (delivered_ms, created_ms);

CREATE TABLE IF NOT EXISTS policy_action_records (
	thread_id TEXT NOT NULL,
	entry_id TEXT NOT NULL,
	record_json TEXT NOT NULL,
	recorded_ms INTEGER NOT NULL,
	PRIMARY KEY (thread_id, entry_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_policy_action_records_thread
	ON policy_action_records (thread_id, recorded_ms ASC);

CREATE TABLE IF NOT EXISTS policy_audit_witnesses (
	host TEXT NOT NULL,
	seq INTEGER NOT NULL,
	hash TEXT NOT NULL,
	signature TEXT NOT NULL,
	PRIMARY KEY (host, seq, hash)
) STRICT, WITHOUT ROWID;
`;

function ensurePolicyServiceSchema(db: Database): void {
	db.exec(SERVICE_SQL_SCHEMA_V1);
	ensureGuardSchema(db);
	ensureEffectSchema(db);
	ensureSpendSchema(db);
	ensureHeldSchema(db);
	ensureHaltSchema(db);
}

interface PolicyDistributionEntry {
	readonly deliveryKey: string;
	readonly targetHost: string;
	readonly settingsRev: number;
	readonly settings: OwnerSettings;
	readonly createdMs: number;
}

interface PolicyRevisionEvent {
	readonly rev: number;
	readonly settingsRev: number;
	readonly reason: "settings" | "rule" | "preauth" | "cap" | "access" | "halt" | "recovery";
}

type SettingsRecoveryOutcome =
	| {
			readonly kind: "already_present" | "no_peer" | "no_copy" | "unavailable" | "conflict";
	  }
	| {
			readonly kind: "recovered" | "would_recover";
			readonly settingsRev: number;
			readonly source: string;
	  };

interface CheckpointEvalInput extends PreflightInput {
	readonly threadId: string;
	readonly agentId: string;
	readonly conversationId: number;
	readonly taskId: number;
	readonly toolCallId: string;
	readonly runId?: string;
	readonly runStartedAt?: number;
	readonly staff?: string;
	readonly chief?: string;
	readonly replay?: EffectReplay;
	readonly preview?: Preview;
	readonly judgeEntries?: JudgeContext["entries"];
	readonly judgeTask?: JudgeContext["task"];
	readonly judgeEnvironment?: JudgeContext["environment"];
	readonly wait?: boolean;
	readonly signal?: AbortSignal;
	readonly onNotify?: (rule: PolicyRule) => Effect.Effect<void, never>;
	readonly onWorkspaceCheckpoint?: () => Effect.Effect<void, never>;
}

type CheckpointEvalOutcome = {
	readonly decision: BeforeToolDecision;
	readonly snapshotRev: number;
	readonly path: string;
	readonly heldRecord?: HeldRecord;
	readonly waitResult?: HeldWaitResult;
	readonly approvalSource?: HeldApprovalSource;
	readonly spendAuthorisedBy?: string;
};

interface PolicyServiceConfig {
	readonly dbPath?: string;
	readonly db?: Database;
	readonly account?: AccountId | "local";
	readonly localHost?: HostId | string;
	readonly enrolledHosts?: () => readonly string[];
	readonly interfaceLanguages?: readonly string[];
	readonly initialAgent?: PolicyAgentIdentity;
	readonly initialAccess?: AccessContract;
	readonly initialSettings?: OwnerSettings;
	readonly guardBackend?: GuardJudgeBackend;
	readonly decide?: DecideEffect<unknown, never>;
	readonly haltConfig?: Omit<PolicyHaltConfig, "db">;
	readonly defaultHoldExpiryMs?: number;
}

export interface PolicyServiceApi {
	readonly evaluateExecutive: (
		binding: EffectBinding,
		cap: EffectCapability | undefined,
	) => Effect.Effect<
		CheckpointEvalOutcome & { readonly paymentEffectKey?: string },
		PolicyServiceError
	>;
	readonly preflight: PolicyPreflightService;
	readonly guard: GuardJudgeService;
	readonly held: PolicyHeldService;
	readonly spend: PolicySpendService;
	readonly effect: PolicyEffectService;
	readonly halt: PolicyHaltService;
	readonly revisionPubSub: PubSub.PubSub<PolicyRevisionEvent>;
	readonly getSettings: Effect.Effect<OwnerSettings, PolicyServiceError>;
	readonly putSettings: (
		settings: OwnerSettings,
		requestId?: string,
	) => Effect.Effect<
		{ readonly applied: boolean; readonly rev: number; readonly snapshot: PolicySnapshot },
		PolicyServiceError
	>;
	readonly setRule: (params: {
		readonly rule: PolicyRule;
		readonly requestId: string;
		readonly actor: string;
		readonly agent?: string;
		readonly ownerStarted?: boolean;
		readonly membership?: RuleMembership;
	}) => Effect.Effect<
		{ readonly rev: number; readonly snapshot: PolicySnapshot },
		PolicyServiceError
	>;
	readonly removeRule: (params: {
		readonly id: OwnerRuleId;
		readonly requestId: string;
		readonly actor: string;
		readonly agent?: string;
		readonly ownerStarted?: boolean;
		readonly membership?: RuleMembership;
	}) => Effect.Effect<
		{ readonly rev: number; readonly snapshot: PolicySnapshot },
		PolicyServiceError
	>;
	readonly setPreauth: (params: {
		readonly preauth: Preauthorisation;
		readonly requestId: string;
	}) => Effect.Effect<
		{ readonly rev: number; readonly snapshot: PolicySnapshot },
		PolicyServiceError
	>;
	readonly removePreauth: (params: {
		readonly id: PreauthorisationId;
		readonly requestId: string;
	}) => Effect.Effect<
		{ readonly rev: number; readonly snapshot: PolicySnapshot },
		PolicyServiceError
	>;
	readonly authoriseHireNotice: (params: {
		readonly terms: readonly HireGrantTerm[];
		readonly requestId: string;
	}) => Effect.Effect<
		{ readonly rev: number; readonly added: number; readonly snapshot: PolicySnapshot },
		PolicyServiceError
	>;
	readonly setCap: (params: {
		readonly change: CapChange;
		readonly requestId: string;
		readonly ownerStarted?: boolean;
		readonly actor?: {
			readonly kind: "owner_device" | "owner_channel" | "agent";
			readonly id: string;
		};
	}) => Effect.Effect<
		{ readonly rev: number; readonly snapshot: PolicySnapshot },
		PolicyServiceError
	>;
	readonly setAccess: (
		change: AccessChangeInput & { readonly requestId?: string },
	) => Effect.Effect<AccessChangeOutcome, PolicyServiceError>;
	readonly applyHalt: (
		command: HaltCommand,
		requestId: string,
		principal: HaltPrincipal,
	) => Effect.Effect<{ readonly applied: boolean; readonly rev: number }, PolicyServiceError>;
	readonly evaluateCheckpoint: (
		input: CheckpointEvalInput,
	) => Effect.Effect<CheckpointEvalOutcome, PolicyServiceError>;
	readonly recordActivity: (
		threadId: string,
		records: readonly ActionRecord[],
	) => Effect.Effect<number, PolicyServiceError>;
	readonly listActivity: (
		threadId: string,
	) => Effect.Effect<
		readonly (ActionRecord & { readonly recordedMs: number })[],
		PolicyServiceError
	>;
	readonly listPendingDistribution: () => Effect.Effect<
		readonly PolicyDistributionEntry[],
		PolicyServiceError
	>;
	readonly markDistributionDelivered: (
		deliveryKey: string,
	) => Effect.Effect<void, PolicyServiceError>;
	readonly queueCurrentSettings: () => Effect.Effect<void, PolicyServiceError>;
	readonly recoverLostSettings: (params: {
		readonly peers: readonly string[];
		readonly readCopy: (
			host: string,
		) => Effect.Effect<Option.Option<OwnerSettings>, PolicyServiceError>;
		readonly mode?: "observe_only" | "adopt";
	}) => Effect.Effect<SettingsRecoveryOutcome, PolicyServiceError>;
	readonly storeAuditWitness: (
		point: SignedAuditCheckpoint,
		publicKey: Uint8Array,
	) => Effect.Effect<void, PolicyServiceError>;
	readonly listAuditWitnesses: (
		host: string,
	) => Effect.Effect<readonly SignedAuditCheckpoint[], PolicyServiceError>;
	readonly acknowledgedAuditSeq: (host: string) => Effect.Effect<number, PolicyServiceError>;
	readonly dispose: Effect.Effect<void>;
}

const ACTIVE_DB_WRITER_PATHS = new Set<string>();

interface WriterLockHandle {
	readonly resolvedPath: string;
	readonly lockPath: string;
	readonly fd: number;
}

const FLOCK_EX = 2;
const FLOCK_NB = 4;
const FLOCK_UN = 8;
const ERRNO_EINTR = 4;

interface NativeFlockLib {
	readonly flock: (fd: number, operation: number) => number;
	readonly errno: () => number;
	readonly wouldBlock: ReadonlySet<number>;
}

const LINUX_FLOCK_LIB_CANDIDATES = [
	"libc.so.6",
	"libc.musl-aarch64.so.1",
	"libc.musl-x86_64.so.1",
	"libc.so",
] as const;

let cachedFlockLib: NativeFlockLib | undefined;

function loadNativeFlock(): NativeFlockLib {
	if (cachedFlockLib !== undefined) return cachedFlockLib;
	if (process.platform === "darwin") {
		const lib = dlopen("libSystem.B.dylib", {
			flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			__error: { args: [], returns: FFIType.ptr },
		});
		cachedFlockLib = {
			flock: (fd, operation) => lib.symbols.flock(fd, operation),
			errno: () => {
				const ptr = lib.symbols.__error();
				return ptr === null ? 0 : read.i32(ptr as Pointer, 0);
			},
			wouldBlock: new Set([35]),
		};
		return cachedFlockLib;
	}
	if (process.platform === "linux") {
		let lastError: unknown;
		for (const candidate of LINUX_FLOCK_LIB_CANDIDATES) {
			try {
				const lib = dlopen(candidate, {
					flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
					__errno_location: { args: [], returns: FFIType.ptr },
				});
				cachedFlockLib = {
					flock: (fd, operation) => lib.symbols.flock(fd, operation),
					errno: () => {
						const ptr = lib.symbols.__errno_location();
						return ptr === null ? 0 : read.i32(ptr as Pointer, 0);
					},
					wouldBlock: new Set([11]),
				};
				return cachedFlockLib;
			} catch (error) {
				lastError = error;
			}
		}
		throw new PolicyServiceError({
			code: "storage_error",
			message: `Failed to load Linux libc for flock (${LINUX_FLOCK_LIB_CANDIDATES.join(", ")}): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
		});
	}
	throw new PolicyServiceError({
		code: "storage_error",
		message: `Unsupported platform for advisory flock: ${process.platform}`,
	});
}

const DARWIN_SYSTEM_SYMLINKS = new Set(["/tmp", "/var", "/etc"]);
const DIRECTORY_OPEN_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function isMemoryDbPath(dbPath: string): boolean {
	return dbPath === ":memory:" || dbPath.startsWith("file::memory:");
}

function isErrnoCode(error: unknown, code: string): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { readonly code?: unknown }).code === code
	);
}

function assertNoSymlinkChainSync(targetPath: string): void {
	const absolute = resolvePath(targetPath);
	const rootDir = parsePath(absolute).root;
	let current = absolute;
	for (;;) {
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(current);
		} catch (error) {
			if (isErrnoCode(error, "ENOENT") && current === absolute) {
				const parent = dirname(current);
				if (parent === current) break;
				current = parent;
				continue;
			}
			throw new PolicyServiceError({
				code: "storage_error",
				message: `Failed to inspect path component ${current}: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
		if (stat.isSymbolicLink()) {
			// workaround(macos-system-symlinks): macOS aliases /tmp, /var, and /etc to /private/* at the root; allow only those exact OS root aliases.
			const allowedDarwinRootAlias =
				process.platform === "darwin" && DARWIN_SYSTEM_SYMLINKS.has(current);
			if (!allowedDarwinRootAlias) {
				throw new PolicyServiceError({
					code: "storage_error",
					message: `Symbolic link rejected in private policy path chain: ${current}`,
				});
			}
		}
		if (current === rootDir) break;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
}

function ensurePrivateParentDirSync(dirPath: string): string {
	const absolute = resolvePath(dirPath);
	const missing: string[] = [];
	let cursor = absolute;
	const rootDir = parsePath(absolute).root;
	while (cursor !== rootDir) {
		const existing = lstatSync(cursor, { throwIfNoEntry: false });
		if (existing !== undefined) break;
		missing.push(cursor);
		const parent = dirname(cursor);
		if (parent === cursor) break;
		cursor = parent;
	}
	assertNoSymlinkChainSync(cursor);
	for (let i = missing.length - 1; i >= 0; i--) {
		const segment = missing[i];
		if (segment === undefined) continue;
		try {
			mkdirSync(segment, { mode: 0o700 });
			chmodSync(segment, 0o700);
		} catch (error) {
			if (!isErrnoCode(error, "EEXIST")) {
				throw new PolicyServiceError({
					code: "storage_error",
					message: `Failed to create private policy directory ${segment}: ${error instanceof Error ? error.message : String(error)}`,
				});
			}
		}
	}
	assertNoSymlinkChainSync(absolute);
	let fd: number;
	try {
		fd = openSync(absolute, DIRECTORY_OPEN_FLAGS);
	} catch (error) {
		throw new PolicyServiceError({
			code: "storage_error",
			message: `Failed to open private policy directory ${absolute}: ${error instanceof Error ? error.message : String(error)}`,
		});
	}
	try {
		const stat = fstatSync(fd, { bigint: true });
		if (!stat.isDirectory()) {
			throw new PolicyServiceError({
				code: "storage_error",
				message: `Expected directory at ${absolute}`,
			});
		}
		const expectedUid = process.getuid?.();
		if (expectedUid !== undefined && Number(stat.uid) !== expectedUid) {
			throw new PolicyServiceError({
				code: "storage_error",
				message: `Unexpected owner uid ${String(stat.uid)} on policy directory ${absolute}`,
			});
		}
		const actualMode = Number(stat.mode) & 0o7777;
		if (actualMode !== 0o700) {
			throw new PolicyServiceError({
				code: "storage_error",
				message: `Refusing to use non-private policy directory ${absolute} with mode 0${actualMode.toString(8)}; expected 0700`,
			});
		}
		const canonicalPath = realpathSync(absolute);
		const canonicalStat = lstatSync(canonicalPath, { bigint: true });
		if (canonicalStat.dev !== stat.dev || canonicalStat.ino !== stat.ino) {
			throw new PolicyServiceError({
				code: "storage_error",
				message: `Policy directory inode changed during verification at ${absolute}`,
			});
		}
		return canonicalPath;
	} finally {
		closeSync(fd);
	}
}

function assertPrivateDbFileIfPresentSync(filePath: string, allowRepairNew: boolean): void {
	const stat = lstatSync(filePath, { throwIfNoEntry: false });
	if (stat === undefined) return;
	if (stat.isSymbolicLink()) {
		throw new PolicyServiceError({
			code: "storage_error",
			message: `Refusing to open symbolic link policy SQLite file: ${filePath}`,
		});
	}
	if (!stat.isFile()) {
		throw new PolicyServiceError({
			code: "storage_error",
			message: `Expected regular policy SQLite file at ${filePath}`,
		});
	}
	const expectedUid = process.getuid?.();
	if (expectedUid !== undefined && stat.uid !== expectedUid) {
		throw new PolicyServiceError({
			code: "storage_error",
			message: `Unexpected owner uid ${stat.uid} on policy SQLite file ${filePath}`,
		});
	}
	const actualMode = stat.mode & 0o7777;
	if (actualMode !== 0o600) {
		if (!allowRepairNew) {
			throw new PolicyServiceError({
				code: "storage_error",
				message: `Refusing to open policy SQLite file ${filePath} with insecure mode 0${actualMode.toString(8)}; expected 0600`,
			});
		}
		chmodSync(filePath, 0o600);
		const verifiedMode = lstatSync(filePath).mode & 0o7777;
		if (verifiedMode !== 0o600) {
			throw new PolicyServiceError({
				code: "storage_error",
				message: `Newly created policy SQLite file ${filePath} has mode 0${verifiedMode.toString(8)}; expected 0600`,
			});
		}
	}
}

function acquireDbWriterLock(resolvedPath: string): WriterLockHandle | undefined {
	if (isMemoryDbPath(resolvedPath)) return undefined;
	if (ACTIVE_DB_WRITER_PATHS.has(resolvedPath)) {
		throw new PolicyServiceError({
			code: "busy",
			message: `Policy database ${resolvedPath} is already open by another writer in this process.`,
		});
	}
	const lockPath = `${resolvedPath}.writer.lock`;
	const native = loadNativeFlock();
	let fd: number;
	try {
		fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
	} catch (error) {
		throw new PolicyServiceError({
			code: "storage_error",
			message: error instanceof Error ? error.message : String(error),
		});
	}
	for (;;) {
		const rc = native.flock(fd, FLOCK_EX | FLOCK_NB);
		if (rc === 0) break;
		const err = native.errno();
		if (err === ERRNO_EINTR) continue;
		try {
			closeSync(fd);
		} catch {}
		if (native.wouldBlock.has(err)) {
			throw new PolicyServiceError({
				code: "busy",
				message: `Policy database ${resolvedPath} is locked by another active writer.`,
			});
		}
		throw new PolicyServiceError({
			code: "storage_error",
			message: `Failed to acquire advisory flock on ${lockPath} (errno ${err}).`,
		});
	}
	ACTIVE_DB_WRITER_PATHS.add(resolvedPath);
	return { resolvedPath, lockPath, fd };
}

function releaseDbWriterLock(handle: WriterLockHandle | undefined): void {
	if (handle === undefined) return;
	ACTIVE_DB_WRITER_PATHS.delete(handle.resolvedPath);
	// invariant(H7): unlock and close fd without unlinking the lock file so concurrent openers flock the same inode
	try {
		loadNativeFlock().flock(handle.fd, FLOCK_UN | FLOCK_NB);
	} catch {}
	try {
		closeSync(handle.fd);
	} catch {}
}

function configureSqlitePragmas(db: Database): void {
	db.exec("PRAGMA busy_timeout = 5000;");
	db.exec("PRAGMA foreign_keys = ON;");
	db.exec("PRAGMA journal_mode = WAL;");
	db.exec("PRAGMA synchronous = FULL;");
}

function defaultAgentIdentity(): PolicyAgentIdentity {
	return {
		id: "agent_local",
		kind: "thread",
	};
}

function defaultAccessContract(): AccessContract {
	return {
		setting: { level: "workspace" },
		selfChange: "allow",
		absent: [],
		source: "default",
		entireHost: false,
		enforcement: "managed",
	};
}

function buildSnapshotData(params: {
	readonly hostRev: number;
	readonly settings: OwnerSettings;
	readonly agent: PolicyAgentIdentity;
	readonly access: AccessContract;
}): PolicySnapshotData {
	return {
		rev: params.hostRev,
		agent: params.agent,
		rules: params.settings.rules,
		preauths: params.settings.preauths,
		guard: {
			...params.settings.guard,
			localGroups: true,
		},
		access: {
			setting: params.access.setting,
			selfChange: params.access.selfChange,
			absent: params.access.absent,
			source: params.access.source,
			entireHost: params.access.entireHost,
			enforcement: params.access.enforcement,
			...(params.access.binding !== undefined ? { binding: params.access.binding } : {}),
		},
		sandbox: null,
		attached: true,
		...(params.settings.accountHalt !== undefined
			? { accountHalt: params.settings.accountHalt }
			: {}),
	};
}

function fallbackJudgeEnvironment(
	access: PolicySnapshot["access"],
	shell?: ShellEnvironment,
): JudgeContext["environment"] {
	return {
		host: shell?.host ?? "owner",
		access: shell?.access ?? access.setting.level,
		workKind: "general",
		workspace: shell?.workspace ?? "/",
		checkpoint: false,
	};
}

function mapPolicyError(
	error: unknown,
	fallback: PolicyServiceError["code"] = "storage_error",
): PolicyServiceError {
	if (error instanceof PolicyServiceError) return error;
	const msg = error instanceof Error ? error.message : String(error);
	if (/SQLITE_BUSY|database is locked/iu.test(msg)) {
		return new PolicyServiceError({ code: "busy", message: msg });
	}
	return new PolicyServiceError({ code: fallback, message: msg });
}

function buildCheckpointPayment(
	input: CheckpointEvalInput,
	pre: PreflightResult,
	snapshot: PolicySnapshot,
	digest: string,
): Payment | undefined {
	const isPaymentAction =
		pre.requiresSpendLedger === true ||
		pre.patterns.includes("pay") ||
		pre.patterns.includes("pay.api") ||
		(pre.patterns.includes("web.submit") && input.facts?.page === "checkout");
	if (!isPaymentAction) return undefined;
	const descriptor = pre.classified.kind === "described" ? pre.classified.descriptor : undefined;
	const merchant = descriptor?.destination ?? input.payment?.merchant;
	const rawAmount = descriptor?.amount ?? input.payment?.amount;
	const amount =
		rawAmount?.known === true
			? { minor: rawAmount.minor, currency: rawAmount.currency }
			: undefined;
	const staff = input.staff ?? (snapshot.agent.kind === "staff" ? snapshot.agent.id : undefined);
	const chief = input.chief ?? (snapshot.agent.kind === "chief" ? snapshot.agent.id : undefined);
	return {
		effectKey: derivePolicyEffectKey(input.threadId, String(input.taskId), digest),
		thread: input.threadId,
		agent: input.agentId,
		...(input.ctx?.project !== undefined ? { project: input.ctx.project } : {}),
		...(snapshot.agent.role !== undefined ? { role: snapshot.agent.role } : {}),
		...(staff !== undefined ? { staff } : {}),
		...(chief !== undefined ? { chief } : {}),
		...(merchant !== undefined ? { merchant } : {}),
		...(descriptor?.what !== undefined ? { what: descriptor.what } : {}),
		...(amount !== undefined ? { amount } : {}),
		...(descriptor?.instrument !== undefined ? { instrument: descriptor.instrument } : {}),
		...(input.runId !== undefined ? { runId: input.runId } : {}),
		...(input.runStartedAt !== undefined ? { runStartedAt: input.runStartedAt } : {}),
	};
}

function toPaymentTerms(payment: Payment | undefined): PaymentTerms | undefined {
	if (payment === undefined) return undefined;
	return {
		...(payment.merchant !== undefined ? { merchant: payment.merchant } : {}),
		...(payment.amount !== undefined ? { amount: payment.amount } : { unknownAmount: true }),
		...(payment.what !== undefined ? { what: payment.what } : {}),
		...(payment.instrument !== undefined ? { instrument: payment.instrument } : {}),
	};
}

type StopDecision = Extract<BeforeToolDecision, { readonly action: "stop" }>;

function unavailableStop(message: string): StopDecision {
	return { action: "stop", unavailable: true, message };
}

function haltStopMessage(
	accountHalt: PolicySnapshot["accountHalt"],
	wakeHalt: Option.Option<"user" | "host_paused">,
): string | undefined {
	if (accountHalt?.set) return accountHalt.reason ?? "Account is halted by the owner.";
	if (Option.isNone(wakeHalt)) return undefined;
	return wakeHalt.value === "host_paused"
		? "Host is paused by the owner."
		: "Execution is paused by the owner.";
}

function verdictStop(verdict: PolicyVerdict):
	| {
			readonly decision: StopDecision;
			readonly path: "never" | "rule" | "unavailable";
			readonly match?: string;
	  }
	| undefined {
	if (verdict.kind === "unavailable") {
		return { decision: unavailableStop(verdict.reason), path: "unavailable" };
	}
	if (verdict.kind !== "deny") return undefined;
	if (verdict.code === "guard_never") {
		const rule = verdict.never?.code ?? "guard_never";
		return {
			decision: {
				action: "stop",
				ok: false,
				code: "guard_never",
				rule,
				message:
					renderPolicyResult({ code: "guard_never", rule }).output[0]?.text ?? verdict.reason,
				hint: "Owner can run it directly.",
			},
			path: "never",
			match: rule,
		};
	}
	const rule = verdict.rule;
	return {
		decision: {
			action: "stop",
			ok: false,
			code: "owner_rule",
			...(rule !== undefined ? { rule: rule.id } : {}),
			message:
				(rule !== undefined
					? renderPolicyResult({ code: "owner_rule", rule }).output[0]?.text
					: undefined) ?? verdict.reason,
			hint: "The owner can remove this rule in settings or by saying so.",
		},
		path: "rule",
		match: "owner_rule",
	};
}

function askHold(verdict: Extract<PolicyVerdict, { readonly kind: "ask" }>): {
	readonly why: HeldConfirmCard["why"];
	readonly reason: string;
} {
	switch (verdict.reason) {
		case "owner_rule":
			return {
				why: "owner_rule",
				reason: verdict.rule?.statement ?? "owner rule requires confirmation",
			};
		case "email":
			return { why: "email", reason: "email not pre-authorised" };
		case "new_contact":
			return { why: "new_contact", reason: "new person" };
		case "wrong_quote":
			return { why: "payment", reason: "checkout total differs from quote" };
		case "unknown_amount":
			return { why: "payment", reason: "payment amount unavailable" };
		default:
			return { why: "payment", reason: "payment not pre-authorised" };
	}
}

function settledHoldStop(
	record: HeldRecord,
	status: "denied" | "expired" | "cancelled",
	note: string | undefined,
): StopDecision {
	if (status === "cancelled") {
		return unavailableStop(
			renderCancelledHoldResult(record.id, note).output[0]?.text ?? "Held call was cancelled.",
		);
	}
	const code = status === "expired" ? "approval_expired" : "approval_declined";
	return {
		action: "stop",
		ok: false,
		code,
		message:
			renderPolicyResult({
				code,
				confirmation: record.id,
				...(note !== undefined ? { note } : {}),
			}).output[0]?.text ?? "Owner declined the held action.",
		hint: "Carry on with other work.",
	};
}

const storageError = (error: { readonly message: string }) =>
	new PolicyServiceError({ code: "storage_error", message: error.message });

const budgetPausedMessage = (capId: string) =>
	`This payment is paused by spending budget cap ${capId}.`;

const SPEND_UNCHECKED_CODES: ReadonlySet<string> = new Set([
	"invalid_budget",
	"invalid_window",
	"invalid_amount",
	"invalid_currency",
]);

export function makePolicyService(
	config: PolicyServiceConfig = {},
): Effect.Effect<PolicyServiceApi, PolicyServiceError> {
	return Effect.gen(function* () {
		const ownsDb = config.db === undefined;
		const dbPath = config.dbPath ?? ":memory:";
		let writerLock: WriterLockHandle | undefined;
		let openedDb: Database | undefined;

		const cleanupOnInitFailure = () => {
			if (ownsDb && openedDb !== undefined) {
				try {
					openedDb.close();
				} catch {}
			}
			releaseDbWriterLock(writerLock);
		};

		const db = yield* Effect.try({
			try: () => {
				if (!ownsDb) {
					const handle = config.db as Database;
					openedDb = handle;
					ensurePolicyServiceSchema(handle);
					return handle;
				}
				if (isMemoryDbPath(dbPath)) {
					const handle = new Database(dbPath, { create: true });
					openedDb = handle;
					configureSqlitePragmas(handle);
					ensurePolicyServiceSchema(handle);
					return handle;
				}
				const canonicalParent = ensurePrivateParentDirSync(dirname(dbPath));
				const canonicalFile = join(canonicalParent, basename(resolvePath(dbPath)));
				writerLock = acquireDbWriterLock(canonicalFile);
				const companionPaths = [
					canonicalFile,
					`${canonicalFile}-wal`,
					`${canonicalFile}-shm`,
					`${canonicalFile}-journal`,
				] as const;
				const existedBefore = new Set<string>();
				for (const companion of companionPaths) {
					if (lstatSync(companion, { throwIfNoEntry: false }) !== undefined) {
						existedBefore.add(companion);
						assertPrivateDbFileIfPresentSync(companion, false);
					}
				}
				if (!existedBefore.has(canonicalFile)) {
					// invariant(01-effect-v4-core-layers-protocol-store §Store): pre-create new SQLite database files atomically at mode 0600 via O_CREAT|O_EXCL before opening in SQLite; treat EEXIST as a concurrent opener race without unlinking.
					try {
						const createdFd = openSync(
							canonicalFile,
							constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
							0o600,
						);
						closeSync(createdFd);
					} catch (createErr) {
						if (isErrnoCode(createErr, "EEXIST")) {
							existedBefore.add(canonicalFile);
							assertPrivateDbFileIfPresentSync(canonicalFile, false);
						} else {
							throw createErr;
						}
					}
				}
				assertPrivateDbFileIfPresentSync(canonicalFile, false);
				const handle = new Database(canonicalFile, { create: false });
				openedDb = handle;
				assertPrivateDbFileIfPresentSync(canonicalFile, false);
				configureSqlitePragmas(handle);
				ensurePolicyServiceSchema(handle);
				for (const companion of companionPaths) {
					const allowRepair = companion !== canonicalFile && !existedBefore.has(companion);
					assertPrivateDbFileIfPresentSync(companion, allowRepair);
				}
				return handle;
			},
			catch: (error) => {
				cleanupOnInitFailure();
				return mapPolicyError(error);
			},
		});

		const nowMs = yield* Clock.currentTimeMillis;
		const nowIso = new Date(nowMs).toISOString();
		const account: AccountId | "local" = config.account ?? "local";
		const languages = config.interfaceLanguages ?? ["en"];
		const enrolledHosts = config.enrolledHosts ?? (() => []);
		const localHost = config.localHost ?? "host_local";
		const currentAgent: PolicyAgentIdentity = config.initialAgent ?? defaultAgentIdentity();
		const mutationSem = yield* Semaphore.make(1);

		const makeDefaultSettings = (atIso: string): OwnerSettings => ({
			v: 1,
			account,
			rev: 0,
			at: atIso,
			rules: [],
			preauths: [],
			caps: [],
			guard: defaultGuardSettings(languages),
		});

		const readStoredAccessSync = (): AccessContract | undefined => {
			const row = db
				.query<{ contract_json: string }, []>(
					"SELECT contract_json FROM policy_access_state WHERE id = 1",
				)
				.get();
			if (!row) return undefined;
			return Schema.decodeUnknownSync(AccessContractSchema)(
				JSON.parse(row.contract_json),
			) as AccessContract;
		};

		let currentAccess: AccessContract = yield* Effect.try({
			try: () => readStoredAccessSync() ?? config.initialAccess ?? defaultAccessContract(),
			catch: (error) => {
				cleanupOnInitFailure();
				return mapPolicyError(error);
			},
		});

		const readStoredStateSync = (): {
			readonly hostRev: number;
			readonly settings: OwnerSettings | undefined;
		} => {
			const row = db
				.query<{ rev: number; body: string | null }, []>(
					"SELECT h.rev, s.body FROM policy_host_revision h LEFT JOIN policy_settings s ON s.id = h.id WHERE h.id = 1",
				)
				.get();
			const hostRev = row?.rev ?? 0;
			const settings =
				row?.body !== null && row?.body !== undefined
					? (JSON.parse(row.body) as OwnerSettings)
					: undefined;
			return { hostRev, settings };
		};

		const projectAccountHaltSync = (
			targetDb: Database,
			previousSettings: OwnerSettings | undefined,
			nextSettings: OwnerSettings,
		): void => {
			// invariant(L2-B2): project accountHalt only when previous or next settings has an active account halt
			if (previousSettings?.accountHalt?.set !== true && nextSettings.accountHalt?.set !== true) {
				return;
			}
			if (nextSettings.accountHalt?.set === true) {
				targetDb
					.query(
						"INSERT INTO policy_halts (scope, target, set_by, set_at, reason, cascade_of) VALUES ('account', ?, 'account_settings', ?, ?, NULL) ON CONFLICT(scope, target) DO UPDATE SET set_by = excluded.set_by, set_at = excluded.set_at, reason = excluded.reason",
					)
					.run(
						String(nextSettings.account),
						nextSettings.accountHalt.at,
						nextSettings.accountHalt.reason ?? null,
					);
			} else {
				targetDb
					.query("DELETE FROM policy_halts WHERE scope = 'account' AND target = ?")
					.run(String(nextSettings.account));
			}
		};

		const queueDistributionSync = (
			targetDb: Database,
			next: OwnerSettings,
			receivedAt: string,
			distributionKey: string,
		): void => {
			const createdMs = Date.parse(receivedAt) || 0;
			for (const host of new Set(enrolledHosts())) {
				if (host === localHost) continue;
				const queued = targetDb
					.query<{ found: number }, [string, number]>(
						"SELECT 1 AS found FROM policy_settings_distribution WHERE target_host = ? AND settings_rev >= ? LIMIT 1",
					)
					.get(host, next.rev);
				if (queued) continue;
				const key = derivedKey("hudson/policy-dist/v1", distributionKey, host, String(next.rev));
				targetDb
					.query(
						"INSERT OR IGNORE INTO policy_settings_distribution (delivery_key, target_host, settings_rev, payload_json, created_ms, delivered_ms) VALUES (?, ?, ?, ?, ?, NULL)",
					)
					.run(key, host, next.rev, canonicalJson(next), createdMs);
			}
		};

		const validateSettingsAndCompileSync = (
			candidate: OwnerSettings,
			hostRev: number,
			access: AccessContract,
		): OwnerSettings => {
			let validated: OwnerSettings;
			try {
				validated = Schema.decodeUnknownSync(OwnerSettingsSchema)(candidate) as OwnerSettings;
			} catch (error) {
				throw new PolicyServiceError({
					code: "invalid",
					message: error instanceof Error ? error.message : String(error),
				});
			}
			try {
				compilePolicySnapshot(
					buildSnapshotData({
						hostRev,
						settings: validated,
						agent: currentAgent,
						access,
					}),
				);
			} catch (error) {
				throw new PolicyServiceError({
					code: "invalid",
					message: error instanceof Error ? error.message : String(error),
				});
			}
			return validated;
		};

		const checkOwnerRequestSync = <T>(
			requestId: string,
			digest: string,
		): { readonly hit: true; readonly result: T } | { readonly hit: false } => {
			const row = db
				.query<{ digest: string; result_json: string }, [string]>(
					"SELECT digest, result_json FROM policy_owner_requests WHERE request_id = ?",
				)
				.get(requestId);
			if (row === null) return { hit: false };
			if (row.digest !== digest) {
				throw new PolicyServiceError({
					code: "conflict",
					message: `Request ${requestId} was already used with different parameters.`,
				});
			}
			return { hit: true, result: JSON.parse(row.result_json) as T };
		};

		const recordOwnerRequestSync = (
			requestId: string,
			digest: string,
			result: unknown,
			createdMs: number,
		): void => {
			db.query(
				"INSERT INTO policy_owner_requests (request_id, digest, result_json, created_ms) VALUES (?, ?, ?, ?)",
			).run(requestId, digest, canonicalJson(result), createdMs);
		};

		const writeSettingsInCurrentTxSync = (
			targetDb: Database,
			next: OwnerSettings,
			receivedAt: string,
			distributionKey?: string,
		): {
			readonly applied: boolean;
			readonly hostRev: number;
			readonly settings: OwnerSettings;
		} => {
			const row = targetDb
				.query<{ rev: number; body: string | null }, []>(
					"SELECT h.rev, s.body FROM policy_host_revision h LEFT JOIN policy_settings s ON s.id = h.id WHERE h.id = 1",
				)
				.get();
			const currentHostRev = row?.rev ?? 0;
			const currentSettings =
				row?.body !== null && row?.body !== undefined
					? (JSON.parse(row.body) as OwnerSettings)
					: undefined;
			if (currentSettings && currentSettings.account !== next.account) {
				throw new PolicyServiceError({
					code: "not_authorised",
					message: "Policy settings belong to a different account.",
				});
			}
			if (currentSettings && next.rev < currentSettings.rev) {
				return { applied: false, hostRev: currentHostRev, settings: currentSettings };
			}
			if (
				currentSettings &&
				next.rev === currentSettings.rev &&
				canonicalJson(currentSettings) !== canonicalJson(next)
			) {
				throw new PolicyServiceError({
					code: "conflict",
					message: "Conflicting account settings at the same revision.",
				});
			}
			if (currentSettings && next.rev === currentSettings.rev) {
				return { applied: false, hostRev: currentHostRev, settings: currentSettings };
			}
			const nextHostRev = currentHostRev + 1;
			const validated = validateSettingsAndCompileSync(next, nextHostRev, currentAccess);
			targetDb
				.query(
					"INSERT INTO policy_settings (id, rev, body, received_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET rev = excluded.rev, body = excluded.body, received_at = excluded.received_at",
				)
				.run(validated.rev, canonicalJson(validated), receivedAt);
			targetDb
				.query("UPDATE policy_host_revision SET rev = ?, changed_at = ? WHERE id = 1")
				.run(nextHostRev, receivedAt);
			projectAccountHaltSync(targetDb, currentSettings, validated);
			const effectiveDistKey = distributionKey ?? `settings:${validated.rev}`;
			queueDistributionSync(targetDb, validated, receivedAt, effectiveDistKey);
			return { applied: true, hostRev: nextHostRev, settings: validated };
		};

		const writeSettingsSync = (
			next: OwnerSettings,
			receivedAt: string,
			distributionKey?: string,
		): { readonly applied: boolean; readonly hostRev: number; readonly settings: OwnerSettings } =>
			db
				.transaction(() => writeSettingsInCurrentTxSync(db, next, receivedAt, distributionKey))
				.immediate();

		const reconcileDeadSpendHoldersInTxSync = (): void => {
			// invariant(R1-L3-D2): purge orphaned uncommitted spend holders and undispatched reservations not referenced by any open or allowed hold or started effect journal
			db.query(
				"DELETE FROM policy_spend_holders WHERE holder_token NOT IN (SELECT reservation_token FROM policy_held_calls WHERE status IN ('open', 'allowed') AND reservation_token IS NOT NULL)",
			).run();
			db.query(
				"DELETE FROM policy_spends WHERE state = 'started' AND committed_to_run = 0 AND NOT EXISTS (SELECT 1 FROM policy_effect_journal j WHERE j.effect_key = policy_spends.effect_key) AND NOT EXISTS (SELECT 1 FROM policy_spend_holders h WHERE h.effect_key = policy_spends.effect_key)",
			).run();
		};

		const bootInit = yield* Effect.try({
			try: () => {
				db.transaction(() => {
					// invariant(R1-F): reconcile any terminal holds that still reference an undispatched started spend reservation after a prior crash
					const terminalHolds = db
						.query<
							{
								readonly spend_effect_key: string | null;
								readonly reservation_token: string;
								readonly call_json: string;
							},
							[]
						>(
							"SELECT spend_effect_key, reservation_token, call_json FROM policy_held_calls WHERE status IN ('denied', 'expired', 'cancelled') AND reservation_token IS NOT NULL",
						)
						.all();
					for (const row of terminalHolds) {
						let effectKey = row.spend_effect_key ?? undefined;
						if (effectKey === undefined) {
							try {
								const parsed = JSON.parse(row.call_json) as { readonly effectKey?: unknown };
								if (typeof parsed.effectKey === "string") {
									effectKey = parsed.effectKey;
								}
							} catch {
								continue;
							}
						}
						if (effectKey !== undefined) {
							releaseSpendReservationInTxSync(db, effectKey, {
								reservationToken: row.reservation_token,
							});
						}
					}
					reconcileDeadSpendHoldersInTxSync();
				}).immediate();
				const bootState = readStoredStateSync();
				let initSettings: OwnerSettings;
				let initHostRev = bootState.hostRev;
				if (bootState.settings !== undefined) {
					initSettings = bootState.settings;
				} else if (config.initialSettings !== undefined) {
					const seeded = writeSettingsSync(config.initialSettings, nowIso);
					initSettings = seeded.settings;
					initHostRev = seeded.hostRev;
				} else {
					initSettings = makeDefaultSettings(nowIso);
				}
				const snapshotData = buildSnapshotData({
					hostRev: initHostRev,
					settings: initSettings,
					agent: currentAgent,
					access: currentAccess,
				});
				compilePolicySnapshot(snapshotData);
				return { initSettings, initHostRev, snapshotData };
			},
			catch: (error) => {
				cleanupOnInitFailure();
				return mapPolicyError(error);
			},
		});

		const preflight = yield* makePolicyPreflight(bootInit.snapshotData);
		const revisionPubSub = yield* PubSub.unbounded<PolicyRevisionEvent>();

		const rebuildSnapshot = (
			reason: PolicyRevisionEvent["reason"],
		): Effect.Effect<PolicySnapshot, PolicyServiceError> =>
			Effect.uninterruptible(
				Effect.gen(function* () {
					const latest = yield* Effect.try({
						try: () => readStoredStateSync(),
						catch: (error) => mapPolicyError(error),
					});
					const now = yield* Clock.currentTimeMillis;
					const settings = latest.settings ?? makeDefaultSettings(new Date(now).toISOString());
					const compiled = yield* preflight
						.trySwap(
							buildSnapshotData({
								hostRev: latest.hostRev,
								settings,
								agent: currentAgent,
								access: currentAccess,
							}),
						)
						.pipe(
							Effect.mapError(
								(error) =>
									new PolicyServiceError({
										code: error.code === "stale_snapshot" ? "conflict" : "invalid",
										message: error.message,
									}),
							),
						);
					yield* PubSub.publish(revisionPubSub, {
						rev: latest.hostRev,
						settingsRev: settings.rev,
						reason,
					});
					return compiled;
				}),
			);

		const syncPreflightOnReplay = (
			reason: PolicyRevisionEvent["reason"],
			expectedHostRev?: number,
		): Effect.Effect<PolicySnapshot, PolicyServiceError> =>
			Effect.gen(function* () {
				const currentSnap = preflight.currentSync();
				const storedRev = yield* Effect.try({
					try: () => readStoredStateSync().hostRev,
					catch: (error) => mapPolicyError(error),
				});
				const targetRev =
					expectedHostRev !== undefined ? Math.max(expectedHostRev, storedRev) : storedRev;
				if (currentSnap.rev < targetRev) {
					return yield* rebuildSnapshot(reason);
				}
				return currentSnap;
			});

		const readLiveSettingsSync = (): OwnerSettings =>
			readStoredStateSync().settings ?? makeDefaultSettings(new Date(nowMs).toISOString());

		const guardBackend: GuardJudgeBackend = {
			...(config.decide !== undefined ? { decide: config.decide } : {}),
			...config.guardBackend,
		};
		const guard = yield* makeGuardJudge({ ...guardBackend, db });

		const spend = yield* makePolicySpendService({
			db,
			readPolicy: () => {
				const s = readLiveSettingsSync();
				return {
					settings: { caps: s.caps, preauths: s.preauths },
				};
			},
		});

		let effectServiceRef: PolicyEffectService | undefined;
		const effect = yield* makePolicyEffectService({
			db,
			defaultRecord: (key, settlement, meta) =>
				Effect.gen(function* () {
					// invariant(H3/L3-H2/L3-M1): enqueue every settled effect into policy_effect_outbox with real conversation/task IDs and settle reserved spend via spend.applySettlement
					const existingSpend = yield* spend.readSpend(key).pipe(
						Effect.mapError(
							(error) =>
								new EffectJournalError({
									code: "storage_error",
									message: error.message,
								}),
						),
					);
					const spendRec = Option.isSome(existingSpend) ? existingSpend.value : undefined;
					const thread = meta?.threadId ?? spendRec?.thread ?? "local";
					const conversation =
						meta?.conversationId !== undefined && Number.isSafeInteger(meta.conversationId)
							? meta.conversationId
							: 0;
					const task =
						typeof meta?.taskId === "number" && Number.isSafeInteger(meta.taskId)
							? meta.taskId
							: typeof meta?.taskId === "string" && /^\d+$/u.test(meta.taskId)
								? Number(meta.taskId)
								: 0;
					if (effectServiceRef !== undefined) {
						yield* effectServiceRef
							.enqueueSettlement({
								thread,
								conversation,
								task,
								effectKey: key,
								settlement,
							})
							.pipe(
								Effect.mapError(
									(error) =>
										new EffectJournalError({
											code: "storage_error",
											message: error.message,
										}),
								),
							);
					}
					if (spendRec !== undefined) {
						yield* spend
							.applySettlement({
								effectKey: key,
								thread: spendRec.thread,
								conversation,
								task,
								settlement,
							})
							.pipe(
								Effect.mapError(
									(error) =>
										new EffectJournalError({
											code: "storage_error",
											message: error.message,
										}),
								),
							);
					}
				}),
		});
		effectServiceRef = effect;

		const halt = yield* makePolicyHaltService({
			db,
			account: String(account),
			...config.haltConfig,
		});

		let schedulerWake = yield* Deferred.make<void, never>();
		let schedulerStopped = false;
		const notifyHoldScheduler = () => {
			if (!schedulerStopped) {
				Deferred.doneUnsafe(schedulerWake, Exit.void);
			}
		};

		const held = yield* makePolicyHeldService({
			db,
			...(config.defaultHoldExpiryMs !== undefined
				? { defaultExpiryMs: config.defaultHoldExpiryMs }
				: {}),
			onOpenHoldChanged: notifyHoldScheduler,
			onHoldResolvedInTx: (txDb, record) => {
				// invariant(L3-B2/R1-F): release the held evaluation's spend reservation atomically inside the hold CAS transaction
				if (
					record.reservationToken !== undefined &&
					(record.status === "denied" ||
						record.status === "expired" ||
						record.status === "cancelled")
				) {
					const effectKey = record.spendEffectKey ?? record.call.effectKey;
					releaseSpendReservationInTxSync(txDb, effectKey, {
						reservationToken: record.reservationToken,
					});
				}
			},
			onReleaseUnadoptedSpendInTx: (txDb, reservation) => {
				releaseSpendReservationInTxSync(txDb, reservation.effectKey, {
					reservationToken: reservation.reservationToken,
				});
			},
			onStandingGrantInTx: (txDb, grant, cause, txNowMs) => {
				const validatedGrant = Schema.decodeUnknownSync(PreauthorisationSchema)(
					grant,
				) as Preauthorisation;
				const atIso = new Date(txNowMs).toISOString();
				const curRow = txDb
					.query<{ body: string | null }, []>("SELECT body FROM policy_settings WHERE id = 1")
					.get();
				const cur: OwnerSettings =
					curRow?.body !== null && curRow?.body !== undefined
						? (JSON.parse(curRow.body) as OwnerSettings)
						: makeDefaultSettings(atIso);
				const filtered = cur.preauths.filter((item) => item.id !== validatedGrant.id);
				const next: OwnerSettings = {
					...cur,
					rev: cur.rev + 1,
					at: atIso,
					preauths: [...filtered, validatedGrant],
				};
				writeSettingsInCurrentTxSync(txDb, next, atIso, `grant:${cause}`);
			},
			onStandingGrant: () =>
				rebuildSnapshot("preauth").pipe(
					Effect.asVoid,
					Effect.mapError(
						(err) =>
							new HeldError({
								code: "storage_error",
								message: err.message,
							}),
					),
				),
		});

		const holdSchedulerFiber = yield* Effect.forkDetach(
			Effect.gen(function* () {
				for (;;) {
					if (schedulerStopped) return;
					const currentWake = yield* Deferred.make<void, never>();
					schedulerWake = currentWake;
					const nextExp = yield* Effect.result(held.nextExpiryMs);
					if (nextExp._tag === "Failure") {
						yield* Effect.raceFirst(
							Effect.sleep(Duration.millis(100)),
							Deferred.await(currentWake),
						);
						continue;
					}
					if (Option.isNone(nextExp.success)) {
						yield* Deferred.await(currentWake);
						continue;
					}
					const currentNow = yield* Clock.currentTimeMillis;
					const delayMs = nextExp.success.value - currentNow;
					if (delayMs <= 0) {
						const expired = yield* Effect.result(held.expireDue());
						if (expired._tag === "Success" && expired.success.length === 0) {
							yield* Effect.raceFirst(
								Effect.sleep(Duration.millis(100)),
								Deferred.await(currentWake),
							);
						}
						continue;
					}
					yield* Effect.raceFirst(
						Effect.sleep(Duration.millis(delayMs)),
						Deferred.await(currentWake),
					);
				}
			}),
		);

		const invalidInput = (error: unknown) =>
			new PolicyServiceError({
				code: "invalid",
				message: error instanceof Error ? error.message : String(error),
			});

		const decodeOwnerInput = <A>(decode: () => A) =>
			Effect.try({ try: decode, catch: invalidInput });

		const getSettings: PolicyServiceApi["getSettings"] = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			return yield* Effect.try({
				try: () =>
					readStoredStateSync().settings ?? makeDefaultSettings(new Date(now).toISOString()),
				catch: (error) => mapPolicyError(error),
			});
		});

		const putSettings: PolicyServiceApi["putSettings"] = (settings, requestId) =>
			mutationSem.withPermit(
				Effect.uninterruptible(
					Effect.gen(function* () {
						const validated = yield* decodeOwnerInput(
							() => Schema.decodeUnknownSync(OwnerSettingsSchema)(settings) as OwnerSettings,
						);
						const now = yield* Clock.currentTimeMillis;
						const atIso = new Date(now).toISOString();
						const digest = canonicalJson({ op: "putSettings", settings: validated });
						const result = yield* Effect.try({
							try: () =>
								db
									.transaction(() => {
										if (requestId !== undefined) {
											const cached = checkOwnerRequestSync<{
												readonly applied: boolean;
												readonly hostRev: number;
											}>(requestId, digest);
											if (cached.hit) {
												return { ...cached.result, replayed: true };
											}
										}
										const written = writeSettingsInCurrentTxSync(db, validated, atIso, requestId);
										const storedResult = {
											applied: written.applied,
											hostRev: written.hostRev,
										};
										if (requestId !== undefined) {
											recordOwnerRequestSync(requestId, digest, storedResult, now);
										}
										return { ...storedResult, replayed: false };
									})
									.immediate(),
							catch: (error) => mapPolicyError(error),
						});
						const snapshot =
							result.applied && !result.replayed
								? yield* rebuildSnapshot("settings")
								: yield* syncPreflightOnReplay("settings", result.hostRev);
						return { applied: result.applied, rev: result.hostRev, snapshot };
					}),
				),
			);

		const editSettings = <R extends object = object>(
			reason: PolicyRevisionEvent["reason"],
			requestId: string,
			request: unknown,
			edit: (
				current: OwnerSettings,
				now: number,
				atIso: string,
			) => {
				readonly changes?: Partial<OwnerSettings>;
				readonly afterWrite?: () => void;
				readonly result?: R;
			},
		): Effect.Effect<
			R & { readonly rev: number; readonly snapshot: PolicySnapshot },
			PolicyServiceError
		> =>
			mutationSem.withPermit(
				Effect.uninterruptible(
					Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis;
						const atIso = new Date(now).toISOString();
						const digest = canonicalJson(request);
						const { stored, changed } = yield* Effect.try({
							try: () =>
								db
									.transaction(() => {
										const cached = checkOwnerRequestSync<R & { readonly hostRev: number }>(
											requestId,
											digest,
										);
										if (cached.hit) return { stored: cached.result, changed: false };
										const state = readStoredStateSync();
										const current = state.settings ?? makeDefaultSettings(atIso);
										const { changes, afterWrite, result } = edit(current, now, atIso);
										const hostRev =
											changes === undefined
												? state.hostRev
												: writeSettingsInCurrentTxSync(
														db,
														{ ...current, ...changes, rev: current.rev + 1, at: atIso },
														atIso,
														requestId,
													).hostRev;
										afterWrite?.();
										const stored = { ...(result as R), hostRev };
										recordOwnerRequestSync(requestId, digest, stored, now);
										return { stored, changed: changes !== undefined };
									})
									.immediate(),
							catch: (error) => mapPolicyError(error),
						});
						const { hostRev, ...result } = stored;
						const snapshot = changed
							? yield* rebuildSnapshot(reason)
							: yield* syncPreflightOnReplay(reason, hostRev);
						return { ...(result as R), rev: hostRev, snapshot };
					}),
				),
			);

		const ownerOnly = (message: string) => new PolicyServiceError({ code: "owner_only", message });

		const setRule: PolicyServiceApi["setRule"] = (params) =>
			Effect.gen(function* () {
				const rule = yield* decodeOwnerInput(
					() => Schema.decodeUnknownSync(PolicyRuleSchema)(params.rule) as PolicyRule,
				);
				if (!validRuleDestinations(rule)) {
					return yield* invalidInput("Invalid destination pattern in owner rule.");
				}
				const request = { op: "setRule", rule, actor: params.actor, agent: params.agent ?? null };
				return yield* editSettings("rule", params.requestId, request, (current, _now, atIso) => {
					const existing = current.rules.find((r) => r.id === rule.id);
					if (
						params.agent !== undefined &&
						ownerNeededForRuleChange(existing, rule, params.membership) &&
						params.ownerStarted !== true
					) {
						throw ownerOnly("Changing this owner rule requires an owner-started run.");
					}
					return {
						changes: {
							rules:
								existing === undefined
									? [...current.rules, rule]
									: current.rules.map((r) =>
											r.id === rule.id ? { ...rule, createdAt: existing.createdAt } : r,
										),
						},
						// invariant(H4): rule audit row commits atomically inside the settings transaction
						afterWrite: () =>
							appendRuleAuditInTxSync(
								db,
								params.requestId,
								params.actor,
								rule,
								existing !== undefined ? "Updated" : "Added",
								atIso,
								params.agent,
							),
					};
				});
			});

		const removeRule: PolicyServiceApi["removeRule"] = (params) =>
			editSettings(
				"rule",
				params.requestId,
				{ op: "removeRule", id: params.id, actor: params.actor, agent: params.agent ?? null },
				(current, _now, atIso) => {
					const existing = current.rules.find((r) => r.id === params.id);
					if (existing === undefined) return {};
					if (
						params.agent !== undefined &&
						ownerNeededForRuleChange(existing, undefined, params.membership) &&
						params.ownerStarted !== true
					) {
						throw ownerOnly("Removing this owner rule requires an owner-started run.");
					}
					return {
						changes: { rules: current.rules.filter((r) => r.id !== params.id) },
						// invariant(H4): rule removal audit row commits atomically inside the settings transaction
						afterWrite: () =>
							appendRuleAuditInTxSync(
								db,
								params.requestId,
								params.actor,
								existing,
								"Removed",
								atIso,
								params.agent,
							),
					};
				},
			);

		const setPreauth: PolicyServiceApi["setPreauth"] = (params) =>
			Effect.gen(function* () {
				const preauth = yield* decodeOwnerInput(
					() =>
						Schema.decodeUnknownSync(PreauthorisationSchema)(params.preauth) as Preauthorisation,
				);
				return yield* editSettings(
					"preauth",
					params.requestId,
					{ op: "setPreauth", preauth },
					(current) => ({
						changes: {
							preauths: current.preauths.some((p) => p.id === preauth.id)
								? current.preauths.map((p) => (p.id === preauth.id ? preauth : p))
								: [...current.preauths, preauth],
						},
					}),
				);
			});

		const removePreauth: PolicyServiceApi["removePreauth"] = (params) =>
			editSettings(
				"preauth",
				params.requestId,
				{ op: "removePreauth", id: params.id },
				(current) =>
					current.preauths.some((p) => p.id === params.id)
						? { changes: { preauths: current.preauths.filter((p) => p.id !== params.id) } }
						: {},
			);

		const authoriseHireNotice: PolicyServiceApi["authoriseHireNotice"] = (params) =>
			editSettings(
				"preauth",
				params.requestId,
				{ op: "authoriseHireNotice", terms: params.terms },
				(current, now) => {
					const merged = authoriseHireRequests(current.preauths, params.terms, now);
					const added = merged.length - current.preauths.length;
					return added === 0
						? { result: { added } }
						: { changes: { preauths: merged }, result: { added } };
				},
			);

		const setCap: PolicyServiceApi["setCap"] = (params) =>
			editSettings(
				"cap",
				params.requestId,
				{ op: "setCap", change: params.change, actor: params.actor ?? null },
				(current, now, atIso) => {
					const existingCap = current.caps.find((c) => c.id === params.change.id);
					if (
						params.actor?.kind === "agent" &&
						params.ownerStarted !== true &&
						budgetRequiresOwnerEntry(existingCap, params.change)
					) {
						throw ownerOnly(
							"Raising, relaxing, or removing a budget cap requires an owner-started run.",
						);
					}
					let replaced: ReturnType<typeof replaceBudget>;
					try {
						replaced = replaceBudget(current.caps, params.change);
					} catch (error) {
						throw invalidInput(error);
					}
					return {
						changes: { caps: replaced.caps },
						// invariant(H4): budget crossing clear and audit row commit atomically inside the settings transaction
						afterWrite: () => {
							clearBudgetCrossingsInTxSync(db, params.change.id, now);
							const auditedCap: Cap | undefined = replaced.after ?? replaced.before;
							if (auditedCap !== undefined) {
								appendBudgetAuditInTxSync(
									db,
									params.requestId,
									auditedCap,
									replaced.after === undefined
										? "Removed"
										: replaced.before === undefined
											? "Added"
											: "Updated",
									atIso,
									params.actor,
								);
							}
						},
					};
				},
			);

		const setAccess: PolicyServiceApi["setAccess"] = (change) =>
			mutationSem.withPermit(
				Effect.uninterruptible(
					Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis;
						const atIso = new Date(now).toISOString();
						const { requestId, ...accessInput } = change;
						const digest = canonicalJson({ op: "setAccess", change: accessInput });
						const txResult = yield* Effect.try({
							try: () =>
								db
									.transaction(() => {
										if (requestId !== undefined) {
											const cached = checkOwnerRequestSync<AccessChangeOutcome>(requestId, digest);
											if (cached.hit) return { outcome: cached.result, replayed: true };
										}
										let outcome: AccessChangeOutcome;
										try {
											outcome = applyAccessChange(currentAccess, accessInput);
										} catch (error) {
											throw invalidInput(error);
										}
										if (!outcome.applied) {
											if (requestId !== undefined) {
												recordOwnerRequestSync(requestId, digest, outcome, now);
											}
											return { outcome, replayed: false };
										}
										const state = readStoredStateSync();
										const nextHostRev = state.hostRev + 1;
										const settings = state.settings ?? makeDefaultSettings(atIso);
										validateSettingsAndCompileSync(settings, nextHostRev, outcome.contract);
										db.query(
											"INSERT INTO policy_access_state (id, contract_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET contract_json = excluded.contract_json, updated_at = excluded.updated_at",
										).run(canonicalJson(outcome.contract), atIso);
										db.query(
											"UPDATE policy_host_revision SET rev = ?, changed_at = ? WHERE id = 1",
										).run(nextHostRev, atIso);
										if (requestId !== undefined) {
											recordOwnerRequestSync(requestId, digest, outcome, now);
										}
										return { outcome, replayed: false };
									})
									.immediate(),
							catch: (error) => mapPolicyError(error),
						});
						if (txResult.replayed) {
							currentAccess = readStoredAccessSync() ?? currentAccess;
							yield* syncPreflightOnReplay("access");
							return txResult.outcome;
						}
						if (!txResult.outcome.applied) {
							return txResult.outcome;
						}
						currentAccess = txResult.outcome.contract;
						yield* rebuildSnapshot("access");
						return txResult.outcome;
					}),
				),
			);

		const applyHalt: PolicyServiceApi["applyHalt"] = (command, requestId, principal) =>
			Effect.gen(function* () {
				// invariant(H2/L3-L1): commit halt, host rev, and request idempotency in one BEGIN IMMEDIATE tx inside mutationSem, then deliver outside mutationSem
				const committed = yield* mutationSem.withPermit(
					Effect.uninterruptible(
						Effect.gen(function* () {
							const serviceReqKey = `applyHalt:${requestId}`;
							const digest = canonicalJson({ command, principal });
							let committedHostRev: number | undefined;
							const receipt = yield* halt
								.apply(command, requestId, principal, {
									skipDeliver: true,
									onCommitInTx: (txDb, haltReceipt, txNowMs) => {
										const current = readStoredStateSync();
										const nextRev = Math.max(current.hostRev + 1, haltReceipt.rev);
										txDb
											.query("UPDATE policy_host_revision SET rev = ?, changed_at = ? WHERE id = 1")
											.run(nextRev, new Date(txNowMs).toISOString());
										recordOwnerRequestSync(
											serviceReqKey,
											digest,
											{ applied: haltReceipt.applied, hostRev: nextRev },
											txNowMs,
										);
										committedHostRev = nextRev;
									},
								})
								.pipe(
									Effect.mapError(
										(error) =>
											new PolicyServiceError({
												code:
													error.code === "unauthorised" || error.code === "manager_scope_denied"
														? "not_authorised"
														: error.code === "idempotency_conflict"
															? "conflict"
															: error.code === "storage_error"
																? "storage_error"
																: "invalid",
												message: error.message,
											}),
									),
								);
							if (receipt.duplicate === true) {
								const cachedRev = yield* Effect.try({
									try: () => {
										const cached = checkOwnerRequestSync<{
											readonly applied: boolean;
											readonly hostRev: number;
										}>(serviceReqKey, digest);
										return cached.hit ? cached.result.hostRev : readStoredStateSync().hostRev;
									},
									catch: (error) => mapPolicyError(error),
								});
								yield* syncPreflightOnReplay("halt", cachedRev);
								return { applied: receipt.applied, rev: cachedRev };
							}
							const hostRev = committedHostRev ?? readStoredStateSync().hostRev;
							yield* rebuildSnapshot("halt");
							return { applied: receipt.applied, rev: hostRev };
						}),
					),
				);
				// invariant(01-effect-v4-core-layers-protocol-store §Access 7): a committed halt stays applied while its delivery row waits for the runner to return.
				yield* halt.recoverDeliveries().pipe(
					Effect.catchIf(
						(error) => error.code === "delivery_failed",
						() => Effect.succeed(0),
					),
					Effect.mapError(
						(error) =>
							new PolicyServiceError({
								code: "unavailable",
								message: error.message,
							}),
					),
				);
				return committed;
			});

		const normalizePaymentTerms = (
			terms: PaymentTerms | undefined,
		): Record<string, unknown> | null => {
			if (terms === undefined) return null;
			return {
				merchant: terms.merchant ?? null,
				what: terms.what ?? null,
				amount:
					terms.amount !== undefined
						? { minor: terms.amount.minor, currency: terms.amount.currency }
						: null,
				instrument: terms.instrument ?? null,
			};
		};

		const verifyHeldConfirmationInTx = (
			txDb: Database,
			confirmationId: InteractionId,
			payment: Readonly<Payment>,
		): boolean => {
			// invariant(L2-B3/M4): verify held row integrity and exact payment terms inside spend.authorise BEGIN IMMEDIATE tx
			let rec: HeldRecord | undefined;
			try {
				rec = verifyHeldRowInTx(txDb, confirmationId);
			} catch {
				return false;
			}
			if (rec === undefined || rec.status !== "allowed") return false;
			if (rec.call.effectKey !== payment.effectKey) return false;
			if (rec.call.thread !== payment.thread || rec.call.agent !== payment.agent) return false;
			return (
				canonicalJson(normalizePaymentTerms(toPaymentTerms(payment))) ===
				canonicalJson(normalizePaymentTerms(rec.call.payment))
			);
		};

		const authoriseSpend = (
			payment: Payment,
			options?: Parameters<PolicySpendService["authorise"]>[1],
		): Effect.Effect<
			SpendDecision | { readonly kind: "unchecked"; readonly reason: string },
			PolicyServiceError
		> =>
			spend.authorise(payment, options).pipe(
				Effect.catch((error) =>
					// invariant(M6): internal/window spend validation errors degrade cleanly to an unchecked hold
					error instanceof SpendError && SPEND_UNCHECKED_CODES.has(error.code)
						? Effect.succeed({ kind: "unchecked" as const, reason: error.message })
						: Effect.fail(storageError(error)),
				),
			);

		const checkpoint = (
			input: CheckpointEvalInput,
			authorizedExecutive: boolean,
			exact?: Preauthorisation,
		): Effect.Effect<CheckpointEvalOutcome, PolicyServiceError> =>
			Effect.gen(function* () {
				yield* guard.stats.recordToolCall();
				const now = input.now ?? (yield* Clock.currentTimeMillis);
				const live = preflight.currentSync();
				const snapshot = exact
					? compilePolicySnapshot({
							rev: live.rev,
							agent: live.agent,
							rules: live.rules,
							preauths: [...live.preauths, exact],
							guard: live.guard,
							access: live.access,
							sandbox: live.sandbox,
							attached: live.attached,
							...(live.organisationLimits ? { organisationLimits: live.organisationLimits } : {}),
							...(live.accountHalt ? { accountHalt: live.accountHalt } : {}),
						})
					: live;

				const preflightInput = {
					...input,
					ctx: input.ctx ?? { thread: input.threadId, agent: input.agentId },
					conversation: input.conversation ?? String(input.conversationId),
				};
				// invariant(L3-H1): supply live ledger grant usage to preflight so total-limited spend grants evaluate message review and remaining judge patterns
				let pre = evaluatePreflightFast(snapshot, {
					...preflightInput,
					payment: {
						...input.payment,
						used:
							input.payment?.used ??
							((grant) => spend.readGrantUsageSync(grant, now)?.usedMinor ?? Number.NaN),
					},
					now,
					computeDigest: true,
				});

				if (
					!authorizedExecutive &&
					["chief", "manager", "ops", "mission"].includes(snapshot.agent.kind) &&
					(pre.classified.kind === "computer_js" ||
						pre.classified.kind === "unclassified" ||
						(pre.classified.kind === "described" &&
							(["C2", "D", "E", "F"].includes(pre.classified.descriptor.class) ||
								pre.classified.descriptor.reversible === "no" ||
								["named", "public"].includes(pre.classified.descriptor.audience))))
				) {
					return {
						decision: unavailableStop("An executive effect requires its exact Home capability."),
						snapshotRev: snapshot.rev,
						path: "executive_floor",
					};
				}
				const refusal = verdictStop(pre.verdict);
				const stopFor = (stop: NonNullable<typeof refusal>) =>
					Effect.gen(function* () {
						if (stop.match !== undefined) {
							yield* guard.stats.recordMatch([stop.match], input.threadId);
						}
						return { decision: stop.decision, snapshotRev: snapshot.rev, path: stop.path };
					});
				if (refusal !== undefined && refusal.path !== "rule") {
					return yield* stopFor(refusal);
				}

				const haltMessage = haltStopMessage(
					snapshot.accountHalt,
					yield* halt.beforeWake(input.threadId, input.agentId).pipe(Effect.mapError(storageError)),
				);
				if (haltMessage !== undefined) {
					return {
						decision: unavailableStop(haltMessage),
						snapshotRev: snapshot.rev,
						path: "halt",
					};
				}

				if (pre.checkpoint && input.onWorkspaceCheckpoint !== undefined) {
					yield* input.onWorkspaceCheckpoint();
				}

				if (refusal !== undefined) {
					return yield* stopFor(refusal);
				}

				if (
					pre.rule !== undefined &&
					pre.rule.effect === "notify" &&
					input.onNotify !== undefined
				) {
					yield* input.onNotify(pre.rule);
				}

				const normalised = (
					input.args !== undefined ? JSON.parse(canonicalJson(input.args)) : null
				) as JsonValue;
				const digest =
					pre.actionDigest ??
					computeActionDigest(input.tool, normalised, {
						thread: input.threadId,
						conversation: String(input.conversationId),
						agent: input.agentId,
					}).digest;
				const payment = buildCheckpointPayment(input, pre, snapshot, exact?.id ?? digest);

				type OwnedSpendReservation = {
					readonly effectKey: string;
					readonly reservationToken: string;
				};

				const ownedReservations: OwnedSpendReservation[] = [];
				const trackOwnedReservation = (res: OwnedSpendReservation): OwnedSpendReservation => {
					const exists = ownedReservations.some(
						(item) =>
							item.effectKey === res.effectKey && item.reservationToken === res.reservationToken,
					);
					if (!exists) {
						ownedReservations.push(res);
					}
					return res;
				};
				const untrackOwnedReservation = (res: OwnedSpendReservation): void => {
					const idx = ownedReservations.findIndex(
						(item) =>
							item.effectKey === res.effectKey && item.reservationToken === res.reservationToken,
					);
					if (idx >= 0) {
						ownedReservations.splice(idx, 1);
					}
				};

				const releaseTrackedReservations = (): Effect.Effect<void, PolicyServiceError> =>
					Effect.gen(function* () {
						while (ownedReservations.length > 0) {
							const item = ownedReservations[ownedReservations.length - 1];
							if (item === undefined) break;
							yield* spend
								.release(item.effectKey, { reservationToken: item.reservationToken })
								.pipe(Effect.mapError(storageError));
							ownedReservations.pop();
						}
					});

				let committedToRun = false;
				let handedOffToOpenHold = false;
				let releaseAttemptedInFinalize = false;
				let spendAuthorisedBy: string | undefined;
				let ownReservation: OwnedSpendReservation | undefined;
				let committedSpendEffectKey: string | undefined;

				const toWaitResultFromResolved = (record: HeldRecord): HeldWaitResult => {
					if (record.status === "allowed") {
						return {
							status: "allowed",
							decision:
								record.resolution?.decision === "allow_always" ? "allow_always" : "allow_once",
							record,
						};
					}
					const note =
						record.status === "cancelled" ? record.cancelReason : record.resolution?.note;
					return {
						status:
							record.status === "expired"
								? "expired"
								: record.status === "cancelled"
									? "cancelled"
									: "denied",
						...(note !== undefined ? { note } : {}),
						record,
					};
				};

				// invariant(R1-G): enclose every spend reservation, judge, wording, hold, and run transition in one uninterruptibleMask + onExit scope
				return yield* Effect.uninterruptibleMask((restore) => {
					const recheckAndAuthoriseApprovedHold = (
						record: HeldRecord,
						holdPayment: Payment | undefined,
						waitResult?: HeldWaitResult,
					): Effect.Effect<CheckpointEvalOutcome, PolicyServiceError> =>
						Effect.gen(function* () {
							if (record.reservationToken !== undefined) {
								trackOwnedReservation({
									effectKey: record.spendEffectKey ?? record.call.effectKey,
									reservationToken: record.reservationToken,
								});
							}
							// invariant(H3): re-evaluate live halts, never-list, and rules after owner approval before allowing execution
							const liveNow = input.now ?? (yield* Clock.currentTimeMillis);
							const liveSnapshot = preflight.currentSync();
							const stopAfterApproval = (
								decision: StopDecision,
								path: string,
							): CheckpointEvalOutcome => ({
								decision,
								snapshotRev: liveSnapshot.rev,
								path,
								heldRecord: record,
								...(waitResult !== undefined ? { waitResult } : {}),
							});
							const liveHaltMessage = haltStopMessage(
								liveSnapshot.accountHalt,
								yield* halt
									.beforeWake(input.threadId, input.agentId)
									.pipe(Effect.mapError(storageError)),
							);
							if (liveHaltMessage !== undefined) {
								return stopAfterApproval(unavailableStop(liveHaltMessage), "halt_after_approval");
							}
							const liveRefusal = verdictStop(
								preflight.evaluateSync({ ...preflightInput, now: liveNow, computeDigest: true })
									.verdict,
							);
							if (liveRefusal !== undefined) {
								return stopAfterApproval(
									liveRefusal.decision,
									`${liveRefusal.path}_after_approval`,
								);
							}

							const effectivePayment =
								holdPayment ??
								(record.call.payment !== undefined
									? {
											effectKey: record.call.effectKey,
											thread: record.call.thread,
											agent: record.call.agent,
											...(input.ctx?.project !== undefined ? { project: input.ctx.project } : {}),
											...(liveSnapshot.agent.role !== undefined
												? { role: liveSnapshot.agent.role }
												: {}),
											...(record.call.payment.merchant !== undefined
												? { merchant: record.call.payment.merchant }
												: {}),
											...(record.call.payment.what !== undefined
												? { what: record.call.payment.what }
												: {}),
											...(record.call.payment.amount !== undefined
												? { amount: record.call.payment.amount }
												: {}),
											...(record.call.payment.instrument !== undefined
												? { instrument: record.call.payment.instrument }
												: {}),
											...(input.runStartedAt !== undefined
												? { runStartedAt: input.runStartedAt }
												: {}),
										}
									: undefined);

							let approvedSpendAuthorisedBy: string | undefined;
							if (effectivePayment !== undefined) {
								// invariant(B1): every approved payment must pass spend.authorise with in-tx confirmation verification to enforce caps and record ledger spend
								const liveSettings = readLiveSettingsSync();
								const spendRes = yield* authoriseSpend(effectivePayment, {
									confirmation: record.id,
									policy: {
										settings: { caps: liveSettings.caps, preauths: liveSettings.preauths },
										...(input.runStartedAt !== undefined
											? { runStartedAt: input.runStartedAt }
											: {}),
										confirmationMatchesInTx: (txDb, id, pay) =>
											verifyHeldConfirmationInTx(txDb, id, pay),
									},
								});
								if (spendRes.kind === "unchecked") {
									return stopAfterApproval(
										unavailableStop(spendRes.reason),
										"spend_unchecked_after_approval",
									);
								}
								if (spendRes.kind === "budget") {
									return stopAfterApproval(
										unavailableStop(budgetPausedMessage(spendRes.cap.id)),
										"spend_budget_paused_after_approval",
									);
								}
								if (spendRes.kind === "confirm") {
									return stopAfterApproval(
										unavailableStop(
											"Approved confirmation could not be verified against payment terms.",
										),
										"spend_confirm_mismatch",
									);
								}
								approvedSpendAuthorisedBy = spendRes.authorisedBy;
								committedSpendEffectKey = effectivePayment.effectKey;
								if (spendRes.reservationToken !== undefined) {
									trackOwnedReservation({
										effectKey: effectivePayment.effectKey,
										reservationToken: spendRes.reservationToken,
									});
								}
							}

							yield* Effect.result(held.markDelivered(record.id, record.revision));
							const approvalSource: HeldApprovalSource | undefined =
								record.resolvedBy !== undefined &&
								record.resolvedVia !== undefined &&
								record.resolvedMs !== undefined
									? {
											authorisedBy: record.id,
											answeredBy: record.resolvedBy,
											answeredVia: record.resolvedVia,
											answeredAt: record.resolvedMs,
										}
									: undefined;
							return {
								decision: { action: "run" as const },
								snapshotRev: liveSnapshot.rev,
								path: "held_allowed",
								heldRecord: record,
								...(waitResult !== undefined ? { waitResult } : {}),
								...(approvalSource !== undefined ? { approvalSource } : {}),
								...(approvedSpendAuthorisedBy !== undefined
									? { spendAuthorisedBy: approvedSpendAuthorisedBy }
									: {}),
							};
						});

					const makeHoldOutcome = (
						why: HeldConfirmCard["why"],
						reason: string,
						options?: {
							readonly rule?: PolicyRule;
							readonly offer?: Preauthorisation;
							readonly holdPayment?: Payment;
							readonly ownReservation?: OwnedSpendReservation;
						},
					): Effect.Effect<CheckpointEvalOutcome, PolicyServiceError> =>
						Effect.gen(function* () {
							yield* restore(guard.stats.recordConfirmation(why, input.threadId));
							const effectKey = derivePolicyEffectKey(input.threadId, String(input.taskId), digest);
							const preview: Preview = input.preview ?? { title: input.tool, fields: [] };
							const descriptor =
								pre.classified.kind === "described" ? pre.classified.descriptor : undefined;
							const title =
								why === "payment"
									? paymentLabels(
											descriptor?.destination,
											descriptor?.amount?.known ? descriptor.amount : undefined,
										).title
									: preview.title;
							const card: HeldConfirmCard = {
								why,
								reason,
								title,
								fields: preview.fields,
								...(options?.rule !== undefined
									? { rule: { id: options.rule.id, name: options.rule.statement } }
									: {}),
								...(options?.offer !== undefined
									? { allowAlways: { label: options.offer.statement, preauth: options.offer } }
									: {}),
							};
							const paymentTerms = toPaymentTerms(options?.holdPayment);
							const call: HeldCall = {
								thread: input.threadId,
								agent: input.agentId,
								tool: input.tool,
								args: normalised,
								normalised,
								digest,
								effectKey,
								...(paymentTerms !== undefined ? { payment: paymentTerms } : {}),
								replay: input.replay ?? "unrepeatable",
								callId: input.toolCallId,
								conversation: input.conversationId,
								task: input.taskId,
							};

							const created = yield* held
								.createHold(call, card, {
									...(options?.ownReservation !== undefined
										? { spendReservation: options.ownReservation }
										: {}),
								})
								.pipe(Effect.mapError(storageError));

							if (
								options?.ownReservation !== undefined &&
								created.record.reservationToken !== options.ownReservation.reservationToken &&
								created.record.status !== "allowed"
							) {
								untrackOwnedReservation(options.ownReservation);
							}

							if (input.wait === true) {
								const waited =
									created.record.status === "open"
										? yield* restore(held.waitFor(created.record.id, input.signal)).pipe(
												Effect.mapError(
													(error) =>
														new PolicyServiceError({
															code: error.code === "aborted" ? "aborted" : "storage_error",
															message: error.message,
														}),
												),
											)
										: toWaitResultFromResolved(created.record);
								if (waited.status === "allowed") {
									return yield* recheckAndAuthoriseApprovedHold(
										waited.record,
										options?.holdPayment,
										waited,
									);
								}
								return {
									decision: settledHoldStop(
										waited.record,
										waited.status,
										waited.status === "cancelled"
											? (waited.note ?? waited.record.cancelReason)
											: waited.note,
									),
									snapshotRev: snapshot.rev,
									path: `held_${waited.status}`,
									heldRecord: waited.record,
									waitResult: waited,
								};
							}

							// invariant(H4): non-wait re-evaluation of an already-resolved hold transitions directly to run/stop rather than re-emitting held
							if (created.record.status === "allowed") {
								return yield* recheckAndAuthoriseApprovedHold(created.record, options?.holdPayment);
							}
							const settled = created.record.status;
							if (settled === "cancelled" || settled === "denied" || settled === "expired") {
								return {
									decision: settledHoldStop(
										created.record,
										settled,
										settled === "cancelled" ? created.record.cancelReason : undefined,
									),
									snapshotRev: snapshot.rev,
									path: `held_${settled}`,
									heldRecord: created.record,
								};
							}
							return {
								decision: {
									action: "held",
									confirmation: created.record.id,
									message: created.result.output[0]?.text ?? "",
								},
								snapshotRev: snapshot.rev,
								path: "held",
								heldRecord: created.record,
							};
						});

					const authoriseCheckpointSpend = (targetPayment: Payment) =>
						authoriseSpend(targetPayment, {
							...(exact?.kind === "spend"
								? {
										readPolicyInTx: () => {
											const settings = readLiveSettingsSync();
											return {
												settings: {
													caps: settings.caps,
													preauths: [...settings.preauths, exact],
												},
											};
										},
									}
								: {}),
							...(input.runStartedAt !== undefined
								? {
										policy: {
											settings: {
												caps: readLiveSettingsSync().caps,
												preauths: readLiveSettingsSync().preauths,
											},
											runStartedAt: input.runStartedAt,
										},
									}
								: {}),
						});

					const runJudgeDecision = (
						patterns: readonly GuardPattern[],
						primaryPattern: JudgePattern,
						additionalPatterns: readonly JudgePattern[],
						activeSpendAuthorisedBy?: string,
						activeReservation?: OwnedSpendReservation,
					): Effect.Effect<CheckpointEvalOutcome, PolicyServiceError> =>
						Effect.gen(function* () {
							yield* restore(guard.stats.recordMatch(patterns, input.threadId));
							const judgeAction = {
								tool: input.tool,
								args: input.args ?? null,
								preview: input.preview ?? { title: input.tool, fields: [] },
								pattern: primaryPattern,
								...(additionalPatterns.length > 0 ? { additionalPatterns } : {}),
								...(input.message !== undefined
									? {
											message: {
												recipients: input.message.recipients.map((r) => r.destination),
												channel: input.message.channel,
												body: input.message.body,
											},
										}
									: {}),
							};
							const exit = yield* Effect.exit(
								restore(
									guard.judgeAction({
										digest,
										thresholds: snapshot.guard.thresholds,
										scope: {
											threadId: input.threadId,
											conversationId: input.conversationId,
											taskId: input.taskId,
											callId: input.toolCallId,
										},
										...(input.signal !== undefined ? { signal: input.signal } : {}),
										input: {
											standing: { rules: snapshot.rules, preauths: snapshot.preauths },
											entries: input.judgeEntries ?? [],
											task: input.judgeTask ?? [],
											environment:
												input.judgeEnvironment ??
												fallbackJudgeEnvironment(snapshot.access, input.shell?.environment),
											action: judgeAction,
										},
									}),
								),
							);
							if (Exit.isFailure(exit)) {
								if (Cause.hasInterrupts(exit.cause)) {
									return yield* Effect.interrupt;
								}
								const squashed = Cause.squash(exit.cause);
								// invariant(H1): caller abort or GuardJudgeError("aborted") must never fall back to run
								if (
									input.signal?.aborted ||
									(squashed instanceof GuardJudgeError && squashed.code === "aborted")
								) {
									return yield* new PolicyServiceError({
										code: "aborted",
										message:
											squashed instanceof Error ? squashed.message : "Guard evaluation aborted",
									});
								}
								const fb = judgeFallback(judgeAction);
								if (fb.kind === "confirm") {
									return yield* makeHoldOutcome(fb.why, fb.reason, {
										...(payment !== undefined ? { holdPayment: payment } : {}),
										...(activeReservation !== undefined
											? { ownReservation: activeReservation }
											: {}),
									});
								}
								return {
									decision: { action: "run" as const },
									snapshotRev: snapshot.rev,
									path: "judge_unjudged",
									...(activeSpendAuthorisedBy !== undefined
										? { spendAuthorisedBy: activeSpendAuthorisedBy }
										: {}),
								};
							}
							const judged = exit.value;
							if (judged.kind === "confirm") {
								return yield* makeHoldOutcome(judged.why, judged.reason, {
									...(payment !== undefined ? { holdPayment: payment } : {}),
									...(activeReservation !== undefined ? { ownReservation: activeReservation } : {}),
								});
							}
							return {
								decision: { action: "run" as const },
								snapshotRev: snapshot.rev,
								path: judged.kind === "clear" ? "judge_clear" : "judge_unjudged",
								...(activeSpendAuthorisedBy !== undefined
									? { spendAuthorisedBy: activeSpendAuthorisedBy }
									: {}),
							};
						});

					const budgetPaused = (capId: string): CheckpointEvalOutcome => ({
						decision: unavailableStop(budgetPausedMessage(capId)),
						snapshotRev: snapshot.rev,
						path: "spend_budget_paused",
					});
					const adoptSpend = (
						decision: Extract<SpendDecision, { readonly kind: "covered" }>,
						spent: Payment,
					) => {
						spendAuthorisedBy = decision.authorisedBy;
						committedSpendEffectKey = spent.effectKey;
						if (decision.reservationToken !== undefined) {
							ownReservation = trackOwnedReservation({
								effectKey: spent.effectKey,
								reservationToken: decision.reservationToken,
							});
						}
					};

					const evaluateBody = Effect.gen(function* () {
						if (pre.verdict.kind === "ask") {
							if (pre.verdict.reason === "owner_rule" && pre.verdict.rule !== undefined) {
								yield* restore(guard.stats.recordMatch(["owner_rule"], input.threadId));
								return yield* makeHoldOutcome("owner_rule", pre.verdict.rule.statement, {
									rule: pre.verdict.rule,
									...(payment !== undefined ? { holdPayment: payment } : {}),
								});
							}
							if (
								pre.verdict.reason === "payment" ||
								pre.verdict.reason === "unknown_amount" ||
								pre.verdict.reason === "wrong_quote"
							) {
								const initialVerdict = pre.verdict;
								// invariant(R1-B/L2-B4): never reserve spend before holding for wrong_quote or unknown_amount
								if (initialVerdict.reason === "payment" && payment !== undefined) {
									const spendRes = yield* authoriseCheckpointSpend(payment);
									if (spendRes.kind === "unchecked") {
										return yield* makeHoldOutcome("unchecked", spendRes.reason, {
											holdPayment: payment,
										});
									}
									if (spendRes.kind === "budget") return budgetPaused(spendRes.cap.id);
									if (spendRes.kind === "covered") {
										adoptSpend(spendRes, payment);
										// invariant(L3-H1/R1-L): after ledger payment coverage, zero both descriptor and pre-classified amount so non-payment review continues cleanly
										const zeroAmount = {
											minor: 0,
											currency: payment.amount?.currency ?? "USD",
											known: true,
										};
										const describedWithoutPay =
											pre.classified.kind === "described"
												? { ...pre.classified.descriptor, amount: zeroAmount }
												: input.descriptor;
										const classifiedWithoutPay =
											input.classified !== undefined && input.classified.kind === "described"
												? {
														...input.classified,
														descriptor: { ...input.classified.descriptor, amount: zeroAmount },
													}
												: input.classified;
										const { expectedAmount: _droppedExpected, ...paymentWithoutExpected } =
											input.payment ?? {};
										pre = preflight.evaluateSync({
											...preflightInput,
											...(describedWithoutPay !== undefined
												? { descriptor: describedWithoutPay }
												: {}),
											...(classifiedWithoutPay !== undefined
												? { classified: classifiedWithoutPay }
												: {}),
											payment: { ...paymentWithoutExpected, amount: zeroAmount },
											now,
											computeDigest: true,
										});
									}
								}
								if (spendAuthorisedBy === undefined) {
									return yield* makeHoldOutcome("payment", askHold(initialVerdict).reason, {
										...(payment !== undefined ? { holdPayment: payment } : {}),
									});
								}
							}
							if (
								pre.verdict.kind === "ask" &&
								(pre.verdict.reason === "email" || pre.verdict.reason === "new_contact")
							) {
								const ask = askHold(pre.verdict);
								return yield* makeHoldOutcome(ask.why, ask.reason, {
									...(payment !== undefined ? { holdPayment: payment } : {}),
									...(ownReservation !== undefined ? { ownReservation } : {}),
								});
							}
						}

						if (
							spendAuthorisedBy === undefined &&
							pre.requiresSpendLedger === true &&
							payment !== undefined
						) {
							const spendRes = yield* authoriseCheckpointSpend(payment);
							if (spendRes.kind === "unchecked") {
								return yield* makeHoldOutcome("unchecked", spendRes.reason, {
									holdPayment: payment,
								});
							}
							if (spendRes.kind === "budget") return budgetPaused(spendRes.cap.id);
							if (spendRes.kind === "confirm") {
								return yield* makeHoldOutcome("payment", "payment not pre-authorised", {
									holdPayment: payment,
								});
							}
							adoptSpend(spendRes, payment);
						}

						if (pre.verdict.kind === "allow") {
							if (
								pre.requiresWordingCheck &&
								input.message !== undefined &&
								config.decide !== undefined
							) {
								const decideFn = config.decide;
								const outboundMsg = input.message;
								// invariant(H8): catch sync throws and defects from decide wording screen, rethrowing only interrupts or caller aborts
								const wordingExit = yield* Effect.exit(
									restore(Effect.suspend(() => screenMessageWordingEffect(decideFn, outboundMsg))),
								);
								if (Exit.isFailure(wordingExit)) {
									if (Cause.hasInterrupts(wordingExit.cause)) {
										return yield* Effect.interrupt;
									}
									if (input.signal?.aborted) {
										return yield* new PolicyServiceError({
											code: "aborted",
											message: "Message wording screen aborted",
										});
									}
								} else if (wordingExit.value.flagged) {
									return yield* runJudgeDecision(
										["msg.flagged"],
										"msg.flagged",
										[],
										spendAuthorisedBy,
										ownReservation,
									);
								}
							}
							if (spendAuthorisedBy !== undefined) {
								return {
									decision: { action: "run" as const },
									snapshotRev: snapshot.rev,
									path: "spend_covered",
									spendAuthorisedBy,
								};
							}
							return {
								decision: { action: "run" as const },
								snapshotRev: snapshot.rev,
								path: pre.evaluatedPath,
							};
						}

						if (pre.verdict.kind !== "judge") {
							// invariant(P0-2): fail closed by holding any non-judge verdict reaching this branch rather than allowing execution
							const failClosed =
								pre.verdict.kind === "ask"
									? askHold(pre.verdict)
									: { why: "unchecked" as const, reason: pre.verdict.reason };
							return yield* makeHoldOutcome(failClosed.why, failClosed.reason, {
								...(pre.verdict.kind === "ask" && pre.verdict.rule !== undefined
									? { rule: pre.verdict.rule }
									: {}),
								...(payment !== undefined ? { holdPayment: payment } : {}),
								...(ownReservation !== undefined ? { ownReservation } : {}),
							});
						}

						const patterns = pre.verdict.patterns;
						const primaryPattern: JudgePattern =
							(patterns[0] as GuardPattern | undefined) ?? "tool.irreversible";
						const additionalPatterns: readonly JudgePattern[] = patterns.slice(1);
						return yield* runJudgeDecision(
							patterns,
							primaryPattern,
							additionalPatterns,
							spendAuthorisedBy,
							ownReservation,
						);
					});

					const finalizeOutcome = (
						outcome: CheckpointEvalOutcome,
					): Effect.Effect<CheckpointEvalOutcome, PolicyServiceError> =>
						Effect.gen(function* () {
							if (outcome.decision.action === "run") {
								if (committedSpendEffectKey !== undefined) {
									yield* spend
										.commitForRun(committedSpendEffectKey)
										.pipe(Effect.mapError(storageError));
								}
								committedToRun = true;
								ownedReservations.length = 0;
								return outcome;
							}
							if (outcome.decision.action === "held") {
								handedOffToOpenHold = true;
								ownedReservations.length = 0;
								return outcome;
							}
							releaseAttemptedInFinalize = true;
							yield* releaseTrackedReservations();
							return outcome;
						});

					return evaluateBody.pipe(
						Effect.flatMap(finalizeOutcome),
						Effect.onExit((exit) => {
							if (
								Exit.isFailure(exit) &&
								!committedToRun &&
								!handedOffToOpenHold &&
								!releaseAttemptedInFinalize
							) {
								return releaseTrackedReservations();
							}
							return Effect.void;
						}),
					);
				});
			});

		const recordActivity: PolicyServiceApi["recordActivity"] = (threadId, records) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				return yield* Effect.try({
					try: () =>
						db
							.transaction(() => {
								let inserted = 0;
								const stmt = db.prepare<unknown, [string, string, string, number]>(
									"INSERT OR IGNORE INTO policy_action_records (thread_id, entry_id, record_json, recorded_ms) VALUES (?, ?, ?, ?)",
								);
								for (const rec of records) {
									const info = stmt.run(threadId, rec.entry, canonicalJson(rec), now);
									if (info.changes > 0) inserted++;
								}
								return inserted;
							})
							.immediate(),
					catch: (error) => mapPolicyError(error),
				});
			});

		const evaluateCheckpoint: PolicyServiceApi["evaluateCheckpoint"] = (input) =>
			checkpoint(input, false);
		const evaluateExecutive: PolicyServiceApi["evaluateExecutive"] = (binding, cap) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				if (executiveFloor(binding, cap, now) !== "allow")
					return {
						decision: {
							action: "stop" as const,
							unavailable: true as const,
							message: "This effect requires owner authorization.",
						},
						snapshotRev: preflight.currentSync().rev,
						path: "executive_floor",
					};
				const action = binding.action;
				const base = cap
					? {
							id: `pa_0${cap.bindingDigest.slice(0, 25).toUpperCase()}` as PreauthorisationId,
							scope: { kind: "thread" as const, thread: binding.thread as ThreadId },
							statement: `Approved executive effect ${binding.key}`,
							source: {
								kind: "owner_entry" as const,
								thread: binding.thread as ThreadId,
								entry: cap.bindingDigest,
							},
							createdAt: new Date(now).toISOString(),
							expiresAt: new Date(cap.expiresMs).toISOString(),
						}
					: undefined;
				const exact: Preauthorisation | undefined =
					base && action.op === "spend"
						? {
								...base,
								kind: "spend",
								merchants: [action.recipient],
								perAction: { minor: action.amountMinor, currency: action.currency },
							}
						: base && (action.op === "send_message" || action.op === "disclose")
							? { ...base, kind: "send", recipients: [action.recipient] }
							: undefined;
				const outcome = yield* checkpoint(
					{
						threadId: binding.thread,
						agentId: binding.thread,
						conversationId: 0,
						taskId: 0,
						toolCallId: binding.key,
						tool: `executive.${binding.action.op}`,
						args: binding.action,
						descriptor: executiveDescriptor(binding.action),
						wait: false,
						now,
					},
					true,
					exact,
				);
				return exact?.kind === "spend" && outcome.decision.action === "run"
					? { ...outcome, paymentEffectKey: derivePolicyEffectKey(binding.thread, "0", exact.id) }
					: outcome;
			});
		const listActivity: PolicyServiceApi["listActivity"] = (threadId) =>
			Effect.try({
				try: () =>
					db
						.query<{ record_json: string; recorded_ms: number }, [string]>(
							"SELECT record_json, recorded_ms FROM policy_action_records WHERE thread_id = ? ORDER BY recorded_ms ASC, entry_id ASC",
						)
						.all(threadId)
						.map((row) => ({
							...(JSON.parse(row.record_json) as ActionRecord),
							recordedMs: row.recorded_ms,
						})),
				catch: (error) => mapPolicyError(error),
			});

		const listPendingDistribution: PolicyServiceApi["listPendingDistribution"] = () =>
			Effect.try({
				try: () =>
					db
						.query<
							{
								delivery_key: string;
								target_host: string;
								settings_rev: number;
								payload_json: string;
								created_ms: number;
							},
							[]
						>(
							"SELECT delivery_key, target_host, settings_rev, payload_json, created_ms FROM policy_settings_distribution WHERE delivered_ms IS NULL ORDER BY created_ms ASC, delivery_key ASC",
						)
						.all()
						.map((row) => ({
							deliveryKey: row.delivery_key,
							targetHost: row.target_host,
							settingsRev: row.settings_rev,
							settings: JSON.parse(row.payload_json) as OwnerSettings,
							createdMs: row.created_ms,
						})),
				catch: (error) => mapPolicyError(error),
			});

		const markDistributionDelivered: PolicyServiceApi["markDistributionDelivered"] = (
			deliveryKey,
		) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				yield* Effect.try({
					try: () => {
						db.query(
							"UPDATE policy_settings_distribution SET delivered_ms = ? WHERE delivery_key = ? AND delivered_ms IS NULL",
						).run(now, deliveryKey);
					},
					catch: (error) => mapPolicyError(error),
				});
			});

		const queueCurrentSettings: PolicyServiceApi["queueCurrentSettings"] = () =>
			mutationSem.withPermit(
				Effect.try({
					try: () =>
						db.transaction(() => {
							const row = db
								.query<{ rev: number; body: string; received_at: string }, []>(
									"SELECT rev, body, received_at FROM policy_settings WHERE id = 1",
								)
								.get();
							if (!row || row.rev === 0) return;
							queueDistributionSync(
								db,
								JSON.parse(row.body) as OwnerSettings,
								row.received_at,
								`settings:${row.rev}`,
							);
						})(),
					catch: (error) => mapPolicyError(error),
				}),
			);

		const recoverLostSettings: PolicyServiceApi["recoverLostSettings"] = ({
			peers,
			readCopy,
			mode = "observe_only",
		}) =>
			mutationSem.withPermit(
				Effect.gen(function* () {
					const existing = yield* Effect.try({
						try: () => readStoredStateSync().settings,
						catch: (error) => mapPolicyError(error),
					});
					if (existing !== undefined) return { kind: "already_present" as const };
					const filteredPeers = peers.filter((p) => p !== localHost);
					if (filteredPeers.length === 0) return { kind: "no_peer" as const };

					let newest: { readonly settings: OwnerSettings; readonly source: string } | undefined;
					let conflict = false;
					const currentHostRev = yield* Effect.try({
						try: () => readStoredStateSync().hostRev,
						catch: (error) => mapPolicyError(error),
					});
					for (const peer of filteredPeers) {
						const readRes = yield* Effect.result(readCopy(peer));
						if (readRes._tag === "Failure") {
							return { kind: "unavailable" as const };
						}
						if (Option.isNone(readRes.success)) continue;
						let validatedCopy: OwnerSettings;
						try {
							validatedCopy = validateSettingsAndCompileSync(
								readRes.success.value,
								currentHostRev + 1,
								currentAccess,
							);
						} catch {
							return { kind: "unavailable" as const };
						}
						if (validatedCopy.account !== account) return { kind: "unavailable" as const };
						if (newest === undefined || validatedCopy.rev > newest.settings.rev) {
							newest = { settings: structuredClone(validatedCopy), source: peer };
							conflict = false;
						} else if (
							validatedCopy.rev === newest.settings.rev &&
							canonicalJson(validatedCopy) !== canonicalJson(newest.settings)
						) {
							conflict = true;
						}
					}
					if (newest === undefined) return { kind: "no_copy" as const };
					if (conflict) return { kind: "conflict" as const };
					if (mode === "observe_only") {
						return {
							kind: "would_recover" as const,
							settingsRev: newest.settings.rev,
							source: newest.source,
						};
					}
					const now = yield* Clock.currentTimeMillis;
					const written = yield* Effect.uninterruptible(
						Effect.gen(function* () {
							const res = yield* Effect.try({
								try: () => writeSettingsSync(newest.settings, new Date(now).toISOString()),
								catch: (error) => mapPolicyError(error),
							});
							if (res.applied) {
								yield* rebuildSnapshot("recovery");
							}
							return res;
						}),
					);
					if (!written.applied) return { kind: "already_present" as const };
					return {
						kind: "recovered" as const,
						settingsRev: newest.settings.rev,
						source: newest.source,
					};
				}),
			);

		const storeAuditWitness: PolicyServiceApi["storeAuditWitness"] = (point, publicKey) =>
			Effect.try({
				try: () => {
					if (!verifyAuditCheckpoint(point, publicKey)) {
						throw new PolicyServiceError({
							code: "not_authorised",
							message: "Invalid host audit checkpoint signature.",
						});
					}
					db.query(
						"INSERT OR IGNORE INTO policy_audit_witnesses (host, seq, hash, signature) VALUES (?, ?, ?, ?)",
					).run(point.host, point.seq, point.hash, point.signature);
				},
				catch: (error) => mapPolicyError(error),
			});

		const listAuditWitnesses: PolicyServiceApi["listAuditWitnesses"] = (host) =>
			Effect.try({
				try: () =>
					db
						.query<SignedAuditCheckpoint, [string]>(
							"SELECT host, seq, hash, signature FROM policy_audit_witnesses WHERE host = ? ORDER BY seq ASC, hash ASC",
						)
						.all(host),
				catch: (error) => mapPolicyError(error),
			});

		const acknowledgedAuditSeq: PolicyServiceApi["acknowledgedAuditSeq"] = (host) =>
			Effect.try({
				try: () =>
					db
						.query<{ seq: number }, [string]>(
							"SELECT seq FROM policy_audit_witnesses WHERE host = ? ORDER BY seq DESC LIMIT 1",
						)
						.get(host)?.seq ?? 0,
				catch: (error) => mapPolicyError(error),
			});

		const dispose: Effect.Effect<void> = Effect.gen(function* () {
			schedulerStopped = true;
			Deferred.doneUnsafe(schedulerWake, Exit.void);
			yield* Fiber.interrupt(holdSchedulerFiber);
			yield* held.dispose;
			yield* guard.dispose;
			yield* PubSub.shutdown(revisionPubSub);
			yield* Effect.sync(() => {
				try {
					db.transaction(() => {
						reconcileDeadSpendHoldersInTxSync();
					}).immediate();
				} catch {}
				if (ownsDb) {
					if (!isMemoryDbPath(dbPath)) {
						try {
							db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
						} catch {}
					}
					try {
						db.close();
					} catch {}
				}
				releaseDbWriterLock(writerLock);
				writerLock = undefined;
			});
		});

		return {
			preflight,
			guard,
			held,
			spend,
			effect,
			halt,
			revisionPubSub,
			getSettings,
			putSettings,
			setRule,
			removeRule,
			setPreauth,
			removePreauth,
			authoriseHireNotice,
			setCap,
			setAccess,
			applyHalt,
			evaluateCheckpoint,
			evaluateExecutive,
			recordActivity,
			listActivity,
			listPendingDistribution,
			markDistributionDelivered,
			queueCurrentSettings,
			recoverLostSettings,
			storeAuditWitness,
			listAuditWitnesses,
			acknowledgedAuditSeq,
			dispose,
		};
	});
}

export function localPolicySnapshot(context: {
	readonly rev: number;
	readonly agent: PolicyAgentIdentity;
	readonly access: PolicySnapshotData["access"];
	readonly sandbox: PolicySnapshotData["sandbox"];
	readonly attached: boolean;
	readonly localGroups: boolean;
	readonly interfaceLanguages: readonly string[];
	readonly organisationLimits?: PolicySnapshotData["organisationLimits"];
}): PolicySnapshot {
	return compilePolicySnapshot({
		rev: context.rev,
		agent: context.agent,
		access: context.access,
		sandbox: context.sandbox,
		attached: context.attached,
		rules: [],
		preauths: [],
		guard: {
			...defaultGuardSettings(context.interfaceLanguages),
			localGroups: context.localGroups,
		},
		...(context.organisationLimits !== undefined
			? { organisationLimits: context.organisationLimits }
			: {}),
	});
}
