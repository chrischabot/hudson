import {
	dispatchOutboxDue,
	OUTBOX_ABANDONMENT_HORIZON_MS,
	OutboxError,
	type OutboxItem,
	type OutboxSettlement,
	type OutboxTarget,
} from "@hudson/shared/outbox";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mapStoreErr } from "./call-support.ts";
import { HostCallError } from "./errors.ts";
import { missionPhase } from "./mission-phase.ts";
import type { HostStoreWorkerService } from "./store.ts";
import type { HostEdgeUplinkService } from "./uplink.ts";

export const HOOK_REGISTER = "events.hook.register";
export const HOOK_DELETE = "events.hook.delete";
const EFFECTS = [HOOK_REGISTER, HOOK_DELETE] as const;

const HookPayload = Schema.Union([
	Schema.Struct({
		accountId: Schema.String,
		hookId: Schema.String,
		sourceId: Schema.String,
		targetId: Schema.String,
		hostId: Schema.String,
		provider: Schema.String,
		token: Schema.String,
		config: Schema.Record(Schema.String, Schema.Json),
	}),
	Schema.Struct({ accountId: Schema.String, hookId: Schema.String }),
]);
type HookPayload = typeof HookPayload.Type;

const decodePayload = (raw: unknown) =>
	Schema.decodeUnknownEffect(HookPayload)(raw).pipe(
		Effect.mapError((e) => new OutboxError({ code: "decode_failed", message: e.message })),
	);

const settleResponse = (
	response: Response,
	absentIsDone: boolean,
): OutboxSettlement<{ status: number }> => {
	if (response.ok || (absentIsDone && response.status === 404))
		return { kind: "done", receipt: { status: response.status } };
	if (response.status === 408 || response.status === 429 || response.status >= 500) {
		const retryAfter = Number(response.headers.get("retry-after"));
		return {
			kind: "unknown",
			reason: `hub answered ${String(response.status)}`,
			...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
		};
	}
	return { kind: "failed", reason: `hub refused with ${String(response.status)}` };
};

