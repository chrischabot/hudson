import type { ChannelGatewayService } from "@hudson/channels/gateway";
import { gatewayNoticeDispatcher } from "@hudson/channels/notice-dispatch";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { jsonNoStore } from "./errors.ts";

const HubChannelBriefing = Schema.Struct({
	threadId: Schema.NonEmptyString,
	requestId: Schema.NonEmptyString,
	briefing: Schema.Struct({
		occurrenceKey: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
		markdown: Schema.NonEmptyString.check(Schema.isMaxLength(16_000)),
	}),
});

export const isHubChannelBriefing = (body: unknown): body is typeof HubChannelBriefing.Type =>
	typeof body === "object" && body !== null && "briefing" in body;

export function acceptHubChannelBriefing(
	gateway: ChannelGatewayService,
	bindingId: string,
	body: unknown,
): Effect.Effect<Response> {
	return Schema.decodeUnknownEffect(HubChannelBriefing)(body).pipe(
		Effect.flatMap((input) =>
			gateway.notifications.dispatchMorningBriefing(
				{
					occurrenceKey: input.briefing.occurrenceKey,
					markdown: input.briefing.markdown,
					fromThreadId: input.threadId,
					chosenBindingId: bindingId,
				},
				gatewayNoticeDispatcher(gateway),
			),
		),
		Effect.map((result) =>
			jsonNoStore({
				occurrenceKey: result.occurrenceKey,
				replayed: result.replayed,
				deliveredTo:
					result.deliveredTo && "bindingId" in result.deliveredTo
						? result.deliveredTo.bindingId
						: null,
				platformMessageIds: result.platformIds,
			}),
		),
		Effect.catch((error) =>
			Effect.succeed(
				jsonNoStore(
					{
						error: error._tag === "SchemaError" ? "invalid_request" : "channel_unavailable",
						message: error.message,
					},
					error._tag === "SchemaError" ? 400 : 503,
				),
			),
		),
	);
}
