import type { HostViewportFacts, ShellLayoutPolicyService, WidthClass } from "@hudson/ui-logic";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";

export const ANSI_ALT_SCREEN_ENTER = "\x1b[?1049h";
export const ANSI_ALT_SCREEN_LEAVE = "\x1b[?1049l";
export const ANSI_CURSOR_HIDE = "\x1b[?25l";
export const ANSI_CURSOR_SHOW = "\x1b[?25h";
export const ANSI_BRACKETED_PASTE_ON = "\x1b[?2004h";
export const ANSI_BRACKETED_PASTE_OFF = "\x1b[?2004l";
export const ANSI_MOUSE_DISABLE = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l";
export const ANSI_RESET_STYLES = "\x1b[0m";
export const ANSI_CLEAR_SCREEN = "\x1b[2J\x1b[H";

export const TUI_COMPACT_MAX_COLS = 99;
export const TUI_MEDIUM_MIN_COLS = 100;
export const TUI_WIDE_MIN_COLS = 150;
export const TUI_MIN_COLS = 20;
export const TUI_MIN_ROWS = 6;
export const TUI_DEFAULT_COLS = 120;
export const TUI_DEFAULT_ROWS = 36;

export type TerminalSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

export type TuiTerminalPhase = "inactive" | "active" | "suspended_pty" | "restored";

export interface RawTerminalSize {
	readonly cols: number;
	readonly rows: number;
}

export interface TuiTerminalDimensions {
	readonly cols: number;
	readonly rows: number;
	readonly widthClass: WidthClass;
}

export interface TuiTerminalLifecycleState {
	readonly phase: TuiTerminalPhase;
	readonly rawMode: boolean;
	readonly altScreen: boolean;
	readonly cursorHidden: boolean;
	readonly bracketedPaste: boolean;
	readonly dimensions: TuiTerminalDimensions;
	readonly lastSignal: TerminalSignal | null;
	readonly ptyTakeoverCount: number;
	readonly restoreCount: number;
}

export interface TerminalIoPort {
	readonly isTty: boolean;
	readonly getSize: () => RawTerminalSize;
	readonly setRawMode: (enabled: boolean) => void;
	readonly pauseInput: () => void;
	readonly resumeInput: () => void;
	readonly writeOutput: (data: string) => void;
	readonly awaitReturn: (prompt: string) => Promise<void>;
	readonly onResize: (listener: (cols: number, rows: number) => void) => () => void;
	readonly onSignal: (signal: TerminalSignal, listener: () => void) => () => void;
	readonly onUncaughtException?: (listener: (error: unknown) => void) => () => void;
}

export interface MockTerminalIoPort extends TerminalIoPort {
	readonly writes: readonly string[];
	readonly rawModeHistory: readonly boolean[];
	readonly isRawMode: () => boolean;
	readonly isInputPaused: () => boolean;
	readonly emitResize: (cols: number, rows: number) => void;
	readonly emitSignal: (signal: TerminalSignal) => void;
	readonly emitUncaughtException: (error: unknown) => void;
	readonly activeSignalListeners: () => number;
	readonly activeResizeListeners: () => number;
}

export interface PtyTakeoverHooks {
	readonly onSuspendRenderer?: (() => Effect.Effect<void> | void) | undefined;
	readonly onResumeRenderer?: (() => Effect.Effect<void> | void) | undefined;
}

export interface TuiTerminalLifecycleOptions {
	readonly io?: TerminalIoPort | undefined;
	readonly layoutPolicy?: ShellLayoutPolicyService | undefined;
	readonly initialSize?: RawTerminalSize | undefined;
	readonly useAltScreen?: boolean | undefined;
	readonly useBracketedPaste?: boolean | undefined;
	readonly onSignal?: ((signal: TerminalSignal) => void) | undefined;
}

