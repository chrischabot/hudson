import type {
	ChannelNotificationsService,
	RecordNoticeResult,
} from "@hudson/channels/notifications";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { InboxItem, InboxPriority } from "@hudson/protocol/ssp/inbox";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { countBlockingNeeds, firewallTierOfFacts, type RankFacts, rankOf } from "./inbox/rank.ts";

const AttentionTier = Schema.Literals([0, 1, 2, 3, 4]);
type AttentionTier = typeof AttentionTier.Type;

const NotificationUrgency = Schema.Literals(["fyi", "normal", "urgent"]);
type NotificationUrgency = typeof NotificationUrgency.Type;

const NotificationDecision = Schema.Struct({
	tier: AttentionTier,
	urgency: NotificationUrgency,
	deliverOsBanner: Schema.Boolean,
	sound: Schema.Literals(["none", "default", "Glass"]),
	focusedSessionSuppressed: Schema.Boolean,
	suppressedReason: Schema.NullOr(Schema.String),
	relayedToThreadId: Schema.NullOr(Schema.String),
	fallbackFromThreadId: Schema.NullOr(Schema.String),
	serializedNeeds: Schema.NullOr(Schema.String),
	blockingBadgeIncrement: Schema.Boolean,
	target: Schema.Struct({
		threadId: Schema.String,
		itemId: Schema.optionalKey(Schema.String),
	}),
	rankPriority: Schema.optionalKey(
		Schema.Struct({
			level: Schema.Literals([1, 2, 3, 4]),
			reason: Schema.String,
		}),
	),
});
type NotificationDecision = typeof NotificationDecision.Type;

interface ThreadTopologyNode {
	readonly threadId: string;
	readonly lifecycle: string;
	readonly isDelegate?: boolean;
	readonly reportsToThreadId?: string | null;
	readonly parentThreadId?: string | null;
	readonly projectManagerThreadId?: string | null;
	readonly chiefThreadId?: string | null;
}

type RelayResolution =
	| { readonly kind: "human" }
	| {
			readonly kind: "relay";
			readonly targetThreadId: string;
			readonly fallbackFromThreadId: string | null;
			readonly hopDepth: number;
	  };

const LIVE_LIFECYCLES = new Set(["live", "active", "working", "waiting"]);
const MAX_RELAY_HOPS = 16;

const isLiveNode = (node: ThreadTopologyNode): boolean => LIVE_LIFECYCLES.has(node.lifecycle);

function resolveNotifyRecipient(
	threadId: string,
	topology: ReadonlyMap<string, ThreadTopologyNode>,
	callerKind: "user_typed" | "thread" | "autonomous" = "autonomous",
): RelayResolution {
	const source = topology.get(threadId);
	if (source?.isDelegate === true || callerKind === "user_typed") {
		return { kind: "human" };
	}
	const seen = new Set<string>([threadId]);
	const initialCandidate = source?.reportsToThreadId ?? source?.parentThreadId ?? null;
	let cursor: string | null = initialCandidate;
	let fallbackFromThreadId: string | null = null;
	let hops = 0;

	while (cursor !== null && hops < MAX_RELAY_HOPS) {
		if (seen.has(cursor)) break;
		seen.add(cursor);
		hops += 1;
		const node = topology.get(cursor);
		if (node && isLiveNode(node)) {
			return {
				kind: "relay",
				targetThreadId: node.threadId,
				fallbackFromThreadId,
				hopDepth: hops,
			};
		}
		if (fallbackFromThreadId === null) {
			fallbackFromThreadId = cursor;
		}
		const candidates = [
			node?.reportsToThreadId,
			node?.parentThreadId,
			node?.projectManagerThreadId,
			node?.chiefThreadId,
			source?.projectManagerThreadId,
			source?.chiefThreadId,
		];
		cursor =
			candidates.find(
				(id): id is string => typeof id === "string" && id.length > 0 && !seen.has(id),
			) ?? null;
	}

	for (const candidate of [source?.projectManagerThreadId, source?.chiefThreadId]) {
		if (candidate && !seen.has(candidate)) {
			const rootNode = topology.get(candidate);
			if (rootNode && isLiveNode(rootNode)) {
				return {
					kind: "relay",
					targetThreadId: rootNode.threadId,
					fallbackFromThreadId: fallbackFromThreadId ?? initialCandidate,
					hopDepth: hops + 1,
				};
			}
		}
	}

	return { kind: "human" };
}

function serializeNeedsForRelay(markdown: string, needs: readonly string[] = []): string {
	if (needs.length === 0) return markdown;
	return `${markdown}\n\nNeeds this thread asked to raise (not posted to the user):\n${needs.map((n) => `- ${n}`).join("\n")}`;
}

interface EvaluateNotificationInput {
	readonly threadId: string;
	readonly itemId?: string;
	readonly urgency: NotificationUrgency;
	readonly markdown: string;
	readonly needs?: readonly string[];
	readonly callerKind?: "user_typed" | "thread" | "autonomous";
	readonly quietTick?: boolean;
	readonly threadStatus?: "running" | "idle" | "waiting" | "failed";
	readonly quotaStreakCount?: number;
	readonly blocking?: boolean;
	readonly notificationsEnabled?: boolean;
	readonly soundEnabled?: boolean;
	readonly focusedThreadId?: string | null;
	readonly windowFocused?: boolean;
	readonly rankFacts?: RankFacts;
}

