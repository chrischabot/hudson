import { dlopen, FFIType, ptr } from "bun:ffi";
import { createConnection, type Socket } from "node:net";
import type { SimulatorOperation, SimulatorPlatform } from "@hudson/protocol/bp/simulator";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { type BrokerFault, brokerFault, brokerPreEffectFault } from "../errors.ts";
import type { RawA11yInputNode } from "./a11y-tree.ts";
import { defaultAndroidAccessibilityRoot, redactAndroidPasswordFields } from "./android-grpc.ts";

const IOS_COVER_MAX_ANGLE = 36.0;
export const VIEW_ONLY_BANNER = "View-only mode (Xcode 27+ required for touch/keyboard)";

let activeDispatchQueues = 0;
let activeColorSpaces = 0;

interface NativeDispatchFfi {
	readonly dispatchQueueCreate: (label: Uint8Array) => number;
	readonly dispatchRelease: (queue: number) => void;
}

interface NativeCoreGraphicsFfi {
	readonly createSrgbColorSpace: () => number;
	readonly releaseColorSpace: (cs: number) => void;
}

let cachedDispatchFfi: NativeDispatchFfi | null | undefined;
let cachedCgFfi: NativeCoreGraphicsFfi | null | undefined;

function getDispatchFfi(): NativeDispatchFfi | null {
	if (cachedDispatchFfi !== undefined) return cachedDispatchFfi;
	if (process.platform !== "darwin") {
		cachedDispatchFfi = null;
		return null;
	}
	try {
		const lib = dlopen("/usr/lib/system/libdispatch.dylib", {
			dispatch_queue_create: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
			dispatch_release: { args: [FFIType.u64], returns: FFIType.void },
		});
		cachedDispatchFfi = {
			dispatchQueueCreate: (label) => Number(lib.symbols.dispatch_queue_create(ptr(label), null)),
			dispatchRelease: (queue) => {
				if (queue !== 0) lib.symbols.dispatch_release(queue);
			},
		};
	} catch {
		cachedDispatchFfi = null;
	}
	return cachedDispatchFfi;
}

function getCoreGraphicsFfi(): NativeCoreGraphicsFfi | null {
	if (cachedCgFfi !== undefined) return cachedCgFfi;
	if (process.platform !== "darwin") {
		cachedCgFfi = null;
		return null;
	}
	try {
		const lib = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", {
			CGColorSpaceCreateDeviceRGB: { args: [], returns: FFIType.u64 },
			CGColorSpaceRelease: { args: [FFIType.u64], returns: FFIType.void },
		});
		cachedCgFfi = {
			createSrgbColorSpace: () => Number(lib.symbols.CGColorSpaceCreateDeviceRGB()),
			releaseColorSpace: (cs) => {
				if (cs !== 0) lib.symbols.CGColorSpaceRelease(cs);
			},
		};
	} catch {
		cachedCgFfi = null;
	}
	return cachedCgFfi;
}

interface MacOsNativeHandles {
	readonly dispatchQueuePtr: number;
	readonly colorSpacePtr: number;
	readonly label: string;
}

export function getMacOsNativeHandleCounts(): {
	readonly dispatchQueues: number;
	readonly colorSpaces: number;
} {
	return { dispatchQueues: activeDispatchQueues, colorSpaces: activeColorSpaces };
}

export function acquireMacOsNativeHandles(
	label = "ai.hudson.simulator.hid",
): Effect.Effect<MacOsNativeHandles, BrokerFault, Scope.Scope> {
	// invariant(06-simulators §5.1, §6.3): wrap dispatch_queue_create & CGColorSpace in Scope finalizers calling dispatch_release & CGColorSpaceRelease
	return Effect.acquireRelease(
		Effect.sync(() => {
			const dispatchFfi = getDispatchFfi();
			const cgFfi = getCoreGraphicsFfi();
			const labelBytes = new TextEncoder().encode(`${label}\0`);
			const dispatchQueuePtr = dispatchFfi ? dispatchFfi.dispatchQueueCreate(labelBytes) : 1;
			const colorSpacePtr = cgFfi ? cgFfi.createSrgbColorSpace() : 1;
			activeDispatchQueues += 1;
			activeColorSpaces += 1;
			return { dispatchQueuePtr, colorSpacePtr, label };
		}),
		(handles) =>
			Effect.sync(() => {
				const dispatchFfi = getDispatchFfi();
				const cgFfi = getCoreGraphicsFfi();
				if (dispatchFfi && handles.dispatchQueuePtr !== 0) {
					dispatchFfi.dispatchRelease(handles.dispatchQueuePtr);
				}
				if (cgFfi && handles.colorSpacePtr !== 0) {
					cgFfi.releaseColorSpace(handles.colorSpacePtr);
				}
				activeDispatchQueues = Math.max(0, activeDispatchQueues - 1);
				activeColorSpaces = Math.max(0, activeColorSpaces - 1);
			}),
	);
}

