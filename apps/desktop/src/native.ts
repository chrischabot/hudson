import { randomBytes as nodeRandomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { PlatformOs } from "@hudson/platform/capabilities";
import type { DesktopIpcEventChannel, DesktopIpcInvokeChannel } from "@hudson/platform/desktop-ipc";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import * as Effect from "effect/Effect";
import type { DesktopHostBridge } from "./host-bridge.ts";
import type { DesktopIpcHandler } from "./ipc-router.ts";

export interface ElectronNotificationLike {
	show(): void;
	close(): void;
	on(event: string, listener: (...args: never[]) => void): unknown;
}

export interface ElectronMainPorts {
	readonly dialog: {
		showMessageBox?(
			window: unknown,
			options: Record<string, unknown>,
		): Promise<{ readonly response: number }>;
		showOpenDialog(
			window: unknown,
			options: Record<string, unknown>,
		): Promise<{ readonly canceled: boolean; readonly filePaths: readonly string[] }>;
		showSaveDialog(
			window: unknown,
			options: Record<string, unknown>,
		): Promise<{ readonly canceled: boolean; readonly filePath?: string }>;
	};
	readonly shell: {
		openPath(path: string): Promise<string>;
		showItemInFolder(path: string): void;
		openExternal(url: string): Promise<void>;
	};
	readonly notifications: {
		isSupported(): boolean;
		create(options: Record<string, unknown>): ElectronNotificationLike;
	};
	readonly app: {
		readonly isPackaged: boolean;
		setBadgeCount(count: number): boolean;
		getAppPath(): string;
		relaunch(options?: { readonly args?: readonly string[]; readonly execPath?: string }): void;
		quit(): void;
	};
	readonly execPath: string;
	readonly powerSaveBlocker: {
		start(type: "prevent-app-suspension"): number;
		stop(id: number): void;
	};
	readonly nativeTheme: { themeSource: "light" | "dark" | "system" };
	readonly safeStorage: {
		isEncryptionAvailable(): boolean;
		encryptString(plain: string): Uint8Array;
		decryptString(encrypted: Uint8Array): string;
	};
}

export interface DesktopNativeContext {
	readonly os: PlatformOs;
	readonly version: string;
	readonly userData: string;
	readonly host: DesktopHostBridge;
	readonly electron: ElectronMainPorts;
	readonly emit: (
		channel: DesktopIpcEventChannel,
		payload: unknown,
		windowId?: string,
	) => Effect.Effect<void>;
	readonly parentWindow: (windowId: string | undefined) => unknown;
	readonly onWindowClosed: (listener: (windowId: string) => void) => void;
}

export type NativeHandlers = Partial<Record<DesktopIpcInvokeChannel, DesktopIpcHandler>>;

export const fail = (channel: DesktopIpcInvokeChannel, message: string, detail?: string) =>
	Effect.fail(
		makePlatformError("unavailable", message, {
			channel,
			...(detail !== undefined ? { detail } : {}),
		}),
	);

export const attempt = <A>(
	channel: DesktopIpcInvokeChannel,
	run: () => Promise<A>,
	code: PlatformError["code"] = "unavailable",
): Effect.Effect<A, PlatformError> =>
	Effect.tryPromise({
		try: run,
		catch: (error) =>
			makePlatformError(code, error instanceof Error ? error.message : String(error), { channel }),
	});

export function toBytes(value: unknown): Uint8Array {
	if (value instanceof Uint8Array) return value;
	if (Array.isArray(value)) return Uint8Array.from(value as number[]);
	if (typeof value === "string") return new TextEncoder().encode(value);
	if (value !== null && typeof value === "object" && "bytes" in value)
		return toBytes((value as { readonly bytes: unknown }).bytes);
	return new Uint8Array();
}

export function idOf(payload: unknown): string {
	return typeof payload === "string" ? payload : String((payload as { readonly id: string }).id);
}

export function writeFileAtomic(path: string, bytes: Uint8Array, mode = 0o600): void {
	const staged = join(
		dirname(path),
		`.${basename(path)}.${nodeRandomBytes(6).toString("hex")}.tmp`,
	);
	const fd = openSync(staged, "wx", mode);
	try {
		writeSync(fd, bytes);
		fsyncSync(fd);
	} catch (error) {
		closeSync(fd);
		rmSync(staged, { force: true });
		throw error;
	}
	closeSync(fd);
	renameSync(staged, path);
}

export function perRequest() {
	const controllers = new Map<
		string,
		{ readonly windowId: string | undefined; readonly abort: AbortController }
	>();
	return {
		begin(id: string, windowId: string | undefined) {
			controllers.get(id)?.abort.abort();
			const abort = new AbortController();
			controllers.set(id, { windowId, abort });
			return abort.signal;
		},
		end(id: string) {
			controllers.delete(id);
		},
		cancel(id: string) {
			controllers.get(id)?.abort.abort();
			controllers.delete(id);
		},
		cancelWindow(windowId: string) {
			for (const [id, entry] of controllers)
				if (entry.windowId === windowId) {
					entry.abort.abort();
					controllers.delete(id);
				}
		},
	};
}