function evaluateNotificationDecision(
	input: EvaluateNotificationInput,
	topology: ReadonlyMap<string, ThreadTopologyNode>,
	nowMs: number,
): NotificationDecision {
	const target = {
		threadId: input.threadId,
		...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
	};
	const rankPriority: InboxPriority | undefined = input.rankFacts
		? rankOf(input.rankFacts, nowMs)
		: undefined;
	const rankTier = input.rankFacts ? firewallTierOfFacts(input.rankFacts, nowMs) : undefined;

	if (input.quietTick === true) {
		return {
			tier: 0,
			urgency: "fyi",
			deliverOsBanner: false,
			sound: "none",
			focusedSessionSuppressed: false,
			suppressedReason: "quiet_tick",
			relayedToThreadId: null,
			fallbackFromThreadId: null,
			serializedNeeds: null,
			blockingBadgeIncrement: false,
			target,
			...(rankPriority ? { rankPriority } : {}),
		};
	}

	if (input.threadStatus === "running" || (input.quotaStreakCount ?? 0) > 1) {
		return {
			tier: 0,
			urgency: "fyi",
			deliverOsBanner: false,
			sound: "none",
			focusedSessionSuppressed: false,
			suppressedReason:
				input.threadStatus === "running" ? "running_status" : "duplicate_quota_streak",
			relayedToThreadId: null,
			fallbackFromThreadId: null,
			serializedNeeds: null,
			blockingBadgeIncrement: false,
			target,
			...(rankPriority ? { rankPriority } : {}),
		};
	}

	const relay = resolveNotifyRecipient(input.threadId, topology, input.callerKind ?? "autonomous");
	if (relay.kind === "relay") {
		return {
			tier: 1,
			urgency: "fyi",
			deliverOsBanner: false,
			sound: "none",
			focusedSessionSuppressed: false,
			suppressedReason: "relayed_to_supervisor",
			relayedToThreadId: relay.targetThreadId,
			fallbackFromThreadId: relay.fallbackFromThreadId,
			serializedNeeds: serializeNeedsForRelay(input.markdown, input.needs),
			blockingBadgeIncrement: false,
			target,
			...(rankPriority ? { rankPriority } : {}),
		};
	}

	const focusedMatch =
		input.windowFocused !== false &&
		input.focusedThreadId !== null &&
		input.focusedThreadId !== undefined &&
		input.focusedThreadId === input.threadId;

	if (focusedMatch) {
		return {
			tier: rankTier === 4 ? 4 : input.blocking ? 3 : 2,
			urgency: input.urgency,
			deliverOsBanner: false,
			sound: "none",
			focusedSessionSuppressed: true,
			suppressedReason: "focused_session",
			relayedToThreadId: null,
			fallbackFromThreadId: null,
			serializedNeeds: null,
			blockingBadgeIncrement: input.blocking === true,
			target,
			...(rankPriority ? { rankPriority } : {}),
		};
	}

	const enabled = input.notificationsEnabled !== false;
	const deliverOsBanner =
		input.urgency === "urgent" ? true : input.urgency === "normal" ? enabled : false;
	const sound: NotificationDecision["sound"] = !deliverOsBanner
		? "none"
		: input.urgency === "urgent"
			? "Glass"
			: input.soundEnabled !== false
				? "default"
				: "none";

	const tier: AttentionTier =
		input.urgency === "urgent" || rankTier === 4
			? 4
			: input.blocking === true || rankTier === 3
				? 3
				: 2;

	return {
		tier,
		urgency: input.urgency,
		deliverOsBanner,
		sound,
		focusedSessionSuppressed: false,
		suppressedReason: deliverOsBanner ? null : "fyi_or_disabled",
		relayedToThreadId: null,
		fallbackFromThreadId: null,
		serializedNeeds: null,
		blockingBadgeIncrement: input.blocking === true,
		target,
		...(rankPriority ? { rankPriority } : {}),
	};
}

function computeDockBadgeCount(
	items: readonly Pick<InboxItem, "tab" | "kind" | "snoozedUntil" | "blocks">[],
): number {
	return countBlockingNeeds(items);
}