export interface TuiTerminalLifecycleService {
	readonly state: SubscriptionRef.SubscriptionRef<TuiTerminalLifecycleState>;
	readonly dimensions: SubscriptionRef.SubscriptionRef<TuiTerminalDimensions>;
	readonly current: () => Effect.Effect<TuiTerminalLifecycleState>;
	readonly resize: (cols: number, rows: number) => Effect.Effect<TuiTerminalDimensions>;
	readonly suspendForPty: (hooks?: PtyTakeoverHooks) => Effect.Effect<TuiTerminalLifecycleState>;
	readonly resumeFromPty: (hooks?: PtyTakeoverHooks) => Effect.Effect<TuiTerminalLifecycleState>;
	readonly runWithPtyTakeover: <A, E, R>(
		childEffect: Effect.Effect<A, E, R>,
		hooks?: PtyTakeoverHooks,
	) => Effect.Effect<A, E, R>;
	readonly restore: (signal?: TerminalSignal) => Effect.Effect<TuiTerminalLifecycleState>;
}

export class TuiTerminalLifecycle extends Context.Service<
	TuiTerminalLifecycle,
	TuiTerminalLifecycleService
>()("@hudson/ui-tui/TuiTerminalLifecycle") {}

export function normalizeTerminalSize(size: RawTerminalSize): TuiTerminalDimensions {
	const cols = Number.isFinite(size.cols) ? Math.max(1, Math.floor(size.cols)) : TUI_DEFAULT_COLS;
	const rows = Number.isFinite(size.rows) ? Math.max(1, Math.floor(size.rows)) : TUI_DEFAULT_ROWS;
	return {
		cols,
		rows,
		widthClass: resolveTuiWidthClass(cols),
	};
}

export function resolveTuiWidthClass(cols: number): WidthClass {
	if (!Number.isFinite(cols) || cols < TUI_MEDIUM_MIN_COLS) return "compact";
	if (cols < TUI_WIDE_MIN_COLS) return "medium";
	return "wide";
}

export function terminalDimensionsToViewportFacts(size: RawTerminalSize): HostViewportFacts {
	const dims = normalizeTerminalSize(size);
	let viewportWidthPx: number;
	if (dims.cols < TUI_MEDIUM_MIN_COLS) {
		viewportWidthPx = Math.min(767, Math.max(320, Math.round(dims.cols * 7.5)));
	} else if (dims.cols < TUI_WIDE_MIN_COLS) {
		const ratio = (dims.cols - TUI_MEDIUM_MIN_COLS) / (TUI_WIDE_MIN_COLS - TUI_MEDIUM_MIN_COLS);
		viewportWidthPx = 768 + Math.floor(ratio * (1279 - 768));
	} else {
		viewportWidthPx = 1280 + (dims.cols - TUI_WIDE_MIN_COLS) * 9;
	}
	const viewportHeightPx = Math.max(120, Math.round(dims.rows * 18));
	return {
		viewportWidthPx,
		viewportHeightPx,
		mainWidthPx: 0,
		coarsePointer: false,
		safeAreaTopPx: 0,
		safeAreaBottomPx: 0,
		safeAreaLeftPx: 0,
		safeAreaRightPx: 0,
		keyboardInsetPx: 0,
		reducedMotion: false,
	};
}

