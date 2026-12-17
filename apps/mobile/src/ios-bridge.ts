import {
	classifyMobileShareExtensionInput,
	HUDSON_DEVICE_PLUGIN_METHODS,
	HUDSON_SHELL_PLUGIN_METHODS,
	type HudsonDeviceMethod,
	type HudsonShellMethod,
	MOBILE_BRIDGE_METHODS,
	MOBILE_SHELL_LISTENER_EVENTS,
	MobileBridge,
	type MobileBridgeMethod,
	type MobileBridgeMethodSpec,
	type MobileBridgeService,
	type MobileColdStartEvent,
	type MobileNotificationExtensionInput,
	type MobileNotificationExtensionOutput,
	type MobilePluginName,
	type MobilePushPreviewLevel,
	type MobileShareExtensionClassification,
	makePlatformError,
	type PlatformError,
	resolveNotificationServiceExtension,
	UNREGISTERED_IOS_STREAMING_FILE_WRITER_METHODS,
	validateMobileBridgeMethod,
	validateMobileColdStartEvent,
} from "@hudson/platform";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
	asRecord,
	normalizeNativeColdStartPayload,
	validateNormalizedColdStartEvent,
} from "./ios-cold-start.ts";

export interface CapacitorListenerHandle {
	readonly remove?: () => Promise<void> | void;
}

interface CapacitorPluginLike {
	readonly addListener?: (
		eventName: string,
		listener: (payload: unknown) => void,
	) => CapacitorListenerHandle | Promise<CapacitorListenerHandle>;
	readonly [method: string]: unknown;
}

export interface CapacitorPluginsContainer {
	readonly HudsonShell?: CapacitorPluginLike;
	readonly HudsonDevice?: CapacitorPluginLike;
	readonly App?: CapacitorPluginLike;
	readonly Keyboard?: CapacitorPluginLike;
}

interface CapacitorWindowLike {
	readonly Capacitor?: {
		readonly Plugins?: CapacitorPluginsContainer;
	};
}

interface IosSaveFileBytesRequest {
	readonly name: string;
	readonly bytes: Uint8Array;
	readonly mimeType?: string;
}

export interface IosSharedCaptureItem {
	readonly id: string;
	readonly text: string;
}

interface IosShellBridgeClient {
	readonly openExternal: (params: { readonly url: string }) => Effect.Effect<void, PlatformError>;
	readonly saveFile: (params: {
		readonly name: string;
		readonly data: string;
		readonly mimeType?: string;
	}) => Effect.Effect<void, PlatformError>;
	readonly saveFileBytes: (request: IosSaveFileBytesRequest) => Effect.Effect<void, PlatformError>;
	readonly tap: () => Effect.Effect<void, PlatformError>;
	readonly takeDeepLink: () => Effect.Effect<{ readonly url?: string }, PlatformError>;
	readonly notificationPermission: () => Effect.Effect<
		{ readonly permission: "default" | "granted" | "denied" | "unsupported" },
		PlatformError
	>;
	readonly requestNotificationPermission: () => Effect.Effect<
		{ readonly permission: "default" | "granted" | "denied" | "unsupported" },
		PlatformError
	>;
	readonly openNotificationSettings: () => Effect.Effect<void, PlatformError>;
	readonly showNotification: (
		params: Readonly<Record<string, unknown>>,
	) => Effect.Effect<void, PlatformError>;
	readonly withdrawNotification: (params: {
		readonly id: string;
	}) => Effect.Effect<void, PlatformError>;
	readonly setBadge: (params: { readonly count: number }) => Effect.Effect<void, PlatformError>;
	readonly takeNotificationActions: () => Effect.Effect<
		{ readonly actions?: readonly unknown[] },
		PlatformError
	>;
	readonly registerPush: () => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
	readonly currentPush: () => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
	readonly unregisterPush: () => Effect.Effect<void, PlatformError>;
	readonly setPushPreview: (params: {
		readonly level: MobilePushPreviewLevel;
	}) => Effect.Effect<void, PlatformError>;
	readonly sharedCapture: () => Effect.Effect<IosSharedCaptureItem | null, PlatformError>;
	readonly acknowledgeCapture: (params: {
		readonly id: string;
	}) => Effect.Effect<void, PlatformError>;
	readonly listenForCallback: (
		params: Readonly<Record<string, unknown>>,
	) => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
	readonly receiveCallback: (params: {
		readonly id: string;
	}) => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
	readonly closeCallback: (params: { readonly id: string }) => Effect.Effect<void, PlatformError>;
}

