import type { PlatformError } from "@hudson/platform";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { CapacitorPluginsContainer } from "./ios-bridge.ts";

interface MobileDictationState {
	readonly active: boolean;
	readonly partialText: string;
	readonly finalText: string;
	readonly cancelled: boolean;
	readonly engine: "native_on_device" | "web_speech" | "unavailable";
	readonly error?: string | undefined;
}

export interface MobileDictationController {
	readonly getState: () => Effect.Effect<MobileDictationState>;
	readonly start: (locale?: string) => Effect.Effect<void, PlatformError>;
	readonly stop: () => Effect.Effect<string>;
	readonly cancel: () => Effect.Effect<void>;
	readonly handleDragMove: (dx: number, dy: number) => Effect.Effect<boolean>;
	readonly dispose: () => Effect.Effect<void>;
}

interface SpeechRecLike {
	continuous: boolean;
	interimResults: boolean;
	lang: string;
	onresult:
		| ((ev: {
				resultIndex: number;
				results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
		  }) => void)
		| null;
	onerror: ((ev: { error: string }) => void) | null;
	onend: (() => void) | null;
	start(): void;
	stop(): void;
}

const SLIDE_CANCEL_THRESHOLD_PX = 56;

function resolveSpeechRecognitionCtor(): (new () => SpeechRecLike) | null {
	const candidate = globalThis.window as
		| (Window & {
				readonly SpeechRecognition?: unknown;
				readonly webkitSpeechRecognition?: unknown;
		  })
		| undefined;
	if (!candidate) return null;
	const ctor = candidate.SpeechRecognition ?? candidate.webkitSpeechRecognition;
	return typeof ctor === "function" ? (ctor as new () => SpeechRecLike) : null;
}

