import { canonicalJson } from "@hudson/protocol/canonical";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type { HostRecoveryService } from "../recovery.ts";
import type { HostStoreWorkerService } from "../store.ts";

export const BOOT_RECOVERY_META_KEY = "boot_recovery";

export type BootRecoveryReceipt =
	| {
			readonly status: "ok" | "partial";
			readonly restored: number;
			readonly quarantined: number;
			readonly failed: number;
			readonly atMs: number;
	  }
	| { readonly status: "failed"; readonly error: string; readonly atMs: number };

const describe = (cause: Cause.Cause<unknown>) => {
	const error = Cause.squash(cause);
	return error instanceof Error ? error.message : String(error);
};

export const runBootRecovery = (
	recovery: Pick<HostRecoveryService, "recoverOnBoot">,
	store: HostStoreWorkerService,
): Effect.Effect<void> =>
	Effect.gen(function* () {
		const exit = yield* Effect.exit(Effect.suspend(() => recovery.recoverOnBoot()));
		const receipt = yield* store
			.write((tx, nowMs): BootRecoveryReceipt => {
				const value: BootRecoveryReceipt =
					exit._tag === "Success"
						? {
								status: exit.value.failed > 0 ? "partial" : "ok",
								...exit.value,
								atMs: nowMs,
							}
						: { status: "failed", error: describe(exit.cause), atMs: nowMs };
				tx.run(
					"INSERT OR REPLACE INTO daemon_meta (key, value_json, updated_ms) VALUES (?, ?, ?)",
					BOOT_RECOVERY_META_KEY,
					canonicalJson(value),
					nowMs,
				);
				return value;
			})
			.pipe(
				Effect.tapError((error) =>
					Effect.logError("Boot recovery receipt could not be stored", error.message),
				),
				Effect.option,
			);
		if (exit._tag === "Failure")
			yield* Effect.logError("Boot recovery failed", Cause.pretty(exit.cause));
		else if (exit.value.failed > 0)
			yield* Effect.logWarning(
				"Boot recovery could not quarantine every damaged thread",
				receipt._tag === "Some" ? receipt.value : exit.value,
			);
	});
