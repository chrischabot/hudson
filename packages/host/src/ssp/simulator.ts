import {
	BpSimulatorActionResult,
	BpSimulatorConsentResult,
	BpSimulatorListResult,
	BpSimulatorStreamResult,
} from "@hudson/protocol/bp/simulator";
import { type SimulatorSspMethod, simulatorContracts } from "@hudson/protocol/ssp/simulator";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import { ownerBrokerCall } from "./broker-owner.ts";
import { contracted, ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";

function wrapContractedOwner(
	method: SimulatorSspMethod,
	deps: SspDeps,
	fn: Parameters<typeof contracted>[0],
) {
	return ownerOnly(contracted(fn, deps.store, simulatorContracts[method]));
}

export const makeSimulatorHandlers = (deps: SspDeps): SspHandlers => ({
	"simulator.list": wrapContractedOwner("simulator.list", deps, ({ params }) =>
		Effect.gen(function* () {
			const input = params as { readonly threadId?: string };
			const raw = yield* ownerBrokerCall(deps, "simulator.list", {
				...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
			});
			return yield* Schema.decodeUnknownEffect(BpSimulatorListResult)(raw).pipe(
				Effect.mapError(
					(err) =>
						new HostCallError({
							code: "incompatible",
							message: `Invalid simulator.list broker payload: ${err.message}`,
						}),
				),
			);
		}),
	),
	"simulator.launch": wrapContractedOwner("simulator.launch", deps, ({ params, reqId }) =>
		Effect.gen(function* () {
			const input = params as {
				readonly threadId: string;
				readonly udid: string;
				readonly platform?: "ios" | "android";
				readonly bundleId?: string;
				readonly appPath?: string;
				readonly url?: string;
				readonly ancestorThreadId?: string;
			};
			const raw = yield* ownerBrokerCall(deps, "simulator.action", {
				threadId: input.threadId,
				callId: reqId,
				operation: {
					action: input.url ? "open_url" : input.appPath ? "install" : "launch",
					udid: input.udid,
					...(input.platform !== undefined ? { platform: input.platform } : {}),
					...(input.bundleId !== undefined ? { bundleId: input.bundleId } : {}),
					...(input.appPath !== undefined ? { appPath: input.appPath } : {}),
					...(input.url !== undefined ? { url: input.url } : {}),
					...(input.ancestorThreadId !== undefined
						? { ancestorThreadId: input.ancestorThreadId }
						: {}),
				},
			});
			return yield* Schema.decodeUnknownEffect(BpSimulatorActionResult)(raw).pipe(
				Effect.mapError(
					(err) =>
						new HostCallError({
							code: "incompatible",
							message: `Invalid simulator.launch broker payload: ${err.message}`,
						}),
				),
			);
		}),
	),
	"simulator.snapshot": wrapContractedOwner("simulator.snapshot", deps, ({ params, reqId }) =>
		Effect.gen(function* () {
			const input = params as {
				readonly threadId: string;
				readonly udid: string;
				readonly callerId?: string;
				readonly internalSelector?: boolean;
				readonly includeScreenshot?: boolean;
			};
			const inspectRaw = yield* ownerBrokerCall(deps, "simulator.action", {
				threadId: input.threadId,
				callId: `${reqId}:inspect`,
				operation: {
					action: "inspect",
					udid: input.udid,
					...(input.callerId !== undefined ? { callerId: input.callerId } : {}),
					...(input.internalSelector !== undefined
						? { internalSelector: input.internalSelector }
						: {}),
				},
			});
			const inspected = yield* Schema.decodeUnknownEffect(BpSimulatorActionResult)(inspectRaw).pipe(
				Effect.mapError(
					(err) =>
						new HostCallError({
							code: "incompatible",
							message: `Invalid simulator.snapshot broker payload: ${err.message}`,
						}),
				),
			);
			if (!inspected.snapshot) {
				return yield* Effect.fail(
					new HostCallError({
						code: "unavailable",
						message: "Simulator did not return an accessibility snapshot.",
					}),
				);
			}
			if (!input.includeScreenshot) {
				return {
					udid: input.udid,
					snapshot: inspected.snapshot,
				};
			}
			const shotRaw = yield* ownerBrokerCall(deps, "simulator.action", {
				threadId: input.threadId,
				callId: `${reqId}:shot`,
				operation: {
					action: "screenshot",
					udid: input.udid,
				},
			});
			const shot = yield* Schema.decodeUnknownEffect(BpSimulatorActionResult)(shotRaw).pipe(
				Effect.mapError(
					(err) =>
						new HostCallError({
							code: "incompatible",
							message: `Invalid simulator screenshot payload: ${err.message}`,
						}),
				),
			);
			return {
				udid: input.udid,
				snapshot: inspected.snapshot,
				...(shot.screenshotBase64 !== undefined ? { screenshotBase64: shot.screenshotBase64 } : {}),
				...(shot.mimeType !== undefined ? { mimeType: shot.mimeType } : {}),
			};
		}),
	),
	"simulator.interact": wrapContractedOwner("simulator.interact", deps, ({ params, reqId }) =>
		Effect.gen(function* () {
			const input = params as {
				readonly threadId: string;
				readonly udid: string;
				readonly action: (typeof BpSimulatorActionResult.Type)["action"];
				readonly selector?: string;
				readonly ref?: string;
				readonly ifInteraction?: string;
				readonly x?: number;
				readonly y?: number;
				readonly toX?: number;
				readonly toY?: number;
				readonly durationMs?: number;
				readonly text?: string;
				readonly key?: string;
				readonly button?: "home" | "lock" | "back" | "vol_up" | "vol_down";
				readonly direction?: "left" | "right";
				readonly angle?: number;
				readonly ancestorThreadId?: string;
			};
			const raw = yield* ownerBrokerCall(deps, "simulator.action", {
				threadId: input.threadId,
				callId: reqId,
				operation: {
					action: input.action,
					udid: input.udid,
					...(input.selector !== undefined ? { selector: input.selector } : {}),
					...(input.ref !== undefined ? { ref: input.ref } : {}),
					...(input.ifInteraction !== undefined ? { ifInteraction: input.ifInteraction } : {}),
					...(input.x !== undefined ? { x: input.x } : {}),
					...(input.y !== undefined ? { y: input.y } : {}),
					...(input.toX !== undefined ? { toX: input.toX } : {}),
					...(input.toY !== undefined ? { toY: input.toY } : {}),
					...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
					...(input.text !== undefined ? { text: input.text } : {}),
					...(input.key !== undefined ? { key: input.key } : {}),
					...(input.button !== undefined ? { button: input.button } : {}),
					...(input.direction !== undefined ? { direction: input.direction } : {}),
					...(input.angle !== undefined ? { angle: input.angle } : {}),
					...(input.ancestorThreadId !== undefined
						? { ancestorThreadId: input.ancestorThreadId }
						: {}),
				},
			});
			return yield* Schema.decodeUnknownEffect(BpSimulatorActionResult)(raw).pipe(
				Effect.mapError(
					(err) =>
						new HostCallError({
							code: "incompatible",
							message: `Invalid simulator.interact broker payload: ${err.message}`,
						}),
				),
			);
		}),
	),
	"simulator.stream": wrapContractedOwner("simulator.stream", deps, ({ params }) =>
		Effect.gen(function* () {
			const input = params as {
				readonly threadId?: string;
				readonly udid: string;
				readonly slot: "primary" | "secondary";
				readonly action: "open" | "close" | "frame";
				readonly generation: number;
				readonly fps?: number;
				readonly peerFeatures?: readonly string[];
			};
			const raw = yield* ownerBrokerCall(deps, "simulator.stream", {
				udid: input.udid,
				slot: input.slot,
				action: input.action,
				generation: input.generation,
				...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
				...(input.fps !== undefined ? { fps: input.fps } : {}),
				...(input.peerFeatures !== undefined ? { peerFeatures: [...input.peerFeatures] } : {}),
			});
			return yield* Schema.decodeUnknownEffect(BpSimulatorStreamResult)(raw).pipe(
				Effect.mapError(
					(err) =>
						new HostCallError({
							code: "incompatible",
							message: `Invalid simulator.stream broker payload: ${err.message}`,
						}),
				),
			);
		}),
	),
	"simulator.consent": wrapContractedOwner("simulator.consent", deps, ({ params }) =>
		Effect.gen(function* () {
			const input = params as {
				readonly localProbe: string;
				readonly udid?: string;
				readonly allow?: boolean;
				readonly agentToolsEnabled?: boolean;
				readonly isolationMode?: "isolated" | "shared";
				readonly releaseThreadId?: string;
				readonly claimThreadId?: string;
			};
			const raw = yield* ownerBrokerCall(deps, "simulator.consent", {
				localProbe: input.localProbe,
				...(input.udid !== undefined ? { udid: input.udid } : {}),
				...(input.allow !== undefined ? { allow: input.allow } : {}),
				...(input.agentToolsEnabled !== undefined
					? { agentToolsEnabled: input.agentToolsEnabled }
					: {}),
				...(input.isolationMode !== undefined ? { isolationMode: input.isolationMode } : {}),
				...(input.releaseThreadId !== undefined ? { releaseThreadId: input.releaseThreadId } : {}),
				...(input.claimThreadId !== undefined ? { claimThreadId: input.claimThreadId } : {}),
			});
			return yield* Schema.decodeUnknownEffect(BpSimulatorConsentResult)(raw).pipe(
				Effect.mapError(
					(err) =>
						new HostCallError({
							code: "incompatible",
							message: `Invalid simulator.consent broker payload: ${err.message}`,
						}),
				),
			);
		}),
	),
});