export interface AttentionFirewallService {
	readonly registerThread: (node: ThreadTopologyNode) => Effect.Effect<void>;
	readonly setFocusedThread: (threadId: string | null) => Effect.Effect<void>;
	readonly evaluateNotification: (
		input: EvaluateNotificationInput,
	) => Effect.Effect<NotificationDecision>;
	readonly resolveRelayTarget: (
		threadId: string,
		callerKind?: "user_typed" | "thread" | "autonomous",
	) => Effect.Effect<RelayResolution>;
	readonly recordChannelNotice: <R = never>(
		notifications: ChannelNotificationsService,
		input: EvaluateNotificationInput & {
			readonly noticeId: string;
			readonly foldKey?: string;
			readonly link?: string;
		},
	) => Effect.Effect<
		{
			readonly decision: NotificationDecision;
			readonly recorded: RecordNoticeResult;
		},
		unknown,
		R
	>;
	readonly dockBadgeCount: (
		items: readonly Pick<InboxItem, "tab" | "kind" | "snoozedUntil" | "blocks">[],
	) => Effect.Effect<number>;
	readonly markDismissed: (id: string, version: number) => Effect.Effect<void>;
	readonly markCompleted: (id: string, version: number) => Effect.Effect<void>;
	readonly shouldDisplayNeed: (
		id: string,
		version: number,
		signature: string,
	) => Effect.Effect<boolean>;
}

export class AttentionFirewall extends Context.Service<
	AttentionFirewall,
	AttentionFirewallService
>()("@hudson/host/AttentionFirewall") {}

function makeAttentionFirewall(): Effect.Effect<AttentionFirewallService> {
	return Effect.gen(function* () {
		const topologyRef = yield* Ref.make(new Map<string, ThreadTopologyNode>());
		const focusedRef = yield* Ref.make<string | null>(null);
		const closedMarksRef = yield* Ref.make(new Map<string, string>());

		const registerThread: AttentionFirewallService["registerThread"] = (node) =>
			Ref.update(topologyRef, (prev) => {
				const next = new Map(prev);
				next.set(node.threadId, node);
				return next;
			});

		const setFocusedThread: AttentionFirewallService["setFocusedThread"] = (threadId) =>
			Ref.set(focusedRef, threadId);

		const resolveRelayTarget: AttentionFirewallService["resolveRelayTarget"] = (
			threadId,
			callerKind = "autonomous",
		) =>
			Ref.get(topologyRef).pipe(
				Effect.map((map) => resolveNotifyRecipient(threadId, map, callerKind)),
			);

		const evaluateNotification: AttentionFirewallService["evaluateNotification"] = (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const topology = yield* Ref.get(topologyRef);
				const focused =
					input.focusedThreadId !== undefined ? input.focusedThreadId : yield* Ref.get(focusedRef);
				return evaluateNotificationDecision(
					{ ...input, focusedThreadId: focused },
					topology,
					nowMs,
				);
			});

		const recordChannelNotice: AttentionFirewallService["recordChannelNotice"] = (
			notifications,
			input,
		) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const decision = yield* evaluateNotification(input);
				const channelUrgency =
					decision.urgency === "urgent"
						? "urgent"
						: decision.urgency === "normal"
							? "important"
							: "routine";
				const recorded = yield* notifications.recordNotice(
					{
						noticeId: input.noticeId,
						at: nowMs,
						urgency: channelUrgency,
						markdown: input.markdown,
						...(input.foldKey !== undefined ? { foldKey: input.foldKey } : {}),
						...(input.link !== undefined ? { link: input.link } : {}),
						fromThreadId: input.threadId,
						...(input.quietTick !== undefined ? { quietTick: input.quietTick } : {}),
						...(input.callerKind !== undefined ? { callerKind: input.callerKind } : {}),
						...(input.needs !== undefined ? { needs: input.needs } : {}),
						...(decision.relayedToThreadId !== null
							? { reportsToThreadId: decision.relayedToThreadId }
							: {}),
					},
					{
						resolveRelay: (fromThreadId) =>
							resolveRelayTarget(fromThreadId, input.callerKind ?? "autonomous").pipe(
								Effect.map((res) => (res.kind === "relay" ? res.targetThreadId : null)),
							),
					},
				);
				return { decision, recorded };
			});

		const markDismissed: AttentionFirewallService["markDismissed"] = (id, version) =>
			Ref.update(closedMarksRef, (prev) => {
				const next = new Map(prev);
				next.set(id, `dismissed@${version}`);
				return next;
			});

		const markCompleted: AttentionFirewallService["markCompleted"] = (id, version) =>
			Ref.update(closedMarksRef, (prev) => {
				const next = new Map(prev);
				next.set(id, `completed@${version}`);
				return next;
			});

		const shouldDisplayNeed: AttentionFirewallService["shouldDisplayNeed"] = (
			id,
			version,
			signature,
		) =>
			Ref.get(closedMarksRef).pipe(
				Effect.map((marks) => {
					const closed = marks.get(id);
					if (closed === undefined) return true;
					const sigHash = sha256Hex(canonicalJson({ id, version, signature }));
					return closed === `reopened@${sigHash}`;
				}),
			);

		return {
			registerThread,
			setFocusedThread,
			evaluateNotification,
			resolveRelayTarget,
			recordChannelNotice,
			dockBadgeCount: (items) => Effect.succeed(computeDockBadgeCount(items)),
			markDismissed,
			markCompleted,
			shouldDisplayNeed,
		};
	});
}

export const AttentionFirewallLive: Layer.Layer<AttentionFirewall> = Layer.effect(
	AttentionFirewall,
	makeAttentionFirewall(),
);
