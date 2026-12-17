import { HostId, ThreadId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError, type HostRecoveryError } from "../errors.ts";
import { ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";

const refusal: Record<HostRecoveryError["code"], HostCallError["code"]> = {
	corrupt: "unavailable",
	conflict: "conflict",
	both_copies_present: "conflict",
	not_found: "not_found",
	peer_required: "not_found",
	unauthorized_peer: "forbidden",
	digest_mismatch: "conflict",
	salvage_read_only: "forbidden",
	unsafe_path: "invalid",
	io: "unavailable",
};
const refuse = (error: HostRecoveryError) =>
	new HostCallError({ code: refusal[error.code], message: error.message });
const decode = <S extends Schema.Top & { DecodingServices: never }>(schema: S, value: unknown) =>
	Schema.decodeUnknownEffect(schema)(value).pipe(
		Effect.mapError((error) => new HostCallError({ code: "invalid", message: error.message })),
	);

export const makeRecoveryHandlers = ({ recovery }: SspDeps): SspHandlers => ({
	"thread.recover": ownerOnly(({ params }) =>
		Effect.gen(function* () {
			const req = yield* decode(
				Schema.Struct({ threadId: ThreadId, peerHostId: Schema.optionalKey(HostId) }),
				params,
			);
			if (req.peerHostId !== undefined)
				return yield* new HostCallError({
					code: "unsupported",
					message:
						"Thread snapshots are kept only on the host that owns the thread; restore from this host's verified local snapshots",
				});
			const restored = yield* recovery.restoreThread(req.threadId).pipe(Effect.mapError(refuse));
			return {
				threadId: restored.threadId,
				outcome: "restored",
				source: restored.sourceId,
				sha256: restored.sha256,
				placementEpoch: restored.placementEpoch,
			};
		}),
	),
	"recovery.snapshot.read": ownerOnly(({ params }) =>
		Effect.gen(function* () {
			const req = yield* decode(
				Schema.Struct({
					threadId: ThreadId,
					epoch: Schema.Int.check(Schema.isGreaterThan(0)),
					manifestSha256: Schema.optionalKey(Schema.String),
					offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
				}),
				params,
			);
			return yield* recovery.readSnapshot(req).pipe(Effect.mapError(refuse));
		}),
	),
});
