import { encodeUlidAt } from "@hudson/channels/profiles";
import {
	type BudgetCap,
	type BudgetUsageValues,
	evaluateHierarchicalCaps,
	type PlanGovernorHandle,
} from "@hudson/inference/governor";
import type {
	GovernorError,
	PlanLease,
	PlanLeaseRequest,
	WorkPriorityClass,
} from "@hudson/inference/types";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { HostCallError } from "./errors.ts";

const PLAN_LEASE_TTL_MS = 120_000;

type AdmissionReply =
	| { readonly planLeaseId: string; readonly expiresAt: number; readonly remainingBudget?: number }
	| { readonly denied: "auth_required" | "usage_limit"; readonly detail: string }
	| {
			readonly denied: "budget";
			readonly detail: "budget";
			readonly remainingBudget: number;
			readonly cap: BudgetCap;
	  };

const reply = (value: AdmissionReply): AdmissionReply => value;

export interface PlanLeaseOwner {
	readonly runnerInstanceId: string;
	readonly threadId: string;
	readonly isClosed: () => boolean;
	readonly notify: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<void, unknown>;
}

interface LeaseEntry {
	readonly id: string;
	readonly request: PlanLeaseRequest;
	readonly owner: PlanLeaseOwner;
	readonly scope: Scope.Closeable;
	readonly lease: PlanLease;
	expiresAt: number;
	readonly streams: Set<string>;
}

interface StreamEntry {
	readonly profileId: InferenceProfileId;
	readonly owner: PlanLeaseOwner;
	readonly leaseId: string | undefined;
}

interface PlanCapacityOptions {
	readonly governor: PlanGovernorHandle;
	readonly fenced: (profileId: InferenceProfileId) => Effect.Effect<boolean>;
	readonly budget: {
		readonly caps: (request: PlanLeaseRequest) => Effect.Effect<readonly BudgetCap[]>;
		readonly usage: (
			cap: BudgetCap,
			key: string,
			request: PlanLeaseRequest,
		) => Effect.Effect<BudgetUsageValues>;
	};
}

