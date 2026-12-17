import {
	evaluateSourceRenewal,
	recordRenewalFailure,
	recordRenewalSuccess,
	type SourceRenewalRecord,
	SourceRenewalRecordSchema,
} from "@hudson/events/watch";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HOOK_REGISTER, type HostOutbox } from "./host-outbox.ts";
import type { HostMissions } from "./ssp/context.ts";

const HOOK_LEASE_MS = 86_400_000;
const HOOK_RENEW_LEAD_MS = 3_600_000;
export const DEFAULT_SOURCE_RENEWAL_INTERVAL_MS = 60_000;

const Renewal = Schema.Struct({
	...SourceRenewalRecordSchema.fields,
	pendingKey: Schema.optionalKey(Schema.String),
});
type Renewal = SourceRenewalRecord & { readonly pendingKey?: string };

interface DueSource {
	readonly sourceId: string;
	readonly provider: string;
	readonly hookId: string;
	readonly targetId: string;
	readonly version: number;
	readonly config: Record<string, Schema.Json>;
	readonly hook: { readonly token: string; readonly secret: string };
	readonly renewal: unknown;
}

const fresh = (source: DueSource, now: number): Renewal =>
	({
		sourceId: source.sourceId,
		provider: source.provider,
		subscriptionId: source.hookId,
		placement: "hub_sentinel",
		expiresAtMs: now,
		renewLeadMs: HOOK_RENEW_LEAD_MS,
		lastRenewedAtMs: null,
		lastAttemptAtMs: null,
		consecutiveFailures: 0,
		state: "due_for_renewal",
	}) as Renewal;

export function makeSourceRenewal(deps: {
	readonly missionHome: HostMissions["home"];
	readonly hostOutbox: HostOutbox;
	readonly scopes: () => Effect.Effect<readonly string[], unknown>;
	readonly accountId: () => string | undefined;
	readonly hostId: string;
}) {
	const advance = (scope: string, source: DueSource, accountId: string, now: number) =>
		Effect.gen(function* () {
			const decoded = Schema.decodeUnknownOption(Renewal)(source.renewal);
			const prior: Renewal = decoded._tag === "Some" ? decoded.value : fresh(source, now);
			let next: Renewal | undefined;
			if (prior.pendingKey) {
				const state = yield* deps.hostOutbox.settled(prior.pendingKey);
				const { pendingKey: _settled, ...record } = prior;
				if (state === "done") next = recordRenewalSuccess(record, now + HOOK_LEASE_MS, now).record;
				else if (state === "failed" || state === "abandoned" || state === null)
					next = recordRenewalFailure(
						record,
						`hub hook registration ${state ?? "lost"}`,
						now,
					).record;
			} else {
				const due = evaluateSourceRenewal(prior, now);
				if (due.state === "due_for_renewal" || due.state === "expired") {
					const pendingKey = `hook:${source.hookId}:renew:${String(now)}`;
					yield* deps.hostOutbox.enqueue(HOOK_REGISTER, pendingKey, {
						accountId,
						hookId: source.hookId,
						sourceId: source.sourceId,
						targetId: source.targetId,
						hostId: deps.hostId,
						provider: source.provider,
						token: source.hook.token,
						config: { ...source.config, secret: source.hook.secret },
					});
					next = { ...prior, state: "renewing", lastAttemptAtMs: now, pendingKey };
				}
			}
			if (next)
				yield* deps.missionHome.events(scope, "event_source_renewal", {
					sourceId: source.sourceId,
					expectedVersion: source.version,
					renewal: next,
				});
		});
	return Effect.gen(function* () {
		const accountId = deps.accountId();
		if (!accountId) return;
		const now = yield* Clock.currentTimeMillis;
		for (const scope of yield* deps.scopes()) {
			const due = yield* deps.missionHome
				.events(scope, "event_sources_due", {})
				.pipe(Effect.orElseSucceed(() => ({ sources: [] })));
			for (const source of (due as { sources: readonly DueSource[] }).sources)
				yield* advance(scope, source, accountId, now).pipe(Effect.ignore);
		}
	});
}
