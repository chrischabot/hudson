import { type EventRuleRecord, matchingRouteTargets } from "@hudson/events/rules";
import {
	HOME_TRIAGE_DEADLINE_MS,
	type InboundEventTriage,
	type ProjectSummaryForTriage,
	triageInboundEvent,
} from "@hudson/events/triage";
import { type DeclaredRoutes, triageEligible } from "@hudson/project/event-rules";
import type { RoomEventOffer } from "@hudson/project/executive-room";
import { ProjectId } from "@hudson/protocol/ids";
import type { DecideEffect } from "@hudson/shared/decisions";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HostCallError } from "./errors.ts";
import type { HostMissions } from "./ssp/context.ts";
import type { HostEdgeUplinkOptions } from "./uplink.ts";

type UplinkOffer = Parameters<NonNullable<HostEdgeUplinkOptions["admitRoomOffer"]>>[1];
type AdmissionOffer = UplinkOffer & { triage?: typeof RoomEventOffer.Type.triage };
type Admit = (scope: string, offer: AdmissionOffer) => Effect.Effect<boolean, HostCallError>;

interface RouteProfile {
	readonly scope: string;
	readonly name: string;
	readonly description?: string;
	readonly routes: readonly EventRuleRecord[];
}

export function makeEventAdmission(deps: {
	readonly missionHome: HostMissions["home"];
	readonly projectScopes: () => Effect.Effect<readonly string[], unknown>;
	readonly decide: () => DecideEffect<unknown> | undefined;
	readonly missionProfile: (scope: string) => Effect.Effect<string | undefined, unknown>;
}) {
	const profiles = (account: string) =>
		Effect.gen(function* () {
			const scopes = (yield* deps.projectScopes()).filter((s) => Schema.is(ProjectId)(s));
			const found = (yield* Effect.forEach(
				scopes,
				(scope) =>
					deps.missionHome.events(scope, "event_route_profile", {}).pipe(
						Effect.map((profile) => [{ scope, ...(profile as Omit<RouteProfile, "scope">) }]),
						Effect.orElseSucceed(() => []),
					),
				{ concurrency: 4 },
			)).flat();
			const declared = yield* deps.missionHome.events(account, "event_routes_declared", {}).pipe(
				Effect.map((r) => (r as { declarations: readonly DeclaredRoutes[] }).declarations),
				Effect.orElseSucceed((): readonly DeclaredRoutes[] => []),
			);
			return [
				...found,
				...declared
					.filter((d) => !found.some((p) => p.scope === d.projectId))
					.map((d): RouteProfile => ({ scope: d.projectId, name: d.projectId, routes: d.rules })),
			];
		});
	const triage = (scope: string, offer: UplinkOffer, projects: readonly RouteProfile[]) =>
		Effect.gen(function* () {
			const decide = deps.decide();
			const facts = offer.facts;
			if (!decide || !facts || !triageEligible(facts)) return undefined;
			const profileId = yield* deps
				.missionProfile(scope)
				.pipe(Effect.orElseSucceed(() => undefined));
			const summaries: ProjectSummaryForTriage[] = projects.map((p) => ({
				id: p.scope,
				name: p.name,
				...(p.description ? { description: p.description } : {}),
			}));
			return yield* triageInboundEvent(
				profileId ? (request) => decide({ ...request, profileId }) : decide,
				{
					provider: facts.provider,
					sender: facts.actor ?? "",
					subject: offer.subject,
					excerpt: offer.excerpt,
				},
				summaries,
			).pipe(
				Effect.timeout(HOME_TRIAGE_DEADLINE_MS),
				Effect.map((t): InboundEventTriage | undefined => t),
				Effect.orElseSucceed(() => undefined),
			);
		});
	return {
		admit: (scope: string, incoming: UplinkOffer, next: Admit) =>
			Effect.gen(function* () {
				if (!incoming.room || Schema.is(ProjectId)(scope)) return yield* next(scope, incoming);
				const projects = yield* profiles(scope).pipe(Effect.orElseSucceed(() => []));
				const triaged = yield* triage(scope, incoming, projects);
				const offer: AdmissionOffer = triaged ? { ...incoming, triage: triaged } : incoming;
				const now = yield* Clock.currentTimeMillis;
				const facts = incoming.facts;
				const [ruled] = matchingRouteTargets(
					projects.flatMap((p) => p.routes),
					{
						provider: facts?.provider ?? "",
						type: facts?.type ?? "",
						entity: facts?.entity,
						actor: facts?.actor,
						sourceId: incoming.source,
						fingerprint: incoming.group,
						severity: incoming.severity,
						typed: facts?.typed ?? {},
					},
					now,
				);
				const target =
					ruled ??
					(triaged &&
					!triaged.untrustedInstructionInjection &&
					projects.some((p) => p.scope === triaged.targetProject)
						? triaged.targetProject
						: undefined);
				if (target && target !== "account") {
					const { epoch: _epoch, ...routed } = offer;
					const admitted = yield* next(target, { ...routed, room: true }).pipe(
						Effect.orElseSucceed(() => false),
					);
					if (admitted) return true;
				}
				return yield* next(scope, offer);
			}),
	};
}
