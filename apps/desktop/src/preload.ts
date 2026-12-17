import type { PlatformOs } from "@hudson/platform/capabilities";
import {
	DESKTOP_BRIDGE_GLOBAL_KEY,
	DESKTOP_IPC_BRIDGE_VERSION,
	DESKTOP_IPC_EVENT_CHANNELS,
	DESKTOP_IPC_INVOKE_CHANNELS,
	DESKTOP_SANDBOX_ORIGIN,
	type DesktopCarrier,
	DesktopIpcBridge,
	type DesktopIpcBridgeService,
	type DesktopIpcEventChannel,
	type DesktopIpcEventMessage,
	type DesktopIpcInvokeChannel,
	type DesktopTitleBarInset,
	desktopSupportedCarriers,
	desktopTitleBarInset,
	isDesktopIpcEventChannel,
	isDesktopIpcInvokeChannel,
	validateDesktopIpcChannel,
} from "@hudson/platform/desktop-ipc";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

export { DESKTOP_BRIDGE_GLOBAL_KEY };

export interface DesktopPreloadTransport {
	readonly invoke: (channel: DesktopIpcInvokeChannel, payload?: unknown) => Promise<unknown>;
	readonly on: (
		channel: DesktopIpcEventChannel,
		listener: (payload: unknown) => void,
	) => () => void;
}

export interface ElectronContextBridgeLike {
	readonly exposeInMainWorld: (apiKey: string, api: unknown) => void;
}

export interface ElectronIpcRendererLike {
	readonly invoke: (channel: string, ...args: readonly unknown[]) => Promise<unknown>;
	readonly on: (
		channel: string,
		listener: (event: unknown, ...args: readonly unknown[]) => void,
	) => unknown;
	readonly off?: (
		channel: string,
		listener: (event: unknown, ...args: readonly unknown[]) => void,
	) => unknown;
	readonly removeListener?: (
		channel: string,
		listener: (event: unknown, ...args: readonly unknown[]) => void,
	) => unknown;
}

export interface DesktopPreloadBridge {
	readonly kind: "desktop";
	readonly bridgeVersion: typeof DESKTOP_IPC_BRIDGE_VERSION;
	readonly os: PlatformOs;
	readonly serviceAvailable: boolean;
	readonly invokeChannels: readonly DesktopIpcInvokeChannel[];
	readonly eventChannels: readonly DesktopIpcEventChannel[];
	readonly appSandboxOrigin: () => string | null;
	readonly supportedCarriers: () => readonly DesktopCarrier[];
	readonly titleBarInset: (sidebarOpen: boolean, fullscreen: boolean) => DesktopTitleBarInset;
	readonly invoke: <TResult = unknown>(
		channel: DesktopIpcInvokeChannel,
		payload?: unknown,
	) => Promise<TResult>;
	readonly subscribe: (
		channel: DesktopIpcEventChannel,
		listener: (payload: unknown) => void,
	) => () => void;
}

export interface CreateDesktopPreloadBridgeOptions {
	readonly os: PlatformOs;
	readonly serviceAvailable: boolean;
	readonly appSandboxEnabled?: boolean;
	readonly whiteboardOnly?: boolean;
	readonly transport: DesktopPreloadTransport;
}

export function createTransportFromElectronIpcRenderer(
	ipcRenderer: ElectronIpcRendererLike,
): DesktopPreloadTransport {
	return {
		invoke: (channel, payload) =>
			payload === undefined ? ipcRenderer.invoke(channel) : ipcRenderer.invoke(channel, payload),
		on: (channel, listener) => {
			const wrapped = (_event: unknown, payload?: unknown) => {
				listener(payload);
			};
			ipcRenderer.on(channel, wrapped);
			return () => {
				if (ipcRenderer.off !== undefined) {
					ipcRenderer.off(channel, wrapped);
				} else {
					ipcRenderer.removeListener?.(channel, wrapped);
				}
			};
		},
	};
}

export function createDesktopPreloadBridge(
	options: CreateDesktopPreloadBridgeOptions,
): DesktopPreloadBridge {
	// invariant(BP05/Desktop-Preload): expose only validated IPC channels behind a frozen bridge; never leak ipcRenderer or Node globals.
	const permitted = (channel: string) =>
		!options.whiteboardOnly ||
		channel === "hudson:whiteboard:request" ||
		channel === "hudson:whiteboard:event";
	const invokeChannels = Object.freeze(DESKTOP_IPC_INVOKE_CHANNELS.filter(permitted));
	const eventChannels = Object.freeze(DESKTOP_IPC_EVENT_CHANNELS.filter(permitted));
	const carriers = Object.freeze([
		...desktopSupportedCarriers(options.os, options.serviceAvailable),
	]);
	const sandboxOrigin = options.appSandboxEnabled === true ? DESKTOP_SANDBOX_ORIGIN : null;

	const bridge: DesktopPreloadBridge = {
		kind: "desktop",
		bridgeVersion: DESKTOP_IPC_BRIDGE_VERSION,
		os: options.os,
		serviceAvailable: options.serviceAvailable,
		invokeChannels,
		eventChannels,
		appSandboxOrigin: () => sandboxOrigin,
		supportedCarriers: () => carriers,
		titleBarInset: (sidebarOpen, fullscreen) =>
			desktopTitleBarInset(options.os, sidebarOpen, fullscreen),
		invoke: <TResult = unknown>(channel: DesktopIpcInvokeChannel, payload?: unknown) => {
			if (!isDesktopIpcInvokeChannel(channel) || !permitted(channel)) {
				return Promise.reject(
					makePlatformError(
						"invalid_channel",
						`Disallowed preload IPC invoke channel: ${channel}`,
						{
							channel,
						},
					),
				);
			}
			return options.transport.invoke(channel, payload) as Promise<TResult>;
		},
		subscribe: (channel, listener) => {
			if (!isDesktopIpcEventChannel(channel) || !permitted(channel)) {
				throw makePlatformError(
					"invalid_channel",
					`Disallowed preload IPC event channel: ${channel}`,
					{ channel },
				);
			}
			return options.transport.on(channel, listener);
		},
	};

	return Object.freeze(bridge);
}

