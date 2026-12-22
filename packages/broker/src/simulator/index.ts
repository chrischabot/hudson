import type {
	BpSimulatorConsentParams,
	BpSimulatorConsentResult,
	BpSimulatorListResult,
	BpSimulatorStreamParams,
	BpSimulatorStreamResult,
	SimulatorActionKind,
	SimulatorDevice,
	SimulatorOperation,
	SimulatorSlot,
	SimulatorSnapshot,
} from "@hudson/protocol/bp/simulator";
import { negotiateBrowserFrameCodec, SSP_FEATURE_BROWSER_FRAME_BYTES } from "@hudson/protocol/ssp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import { type BrokerFault, brokerPreEffectFault } from "../errors.ts";
import type { LiveViewHub } from "../live-view.ts";
import { A11yTreeEngine } from "./a11y-tree.ts";
import { validateEmulatorSerial } from "./android-grpc.ts";
import { makeSimulatorConsentManager, type SimulatorConsentManager } from "./consent.ts";
import { createLocalProbe, verifyLocalProbe } from "./local-probe.ts";
import {
	acquireMacOsNativeHandles,
	discoverLocalSimctlDevices,
	makeInMemorySimulatorDriver,
	type SimDaemonClient,
	type SimulatorDriverDevice,
	type SimulatorDriverPort,
	selectIosFoldableDisplay,
	VIEW_ONLY_BANNER,
	wrapDaemonClientAsDriver,
} from "./macos-xpc.ts";

export * from "./a11y-tree.ts";
export * from "./android-grpc.ts";
export * from "./consent.ts";
export * from "./local-probe.ts";
export * from "./macos-xpc.ts";

interface SimulatorActionOutcome {
	readonly ok: boolean;
	readonly action: SimulatorActionKind;
	readonly udid?: string;
	readonly devices?: readonly SimulatorDevice[];
	readonly snapshot?: SimulatorSnapshot;
	readonly screenshotBase64?: string;
	readonly mimeType?: "image/jpeg" | "image/png";
	readonly hingeAngle?: number;
	readonly displayMode?: "cover" | "inner";
	readonly inputAvailable?: boolean;
	readonly banner?: string;
	readonly detail?: string;
}

interface SimulatorStreamHandle {
	readonly udid: string;
	readonly slot: SimulatorSlot;
	readonly generation: number;
	readonly codec: "browser-frame-bytes.v1" | "inline-base64";
	readonly inputAvailable: boolean;
	readonly banner?: string;
	readonly pushFrameNow: () => Effect.Effect<typeof BpSimulatorStreamResult.Type, BrokerFault>;
	readonly close: () => Effect.Effect<void>;
}

export interface SimulatorEngineService {
	readonly listDevices: (
		threadId?: string,
	) => Effect.Effect<typeof BpSimulatorListResult.Type, BrokerFault>;
	readonly execute: (
		threadId: string,
		op: SimulatorOperation,
	) => Effect.Effect<SimulatorActionOutcome, BrokerFault>;
	readonly openStream: (
		udid: string,
		slot: SimulatorSlot,
		options: {
			readonly generation: number;
			readonly fps?: number;
			readonly peerFeatures?: readonly string[];
			readonly threadId?: string;
		},
	) => Effect.Effect<SimulatorStreamHandle, BrokerFault, Scope.Scope>;
	readonly handleStreamRpc: (
		params: typeof BpSimulatorStreamParams.Type,
	) => Effect.Effect<typeof BpSimulatorStreamResult.Type, BrokerFault>;
	readonly updateConsent: (
		params: typeof BpSimulatorConsentParams.Type,
	) => Effect.Effect<typeof BpSimulatorConsentResult.Type, BrokerFault>;
	readonly verifyLocalProbe: (probe: string) => Effect.Effect<boolean>;
	readonly createLocalProbe: () => ReturnType<typeof createLocalProbe>;
	readonly consent: SimulatorConsentManager;
	readonly a11y: A11yTreeEngine;
	readonly activeStreamSlots: () => Effect.Effect<
		Readonly<
			Record<SimulatorSlot, { readonly udid: string; readonly generation: number } | undefined>
		>
	>;
}

export class SimulatorEngine extends Context.Service<SimulatorEngine, SimulatorEngineService>()(
	"@hudson/broker/SimulatorEngine",
) {}

export interface SimulatorEngineOptions {
	readonly dataDir: string;
	readonly liveView?: LiveViewHub;
	readonly driver?: SimulatorDriverPort;
	readonly daemonClient?: SimDaemonClient;
	readonly discoverHostSimulators?: boolean;
	readonly localProbeDir?: string;
	readonly initialDevices?: readonly SimulatorDriverDevice[];
}