export function createProcessTerminalIoPort(): TerminalIoPort {
	const stdout = process.stdout;
	const stdin = process.stdin;
	const isTty = Boolean(stdin.isTTY && stdout.isTTY);
	return {
		isTty,
		getSize: () => ({
			cols:
				typeof stdout.columns === "number" && stdout.columns > 0
					? stdout.columns
					: TUI_DEFAULT_COLS,
			rows: typeof stdout.rows === "number" && stdout.rows > 0 ? stdout.rows : TUI_DEFAULT_ROWS,
		}),
		setRawMode: (enabled) => {
			if (stdin.isTTY && typeof stdin.setRawMode === "function") {
				stdin.setRawMode(enabled);
			}
		},
		pauseInput: () => {
			if (typeof stdin.pause === "function") {
				stdin.pause();
			}
		},
		resumeInput: () => {
			if (typeof stdin.resume === "function") {
				stdin.resume();
			}
		},
		writeOutput: (data) => {
			stdout.write(data);
		},
		awaitReturn: (prompt) =>
			new Promise<void>((resolve) => {
				stdout.write(prompt);
				const onData = (chunk: Buffer | string) => {
					if (!/[\r\n]/u.test(chunk.toString())) return;
					stdin.off("data", onData);
					stdin.pause();
					resolve();
				};
				stdin.on("data", onData);
				stdin.resume();
			}),
		onResize: (listener) => {
			const handler = () => {
				const cols =
					typeof stdout.columns === "number" && stdout.columns > 0
						? stdout.columns
						: TUI_DEFAULT_COLS;
				const rows =
					typeof stdout.rows === "number" && stdout.rows > 0 ? stdout.rows : TUI_DEFAULT_ROWS;
				listener(cols, rows);
			};
			process.on("SIGWINCH", handler);
			stdout.on("resize", handler);
			return () => {
				process.off("SIGWINCH", handler);
				stdout.off("resize", handler);
			};
		},
		onSignal: (signal, listener) => {
			process.on(signal, listener);
			return () => {
				process.off(signal, listener);
			};
		},
		onUncaughtException: (listener) => {
			process.on("uncaughtException", listener);
			return () => {
				process.off("uncaughtException", listener);
			};
		},
	};
}

export function createMockTerminalIoPort(initial?: {
	readonly cols?: number | undefined;
	readonly rows?: number | undefined;
	readonly isTty?: boolean | undefined;
}): MockTerminalIoPort {
	let cols = initial?.cols ?? TUI_DEFAULT_COLS;
	let rows = initial?.rows ?? TUI_DEFAULT_ROWS;
	let rawMode = false;
	let inputPaused = false;
	const writes: string[] = [];
	const rawModeHistory: boolean[] = [];
	const resizeListeners = new Set<(c: number, r: number) => void>();
	const signalListeners = new Map<TerminalSignal, Set<() => void>>([
		["SIGINT", new Set()],
		["SIGTERM", new Set()],
		["SIGHUP", new Set()],
	]);
	const crashListeners = new Set<(error: unknown) => void>();

	return {
		isTty: initial?.isTty ?? true,
		writes,
		rawModeHistory,
		isRawMode: () => rawMode,
		isInputPaused: () => inputPaused,
		getSize: () => ({ cols, rows }),
		setRawMode: (enabled) => {
			rawMode = enabled;
			rawModeHistory.push(enabled);
		},
		pauseInput: () => {
			inputPaused = true;
		},
		resumeInput: () => {
			inputPaused = false;
		},
		writeOutput: (data) => {
			writes.push(data);
		},
		awaitReturn: (prompt) => {
			writes.push(prompt);
			return Promise.resolve();
		},
		onResize: (listener) => {
			resizeListeners.add(listener);
			return () => {
				resizeListeners.delete(listener);
			};
		},
		onSignal: (signal, listener) => {
			const bucket = signalListeners.get(signal);
			bucket?.add(listener);
			return () => {
				bucket?.delete(listener);
			};
		},
		onUncaughtException: (listener) => {
			crashListeners.add(listener);
			return () => {
				crashListeners.delete(listener);
			};
		},
		emitResize: (nextCols, nextRows) => {
			cols = nextCols;
			rows = nextRows;
			for (const listener of Array.from(resizeListeners)) {
				listener(nextCols, nextRows);
			}
		},
		emitSignal: (signal) => {
			const bucket = signalListeners.get(signal);
			if (!bucket) return;
			for (const listener of Array.from(bucket)) {
				listener();
			}
		},
		emitUncaughtException: (error) => {
			for (const listener of Array.from(crashListeners)) {
				listener(error);
			}
		},
		activeSignalListeners: () => {
			let total = 0;
			for (const set of signalListeners.values()) total += set.size;
			return total;
		},
		activeResizeListeners: () => resizeListeners.size,
	};
}

function invokeHook(hook: (() => Effect.Effect<void> | void) | undefined): Effect.Effect<void> {
	if (!hook) return Effect.void;
	const result = hook();
	return Effect.isEffect(result) ? result : Effect.void;
}

