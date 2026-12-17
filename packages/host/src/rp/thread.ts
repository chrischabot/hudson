import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { RpDaemonDispatcherDeps, RpHandlers } from "./context.ts";

export const makeThreadHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	return {
		"thread.pin.read": ({ threadId }) =>
			Effect.gen(function* () {
				if (!threadId) {
					return { pinned: false, pinOrderKey: null };
				}
				const row = yield* deps.store
					.read((tx) =>
						tx.get<{ readonly pinned: number; readonly pin_order_key: string | null }>(
							"SELECT pinned, pin_order_key FROM threads WHERE thread_id = ?",
							threadId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				return { pinned: row?.pinned === 1, pinOrderKey: row?.pin_order_key ?? null };
			}),
		"thread.pin.commit": ({ params, threadId }) =>
			Effect.gen(function* () {
				if (!threadId) {
					return yield* Effect.fail(
						new HostCallError({
							code: "invalid",
							message: "thread.pin.commit requires threadId",
						}),
					);
				}
				const pinned = params.pinned === true ? 1 : 0;
				const orderKey = typeof params.pinOrderKey === "string" ? params.pinOrderKey : null;
				yield* deps.store
					.write((tx, txNowMs) => {
						tx.run(
							"UPDATE threads SET pinned = ?, pin_order_key = ?, updated_ms = ? WHERE thread_id = ?",
							pinned,
							orderKey,
							txNowMs,
							threadId,
						);
					})
					.pipe(Effect.mapError(mapStoreErr));
				return { ok: true, pinned: pinned === 1, pinOrderKey: orderKey };
			}),
	};
};
