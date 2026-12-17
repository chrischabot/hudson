import { canonicalJson } from "@hudson/protocol/canonical";
import type { SspParams } from "@hudson/protocol/ssp";
import { AgentFavorite } from "@hudson/protocol/ssp/agents";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { refuseToolChange } from "../native-seats.ts";
import { readThreadAgent, writeThreadAgent } from "../thread-agent.ts";
import { contracted, ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";

const FAVORITES = "agent_favorites";
const Favorites = Schema.Array(AgentFavorite);

const slugOf = (label: string) =>
	label
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 24);

export const makeAgentHandlers = (deps: SspDeps): SspHandlers => {
	const { agents, identity, missionHome, missions, onMissionWake, rpListener, store } = deps;
	const favorites = store.getKv(FAVORITES).pipe(
		Effect.mapError(mapStoreErr),
		Effect.map((saved) => {
			const read = Schema.decodeUnknownOption(Favorites)(saved);
			return read._tag === "Some" ? read.value : [];
		}),
	);
	// invariant(mission-control-12): once something a waiting worker needs has changed, it is tried again now, without another click.
	const changed = (scope?: string) =>
		Effect.sync(() => {
			missions.agents.forget();
			onMissionWake?.(scope);
		});

	return {
		"agents.list": ownerOnly(
			contracted(({ params }) =>
				Effect.gen(function* () {
					const { fresh, scope } = params as SspParams<"agents.list">;
					const own = yield* agents.list(fresh);
					const mine = new Map(
						own.map((entry) => [
							`${entry.connection.harness}/${entry.connection.profileId}`,
							entry,
						]),
					);
					if (scope) yield* missions.agents.refresh(scope);
					const offered = scope
						? yield* missionHome.knownAgents(scope)
						: own.map(({ connection }) => ({ connection, allowed: false }));
					return {
						accounts: offered.map(({ allowed, connection }) => {
							const here = connection.hostId === identity.hostId;
							const local = here
								? mine.get(`${connection.harness}/${connection.profileId}`)
								: undefined;
							return {
								connection,
								here,
								account: local?.account ?? null,
								atOnce: local?.atOnce ?? null,
								imported: local?.imported ?? false,
								allowed,
							};
						}),
						favorites: yield* favorites,
					};
				}),
			),
		),
		"agents.save": ownerOnly(
			contracted(({ nowMs, params }) =>
				Effect.gen(function* () {
					const change = params as SspParams<"agents.save">;
					const profileId =
						change.profileId ??
						`${slugOf(change.label ?? "") || "account"}-${generateDaemonUlid(nowMs).slice(-6).toLowerCase()}`;
					yield* agents.save({ ...change, profileId });
					yield* changed();
					return { profileId };
				}),
			),
		),
		"agents.remove": ownerOnly(
			contracted(({ params }) =>
				Effect.gen(function* () {
					const { harness, profileId } = params as SspParams<"agents.remove">;
					yield* agents.remove(harness, profileId);
					yield* changed();
					return { removed: true };
				}),
			),
		),
		"agents.favorite": ownerOnly(
			contracted(({ params }) =>
				Effect.gen(function* () {
					const { on, ...favorite } = params as SspParams<"agents.favorite">;
					const key = canonicalJson(favorite);
					const others = (yield* favorites).filter((entry) => canonicalJson(entry) !== key);
					const next = on ? [...others, favorite] : others;
					yield* store.setKv(FAVORITES, next).pipe(Effect.mapError(mapStoreErr));
					return { favorites: next };
				}),
			),
		),
		"agents.allow": ownerOnly(
			contracted(({ params }) =>
				Effect.gen(function* () {
					const { allowed, scope, ...key } = params as SspParams<"agents.allow">;
					const known = (yield* missionHome.knownAgents(scope)).find(
						({ connection }) =>
							connection.hostId === key.hostId &&
							connection.harness === key.harness &&
							connection.profileId === key.profileId,
					);
					if (!known)
						return yield* new HostCallError({
							code: "not_found",
							message: "That account is no longer connected.",
						});
					yield* missionHome.allowAgent(
						scope,
						{ ...key, generation: known.connection.generation },
						allowed,
						identity.principalId,
					);
					yield* changed(scope);
					return { allowed };
				}),
			),
		),
		"agents.assign": ownerOnly(
			contracted(({ params }) =>
				Effect.gen(function* () {
					const { remember, scope, ...change } = params as SspParams<"agents.assign">;
					const { agent } = change;
					const gone =
						agent?.hostId === identity.hostId ? (yield* agents.admit(agent, true)).hold : undefined;
					if (gone === "sign_in" || gone === "missing")
						return yield* new HostCallError({
							code: "conflict",
							message:
								gone === "sign_in"
									? "That account is signed out. Sign in again, or choose another."
									: "That account isn’t there anymore. Choose another.",
						});
					const result = yield* missionHome.changeStage(
						scope,
						{ ...change, remember: remember === true },
						identity.principalId,
					);
					yield* changed(scope);
					return result;
				}),
			),
		),
		"agents.thread": ownerOnly(
			contracted(({ params }) => {
				const { threadId } = params as SspParams<"agents.thread">;
				return store
					.read((tx) => readThreadAgent(tx, threadId, identity.hostId))
					.pipe(Effect.mapError(mapStoreErr));
			}),
		),
		"agents.use": ownerOnly(
			contracted(({ params, reqId }) =>
				Effect.gen(function* () {
					const { agent, threadId } = params as SspParams<"agents.use">;
					if (agent && agent.hostId !== identity.hostId)
						return yield* new HostCallError({
							code: "unsupported",
							message: "Choose an agent that is signed in on this computer.",
						});
					const admission = agent ? yield* agents.admit(agent, true) : undefined;
					if (admission?.hold)
						return yield* new HostCallError({
							code: "unavailable",
							message: "That agent can’t start right now. Check its account in Settings.",
						});
					const admitted = admission?.agent;
					yield* store
						.write((tx, now) => {
							refuseToolChange(tx, threadId, agent?.harness ?? "native");
							writeThreadAgent(
								tx,
								threadId,
								agent && admitted ? { ref: agent, admitted } : null,
								now,
							);
						})
						.pipe(Effect.mapError(mapStoreErr));
					const live = rpListener.getConnectionForThread(threadId);
					if (live)
						yield* live
							.call("runner.unload", { requestId: reqId, reason: "harness_switch" })
							.pipe(Effect.ignore);
					return { appliesAt: "next_load" };
				}),
			),
		),
	};
};
