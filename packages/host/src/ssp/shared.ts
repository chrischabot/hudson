import { RefusalSignal } from "@hudson/project/refusals";
import { homeJobs } from "@hudson/project/reviews";
import { sharedReturns } from "@hudson/project/shared-reviews";
import type { SspParams } from "@hudson/protocol/ssp";
import type { Following } from "@hudson/protocol/ssp/shared";
import { isUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import { HostCallError } from "../errors.ts";
import { saveDraft, savedDraft } from "../shared/guest.ts";
import { sharedError } from "../shared/issuer.ts";
import type { SharedReviews } from "../shared/service.ts";
import { contracted, type SspCall, type SspDeps, type SspHandlers } from "./context.ts";
import { applyAtHome } from "./review-apply.ts";

const DONE = { done: true as const };
const off = () =>
	new HostCallError({ code: "unavailable", message: "Sharing with other people is turned off." });

export const makeSharedHandlers = (deps: SspDeps): SspHandlers => {
	const { identity, missionHome, shared, store } = deps;
	const on = (
		work: (shared: SharedReviews, call: SspCall) => Effect.Effect<unknown, HostCallError>,
	) => contracted((call) => (shared ? work(shared, call) : Effect.fail(off())));
	const inviting = (
		work: (shared: SharedReviews, call: SspCall) => Effect.Effect<unknown, HostCallError>,
	) =>
		on((service, call) =>
			service.gate.invites
				? work(service, call)
				: Effect.fail(
						new HostCallError({
							code: "unavailable",
							message: "New invitations are paused. Reviews you already shared still work.",
						}),
					),
		);
	const ownerOf = (call: SspCall) => {
		const principal = (call.req as { readonly principalId?: unknown }).principalId;
		return typeof principal === "string" && principal.length > 0 ? principal : identity.principalId;
	};
	const stable = (id: string) =>
		isUuidv7(id)
			? Effect.succeed(id)
			: Effect.fail(
					new HostCallError({
						code: "invalid",
						message: "This request needs a stable request ID.",
					}),
				);

	return {
		"shared.me": contracted(() =>
			shared
				? shared.people.me(shared.gate)
				: Effect.succeed({
						enabled: false,
						invites: false,
						name: "",
						address: "",
						card: null,
						people: [],
					}),
		),
		"shared.introduce": on((service, call) => {
			const { address, name } = call.params as SspParams<"shared.introduce">;
			return Effect.andThen(
				service.people.introduce(name, address),
				service.people.me(service.gate),
			);
		}),
		"shared.meet": on((service, call) =>
			Effect.andThen(
				service.people.meet((call.params as SspParams<"shared.meet">).card),
				service.people.me(service.gate),
			),
		),
		"shared.forget": on((service, call) =>
			Effect.andThen(
				service.people.forget((call.params as SspParams<"shared.forget">).key),
				service.people.me(service.gate),
			),
		),
		"shared.list": on((_service, call) => {
			const { scope } = call.params as SspParams<"shared.list">;
			return missionHome
				.maintenanceConnection(scope, (db) =>
					db.readQueryOnly((tx) => ({
						reviews: sharedReturns(tx, call.nowMs).map(({ view }) => view),
					})),
				)
				.pipe(Effect.mapError(sharedError));
		}),
		"shared.start": inviting((service, call) =>
			Effect.gen(function* () {
				const { scope, ...input } = call.params as SspParams<"shared.start">;
				const review = yield* stable(call.reqId);
				yield* service.issuer.start(scope, { ...input, review }, call.nowMs);
				return { review };
			}),
		),
		"shared.people": on((service, call) => {
			const { add, remove, review, scope } = call.params as SspParams<"shared.people">;
			return add.length > 0 && !service.gate.invites
				? Effect.fail(off())
				: Effect.as(service.issuer.people(scope, review, { add, remove }, call.nowMs), DONE);
		}),
		"shared.move": inviting((service, call) => {
			const { review, scope, ...to } = call.params as SspParams<"shared.move">;
			return Effect.as(service.issuer.move(scope, review, to, call.nowMs), DONE);
		}),
		"shared.close": on((service, call) => {
			const { review, scope } = call.params as SspParams<"shared.close">;
			return Effect.as(service.issuer.close(scope, review, call.nowMs), DONE);
		}),
		"shared.choose": on((service, call) => {
			const { review, scope, ...choice } = call.params as SspParams<"shared.choose">;
			return Effect.as(service.issuer.choose(scope, review, choice, call.nowMs), DONE);
		}),
		"shared.apply": on((service, call) =>
			Effect.gen(function* () {
				const { comments, digest, notes, review, scope } = call.params as SspParams<"shared.apply">;
				const owner = ownerOf(call);
				const jobId = yield* stable(call.reqId);
				const job = yield* missionHome
					.maintenanceConnection(scope, (db) =>
						db.writeImmediate((tx) => {
							const request = { jobId, source: scope, notes, shared: { review, comments } };
							applyAtHome(tx, { ...request, digest, owner, hostId: identity.hostId }, call.nowMs);
							return homeJobs(tx, owner, scope).find((one) => one.jobId === jobId);
						}),
					)
					.pipe(
						Effect.mapError((error) =>
							error.cause instanceof RefusalSignal
								? new HostCallError({ code: "conflict", message: error.cause.receipt.detail })
								: sharedError(error),
						),
					);
				deps.onMissionWake?.(scope);
				yield* service.issuer.announce(scope, review, call.nowMs);
				return { job };
			}),
		),
		"shared.follow": on((service, call) => {
			const { after, review, scope } = call.params as SspParams<"shared.follow">;
			return scope === undefined
				? service.guest.follow(review, after)
				: Effect.gen(function* () {
						const { unsent, ...followed } = yield* service.issuer.follow(scope, review, after);
						return {
							role: "owner",
							me: service.people.key as Following["me"],
							state: "ready",
							leaseMs: 60_000,
							sending: false,
							problem: null,
							draft: yield* savedDraft(store, review),
							unsent: unsent as Following["unsent"],
							...followed,
						} satisfies Following;
					});
		}),
		"shared.page": on((service, call) => {
			const { digest, review, scope } = call.params as SspParams<"shared.page">;
			return (
				scope === undefined
					? service.guest.page(review, digest)
					: service.issuer.page(scope, review, digest)
			).pipe(Effect.map((page) => ({ page })));
		}),
		"shared.act": on((service, call) => {
			const { request, review, scope } = call.params as SspParams<"shared.act">;
			if (request.review !== review)
				return Effect.fail(new HostCallError({ code: "invalid", message: "Wrong review." }));
			return scope === undefined
				? Effect.gen(function* () {
						const id = request.op === "submit" ? request.requestId : service.mint();
						return { state: yield* service.guest.act(request, id) };
					})
				: Effect.gen(function* () {
						yield* service.issuer.act(scope, request, call.nowMs);
						if (request.op === "submit") yield* saveDraft(store, review, null);
						return { state: "sent" as const };
					});
		}),
		"shared.draft": on((service, call) => {
			const { draft, review, scope } = call.params as SspParams<"shared.draft">;
			return scope === undefined
				? Effect.as(service.guest.draft(review, draft), DONE)
				: Effect.as(saveDraft(store, review, draft), DONE);
		}),
		"shared.point": on((service, call) => {
			const { point, review, scope } = call.params as SspParams<"shared.point">;
			return Effect.as(
				scope === undefined
					? service.guest.point(review, point, call.nowMs)
					: service.issuer.point(scope, review, point, call.nowMs),
				DONE,
			);
		}),
		"shared.live": on((service, call) => {
			const { packet, review, scope } = call.params as SspParams<"shared.live">;
			return Effect.as(
				scope === undefined
					? service.guest.write(review, packet, call.nowMs)
					: service.issuer.write(scope, review, packet, call.nowMs),
				DONE,
			);
		}),
	};
};
