import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { InferenceProfileId, SessionId } from "@hudson/protocol/ids";
import { PrivatePathError } from "@hudson/store/errors";
import {
	assertPrivateDirectorySync,
	atomicPublishSync,
	ensurePrivateDirectorySync,
	syncDirectorySync,
	writeAllSync,
} from "@hudson/store/fs";
import { acquireFileLock } from "@hudson/store/lock";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
	isSubscriptionToken,
	OPENAI_ISSUER,
	OPENAI_PLAN_SCOPE,
	SessionStoreError,
} from "./types.ts";

const MAX_SESSION_RECORD_BYTES = 65_536;
const DEFAULT_KEYCHAIN_SERVICE = "hudson.inference.session";

const SAFE_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const STAGED_TMP_PATTERN = /^\.[A-Za-z0-9_-]+\.json\.[0-9a-f]+\.tmp$/u;
const VALID_SESSION_STATES = new Set(["ok", "plan_disabled", "reauth_required", "misconfigured"]);
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

type SessionBackendMode = "process-memory" | "private-files" | "keychain";
type ProtectedSessionState = "ok" | "plan_disabled" | "reauth_required" | "misconfigured";

export interface PendingRotationRecord {
	readonly accessToken: string;
	readonly refreshToken: string;
	readonly tokenId: string;
	readonly expiresAtMs: number;
	readonly receivedAtMs: number;
	readonly generation: number;
	readonly earliestRefreshAtMs?: number | null;
	readonly scope?: string;
	readonly idToken?: string;
}

export interface ProtectedSessionRecord {
	readonly sessionRef: SessionId;
	readonly profileId: InferenceProfileId;
	readonly issuer: string;
	readonly clientId: string;
	readonly accessToken: string | null;
	readonly refreshToken: string | null;
	readonly tokenId: string | null;
	readonly accountSubject: string;
	readonly email?: string;
	readonly displayName?: string;
	readonly scopes: readonly string[];
	readonly expiresAtMs: number;
	readonly earliestRefreshAtMs: number | null;
	readonly obtainedAtMs: number;
	readonly generation: number;
	readonly updatedAtMs: number;
	readonly state: ProtectedSessionState;
	readonly refusedRefreshSha256: readonly string[];
	readonly pendingRotation?: PendingRotationRecord | null;
}

interface RedactedPendingRotation {
	readonly accessToken: Redacted.Redacted<string>;
	readonly refreshToken: Redacted.Redacted<string>;
	readonly tokenId: string;
	readonly expiresAtMs: number;
	readonly receivedAtMs: number;
	readonly generation: number;
	readonly earliestRefreshAtMs?: number | null;
	readonly scope?: string;
	readonly idToken?: Redacted.Redacted<string>;
}

export interface RedactedProtectedSession {
	readonly sessionRef: SessionId;
	readonly profileId: InferenceProfileId;
	readonly issuer: string;
	readonly clientId: string;
	readonly accessToken: Redacted.Redacted<string> | null;
	readonly refreshToken: Redacted.Redacted<string> | null;
	readonly tokenId: string | null;
	readonly accountSubject: string;
	readonly email?: string;
	readonly displayName?: string;
	readonly scopes: readonly string[];
	readonly expiresAtMs: number;
	readonly earliestRefreshAtMs: number | null;
	readonly obtainedAtMs: number;
	readonly generation: number;
	readonly updatedAtMs: number;
	readonly state: ProtectedSessionState;
	readonly refusedRefreshSha256: readonly string[];
	readonly pendingRotation?: RedactedPendingRotation | null;
}

interface SecretRedactor {
	readonly registerSecret: (handle: string, value: string) => Effect.Effect<void>;
	readonly unregisterSecret: (handle: string) => Effect.Effect<void>;
}

interface SecretCustody {
	readonly retain: (value: string) => Effect.Effect<Effect.Effect<void>>;
	readonly syncValues: (scopeKey: string, values: readonly string[]) => Effect.Effect<void>;
	readonly releaseScope: (scopeKey: string) => Effect.Effect<void>;
	readonly releaseAll: Effect.Effect<void>;
}

interface SecretBackend {
	readonly get: (options: {
		readonly service: string;
		readonly name: string;
	}) => Effect.Effect<string | null, SessionStoreError> | Promise<string | null>;
	readonly set: (options: {
		readonly service: string;
		readonly name: string;
		readonly value: string;
	}) => Effect.Effect<void, SessionStoreError> | Promise<void>;
	readonly delete: (options: {
		readonly service: string;
		readonly name: string;
	}) => Effect.Effect<boolean, SessionStoreError> | Promise<boolean>;
}

interface SessionWriteOptions {
	readonly expectedGeneration?: number;
	readonly requireStrictGenerationIncrease?: boolean;
}

interface ProtectedSessionStoreOptions {
	readonly mode: SessionBackendMode;
	readonly directory?: string;
	readonly stopAt?: string;
	readonly useProcessLock?: boolean;
	readonly keychainService?: string;
	readonly secretBackend?: SecretBackend;
	readonly knownSessions?: () => Effect.Effect<readonly SessionId[]>;
	readonly redactor?: SecretRedactor;
	readonly onQuarantine?: (info: {
		readonly sessionRef: SessionId;
		readonly reason: string;
		readonly quarantinePath?: string;
	}) => Effect.Effect<void>;
}