export function createMobileDictationController(options: {
	readonly plugins?: CapacitorPluginsContainer | undefined;
	readonly onTranscript?: ((text: string, isFinal: boolean) => void) | undefined;
	readonly onStateChange?: ((state: MobileDictationState) => void) | undefined;
}): Effect.Effect<MobileDictationController> {
	return Effect.gen(function* () {
		const stateRef = yield* Ref.make<MobileDictationState>({
			active: false,
			partialText: "",
			finalText: "",
			cancelled: false,
			engine: "unavailable",
		});
		let webSpeech: SpeechRecLike | null = null;
		let listenerHandle: { remove?: () => Promise<void> | void } | null = null;

		const publish = (updater: (prev: MobileDictationState) => MobileDictationState) =>
			Effect.gen(function* () {
				const next = yield* Ref.updateAndGet(stateRef, updater);
				options.onStateChange?.(next);
				return next;
			});

		const resolveShell = () => {
			const win =
				typeof globalThis.window !== "undefined"
					? (globalThis.window as {
							readonly Capacitor?: { readonly Plugins?: CapacitorPluginsContainer };
						})
					: undefined;
			return options.plugins?.HudsonShell ?? win?.Capacitor?.Plugins?.HudsonShell;
		};

		const stopNative = Effect.promise(async () => {
			const shell = resolveShell() as
				| { readonly stopDictation?: () => Promise<unknown> }
				| undefined;
			if (typeof shell?.stopDictation === "function") {
				await shell.stopDictation().catch(() => undefined);
			}
			if (listenerHandle?.remove) {
				await Promise.resolve(listenerHandle.remove()).catch(() => undefined);
				listenerHandle = null;
			}
		});

		const start: MobileDictationController["start"] = (locale) =>
			Effect.gen(function* () {
				const shell = resolveShell() as
					| {
							readonly startDictation?: (args: {
								readonly locale?: string;
								readonly onDeviceOnly: boolean;
							}) => Promise<unknown>;
							readonly addListener?: (
								eventName: string,
								cb: (payload: unknown) => void,
							) =>
								| { remove?: () => Promise<void> | void }
								| Promise<{ remove?: () => Promise<void> | void }>;
					  }
					| undefined;

				if (typeof shell?.startDictation === "function") {
					if (typeof shell.addListener === "function" && listenerHandle === null) {
						const handle = shell.addListener("dictationResult", (payload) => {
							if (typeof payload !== "object" || payload === null) return;
							const rec = payload as {
								readonly text?: unknown;
								readonly transcript?: unknown;
								readonly isFinal?: unknown;
								readonly error?: unknown;
							};
							if (typeof rec.error === "string") {
								Effect.runFork(
									publish((prev) => ({ ...prev, active: false, error: rec.error as string })),
								);
								return;
							}
							const text =
								typeof rec.text === "string"
									? rec.text
									: typeof rec.transcript === "string"
										? rec.transcript
										: null;
							if (text !== null) {
								const isFinal = rec.isFinal === true;
								Effect.runFork(
									publish((prev) =>
										prev.cancelled
											? prev
											: {
													...prev,
													partialText: isFinal ? "" : text,
													finalText: isFinal ? text : prev.finalText,
													active: !isFinal,
												},
									),
								);
								options.onTranscript?.(text, isFinal);
							}
						});
						listenerHandle = yield* Effect.promise(() => Promise.resolve(handle));
					}
					yield* publish(() => ({
						active: true,
						partialText: "",
						finalText: "",
						cancelled: false,
						engine: "native_on_device",
					}));
					yield* Effect.promise(
						() =>
							shell.startDictation?.({
								...(locale !== undefined ? { locale } : {}),
								onDeviceOnly: true,
							}) ?? Promise.resolve(),
					);
					return;
				}

				const Ctor = resolveSpeechRecognitionCtor();
				if (!Ctor) {
					yield* publish(() => ({
						active: false,
						partialText: "",
						finalText: "",
						cancelled: false,
						engine: "unavailable",
						error: "On-device speech recognition is unavailable.",
					}));
					return;
				}
				const rec = new Ctor();
				rec.continuous = true;
				rec.interimResults = true;
				if (locale) rec.lang = locale;
				rec.onresult = (ev) => {
					let text = "";
					let isFinal = false;
					for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
						const item = ev.results[i];
						if (!item) continue;
						text += item[0].transcript;
						if (item.isFinal) isFinal = true;
					}
					Effect.runFork(
						publish((prev) =>
							prev.cancelled
								? prev
								: {
										...prev,
										partialText: isFinal ? "" : text,
										finalText: isFinal ? text : prev.finalText,
									},
						),
					);
					options.onTranscript?.(text, isFinal);
				};
				rec.onerror = (ev) => {
					Effect.runFork(publish((prev) => ({ ...prev, active: false, error: ev.error })));
				};
				rec.onend = () => {
					Effect.runFork(publish((prev) => ({ ...prev, active: false })));
				};
				webSpeech = rec;
				yield* publish(() => ({
					active: true,
					partialText: "",
					finalText: "",
					cancelled: false,
					engine: "web_speech",
				}));
				rec.start();
			});

		const stop: MobileDictationController["stop"] = () =>
			Effect.gen(function* () {
				yield* stopNative;
				if (webSpeech) {
					try {
						webSpeech.stop();
					} catch {}
					webSpeech = null;
				}
				const cur = yield* publish((prev) => ({ ...prev, active: false }));
				return cur.cancelled ? "" : cur.finalText || cur.partialText;
			});

		const cancel: MobileDictationController["cancel"] = () =>
			Effect.gen(function* () {
				yield* publish((prev) => ({
					...prev,
					active: false,
					cancelled: true,
					partialText: "",
					finalText: "",
				}));
				yield* stopNative;
				if (webSpeech) {
					try {
						webSpeech.stop();
					} catch {}
					webSpeech = null;
				}
			});

		const handleDragMove: MobileDictationController["handleDragMove"] = (dx, dy) =>
			Effect.gen(function* () {
				if (dx < -SLIDE_CANCEL_THRESHOLD_PX || dy < -SLIDE_CANCEL_THRESHOLD_PX) {
					yield* cancel();
					return true;
				}
				return false;
			});

		return {
			getState: () => Ref.get(stateRef),
			start,
			stop,
			cancel,
			handleDragMove,
			dispose: () => cancel(),
		};
	});
}
