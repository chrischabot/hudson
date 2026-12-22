import { makeChannelDrainService } from "@hudson/channels/drain";
import type { ChannelGatewayService } from "@hudson/channels/gateway";
import * as Effect from "effect/Effect";

export { REPAIR_CHECK_MS } from "@hudson/channels/stream-repair";

export const makeHubChannelDrain = (gateway: ChannelGatewayService, leaseOwner: string) => {
	const service = makeChannelDrainService({
		storage: gateway.storage,
		outbox: gateway.outbox,
		streams: gateway.streams,
		adapterFor: (bindingId) =>
			gateway.adapters.get(bindingId).pipe(Effect.orElseSucceed(() => undefined)),
	});
	return service
		.drain({ leaseOwner, includeOutbox: true, includeStreams: true })
		.pipe(Effect.map((report) => report.nextWakeAt ?? undefined));
};
