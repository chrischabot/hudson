import { MEBIBYTE } from "@hudson/protocol/limits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
	type AudioDictationDriver,
	AudioDictationPlatform,
	ClipboardPlatform,
	type ClipboardPlatformService,
	type ClipboardWriteResult,
	type ColorScheme,
	computeSourceSha256Hex,
	computeViewportFacts,
	createAudioDictationPlatform,
	createSerializedNotificationPlatform,
	createTrackedObjectUrlLedger,
	DEFAULT_VIEWPORT_INPUT,
	type DictationMode,
	type DictationStopReason,
	extractTransferItems,
	FilePlatform,
	type FilePlatformService,
	type GlobalShortcutResult,
	type HapticStyle,
	type HostViewportFacts,
	type NativeTheme,
	type NotificationPermission,
	NotificationPlatform,
	normalizeAsyncClipboardSource,
	PlatformCapabilities,
	type PlatformCapabilitiesInfo,
	type PlatformFileHandle,
	type PlatformKind,
	type PlatformNotificationRequest,
	type PlatformOs,
	type QuitPreferences,
	readBinaryChunks,
	type SaveFileResult,
	SystemLinksPlatform,
	type SystemLinksPlatformService,
	type ViewportMeasurementInput,
	ViewportPlatform,
	type ViewportPlatformService,
	validateSafeExternalUrl,
	type WorkerSha256Factory,
} from "./capabilities.ts";
import {
	DESKTOP_BRIDGE_GLOBAL_KEY,
	DESKTOP_IPC_BRIDGE_VERSION,
	DesktopIpcBridge,
	type DesktopIpcBridgeService,
	type DesktopIpcEventChannel,
	type DesktopIpcEventMessage,
	type DesktopIpcInvokeChannel,
	desktopSupportedCarriers,
	desktopTitleBarInset,
	validateDesktopIpcChannel,
} from "./desktop-ipc.ts";
import { makePlatformError, type PlatformError } from "./errors.ts";
import {
	classifyMobileShareExtensionInput,
	MOBILE_SHELL_LISTENER_EVENTS,
	MobileBridge,
	type MobileBridgeMethod,
	type MobileBridgeService,
	type MobileColdStartEvent,
	type MobilePluginName,
	type MobileShellListenerEvent,
	resolveNotificationServiceExtension,
	validateMobileBridgeMethod,
	validateMobileColdStartEvent,
} from "./mobile-bridge.ts";
import {
	createWebServiceWorkerPlatform,
	type DeploymentNoticeState,
	type ShareTargetResult,
	type ShellCacheActivationPlan,
	themeColorForScheme,
	type WebPushClickDecision,
	WebServiceWorkerPlatform,
	type WebThemeColor,
} from "./web-sw.ts";

const utf8Encoder = new TextEncoder();

interface BrowserWritableFileStreamLike {
	readonly write: (data: Uint8Array<ArrayBuffer>) => Promise<void>;
	readonly close: () => Promise<void>;
	readonly abort?: () => Promise<void>;
}

interface BrowserSaveFilePickerHandleLike {
	readonly createWritable: () => Promise<BrowserWritableFileStreamLike>;
}

interface BrowserSpeechRecognitionAlternativeLike {
	readonly transcript?: string;
}

interface BrowserSpeechRecognitionResultLike {
	readonly 0?: BrowserSpeechRecognitionAlternativeLike;
}

interface BrowserSpeechRecognitionEventLike {
	readonly results?: ArrayLike<BrowserSpeechRecognitionResultLike>;
}

interface BrowserSpeechRecognitionLike {
	continuous?: boolean;
	interimResults?: boolean;
	lang?: string;
	processLocally?: boolean;
	onresult?: ((event: BrowserSpeechRecognitionEventLike) => void) | null;
	start: () => void;
	stop: () => void;
	abort?: () => void;
}

interface BrowserMediaTrackLike {
	readonly stop: () => void;
}

interface BrowserMediaStreamLike {
	readonly getTracks: () => readonly BrowserMediaTrackLike[];
}

interface BrowserMediaRecorderDataEventLike {
	readonly data?: Blob;
}

interface BrowserMediaRecorderLike {
	readonly state?: string;
	readonly mimeType?: string;
	ondataavailable?: ((event: BrowserMediaRecorderDataEventLike) => void) | null;
	onstop?: (() => void) | null;
	onerror?: ((event: unknown) => void) | null;
	readonly start: () => void;
	readonly stop: () => void;
}

type BrowserRecordingTranscriber = (
	audio: Blob,
	options: {
		readonly mode: "local" | "cloud";
		readonly locale?: string;
	},
) => Promise<string> | Effect.Effect<string, PlatformError>;

interface HttpRecordingTranscriberOptions {
	readonly url: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly getHeaders?: () =>
		| Readonly<Record<string, string>>
		| Promise<Readonly<Record<string, string>>>;
	readonly fetch?: typeof globalThis.fetch;
	readonly maxAudioBytes?: number;
}