export interface ProtectedSessionStoreService {
	readonly mode: SessionBackendMode;
	readonly list: () => Effect.Effect<readonly SessionId[], SessionStoreError>;
	readonly read: (
		ref: SessionId,
	) => Effect.Effect<ProtectedSessionRecord | null, SessionStoreError>;
	readonly readRedacted: (
		ref: SessionId,
	) => Effect.Effect<RedactedProtectedSession | null, SessionStoreError>;
	readonly write: (
		ref: SessionId,
		record: ProtectedSessionRecord,
		options?: SessionWriteOptions,
	) => Effect.Effect<ProtectedSessionRecord, SessionStoreError>;
	readonly modify: <E = never>(
		ref: SessionId,
		fn: (
			current: ProtectedSessionRecord | null,
		) => Effect.Effect<ProtectedSessionRecord, E> | ProtectedSessionRecord,
		options?: SessionWriteOptions,
	) => Effect.Effect<ProtectedSessionRecord, SessionStoreError | E>;
	readonly delete: (
		ref: SessionId,
		expectedGeneration?: number,
	) => Effect.Effect<boolean, SessionStoreError>;
}

export function computeTokenId(accessToken: string): string {
	return hexEncode(sha256(TEXT_ENCODER.encode(accessToken))).slice(0, 16);
}

export function redactToken(
	token: string,
	label = "hudson.inference.token",
): Redacted.Redacted<string> {
	return Redacted.make(token, { label });
}

function redactSessionRecord(record: ProtectedSessionRecord): RedactedProtectedSession {
	const pending = record.pendingRotation;
	const redactedPending: RedactedPendingRotation | null | undefined =
		pending === undefined
			? undefined
			: pending === null
				? null
				: {
						accessToken: redactToken(pending.accessToken, "hudson.inference.pending_access_token"),
						refreshToken: redactToken(
							pending.refreshToken,
							"hudson.inference.pending_refresh_token",
						),
						tokenId: pending.tokenId,
						expiresAtMs: pending.expiresAtMs,
						receivedAtMs: pending.receivedAtMs,
						generation: pending.generation,
						...(pending.earliestRefreshAtMs !== undefined
							? { earliestRefreshAtMs: pending.earliestRefreshAtMs }
							: {}),
						...(pending.scope !== undefined ? { scope: pending.scope } : {}),
						...(pending.idToken !== undefined
							? { idToken: redactToken(pending.idToken, "hudson.inference.pending_id_token") }
							: {}),
					};
	return {
		sessionRef: record.sessionRef,
		profileId: record.profileId,
		issuer: record.issuer,
		clientId: record.clientId,
		accessToken:
			record.accessToken !== null
				? redactToken(record.accessToken, "hudson.inference.access_token")
				: null,
		refreshToken:
			record.refreshToken !== null
				? redactToken(record.refreshToken, "hudson.inference.refresh_token")
				: null,
		tokenId: record.tokenId,
		accountSubject: record.accountSubject,
		...(record.email !== undefined ? { email: record.email } : {}),
		...(record.displayName !== undefined ? { displayName: record.displayName } : {}),
		scopes: record.scopes,
		expiresAtMs: record.expiresAtMs,
		earliestRefreshAtMs: record.earliestRefreshAtMs,
		obtainedAtMs: record.obtainedAtMs,
		generation: record.generation,
		updatedAtMs: record.updatedAtMs,
		state: record.state,
		refusedRefreshSha256: record.refusedRefreshSha256,
		...(redactedPending !== undefined ? { pendingRotation: redactedPending } : {}),
	};
}