export function makeSimulatorEngine(
	options: SimulatorEngineOptions,
): Effect.Effect<SimulatorEngineService, BrokerFault, Scope.Scope> {
	return Effect.gen(function* () {
		const consent = yield* makeSimulatorConsentManager(options.dataDir);
		const a11y = new A11yTreeEngine();
		const driver: SimulatorDriverPort = options.driver
			? options.driver
			: options.daemonClient
				? wrapDaemonClientAsDriver(options.daemonClient)
				: makeInMemorySimulatorDriver(options.initialDevices ?? []);

		const slotRef = Ref.makeUnsafe<{
			primary?: {
				readonly udid: string;
				readonly generation: number;
				readonly fps: number;
				readonly codec: "browser-frame-bytes.v1" | "inline-base64";
				seq: number;
				fiber?: Fiber.Fiber<void, never>;
			};
			secondary?: {
				readonly udid: string;
				readonly generation: number;
				readonly fps: number;
				readonly codec: "browser-frame-bytes.v1" | "inline-base64";
				seq: number;
				fiber?: Fiber.Fiber<void, never>;
			};
		}>({});

		const collectDevices = (threadId?: string) =>
			Effect.gen(function* () {
				const consentState = yield* consent.getConsent();
				const driverList = yield* driver.listDevices();
				const hostSims =
					options.discoverHostSimulators === true ? yield* discoverLocalSimctlDevices(1200) : [];
				const merged = new Map<string, SimulatorDriverDevice>();
				for (const d of hostSims) {
					merged.set(d.udid, {
						udid: d.udid,
						name: d.name,
						platform: "ios",
						state: d.state,
						runtime: d.runtime,
						foldable: d.foldable,
						inputAvailable: true,
					});
				}
				for (const d of driverList) {
					merged.set(d.udid, d);
				}

				const out: SimulatorDevice[] = [];
				for (const dev of merged.values()) {
					if (dev.platform === "android") {
						const valid = yield* Effect.result(validateEmulatorSerial(dev.udid));
						if (valid._tag === "Failure") continue;
					}
					const lease = yield* consent.getLease(dev.udid);
					const usageState =
						dev.state === "Shutdown"
							? ("off" as const)
							: lease && threadId && lease.ownerThreadId === threadId
								? ("in_use" as const)
								: lease
									? ("leased" as const)
									: ("unassigned" as const);
					out.push({
						udid: dev.udid,
						name: dev.name,
						platform: dev.platform,
						state: dev.state,
						...(dev.runtime !== undefined ? { runtime: dev.runtime } : {}),
						foldable: dev.foldable,
						...(dev.hingeAngle !== undefined
							? {
									hingeAngle: dev.hingeAngle,
									displayMode: selectIosFoldableDisplay(dev.hingeAngle),
								}
							: {}),
						usageState,
						ownerThreadId: lease?.ownerThreadId ?? null,
						bootInstance: dev.bootInstance ?? null,
						inputAvailable: dev.inputAvailable,
						consented: consentState.allowedDevices.includes(dev.udid),
					});
				}
				return { devices: out, consentState };
			});

		const listDevices: SimulatorEngineService["listDevices"] = (threadId) =>
			collectDevices(threadId).pipe(
				Effect.map(({ devices, consentState }) => ({
					devices,
					agentToolsEnabled: consentState.agentToolsEnabled,
					isolationMode: consentState.isolationMode,
				})),
			);

		const execute: SimulatorEngineService["execute"] = (threadId, op) =>
			Effect.gen(function* () {
				if (op.action === "list") {
					const listed = yield* listDevices(threadId);
					return { ok: true, action: "list" as const, devices: listed.devices };
				}

				const udid = op.udid;
				if (!udid) {
					return yield* Effect.fail(
						brokerPreEffectFault("invalid", { reason: "missing_udid", action: op.action }),
					);
				}

				const listed = yield* collectDevices(threadId);
				const device = listed.devices.find((d) => d.udid === udid);
				const platform =
					op.platform ?? device?.platform ?? (udid.startsWith("emulator-") ? "android" : "ios");
				if (platform === "android") {
					yield* validateEmulatorSerial(udid);
				}

				const lease = yield* consent.acquireLease({
					udid,
					threadId,
					action: op.action,
					...(op.ancestorThreadId !== undefined ? { ancestorThreadId: op.ancestorThreadId } : {}),
					...(device?.bootInstance ? { bootInstance: device.bootInstance } : {}),
					bootedByBroker: op.action === "boot",
				});

				const runOp: Effect.Effect<SimulatorActionOutcome, BrokerFault> = Effect.gen(function* () {
					yield* consent.requireConsented(udid, op.action);

					return yield* consent.withConsentWatch<SimulatorActionOutcome, BrokerFault>(
						udid,
						Effect.gen(function* () {
							if (op.action === "boot") {
								const booted = yield* driver.bootDevice(udid, platform);
								a11y.resetDevice(udid, booted.bootInstance ?? "boot");
								return {
									ok: true,
									action: "boot" as const,
									udid,
									inputAvailable: booted.inputAvailable,
									...(!booted.inputAvailable ? { banner: VIEW_ONLY_BANNER } : {}),
								};
							}

							if (op.action === "shutdown") {
								yield* driver.shutdownDevice(udid);
								a11y.resetDevice(udid, "");
								yield* consent.releaseThreadLease(udid, threadId);
								return { ok: true, action: "shutdown" as const, udid };
							}

							if (op.action === "release_a11y") {
								if (driver.releaseA11y) {
									yield* driver.releaseA11y(udid);
								}
								return { ok: true, action: "release_a11y" as const, udid };
							}

							if (op.action === "screenshot") {
								const nowMs = yield* Clock.currentTimeMillis;
								const frame = yield* driver.captureFrame(udid, nowMs);
								return {
									ok: true,
									action: "screenshot" as const,
									udid,
									screenshotBase64: Buffer.from(frame.jpegBytes).toString("base64"),
									mimeType: "image/jpeg" as const,
								};
							}

							if (op.action === "inspect") {
								const raw = yield* driver.readA11yTree(udid);
								const normalized = a11y.normalizeAndTrack({
									udid,
									bootInstance: device?.bootInstance ?? "boot",
									platform,
									foregroundApp: raw.foregroundApp,
									root: raw.root,
									...(op.callerId !== undefined ? { callerId: op.callerId } : {}),
									...(op.internalSelector !== undefined
										? { internalSelector: op.internalSelector }
										: {}),
								});
								return {
									ok: true,
									action: "inspect" as const,
									udid,
									snapshot: normalized.snapshot,
								};
							}

							let resolvedCoords: { readonly x: number; readonly y: number } | undefined;
							if (op.ref !== undefined || op.selector !== undefined) {
								const raw = yield* driver.readA11yTree(udid);
								const normalized = a11y.normalizeAndTrack({
									udid,
									bootInstance: device?.bootInstance ?? "boot",
									platform,
									foregroundApp: raw.foregroundApp,
									root: raw.root,
									internalSelector: true,
								});
								const resolved = a11y.resolveElementTarget({
									tree: normalized,
									action: op.action,
									...(op.ref !== undefined ? { ref: op.ref } : {}),
									...(op.selector !== undefined ? { selector: op.selector } : {}),
									...(op.ifInteraction !== undefined ? { ifInteraction: op.ifInteraction } : {}),
								});
								if ("_tag" in resolved) {
									return yield* Effect.fail(resolved);
								}
								resolvedCoords = { x: resolved.targetX, y: resolved.targetY };
							} else {
								if (op.ifInteraction !== undefined) {
									const raw = yield* driver.readA11yTree(udid);
									const normalized = a11y.normalizeAndTrack({
										udid,
										bootInstance: device?.bootInstance ?? "boot",
										platform,
										foregroundApp: raw.foregroundApp,
										root: raw.root,
										internalSelector: true,
									});
									const stale = a11y.verifyInteractionHash(normalized, op.ifInteraction);
									if (stale) {
										return yield* Effect.fail(stale);
									}
								}
								if (op.x !== undefined && op.y !== undefined) {
									resolvedCoords = { x: op.x, y: op.y };
								}
							}

							const dispatchEffect =
								platform === "ios"
									? Effect.scoped(
											acquireMacOsNativeHandles(`ai.hudson.simulator.${udid}`).pipe(
												Effect.andThen(driver.sendAction(udid, op, resolvedCoords)),
											),
										)
									: driver.sendAction(udid, op, resolvedCoords);

							const reply = yield* dispatchEffect;
							const mode = reply.displayMode ?? reply.display;
							return {
								ok: true,
								action: op.action,
								udid,
								...(typeof reply.hingeAngle === "number" ? { hingeAngle: reply.hingeAngle } : {}),
								...(mode === "cover" || mode === "inner" ? { displayMode: mode } : {}),
							};
						}),
					);
				}).pipe(Effect.ensuring(consent.releaseInflight(udid, lease.ownerThreadId)));

				return yield* runOp;
			});

		const publishSlotFrame = (
			udid: string,
			slot: SimulatorSlot,
			generation: number,
			seq: number,
			codec: "browser-frame-bytes.v1" | "inline-base64",
		): Effect.Effect<typeof BpSimulatorStreamResult.Type, BrokerFault> =>
			Effect.gen(function* () {
				const slots = yield* Ref.get(slotRef);
				const current = slots[slot];
				if (!current || current.udid !== udid || current.generation !== generation) {
					return yield* Effect.fail(
						brokerPreEffectFault("conflict", {
							reason: "stale_stream_generation",
							slot,
							generation,
						}),
					);
				}
				const listed = yield* collectDevices();
				const dev = listed.devices.find((d) => d.udid === udid);
				const inputAvailable = dev?.inputAvailable ?? true;
				const frame = yield* driver.captureFrame(udid, seq);
				const nowMs = yield* Clock.currentTimeMillis;
				if (options.liveView) {
					yield* options.liveView.publishFrame(
						{
							seq,
							tabId: `sim:${udid}`,
							width: frame.width,
							height: frame.height,
							timestampMs: nowMs,
							mimeType: "image/jpeg",
							byteLength: frame.jpegBytes.byteLength,
							streamSource: "simulator",
							generation,
							...(dev?.hingeAngle !== undefined ? { foldAngle: dev.hingeAngle } : {}),
						},
						frame.jpegBytes,
					);
				}
				return {
					udid,
					slot,
					generation,
					active: true,
					codec,
					inputAvailable,
					...(!inputAvailable ? { banner: VIEW_ONLY_BANNER } : {}),
					frameSeq: seq,
					width: frame.width,
					height: frame.height,
					dataBase64: Buffer.from(frame.jpegBytes).toString("base64"),
				};
			});

		const closeSlot = (slot: SimulatorSlot): Effect.Effect<void> =>
			Effect.gen(function* () {
				const existing = (yield* Ref.get(slotRef))[slot];
				if (!existing) return;
				yield* Ref.update(slotRef, (s) => {
					const next = { ...s };
					delete next[slot];
					return next;
				});
				if (existing.fiber) {
					yield* Fiber.interrupt(existing.fiber);
				}
				yield* consent.markDetached(existing.udid);
			});

		const openStream: SimulatorEngineService["openStream"] = (udid, slot, opts) =>
			Effect.acquireRelease(
				Effect.gen(function* () {
					const currentSlots = yield* Ref.get(slotRef);
					const otherSlot: SimulatorSlot = slot === "primary" ? "secondary" : "primary";
					if (currentSlots[otherSlot]?.udid === udid) {
						return yield* Effect.fail(
							brokerPreEffectFault(
								"conflict",
								{ reason: "duplicate_udid_in_other_slot", udid, slot },
								`Simulator ${udid} is already open in the ${otherSlot} slot.`,
							),
						);
					}
					if (currentSlots[slot]) {
						yield* closeSlot(slot);
					}
					const codec =
						negotiateBrowserFrameCodec(opts.peerFeatures ?? [SSP_FEATURE_BROWSER_FRAME_BYTES]) ===
						SSP_FEATURE_BROWSER_FRAME_BYTES
							? ("browser-frame-bytes.v1" as const)
							: ("inline-base64" as const);
					const fps = Math.min(30, Math.max(1, opts.fps ?? 30));
					const slotEntry: NonNullable<typeof currentSlots.primary> = {
						udid,
						generation: opts.generation,
						fps,
						codec,
						seq: 0,
					};
					yield* Ref.update(slotRef, (s) => ({ ...s, [slot]: slotEntry }));

					const listed = yield* collectDevices(opts.threadId);
					const dev = listed.devices.find((d) => d.udid === udid);
					const inputAvailable = dev?.inputAvailable ?? true;

					const pushFrameNow = () => {
						slotEntry.seq += 1;
						return publishSlotFrame(udid, slot, opts.generation, slotEntry.seq, codec);
					};

					if (options.liveView) {
						const intervalMs = Math.max(33, Math.floor(1000 / fps));
						const fiber = yield* Effect.forever(
							Effect.gen(function* () {
								yield* pushFrameNow().pipe(Effect.ignore);
								yield* Effect.sleep(Duration.millis(intervalMs));
							}),
						).pipe(Effect.forkScoped);
						slotEntry.fiber = fiber;
					}

					return {
						udid,
						slot,
						generation: opts.generation,
						codec,
						inputAvailable,
						...(!inputAvailable ? { banner: VIEW_ONLY_BANNER } : {}),
						pushFrameNow,
						close: () => closeSlot(slot),
					} satisfies SimulatorStreamHandle;
				}),
				(handle) => handle.close(),
			);

		const handleStreamRpc: SimulatorEngineService["handleStreamRpc"] = (params) =>
			Effect.gen(function* () {
				const slots = yield* Ref.get(slotRef);
				const otherSlot: SimulatorSlot = params.slot === "primary" ? "secondary" : "primary";
				const codec =
					negotiateBrowserFrameCodec(params.peerFeatures ?? [SSP_FEATURE_BROWSER_FRAME_BYTES]) ===
					SSP_FEATURE_BROWSER_FRAME_BYTES
						? ("browser-frame-bytes.v1" as const)
						: ("inline-base64" as const);
				const listed = yield* collectDevices(params.threadId);
				const dev = listed.devices.find((d) => d.udid === params.udid);
				const inputAvailable = dev?.inputAvailable ?? true;

				if (params.action === "close") {
					yield* closeSlot(params.slot);
					return {
						udid: params.udid,
						slot: params.slot,
						generation: params.generation,
						active: false,
						codec,
						inputAvailable,
						...(!inputAvailable ? { banner: VIEW_ONLY_BANNER } : {}),
					};
				}

				if (params.action === "open") {
					if (slots[otherSlot]?.udid === params.udid) {
						return yield* Effect.fail(
							brokerPreEffectFault(
								"conflict",
								{ reason: "duplicate_udid_in_other_slot", udid: params.udid, slot: params.slot },
								`Simulator ${params.udid} is already open in the ${otherSlot} slot.`,
							),
						);
					}
					if (slots[params.slot]) {
						yield* closeSlot(params.slot);
					}
					yield* Ref.update(slotRef, (s) => ({
						...s,
						[params.slot]: {
							udid: params.udid,
							generation: params.generation,
							fps: Math.min(30, Math.max(1, params.fps ?? 30)),
							codec,
							seq: 0,
						},
					}));
				}

				const current = (yield* Ref.get(slotRef))[params.slot];
				if (!current || current.udid !== params.udid || current.generation !== params.generation) {
					return yield* Effect.fail(
						brokerPreEffectFault("conflict", {
							reason: "stale_stream_generation",
							slot: params.slot,
							generation: params.generation,
						}),
					);
				}
				current.seq += 1;
				return yield* publishSlotFrame(
					params.udid,
					params.slot,
					params.generation,
					current.seq,
					codec,
				);
			});

		const updateConsent: SimulatorEngineService["updateConsent"] = (params) =>
			Effect.gen(function* () {
				const ok = verifyLocalProbe(params.localProbe, options.localProbeDir);
				if (!ok) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"denied",
							{ reason: "invalid_local_probe" },
							"Simulator consent mutations require a valid split-UUID local probe.",
						),
					);
				}
				if (params.releaseThreadId && params.udid) {
					yield* consent.releaseThreadLease(params.udid, params.releaseThreadId);
				}
				if (params.claimThreadId && params.udid) {
					yield* consent.claimThreadLease(params.udid, params.claimThreadId);
				}
				const next = yield* consent.setConsent({
					...(params.udid !== undefined ? { udid: params.udid } : {}),
					...(params.allow !== undefined ? { allow: params.allow } : {}),
					...(params.agentToolsEnabled !== undefined
						? { agentToolsEnabled: params.agentToolsEnabled }
						: {}),
					...(params.isolationMode !== undefined ? { isolationMode: params.isolationMode } : {}),
				});
				return {
					agentToolsEnabled: next.agentToolsEnabled,
					isolationMode: next.isolationMode,
					allowedDevices: next.allowedDevices,
					sharedDevices: next.sharedDevices,
				};
			});

		const activeStreamSlots: SimulatorEngineService["activeStreamSlots"] = () =>
			Ref.get(slotRef).pipe(
				Effect.map((s) => ({
					primary: s.primary
						? { udid: s.primary.udid, generation: s.primary.generation }
						: undefined,
					secondary: s.secondary
						? { udid: s.secondary.udid, generation: s.secondary.generation }
						: undefined,
				})),
			);

		return {
			listDevices,
			execute,
			openStream,
			handleStreamRpc,
			updateConsent,
			verifyLocalProbe: (probe) =>
				Effect.sync(() => verifyLocalProbe(probe, options.localProbeDir)),
			createLocalProbe: () => createLocalProbe(options.localProbeDir),
			consent,
			a11y,
			activeStreamSlots,
		};
	});
}
