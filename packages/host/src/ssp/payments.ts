import { ownerRailOrder } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import type { SspDeps, SspHandlers } from "./context.ts";
import { decodeSspParams, readHostSettings, writeHostSettings } from "./settings.ts";

const RAIL_ORDER = "capabilities.payments.rail_order";
const BROKER_RAIL =
	"Payment rails are resolved by the broker when a purchase is planned; this host does not observe their readiness.";

export const makePaymentsHandlers = (deps: SspDeps): SspHandlers => ({
	"payments.status": ({ params }) =>
		Effect.gen(function* () {
			yield* decodeSspParams("payments.status", params);
			const { settings } = yield* readHostSettings(deps.store);
			const order = ownerRailOrder(settings[RAIL_ORDER]);
			return {
				rails: order.railOrder.map((rail) => ({ rail, state: "unknown", detail: BROKER_RAIL })),
				stripeLink: { state: "unknown", detail: BROKER_RAIL },
				cards: [],
				railOrder: order.railOrder,
				customOrder: order.customOrder,
			};
		}),
	"payments.preferences.set": ({ params }) =>
		Effect.gen(function* () {
			const decoded = yield* decodeSspParams("payments.preferences.set", params);
			const { settings } = yield* writeHostSettings(deps, { [RAIL_ORDER]: decoded.railOrder });
			return ownerRailOrder(settings[RAIL_ORDER]);
		}),
});