export function installDesktopPreloadBridge(
	contextBridge: ElectronContextBridgeLike,
	options: CreateDesktopPreloadBridgeOptions,
): DesktopPreloadBridge {
	const bridge = createDesktopPreloadBridge(options);
	contextBridge.exposeInMainWorld(DESKTOP_BRIDGE_GLOBAL_KEY, bridge);
	return bridge;
}

export function readWindowDesktopPreloadBridge(
	win: unknown = typeof globalThis !== "undefined"
		? (globalThis as { readonly window?: unknown }).window
		: undefined,
): DesktopPreloadBridge | null {
	if (win === null || win === undefined || typeof win !== "object") return null;
	const candidate = (win as Readonly<Record<string, unknown>>)[DESKTOP_BRIDGE_GLOBAL_KEY];
	if (candidate === null || candidate === undefined || typeof candidate !== "object") return null;
	const bridge = candidate as Partial<DesktopPreloadBridge>;
	if (
		bridge.kind !== "desktop" ||
		bridge.bridgeVersion !== DESKTOP_IPC_BRIDGE_VERSION ||
		typeof bridge.invoke !== "function" ||
		typeof bridge.subscribe !== "function"
	) {
		return null;
	}
	return bridge as DesktopPreloadBridge;
}

export function createDesktopIpcBridgeFromPreload(
	preload: DesktopPreloadBridge,
): Effect.Effect<DesktopIpcBridgeService> {
	return Effect.gen(function* () {
		const eventsPubSub = yield* PubSub.unbounded<DesktopIpcEventMessage>();
		const unsubscribers: Array<() => void> = [];

		for (const channel of DESKTOP_IPC_EVENT_CHANNELS) {
			const unsub = preload.subscribe(channel, (payload) => {
				void Effect.runPromise(
					Clock.currentTimeMillis.pipe(
						Effect.flatMap((receivedAtMs) =>
							PubSub.publish(eventsPubSub, { channel, payload, receivedAtMs }),
						),
					),
				).catch(() => {});
			});
			unsubscribers.push(unsub);
		}

		return {
			bridgeVersion: DESKTOP_IPC_BRIDGE_VERSION,
			isAvailable: () => Effect.succeed(true),
			validateChannel: validateDesktopIpcChannel,
			invoke: <TResult = unknown>(channel: DesktopIpcInvokeChannel, payload?: unknown) =>
				Effect.gen(function* () {
					yield* validateDesktopIpcChannel(channel, "invoke");
					return yield* Effect.tryPromise({
						try: () => preload.invoke<TResult>(channel, payload),
						catch: (cause) =>
							makePlatformError("bridge_failed", `Desktop preload invoke failed for ${channel}.`, {
								channel,
								detail: String(cause),
							}),
					});
				}),
			subscribe: (channel: DesktopIpcEventChannel) =>
				Stream.fromEffect(validateDesktopIpcChannel(channel, "event")).pipe(
					Stream.flatMap(() =>
						Stream.fromPubSub(eventsPubSub).pipe(Stream.filter((msg) => msg.channel === channel)),
					),
				),
			publishEvent: (channel: DesktopIpcEventChannel, payload: unknown) =>
				Effect.gen(function* () {
					yield* validateDesktopIpcChannel(channel, "event");
					const receivedAtMs = yield* Clock.currentTimeMillis;
					yield* PubSub.publish(eventsPubSub, { channel, payload, receivedAtMs });
				}),
			supportedCarriers: (os: PlatformOs, serviceAvailable: boolean) =>
				desktopSupportedCarriers(os, serviceAvailable),
			titleBarInset: (os: PlatformOs, sidebarOpen: boolean, fullscreen: boolean) =>
				desktopTitleBarInset(os, sidebarOpen, fullscreen),
		} satisfies DesktopIpcBridgeService;
	});
}

export function DesktopIpcBridgeFromPreloadLive(
	preload: DesktopPreloadBridge,
): Layer.Layer<DesktopIpcBridge, PlatformError> {
	return Layer.effect(DesktopIpcBridge, createDesktopIpcBridgeFromPreload(preload));
}
