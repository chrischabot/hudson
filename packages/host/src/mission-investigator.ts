import type { CatalogueServiceApi } from "@hudson/inference/catalogue";
import type { InvestigatorSlice } from "@hudson/project/investigator";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { admitDeliverySync } from "./deliveries.ts";
import type { HostCallError } from "./errors.ts";
import { missionPhase } from "./mission-phase.ts";
import { missionDenied as denied, missionInvalid as invalid } from "./mission-tools.ts";

export function makeInvestigatorSlice({
	catalogue,
	hooks,
	read,
	unload,
	version,
	write,
}: {
	readonly catalogue: CatalogueServiceApi;
	readonly hooks: { readonly onDeliveryWake?: () => void } | undefined;
	readonly read: <A>(fn: (tx: SqliteReadSyncTx) => A) => Effect.Effect<A, HostCallError>;
	readonly unload: (thread: string) => Effect.Effect<void, HostCallError>;
	readonly version: string;
	readonly write: <A>(fn: (tx: SqliteSyncTx, now: number) => A) => Effect.Effect<A, HostCallError>;
}) {
	return (project: string, profileId: InferenceProfileId, q: typeof InvestigatorSlice.Type) =>
		Effect.gen(function* () {
			const pin = yield* catalogue
				.resolvePin({
					threadId: q.thread,
					profileId,
					cacheLineage: q.thread,
					release: version,
					model_family: q.family,
					allow_fallback: false,
				})
				.pipe(Effect.result);
			if (pin._tag === "Failure")
				return { accepted: false, reason: "model_unavailable", family: q.family };
			const model = pin.success.modelSlug;
			const current = yield* read((tx) =>
				tx.get<{ model_id: string | null; harness: string }>(
					"SELECT model_id,harness FROM threads WHERE thread_id=? AND placement_epoch=? AND placement_state='here' AND coalesce(project_id,account_id)=?",
					q.thread,
					q.epoch,
					project,
				),
			);
			if (current === undefined || current.harness !== "native") return yield* denied();
			if (current.model_id !== model) yield* unload(q.thread);
			const id = yield* deriveUuidv7ForCause(
				1,
				"hudson/investigator/slice",
				q.pass,
				String(q.cursor),
			).pipe(Effect.mapError(invalid));
			const admitted = yield* write((tx, now) => {
				if (
					!tx.run(
						"UPDATE threads SET model_id=? WHERE thread_id=? AND placement_epoch=? AND placement_state='here'",
						model,
						q.thread,
						q.epoch,
					).changes
				)
					throw denied();
				tx.run(
					"UPDATE kv SET value_json=json_set(value_json,'$.model',?,'$.profileId',?),revision=revision+1,updated_ms=? WHERE key=? AND (json_extract(value_json,'$.model') IS NOT ? OR json_extract(value_json,'$.profileId') IS NOT ?)",
					model,
					profileId,
					now,
					`runner_launch:${q.thread}`,
					model,
					profileId,
				);
				admitDeliverySync(
					tx,
					{
						threadId: q.thread,
						placementEpoch: q.epoch,
						requestId: id,
						kind: "wake",
						sender: { type: "service", id: "investigator" },
						payload: {
							content: [],
							data: {
								kind: "investigation",
								source: q.source,
								work: q.work ?? [],
								pass: q.pass,
								cursor: q.cursor,
								generation: q.generation,
								model,
								settlementReceipt: true,
							},
						},
					},
					now,
				);
				return { accepted: true };
			});
			hooks?.onDeliveryWake?.();
			yield* missionPhase("after:investigator-dispatch", q.pass);
			return admitted;
		});
}
