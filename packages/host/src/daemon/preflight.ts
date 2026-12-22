import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, constants, lstatSync, readFileSync } from "node:fs";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { atomicPublishSync, openPrivateFileSync, readProcessIdentitySync } from "@hudson/store/fs";
import { type AcquiredFileLock, acquireFileLock } from "@hudson/store/lock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { DaemonPreflightError, HostStoreError } from "../errors.ts";
import { ensureHostLayoutSync, type HostLayout } from "../layout.ts";
import { MIN_RECOMMENDED_FD_LIMIT } from "./constants.ts";

export interface DaemonDiscoveryRecord {
	readonly schemaVersion: 1;
	readonly pid: number;
	readonly bootId: string;
	readonly processStart: string;
	readonly hostId: string;
	readonly daemonInstanceId: string;
	readonly epoch: string;
	readonly token: string;
	readonly ownerToken?: string;
	readonly version: string;
	readonly daemonSock: string;
	readonly ownerSock: string;
	readonly runnerSock: string;
	readonly startedAtMs: number;
	readonly sspWebSocket?: string;
	readonly sspWebSocketOwner?: string;
	readonly lanAddresses?: readonly string[];
	readonly trial?: { readonly trialId: string; readonly phase: "prepared" };
}

export interface PreflightResult {
	readonly layout: HostLayout;
	readonly lock: AcquiredFileLock;
	readonly warnings: readonly string[];
}

export interface PreflightOptions {
	readonly homePath: string;
	readonly allowRoot?: boolean;
	readonly fdLimit?: number;
	readonly locale?: string;
}

const TARGET_SOFT_NOFILE = 65_536n;

function raiseSoftNofileLimit(): number | undefined {
	const rlimitResource =
		process.platform === "darwin" ? 8 : process.platform === "linux" ? 7 : null;
	if (rlimitResource === null) return undefined;
	const libPath = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
	const lib = dlopen(libPath, {
		getrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
		setrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
	});
	try {
		const buf = new BigUint64Array(2);
		if (lib.symbols.getrlimit(rlimitResource, ptr(buf)) !== 0) return undefined;
		let soft = buf[0] ?? 0n;
		const hard = buf[1] ?? 0n;
		for (const candidate of [TARGET_SOFT_NOFILE, 10_240n, 4_096n]) {
			const capped = hard > 0n && hard < candidate ? hard : candidate;
			if (soft >= capped) break;
			const next = new BigUint64Array([capped, hard]);
			if (lib.symbols.setrlimit(rlimitResource, ptr(next)) === 0) {
				soft = capped;
				break;
			}
		}
		return Number(soft);
	} catch {
		return undefined;
	} finally {
		lib.close();
	}
}

export function acquireDaemonPreflight(
	options: PreflightOptions,
): Effect.Effect<PreflightResult, DaemonPreflightError, Scope.Scope> {
	return Effect.gen(function* () {
		const uid = process.getuid?.();
		if (uid === 0 && options.allowRoot !== true) {
			return yield* Effect.fail(
				new DaemonPreflightError({
					code: "root_forbidden",
					exitCode: processExitCodes.usage,
					message: "Refusing to start Hudson host daemon as root without container override",
				}),
			);
		}

		const locale = options.locale ?? process.env.LC_ALL ?? process.env.LANG ?? "C.UTF-8";
		if (locale.length > 0 && !/utf-?8|c\.utf8|posix/iu.test(locale)) {
			return yield* Effect.fail(
				new DaemonPreflightError({
					code: "bad_locale",
					exitCode: processExitCodes.usage,
					message: `Non-UTF-8 locale detected: ${locale}`,
				}),
			);
		}

		const warnings: string[] = [];
		const effectiveFdLimit = options.fdLimit ?? raiseSoftNofileLimit();
		if (effectiveFdLimit !== undefined && effectiveFdLimit < MIN_RECOMMENDED_FD_LIMIT) {
			warnings.push(
				`Low file descriptor limit (${effectiveFdLimit} < ${MIN_RECOMMENDED_FD_LIMIT})`,
			);
		}

		const ensured = yield* Effect.try({
			try: () => ensureHostLayoutSync(options.homePath),
			catch: (error) =>
				new DaemonPreflightError({
					code: "unsafe_path",
					exitCode: processExitCodes.cannotWrite,
					message: `Host home path failed private directory check: ${error instanceof Error ? error.message : String(error)}`,
					cause: error,
				}),
		});

		const lock = yield* acquireFileLock(ensured.layout.daemonLock, "exclusive").pipe(
			Effect.mapError((error) =>
				error._tag === "LockHeldError"
					? new DaemonPreflightError({
							code: "already_running",
							exitCode: processExitCodes.threadLocked,
							message: `Another daemon holds ${ensured.layout.daemonLock}`,
							cause: error,
						})
					: new DaemonPreflightError({
							code: "lock_failed",
							exitCode: processExitCodes.storageFailure,
							message: `Failed acquiring daemon.lock: ${error.message}`,
							cause: error,
						}),
			),
		);

		return { layout: ensured.layout, lock, warnings };
	});
}

export function publishDiscoveryRecord(
	layout: HostLayout,
	record: DaemonDiscoveryRecord,
): Effect.Effect<void, HostStoreError> {
	return Effect.try({
		try: () => {
			atomicPublishSync(layout.daemonJson, `${JSON.stringify(record, null, 2)}\n`, layout.home);
		},
		catch: (error) =>
			new HostStoreError({
				code: "io",
				message: `Failed publishing daemon.json: ${error instanceof Error ? error.message : String(error)}`,
				cause: error,
			}),
	});
}

export function checkLiveDiscovery(
	layout: HostLayout,
	options?: {
		readonly verifyProcessIdentity?: (pid: number) => {
			readonly alive: boolean;
			readonly bootId?: string;
			readonly processStart?: string;
		};
	},
):
	| { readonly live: true; readonly record: DaemonDiscoveryRecord }
	| { readonly live: false; readonly reason: string } {
	const stat = lstatSync(layout.daemonJson, { throwIfNoEntry: false });
	if (!stat?.isFile()) {
		return { live: false, reason: "missing_discovery" };
	}
	let record: DaemonDiscoveryRecord;
	try {
		const fd = openPrivateFileSync(layout.daemonJson, constants.O_RDONLY, layout.home);
		try {
			record = JSON.parse(readFileSync(fd, "utf8")) as DaemonDiscoveryRecord;
		} finally {
			closeSync(fd);
		}
	} catch {
		return { live: false, reason: "unreadable_discovery" };
	}

	const sockStat = lstatSync(record.daemonSock, { throwIfNoEntry: false });
	if (!sockStat?.isSocket()) {
		return { live: false, reason: "missing_socket" };
	}

	if (options?.verifyProcessIdentity) {
		const obs = options.verifyProcessIdentity(record.pid);
		if (!obs.alive || obs.bootId !== record.bootId || obs.processStart !== record.processStart) {
			return { live: false, reason: "stale_pid" };
		}
		return { live: true, record };
	}

	try {
		process.kill(record.pid, 0);
		const ident = readProcessIdentitySync(record.pid);
		if (ident.bootId !== record.bootId || ident.processStart !== record.processStart) {
			return { live: false, reason: "reused_pid" };
		}
		return { live: true, record };
	} catch {
		return { live: false, reason: "process_dead" };
	}
}
