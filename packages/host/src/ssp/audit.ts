import { sspMethodTable } from "@hudson/protocol/ssp";
import {
	type AuditError,
	auditCheckpointCalls,
	purgeDate,
	type SignedAuditCheckpoint,
} from "@hudson/telemetry/audit";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError, type HostCallErrorCode } from "../errors.ts";
import { ownerOnly, type SspDeps, type SspHandler, type SspHandlers } from "./context.ts";
import { makeLedgerQuery } from "./ledger.ts";

const AUDIT_CODES: Readonly<Record<AuditError["code"], HostCallErrorCode>> = {
	invalid_input: "invalid",
	invalid_range: "invalid",
	locked: "busy",
	closed: "shutting_down",
	corrupt: "unavailable",
	future_schema_version: "incompatible",
	request_conflict: "idempotency_conflict",
	signer_timeout: "unavailable",
	signer_failed: "unavailable",
	storage_failed: "unavailable",
	verification_failed: "invalid",
	purge_conflict: "conflict",
	host_mismatch: "invalid",
};

const auditError = (error: AuditError) =>
	new HostCallError({ code: AUDIT_CODES[error.code], message: error.message });

const decode = <M extends keyof typeof sspMethodTable>(method: M, params: unknown) =>
	Effect.try({
		try: () =>
			Schema.decodeUnknownSync(sspMethodTable[method].params as Schema.Decoder<unknown, never>)(
				params,
			) as Record<string, unknown>,
		catch: (error) =>
			new HostCallError({
				code: "invalid",
				message: error instanceof Error ? error.message : String(error),
			}),
	});

const optional = (params: Record<string, unknown>, keys: readonly string[]) =>
	Object.fromEntries(
		keys.flatMap((key) => (params[key] === undefined ? [] : [[key, params[key]]])),
	);

export const makeAuditHandlers = (deps: SspDeps): SspHandlers => {
	const { identity, layout, telemetry } = deps;
	const { audit, verifySignature } = telemetry;
	const signedCheckpoints = Effect.gen(function* () {
		const points: SignedAuditCheckpoint[] = [];
		for (;;) {
			const page = yield* audit.checkpoints(points.at(-1)?.seq ?? 0, 100);
			points.push(...page.checkpoints);
			if (page.checkpoints.length < 100) return points;
		}
	});
	const checkpointCalls = auditCheckpointCalls(
		layout.home,
		audit,
		async () => {
			const checkpoints = await Effect.runPromise(signedCheckpoints);
			return checkpoints.length > 0
				? { host: identity.hostId, checkpoints, verify: verifySignature }
				: undefined;
		},
		async (points: readonly SignedAuditCheckpoint[]) => ({
			host: identity.hostId,
			checkpoints: points,
			verify: verifySignature,
		}),
		verifySignature,
	);
	const checkpointCall: SspHandler = ownerOnly(({ req }) =>
		checkpointCalls({ method: req.method, params: req.params, body: new Uint8Array(0) }).pipe(
			Effect.mapError(auditError),
			Effect.map((reply) => reply?.result),
		),
	);
	return {
		"ledger.query": ownerOnly(makeLedgerQuery(deps)),
		"audit.verify": checkpointCall,
		"audit.checkpoints": checkpointCall,
		"audit.query": ownerOnly(({ params }) =>
			decode("audit.query", params).pipe(
				Effect.flatMap((p) =>
					audit
						.query({
							...optional(p, ["thread", "project", "agent", "rule", "kind", "since", "fromSeq"]),
							limit: p.limit as number,
						})
						.pipe(Effect.mapError(auditError)),
				),
			),
		),
		"audit.explain": ownerOnly(({ params }) =>
			decode("audit.explain", params).pipe(
				Effect.flatMap((p) => audit.explain(p.seq as number).pipe(Effect.mapError(auditError))),
				Effect.flatMap((explained) =>
					explained
						? Effect.succeed(explained)
						: Effect.fail(
								new HostCallError({
									code: "not_found",
									message: "No audit record has that sequence",
								}),
							),
				),
			),
		),
		"audit.purge": ownerOnly(({ params, reqId }) =>
			decode("audit.purge", params).pipe(
				Effect.flatMap((p) =>
					Effect.try({
						try: () => purgeDate(p.before as string),
						catch: (error) =>
							new HostCallError({
								code: "invalid",
								message: error instanceof Error ? error.message : String(error),
							}),
					}),
				),
				Effect.flatMap((before) =>
					audit.purge(before, reqId, identity.principalId).pipe(Effect.mapError(auditError)),
				),
			),
		),
		"audit.export.record": ownerOnly(({ params, reqId, nowMs }) =>
			decode("audit.export.record", params).pipe(
				Effect.flatMap((p) => {
					const scope = p.scope as {
						readonly kind: "account" | "project" | "thread";
						readonly project?: string;
						readonly thread?: string;
					};
					return audit
						.append([
							{
								requestId: reqId,
								record: {
									at: new Date(nowMs).toISOString(),
									kind: "export",
									outcome: "done",
									cause: { originClass: "owner" },
									reason: `Exported ${scope.kind} records with manifest ${String(p.manifestSha256)}`,
									...(scope.project !== undefined ? { project: scope.project } : {}),
									...(scope.thread !== undefined ? { thread: scope.thread } : {}),
								},
							},
						])
						.pipe(Effect.mapError(auditError));
				}),
				Effect.flatMap(([receipt]) =>
					receipt && !receipt.conflict
						? Effect.succeed({ seq: receipt.seq })
						: Effect.fail(
								new HostCallError({
									code: "idempotency_conflict",
									message: "This request already recorded a different export",
								}),
							),
				),
			),
		),
	};
};
