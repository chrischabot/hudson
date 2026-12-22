import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import { HostCallError } from "../errors.ts";
import type { ExternalShareLedger, ExternalShareLedgerRow } from "./ledger.ts";

export const EXTERNAL_SHARE_REVOKE_GRACE_MS = 120_000;

type RemoteRevokeExecutor = (row: ExternalShareLedgerRow) => Effect.Effect<void, HostCallError>;

export interface ExternalShareRevoker {
	readonly scheduleRevoke: (
		shareId: string,
		graceMs?: number,
	) => Effect.Effect<ExternalShareLedgerRow, HostCallError>;
	readonly cancelRevoke: (shareId: string) => Effect.Effect<ExternalShareLedgerRow, HostCallError>;
	readonly revokeNow: (shareId: string) => Effect.Effect<ExternalShareLedgerRow, HostCallError>;
}

export function makeExternalShareRevoker(options: {
	readonly ledger: ExternalShareLedger;
	readonly remoteRevoke: RemoteRevokeExecutor;
	readonly scope: Scope.Scope;
}): Effect.Effect<ExternalShareRevoker> {
	return Effect.gen(function* () {
		const pendingRef = yield* Ref.make(new Map<string, Fiber.Fiber<void, HostCallError>>());

		const interruptTimer = (shareId: string): Effect.Effect<void> =>
			Ref.modify(pendingRef, (current) => {
				const fiber = current.get(shareId);
				if (!fiber) return [undefined, current] as const;
				const next = new Map(current);
				next.delete(shareId);
				return [fiber, next] as const;
			}).pipe(Effect.flatMap((fiber) => (fiber ? Fiber.interrupt(fiber) : Effect.void)));

		const executeFinalRevoke = (
			shareId: string,
		): Effect.Effect<ExternalShareLedgerRow, HostCallError> =>
			Effect.gen(function* () {
				const row = yield* options.ledger
					.getShare(shareId)
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					);
				if (!row) {
					return yield* new HostCallError({
						code: "not_found",
						message: `External share ${shareId} not found.`,
					});
				}
				if (row.state === "revoked") return row;
				yield* options.remoteRevoke(row);
				const updated = yield* options.ledger
					.markRevoked(shareId)
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					);
				if (!updated) {
					return yield* new HostCallError({
						code: "not_found",
						message: `External share ${shareId} disappeared during revoke.`,
					});
				}
				return updated;
			});

		const scheduleRevoke: ExternalShareRevoker["scheduleRevoke"] = (
			shareId,
			graceMs = EXTERNAL_SHARE_REVOKE_GRACE_MS,
		) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const deadlineMs = nowMs + Math.max(1, graceMs);
				const existing = yield* options.ledger
					.getShare(shareId)
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					);
				if (!existing) {
					return yield* new HostCallError({
						code: "not_found",
						message: `External share ${shareId} not found.`,
					});
				}
				if (existing.state === "revoked") return existing;
				if (existing.state !== "published" && existing.state !== "revoking") {
					return yield* new HostCallError({
						code: "conflict",
						message: `Cannot revoke external share in state "${existing.state}".`,
					});
				}
				const marked = yield* options.ledger
					.markRevoking(shareId, deadlineMs)
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					);
				if (!marked) {
					return yield* new HostCallError({
						code: "not_found",
						message: `External share ${shareId} not found.`,
					});
				}
				yield* interruptTimer(shareId);
				const timerFiber = yield* Effect.forkIn(
					Effect.sleep(Duration.millis(Math.max(1, graceMs))).pipe(
						Effect.andThen(
							Effect.gen(function* () {
								yield* Ref.update(pendingRef, (current) => {
									const next = new Map(current);
									next.delete(shareId);
									return next;
								});
								yield* executeFinalRevoke(shareId);
							}),
						),
					),
					options.scope,
				);
				yield* Ref.update(pendingRef, (current) => {
					const next = new Map(current);
					next.set(shareId, timerFiber);
					return next;
				});
				return marked;
			});

		const cancelRevoke: ExternalShareRevoker["cancelRevoke"] = (shareId) =>
			Effect.gen(function* () {
				const existing = yield* options.ledger
					.getShare(shareId)
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					);
				if (!existing) {
					return yield* new HostCallError({
						code: "not_found",
						message: `External share ${shareId} not found.`,
					});
				}
				if (existing.state !== "revoking") {
					return yield* new HostCallError({
						code: "conflict",
						message: `External share ${shareId} is "${existing.state}", not within 120s revoke grace.`,
					});
				}
				yield* interruptTimer(shareId);
				const restored = yield* options.ledger
					.cancelRevoking(shareId)
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					);
				return restored ?? existing;
			});

		const revokeNow: ExternalShareRevoker["revokeNow"] = (shareId) =>
			Effect.gen(function* () {
				yield* interruptTimer(shareId);
				return yield* executeFinalRevoke(shareId);
			});

		return { scheduleRevoke, cancelRevoke, revokeNow };
	});
}
