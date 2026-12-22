import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { AttentionFirewallService } from "./attention-firewall.ts";

export const pushInteractionWithFirewall = (
	firewall: AttentionFirewallService | undefined,
	hubPeer:
		| {
				readonly push: (msg: {
					readonly notificationId: string;
					readonly threadId: string;
					readonly kind: "approval" | "question";
					readonly urgency: "normal";
					readonly title: string;
					readonly body: string;
					readonly link?: string;
				}) => Effect.Effect<unknown, unknown>;
		  }
		| undefined,
	input: {
		readonly threadId: string;
		readonly notificationId: string;
		readonly kind: "approval" | "question";
		readonly title: string | undefined;
		readonly body: string | undefined;
		readonly link?: string | undefined;
	},
): Effect.Effect<void> =>
	Effect.gen(function* () {
		const decision = firewall
			? yield* firewall.evaluateNotification({
					threadId: input.threadId,
					urgency: "urgent",
					markdown: input.body ?? input.title ?? "Action needed",
					callerKind: "thread",
					blocking: true,
				})
			: undefined;
		if (hubPeer && input.title && decision?.suppressedReason == null) {
			yield* hubPeer
				.push({
					notificationId: input.notificationId,
					threadId: input.threadId,
					kind: input.kind,
					urgency: "normal",
					title: input.title,
					body: input.body ?? input.title,
					...(input.link ? { link: input.link } : {}),
				})
				.pipe(
					Effect.catch((error) =>
						Effect.logWarning(`Interaction push was not sent: ${String(error)}`),
					),
				);
		}
	});

export const dispatchChannelNoticeWithFirewall = <A, E>(
	firewall: AttentionFirewallService | undefined,
	params: {
		readonly noticeId: string;
		readonly threadId: string;
		readonly urgency: "routine" | "important" | "urgent";
		readonly markdown: string;
		readonly foldKey?: string;
		readonly link?: string;
	},
	send: (input: {
		readonly noticeId: string;
		readonly at: number;
		readonly urgency: "routine" | "important" | "urgent";
		readonly markdown: string;
		readonly fromThreadId: string;
		readonly quietTick?: boolean;
		readonly foldKey?: string;
		readonly link?: string;
	}) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
	Effect.gen(function* () {
		const at = yield* Clock.currentTimeMillis;
		const decision = firewall
			? yield* firewall.evaluateNotification({
					threadId: params.threadId,
					urgency:
						params.urgency === "routine"
							? "fyi"
							: params.urgency === "important"
								? "normal"
								: "urgent",
					markdown: params.markdown,
					callerKind: "thread",
					blocking: params.urgency === "urgent",
				})
			: undefined;
		return yield* send({
			noticeId: params.noticeId,
			at,
			urgency: params.urgency,
			markdown: params.markdown,
			fromThreadId: decision?.relayedToThreadId ?? params.threadId,
			...(decision && decision.suppressedReason !== null ? { quietTick: true } : {}),
			...(params.foldKey ? { foldKey: params.foldKey } : {}),
			...(params.link ? { link: params.link } : {}),
		});
	});