export function selectIosFoldableDisplay(hingeAngleDeg: number): "cover" | "inner" {
	return hingeAngleDeg <= IOS_COVER_MAX_ANGLE ? "cover" : "inner";
}

export function rawTouchRatiosForExif(
	normX: number,
	normY: number,
	exifOrientation: number,
): { readonly x: number; readonly y: number } {
	const x = Math.min(1, Math.max(0, normX));
	const y = Math.min(1, Math.max(0, normY));
	switch (exifOrientation) {
		case 3:
			return { x: 1 - x, y: 1 - y };
		case 6:
			return { x: 1 - y, y: x };
		case 8:
			return { x: y, y: 1 - x };
		default:
			return { x, y };
	}
}

export function synthesizeSimulatorJpeg(
	seq: number,
	width: number,
	height: number,
): Uint8Array<ArrayBuffer> {
	const tag = new TextEncoder().encode(`hudson-sim:${seq}:${width}x${height}`);
	const buf = new Uint8Array(new ArrayBuffer(8 + tag.byteLength));
	buf[0] = 0xff;
	buf[1] = 0xd8;
	buf[2] = 0xff;
	buf[3] = 0xfe;
	const len = tag.byteLength + 2;
	buf[4] = (len >>> 8) & 0xff;
	buf[5] = len & 0xff;
	buf.set(tag, 6);
	buf[6 + tag.byteLength] = 0xff;
	buf[7 + tag.byteLength] = 0xd9;
	return buf;
}

export interface SimDaemonClient {
	readonly call: (
		method: string,
		params: Readonly<Record<string, unknown>>,
	) => Effect.Effect<Record<string, unknown>, BrokerFault>;
}

export function connectSimDaemonUds(
	socketPath: string,
): Effect.Effect<SimDaemonClient, BrokerFault, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.tryPromise({
			try: () =>
				new Promise<Socket>((resolve, reject) => {
					const sock = createConnection(socketPath);
					sock.once("connect", () => resolve(sock));
					sock.once("error", reject);
				}),
			catch: (cause) =>
				brokerFault(
					"unavailable",
					{ reason: "sim_daemon_connect_failed", socketPath },
					{ message: `Failed to connect to sim-daemon at ${socketPath}`, cause },
				),
		}),
		(sock) =>
			Effect.sync(() => {
				sock.destroy();
			}),
	).pipe(
		Effect.map((sock) => {
			let nextId = 1;
			let pending = Promise.resolve();
			const call: SimDaemonClient["call"] = (method, params) => {
				const task = pending.then(
					() =>
						new Promise<Record<string, unknown>>((resolve, reject) => {
							const id = nextId++;
							const payload = new TextEncoder().encode(JSON.stringify({ id, method, params }));
							const frame = Buffer.allocUnsafe(4 + payload.byteLength);
							frame.writeUInt32BE(payload.byteLength, 0);
							frame.set(payload, 4);

							let acc = Buffer.alloc(0);
							const cleanup = () => {
								sock.off("data", onData);
								sock.off("error", onError);
								sock.off("close", onClose);
							};
							const onError = (err: Error) => {
								cleanup();
								reject(err);
							};
							const onClose = () => {
								cleanup();
								reject(new Error("sim-daemon socket closed"));
							};
							const onData = (chunk: Buffer) => {
								acc = Buffer.concat([acc, chunk]);
								if (acc.byteLength < 4) return;
								const expected = acc.readUInt32BE(0);
								if (acc.byteLength < 4 + expected) return;
								const jsonBuf = acc.subarray(4, 4 + expected);
								cleanup();
								try {
									const decoded = JSON.parse(jsonBuf.toString("utf8")) as {
										ok?: boolean;
										result?: Record<string, unknown>;
										error?: { code?: string; message?: string };
									};
									if (!decoded.ok) {
										reject(
											brokerPreEffectFault(
												decoded.error?.code === "not_found"
													? "not_found"
													: decoded.error?.code === "denied"
														? "denied"
														: decoded.error?.code === "invalid"
															? "invalid"
															: "unavailable",
												{ reason: decoded.error?.code ?? "sim_daemon_error" },
												decoded.error?.message ?? "sim-daemon error",
											),
										);
										return;
									}
									resolve(decoded.result ?? {});
								} catch (err) {
									reject(err);
								}
							};
							sock.on("data", onData);
							sock.once("error", onError);
							sock.once("close", onClose);
							sock.write(frame);
						}),
				);
				pending = task.then(
					() => undefined,
					() => undefined,
				);
				return Effect.tryPromise({
					try: () => task,
					catch: (cause) =>
						cause instanceof Error && cause.name === "BrokerFault"
							? (cause as BrokerFault)
							: brokerFault("unavailable", { reason: "sim_daemon_rpc_failed" }, { cause }),
				});
			};
			return { call };
		}),
	);
}