export function makePlanCapacity(options: PlanCapacityOptions) {
	const leases = new Map<string, LeaseEntry>();
	const byRequest = new Map<string, string>();
	const streams = new Map<string, StreamEntry>();

	const nextId = Effect.map(Clock.currentTimeMillis, (now) => `pl_${encodeUlidAt(now)}` as const);

	const drop = (entry: LeaseEntry) =>
		Effect.gen(function* () {
			if (leases.get(entry.id) !== entry) return;
			leases.delete(entry.id);
			for (const [request, id] of byRequest) if (id === entry.id) byRequest.delete(request);
			yield* Scope.close(entry.scope, Exit.void);
		});

	const reap = Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		for (const entry of [...leases.values()])
			if (entry.owner.isClosed() || (entry.streams.size === 0 && entry.expiresAt <= now))
				yield* drop(entry);
		for (const [id, stream] of streams) if (stream.owner.isClosed()) streams.delete(id);
	});

	const deny = (request: PlanLeaseRequest, error: GovernorError) =>
		Effect.gen(function* () {
			if (error.code === "budget_exceeded") {
				const now = yield* Clock.currentTimeMillis;
				const evaluation = yield* evaluateHierarchicalCaps({
					request,
					caps: yield* options.budget.caps(request),
					nowMs: now,
					usageForCap: (cap, key) => options.budget.usage(cap, key, request),
				});
				if (evaluation.denied)
					return reply({
						denied: "budget",
						detail: "budget",
						remainingBudget: evaluation.denied.remaining,
						cap: evaluation.denied.cap,
					});
			}
			if (error.code === "consent_required")
				return reply({ denied: "auth_required", detail: "background_consent" });
			if (error.code === "profile_limited" || error.code === "budget_exceeded")
				return reply({ denied: "usage_limit", detail: error.message });
			return yield* new HostCallError({
				code: error.code === "invalid_request" ? "invalid" : "unavailable",
				message: error.message,
			});
		});

	const grant = (request: PlanLeaseRequest, owner: PlanLeaseOwner) =>
		Effect.gen(function* () {
			yield* reap;
			if (yield* options.fenced(request.profileId))
				return reply({ denied: "auth_required", detail: "signed_out" });
			const scope = yield* Scope.make();
			const acquired = yield* options.governor
				.acquireLease(request)
				.pipe(Scope.provide(scope), Effect.result);
			if (acquired._tag === "Failure") {
				yield* Scope.close(scope, Exit.void);
				return yield* deny(request, acquired.failure);
			}
			if (owner.isClosed() || (yield* options.fenced(request.profileId))) {
				yield* Scope.close(scope, Exit.void);
				return reply({ denied: "auth_required", detail: "signed_out" });
			}
			const id = yield* nextId;
			const expiresAt = (yield* Clock.currentTimeMillis) + PLAN_LEASE_TTL_MS;
			leases.set(id, {
				id,
				request,
				owner,
				scope,
				lease: acquired.success,
				expiresAt,
				streams: new Set(),
			});
			byRequest.set(request.requestId, id);
			return reply({ planLeaseId: id, expiresAt });
		});

	const owned = (owner: PlanLeaseOwner, id: string) => {
		const entry = leases.get(id);
		return entry && entry.owner.runnerInstanceId === owner.runnerInstanceId ? entry : undefined;
	};

	const acquire = (request: PlanLeaseRequest, owner: PlanLeaseOwner) =>
		Effect.gen(function* () {
			const prior = byRequest.get(request.requestId);
			const existing = prior ? owned(owner, prior) : undefined;
			if (existing) return reply({ planLeaseId: existing.id, expiresAt: existing.expiresAt });
			return yield* grant(request, owner);
		});

	const renew = (id: string, owner: PlanLeaseOwner) =>
		Effect.gen(function* () {
			const entry = owned(owner, id);
			if (!entry)
				return yield* new HostCallError({ code: "not_found", message: "Unknown plan lease." });
			const now = yield* Clock.currentTimeMillis;
			if (yield* options.fenced(entry.request.profileId)) {
				yield* drop(entry);
				return reply({ denied: "auth_required", detail: "signed_out" });
			}
			if (
				(yield* entry.lease.preempted()) ||
				(entry.streams.size === 0 && entry.expiresAt <= now)
			) {
				yield* drop(entry);
				return yield* grant(entry.request, owner);
			}
			yield* entry.lease.markActiveRequest(entry.streams.size > 0);
			entry.expiresAt = now + PLAN_LEASE_TTL_MS;
			return reply({ planLeaseId: entry.id, expiresAt: entry.expiresAt });
		});

	const release = (id: string, owner: PlanLeaseOwner) =>
		Effect.gen(function* () {
			const entry = owned(owner, id);
			if (entry) yield* drop(entry);
			return {};
		});

	const streamBegin = (
		owner: PlanLeaseOwner,
		input: {
			readonly profileId: InferenceProfileId;
			readonly requestId: string;
			readonly planLeaseId?: string;
		},
	) =>
		Effect.gen(function* () {
			if (yield* options.fenced(input.profileId)) return { active: false };
			const entry = input.planLeaseId ? owned(owner, input.planLeaseId) : undefined;
			if (input.planLeaseId && (!entry || entry.request.profileId !== input.profileId))
				return { active: false };
			streams.set(input.requestId, {
				profileId: input.profileId,
				owner,
				leaseId: entry?.id,
			});
			if (entry) {
				entry.streams.add(input.requestId);
				yield* entry.lease.markActiveRequest(true);
			}
			return { active: true };
		});

	const streamFinish = (owner: PlanLeaseOwner, requestId: string) =>
		Effect.gen(function* () {
			const stream = streams.get(requestId);
			if (!stream || stream.owner.runnerInstanceId !== owner.runnerInstanceId) return {};
			streams.delete(requestId);
			const entry = stream.leaseId ? leases.get(stream.leaseId) : undefined;
			if (entry) {
				entry.streams.delete(requestId);
				if (entry.streams.size === 0) {
					yield* entry.lease.markActiveRequest(false);
					entry.expiresAt = (yield* Clock.currentTimeMillis) + PLAN_LEASE_TTL_MS;
				}
			}
			return {};
		});

	const liveStreams = (profileId: InferenceProfileId) =>
		Effect.sync(
			() =>
				[...streams.values()].filter((s) => s.profileId === profileId && !s.owner.isClosed())
					.length,
		);

	const abortProfile = (profileId: InferenceProfileId) =>
		Effect.gen(function* () {
			const owners = new Map<string, PlanLeaseOwner>();
			for (const [id, stream] of streams)
				if (stream.profileId === profileId) {
					streams.delete(id);
					owners.set(stream.owner.runnerInstanceId, stream.owner);
				}
			for (const entry of [...leases.values()])
				if (entry.request.profileId === profileId) {
					owners.set(entry.owner.runnerInstanceId, entry.owner);
					yield* drop(entry);
				}
			for (const owner of owners.values())
				if (!owner.isClosed())
					yield* owner
						.notify("inference.changed", { profileId, connection: "disconnected" })
						.pipe(Effect.ignore);
			return [...owners.values()].map((owner) => owner.threadId);
		});

	const releaseOwner = (runnerInstanceId: string) =>
		Effect.gen(function* () {
			for (const entry of [...leases.values()])
				if (entry.owner.runnerInstanceId === runnerInstanceId) yield* drop(entry);
		});

	return {
		acquire,
		renew,
		release,
		streamBegin,
		streamFinish,
		liveStreams,
		abortProfile,
		releaseOwner,
		reap,
	};
}

export const leasePriority = (leaseClass: string): WorkPriorityClass =>
	leaseClass === "interactive" ||
	leaseClass === "principal" ||
	leaseClass === "background" ||
	leaseClass === "utility" ||
	leaseClass === "compaction"
		? leaseClass
		: "background";