interface IosDeviceBridgeClient {
	readonly state: () => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
	readonly prepare: () => Effect.Effect<{ readonly generation: string }, PlatformError>;
	readonly commit: (
		params: Readonly<Record<string, unknown>> & { readonly generation: string },
	) => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
	readonly clear: (params: {
		readonly generation: string;
	}) => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
	readonly publicKeys: (params: {
		readonly generation: string;
	}) => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
	readonly sign: (params: {
		readonly generation: string;
		readonly bytes: string;
	}) => Effect.Effect<{ readonly bytes: string }, PlatformError>;
	readonly agreeNoise: (params: {
		readonly generation: string;
		readonly peer: string;
	}) => Effect.Effect<{ readonly bytes: string }, PlatformError>;
	readonly pairingWelcome: (
		params: Readonly<Record<string, unknown>> & { readonly generation: string },
	) => Effect.Effect<{ readonly bytes: string }, PlatformError>;
	readonly validateDirectory: (
		params: Readonly<Record<string, unknown>> & { readonly generation: string },
	) => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
	readonly openDirectoryKey: (params: {
		readonly generation: string;
		readonly wrap: { readonly address: string; readonly enc: string; readonly ciphertext: string };
	}) => Effect.Effect<{ readonly bytes: string }, PlatformError>;
	readonly openHostObject: (
		params: Readonly<Record<string, unknown>> & { readonly generation: string },
	) => Effect.Effect<{ readonly bytes: string }, PlatformError>;
	readonly openAccountAttention: (
		params: Readonly<Record<string, unknown>> & { readonly generation: string },
	) => Effect.Effect<{ readonly bytes: string }, PlatformError>;
	readonly openThreadObject: (
		params: Readonly<Record<string, unknown>> & { readonly generation: string },
	) => Effect.Effect<{ readonly bytes: string }, PlatformError>;
	readonly rememberPushThread: (
		params: Readonly<Record<string, unknown>> & { readonly generation: string },
	) => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
	readonly forgetPushThread: (params: {
		readonly generation: string;
		readonly thread: string;
	}) => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>;
}

interface IosPluginSurfaceAudit {
	readonly valid: boolean;
	readonly missingShellMethods: readonly HudsonShellMethod[];
	readonly missingDeviceMethods: readonly HudsonDeviceMethod[];
	readonly forbiddenStreamingWriters: readonly string[];
	readonly totalRegisteredMethods: number;
}

export interface IosMobileBridge extends MobileBridgeService {
	readonly shell: IosShellBridgeClient;
	readonly device: IosDeviceBridgeClient;
	readonly auditPluginSurface: () => Effect.Effect<IosPluginSurfaceAudit>;
	readonly assertNoStreamingFileWriters: () => Effect.Effect<void, PlatformError>;
	readonly invokeAnyMethod: <TResult = unknown>(
		plugin: MobilePluginName,
		method: string,
		params?: Readonly<Record<string, unknown>>,
	) => Effect.Effect<TResult, PlatformError>;
	readonly readPendingSharedCapture: () => Effect.Effect<
		IosSharedCaptureItem | null,
		PlatformError
	>;
	readonly acknowledgeSharedCapture: (id: string) => Effect.Effect<void, PlatformError>;
	readonly evaluateShareExtension: (input: {
		readonly url?: string;
		readonly text?: string;
	}) => MobileShareExtensionClassification;
	readonly evaluateNotificationExtension: (
		input: MobileNotificationExtensionInput,
	) => MobileNotificationExtensionOutput;
}