interface DiscoveredSimctlDevice {
	readonly udid: string;
	readonly name: string;
	readonly state: "Booted" | "Shutdown" | "Creating" | "ShuttingDown";
	readonly runtime: string;
	readonly foldable: boolean;
}

export function discoverLocalSimctlDevices(
	timeoutMs = 1500,
): Effect.Effect<readonly DiscoveredSimctlDevice[], BrokerFault> {
	if (process.platform !== "darwin") return Effect.succeed([]);
	return Effect.tryPromise({
		try: async () => {
			// @guard:raw-spawn
			const proc = Bun.spawn(["xcrun", "simctl", "list", "devices", "available", "--json"], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const timer = setTimeout(() => {
				try {
					proc.kill();
				} catch {}
			}, timeoutMs);
			try {
				const [stdoutText, code] = await Promise.all([
					new Response(proc.stdout).text(),
					proc.exited,
				]);
				if (code !== 0) return [];
				const parsed = JSON.parse(stdoutText) as {
					readonly devices?: Record<
						string,
						readonly {
							readonly udid?: string;
							readonly name?: string;
							readonly state?: string;
							readonly isAvailable?: boolean;
						}[]
					>;
				};
				const out: DiscoveredSimctlDevice[] = [];
				for (const [runtime, entries] of Object.entries(parsed.devices ?? {})) {
					for (const item of entries) {
						if (!item.udid || item.isAvailable === false) continue;
						const name = item.name ?? item.udid;
						const state =
							item.state === "Booted" || item.state === "Creating" || item.state === "ShuttingDown"
								? item.state
								: "Shutdown";
						out.push({
							udid: item.udid,
							name,
							state,
							runtime,
							foldable: /duo|fold/iu.test(name),
						});
					}
				}
				return out;
			} finally {
				clearTimeout(timer);
			}
		},
		catch: () => brokerFault("unavailable", { reason: "simctl_probe_failed" }),
	}).pipe(Effect.orElseSucceed(() => []));
}

export function defaultIosAccessibilityRoot(udid: string, appName: string): RawA11yInputNode {
	return {
		windowId: 1,
		sourceNodeId: `ios:${udid}:root`,
		role: "application",
		cls: "UIWindow",
		pkg: appName,
		resId: "",
		txt: appName,
		clickable: false,
		enabled: true,
		bounds: { x: 0, y: 0, w: 393, h: 852 },
		children: [],
	};
}

export interface SimulatorDriverDevice {
	readonly udid: string;
	readonly name: string;
	readonly platform: SimulatorPlatform;
	readonly state: "Booted" | "Shutdown" | "Creating" | "ShuttingDown";
	readonly runtime?: string;
	readonly foldable: boolean;
	readonly hingeAngle?: number;
	readonly width?: number;
	readonly height?: number;
	readonly inputAvailable: boolean;
	readonly bootInstance?: string;
	readonly foregroundApp?: string;
	readonly a11yRoot?: RawA11yInputNode;
}

export interface SimulatorDriverPort {
	readonly listDevices: () => Effect.Effect<readonly SimulatorDriverDevice[], BrokerFault>;
	readonly bootDevice: (
		udid: string,
		platform?: SimulatorPlatform,
	) => Effect.Effect<SimulatorDriverDevice, BrokerFault>;
	readonly shutdownDevice: (udid: string) => Effect.Effect<void, BrokerFault>;
	readonly readA11yTree: (udid: string) => Effect.Effect<
		{
			readonly foregroundApp: string;
			readonly root: RawA11yInputNode;
		},
		BrokerFault
	>;
	readonly releaseA11y?: (udid: string) => Effect.Effect<void, BrokerFault>;
	readonly captureFrame: (
		udid: string,
		seq: number,
	) => Effect.Effect<
		{
			readonly width: number;
			readonly height: number;
			readonly jpegBytes: Uint8Array<ArrayBuffer>;
		},
		BrokerFault
	>;
	readonly sendAction: (
		udid: string,
		op: SimulatorOperation,
		resolvedCoords?: { readonly x: number; readonly y: number },
	) => Effect.Effect<Record<string, unknown>, BrokerFault>;
}

export function makeInMemorySimulatorDriver(
	initialDevices: readonly SimulatorDriverDevice[] = [],
): SimulatorDriverPort & {
	readonly setA11yTree: (udid: string, foregroundApp: string, root: RawA11yInputNode) => void;
	readonly setDeviceState: (udid: string, patch: Partial<SimulatorDriverDevice>) => void;
} {
	const devices = new Map<string, SimulatorDriverDevice>();
	for (const dev of initialDevices) {
		devices.set(dev.udid, dev);
	}
	return {
		setA11yTree: (udid, foregroundApp, root) => {
			const existing = devices.get(udid);
			if (!existing) return;
			devices.set(udid, { ...existing, foregroundApp, a11yRoot: root });
		},
		setDeviceState: (udid, patch) => {
			const existing = devices.get(udid);
			if (!existing) return;
			devices.set(udid, { ...existing, ...patch });
		},
		listDevices: () => Effect.sync(() => [...devices.values()]),
		bootDevice: (udid, platform) =>
			Effect.gen(function* () {
				const existing = devices.get(udid);
				const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				if (existing) {
					const updated: SimulatorDriverDevice = {
						...existing,
						state: "Booted",
						bootInstance:
							existing.bootInstance ??
							(existing.platform === "android"
								? `android-pid:${process.pid}`
								: `ios-boot:${nowSec}`),
					};
					devices.set(udid, updated);
					return updated;
				}
				const resolvedPlatform = platform ?? (udid.startsWith("emulator-") ? "android" : "ios");
				const created: SimulatorDriverDevice = {
					udid,
					name: udid,
					platform: resolvedPlatform,
					state: "Booted",
					foldable: /duo|fold/iu.test(udid),
					...(/duo|fold/iu.test(udid) ? { hingeAngle: 180 } : {}),
					width: resolvedPlatform === "android" ? 412 : 393,
					height: resolvedPlatform === "android" ? 915 : 852,
					inputAvailable: true,
					bootInstance:
						resolvedPlatform === "android" ? `android-pid:${process.pid}` : `ios-boot:${nowSec}`,
					foregroundApp: "com.hudson.sample",
				};
				devices.set(udid, created);
				return created;
			}),
		shutdownDevice: (udid) =>
			Effect.sync(() => {
				const existing = devices.get(udid);
				if (existing) {
					const { bootInstance: _drop, ...rest } = existing;
					devices.set(udid, { ...rest, state: "Shutdown" });
				}
			}),
		readA11yTree: (udid) =>
			Effect.gen(function* () {
				const dev = devices.get(udid);
				if (!dev) {
					return yield* Effect.fail(
						brokerPreEffectFault("not_found", { reason: "unknown_simulator", udid }),
					);
				}
				const foregroundApp = dev.foregroundApp ?? "com.hudson.sample";
				const root =
					dev.a11yRoot ??
					(dev.platform === "android"
						? defaultAndroidAccessibilityRoot(udid, foregroundApp)
						: defaultIosAccessibilityRoot(udid, foregroundApp));
				return {
					foregroundApp,
					root: dev.platform === "android" ? redactAndroidPasswordFields(root) : root,
				};
			}),
		releaseA11y: () => Effect.void,
		captureFrame: (udid, seq) =>
			Effect.sync(() => {
				const dev = devices.get(udid);
				const width = dev?.width ?? 393;
				const height = dev?.height ?? 852;
				return {
					width,
					height,
					jpegBytes: synthesizeSimulatorJpeg(seq, width, height),
				};
			}),
		sendAction: (udid, op) =>
			Effect.gen(function* () {
				const dev = devices.get(udid);
				if (!dev) {
					return yield* Effect.fail(
						brokerPreEffectFault("not_found", { reason: "unknown_simulator", udid }),
					);
				}
				if (op.action === "fold") {
					if (!dev.foldable) {
						return yield* Effect.fail(
							brokerPreEffectFault("invalid", { reason: "not_foldable", udid }),
						);
					}
					const angle = op.angle ?? 180;
					devices.set(udid, { ...dev, hingeAngle: angle });
					return {
						hingeAngle: angle,
						displayMode: selectIosFoldableDisplay(angle),
					};
				}
				if (op.action === "rotate" && dev.foldable) {
					return yield* Effect.fail(
						brokerPreEffectFault("invalid", { reason: "rotate_disabled_on_foldable", udid }),
					);
				}
				if (!dev.inputAvailable && ["tap", "swipe", "type", "key"].includes(op.action)) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"unavailable",
							{ reason: "input_unavailable", udid },
							VIEW_ONLY_BANNER,
						),
					);
				}
				return { ok: true };
			}),
	};
}