export function makeHostOutbox(
	store: HostStoreWorkerService,
	uplink: () => HostEdgeUplinkService | undefined,
	hooks?: {
		readonly onWake?: () => void;
		readonly onSettled?: () => void;
	},
) {
	const port = store.createOutboxPort<HookPayload, { status: number }>(decodePayload, undefined, [
		...EFFECTS,
	]);
	const call = (item: OutboxItem<HookPayload>, method: "POST" | "DELETE") =>
		Effect.gen(function* () {
			const link = uplink();
			if (!link)
				return {
					kind: "unknown",
					reason: "edge uplink is not configured",
				} satisfies OutboxSettlement<{ status: number }>;
			yield* missionPhase(`before:${item.effect}`, item.key);
			const { accountId, ...body } = item.payload;
			const response = yield* link
				.authorizedFetch(
					method === "POST"
						? { method, path: `/v1/accounts/${accountId}/events`, body }
						: { method, path: `/v1/accounts/${accountId}/events/${item.payload.hookId}` },
				)
				.pipe(
					Effect.mapError(
						(e) => new OutboxError({ code: "target_failed", message: e.message, key: item.key }),
					),
				);
			yield* missionPhase(`after:${item.effect}`, item.key);
			return settleResponse(response, method === "DELETE");
		});
	// invariant(AD-31): hub hook registration and deletion are idempotent by hookId, so an unproven send reconciles as absent and is safely repeated
	const absent = () => Effect.succeed({ kind: "absent" as const });
	const effects = new Map<string, OutboxTarget<HookPayload, { status: number }>>([
		[HOOK_REGISTER, { send: (item) => call(item, "POST"), reconcile: absent }],
		[HOOK_DELETE, { send: (item) => call(item, "DELETE"), reconcile: absent }],
	]);
	const scrub = store
		.write(
			(tx) =>
				tx.run(
					`UPDATE host_outbox SET payload_json='{}' WHERE effect IN (${EFFECTS.map(() => "?").join(",")}) AND state IN ('done','failed','abandoned') AND payload_json<>'{}'`,
					...EFFECTS,
				),
			{ durable: true },
		)
		.pipe(Effect.mapError(mapStoreErr));
	const dispatch = dispatchOutboxDue(port, {
		effects,
		schedule: {
			kind: "exponential",
			initialMs: 1_000,
			factor: 2,
			capMs: 60_000,
			jitter: "full",
			maxAttempts: 5,
		},
		batch: 16,
		leaseMs: 30_000,
	});
	return {
		enqueue: (effect: (typeof EFFECTS)[number], key: string, payload: HookPayload) =>
			Effect.gen(function* () {
				const createdAt = yield* Clock.currentTimeMillis;
				yield* store
					.enqueueSharedOutbox({
						key,
						target: `hub:${payload.accountId}`,
						effect,
						payload,
						createdAt,
					})
					.pipe(
						Effect.mapError((e) =>
							e._tag === "OutboxError"
								? new HostCallError({ code: "idempotency_conflict", message: e.message })
								: mapStoreErr(e),
						),
					);
				hooks?.onWake?.();
			}),
		pass: Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const cutoff = now - OUTBOX_ABANDONMENT_HORIZON_MS;
			const check = yield* store
				.read((tx) => ({
					hasDue:
						tx.get(
							`SELECT 1 FROM host_outbox
							 WHERE effect IN (${EFFECTS.map(() => "?").join(",")})
							   AND state IN ('pending','sending','unknown')
							   AND lease_until_ms <= ?
							   AND (
							     state = 'sending'
							     OR (next_at_ms IS NOT NULL AND next_at_ms <= ?)
							     OR (state = 'pending' AND created_ms <= ?)
							   )
							 LIMIT 1`,
							...EFFECTS,
							now,
							now,
							cutoff,
						) !== undefined,
					needsScrub:
						tx.get(
							`SELECT 1 FROM host_outbox
							 WHERE effect IN (${EFFECTS.map(() => "?").join(",")})
							   AND state IN ('done','failed','abandoned')
							   AND payload_json <> '{}'
							 LIMIT 1`,
							...EFFECTS,
						) !== undefined,
				}))
				.pipe(Effect.mapError(mapStoreErr));
			let report = { processed: 0, done: 0, failed: 0, unknown: 0, abandoned: 0, skipped: 0 };
			if (check.hasDue) {
				report = yield* dispatch;
			}
			if (check.needsScrub || report.done + report.failed + report.abandoned > 0) {
				yield* scrub;
			}
			if (report.done + report.failed + report.abandoned > 0) {
				hooks?.onSettled?.();
			}
			return report;
		}),
		nextDueMs: () =>
			store
				.read((tx) => {
					const row = tx.get<{ readonly due: number | null }>(
						`SELECT MIN(
							CASE
								WHEN state = 'sending' THEN lease_until_ms
								WHEN next_at_ms IS NULL THEN created_ms + ?
								WHEN lease_until_ms > next_at_ms THEN lease_until_ms
								ELSE next_at_ms
							END
						) AS due
						FROM host_outbox
						WHERE effect IN (${EFFECTS.map(() => "?").join(",")})
						  AND state IN ('pending','sending','unknown')`,
						OUTBOX_ABANDONMENT_HORIZON_MS,
						...EFFECTS,
					);
					return row?.due ?? null;
				})
				.pipe(Effect.mapError(mapStoreErr)),
		settled: (key: string) =>
			store
				.read(
					(tx) =>
						tx.get<{ state: string }>("SELECT state FROM host_outbox WHERE outbox_key=?", key)
							?.state ?? null,
				)
				.pipe(Effect.mapError(mapStoreErr)),
		latest: (hookId: string) =>
			store
				.read(
					(tx) =>
						tx.get<{ state: string; effect: string }>(
							"SELECT state,effect FROM host_outbox WHERE outbox_key LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT 1",
							`hook:${hookId.replace(/[\\%_]/gu, "\\$&")}:%`,
						) ?? null,
				)
				.pipe(Effect.mapError(mapStoreErr)),
	};
}
export type HostOutbox = ReturnType<typeof makeHostOutbox>;