interface CreateIosMobileBridgeOptions {
	readonly plugins?: CapacitorPluginsContainer;
	readonly resolvePlugins?: () => CapacitorPluginsContainer | undefined;
}

function defaultResolvePlugins(): CapacitorPluginsContainer | undefined {
	if (typeof globalThis !== "object" || globalThis === null) return undefined;
	const win = (globalThis as { readonly window?: unknown }).window;
	if (typeof win !== "object" || win === null) return undefined;
	return (win as CapacitorWindowLike).Capacitor?.Plugins;
}

function encodeBytesToBase64(bytes: Uint8Array): string {
	const chunkSize = 0x8000;
	let binary = "";
	for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
		const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
		binary += String.fromCharCode(...slice);
	}
	return globalThis.btoa(binary);
}

function validateSaveFileName(name: string): Effect.Effect<string, PlatformError> {
	const trimmed = name.trim();
	if (
		trimmed.length === 0 ||
		trimmed === "." ||
		trimmed === ".." ||
		trimmed.includes("/") ||
		trimmed.includes("\\") ||
		trimmed.includes("\0")
	) {
		return Effect.fail(
			makePlatformError(
				"storage_failed",
				`Invalid iOS saveFile filename "${name}": filename must be a plain basename.`,
				{ channel: "saveFile" },
			),
		);
	}
	return Effect.succeed(trimmed);
}

function auditIosPluginSurface(
	plugins: CapacitorPluginsContainer | undefined,
): IosPluginSurfaceAudit {
	const shell = plugins?.HudsonShell;
	const device = plugins?.HudsonDevice;
	const missingShellMethods: HudsonShellMethod[] = [];
	const missingDeviceMethods: HudsonDeviceMethod[] = [];
	const forbiddenStreamingWriters: string[] = [];
	let totalRegisteredMethods = 0;

	for (const method of HUDSON_SHELL_PLUGIN_METHODS) {
		if (typeof shell?.[method] === "function") {
			totalRegisteredMethods += 1;
		} else {
			missingShellMethods.push(method);
		}
	}
	for (const method of HUDSON_DEVICE_PLUGIN_METHODS) {
		if (typeof device?.[method] === "function") {
			totalRegisteredMethods += 1;
		} else {
			missingDeviceMethods.push(method);
		}
	}
	for (const writerMethod of UNREGISTERED_IOS_STREAMING_FILE_WRITER_METHODS) {
		if (typeof shell?.[writerMethod] === "function") {
			forbiddenStreamingWriters.push(`HudsonShell.${writerMethod}`);
		}
		if (typeof device?.[writerMethod] === "function") {
			forbiddenStreamingWriters.push(`HudsonDevice.${writerMethod}`);
		}
	}

	return {
		valid:
			missingShellMethods.length === 0 &&
			missingDeviceMethods.length === 0 &&
			forbiddenStreamingWriters.length === 0 &&
			totalRegisteredMethods === MOBILE_BRIDGE_METHODS.length,
		missingShellMethods,
		missingDeviceMethods,
		forbiddenStreamingWriters,
		totalRegisteredMethods,
	};
}

function parseSharedCaptureItem(raw: unknown): IosSharedCaptureItem | null {
	const rec = asRecord(raw);
	if (rec === null) return null;
	if (typeof rec.id === "string" && rec.id.trim().length > 0 && typeof rec.text === "string") {
		return { id: rec.id, text: rec.text };
	}
	return null;
}

