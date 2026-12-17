import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";

interface CoverageReport {
	readonly kind: "mcp.silent" | "connector.refresh_failed";
	readonly name: string;
	readonly available: boolean;
	readonly observedAt: number;
	readonly scope?: string;
}

export function startCoverageReporter<O extends CoverageReport>(
	deliver: (observation: O) => Effect.Effect<void, unknown>,
	retryMs: number,
): Effect.Effect<(observation: O) => Effect.Effect<void>, never, Scope.Scope> {
	return Effect.gen(function* () {
		const delivered = new Map<string, boolean>();
		const pending = new Map<string, O>();
		const wake = yield* Queue.sliding<void>(1);
		const drain = Effect.gen(function* () {
			for (const [key, observation] of [...pending]) {
				const sent = yield* Effect.exit(deliver(observation));
				if (Exit.isFailure(sent)) continue;
				delivered.set(key, observation.available);
				if (pending.get(key) === observation) pending.delete(key);
			}
		});
		yield* Effect.forkScoped(
			Effect.forever(
				drain.pipe(
					Effect.andThen(
						Effect.suspend(() =>
							pending.size === 0 ? Queue.take(wake) : Effect.sleep(Math.max(10, retryMs)),
						),
					),
				),
			),
		);
		return (observation) =>
			Effect.suspend(() => {
				const key = JSON.stringify([observation.scope ?? "", observation.kind, observation.name]);
				if (delivered.get(key) === observation.available) {
					pending.delete(key);
					return Effect.void;
				}
				if (pending.get(key)?.available === observation.available) return Effect.void;
				pending.set(key, observation);
				return Queue.offer(wake, undefined).pipe(Effect.asVoid);
			});
	});
}