const HttpTranscribeReplySchema = Schema.Union([
	Schema.Struct({
		unavailable: Schema.Literal(true),
		reason: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({
		text: Schema.String,
		language: Schema.optionalKey(Schema.String),
		segments: Schema.optionalKey(Schema.Array(Schema.Unknown)),
	}),
]);

function appendTranscriptionLanguageQuery(rawUrl: string, locale: string): string {
	if (URL.canParse(rawUrl)) {
		const parsed = new URL(rawUrl);
		parsed.searchParams.set("language", locale);
		return parsed.toString();
	}
	if (rawUrl.startsWith("//") && URL.canParse(`http:${rawUrl}`)) {
		const parsed = new URL(`http:${rawUrl}`);
		parsed.searchParams.set("language", locale);
		return `//${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
	}
	const hashIdx = rawUrl.indexOf("#");
	const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
	const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";
	const queryIdx = beforeHash.indexOf("?");
	const pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
	const queryPart = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : "";
	const searchParams = new URLSearchParams(queryPart);
	searchParams.set("language", locale);
	const search = searchParams.toString();
	return `${pathPart}${search.length > 0 ? `?${search}` : ""}${hash}`;
}

export function makeHttpRecordingTranscriber(
	options: HttpRecordingTranscriberOptions,
): BrowserRecordingTranscriber {
	const maxAudioBytes = Math.min(options.maxAudioBytes ?? 12 * MEBIBYTE, 12 * MEBIBYTE);
	const fetchImpl = options.fetch ?? globalThis.fetch;
	return (audio, transcribeOptions) =>
		Effect.gen(function* () {
			if (audio.size <= 0) {
				return yield* Effect.fail(makePlatformError("bridge_failed", "Recorded audio is empty."));
			}
			if (audio.size > maxAudioBytes) {
				return yield* Effect.fail(
					makePlatformError(
						"bridge_failed",
						`Recorded audio exceeds maximum size of ${maxAudioBytes} bytes.`,
					),
				);
			}
			const baseMime =
				(audio.type || "audio/webm").split(";")[0]?.trim().toLowerCase() || "audio/webm";
			const dynamicHeaders = options.getHeaders
				? yield* Effect.tryPromise({
						try: () => Promise.resolve(options.getHeaders?.() ?? {}),
						catch: (cause) =>
							makePlatformError("bridge_failed", "Failed to build transcription request headers.", {
								detail: String(cause),
							}),
					})
				: undefined;
			const targetUrl =
				transcribeOptions.locale !== undefined
					? appendTranscriptionLanguageQuery(options.url, transcribeOptions.locale)
					: options.url;
			const response = yield* Effect.tryPromise({
				try: () =>
					fetchImpl(targetUrl, {
						method: "POST",
						headers: {
							...(options.headers ?? {}),
							...(dynamicHeaders ?? {}),
							"content-type": baseMime,
							"x-hudson-dictation-mode": transcribeOptions.mode,
							...(transcribeOptions.locale !== undefined
								? { "x-hudson-language": transcribeOptions.locale }
								: {}),
						},
						body: audio,
					}),
				catch: (cause) =>
					makePlatformError("bridge_failed", "Failed to reach speech-to-text endpoint.", {
						detail: String(cause),
					}),
			});
			if (response.status === 401 || response.status === 403) {
				return yield* Effect.fail(
					makePlatformError("permission_denied", "Speech-to-text request was denied by the host."),
				);
			}
			const rawJson = yield* Effect.tryPromise({
				try: () => response.json() as Promise<unknown>,
				catch: (cause) =>
					makePlatformError("bridge_failed", "Speech-to-text endpoint returned invalid JSON.", {
						detail: String(cause),
					}),
			}).pipe(
				Effect.catch((err) =>
					response.status === 503
						? Effect.fail(
								makePlatformError("unavailable", "Speech-to-text service is unavailable."),
							)
						: Effect.fail(err),
				),
			);
			const parsed = yield* Effect.try({
				try: () => Schema.decodeUnknownSync(HttpTranscribeReplySchema)(rawJson),
				catch: (cause) =>
					makePlatformError("bridge_failed", "Speech-to-text response failed schema validation.", {
						detail: String(cause),
					}),
			});
			if ("unavailable" in parsed) {
				return yield* Effect.fail(
					makePlatformError(
						"unavailable",
						parsed.reason ?? "Speech-to-text service is unavailable.",
					),
				);
			}
			if (!response.ok) {
				return yield* Effect.fail(
					makePlatformError(
						"bridge_failed",
						`Speech-to-text endpoint failed with HTTP ${response.status}.`,
					),
				);
			}
			return parsed.text;
		});
}

interface CapacitorListenerHandle {
	readonly remove?: () => Promise<void> | void;
}

interface CapacitorPluginLike {
	readonly addListener?: (
		eventName: string,
		listener: (payload: unknown) => void,
	) => CapacitorListenerHandle | Promise<CapacitorListenerHandle>;
	readonly [method: string]: unknown;
}

interface BrowserElementLike {
	href?: string;
	download?: string;
	setAttribute?: (name: string, value: string) => void;
	click?: () => void;
	remove?: () => void;
}

interface BrowserWindowLike {
	readonly innerWidth?: number;
	readonly innerHeight?: number;
	readonly devicePixelRatio?: number;
	readonly visualViewport?: {
		readonly height?: number;
		readonly offsetTop?: number;
		readonly addEventListener?: (type: string, listener: () => void) => void;
		readonly removeEventListener?: (type: string, listener: () => void) => void;
	};
	readonly matchMedia?: (query: string) => {
		readonly matches: boolean;
		readonly addEventListener?: (type: string, listener: () => void) => void;
		readonly removeEventListener?: (type: string, listener: () => void) => void;
	};
	readonly addEventListener?: (type: string, listener: () => void) => void;
	readonly removeEventListener?: (type: string, listener: () => void) => void;
	readonly open?: (url: string, target?: string, features?: string) => unknown;
	readonly location?: { readonly reload?: () => void };
	readonly showSaveFilePicker?: (options?: {
		readonly suggestedName?: string;
		readonly types?: readonly { readonly accept: Readonly<Record<string, readonly string[]>> }[];
	}) => Promise<BrowserSaveFilePickerHandleLike>;
	readonly SpeechRecognition?: new () => BrowserSpeechRecognitionLike;
	readonly webkitSpeechRecognition?: new () => BrowserSpeechRecognitionLike;
	readonly MediaRecorder?: new (stream: BrowserMediaStreamLike) => BrowserMediaRecorderLike;
	readonly CloseWatcher?: unknown;
	readonly createImageBitmap?: unknown;
	readonly OffscreenCanvas?: unknown;
	readonly PublicKeyCredential?: unknown;
	readonly Notification?: {
		readonly permission?: string;
		readonly requestPermission?: () => Promise<string>;
		new (
			title: string,
			options?: { readonly body?: string; readonly tag?: string; readonly silent?: boolean },
		): { readonly close?: () => void };
	};
	readonly [DESKTOP_BRIDGE_GLOBAL_KEY]?: {
		readonly kind?: string;
		readonly bridgeVersion?: number;
		readonly invoke?: (channel: string, payload?: unknown) => Promise<unknown>;
	};
	readonly Capacitor?: {
		readonly Plugins?: Readonly<Record<string, CapacitorPluginLike>>;
	};
}

interface BrowserDocumentLike {
	readonly visibilityState?: string;
	readonly hasFocus?: () => boolean;
	readonly documentElement?: {
		readonly style?: { readonly fontSize?: string };
		readonly moveBefore?: unknown;
	};
	readonly head?: {
		readonly appendChild?: (node: unknown) => void;
	};
	readonly body?: {
		readonly appendChild?: (node: unknown) => void;
		readonly append?: (...nodes: readonly unknown[]) => void;
		readonly removeChild?: (node: unknown) => void;
	};
	readonly querySelector?: (selector: string) => BrowserElementLike | null;
	readonly createElement?: (tag: string) => BrowserElementLike;
}

interface BrowserNavigatorLike {
	readonly userAgent?: string;
	readonly platform?: string;
	readonly maxTouchPoints?: number;
	readonly serviceWorker?: unknown;
	readonly clipboard?: {
		readonly writeText?: (text: string) => Promise<void>;
		readonly write?: (items: readonly unknown[]) => Promise<void>;
		readonly readText?: () => Promise<string>;
	};
	readonly mediaDevices?: {
		readonly getUserMedia?: (constraints: {
			readonly audio: boolean;
		}) => Promise<BrowserMediaStreamLike>;
	};
	readonly setAppBadge?: (count?: number) => Promise<void>;
	readonly clearAppBadge?: () => Promise<void>;
	readonly vibrate?: (pattern: number | readonly number[]) => boolean;
}

interface BrowserUrlStatic {
	readonly createObjectURL?: (blob: Blob) => string;
	readonly revokeObjectURL?: (url: string) => void;
}

function getDesktopBridge() {
	const bridge = getBrowserWindow()?.[DESKTOP_BRIDGE_GLOBAL_KEY];
	return bridge?.kind === "desktop" && typeof bridge.invoke === "function" ? bridge : undefined;
}

function getBrowserWindow(): BrowserWindowLike | undefined {
	if (typeof globalThis !== "object" || globalThis === null) return undefined;
	const candidate = (globalThis as { readonly window?: unknown }).window;
	return typeof candidate === "object" && candidate !== null
		? (candidate as BrowserWindowLike)
		: undefined;
}

function getBrowserDocument(): BrowserDocumentLike | undefined {
	if (typeof globalThis !== "object" || globalThis === null) return undefined;
	const candidate = (globalThis as { readonly document?: unknown }).document;
	return typeof candidate === "object" && candidate !== null
		? (candidate as BrowserDocumentLike)
		: undefined;
}

function getBrowserNavigator(): BrowserNavigatorLike | undefined {
	if (typeof globalThis !== "object" || globalThis === null) return undefined;
	const candidate = (globalThis as { readonly navigator?: unknown }).navigator;
	return typeof candidate === "object" && candidate !== null
		? (candidate as BrowserNavigatorLike)
		: undefined;
}

function detectBrowserOs(nav: BrowserNavigatorLike | undefined): PlatformOs {
	const ua = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`.toLowerCase();
	if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("ipod")) return "ios";
	if (ua.includes("android")) return "android";
	if (ua.includes("mac")) return "macos";
	if (ua.includes("win")) return "windows";
	if (ua.includes("linux")) return "linux";
	return "unknown";
}

function detectBrowserCapabilities(
	kindOverride?: PlatformKind,
	osOverride?: PlatformOs,
): PlatformCapabilitiesInfo {
	const win = getBrowserWindow();
	const doc = getBrowserDocument();
	const nav = getBrowserNavigator();
	const detectedKind: PlatformKind =
		kindOverride ??
		(getDesktopBridge() !== undefined
			? "desktop"
			: win?.Capacitor !== undefined
				? "mobile"
				: "web");
	const os = osOverride ?? detectBrowserOs(nav);
	const coarse = win?.matchMedia?.("(pointer: coarse)").matches === true;
	const isTouch = coarse || (nav?.maxTouchPoints ?? 0) > 0 || os === "ios" || os === "android";
	return {
		kind: detectedKind,
		os,
		isTouch,
		supportsCloseWatcher: typeof win?.CloseWatcher === "function",
		supportsMoveBefore: typeof doc?.documentElement?.moveBefore === "function",
		supportsCreateImageBitmap: typeof win?.createImageBitmap === "function",
		supportsOffscreenCanvas: typeof win?.OffscreenCanvas === "function",
		supportsPasskeys: typeof win?.PublicKeyCredential === "function",
		supportsPush: nav?.serviceWorker !== undefined || detectedKind === "mobile",
		supportsLocalDaemon: detectedKind === "desktop" && os !== "windows",
		supportsGlobalShortcut: detectedKind === "desktop",
		supportsHaptics: detectedKind === "mobile" || typeof nav?.vibrate === "function",
	};
}

function detectBrowserColorScheme(
	fallback: ColorScheme,
	win: BrowserWindowLike | undefined,
): ColorScheme {
	const darkQuery = win?.matchMedia?.("(prefers-color-scheme: dark)");
	if (darkQuery !== undefined) {
		return darkQuery.matches === true ? "dark" : "light";
	}
	return fallback;
}

function measureBrowserViewport(
	fallback: ViewportMeasurementInput,
	win: BrowserWindowLike | undefined,
	doc: BrowserDocumentLike | undefined,
	preserveMainWidth = false,
): ViewportMeasurementInput {
	if (win === undefined) {
		return fallback;
	}
	const widthPx = typeof win.innerWidth === "number" ? win.innerWidth : fallback.widthPx;
	const heightPx = typeof win.innerHeight === "number" ? win.innerHeight : fallback.heightPx;
	const vvHeight = win.visualViewport?.height;
	const vvOffsetTop = win.visualViewport?.offsetTop ?? 0;
	const keyboardInsetPx =
		typeof vvHeight === "number" ? Math.max(0, Math.round(heightPx - vvHeight - vvOffsetTop)) : 0;
	const coarsePointer = win.matchMedia?.("(pointer: coarse)").matches ?? fallback.coarsePointer;
	const colorScheme = detectBrowserColorScheme(fallback.colorScheme, win);
	const reducedMotion =
		win.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? fallback.reducedMotion;
	const visible = doc?.visibilityState !== "hidden";
	const focused = doc?.hasFocus !== undefined ? doc.hasFocus() : fallback.focused;
	return {
		widthPx,
		heightPx,
		coarsePointer,
		mainWidthPx: preserveMainWidth ? fallback.mainWidthPx : widthPx,
		keyboardInsetPx,
		safeAreaInsets: fallback.safeAreaInsets,
		colorScheme,
		reducedMotion,
		fontScale: fallback.fontScale,
		visible,
		focused,
	};
}

function measureBrowserMediaPatch(
	win: BrowserWindowLike,
	fallbackColorScheme: ColorScheme,
): Partial<ViewportMeasurementInput> {
	const darkQuery = win.matchMedia?.("(prefers-color-scheme: dark)");
	const reducedQuery = win.matchMedia?.("(prefers-reduced-motion: reduce)");
	const coarseQuery = win.matchMedia?.("(pointer: coarse)");
	return {
		...(darkQuery !== undefined
			? { colorScheme: darkQuery.matches === true ? ("dark" as const) : ("light" as const) }
			: { colorScheme: fallbackColorScheme }),
		...(reducedQuery !== undefined ? { reducedMotion: reducedQuery.matches === true } : {}),
		...(coarseQuery !== undefined ? { coarsePointer: coarseQuery.matches === true } : {}),
	};
}

function measureBrowserLayoutPatch(
	win: BrowserWindowLike,
	doc: BrowserDocumentLike | undefined,
	includeMainWidth: boolean,
): Partial<ViewportMeasurementInput> {
	const widthPx = typeof win.innerWidth === "number" ? win.innerWidth : undefined;
	const heightPx = typeof win.innerHeight === "number" ? win.innerHeight : undefined;
	const vvHeight = win.visualViewport?.height;
	const vvOffsetTop = win.visualViewport?.offsetTop ?? 0;
	const keyboardInsetPx =
		typeof vvHeight === "number" && typeof heightPx === "number"
			? Math.max(0, Math.round(heightPx - vvHeight - vvOffsetTop))
			: undefined;
	return {
		...(widthPx !== undefined ? { widthPx } : {}),
		...(heightPx !== undefined ? { heightPx } : {}),
		...(includeMainWidth && widthPx !== undefined ? { mainWidthPx: widthPx } : {}),
		...(keyboardInsetPx !== undefined ? { keyboardInsetPx } : {}),
		visible: doc?.visibilityState !== "hidden",
		...(doc?.hasFocus !== undefined ? { focused: doc.hasFocus() } : {}),
	};
}

function fileExtension(name: string): string | undefined {
	const dot = name.lastIndexOf(".");
	return dot > 0 && dot < name.length - 1 ? name.slice(dot) : undefined;
}

function isPermissionError(cause: unknown): boolean {
	if (typeof cause !== "object" || cause === null) return false;
	const name = (cause as { readonly name?: unknown }).name;
	return name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError";
}

function makeBrowserAudioDictationDriver(
	injected?: AudioDictationDriver,
	transcribeRecording?: BrowserRecordingTranscriber,
	preferRecordingTranscriber?: boolean,
): AudioDictationDriver {
	if (injected !== undefined) {
		return injected;
	}
	const activeSessions = new Map<
		string,
		| {
				readonly kind: "speech";
				readonly recognition: BrowserSpeechRecognitionLike;
				transcript: string;
		  }
		| {
				readonly kind: "media_recorder";
				readonly recorder: BrowserMediaRecorderLike;
				readonly stream: BrowserMediaStreamLike;
				readonly chunks: Blob[];
				readonly mode: "local" | "cloud";
				readonly locale?: string;
				lastError?: unknown;
		  }
	>();

	const stopStreamTracks = (stream: BrowserMediaStreamLike): void => {
		for (const track of stream.getTracks()) {
			track.stop();
		}
	};

	const stopSpeechHandle = (
		entry: {
			readonly kind: "speech";
			readonly recognition: BrowserSpeechRecognitionLike;
			transcript: string;
		},
		cancel: boolean,
	): string => {
		if (cancel && entry.recognition.abort !== undefined) {
			entry.recognition.abort();
		} else {
			entry.recognition.stop();
		}
		return entry.transcript;
	};

	const stopMediaRecorderAndCollect = (entry: {
		readonly kind: "media_recorder";
		readonly recorder: BrowserMediaRecorderLike;
		readonly stream: BrowserMediaStreamLike;
		readonly chunks: Blob[];
		readonly lastError?: unknown;
	}): Promise<Blob> => {
		const buildBlob = (): Blob =>
			new Blob(entry.chunks, {
				type:
					entry.recorder.mimeType && entry.recorder.mimeType.length > 0
						? entry.recorder.mimeType
						: "audio/webm",
			});
		if (entry.lastError !== undefined) {
			stopStreamTracks(entry.stream);
			return Promise.reject(entry.lastError);
		}
		if (entry.recorder.state === "inactive") {
			stopStreamTracks(entry.stream);
			return Promise.resolve(buildBlob());
		}
		return new Promise<Blob>((resolve, reject) => {
			let settled = false;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				entry.recorder.onstop = null;
				entry.recorder.onerror = null;
				stopStreamTracks(entry.stream);
				if (entry.lastError !== undefined) {
					reject(entry.lastError);
				} else {
					resolve(buildBlob());
				}
			};
			entry.recorder.onstop = finish;
			entry.recorder.onerror = (event) => {
				if (settled) return;
				settled = true;
				entry.recorder.onstop = null;
				entry.recorder.onerror = null;
				stopStreamTracks(entry.stream);
				reject(event);
			};
			try {
				entry.recorder.stop();
			} catch (cause) {
				if (!settled) {
					settled = true;
					stopStreamTracks(entry.stream);
					reject(cause);
				}
			}
		});
	};

	return {
		onStart: (session, locale) =>
			Effect.suspend(() => {
				const win = getBrowserWindow();
				const shouldPreferRecorder =
					transcribeRecording !== undefined &&
					(preferRecordingTranscriber === true || getDesktopBridge() !== undefined);
				const SpeechCtor = win?.SpeechRecognition ?? win?.webkitSpeechRecognition;
				let speechLocalUnsupported = false;
				if (!shouldPreferRecorder && typeof SpeechCtor === "function") {
					let canUseSpeech = true;
					let localRecognition: BrowserSpeechRecognitionLike | undefined;
					if (session.mode === "local") {
						try {
							const candidate = new SpeechCtor();
							if ("processLocally" in candidate) {
								candidate.processLocally = true;
								if (candidate.processLocally === true) {
									localRecognition = candidate;
								} else {
									canUseSpeech = false;
									speechLocalUnsupported = true;
								}
							} else {
								canUseSpeech = false;
								speechLocalUnsupported = true;
							}
						} catch {
							canUseSpeech = false;
							speechLocalUnsupported = true;
						}
					}
					if (canUseSpeech) {
						return Effect.try({
							try: () => {
								const recognition = localRecognition ?? new SpeechCtor();
								recognition.continuous = true;
								recognition.interimResults = true;
								if (locale !== undefined) {
									recognition.lang = locale;
								}
								const entry = {
									kind: "speech" as const,
									recognition,
									transcript: "",
								};
								recognition.onresult = (event) => {
									const results = event.results;
									if (results === undefined) return;
									const parts: string[] = [];
									for (let i = 0; i < results.length; i++) {
										const fragment = results[i]?.[0]?.transcript;
										if (typeof fragment === "string" && fragment.length > 0) {
											parts.push(fragment);
										}
									}
									if (parts.length > 0) {
										entry.transcript = parts.join(" ");
									}
								};
								recognition.start();
								activeSessions.set(session.sessionId, entry);
							},
							catch: (cause) =>
								isPermissionError(cause)
									? makePlatformError("permission_denied", "Microphone access was denied.", {
											detail: String(cause),
										})
									: makePlatformError(
											"unavailable",
											"Failed to start browser speech recognition.",
											{
												detail: String(cause),
											},
										),
						});
					}
				}
				const nav = getBrowserNavigator();
				const mediaDevices = nav?.mediaDevices;
				if (
					transcribeRecording !== undefined &&
					typeof win?.MediaRecorder === "function" &&
					mediaDevices !== undefined &&
					typeof mediaDevices.getUserMedia === "function"
				) {
					const MediaRecorderCtor = win.MediaRecorder;
					const getUserMedia = mediaDevices.getUserMedia;
					return Effect.tryPromise({
						try: async () => {
							const stream = await getUserMedia.call(mediaDevices, { audio: true });
							try {
								const isTypeSupported = (
									MediaRecorderCtor as { readonly isTypeSupported?: unknown }
								).isTypeSupported;
								let selectedMimeType: string | undefined;
								if (typeof isTypeSupported === "function") {
									for (const candidate of [
										"audio/webm;codecs=opus",
										"audio/webm",
										"audio/mp4",
										"audio/ogg;codecs=opus",
									]) {
										if (isTypeSupported(candidate)) {
											selectedMimeType = candidate;
											break;
										}
									}
								}
								const MediaRecorderWithOptions: new (
									stream: BrowserMediaStreamLike,
									options?: { readonly mimeType?: string },
								) => BrowserMediaRecorderLike = MediaRecorderCtor;
								const recorder =
									selectedMimeType !== undefined
										? new MediaRecorderWithOptions(stream, { mimeType: selectedMimeType })
										: new MediaRecorderCtor(stream);
								const chunks: Blob[] = [];
								const entry: {
									readonly kind: "media_recorder";
									readonly recorder: BrowserMediaRecorderLike;
									readonly stream: BrowserMediaStreamLike;
									readonly chunks: Blob[];
									readonly mode: "local" | "cloud";
									readonly locale?: string;
									lastError?: unknown;
								} = {
									kind: "media_recorder",
									recorder,
									stream,
									chunks,
									mode: session.mode,
									...(locale !== undefined ? { locale } : {}),
								};
								recorder.ondataavailable = (event) => {
									if (event.data !== undefined && event.data.size > 0) {
										chunks.push(event.data);
									}
								};
								recorder.onerror = (event) => {
									entry.lastError = event;
								};
								recorder.start();
								activeSessions.set(session.sessionId, entry);
							} catch (cause) {
								stopStreamTracks(stream);
								throw cause;
							}
						},
						catch: (cause) =>
							isPermissionError(cause)
								? makePlatformError("permission_denied", "Microphone access was denied.", {
										detail: String(cause),
									})
								: makePlatformError("unavailable", "Failed to start browser media recorder.", {
										detail: String(cause),
									}),
					});
				}
				if (speechLocalUnsupported) {
					return Effect.fail(
						makePlatformError(
							"unsupported",
							"Browser SpeechRecognition does not support on-device local processing (processLocally) and no recording transcriber is configured.",
						),
					);
				}
				return Effect.fail(
					makePlatformError(
						"unsupported",
						"Browser audio dictation requires SpeechRecognition, a configured dictation driver, or MediaRecorder with a recording transcriber.",
					),
				);
			}),
		onStop: (session, partialTranscript) =>
			Effect.suspend(() => {
				const entry = activeSessions.get(session.sessionId);
				if (entry === undefined) {
					return Effect.succeed(partialTranscript);
				}
				activeSessions.delete(session.sessionId);
				if (entry.kind === "speech") {
					return Effect.try({
						try: () => {
							const captured = stopSpeechHandle(entry, false);
							return captured.length > 0 ? captured : partialTranscript;
						},
						catch: (cause) =>
							makePlatformError("bridge_failed", "Failed to stop browser audio dictation.", {
								detail: String(cause),
							}),
					});
				}
				if (transcribeRecording === undefined) {
					return Effect.tryPromise({
						try: () => stopMediaRecorderAndCollect(entry),
						catch: (cause) =>
							makePlatformError("bridge_failed", "Failed to stop browser media recorder.", {
								detail: String(cause),
							}),
					}).pipe(
						Effect.flatMap(() =>
							Effect.fail(
								makePlatformError(
									"unsupported",
									"No recording transcriber is configured for MediaRecorder dictation.",
								),
							),
						),
					);
				}
				return Effect.tryPromise({
					try: () => stopMediaRecorderAndCollect(entry),
					catch: (cause) =>
						makePlatformError("bridge_failed", "Failed to stop browser media recorder.", {
							detail: String(cause),
						}),
				}).pipe(
					Effect.flatMap((audioBlob) => {
						const transcribed = transcribeRecording(audioBlob, {
							mode: entry.mode,
							...(entry.locale !== undefined ? { locale: entry.locale } : {}),
						});
						if (Effect.isEffect(transcribed)) {
							return transcribed;
						}
						return Effect.tryPromise({
							try: () => transcribed,
							catch: (cause) =>
								makePlatformError("bridge_failed", "Failed to transcribe recorded audio.", {
									detail: String(cause),
								}),
						});
					}),
					Effect.map((text) => (text.length > 0 ? text : partialTranscript)),
				);
			}),
		onCancel: (session) =>
			Effect.sync(() => {
				const entry = activeSessions.get(session.sessionId);
				if (entry === undefined) return;
				activeSessions.delete(session.sessionId);
				try {
					if (entry.kind === "speech") {
						stopSpeechHandle(entry, true);
					} else {
						entry.recorder.ondataavailable = null;
						entry.recorder.onstop = null;
						entry.recorder.onerror = null;
						if (entry.recorder.state !== "inactive") {
							entry.recorder.stop();
						}
						stopStreamTracks(entry.stream);
					}
				} catch {
					if (entry.kind === "media_recorder") {
						stopStreamTracks(entry.stream);
					}
				}
			}),
	};
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
	return typeof value === "object" && value !== null
		? (value as Readonly<Record<string, unknown>>)
		: null;
}

function normalizeDeepLinkColdStart(url: string): MobileColdStartEvent | null {
	if (!url.startsWith("hudson://")) return null;
	let threadId = "deep_link";
	let interactionId: string | undefined;
	try {
		const parsed = new URL(url);
		if (parsed.hostname === "thread") {
			const segment = parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "";
			if (segment.length > 0) {
				threadId = segment;
			}
		} else if (parsed.hostname.length > 0) {
			threadId = parsed.hostname;
		}
		const interaction = parsed.searchParams.get("i");
		if (interaction !== null && interaction.trim().length > 0) {
			interactionId = interaction.trim();
		}
	} catch {
		return null;
	}
	return {
		kind: "remote_open",
		notificationId: interactionId ?? `deep_link:${threadId}`,
		action: "open",
		threadId,
		deepLinkUrl: url,
		...(interactionId !== undefined ? { interactionId } : {}),
	};
}

function normalizeNativeColdStartPayload(
	source: MobileShellListenerEvent | "native_drain",
	raw: unknown,
): MobileColdStartEvent | null {
	const rec = asRecord(raw);
	if (rec === null) return null;

	const kind = rec.kind;
	if (kind === "local_open") {
		if (
			typeof rec.notificationId === "string" &&
			typeof rec.action === "string" &&
			typeof rec.requestId === "string"
		) {
			return {
				kind: "local_open",
				notificationId: rec.notificationId,
				action: rec.action,
				requestId: rec.requestId,
				...(typeof rec.reply === "string" ? { reply: rec.reply } : {}),
			};
		}
		return null;
	}
	if (kind === "remote_open") {
		if (
			typeof rec.notificationId === "string" &&
			typeof rec.action === "string" &&
			typeof rec.threadId === "string" &&
			typeof rec.deepLinkUrl === "string"
		) {
			return {
				kind: "remote_open",
				notificationId: rec.notificationId,
				action: rec.action,
				threadId: rec.threadId,
				deepLinkUrl: rec.deepLinkUrl,
				...(typeof rec.interactionId === "string" ? { interactionId: rec.interactionId } : {}),
			};
		}
		return null;
	}
	if (kind === "remote_verified_answer") {
		const verified = asRecord(rec.verifiedNotice);
		if (
			typeof rec.notificationId === "string" &&
			typeof rec.action === "string" &&
			verified !== null &&
			typeof verified.account === "string" &&
			typeof verified.plaintext === "string"
		) {
			return {
				kind: "remote_verified_answer",
				notificationId: rec.notificationId,
				action: rec.action,
				...(typeof rec.reply === "string" ? { reply: rec.reply } : {}),
				verifiedNotice: {
					account: verified.account,
					plaintext: verified.plaintext,
				},
			};
		}
		return null;
	}

	if (source === "deepLink") {
		return typeof rec.url === "string" ? normalizeDeepLinkColdStart(rec.url) : null;
	}

	if (source === "sharedCapture") {
		if (typeof rec.id === "string" && rec.id.trim().length > 0 && typeof rec.text === "string") {
			return {
				kind: "local_open",
				notificationId: rec.id,
				action: "shared_capture",
				requestId: rec.id,
				reply: rec.text,
			};
		}
		return null;
	}

	if (typeof rec.notificationId === "string" && typeof rec.action === "string") {
		const verified = asRecord(rec.verifiedNotice);
		if (
			verified !== null &&
			typeof verified.account === "string" &&
			typeof verified.plaintext === "string"
		) {
			return {
				kind: "remote_verified_answer",
				notificationId: rec.notificationId,
				action: rec.action,
				...(typeof rec.reply === "string" ? { reply: rec.reply } : {}),
				verifiedNotice: {
					account: verified.account,
					plaintext: verified.plaintext,
				},
			};
		}
		if (typeof rec.deepLinkUrl === "string" || typeof rec.threadId === "string") {
			const threadId = typeof rec.threadId === "string" ? rec.threadId : "thread";
			const interactionId =
				typeof rec.interactionId === "string" && rec.interactionId.length > 0
					? rec.interactionId
					: undefined;
			const deepLinkUrl =
				typeof rec.deepLinkUrl === "string"
					? rec.deepLinkUrl
					: `hudson://thread/${threadId}${interactionId !== undefined ? `?i=${encodeURIComponent(interactionId)}` : ""}`;
			return {
				kind: "remote_open",
				notificationId: rec.notificationId,
				action: rec.action,
				threadId,
				deepLinkUrl,
				...(interactionId !== undefined ? { interactionId } : {}),
			};
		}
		const requestId =
			typeof rec.requestId === "string" && rec.requestId.length > 0
				? rec.requestId
				: rec.notificationId;
		return {
			kind: "local_open",
			notificationId: rec.notificationId,
			action: rec.action,
			requestId,
			...(typeof rec.reply === "string" ? { reply: rec.reply } : {}),
		};
	}

	if (typeof rec.url === "string") {
		return normalizeDeepLinkColdStart(rec.url);
	}

	return null;
}

function validateNormalizedColdStartEvent(
	event: MobileColdStartEvent | null,
): MobileColdStartEvent | null {
	if (event === null) return null;
	const exit = Effect.runSyncExit(validateMobileColdStartEvent(event));
	return Exit.isSuccess(exit) ? exit.value : null;
}

function normalizeNotificationPermission(raw: string | undefined): NotificationPermission {
	if (raw === "granted" || raw === "denied" || raw === "default") return raw;
	return "unsupported";
}

function syncDocumentThemeColorMeta(color: WebThemeColor): void {
	const doc = getBrowserDocument();
	if (doc === undefined || doc.querySelector === undefined) return;
	let meta = doc.querySelector('meta[name="theme-color"]');
	if (meta === null && doc.createElement !== undefined && doc.head?.appendChild !== undefined) {
		meta = doc.createElement("meta");
		meta.setAttribute?.("name", "theme-color");
		doc.head.appendChild(meta);
	}
	meta?.setAttribute?.("content", color);
}

export interface BrowserPlatformOptions {
	readonly kind?: PlatformKind;
	readonly os?: PlatformOs;
	readonly initialViewport?: Partial<ViewportMeasurementInput>;
	readonly initialCloudDictationConsent?: boolean;
	readonly dictationDriver?: AudioDictationDriver;
	readonly transcribeRecording?: BrowserRecordingTranscriber;
	readonly preferRecordingTranscriber?: boolean;
	readonly speechEndpoint?: HttpRecordingTranscriberOptions;
	readonly workerSha256?: WorkerSha256Factory;
}

export type PlatformLayerServices =
	| PlatformCapabilities
	| ViewportPlatform
	| ClipboardPlatform
	| NotificationPlatform
	| FilePlatform
	| AudioDictationPlatform
	| SystemLinksPlatform
	| DesktopIpcBridge
	| MobileBridge
	| WebServiceWorkerPlatform;

export function makeBrowserPlatformLayer(
	options: BrowserPlatformOptions = {},
): Layer.Layer<PlatformLayerServices> {
	const capabilitiesLayer = Layer.effect(
		PlatformCapabilities,
		Effect.sync(() => detectBrowserCapabilities(options.kind, options.os)),
	);

	const viewportLayer = Layer.effect(
		ViewportPlatform,
		Effect.gen(function* () {
			const win = getBrowserWindow();
			const doc = getBrowserDocument();
			const baseInput: ViewportMeasurementInput = {
				...DEFAULT_VIEWPORT_INPUT,
				...options.initialViewport,
			};
			let hasExplicitMainWidth = options.initialViewport?.mainWidthPx !== undefined;
			const initial = computeViewportFacts(
				measureBrowserViewport(baseInput, win, doc, hasExplicitMainWidth),
			);
			const factsRef = yield* SubscriptionRef.make<HostViewportFacts>(initial);

			const applyPatch = (
				patch: Partial<ViewportMeasurementInput>,
			): Effect.Effect<HostViewportFacts> =>
				SubscriptionRef.modify(factsRef, (prev) => {
					const merged: ViewportMeasurementInput = {
						widthPx: patch.widthPx ?? prev.widthPx,
						heightPx: patch.heightPx ?? prev.heightPx,
						coarsePointer: patch.coarsePointer ?? prev.coarsePointer,
						mainWidthPx: patch.mainWidthPx ?? prev.mainWidthPx,
						keyboardInsetPx: patch.keyboardInsetPx ?? prev.keyboardInsetPx,
						safeAreaInsets: patch.safeAreaInsets ?? prev.safeAreaInsets,
						colorScheme: patch.colorScheme ?? prev.colorScheme,
						reducedMotion: patch.reducedMotion ?? prev.reducedMotion,
						fontScale: patch.fontScale ?? prev.fontScale,
						visible: patch.visible ?? prev.visible,
						focused: patch.focused ?? prev.focused,
					};
					const next = computeViewportFacts(merged, prev);
					return [next, next] as const;
				});

			const update = (
				patch: Partial<ViewportMeasurementInput>,
			): Effect.Effect<HostViewportFacts> => {
				if (patch.mainWidthPx !== undefined) {
					hasExplicitMainWidth = true;
				}
				return applyPatch(patch);
			};

			yield* Effect.acquireRelease(
				Effect.sync(() => {
					const cleanups: Array<() => void> = [];
					if (win !== undefined) {
						const refreshLayout = () => {
							const measured = measureBrowserLayoutPatch(win, doc, !hasExplicitMainWidth);
							Effect.runSync(applyPatch(measured));
						};
						const refreshFocus = () => {
							Effect.runSync(
								applyPatch({
									visible: doc?.visibilityState !== "hidden",
									...(doc?.hasFocus !== undefined ? { focused: doc.hasFocus() } : {}),
								}),
							);
						};
						const refreshMedia = () => {
							const measured = measureBrowserMediaPatch(win, baseInput.colorScheme);
							Effect.runSync(applyPatch(measured));
						};
						if (win.addEventListener !== undefined && win.removeEventListener !== undefined) {
							win.addEventListener("resize", refreshLayout);
							cleanups.push(() => win.removeEventListener?.("resize", refreshLayout));
							for (const eventName of ["focus", "blur"]) {
								win.addEventListener(eventName, refreshFocus);
								cleanups.push(() => win.removeEventListener?.(eventName, refreshFocus));
							}
						}
						if (
							win.visualViewport?.addEventListener !== undefined &&
							win.visualViewport?.removeEventListener !== undefined
						) {
							win.visualViewport.addEventListener("resize", refreshLayout);
							cleanups.push(() =>
								win.visualViewport?.removeEventListener?.("resize", refreshLayout),
							);
						}
						for (const query of [
							"(prefers-color-scheme: dark)",
							"(prefers-reduced-motion: reduce)",
							"(pointer: coarse)",
						]) {
							const mql = win.matchMedia?.(query);
							if (mql?.addEventListener !== undefined && mql?.removeEventListener !== undefined) {
								mql.addEventListener("change", refreshMedia);
								cleanups.push(() => mql.removeEventListener?.("change", refreshMedia));
							}
						}
					}
					return cleanups;
				}),
				(cleanups) =>
					Effect.sync(() => {
						for (const cleanup of cleanups) {
							cleanup();
						}
					}),
			);

			return {
				facts: factsRef,
				current: SubscriptionRef.get(factsRef),
				changes: SubscriptionRef.changes(factsRef),
				update,
			} satisfies ViewportPlatformService;
		}),
	);

	const clipboardLayer = Layer.effect(
		ClipboardPlatform,
		Effect.sync((): ClipboardPlatformService => {
			let fallbackBuffer = "";
			return {
				writeText: (text) =>
					Effect.tryPromise({
						try: async () => {
							const nav = getBrowserNavigator();
							if (nav?.clipboard?.writeText !== undefined) {
								await nav.clipboard.writeText(text);
							} else {
								fallbackBuffer = text;
							}
							return {
								bytesWritten: utf8Encoder.encode(text).byteLength,
								mode: "sync_text" as const,
								partial: false,
								omittedSegments: 0,
							};
						},
						catch: (cause) =>
							makePlatformError("clipboard_failed", "Failed to write text to clipboard.", {
								detail: String(cause),
							}),
					}),
				writeAsyncText: (promiseOrFactory) =>
					Effect.tryPromise({
						try: async () => {
							const nav = getBrowserNavigator();
							const sourcePromise =
								typeof promiseOrFactory === "function" ? promiseOrFactory() : promiseOrFactory;
							const ClipboardItemCtor = (
								globalThis as {
									readonly ClipboardItem?: new (items: Record<string, Promise<Blob>>) => unknown;
								}
							).ClipboardItem;

							if (nav?.clipboard?.write !== undefined && typeof ClipboardItemCtor === "function") {
								let resolvedNormalized: ReturnType<typeof normalizeAsyncClipboardSource> | null =
									null;
								// invariant(BP05 §2.3B): construct ClipboardItem synchronously inside the user-gesture tick with a pending text/plain Blob promise.
								const blobPromise = sourcePromise.then((raw) => {
									resolvedNormalized = normalizeAsyncClipboardSource(raw);
									return new Blob([resolvedNormalized.text], { type: "text/plain" });
								});
								const item = new ClipboardItemCtor({ "text/plain": blobPromise });
								await nav.clipboard.write([item]);
								const normalized =
									resolvedNormalized ?? normalizeAsyncClipboardSource(await sourcePromise);
								return {
									bytesWritten: utf8Encoder.encode(normalized.text).byteLength,
									mode: "clipboard_item" as const,
									partial: normalized.partial,
									omittedSegments: normalized.omittedSegments,
									...(normalized.notice !== undefined ? { notice: normalized.notice } : {}),
								};
							}

							const normalized = normalizeAsyncClipboardSource(await sourcePromise);
							if (nav?.clipboard?.writeText !== undefined) {
								await nav.clipboard.writeText(normalized.text);
							} else {
								fallbackBuffer = normalized.text;
							}
							return {
								bytesWritten: utf8Encoder.encode(normalized.text).byteLength,
								mode: "fallback_text" as const,
								partial: normalized.partial,
								omittedSegments: normalized.omittedSegments,
								...(normalized.notice !== undefined ? { notice: normalized.notice } : {}),
							};
						},
						catch: (cause) =>
							makePlatformError("clipboard_failed", "Failed to write async text to clipboard.", {
								detail: String(cause),
							}),
					}),
				readText: () =>
					Effect.tryPromise({
						try: async () => {
							const nav = getBrowserNavigator();
							if (nav?.clipboard?.readText !== undefined) {
								return await nav.clipboard.readText();
							}
							return fallbackBuffer;
						},
						catch: (cause) =>
							makePlatformError("clipboard_failed", "Failed to read text from clipboard.", {
								detail: String(cause),
							}),
					}),
			};
		}),
	);

	const notificationLayer = Layer.effect(
		NotificationPlatform,
		Effect.gen(function* () {
			const openByTag = new Map<string, { readonly close?: () => void }>();
			const viaDesktop = (channel: DesktopIpcInvokeChannel, payload: unknown) =>
				Effect.tryPromise({
					try: async () => {
						await getDesktopBridge()?.invoke?.(channel, payload);
					},
					catch: (cause) =>
						makePlatformError("bridge_failed", `Desktop IPC invoke failed for ${channel}.`, {
							channel,
							detail: String(cause),
						}),
				});
			return yield* createSerializedNotificationPlatform({
				permission: () =>
					Effect.sync(() =>
						getDesktopBridge() !== undefined
							? "granted"
							: normalizeNotificationPermission(getBrowserWindow()?.Notification?.permission),
					),
				requestPermission: () =>
					Effect.tryPromise({
						try: async () => {
							if (getDesktopBridge() !== undefined) return "granted" as const;
							const NotifCtor = getBrowserWindow()?.Notification;
							if (NotifCtor?.requestPermission === undefined) {
								return "unsupported" as const;
							}
							return normalizeNotificationPermission(await NotifCtor.requestPermission());
						},
						catch: (cause) =>
							makePlatformError("permission_denied", "Notification permission request failed.", {
								detail: String(cause),
							}),
					}),
				showNative: (request, resolvedSilent) =>
					getDesktopBridge() !== undefined
						? viaDesktop("hudson:notify:show", {
								id: request.tag,
								title: request.title,
								...(request.body !== undefined ? { body: request.body } : {}),
								silent: resolvedSilent,
								...(request.threadId !== undefined
									? { route: `/t/${encodeURIComponent(request.threadId)}` }
									: {}),
							})
						: Effect.try({
								try: () => {
									const NotifCtor = getBrowserWindow()?.Notification;
									if (NotifCtor === undefined) return;
									const prior = openByTag.get(request.tag);
									prior?.close?.();
									const instance = new NotifCtor(request.title, {
										...(request.body !== undefined ? { body: request.body } : {}),
										tag: request.tag,
										silent: resolvedSilent,
									});
									openByTag.set(request.tag, instance);
								},
								catch: (cause) =>
									makePlatformError("bridge_failed", "Failed to present browser notification.", {
										detail: String(cause),
									}),
							}),
				withdrawNative: (tag) =>
					getDesktopBridge() !== undefined
						? viaDesktop("hudson:notify:clear", tag)
						: Effect.sync(() => {
								const prior = openByTag.get(tag);
								prior?.close?.();
								openByTag.delete(tag);
							}),
				publishBadge: (count) =>
					getDesktopBridge() !== undefined
						? viaDesktop("hudson:notify:badge", count)
						: Effect.tryPromise({
								try: async () => {
									const nav = getBrowserNavigator();
									if (count === 0) {
										await nav?.clearAppBadge?.();
									} else {
										await nav?.setAppBadge?.(count);
									}
								},
								catch: (cause) =>
									makePlatformError("bridge_failed", "Failed to update application badge.", {
										detail: String(cause),
									}),
							}),
			});
		}),
	);

	const fileLayer = Layer.effect(
		FilePlatform,
		Effect.gen(function* () {
			let syntheticCounter = 0;
			const ledger = yield* createTrackedObjectUrlLedger({
				create: (data, mimeType) =>
					Effect.try({
						try: () => {
							const urlStatic = (globalThis as { readonly URL?: BrowserUrlStatic }).URL;
							if (typeof urlStatic?.createObjectURL === "function") {
								const copy = new Uint8Array(data.byteLength);
								copy.set(data);
								return urlStatic.createObjectURL(new Blob([copy], { type: mimeType }));
							}
							syntheticCounter += 1;
							return `blob:hudson-synthetic/${syntheticCounter}`;
						},
						catch: (cause) =>
							makePlatformError("storage_failed", "Failed to allocate object URL.", {
								detail: String(cause),
							}),
					}),
				revoke: (url) =>
					Effect.sync(() => {
						const urlStatic = (globalThis as { readonly URL?: BrowserUrlStatic }).URL;
						if (
							typeof urlStatic?.revokeObjectURL === "function" &&
							!url.startsWith("blob:hudson-synthetic/")
						) {
							urlStatic.revokeObjectURL(url);
						}
					}),
			});

			return {
				openFiles: () =>
					Effect.fail(
						makePlatformError(
							"unsupported",
							"Interactive file dialog requires a user-activated browser input or native shell bridge.",
						),
					),
				saveFile: (request) =>
					Effect.gen(function* () {
						const safeName = request.name.trim();
						if (safeName.length === 0) {
							return yield* Effect.fail(
								makePlatformError("storage_failed", "Save filename must be non-empty."),
							);
						}
						const mimeType = request.mimeType?.trim() || "application/octet-stream";
						const win = getBrowserWindow();
						if (typeof win?.showSaveFilePicker === "function") {
							const picker = win.showSaveFilePicker;
							const ext = fileExtension(safeName);
							return yield* Effect.tryPromise({
								try: async (): Promise<SaveFileResult> => {
									let handle: BrowserSaveFilePickerHandleLike;
									try {
										handle = await picker.call(win, {
											suggestedName: safeName,
											...(ext !== undefined ? { types: [{ accept: { [mimeType]: [ext] } }] } : {}),
										});
									} catch (error) {
										if (error instanceof Error && error.name === "AbortError") {
											return {
												saved: false,
												cancelled: true,
												name: safeName,
												bytesWritten: 0,
											};
										}
										throw error;
									}
									const writable = await handle.createWritable();
									const copy = new Uint8Array(request.bytes.byteLength);
									copy.set(request.bytes);
									try {
										await writable.write(copy);
										await writable.close();
									} catch (error) {
										await writable.abort?.().catch(() => {});
										throw error;
									}
									return {
										saved: true,
										cancelled: false,
										name: safeName,
										bytesWritten: request.bytes.byteLength,
									};
								},
								catch: (cause) =>
									makePlatformError("storage_failed", "Browser file save picker failed.", {
										detail: String(cause),
									}),
							});
						}
						const doc = getBrowserDocument();
						const urlStatic = (globalThis as { readonly URL?: BrowserUrlStatic }).URL;
						if (
							typeof doc?.createElement === "function" &&
							typeof urlStatic?.createObjectURL === "function" &&
							typeof urlStatic?.revokeObjectURL === "function"
						) {
							const anchor = doc.createElement("a");
							if (typeof anchor.click === "function") {
								return yield* Effect.try({
									try: (): SaveFileResult => {
										const copy = new Uint8Array(request.bytes.byteLength);
										copy.set(request.bytes);
										const blob = new Blob([copy], { type: mimeType });
										const objectUrl = urlStatic.createObjectURL?.(blob);
										if (objectUrl === undefined) {
											throw new Error("createObjectURL did not return a URL.");
										}
										try {
											anchor.href = objectUrl;
											anchor.download = safeName;
											anchor.setAttribute?.("href", objectUrl);
											anchor.setAttribute?.("download", safeName);
											if (doc.body?.append !== undefined) {
												doc.body.append(anchor);
											} else {
												doc.body?.appendChild?.(anchor);
											}
											anchor.click?.();
										} finally {
											if (anchor.remove !== undefined) {
												anchor.remove();
											} else {
												doc.body?.removeChild?.(anchor);
											}
											urlStatic.revokeObjectURL?.(objectUrl);
										}
										return {
											saved: true,
											cancelled: false,
											name: safeName,
											bytesWritten: request.bytes.byteLength,
										};
									},
									catch: (cause) =>
										makePlatformError("storage_failed", "Browser anchor download failed.", {
											detail: String(cause),
										}),
								});
							}
						}
						return yield* Effect.fail(
							makePlatformError(
								"unsupported",
								"Saving files requires showSaveFilePicker or a browser DOM download surface.",
							),
						);
					}),
				extractFromTransfer: (transfer) => Effect.sync(() => extractTransferItems(transfer)),
				readChunks: (source, chunkSizeBytes) => readBinaryChunks(source, chunkSizeBytes),
				sha256Hex: (source) => computeSourceSha256Hex(source, options.workerSha256),
				...ledger,
			} satisfies FilePlatformService;
		}),
	);

	const resolvedTranscriber =
		options.transcribeRecording ??
		(options.speechEndpoint !== undefined
			? makeHttpRecordingTranscriber(options.speechEndpoint)
			: undefined);
	const audioLayer = Layer.effect(
		AudioDictationPlatform,
		createAudioDictationPlatform(
			makeBrowserAudioDictationDriver(
				options.dictationDriver,
				resolvedTranscriber,
				options.preferRecordingTranscriber,
			),
			options.initialCloudDictationConsent ?? false,
		),
	);

	const systemLinksLayer = Layer.effect(
		SystemLinksPlatform,
		Effect.sync(
			(): SystemLinksPlatformService => ({
				openExternalUrl: (rawUrl) =>
					Effect.gen(function* () {
						const normalizedUrl = yield* validateSafeExternalUrl(rawUrl);
						const win = getBrowserWindow();
						if (win?.open !== undefined) {
							win.open(normalizedUrl, "_blank", "noopener,noreferrer");
						}
						return { opened: win?.open !== undefined, normalizedUrl };
					}),
				setNativeTheme: (theme) =>
					Effect.sync(() => {
						if (theme === "light" || theme === "dark") {
							syncDocumentThemeColorMeta(themeColorForScheme(theme));
						} else {
							const resolved = detectBrowserColorScheme(
								options.initialViewport?.colorScheme ?? "light",
								getBrowserWindow(),
							);
							syncDocumentThemeColorMeta(themeColorForScheme(resolved));
						}
					}),
				setQuitPreferences: () =>
					Effect.fail(
						makePlatformError(
							"unsupported",
							"Quit preferences are only supported on desktop shells.",
						),
					),
				setGlobalQuickComposerShortcut: () =>
					Effect.fail(
						makePlatformError(
							"unsupported",
							"Global quick-composer shortcut requires desktop shell.",
						),
					),
				triggerHaptic: (style) =>
					Effect.sync(() => {
						const nav = getBrowserNavigator();
						if (typeof nav?.vibrate !== "function") return false;
						const durationMs =
							style === "impact_heavy" || style === "error"
								? 25
								: style === "impact_medium" || style === "warning"
									? 15
									: 8;
						return nav.vibrate(durationMs);
					}),
				registerWebAuthnPasskey: () =>
					Effect.fail(
						makePlatformError(
							"unavailable",
							"WebAuthn passkey registration requires an interactive browser relying-party session.",
						),
					),
				authenticateWebAuthnPasskey: () =>
					Effect.fail(
						makePlatformError(
							"unavailable",
							"WebAuthn passkey authentication requires an interactive browser relying-party session.",
						),
					),
				startOAuthFlow: (request) =>
					Effect.gen(function* () {
						yield* validateSafeExternalUrl(request.authorizationUrl);
						return yield* Effect.fail(
							makePlatformError(
								"unavailable",
								"OAuth flow requires an interactive shell callback relay.",
							),
						);
					}),
				scanQrCode: () =>
					Effect.fail(
						makePlatformError(
							"unsupported",
							"Camera QR scanning requires camera hardware permission.",
						),
					),
			}),
		),
	);

	const desktopIpcLayer = Layer.effect(
		DesktopIpcBridge,
		Effect.gen(function* () {
			const eventsPubSub = yield* PubSub.unbounded<DesktopIpcEventMessage>();
			yield* Effect.acquireRelease(Effect.void, () => PubSub.shutdown(eventsPubSub));

			return {
				bridgeVersion: DESKTOP_IPC_BRIDGE_VERSION,
				isAvailable: () => Effect.sync(() => getDesktopBridge() !== undefined),
				validateChannel: validateDesktopIpcChannel,
				invoke: <TResult = unknown>(channel: DesktopIpcInvokeChannel, payload?: unknown) =>
					Effect.gen(function* () {
						yield* validateDesktopIpcChannel(channel, "invoke");
						const bridge = getDesktopBridge();
						if (bridge?.invoke === undefined) {
							return yield* Effect.fail(
								makePlatformError("unavailable", "Desktop Electron IPC bridge is not present.", {
									channel,
								}),
							);
						}
						return yield* Effect.tryPromise({
							try: async () => (await bridge.invoke?.(channel, payload)) as TResult,
							catch: (cause) =>
								makePlatformError("bridge_failed", `Desktop IPC invoke failed for ${channel}.`, {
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
				supportedCarriers: desktopSupportedCarriers,
				titleBarInset: desktopTitleBarInset,
			} satisfies DesktopIpcBridgeService;
		}),
	);

	const mobileBridgeLayer = Layer.effect(
		MobileBridge,
		Effect.gen(function* () {
			const listenersRegisteredRef = yield* Ref.make<boolean>(false);
			const coldStartQueueRef = yield* Ref.make<readonly MobileColdStartEvent[]>([]);
			const eventsPubSub = yield* PubSub.unbounded<MobileColdStartEvent>();
			const drainSem = yield* Semaphore.make(1);
			const inFlightSharedCaptures = new Set<Promise<void>>();
			let disposed = false;
			const nativeListenerHandles: Array<
				CapacitorListenerHandle | Promise<CapacitorListenerHandle>
			> = [];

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

			return {
				isAvailable: () => Effect.sync(() => getBrowserWindow()?.Capacitor?.Plugins !== undefined),
				validateMethod: validateMobileBridgeMethod,
				invoke: <TResult = unknown>(
					plugin: MobilePluginName,
					method: MobileBridgeMethod,
					params?: Readonly<Record<string, unknown>>,
				) =>
					Effect.gen(function* () {
						yield* validateMobileBridgeMethod(method, plugin);
						const pluginObj = getBrowserWindow()?.Capacitor?.Plugins?.[plugin];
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
								makePlatformError(
									"bridge_failed",
									`iOS Capacitor call ${plugin}.${method} failed.`,
									{ channel: method, detail: String(cause) },
								),
						});
					}),
				registerColdStartListeners: () =>
					Effect.gen(function* () {
						const alreadyRegistered = yield* Ref.getAndSet(listenersRegisteredRef, true);
						if (alreadyRegistered) return;
						const plugins = getBrowserWindow()?.Capacitor?.Plugins;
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
								if (eventName !== "sharedCapture") return;
								const currentPlugins = getBrowserWindow()?.Capacitor?.Plugins;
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
										const plugins = getBrowserWindow()?.Capacitor?.Plugins;
										const shell = plugins?.HudsonShell;
										const device = plugins?.HudsonDevice;

										if (
											shell !== undefined &&
											typeof shell.takeNotificationActions === "function"
										) {
											const takeActions = shell.takeNotificationActions as () => Promise<unknown>;
											const batch = yield* Effect.tryPromise({
												try: () => takeActions.call(shell),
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

										if (shell !== undefined && typeof shell.takeDeepLink === "function") {
											const takeLink = shell.takeDeepLink as () => Promise<unknown>;
											const deepLinkRaw = yield* Effect.tryPromise({
												try: () => takeLink.call(shell),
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

										const customDrainPlugin =
											shell !== undefined && typeof shell.drainColdStartEvents === "function"
												? shell
												: device !== undefined && typeof device.drainColdStartEvents === "function"
													? device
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
														{
															detail: String(cause),
														},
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
										yield* Ref.update(coldStartQueueRef, (during) => [
											...bufferedBefore,
											...nativeDrained,
											...during,
										]);
										return yield* Effect.failCause(nativeExit.cause);
									}

									const bufferedDuring = yield* Ref.getAndSet(coldStartQueueRef, []);
									return [...bufferedBefore, ...nativeDrained, ...bufferedDuring];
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
				projectNotificationExtension: resolveNotificationServiceExtension,
			} satisfies MobileBridgeService;
		}),
	);

	const webSwLayer = Layer.effect(
		WebServiceWorkerPlatform,
		Effect.gen(function* () {
			const win = getBrowserWindow();
			const initialScheme = detectBrowserColorScheme(
				options.initialViewport?.colorScheme ?? "light",
				win,
			);
			const sw = yield* createWebServiceWorkerPlatform(
				{
					applyThemeColorMeta: (color) => Effect.sync(() => syncDocumentThemeColorMeta(color)),
					triggerReload: () =>
						Effect.sync(() => {
							getBrowserWindow()?.location?.reload?.();
						}),
				},
				initialScheme,
			);
			yield* sw.syncThemeColor(initialScheme);

			yield* Effect.acquireRelease(
				Effect.sync(() => {
					const darkMql = win?.matchMedia?.("(prefers-color-scheme: dark)");
					if (
						darkMql?.addEventListener === undefined ||
						darkMql?.removeEventListener === undefined
					) {
						return undefined;
					}
					const onSchemeChange = () => {
						const nextScheme: ColorScheme = darkMql.matches === true ? "dark" : "light";
						Effect.runSync(sw.syncThemeColor(nextScheme));
					};
					darkMql.addEventListener("change", onSchemeChange);
					return () => darkMql.removeEventListener?.("change", onSchemeChange);
				}),
				(cleanup) =>
					Effect.sync(() => {
						cleanup?.();
					}),
			);

			return sw;
		}),
	);

	return Layer.mergeAll(
		capabilitiesLayer,
		viewportLayer,
		clipboardLayer,
		notificationLayer,
		fileLayer,
		audioLayer,
		systemLinksLayer,
		desktopIpcLayer,
		mobileBridgeLayer,
		webSwLayer,
	);
}

interface RecordedClipboardWrite {
	readonly text: string;
	readonly mode: ClipboardWriteResult["mode"];
	readonly partial: boolean;
	readonly omittedSegments: number;
	readonly notice?: string;
	readonly timestampMs: number;
}

interface RecordedNotificationEvent {
	readonly op: "show" | "withdraw";
	readonly tag: string;
	readonly id?: string;
	readonly title?: string;
	readonly silent?: boolean;
	readonly replaced?: boolean;
	readonly timestampMs: number;
}

interface RecordedIpcCall {
	readonly channel: DesktopIpcInvokeChannel;
	readonly payload: unknown;
	readonly timestampMs: number;
}

interface RecordedMobileCall {
	readonly plugin: MobilePluginName;
	readonly method: MobileBridgeMethod;
	readonly params: Readonly<Record<string, unknown>> | undefined;
	readonly timestampMs: number;
}

interface RecordedSwEvent {
	readonly kind: "deployment" | "share_target" | "push_click" | "theme_color" | "reload" | "cache";
	readonly detail: unknown;
	readonly timestampMs: number;
}

interface RecordedDictationEvent {
	readonly op: "start" | "stop" | "cancel";
	readonly sessionId: string;
	readonly mode: DictationMode;
	readonly reason?: DictationStopReason;
	readonly text?: string;
	readonly timestampMs: number;
}

interface TestPlatformRecorderService {
	readonly clipboardWrites: () => Effect.Effect<readonly RecordedClipboardWrite[]>;
	readonly notifications: () => Effect.Effect<readonly RecordedNotificationEvent[]>;
	readonly badgeUpdates: () => Effect.Effect<readonly number[]>;
	readonly objectUrlStats: () => Effect.Effect<{
		readonly created: number;
		readonly revoked: number;
		readonly active: readonly string[];
	}>;
	readonly viewportTransitions: () => Effect.Effect<readonly HostViewportFacts[]>;
	readonly ipcCalls: () => Effect.Effect<readonly RecordedIpcCall[]>;
	readonly mobileCalls: () => Effect.Effect<readonly RecordedMobileCall[]>;
	readonly swNotices: () => Effect.Effect<readonly RecordedSwEvent[]>;
	readonly haptics: () => Effect.Effect<readonly HapticStyle[]>;
	readonly externalUrls: () => Effect.Effect<readonly string[]>;
	readonly nativeThemes: () => Effect.Effect<readonly NativeTheme[]>;
	readonly quitPreferences: () => Effect.Effect<readonly QuitPreferences[]>;
	readonly globalShortcuts: () => Effect.Effect<readonly (string | null)[]>;
	readonly dictationEvents: () => Effect.Effect<readonly RecordedDictationEvent[]>;
}

export class TestPlatformRecorder extends Context.Service<
	TestPlatformRecorder,
	TestPlatformRecorderService
>()("@hudson/platform/TestPlatformRecorder") {}

interface TestPlatformOptions {
	readonly capabilities?: Partial<PlatformCapabilitiesInfo>;
	readonly initialViewport?: Partial<ViewportMeasurementInput>;
	readonly initialClipboardText?: string;
	readonly supportsClipboardItem?: boolean;
	readonly initialNotificationPermission?: NotificationPermission;
	readonly openFilesResult?: readonly PlatformFileHandle[];
	readonly initialCloudDictationConsent?: boolean;
	readonly dictationFinalText?: string;
	readonly shortcutConflict?: string;
	readonly desktopAvailable?: boolean;
	readonly mobileAvailable?: boolean;
	readonly ipcHandler?: (
		channel: DesktopIpcInvokeChannel,
		payload: unknown,
	) => Effect.Effect<unknown, PlatformError>;
	readonly mobileHandler?: (
		plugin: MobilePluginName,
		method: MobileBridgeMethod,
		params: Readonly<Record<string, unknown>> | undefined,
	) => Effect.Effect<unknown, PlatformError>;
	readonly showDelayMs?: number;
}

const DEFAULT_TEST_CAPABILITIES: PlatformCapabilitiesInfo = {
	kind: "test",
	os: "macos",
	isTouch: false,
	supportsCloseWatcher: true,
	supportsMoveBefore: true,
	supportsCreateImageBitmap: true,
	supportsOffscreenCanvas: true,
	supportsPasskeys: true,
	supportsPush: true,
	supportsLocalDaemon: true,
	supportsGlobalShortcut: true,
	supportsHaptics: true,
};

export function makeTestPlatformLayer(
	options: TestPlatformOptions = {},
): Layer.Layer<PlatformLayerServices | TestPlatformRecorder> {
	const capabilities: PlatformCapabilitiesInfo = {
		...DEFAULT_TEST_CAPABILITIES,
		...options.capabilities,
	};

	const clipboardLog: RecordedClipboardWrite[] = [];
	const notificationLog: RecordedNotificationEvent[] = [];
	const badgeLog: number[] = [];
	const viewportLog: HostViewportFacts[] = [];
	const ipcLog: RecordedIpcCall[] = [];
	const mobileLog: RecordedMobileCall[] = [];
	const swLog: RecordedSwEvent[] = [];
	const hapticLog: HapticStyle[] = [];
	const externalUrlLog: string[] = [];
	const themeLog: NativeTheme[] = [];
	const quitPrefLog: QuitPreferences[] = [];
	const shortcutLog: Array<string | null> = [];
	const dictationLog: RecordedDictationEvent[] = [];
	const activeObjectUrlSet = new Set<string>();
	let createdObjectUrlCount = 0;
	let revokedObjectUrlCount = 0;
	let clipboardBuffer = options.initialClipboardText ?? "";
	let permissionState: NotificationPermission = options.initialNotificationPermission ?? "granted";

	const recorderLayer = Layer.succeed(TestPlatformRecorder, {
		clipboardWrites: () => Effect.sync(() => [...clipboardLog]),
		notifications: () => Effect.sync(() => [...notificationLog]),
		badgeUpdates: () => Effect.sync(() => [...badgeLog]),
		objectUrlStats: () =>
			Effect.sync(() => ({
				created: createdObjectUrlCount,
				revoked: revokedObjectUrlCount,
				active: Array.from(activeObjectUrlSet),
			})),
		viewportTransitions: () => Effect.sync(() => [...viewportLog]),
		ipcCalls: () => Effect.sync(() => [...ipcLog]),
		mobileCalls: () => Effect.sync(() => [...mobileLog]),
		swNotices: () => Effect.sync(() => [...swLog]),
		haptics: () => Effect.sync(() => [...hapticLog]),
		externalUrls: () => Effect.sync(() => [...externalUrlLog]),
		nativeThemes: () => Effect.sync(() => [...themeLog]),
		quitPreferences: () => Effect.sync(() => [...quitPrefLog]),
		globalShortcuts: () => Effect.sync(() => [...shortcutLog]),
		dictationEvents: () => Effect.sync(() => [...dictationLog]),
	});

	const capabilitiesLayer = Layer.succeed(PlatformCapabilities, capabilities);

	const viewportLayer = Layer.effect(
		ViewportPlatform,
		Effect.gen(function* () {
			const initial = computeViewportFacts({
				...DEFAULT_VIEWPORT_INPUT,
				...options.initialViewport,
			});
			viewportLog.push(initial);
			const factsRef = yield* SubscriptionRef.make<HostViewportFacts>(initial);

			const update = (patch: Partial<ViewportMeasurementInput>): Effect.Effect<HostViewportFacts> =>
				SubscriptionRef.modify(factsRef, (prev) => {
					const next = computeViewportFacts(
						{
							widthPx: patch.widthPx ?? prev.widthPx,
							heightPx: patch.heightPx ?? prev.heightPx,
							coarsePointer: patch.coarsePointer ?? prev.coarsePointer,
							mainWidthPx: patch.mainWidthPx ?? prev.mainWidthPx,
							keyboardInsetPx: patch.keyboardInsetPx ?? prev.keyboardInsetPx,
							safeAreaInsets: patch.safeAreaInsets ?? prev.safeAreaInsets,
							colorScheme: patch.colorScheme ?? prev.colorScheme,
							reducedMotion: patch.reducedMotion ?? prev.reducedMotion,
							fontScale: patch.fontScale ?? prev.fontScale,
							visible: patch.visible ?? prev.visible,
							focused: patch.focused ?? prev.focused,
						},
						prev,
					);
					viewportLog.push(next);
					return [next, next] as const;
				});

			return {
				facts: factsRef,
				current: SubscriptionRef.get(factsRef),
				changes: SubscriptionRef.changes(factsRef),
				update,
			} satisfies ViewportPlatformService;
		}),
	);

	const clipboardLayer = Layer.effect(
		ClipboardPlatform,
		Effect.sync(
			(): ClipboardPlatformService => ({
				writeText: (text) =>
					Effect.gen(function* () {
						const timestampMs = yield* Clock.currentTimeMillis;
						clipboardBuffer = text;
						clipboardLog.push({
							text,
							mode: "sync_text",
							partial: false,
							omittedSegments: 0,
							timestampMs,
						});
						return {
							bytesWritten: utf8Encoder.encode(text).byteLength,
							mode: "sync_text" as const,
							partial: false,
							omittedSegments: 0,
						};
					}),
				writeAsyncText: (promiseOrFactory) =>
					Effect.gen(function* () {
						const raw = yield* Effect.tryPromise({
							try: () =>
								typeof promiseOrFactory === "function" ? promiseOrFactory() : promiseOrFactory,
							catch: (cause) =>
								makePlatformError("clipboard_failed", "Async clipboard text source failed.", {
									detail: String(cause),
								}),
						});
						const normalized = normalizeAsyncClipboardSource(raw);
						const timestampMs = yield* Clock.currentTimeMillis;
						const mode =
							options.supportsClipboardItem !== false
								? ("clipboard_item" as const)
								: ("fallback_text" as const);
						clipboardBuffer = normalized.text;
						clipboardLog.push({
							text: normalized.text,
							mode,
							partial: normalized.partial,
							omittedSegments: normalized.omittedSegments,
							...(normalized.notice !== undefined ? { notice: normalized.notice } : {}),
							timestampMs,
						});
						return {
							bytesWritten: utf8Encoder.encode(normalized.text).byteLength,
							mode,
							partial: normalized.partial,
							omittedSegments: normalized.omittedSegments,
							...(normalized.notice !== undefined ? { notice: normalized.notice } : {}),
						};
					}),
				readText: () => Effect.sync(() => clipboardBuffer),
			}),
		),
	);

	const notificationLayer = Layer.effect(
		NotificationPlatform,
		createSerializedNotificationPlatform({
			permission: () => Effect.sync(() => permissionState),
			requestPermission: () =>
				Effect.sync(() => {
					if (permissionState === "default") {
						permissionState = "granted";
					}
					return permissionState;
				}),
			showNative: (request: PlatformNotificationRequest, resolvedSilent, replacing) =>
				Effect.gen(function* () {
					if (options.showDelayMs !== undefined && options.showDelayMs > 0) {
						yield* Effect.sleep(options.showDelayMs);
					}
					const timestampMs = yield* Clock.currentTimeMillis;
					notificationLog.push({
						op: "show",
						tag: request.tag,
						id: request.id,
						title: request.title,
						silent: resolvedSilent,
						replaced: replacing,
						timestampMs,
					});
				}),
			withdrawNative: (tag) =>
				Effect.gen(function* () {
					const timestampMs = yield* Clock.currentTimeMillis;
					notificationLog.push({
						op: "withdraw",
						tag,
						timestampMs,
					});
				}),
			publishBadge: (count) =>
				Effect.sync(() => {
					badgeLog.push(count);
				}),
		}),
	);

	const fileLayer = Layer.effect(
		FilePlatform,
		Effect.gen(function* () {
			const ledger = yield* createTrackedObjectUrlLedger({
				create: () =>
					Effect.sync(() => {
						createdObjectUrlCount += 1;
						const url = `blob:hudson-test/${createdObjectUrlCount}`;
						activeObjectUrlSet.add(url);
						return url;
					}),
				revoke: (url) =>
					Effect.sync(() => {
						if (activeObjectUrlSet.delete(url)) {
							revokedObjectUrlCount += 1;
						}
					}),
			});

			return {
				openFiles: () => Effect.sync(() => [...(options.openFilesResult ?? [])]),
				saveFile: (request) =>
					Effect.gen(function* () {
						const safeName = request.name.trim();
						if (safeName.length === 0) {
							return yield* Effect.fail(
								makePlatformError("storage_failed", "Save filename must be non-empty."),
							);
						}
						return {
							saved: true,
							cancelled: false,
							name: safeName,
							bytesWritten: request.bytes.byteLength,
							path: `/test-exports/${safeName}`,
						} satisfies SaveFileResult;
					}),
				extractFromTransfer: (transfer) => Effect.sync(() => extractTransferItems(transfer)),
				readChunks: (source, chunkSizeBytes) => readBinaryChunks(source, chunkSizeBytes),
				sha256Hex: (source) => computeSourceSha256Hex(source),
				...ledger,
			} satisfies FilePlatformService;
		}),
	);

	const audioLayer = Layer.effect(
		AudioDictationPlatform,
		createAudioDictationPlatform(
			{
				onStart: (session) =>
					Effect.gen(function* () {
						const timestampMs = yield* Clock.currentTimeMillis;
						dictationLog.push({
							op: "start",
							sessionId: session.sessionId,
							mode: session.mode,
							timestampMs,
						});
					}),
				onStop: (session, partialTranscript, reason) =>
					Effect.gen(function* () {
						const timestampMs = yield* Clock.currentTimeMillis;
						const text =
							partialTranscript.length > 0 ? partialTranscript : (options.dictationFinalText ?? "");
						dictationLog.push({
							op: "stop",
							sessionId: session.sessionId,
							mode: session.mode,
							reason,
							text,
							timestampMs,
						});
						return text;
					}),
				onCancel: (session) =>
					Effect.gen(function* () {
						const timestampMs = yield* Clock.currentTimeMillis;
						dictationLog.push({
							op: "cancel",
							sessionId: session.sessionId,
							mode: session.mode,
							reason: "cancelled",
							timestampMs,
						});
					}),
			},
			options.initialCloudDictationConsent ?? false,
		),
	);

	const systemLinksLayer = Layer.effect(
		SystemLinksPlatform,
		Effect.sync(
			(): SystemLinksPlatformService => ({
				openExternalUrl: (rawUrl) =>
					Effect.gen(function* () {
						const normalizedUrl = yield* validateSafeExternalUrl(rawUrl);
						externalUrlLog.push(normalizedUrl);
						return { opened: true, normalizedUrl };
					}),
				setNativeTheme: (theme) =>
					Effect.sync(() => {
						themeLog.push(theme);
					}),
				setQuitPreferences: (prefs) =>
					Effect.sync(() => {
						quitPrefLog.push(prefs);
					}),
				setGlobalQuickComposerShortcut: (shortcut) =>
					Effect.sync((): GlobalShortcutResult => {
						shortcutLog.push(shortcut);
						if (shortcut !== null && options.shortcutConflict !== undefined) {
							return {
								shortcut,
								registered: false,
								conflict: options.shortcutConflict,
							};
						}
						return { shortcut, registered: true };
					}),
				triggerHaptic: (style) =>
					Effect.sync(() => {
						if (!capabilities.supportsHaptics) return false;
						hapticLog.push(style);
						return true;
					}),
				registerWebAuthnPasskey: (request) =>
					Effect.sync(() => ({
						credentialId: `cred_${request.rpId}_${request.userName}`,
						attestationObject: new Uint8Array([1, 2, 3, 4]),
						clientDataJson: utf8Encoder.encode(JSON.stringify({ rpId: request.rpId })),
						...(request.requestPrf === true ? { prfOutput: new Uint8Array(32).fill(7) } : {}),
					})),
				authenticateWebAuthnPasskey: (request) =>
					Effect.sync(() => ({
						credentialId: request.allowCredentialIds?.[0] ?? `cred_${request.rpId}`,
						authenticatorData: new Uint8Array([5, 6, 7, 8]),
						clientDataJson: utf8Encoder.encode(JSON.stringify({ rpId: request.rpId })),
						signature: new Uint8Array([9, 10, 11, 12]),
						...(request.prfSalt !== undefined ? { prfOutput: new Uint8Array(32).fill(9) } : {}),
					})),
				startOAuthFlow: (request) =>
					Effect.gen(function* () {
						yield* validateSafeExternalUrl(request.authorizationUrl);
						return {
							callbackUrl: `${request.redirectUri}?code=test_code&state=${encodeURIComponent(request.state)}`,
							shared: false,
						};
					}),
				scanQrCode: () =>
					Effect.sync(() => ({
						value: "hudson://pair?code=TESTCODE",
						cancelled: false,
					})),
			}),
		),
	);

	const desktopIpcLayer = Layer.effect(
		DesktopIpcBridge,
		Effect.gen(function* () {
			const eventsPubSub = yield* PubSub.unbounded<DesktopIpcEventMessage>();
			yield* Effect.acquireRelease(Effect.void, () => PubSub.shutdown(eventsPubSub));

			return {
				bridgeVersion: DESKTOP_IPC_BRIDGE_VERSION,
				isAvailable: () => Effect.sync(() => options.desktopAvailable !== false),
				validateChannel: validateDesktopIpcChannel,
				invoke: <TResult = unknown>(channel: DesktopIpcInvokeChannel, payload?: unknown) =>
					Effect.gen(function* () {
						yield* validateDesktopIpcChannel(channel, "invoke");
						if (options.desktopAvailable === false) {
							return yield* Effect.fail(
								makePlatformError("unavailable", "Desktop IPC bridge disabled in test layer.", {
									channel,
								}),
							);
						}
						const timestampMs = yield* Clock.currentTimeMillis;
						ipcLog.push({ channel, payload, timestampMs });
						if (options.ipcHandler !== undefined) {
							return (yield* options.ipcHandler(channel, payload)) as TResult;
						}
						return { ok: true, channel } as TResult;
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
				supportedCarriers: desktopSupportedCarriers,
				titleBarInset: desktopTitleBarInset,
			} satisfies DesktopIpcBridgeService;
		}),
	);

	const mobileBridgeLayer = Layer.effect(
		MobileBridge,
		Effect.gen(function* () {
			const listenersRegisteredRef = yield* Ref.make<boolean>(false);
			const coldStartQueueRef = yield* Ref.make<readonly MobileColdStartEvent[]>([]);
			const eventsPubSub = yield* PubSub.unbounded<MobileColdStartEvent>();
			yield* Effect.acquireRelease(Effect.void, () => PubSub.shutdown(eventsPubSub));

			return {
				isAvailable: () => Effect.sync(() => options.mobileAvailable !== false),
				validateMethod: validateMobileBridgeMethod,
				invoke: <TResult = unknown>(
					plugin: MobilePluginName,
					method: MobileBridgeMethod,
					params?: Readonly<Record<string, unknown>>,
				) =>
					Effect.gen(function* () {
						yield* validateMobileBridgeMethod(method, plugin);
						if (options.mobileAvailable === false) {
							return yield* Effect.fail(
								makePlatformError("unavailable", "Mobile bridge disabled in test layer.", {
									channel: method,
								}),
							);
						}
						const timestampMs = yield* Clock.currentTimeMillis;
						mobileLog.push({ plugin, method, params, timestampMs });
						if (options.mobileHandler !== undefined) {
							return (yield* options.mobileHandler(plugin, method, params)) as TResult;
						}
						return { ok: true, plugin, method } as TResult;
					}),
				registerColdStartListeners: () => Ref.set(listenersRegisteredRef, true),
				areColdStartListenersRegistered: () => Ref.get(listenersRegisteredRef),
				drainColdStartEvents: () =>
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
						return yield* Ref.getAndSet(coldStartQueueRef, []);
					}),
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
				projectNotificationExtension: resolveNotificationServiceExtension,
			} satisfies MobileBridgeService;
		}),
	);

	const webSwLayer = Layer.effect(
		WebServiceWorkerPlatform,
		createWebServiceWorkerPlatform(
			{
				applyThemeColorMeta: (color: WebThemeColor) =>
					Effect.gen(function* () {
						const timestampMs = yield* Clock.currentTimeMillis;
						swLog.push({ kind: "theme_color", detail: color, timestampMs });
					}),
				triggerReload: () =>
					Effect.gen(function* () {
						const timestampMs = yield* Clock.currentTimeMillis;
						swLog.push({ kind: "reload", detail: true, timestampMs });
					}),
				onShareTarget: (result: ShareTargetResult) =>
					Effect.gen(function* () {
						const timestampMs = yield* Clock.currentTimeMillis;
						swLog.push({ kind: "share_target", detail: result, timestampMs });
					}),
				onPushClick: (decision: WebPushClickDecision) =>
					Effect.gen(function* () {
						const timestampMs = yield* Clock.currentTimeMillis;
						swLog.push({ kind: "push_click", detail: decision, timestampMs });
					}),
				onDeploymentState: (state: DeploymentNoticeState) =>
					Effect.gen(function* () {
						const timestampMs = yield* Clock.currentTimeMillis;
						swLog.push({ kind: "deployment", detail: state, timestampMs });
					}),
				onShellCacheActivated: (plan: ShellCacheActivationPlan) =>
					Effect.gen(function* () {
						const timestampMs = yield* Clock.currentTimeMillis;
						swLog.push({ kind: "cache", detail: plan, timestampMs });
					}),
			},
			options.initialViewport?.colorScheme ?? "light",
		),
	);

	return Layer.mergeAll(
		recorderLayer,
		capabilitiesLayer,
		viewportLayer,
		clipboardLayer,
		notificationLayer,
		fileLayer,
		audioLayer,
		systemLinksLayer,
		desktopIpcLayer,
		mobileBridgeLayer,
		webSwLayer,
	);
}