function dedupeSharedCaptureEvents(
	events: readonly MobileColdStartEvent[],
): readonly MobileColdStartEvent[] {
	const seenCaptureIds = new Set<string>();
	const result: MobileColdStartEvent[] = [];
	for (const event of events) {
		if (event.kind === "local_open" && event.action === "shared_capture") {
			if (seenCaptureIds.has(event.notificationId)) {
				continue;
			}
			seenCaptureIds.add(event.notificationId);
		}
		result.push(event);
	}
	return result;
}

export function createIosMobileBridge(
	options: CreateIosMobileBridgeOptions = {},
): Effect.Effect<IosMobileBridge, never, Scope.Scope> {
	return Effect.gen(function* () {
		const getPlugins = (): CapacitorPluginsContainer | undefined =>
			options.plugins ?? options.resolvePlugins?.() ?? defaultResolvePlugins();

		const listenersRegisteredRef = yield* Ref.make<boolean>(false);
		const coldStartQueueRef = yield* Ref.make<readonly MobileColdStartEvent[]>([]);
		const eventsPubSub = yield* PubSub.unbounded<MobileColdStartEvent>();
		const drainSem = yield* Semaphore.make(1);
		const inFlightSharedCaptures = new Set<Promise<void>>();
		let disposed = false;
		const nativeListenerHandles: Array<CapacitorListenerHandle | Promise<CapacitorListenerHandle>> =
			[];

		const deliverColdStartEvent = (event: MobileColdStartEvent): void => {
			if (disposed) return;
			Effect.runSync(Ref.update(coldStartQueueRef, (items) => [...items, event]));
			Effect.runSync(PubSub.publish(eventsPubSub, event));
		};

		yield* Effect.acquireRelease(Effect.void, () =>
			Effect.gen(function* () {
				disposed = true;
				for (const handle of nativeListenerHandles) {
					void Promise.resolve(handle)
						.then((resolved) => resolved?.remove?.())
						.catch(() => {});
				}
				nativeListenerHandles.length = 0;
				inFlightSharedCaptures.clear();
				yield* PubSub.shutdown(eventsPubSub);
			}),
		);

		const invokeValidated = <TResult = unknown>(
			plugin: MobilePluginName,
			method: string,
			params?: Readonly<Record<string, unknown>>,
		): Effect.Effect<TResult, PlatformError> =>
			Effect.gen(function* () {
				const spec: MobileBridgeMethodSpec = yield* validateMobileBridgeMethod(method, plugin);
				if (spec.requiresGeneration) {
					const generation = params?.generation;
					if (typeof generation !== "string" || generation.trim().length === 0) {
						return yield* Effect.fail(
							makePlatformError(
								"bridge_failed",
								`iOS Capacitor method ${plugin}.${method} requires a non-empty generation token.`,
								{ channel: method },
							),
						);
					}
				}
				const pluginObj = getPlugins()?.[plugin];
				const candidate = pluginObj?.[method];
				if (pluginObj === undefined || typeof candidate !== "function") {
					return yield* Effect.fail(
						makePlatformError(
							"unavailable",
							`iOS Capacitor bridge plugin ${plugin}.${method} is not available.`,
							{ channel: method },
						),
					);
				}
				const fn = candidate as (args?: unknown) => Promise<unknown>;
				return yield* Effect.tryPromise({
					try: async () => (await fn.call(pluginObj, params)) as TResult,
					catch: (cause) =>
						makePlatformError("bridge_failed", `iOS Capacitor call ${plugin}.${method} failed.`, {
							channel: method,
							detail: String(cause),
						}),
				});
			});

		const assertNoStreamingFileWriters = (): Effect.Effect<void, PlatformError> =>
			Effect.gen(function* () {
				const audit = auditIosPluginSurface(getPlugins());
				if (audit.forbiddenStreamingWriters.length > 0) {
					return yield* Effect.fail(
						makePlatformError(
							"unsupported",
							`Unregistered iOS streaming file writer(s) detected (${audit.forbiddenStreamingWriters.join(", ")}); G-08 forbids partial writers on iOS.`,
							{ channel: audit.forbiddenStreamingWriters[0] ?? "openFileWriter" },
						),
					);
				}
			});

		const shell: IosShellBridgeClient = {
			openExternal: (params) => invokeValidated<void>("HudsonShell", "openExternal", params),
			saveFile: (params) =>
				Effect.gen(function* () {
					// invariant(BP05 §6.3 G-08 / M22 §4): iOS file export always writes a validated whole-file base64 payload and never opens streaming writers.
					yield* assertNoStreamingFileWriters();
					const safeName = yield* validateSaveFileName(params.name);
					yield* invokeValidated<void>("HudsonShell", "saveFile", {
						...params,
						name: safeName,
					});
				}),
			saveFileBytes: (request) =>
				Effect.gen(function* () {
					yield* assertNoStreamingFileWriters();
					const safeName = yield* validateSaveFileName(request.name);
					const data = encodeBytesToBase64(request.bytes);
					yield* invokeValidated<void>("HudsonShell", "saveFile", {
						name: safeName,
						data,
						...(request.mimeType !== undefined ? { mimeType: request.mimeType } : {}),
					});
				}),
			tap: () => invokeValidated<void>("HudsonShell", "tap"),
			takeDeepLink: () => invokeValidated<{ readonly url?: string }>("HudsonShell", "takeDeepLink"),
			notificationPermission: () =>
				invokeValidated<{ readonly permission: "default" | "granted" | "denied" | "unsupported" }>(
					"HudsonShell",
					"notificationPermission",
				),
			requestNotificationPermission: () =>
				invokeValidated<{ readonly permission: "default" | "granted" | "denied" | "unsupported" }>(
					"HudsonShell",
					"requestNotificationPermission",
				),
			openNotificationSettings: () =>
				invokeValidated<void>("HudsonShell", "openNotificationSettings"),
			showNotification: (params) =>
				invokeValidated<void>("HudsonShell", "showNotification", params),
			withdrawNotification: (params) =>
				invokeValidated<void>("HudsonShell", "withdrawNotification", params),
			setBadge: (params) => invokeValidated<void>("HudsonShell", "setBadge", params),
			takeNotificationActions: () =>
				invokeValidated<{ readonly actions?: readonly unknown[] }>(
					"HudsonShell",
					"takeNotificationActions",
				),
			registerPush: () =>
				invokeValidated<Readonly<Record<string, unknown>>>("HudsonShell", "registerPush"),
			currentPush: () =>
				invokeValidated<Readonly<Record<string, unknown>>>("HudsonShell", "currentPush"),
			unregisterPush: () => invokeValidated<void>("HudsonShell", "unregisterPush"),
			setPushPreview: (params) => invokeValidated<void>("HudsonShell", "setPushPreview", params),
			sharedCapture: () =>
				invokeValidated<unknown>("HudsonShell", "sharedCapture").pipe(
					Effect.map(parseSharedCaptureItem),
				),
			acknowledgeCapture: (params) =>
				invokeValidated<void>("HudsonShell", "acknowledgeCapture", params),
			listenForCallback: (params) =>
				invokeValidated<Readonly<Record<string, unknown>>>(
					"HudsonShell",
					"listenForCallback",
					params,
				),
			receiveCallback: (params) =>
				invokeValidated<Readonly<Record<string, unknown>>>(
					"HudsonShell",
					"receiveCallback",
					params,
				),
			closeCallback: (params) => invokeValidated<void>("HudsonShell", "closeCallback", params),
		};

		const device: IosDeviceBridgeClient = {
			state: () => invokeValidated<Readonly<Record<string, unknown>>>("HudsonDevice", "state"),
			prepare: () => invokeValidated<{ readonly generation: string }>("HudsonDevice", "prepare"),
			commit: (params) =>
				invokeValidated<Readonly<Record<string, unknown>>>("HudsonDevice", "commit", params),
			clear: (params) =>
				invokeValidated<Readonly<Record<string, unknown>>>("HudsonDevice", "clear", params),
			publicKeys: (params) =>
				invokeValidated<Readonly<Record<string, unknown>>>("HudsonDevice", "publicKeys", params),
			sign: (params) => invokeValidated<{ readonly bytes: string }>("HudsonDevice", "sign", params),
			agreeNoise: (params) =>
				invokeValidated<{ readonly bytes: string }>("HudsonDevice", "agreeNoise", params),
			pairingWelcome: (params) =>
				invokeValidated<{ readonly bytes: string }>("HudsonDevice", "pairingWelcome", params),
			validateDirectory: (params) =>
				invokeValidated<Readonly<Record<string, unknown>>>(
					"HudsonDevice",
					"validateDirectory",
					params,
				),
			openDirectoryKey: (params) =>
				invokeValidated<{ readonly bytes: string }>("HudsonDevice", "openDirectoryKey", params),
			openHostObject: (params) =>
				invokeValidated<{ readonly bytes: string }>("HudsonDevice", "openHostObject", params),
			openAccountAttention: (params) =>
				invokeValidated<{ readonly bytes: string }>("HudsonDevice", "openAccountAttention", params),
			openThreadObject: (params) =>
				invokeValidated<{ readonly bytes: string }>("HudsonDevice", "openThreadObject", params),
			rememberPushThread: (params) =>
				invokeValidated<Readonly<Record<string, unknown>>>(
					"HudsonDevice",
					"rememberPushThread",
					params,
				),
			forgetPushThread: (params) =>
				invokeValidated<Readonly<Record<string, unknown>>>(
					"HudsonDevice",
					"forgetPushThread",
					params,
				),
		};

		return {
			isAvailable: () => Effect.sync(() => getPlugins() !== undefined),
			validateMethod: validateMobileBridgeMethod,
			invoke: <TResult = unknown>(
				plugin: MobilePluginName,
				method: MobileBridgeMethod,
				params?: Readonly<Record<string, unknown>>,
			) => invokeValidated<TResult>(plugin, method, params),
			invokeAnyMethod: invokeValidated,
			shell,
			device,
			auditPluginSurface: () => Effect.sync(() => auditIosPluginSurface(getPlugins())),
			assertNoStreamingFileWriters,
			readPendingSharedCapture: () => shell.sharedCapture(),
			acknowledgeSharedCapture: (id) => shell.acknowledgeCapture({ id }),
			registerColdStartListeners: () =>
				Effect.gen(function* () {
					const alreadyRegistered = yield* Ref.getAndSet(listenersRegisteredRef, true);
					if (alreadyRegistered) return;
					const plugins = getPlugins();
					const listenerPlugin =
						typeof plugins?.HudsonShell?.addListener === "function"
							? plugins.HudsonShell
							: typeof plugins?.HudsonDevice?.addListener === "function"
								? plugins.HudsonDevice
								: undefined;
					if (listenerPlugin?.addListener === undefined) return;
					for (const eventName of MOBILE_SHELL_LISTENER_EVENTS) {
						const handle = listenerPlugin.addListener(eventName, (payload) => {
							const normalized = validateNormalizedColdStartEvent(
								normalizeNativeColdStartPayload(eventName, payload),
							);
							if (normalized !== null) {
								deliverColdStartEvent(normalized);
								return;
							}
							// invariant(M22 §3 SharedCapture): iOS Darwin notification emits empty {} on sharedCapture; fetch payload via HudsonShell.sharedCapture().
							if (eventName !== "sharedCapture") return;
							const currentPlugins = getPlugins();
							const capturePlugin =
								typeof currentPlugins?.HudsonShell?.sharedCapture === "function"
									? currentPlugins.HudsonShell
									: typeof currentPlugins?.HudsonDevice?.sharedCapture === "function"
										? currentPlugins.HudsonDevice
										: undefined;
							if (
								capturePlugin === undefined ||
								typeof capturePlugin.sharedCapture !== "function"
							) {
								return;
							}
							const readSharedCapture = capturePlugin.sharedCapture as () => Promise<unknown>;
							let capturePromise: Promise<unknown>;
							try {
								capturePromise = Promise.resolve(readSharedCapture.call(capturePlugin));
							} catch {
								return;
							}
							const tracked: Promise<void> = capturePromise
								.then((captureRaw) => {
									if (disposed) return;
									const fetched = validateNormalizedColdStartEvent(
										normalizeNativeColdStartPayload("sharedCapture", captureRaw),
									);
									if (fetched !== null) {
										deliverColdStartEvent(fetched);
									}
								})
								.catch(() => {})
								.finally(() => {
									inFlightSharedCaptures.delete(tracked);
								});
							inFlightSharedCaptures.add(tracked);
						});
						nativeListenerHandles.push(handle);
					}
				}),
			areColdStartListenersRegistered: () => Ref.get(listenersRegisteredRef),
			drainColdStartEvents: () =>
				drainSem.withPermits(1)(
					Effect.gen(function* () {
						const registered = yield* Ref.get(listenersRegisteredRef);
						if (!registered) {
							return yield* Effect.fail(
								makePlatformError(
									"bridge_failed",
									"Cold-start listeners must be registered before draining mobile events.",
								),
							);
						}
						return yield* Effect.uninterruptibleMask((restore) =>
							Effect.gen(function* () {
								yield* restore(
									Effect.promise(async () => {
										while (inFlightSharedCaptures.size > 0) {
											await Promise.all(Array.from(inFlightSharedCaptures));
										}
									}),
								);
								const bufferedBefore = yield* Ref.getAndSet(coldStartQueueRef, []);
								const nativeDrained: MobileColdStartEvent[] = [];

								const runNativeDrains = Effect.gen(function* () {
									const plugins = getPlugins();
									const shellPlugin = plugins?.HudsonShell;
									const devicePlugin = plugins?.HudsonDevice;

									if (
										shellPlugin !== undefined &&
										typeof shellPlugin.takeNotificationActions === "function"
									) {
										const takeActions =
											shellPlugin.takeNotificationActions as () => Promise<unknown>;
										const batch = yield* Effect.tryPromise({
											try: () => takeActions.call(shellPlugin),
											catch: (cause) =>
												makePlatformError(
													"bridge_failed",
													"iOS Capacitor call HudsonShell.takeNotificationActions failed.",
													{ channel: "takeNotificationActions", detail: String(cause) },
												),
										});
										const rawActions = Array.isArray(batch)
											? batch
											: asRecord(batch) !== null && Array.isArray(asRecord(batch)?.actions)
												? (asRecord(batch)?.actions as readonly unknown[])
												: [];
										for (const item of rawActions) {
											const validated = validateNormalizedColdStartEvent(
												normalizeNativeColdStartPayload("notificationAction", item),
											);
											if (validated !== null) {
												nativeDrained.push(validated);
											}
										}
									}

									if (shellPlugin !== undefined && typeof shellPlugin.takeDeepLink === "function") {
										const takeLink = shellPlugin.takeDeepLink as () => Promise<unknown>;
										const deepLinkRaw = yield* Effect.tryPromise({
											try: () => takeLink.call(shellPlugin),
											catch: (cause) =>
												makePlatformError(
													"bridge_failed",
													"iOS Capacitor call HudsonShell.takeDeepLink failed.",
													{ channel: "takeDeepLink", detail: String(cause) },
												),
										});
										const validated = validateNormalizedColdStartEvent(
											normalizeNativeColdStartPayload("deepLink", deepLinkRaw),
										);
										if (validated !== null) {
											nativeDrained.push(validated);
										}
									}

									const capturePlugin =
										shellPlugin !== undefined && typeof shellPlugin.sharedCapture === "function"
											? shellPlugin
											: devicePlugin !== undefined &&
													typeof devicePlugin.sharedCapture === "function"
												? devicePlugin
												: undefined;
									if (
										capturePlugin !== undefined &&
										typeof capturePlugin.sharedCapture === "function"
									) {
										const readCapture = capturePlugin.sharedCapture as () => Promise<unknown>;
										const captureRaw = yield* Effect.tryPromise({
											try: () => readCapture.call(capturePlugin),
											catch: (cause) =>
												makePlatformError(
													"bridge_failed",
													"iOS Capacitor call HudsonShell.sharedCapture failed.",
													{ channel: "sharedCapture", detail: String(cause) },
												),
										});
										const validated = validateNormalizedColdStartEvent(
											normalizeNativeColdStartPayload("sharedCapture", captureRaw),
										);
										if (validated !== null) {
											nativeDrained.push(validated);
										}
									}

									const customDrainPlugin =
										shellPlugin !== undefined &&
										typeof shellPlugin.drainColdStartEvents === "function"
											? shellPlugin
											: devicePlugin !== undefined &&
													typeof devicePlugin.drainColdStartEvents === "function"
												? devicePlugin
												: undefined;
									if (
										customDrainPlugin !== undefined &&
										typeof customDrainPlugin.drainColdStartEvents === "function"
									) {
										const drainNative =
											customDrainPlugin.drainColdStartEvents as () => Promise<unknown>;
										const pending = yield* Effect.tryPromise({
											try: () => drainNative.call(customDrainPlugin),
											catch: (cause) =>
												makePlatformError(
													"bridge_failed",
													"iOS Capacitor cold-start drain failed.",
													{ detail: String(cause) },
												),
										});
										const rawItems = Array.isArray(pending)
											? pending
											: asRecord(pending) !== null && Array.isArray(asRecord(pending)?.events)
												? (asRecord(pending)?.events as readonly unknown[])
												: [];
										for (const item of rawItems) {
											const validated = validateNormalizedColdStartEvent(
												normalizeNativeColdStartPayload("native_drain", item),
											);
											if (validated !== null) {
												nativeDrained.push(validated);
											}
										}
									}
								});

								const nativeExit = yield* Effect.exit(restore(runNativeDrains));
								if (Exit.isFailure(nativeExit)) {
									// invariant(M22 §2 ColdStart): restore buffered and already-drained native events on partial failure so retry never drops events.
									yield* Ref.update(coldStartQueueRef, (during) =>
										dedupeSharedCaptureEvents([...bufferedBefore, ...nativeDrained, ...during]),
									);
									return yield* Effect.failCause(nativeExit.cause);
								}

								const bufferedDuring = yield* Ref.getAndSet(coldStartQueueRef, []);
								return dedupeSharedCaptureEvents([
									...bufferedBefore,
									...nativeDrained,
									...bufferedDuring,
								]);
							}),
						);
					}),
				),
			enqueueColdStartEvent: (event) =>
				Effect.gen(function* () {
					const validated = yield* validateMobileColdStartEvent(event);
					const registered = yield* Ref.get(listenersRegisteredRef);
					if (registered) {
						yield* PubSub.publish(eventsPubSub, validated);
					} else {
						yield* Ref.update(coldStartQueueRef, (items) => [...items, validated]);
					}
				}),
			coldStartEvents: Stream.fromPubSub(eventsPubSub),
			classifyShareExtension: classifyMobileShareExtensionInput,
			evaluateShareExtension: classifyMobileShareExtensionInput,
			projectNotificationExtension: resolveNotificationServiceExtension,
			evaluateNotificationExtension: resolveNotificationServiceExtension,
		};
	});
}

export function makeIosMobileBridgeLayer(
	options: CreateIosMobileBridgeOptions = {},
): Layer.Layer<MobileBridge> {
	return Layer.effect(MobileBridge, createIosMobileBridge(options));
}
