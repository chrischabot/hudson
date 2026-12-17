import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { attempt, invoke, stored, toAuditError } from "./common.ts";
import {
	AUDIT_QUERY_MAX_LIMIT,
	type AuditCheckpointDestination,
	AuditError,
	type AuditLedgerService,
	type AuditSignatureVerifier,
	type AuditSspCallRequest,
	type AuditWitnesses,
	type SignedAuditCheckpoint,
} from "./types.ts";
import { verifyAuditChain } from "./verify.ts";

export function publishAuditCheckpoints(
	ledger: Pick<AuditLedgerService, "checkpoints"> &
		Partial<Pick<AuditLedgerService, "markCheckpointsPublished">>,
	host: string,
	destination: AuditCheckpointDestination,
): Effect.Effect<number, AuditError> {
	return Effect.gen(function* () {
		let after = yield* stored(invoke((signal) => destination.acknowledged(host, signal)));
		for (;;) {
			const page = yield* ledger.checkpoints(after, 100);
			const last = page.checkpoints.at(-1);
			if (!last) return after;
			if (page.checkpoints.some((point) => point.host !== host)) {
				return yield* Effect.fail(
					new AuditError({
						code: "host_mismatch",
						message: "Audit checkpoint publication crossed hosts",
					}),
				);
			}
			yield* stored(invoke((signal) => destination.store(host, page.checkpoints, signal)));
			after = last.seq;
			if (ledger.markCheckpointsPublished) yield* ledger.markCheckpointsPublished(after);
			if (page.checkpoints.length < 100) return after;
		}
	});
}

export function auditCheckpointCalls(
	home: string,
	ledger: Pick<AuditLedgerService, "checkpoints">,
	witnesses?: (signal: AbortSignal) => Promise<AuditWitnesses | undefined>,
	deviceWitnesses?: (
		points: readonly SignedAuditCheckpoint[],
		signal: AbortSignal,
	) => Promise<AuditWitnesses>,
	verifySignature?: AuditSignatureVerifier,
): (
	call: AuditSspCallRequest,
) => Effect.Effect<{ readonly result: unknown } | undefined, AuditError> {
	return (call) =>
		Effect.gen(function* () {
			if (call.method !== "audit.verify" && call.method !== "audit.checkpoints") return undefined;
			if (call.projectGrant !== undefined || call.body.byteLength > 0) {
				return yield* Effect.fail(
					new AuditError({
						code: "invalid_input",
						message: "Audit checkpoints require an owner session with inline parameters",
					}),
				);
			}
			const paramsSchema = sspMethodTable[call.method].params as Schema.Decoder<unknown, never>;
			const decoded = yield* attempt(
				() => Schema.decodeUnknownSync(paramsSchema)(call.params),
				"invalid_input",
			);
			if (call.method === "audit.checkpoints") {
				const params = decoded as { readonly afterSeq?: number; readonly limit?: number };
				return {
					result: yield* ledger.checkpoints(
						params.afterSeq ?? 0,
						params.limit ?? AUDIT_QUERY_MAX_LIMIT,
					),
				};
			}
			const received = (decoded as { readonly checkpoints?: readonly SignedAuditCheckpoint[] })
				.checkpoints;
			const verificationFailed = (error: unknown) => toAuditError(error, "verification_failed");
			const external = witnesses
				? yield* Effect.mapError(invoke(witnesses), verificationFailed)
				: undefined;
			if (!received || received.length === 0) {
				return { result: yield* verifyAuditChain(home, external, verifySignature) };
			}
			if (!deviceWitnesses) {
				return yield* Effect.fail(
					new AuditError({
						code: "verification_failed",
						message: "No trusted verifier for device checkpoints",
					}),
				);
			}
			const device = yield* Effect.mapError(
				invoke((signal) => deviceWitnesses(received, signal)),
				verificationFailed,
			);
			if (external && external.host !== device.host) {
				return yield* Effect.fail(
					new AuditError({
						code: "host_mismatch",
						message: "Independent checkpoints belong to different hosts",
					}),
				);
			}
			const proof = yield* verifyAuditChain(
				home,
				{ ...device, checkpoints: [...device.checkpoints, ...(external?.checkpoints ?? [])] },
				verifySignature,
			);
			return { result: { ...proof, deviceCheckpointsReceived: received.length } };
		});
}
