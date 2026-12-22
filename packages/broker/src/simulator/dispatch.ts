import type {
	BpSimulatorActionParams,
	BpSimulatorConsentParams,
	BpSimulatorListParams,
	BpSimulatorStreamParams,
} from "@hudson/protocol/bp/simulator";
import * as Effect from "effect/Effect";
import { type BrokerFault, brokerPreEffectFault } from "../errors.ts";
import type { BrokerPrincipal } from "../principal-gate.ts";
import type { SimulatorEngineService } from "./index.ts";

type SimulatorMethod =
	| "simulator.list"
	| "simulator.action"
	| "simulator.stream"
	| "simulator.consent";

export function dispatchSimulatorCall(
	simulator: SimulatorEngineService | undefined,
	principal: BrokerPrincipal | undefined,
	method: SimulatorMethod,
	rawParams: unknown,
): Effect.Effect<{ readonly result: unknown }, BrokerFault> {
	if (method === "simulator.consent" && principal !== "host") {
		return Effect.fail(
			brokerPreEffectFault(
				"denied",
				{ reason: "host_call_only" },
				"Simulator consent is managed only by the host daemon.",
			),
		);
	}
	if (!simulator) {
		return Effect.fail(
			brokerPreEffectFault(
				"unavailable",
				{ reason: "simulator_unavailable" },
				"Simulator engine is unavailable.",
			),
		);
	}
	switch (method) {
		case "simulator.list":
			return simulator
				.listDevices((rawParams as typeof BpSimulatorListParams.Type).threadId)
				.pipe(Effect.map((result) => ({ result })));
		case "simulator.action": {
			const p = rawParams as typeof BpSimulatorActionParams.Type;
			return simulator.execute(p.threadId, p.operation).pipe(Effect.map((result) => ({ result })));
		}
		case "simulator.stream":
			return simulator
				.handleStreamRpc(rawParams as typeof BpSimulatorStreamParams.Type)
				.pipe(Effect.map((result) => ({ result })));
		case "simulator.consent":
			return simulator
				.updateConsent(rawParams as typeof BpSimulatorConsentParams.Type)
				.pipe(Effect.map((result) => ({ result })));
	}
}