function makeSecretCustody(redactor?: SecretRedactor): SecretCustody {
	let seq = 0;
	const activeByValue = new Map<string, { readonly handle: string; users: number }>();
	const scopeHandles = new Map<string, Map<string, Effect.Effect<void>>>();

	const retain = (value: string): Effect.Effect<Effect.Effect<void>> =>
		Effect.gen(function* () {
			if (!redactor || value.length === 0) {
				return Effect.void;
			}
			let entry = activeByValue.get(value);
			if (!entry) {
				const handle = `sh_inf_${++seq}`;
				const created = { handle, users: 1 };
				entry = created;
				activeByValue.set(value, created);
				yield* redactor.registerSecret(handle, value).pipe(
					Effect.onInterrupt(() =>
						Effect.sync(() => {
							if (activeByValue.get(value) === created && created.users <= 1) {
								activeByValue.delete(value);
							}
						}),
					),
				);
			} else {
				entry.users += 1;
			}
			const held = entry;
			let released = false;
			return Effect.suspend(() => {
				if (released) return Effect.void;
				released = true;
				held.users -= 1;
				if (held.users <= 0 && activeByValue.get(value) === held) {
					activeByValue.delete(value);
					return redactor.unregisterSecret(held.handle);
				}
				return Effect.void;
			});
		});

	const syncValues = (scopeKey: string, values: readonly string[]): Effect.Effect<void> =>
		Effect.gen(function* () {
			const desired = new Set(values.filter((value) => value.length > 0));
			const current = scopeHandles.get(scopeKey) ?? new Map<string, Effect.Effect<void>>();
			for (const value of desired) {
				if (!current.has(value)) {
					const release = yield* retain(value);
					current.set(value, release);
				}
			}
			for (const [value, release] of [...current.entries()]) {
				if (!desired.has(value)) {
					current.delete(value);
					yield* release;
				}
			}
			if (current.size === 0) {
				scopeHandles.delete(scopeKey);
			} else {
				scopeHandles.set(scopeKey, current);
			}
		});

	const releaseScope = (scopeKey: string): Effect.Effect<void> =>
		Effect.gen(function* () {
			const current = scopeHandles.get(scopeKey);
			if (!current) return;
			scopeHandles.delete(scopeKey);
			for (const release of current.values()) {
				yield* release;
			}
		});

	const releaseAll: Effect.Effect<void> = Effect.gen(function* () {
		const keys = [...scopeHandles.keys()];
		for (const key of keys) {
			yield* releaseScope(key);
		}
		if (redactor) {
			const remaining = [...activeByValue.values()];
			activeByValue.clear();
			for (const entry of remaining) {
				yield* redactor.unregisterSecret(entry.handle);
			}
		}
	});

	return {
		retain,
		syncValues,
		releaseScope,
		releaseAll,
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isSafeRef(value: string): boolean {
	return SAFE_REF_PATTERN.test(value);
}

function validatePendingRotation(
	raw: unknown,
	currentGeneration: number,
): PendingRotationRecord | null {
	if (raw === null || raw === undefined) return null;
	if (!isPlainRecord(raw)) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Pending rotation payload must be a JSON object",
		});
	}
	if (
		!isSubscriptionToken(raw.accessToken) ||
		!isSubscriptionToken(raw.refreshToken) ||
		typeof raw.tokenId !== "string" ||
		raw.tokenId.length === 0 ||
		!isNonNegativeSafeInt(raw.expiresAtMs) ||
		!isNonNegativeSafeInt(raw.receivedAtMs) ||
		!isPositiveSafeInt(raw.generation) ||
		raw.generation <= currentGeneration
	) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Pending rotation payload contains invalid fields or non-advancing generation",
		});
	}
	if (
		raw.earliestRefreshAtMs !== undefined &&
		raw.earliestRefreshAtMs !== null &&
		!isNonNegativeSafeInt(raw.earliestRefreshAtMs)
	) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Pending rotation earliestRefreshAtMs is invalid",
		});
	}
	if (raw.scope !== undefined && typeof raw.scope !== "string") {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Pending rotation scope must be a string",
		});
	}
	if (raw.idToken !== undefined && (typeof raw.idToken !== "string" || raw.idToken.length === 0)) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Pending rotation idToken must be a non-empty string",
		});
	}
	return {
		accessToken: raw.accessToken,
		refreshToken: raw.refreshToken,
		tokenId: raw.tokenId,
		expiresAtMs: raw.expiresAtMs,
		receivedAtMs: raw.receivedAtMs,
		generation: raw.generation,
		...(raw.earliestRefreshAtMs !== undefined
			? { earliestRefreshAtMs: raw.earliestRefreshAtMs as number | null }
			: {}),
		...(raw.scope !== undefined ? { scope: raw.scope } : {}),
		...(raw.idToken !== undefined ? { idToken: raw.idToken } : {}),
	};
}

