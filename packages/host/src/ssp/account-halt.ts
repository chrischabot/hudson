import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { SspDeps } from "./context.ts";

export const hostStillHalted = (store: HostStoreWorkerService) =>
	store
		.read((tx) =>
			tx.get(
				"SELECT 1 FROM suspensions WHERE scope = 'host' AND reason IN ('account_halted', 'user', 'host_paused', 'paused', 'halted')",
			),
		)
		.pipe(
			Effect.map((row) => row !== undefined && row !== null),
			Effect.mapError(mapStoreErr),
		);

export const enforceAccountHalt = (
	deps: SspDeps,
	set: boolean,
	detail: { readonly account: string; readonly requestId: string },
) =>
	Effect.gen(function* () {
		yield* deps.store
			.write((tx, nowMs) =>
				set
					? tx.run(
							`INSERT INTO suspensions(scope, target, reason, detail_json, revision, created_ms, updated_ms)
							 VALUES('host', '*', 'account_halted', ?, 1, ?, ?)
							 ON CONFLICT(scope, target, reason) DO UPDATE SET
							   detail_json = excluded.detail_json, revision = suspensions.revision + 1, updated_ms = excluded.updated_ms`,
							JSON.stringify(detail),
							nowMs,
							nowMs,
						)
					: tx.run(
							"DELETE FROM suspensions WHERE scope = 'host' AND target = '*' AND reason = 'account_halted'",
						),
			)
			.pipe(Effect.mapError(mapStoreErr));
		const halted =
			(yield* deps.policy.service.halt.isHostPaused.pipe(
				Effect.mapError(
					(error) => new HostCallError({ code: "unavailable", message: error.message }),
				),
			)) || (yield* hostStillHalted(deps.store));
		deps.admission.setDraining(halted);
		if (set) yield* deps.runners.stopAllForShutdown().pipe(Effect.mapError(mapStoreErr));
		else if (!halted) {
			yield* deps.runners.readmitAfterHalt();
			deps.triggerDeliveryWake();
		}
	});
