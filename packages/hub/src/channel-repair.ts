import type { ChannelGatewayService } from "@hudson/channels/gateway";
import { makeStreamRepair } from "@hudson/channels/stream-repair";
import * as Effect from "effect/Effect";

export { REPAIR_CHECK_MS } from "@hudson/channels/stream-repair";

export const repairHubStreams = (gateway: ChannelGatewayService) =>
	makeStreamRepair({
		storage: gateway.storage,
		streams: gateway.streams,
		adapterFor: (bindingId) =>
			gateway.adapters.get(bindingId).pipe(Effect.orElseSucceed(() => undefined)),
	});