function validateProtectedSessionRecordSync(
	raw: unknown,
	expectedRef?: SessionId,
): ProtectedSessionRecord {
	if (!isPlainRecord(raw)) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record must be a JSON object",
		});
	}
	if (typeof raw.sessionRef !== "string" || !isSafeRef(raw.sessionRef)) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record has invalid sessionRef",
		});
	}
	if (expectedRef !== undefined && raw.sessionRef !== expectedRef) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record sessionRef does not match key",
		});
	}
	if (typeof raw.profileId !== "string" || raw.profileId.length === 0) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record has invalid profileId",
		});
	}
	const issuer = raw.issuer;
	if (issuer !== OPENAI_ISSUER) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record has invalid issuer",
		});
	}
	if (typeof raw.clientId !== "string" || raw.clientId.length === 0) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record has invalid clientId",
		});
	}
	if (raw.accessToken !== null && !isSubscriptionToken(raw.accessToken)) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record accessToken must be null or a non-empty string",
		});
	}
	if (raw.refreshToken !== null && !isSubscriptionToken(raw.refreshToken)) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record refreshToken must be null or a non-empty string",
		});
	}
	if (raw.tokenId !== null && (typeof raw.tokenId !== "string" || raw.tokenId.length === 0)) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record tokenId must be null or a non-empty string",
		});
	}
	if (typeof raw.accountSubject !== "string" || raw.accountSubject.length === 0) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record has invalid accountSubject",
		});
	}
	if (raw.email !== undefined && typeof raw.email !== "string") {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record email must be a string",
		});
	}
	if (raw.displayName !== undefined && typeof raw.displayName !== "string") {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record displayName must be a string",
		});
	}
	if (
		!Array.isArray(raw.scopes) ||
		!raw.scopes.every((s) => typeof s === "string") ||
		(raw.state === "ok" && !raw.scopes.includes(OPENAI_PLAN_SCOPE))
	) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record scopes must be a string array",
		});
	}
	if (
		!isNonNegativeSafeInt(raw.expiresAtMs) ||
		!isNonNegativeSafeInt(raw.obtainedAtMs) ||
		!isPositiveSafeInt(raw.generation) ||
		!isNonNegativeSafeInt(raw.updatedAtMs)
	) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record timestamps or generation are invalid",
		});
	}
	if (raw.earliestRefreshAtMs !== null && !isNonNegativeSafeInt(raw.earliestRefreshAtMs)) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record earliestRefreshAtMs is invalid",
		});
	}
	if (typeof raw.state !== "string" || !VALID_SESSION_STATES.has(raw.state)) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record state is invalid",
		});
	}
	if (
		!Array.isArray(raw.refusedRefreshSha256) ||
		!raw.refusedRefreshSha256.every((d) => typeof d === "string")
	) {
		throw new SessionStoreError({
			code: "corrupt",
			message: "Protected session record refusedRefreshSha256 must be a string array",
		});
	}
	const pendingRotation =
		raw.pendingRotation !== undefined
			? validatePendingRotation(raw.pendingRotation, raw.generation)
			: undefined;

	return {
		sessionRef: raw.sessionRef as SessionId,
		profileId: raw.profileId as InferenceProfileId,
		issuer,
		clientId: raw.clientId,
		accessToken: raw.accessToken,
		refreshToken: raw.refreshToken,
		tokenId: raw.tokenId,
		accountSubject: raw.accountSubject,
		...(raw.email !== undefined ? { email: raw.email } : {}),
		...(raw.displayName !== undefined ? { displayName: raw.displayName } : {}),
		scopes: [...raw.scopes],
		expiresAtMs: raw.expiresAtMs,
		earliestRefreshAtMs: raw.earliestRefreshAtMs,
		obtainedAtMs: raw.obtainedAtMs,
		generation: raw.generation,
		updatedAtMs: raw.updatedAtMs,
		state: raw.state as ProtectedSessionState,
		refusedRefreshSha256: [...raw.refusedRefreshSha256],
		...(pendingRotation !== undefined ? { pendingRotation } : {}),
	};
}