export function createTuiTerminalLifecycle(
	options?: TuiTerminalLifecycleOptions,
): Effect.Effect<TuiTerminalLifecycleService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const io = options?.io ?? createProcessTerminalIoPort();
		const layoutPolicy = options?.layoutPolicy;
		const useAltScreen = options?.useAltScreen ?? true;
		const useBracketedPaste = options?.useBracketedPaste ?? true;
		const initialDims = normalizeTerminalSize(options?.initialSize ?? io.getSize());

		const dimensionsRef = yield* SubscriptionRef.make<TuiTerminalDimensions>(initialDims);
		const stateRef = yield* SubscriptionRef.make<TuiTerminalLifecycleState>({
			phase: "inactive",
			rawMode: false,
			altScreen: false,
			cursorHidden: false,
			bracketedPaste: false,
			dimensions: initialDims,
			lastSignal: null,
			ptyTakeoverCount: 0,
			restoreCount: 0,
		});
		let liveState: TuiTerminalLifecycleState = yield* SubscriptionRef.get(stateRef);
		const unsubscribers: Array<() => void> = [];

		const commitSyncState = (next: TuiTerminalLifecycleState): TuiTerminalLifecycleState => {
			liveState = next;
			return next;
		};

		const enterTerminalModesSync = (dims: TuiTerminalDimensions): TuiTerminalLifecycleState => {
			let seq = "";
			if (useAltScreen) seq += ANSI_ALT_SCREEN_ENTER;
			seq += ANSI_CURSOR_HIDE;
			if (useBracketedPaste) seq += ANSI_BRACKETED_PASTE_ON;
			if (io.isTty) {
				io.writeOutput(seq);
				io.setRawMode(true);
				io.resumeInput();
			}
			return commitSyncState({
				...liveState,
				phase: "active",
				rawMode: io.isTty,
				altScreen: io.isTty && useAltScreen,
				cursorHidden: io.isTty,
				bracketedPaste: io.isTty && useBracketedPaste,
				dimensions: dims,
			});
		};

		const leaveTerminalModesSync = (
			targetPhase: "suspended_pty" | "restored",
			signal?: TerminalSignal,
		): TuiTerminalLifecycleState => {
			// invariant(BP05-5.2): terminal restoration must be idempotent and synchronous so SIGINT/SIGTERM/crash always restores raw mode, cursor, bracketed paste, mouse reporting, and alt screen
			const needsCleanup =
				liveState.rawMode ||
				liveState.altScreen ||
				liveState.cursorHidden ||
				liveState.bracketedPaste;
			if (needsCleanup && io.isTty) {
				let seq = ANSI_MOUSE_DISABLE;
				if (liveState.bracketedPaste) seq += ANSI_BRACKETED_PASTE_OFF;
				if (liveState.cursorHidden) seq += ANSI_CURSOR_SHOW;
				seq += ANSI_RESET_STYLES;
				if (liveState.altScreen) seq += ANSI_ALT_SCREEN_LEAVE;
				io.writeOutput(seq);
				if (liveState.rawMode) {
					io.setRawMode(false);
				}
			}
			if (targetPhase === "suspended_pty" && io.isTty) {
				io.pauseInput();
			}
			return commitSyncState({
				...liveState,
				phase: targetPhase,
				rawMode: false,
				altScreen: false,
				cursorHidden: false,
				bracketedPaste: false,
				lastSignal: signal ?? liveState.lastSignal,
				ptyTakeoverCount:
					targetPhase === "suspended_pty"
						? liveState.ptyTakeoverCount + 1
						: liveState.ptyTakeoverCount,
				restoreCount:
					targetPhase === "restored" && needsCleanup
						? liveState.restoreCount + 1
						: liveState.restoreCount,
			});
		};

		const syncStateEffect = (
			next: TuiTerminalLifecycleState,
		): Effect.Effect<TuiTerminalLifecycleState> =>
			Effect.gen(function* () {
				yield* SubscriptionRef.set(dimensionsRef, next.dimensions);
				yield* SubscriptionRef.set(stateRef, next);
				return next;
			});

		const applyResize = (cols: number, rows: number): Effect.Effect<TuiTerminalDimensions> =>
			Effect.gen(function* () {
				const dims = normalizeTerminalSize({ cols, rows });
				const next = commitSyncState({ ...liveState, dimensions: dims });
				yield* syncStateEffect(next);
				if (layoutPolicy) {
					yield* layoutPolicy.updateViewport(terminalDimensionsToViewportFacts(dims));
				}
				return dims;
			});

		const syncLayoutNow = (dims: TuiTerminalDimensions): Effect.Effect<void> =>
			layoutPolicy
				? layoutPolicy.updateViewport(terminalDimensionsToViewportFacts(dims)).pipe(Effect.asVoid)
				: Effect.void;

		yield* Effect.acquireRelease(
			Effect.gen(function* () {
				const activeState = enterTerminalModesSync(initialDims);
				yield* syncStateEffect(activeState);
				yield* syncLayoutNow(initialDims);

				unsubscribers.push(
					io.onResize((cols, rows) => {
						const dims = normalizeTerminalSize({ cols, rows });
						const next = commitSyncState({ ...liveState, dimensions: dims });
						Effect.runSync(
							Effect.gen(function* () {
								yield* syncStateEffect(next);
								yield* syncLayoutNow(dims);
							}),
						);
					}),
				);

				const signals: readonly TerminalSignal[] = ["SIGINT", "SIGTERM", "SIGHUP"];
				for (const sig of signals) {
					unsubscribers.push(
						io.onSignal(sig, () => {
							if (sig === "SIGINT" && liveState.phase === "suspended_pty") return;
							const restored = leaveTerminalModesSync("restored", sig);
							Effect.runSync(syncStateEffect(restored));
							options?.onSignal?.(sig);
						}),
					);
				}

				if (io.onUncaughtException) {
					unsubscribers.push(
						io.onUncaughtException(() => {
							const restored = leaveTerminalModesSync("restored");
							Effect.runSync(syncStateEffect(restored));
						}),
					);
				}

				return true;
			}),
			() =>
				Effect.gen(function* () {
					while (unsubscribers.length > 0) {
						const unsub = unsubscribers.pop();
						unsub?.();
					}
					const restored = leaveTerminalModesSync("restored");
					yield* syncStateEffect(restored);
				}),
		);

		const suspendForPty = (hooks?: PtyTakeoverHooks): Effect.Effect<TuiTerminalLifecycleState> =>
			Effect.gen(function* () {
				yield* invokeHook(hooks?.onSuspendRenderer);
				const suspended = leaveTerminalModesSync("suspended_pty");
				return yield* syncStateEffect(suspended);
			});

		const resumeFromPty = (hooks?: PtyTakeoverHooks): Effect.Effect<TuiTerminalLifecycleState> =>
			Effect.gen(function* () {
				if (liveState.phase === "restored") {
					return yield* syncStateEffect(liveState);
				}
				const dims = normalizeTerminalSize(io.getSize());
				const active = enterTerminalModesSync(dims);
				yield* syncStateEffect(active);
				yield* syncLayoutNow(dims);
				yield* invokeHook(hooks?.onResumeRenderer);
				return active;
			});

		const service: TuiTerminalLifecycleService = {
			state: stateRef,
			dimensions: dimensionsRef,
			current: () => SubscriptionRef.get(stateRef),
			resize: applyResize,
			suspendForPty,
			resumeFromPty,
			runWithPtyTakeover: (childEffect, hooks) =>
				Effect.acquireUseRelease(
					suspendForPty(hooks),
					() => childEffect,
					() => resumeFromPty(hooks).pipe(Effect.asVoid),
				),
			restore: (signal) =>
				Effect.gen(function* () {
					const restored = leaveTerminalModesSync("restored", signal);
					return yield* syncStateEffect(restored);
				}),
		};

		return service;
	});
}

export const TuiTerminalLifecycleLive = (options?: TuiTerminalLifecycleOptions) =>
	Layer.effect(TuiTerminalLifecycle, createTuiTerminalLifecycle(options));