export function wrapDaemonClientAsDriver(client: SimDaemonClient): SimulatorDriverPort {
	return {
		listDevices: () =>
			client.call("list", { discoverLive: false }).pipe(
				Effect.map((res) => {
					const raw = Array.isArray(res.devices) ? res.devices : [];
					return raw.map((d) => {
						const rec = d as Record<string, unknown>;
						const platform: SimulatorPlatform = rec.platform === "android" ? "android" : "ios";
						return {
							udid: String(rec.udid ?? ""),
							name: String(rec.name ?? rec.udid ?? ""),
							platform,
							state: rec.state === "Booted" ? "Booted" : "Shutdown",
							foldable: rec.foldable === true,
							...(typeof rec.hinge_angle === "number" ? { hingeAngle: rec.hinge_angle } : {}),
							...(typeof rec.width === "number" ? { width: rec.width } : {}),
							...(typeof rec.height === "number" ? { height: rec.height } : {}),
							inputAvailable: Number(rec.hid_port ?? 1) > 0,
							bootInstance: `${platform}-daemon`,
						} satisfies SimulatorDriverDevice;
					});
				}),
			),
		bootDevice: (udid, platform) =>
			client
				.call("boot", {
					udid,
					foldable: /duo|fold/iu.test(udid),
					...(platform !== undefined ? { platform } : {}),
				})
				.pipe(
					Effect.map(() => ({
						udid,
						name: udid,
						platform: platform ?? (udid.startsWith("emulator-") ? "android" : "ios"),
						state: "Booted" as const,
						foldable: /duo|fold/iu.test(udid),
						inputAvailable: true,
						bootInstance: `${platform ?? "ios"}-daemon`,
					})),
				),
		shutdownDevice: (udid) => client.call("shutdown", { udid }).pipe(Effect.asVoid),
		readA11yTree: (udid) =>
			client.call("inspect", { udid }).pipe(
				Effect.map((res) => {
					const tree = res.tree as RawA11yInputNode | undefined;
					return {
						foregroundApp: "com.hudson.daemon",
						root: tree ?? defaultIosAccessibilityRoot(udid, "com.hudson.daemon"),
					};
				}),
			),
		releaseA11y: (udid) => client.call("release_a11y", { udid }).pipe(Effect.asVoid),
		captureFrame: (udid) =>
			client.call("stream_frame", { udid }).pipe(
				Effect.map((res) => {
					const b64 = typeof res.dataBase64 === "string" ? res.dataBase64 : "";
					const buf = Buffer.from(b64, "base64");
					const jpegBytes = new Uint8Array(new ArrayBuffer(buf.byteLength));
					jpegBytes.set(buf);
					return {
						width: typeof res.width === "number" ? res.width : 393,
						height: typeof res.height === "number" ? res.height : 852,
						jpegBytes,
					};
				}),
			),
		sendAction: (udid, op, resolvedCoords) =>
			client.call(op.action, {
				udid,
				...(resolvedCoords ? { x: resolvedCoords.x, y: resolvedCoords.y } : {}),
				...(op.angle !== undefined ? { angle: op.angle } : {}),
				...(op.direction !== undefined ? { direction: op.direction } : {}),
				...(op.text !== undefined ? { text: op.text } : {}),
				...(op.key !== undefined ? { key: op.key } : {}),
				...(op.button !== undefined ? { button: op.button } : {}),
			}),
	};
}