function validateProtectedSessionRecord(
	raw: unknown,
	expectedRef?: SessionId,
): Effect.Effect<ProtectedSessionRecord, SessionStoreError> {
	return Effect.try({
		try: () => validateProtectedSessionRecordSync(raw, expectedRef),
		catch: (error) =>
			error instanceof SessionStoreError
				? error
				: new SessionStoreError({
						code: "corrupt",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

function isErrno(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function collectRecordSecrets(record: ProtectedSessionRecord): string[] {
	const values: string[] = [];
	if (record.accessToken) values.push(record.accessToken);
	if (record.refreshToken) values.push(record.refreshToken);
	if (record.pendingRotation?.accessToken) values.push(record.pendingRotation.accessToken);
	if (record.pendingRotation?.refreshToken) values.push(record.pendingRotation.refreshToken);
	if (record.pendingRotation?.idToken) values.push(record.pendingRotation.idToken);
	return values;
}

interface InternalBackend {
	readonly list: () => Effect.Effect<readonly SessionId[], SessionStoreError>;
	readonly readRaw: (ref: SessionId) => Effect.Effect<string | null, SessionStoreError>;
	readonly writeRaw: (ref: SessionId, payload: string) => Effect.Effect<void, SessionStoreError>;
	readonly deleteRaw: (ref: SessionId) => Effect.Effect<boolean, SessionStoreError>;
	readonly quarantine: (
		ref: SessionId,
		nowMs: number,
		reason: string,
	) => Effect.Effect<string | undefined, SessionStoreError>;
}

function makeMemoryInternalBackend(): InternalBackend {
	const rows = new Map<string, string>();
	const quarantined = new Map<string, string>();
	return {
		list: () => Effect.sync(() => [...rows.keys()] as SessionId[]),
		readRaw: (ref) => Effect.sync(() => rows.get(ref) ?? null),
		writeRaw: (ref, payload) =>
			Effect.sync(() => {
				rows.set(ref, payload);
			}),
		deleteRaw: (ref) => Effect.sync(() => rows.delete(ref)),
		quarantine: (ref, nowMs) =>
			Effect.sync(() => {
				const existing = rows.get(ref);
				const key = `${ref}.corrupt-${nowMs}`;
				if (existing !== undefined) {
					quarantined.set(key, existing);
					rows.delete(ref);
				}
				return key;
			}),
	};
}

function toSecretBackendEffect<A>(
	result: Effect.Effect<A, SessionStoreError> | Promise<A>,
	action: string,
): Effect.Effect<A, SessionStoreError> {
	if (Effect.isEffect(result)) return result;
	return Effect.tryPromise({
		try: () => result,
		catch: (error) =>
			error instanceof SessionStoreError
				? error
				: new SessionStoreError({
						code: "io_failed",
						message: `Keychain backend ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
					}),
	});
}

function makeBunSecretsBackend(): SecretBackend {
	return {
		get: ({ service, name }) =>
			Effect.tryPromise({
				try: () => Bun.secrets.get({ service, name }),
				catch: (error) =>
					new SessionStoreError({
						code: "io_failed",
						message: `Bun.secrets.get failed: ${error instanceof Error ? error.message : String(error)}`,
					}),
			}),
		set: ({ service, name, value }) =>
			Effect.tryPromise({
				try: () => Bun.secrets.set({ service, name, value }),
				catch: (error) =>
					new SessionStoreError({
						code: "io_failed",
						message: `Bun.secrets.set failed: ${error instanceof Error ? error.message : String(error)}`,
					}),
			}),
		delete: ({ service, name }) =>
			Effect.tryPromise({
				try: () => Bun.secrets.delete({ service, name }),
				catch: (error) =>
					new SessionStoreError({
						code: "io_failed",
						message: `Bun.secrets.delete failed: ${error instanceof Error ? error.message : String(error)}`,
					}),
			}),
	};
}

function makeKeychainInternalBackend(
	backend: SecretBackend,
	service: string,
	knownSessions?: () => Effect.Effect<readonly SessionId[]>,
): InternalBackend {
	const tracked = new Set<SessionId>();
	return {
		list: () =>
			Effect.gen(function* () {
				const known = knownSessions ? yield* knownSessions() : [];
				const candidates = new Set<SessionId>([...known, ...tracked]);
				const present: SessionId[] = [];
				for (const ref of candidates) {
					const val = yield* toSecretBackendEffect(backend.get({ service, name: ref }), "get");
					if (val !== null) present.push(ref);
				}
				return present;
			}),
		readRaw: (ref) => toSecretBackendEffect(backend.get({ service, name: ref }), "get"),
		writeRaw: (ref, payload) =>
			Effect.gen(function* () {
				yield* toSecretBackendEffect(backend.set({ service, name: ref, value: payload }), "set");
				tracked.add(ref);
			}),
		deleteRaw: (ref) =>
			Effect.gen(function* () {
				const removed = yield* toSecretBackendEffect(
					backend.delete({ service, name: ref }),
					"delete",
				);
				tracked.delete(ref);
				return removed !== false;
			}),
		quarantine: (ref, nowMs) =>
			Effect.gen(function* () {
				const existing = yield* toSecretBackendEffect(backend.get({ service, name: ref }), "get");
				let suffix = 0;
				let name = `${ref}.corrupt-${nowMs}`;
				while ((yield* toSecretBackendEffect(backend.get({ service, name }), "get")) !== null) {
					name = `${ref}.corrupt-${nowMs}-${++suffix}`;
				}
				if (existing !== null) {
					yield* toSecretBackendEffect(backend.set({ service, name, value: existing }), "set");
					yield* toSecretBackendEffect(backend.delete({ service, name: ref }), "delete");
				}
				tracked.delete(ref);
				return name;
			}),
	};
}

function cleanupStagedTempFilesSync(canonicalDir: string): void {
	const uid = process.getuid?.();
	let changed = false;
	for (const entry of readdirSync(canonicalDir)) {
		if (!STAGED_TMP_PATTERN.test(entry)) continue;
		const fullPath = join(canonicalDir, entry);
		const st = lstatSync(fullPath, { throwIfNoEntry: false });
		if (!st) continue;
		if (!st.isFile() || st.uid !== uid || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600) {
			continue;
		}
		unlinkSync(fullPath);
		changed = true;
	}
	if (changed) syncDirectorySync(canonicalDir);
}

function quarantinePrivateFileSync(
	canonicalDir: string,
	filePath: string,
	nowMs: number,
): string | undefined {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st) return undefined;
	let quarantinePath: string | undefined;
	if (st.isFile() && !st.isSymbolicLink()) {
		let bytes = new Uint8Array(0);
		let srcFd: number | undefined;
		try {
			srcFd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			const buf = Buffer.alloc(Math.min(Math.max(st.size, 0), MAX_SESSION_RECORD_BYTES));
			let offset = 0;
			while (offset < buf.length) {
				const readCount = readSync(srcFd, buf, offset, buf.length - offset, offset);
				if (readCount <= 0) break;
				offset += readCount;
			}
			bytes = new Uint8Array(buf.subarray(0, offset));
		} catch {
			bytes = new Uint8Array(0);
		} finally {
			if (srcFd !== undefined) closeSync(srcFd);
		}
		for (let i = 0; ; i++) {
			const candidate = `${filePath}.corrupt-${nowMs}${i > 0 ? `-${i}` : ""}`;
			let dstFd: number | undefined;
			try {
				dstFd = openSync(
					candidate,
					constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
					0o600,
				);
				writeAllSync(dstFd, bytes, candidate);
				// invariant(02-agent-runner-inference-and-harnesses §Store and serve): quarantine copies are frozen to mode 0400 and fsynced before removing the corrupt active record.
				fchmodSync(dstFd, 0o400);
				fsyncSync(dstFd);
				quarantinePath = candidate;
				break;
			} catch (error) {
				if (isErrno(error, "EEXIST")) continue;
				throw error;
			} finally {
				if (dstFd !== undefined) closeSync(dstFd);
			}
		}
	}
	try {
		unlinkSync(filePath);
	} catch (error) {
		if (!isErrno(error, "ENOENT")) throw error;
	}
	syncDirectorySync(canonicalDir);
	return quarantinePath;
}

function readBoundedFileSync(filePath: string, expectedUid: number): string {
	let fd: number;
	try {
		fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	} catch (error) {
		if (isErrno(error, "ELOOP") || isErrno(error, "EACCES")) {
			throw new SessionStoreError({
				code: "corrupt",
				path: filePath,
				message: `Non-private or symlinked session file rejected at ${filePath}`,
			});
		}
		throw error;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.uid !== expectedUid || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600) {
			throw new SessionStoreError({
				code: "corrupt",
				path: filePath,
				message: `Session file failed privacy invariants (mode/uid/nlink) at ${filePath}`,
			});
		}
		if (st.size > MAX_SESSION_RECORD_BYTES) {
			throw new SessionStoreError({
				code: "corrupt",
				path: filePath,
				message: `Session file exceeds maximum size of ${MAX_SESSION_RECORD_BYTES} bytes`,
			});
		}
		const buffer = Buffer.alloc(MAX_SESSION_RECORD_BYTES + 1);
		let offset = 0;
		while (offset < buffer.length) {
			const bytesRead = readSync(fd, buffer, offset, buffer.length - offset, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		if (offset > MAX_SESSION_RECORD_BYTES) {
			throw new SessionStoreError({
				code: "corrupt",
				path: filePath,
				message: `Session file exceeded maximum size while reading`,
			});
		}
		let parsed: unknown;
		try {
			const text = TEXT_DECODER.decode(buffer.subarray(0, offset));
			parsed = JSON.parse(text);
		} catch (error) {
			throw new SessionStoreError({
				code: "corrupt",
				path: filePath,
				message: `Malformed session file JSON at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
		if (
			!isPlainRecord(parsed) ||
			parsed.v !== 1 ||
			parsed.kind !== "hudson.session" ||
			parsed.enc !== "none" ||
			!("record" in parsed)
		) {
			throw new SessionStoreError({
				code: "corrupt",
				path: filePath,
				message: `Malformed session file envelope at ${filePath}`,
			});
		}
		return JSON.stringify(parsed.record);
	} finally {
		closeSync(fd);
	}
}

function makePrivateFilesInternalBackend(
	directory: string,
	stopAt?: string,
): Effect.Effect<
	{ readonly backend: InternalBackend; readonly canonicalDir: string },
	SessionStoreError
> {
	return Effect.try({
		try: () => {
			const dirIdentity = ensurePrivateDirectorySync(directory, {
				recursive: true,
				...(stopAt !== undefined ? { stopAt } : {}),
			});
			const canonicalDir = dirIdentity.canonicalPath;
			const expectedUid = process.getuid?.();
			if (expectedUid === undefined) {
				throw new SessionStoreError({
					code: "permission_denied",
					path: canonicalDir,
					message: "POSIX uid unavailable for private session store",
				});
			}
			const filePathFor = (ref: SessionId): string => {
				if (!isSafeRef(ref)) {
					throw new SessionStoreError({
						code: "corrupt",
						message: "Invalid session reference format",
					});
				}
				return join(canonicalDir, `${ref}.json`);
			};
			const backend: InternalBackend = {
				list: () =>
					Effect.try({
						try: () => {
							assertPrivateDirectorySync(canonicalDir, stopAt);
							const names = readdirSync(canonicalDir);
							const refs: SessionId[] = [];
							for (const name of names) {
								if (!name.endsWith(".json")) continue;
								const stem = name.slice(0, -5);
								if (isSafeRef(stem)) refs.push(stem as SessionId);
							}
							return refs;
						},
						catch: (error) => mapFsError(error, canonicalDir),
					}),
				readRaw: (ref) =>
					Effect.try({
						try: () => {
							assertPrivateDirectorySync(canonicalDir, stopAt);
							const filePath = filePathFor(ref);
							const st = lstatSync(filePath, { throwIfNoEntry: false });
							if (!st) return null;
							return readBoundedFileSync(filePath, expectedUid);
						},
						catch: (error) => mapFsError(error, directory),
					}),
				writeRaw: (ref, payload) =>
					Effect.try({
						try: () => {
							assertPrivateDirectorySync(canonicalDir, stopAt);
							const filePath = filePathFor(ref);
							const envelope = `{"v":1,"kind":"hudson.session","enc":"none","record":${payload}}\n`;
							if (Buffer.byteLength(envelope, "utf8") > MAX_SESSION_RECORD_BYTES) {
								throw new SessionStoreError({
									code: "corrupt",
									path: filePath,
									message: `Session record exceeds ${MAX_SESSION_RECORD_BYTES} byte limit`,
								});
							}
							const existing = lstatSync(filePath, { throwIfNoEntry: false });
							if (existing) {
								if (
									existing.isSymbolicLink() ||
									!existing.isFile() ||
									existing.uid !== expectedUid ||
									existing.nlink !== 1 ||
									(existing.mode & 0o7777) !== 0o600
								) {
									throw new SessionStoreError({
										code: "permission_denied",
										path: filePath,
										message: `Existing session file failed privacy check at ${filePath}`,
									});
								}
							}
							atomicPublishSync(filePath, envelope, stopAt ?? canonicalDir);
						},
						catch: (error) => mapFsError(error, directory),
					}),
				deleteRaw: (ref) =>
					Effect.try({
						try: () => {
							assertPrivateDirectorySync(canonicalDir, stopAt);
							const filePath = filePathFor(ref);
							try {
								unlinkSync(filePath);
								syncDirectorySync(canonicalDir);
								return true;
							} catch (error) {
								if (isErrno(error, "ENOENT")) return false;
								throw error;
							}
						},
						catch: (error) => mapFsError(error, directory),
					}),
				quarantine: (ref, nowMs) =>
					Effect.try({
						try: () => {
							const filePath = filePathFor(ref);
							return quarantinePrivateFileSync(canonicalDir, filePath, nowMs);
						},
						catch: (error) => mapFsError(error, directory),
					}),
			};
			return { backend, canonicalDir };
		},
		catch: (error) => mapFsError(error, directory),
	});
}

function mapFsError(error: unknown, path: string): SessionStoreError {
	if (error instanceof SessionStoreError) return error;
	if (error instanceof PrivatePathError) {
		if (
			error.code === "bad_owner" ||
			error.code === "bad_mode" ||
			error.code === "symlink" ||
			error.code === "not_regular_file" ||
			error.code === "nlink_mismatch"
		) {
			return new SessionStoreError({
				code: "permission_denied",
				path: error.path,
				message: error.message,
			});
		}
		return new SessionStoreError({
			code: "io_failed",
			path: error.path,
			message: error.message,
		});
	}
	return new SessionStoreError({
		code: "io_failed",
		path,
		message: error instanceof Error ? error.message : String(error),
	});
}

export function makeProtectedSessionStore(
	options: ProtectedSessionStoreOptions,
): Effect.Effect<ProtectedSessionStoreService, SessionStoreError, Scope.Scope> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const custody = makeSecretCustody(options.redactor);
		yield* Effect.addFinalizer(() => custody.releaseAll);

		let backend: InternalBackend;
		if (options.mode === "process-memory") {
			backend = makeMemoryInternalBackend();
		} else if (options.mode === "private-files") {
			if (!options.directory) {
				return yield* Effect.fail(
					new SessionStoreError({
						code: "io_failed",
						message: "Private file session store requires a directory path",
					}),
				);
			}
			const privateFiles = yield* makePrivateFilesInternalBackend(
				options.directory,
				options.stopAt,
			);
			backend = privateFiles.backend;
			if (options.useProcessLock) {
				const lockPath = join(privateFiles.canonicalDir, ".lock");
				yield* acquireFileLock(lockPath, "exclusive").pipe(
					Effect.mapError((error) =>
						error._tag === "LockHeldError"
							? new SessionStoreError({
									code: "lock_held",
									path: lockPath,
									message: error.message,
								})
							: mapFsError(error, lockPath),
					),
				);
			}
			yield* Effect.try({
				try: () => {
					cleanupStagedTempFilesSync(privateFiles.canonicalDir);
				},
				catch: (error) => mapFsError(error, privateFiles.canonicalDir),
			});
		} else {
			const secretBackend = options.secretBackend ?? makeBunSecretsBackend();
			backend = makeKeychainInternalBackend(
				secretBackend,
				options.keychainService ?? DEFAULT_KEYCHAIN_SERVICE,
				options.knownSessions,
			);
		}

		const semaphores = new Map<string, Semaphore.Semaphore>();
		const semaphoreFor = (ref: SessionId): Semaphore.Semaphore => {
			let sem = semaphores.get(ref);
			if (!sem) {
				sem = Semaphore.makeUnsafe(1);
				semaphores.set(ref, sem);
			}
			return sem;
		};

		const readUnlocked = (
			ref: SessionId,
		): Effect.Effect<ProtectedSessionRecord | null, SessionStoreError> =>
			Effect.gen(function* () {
				const rawOutcome = yield* Effect.result(backend.readRaw(ref));
				if (rawOutcome._tag === "Failure") {
					const err = rawOutcome.failure;
					if (err.code === "corrupt") {
						const nowMs = clock.currentTimeMillisUnsafe();
						const quarantinePath = yield* backend.quarantine(ref, nowMs, err.message);
						yield* custody.releaseScope(ref);
						if (options.onQuarantine) {
							yield* options.onQuarantine({
								sessionRef: ref,
								reason: err.message,
								...(quarantinePath !== undefined ? { quarantinePath } : {}),
							});
						}
						return yield* Effect.fail(
							new SessionStoreError({
								code: "quarantined",
								...(quarantinePath !== undefined ? { path: quarantinePath } : {}),
								message: `Quarantined corrupt or non-private session record ${ref}: ${err.message}`,
							}),
						);
					}
					return yield* Effect.fail(err);
				}
				const raw = rawOutcome.success;
				if (raw === null) {
					yield* custody.releaseScope(ref);
					return null;
				}
				if (Buffer.byteLength(raw, "utf8") > MAX_SESSION_RECORD_BYTES) {
					const nowMs = clock.currentTimeMillisUnsafe();
					const quarantinePath = yield* backend.quarantine(ref, nowMs, "record_too_large");
					yield* custody.releaseScope(ref);
					if (options.onQuarantine) {
						yield* options.onQuarantine({
							sessionRef: ref,
							reason: "record_too_large",
							...(quarantinePath !== undefined ? { quarantinePath } : {}),
						});
					}
					return yield* Effect.fail(
						new SessionStoreError({
							code: "quarantined",
							...(quarantinePath !== undefined ? { path: quarantinePath } : {}),
							message: `Quarantined oversized session record ${ref}`,
						}),
					);
				}
				const parsedOutcome = yield* Effect.result(
					Effect.try({
						try: () => validateProtectedSessionRecordSync(JSON.parse(raw), ref),
						catch: (error) =>
							error instanceof SessionStoreError
								? error
								: new SessionStoreError({
										code: "corrupt",
										message: error instanceof Error ? error.message : String(error),
									}),
					}),
				);
				if (parsedOutcome._tag === "Failure") {
					const nowMs = clock.currentTimeMillisUnsafe();
					const quarantinePath = yield* backend.quarantine(
						ref,
						nowMs,
						parsedOutcome.failure.message,
					);
					yield* custody.releaseScope(ref);
					if (options.onQuarantine) {
						yield* options.onQuarantine({
							sessionRef: ref,
							reason: parsedOutcome.failure.message,
							...(quarantinePath !== undefined ? { quarantinePath } : {}),
						});
					}
					return yield* Effect.fail(
						new SessionStoreError({
							code: "quarantined",
							...(quarantinePath !== undefined ? { path: quarantinePath } : {}),
							message: `Quarantined invalid session record ${ref}: ${parsedOutcome.failure.message}`,
						}),
					);
				}
				const validated = parsedOutcome.success;
				yield* custody.syncValues(ref, collectRecordSecrets(validated));
				return validated;
			});

		const writeUnlocked = (
			ref: SessionId,
			existing: ProtectedSessionRecord | null,
			candidate: ProtectedSessionRecord,
			writeOptions?: SessionWriteOptions,
		): Effect.Effect<ProtectedSessionRecord, SessionStoreError> =>
			Effect.gen(function* () {
				const validated = yield* validateProtectedSessionRecord(candidate, ref);
				if (writeOptions?.expectedGeneration !== undefined) {
					const actualGeneration = existing?.generation;
					if (actualGeneration !== writeOptions.expectedGeneration) {
						return yield* Effect.fail(
							new SessionStoreError({
								code: "generation_conflict",
								message: `Expected session generation ${writeOptions.expectedGeneration}, found ${String(actualGeneration)}`,
							}),
						);
					}
				}
				// invariant(02-agent-runner-inference-and-harnesses §Store and serve): session generations must never regress on write.
				if (existing !== null) {
					if (
						validated.generation < existing.generation ||
						(writeOptions?.requireStrictGenerationIncrease &&
							validated.generation <= existing.generation)
					) {
						return yield* Effect.fail(
							new SessionStoreError({
								code: "generation_conflict",
								message: `Refusing to write stale generation ${validated.generation} over ${existing.generation}`,
							}),
						);
					}
				}
				const json = JSON.stringify(validated);
				if (Buffer.byteLength(json, "utf8") > MAX_SESSION_RECORD_BYTES) {
					return yield* Effect.fail(
						new SessionStoreError({
							code: "corrupt",
							message: `Serialized session record exceeds ${MAX_SESSION_RECORD_BYTES} byte limit`,
						}),
					);
				}
				yield* backend.writeRaw(ref, json);
				yield* custody.syncValues(ref, collectRecordSecrets(validated));
				return validated;
			});

		const read: ProtectedSessionStoreService["read"] = (ref) =>
			semaphoreFor(ref).withPermit(readUnlocked(ref));

		const readRedacted: ProtectedSessionStoreService["readRedacted"] = (ref) =>
			read(ref).pipe(Effect.map((row) => (row === null ? null : redactSessionRecord(row))));

		const write: ProtectedSessionStoreService["write"] = (ref, record, writeOptions) =>
			semaphoreFor(ref).withPermit(
				Effect.gen(function* () {
					const existing = yield* readUnlocked(ref);
					return yield* writeUnlocked(ref, existing, record, writeOptions);
				}),
			);

		const modify: ProtectedSessionStoreService["modify"] = <E = never>(
			ref: SessionId,
			fn: (
				current: ProtectedSessionRecord | null,
			) => Effect.Effect<ProtectedSessionRecord, E> | ProtectedSessionRecord,
			writeOptions?: SessionWriteOptions,
		): Effect.Effect<ProtectedSessionRecord, SessionStoreError | E> =>
			semaphoreFor(ref).withPermit(
				Effect.gen(function* () {
					const existing = yield* readUnlocked(ref);
					const computed = fn(existing);
					const next = Effect.isEffect(computed) ? yield* computed : computed;
					return yield* writeUnlocked(ref, existing, next, writeOptions);
				}),
			);

		const remove: ProtectedSessionStoreService["delete"] = (ref, expectedGeneration) =>
			semaphoreFor(ref).withPermit(
				Effect.gen(function* () {
					if (expectedGeneration !== undefined) {
						const current = yield* readUnlocked(ref);
						if (current === null || current.generation !== expectedGeneration) {
							return false;
						}
					}
					const deleted = yield* backend.deleteRaw(ref);
					yield* custody.releaseScope(ref);
					return deleted;
				}),
			);

		return {
			mode: options.mode,
			list: () => backend.list(),
			read,
			readRedacted,
			write,
			modify,
			delete: remove,
		};
	});
}
