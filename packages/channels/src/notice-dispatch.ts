import * as Effect from "effect/Effect";
import type { ChannelGatewayService } from "./gateway.ts";
import type { NoticeDispatcher } from "./notifications.ts";
import type { ChannelError } from "./profiles.ts";

export function gatewayNoticeDispatcher(
	gateway: Pick<ChannelGatewayService, "adapters" | "outbox">,
): NoticeDispatcher<ChannelError> {
	const adapterFor = (bindingId: string) =>
		gateway.adapters.get(bindingId).pipe(Effect.orElseSucceed(() => undefined));
	return (request) =>
		Effect.gen(function* () {
			if (!("bindingId" in request.choice)) return { kind: "unavailable" as const };
			const choice = request.choice;
			const adapter = yield* adapterFor(choice.bindingId);
			if (!adapter) return { kind: "unavailable" as const };
			const room = yield* adapter
				.perform({
					kind: "openDM",
					bindingId: choice.bindingId,
					generation: adapter.generation,
					userId: choice.recipient,
				})
				.pipe(Effect.orElseSucceed(() => null));
			if (room === null || room.kind !== "room" || !room.room)
				return { kind: "unavailable" as const };
			yield* gateway.outbox.post({
				outboundId: request.outboundId,
				bindingId: choice.bindingId,
				conversationId: room.room,
				markdown: request.markdown,
				recipient: choice.recipient,
			});
			const outcome = yield* gateway.outbox.run(request.outboundId, adapterFor);
			if (outcome.state === "sent")
				return { kind: "sent" as const, platformIds: outcome.platformMessageIds ?? [] };
			if (outcome.state === "abandoned" || outcome.rejected)
				return { kind: "unavailable" as const };
			return {
				kind: "retry" as const,
				...(outcome.nextAttemptAt !== undefined ? { at: outcome.nextAttemptAt } : {}),
			};
		});
}
