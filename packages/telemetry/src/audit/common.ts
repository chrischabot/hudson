import { concatBytes, hexDecode, hexEncode, sha256 } from "@hudson/protocol/crypto";
import { Timing } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { RedactorService } from "../redact.ts";
import { AuditError, type AuditErrorCode, AuditFault } from "./types.ts";

export const textEncoder = new TextEncoder();

export function computeAuditChainHash(
	prevHashHex: string,
	canonicalRecordJson: string,
): Uint8Array<ArrayBuffer> {
	// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): hash exact 32-byte binary prevHash concatenated with UTF-8 canonical JSON record bytes.
	const prevBytes = hexDecode(prevHashHex);
	if (prevBytes.byteLength !== 32) {
		throw new RangeError("Audit previous hash must be 32 bytes");
	}
	return sha256(concatBytes(prevBytes, textEncoder.encode(canonicalRecordJson)));
}

type ChainLink = Record<string, unknown>;

export function* errorChain(error: unknown): Generator<ChainLink> {
	const seen = new Set<unknown>();
	const pending: unknown[] = [error];
	while (pending.length > 0) {
		const next = pending.shift();
		if (!next || typeof next !== "object" || seen.has(next)) continue;
		seen.add(next);
		yield next as ChainLink;
		if ("cause" in next) pending.push(next.cause);
		if (next instanceof AggregateError) pending.push(...next.errors);
	}
}

export function chainHas(error: unknown, test: (link: ChainLink) => boolean): boolean {
	for (const link of errorChain(error)) if (test(link)) return true;
	return false;
}

export const hasCode =
	(...codes: readonly string[]) =>
	(link: ChainLink): boolean =>
		typeof link.code === "string" && codes.includes(link.code);

const isCorruptionSignal = (link: ChainLink): boolean =>
	link instanceof AuditFault ||
	link.name === "ThreadDamagedError" ||
	hasCode("SQLITE_CORRUPT", "SQLITE_NOTADB")(link) ||
	(link instanceof Error &&
		/database disk image is malformed|file is not a database/iu.test(link.message));

export function toAuditError(
	error: unknown,
	fallbackCode: AuditErrorCode = "storage_failed",
): AuditError {
	for (const link of errorChain(error)) if (link instanceof AuditError) return link;
	for (const link of errorChain(error)) {
		if (link instanceof AuditFault) {
			return new AuditError({ code: "corrupt", message: link.message, seq: link.seq, cause: link });
		}
	}
	return new AuditError({
		code: chainHas(error, isCorruptionSignal) ? "corrupt" : fallbackCode,
		message: error instanceof Error ? error.message : String(error),
		cause: error,
	});
}

export const attempt = <A>(
	run: () => A,
	code: AuditErrorCode = "storage_failed",
): Effect.Effect<A, AuditError> =>
	Effect.try({ try: run, catch: (error) => toAuditError(error, code) });

export const stored = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, AuditError> =>
	Effect.mapError(effect, (error) => toAuditError(error, "storage_failed"));

export function invoke<A>(
	call: (signal: AbortSignal) => A | PromiseLike<A> | Effect.Effect<A, unknown>,
): Effect.Effect<A, unknown> {
	return Effect.tryPromise({ try: async (signal) => call(signal), catch: (error) => error }).pipe(
		Effect.flatMap((value) => (Effect.isEffect(value) ? value : Effect.succeed(value as A))),
	);
}

export function auditClock(): Effect.Effect<{
	readonly nowMs: () => number;
	readonly sleepMs: (ms: number) => Effect.Effect<void>;
}> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const timing = yield* Effect.serviceOption(Timing);
		return Option.isSome(timing)
			? { nowMs: timing.value.wallMs, sleepMs: timing.value.sleep }
			: {
					nowMs: () => clock.currentTimeMillisUnsafe(),
					sleepMs: (ms: number) => clock.sleep(Duration.millis(ms)),
				};
	});
}

export const julianMs = (jd: number | null | undefined): number | null =>
	typeof jd === "number" && Number.isFinite(jd) ? Math.round((jd - 2440587.5) * 86_400_000) : null;

export const nowIso = (nowMs: () => number): string => new Date(nowMs()).toISOString();

export const corrupt = (seq: number | undefined, message: string): AuditError =>
	new AuditError({ code: "corrupt", ...(seq !== undefined ? { seq } : {}), message });

export const invalidRange = (message: string): AuditError =>
	new AuditError({ code: "invalid_range", message });

export function closeOnce(
	run: Effect.Effect<void, AuditError>,
): () => Effect.Effect<void, AuditError> {
	let done: Deferred.Deferred<void, AuditError> | undefined;
	return () =>
		Effect.uninterruptible(
			Effect.suspend(() => {
				if (done) return Deferred.await(done);
				const deferred = Deferred.makeUnsafe<void, AuditError>();
				done = deferred;
				return Effect.exit(run).pipe(
					Effect.flatMap((exit) => Effect.andThen(Deferred.done(deferred, exit), exit)),
				);
			}),
		);
}

export interface ResolvedAuditRequestId {
	readonly callerRequestId: string;
	readonly storageId: string;
	readonly lookupIds: readonly [string, string];
}

export function resolveAuditRequestId(
	raw: unknown,
	redactor: Pick<RedactorService, "diagnostic">,
): ResolvedAuditRequestId {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > 256 || /\p{Cc}/u.test(raw)) {
		throw new AuditError({
			code: "invalid_input",
			message: "Audit record requires a valid bounded request ID",
		});
	}
	const normalized = raw.toWellFormed();
	const hashed = `redacted:${hexEncode(sha256(textEncoder.encode(normalized)))}`;
	// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): preserve distinct requestId identity via deterministic SHA-256 hashing when redaction mutates the ID, and search both forms on lookup so secrets registered later still deduplicate previously stored raw rows.
	return redactor.diagnostic(normalized) !== normalized
		? { callerRequestId: raw, storageId: hashed, lookupIds: [hashed, normalized] }
		: { callerRequestId: raw, storageId: normalized, lookupIds: [normalized, hashed] };
}

export interface StoredAuditRow {
	readonly seq: number;
	readonly prev_hash: Uint8Array;
	readonly hash: Uint8Array;
	readonly at: string;
	readonly kind: string;
	readonly thread: string | null;
	readonly conversation: string | null;
	readonly agent: string | null;
	readonly project: string | null;
	readonly request_id: string;
	readonly entry_id: string | null;
	readonly record: string;
}

export interface StoredTip {
	readonly seq: number;
	readonly hash: Uint8Array;
	readonly host: string | null;
}

export const HEAD_SQL =
	"SELECT seq, hash, json_extract(record, '$.host') AS host FROM audit_records ORDER BY seq DESC LIMIT 1";
export const FIRST_SQL =
	"SELECT seq, json_extract(record, '$.host') AS host FROM audit_records ORDER BY seq ASC LIMIT 1";
export const SIGNED_CHECKPOINT_SQL =
	"SELECT seq FROM audit_checkpoints WHERE seq = ? AND length(signature) >= ?";
export const BY_REQUEST_SQL =
	"SELECT seq, record FROM audit_records WHERE request_id = ? OR request_id = ? LIMIT 1";
export const ACTION_ENTRY_SQL =
	"SELECT seq FROM audit_records WHERE thread = ? AND kind = 'action' AND entry_id = ? LIMIT 1";
