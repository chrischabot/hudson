import { dlopen, FFIType, ptr, read } from "bun:ffi";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { ProcessIdentity } from "./errors.ts";
import { StoreError } from "./errors.ts";
import { readProcessIdentitySync } from "./fs.ts";

export interface ExitWatchTarget {
	readonly pid: number;
	readonly bootId?: string | undefined;
	readonly processStart?: string | undefined;
}

export type ExitWatchOutcome = "exited" | "timeout" | "cancelled";

export type ExitWatchArmResult =
	| {
			readonly status: "already_exited";
			readonly reason: "invalid_pid" | "esrch" | "identity_mismatch";
	  }
	| {
			readonly status: "armed";
			readonly pid: number;
			readonly identity: ProcessIdentity;
			readonly wait: (timeoutMs?: number) => Effect.Effect<ExitWatchOutcome, StoreError>;
			readonly waitPromise: (timeoutMs?: number) => Promise<ExitWatchOutcome>;
			readonly close: () => void;
	  };

const ESRCH = 3;
const EINTR = 4;
const EVFILT_PROC = -5;
const EV_ADD = 1;
const EV_ENABLE = 4;
const EV_ONESHOT = 16;
const EVFILT_READ = -1;
const NOTE_EXIT = 0x80000000;
const SYS_PIDFD_OPEN = 434;

interface NativeExitFns {
	readonly platform: "darwin" | "linux";
	readonly openWatch: (pid: number) => { readonly fd: number; readonly errno: number };
	readonly makePipe: () => readonly [number, number];
	readonly writeWake: (fd: number) => void;
	readonly closeFd: (fd: number) => void;
}

let cachedNative: NativeExitFns | undefined;

function readErrno(ptrFn: () => unknown): number {
	const addr = ptrFn();
	if (!addr) return 0;
	return read.i32(addr as Parameters<typeof read.i32>[0]);
}

function loadNativeExitFns(): NativeExitFns {
	if (process.platform === "darwin") {
		const lib = dlopen("libSystem.B.dylib", {
			kqueue: { args: [], returns: FFIType.i32 },
			kevent: {
				args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr],
				returns: FFIType.i32,
			},
			pipe: { args: [FFIType.ptr], returns: FFIType.i32 },
			write: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
			close: { args: [FFIType.i32], returns: FFIType.i32 },
			__error: { args: [], returns: FFIType.ptr },
		});
		return {
			platform: "darwin",
			openWatch: (pid) => {
				const kq = lib.symbols.kqueue();
				if (kq < 0) return { fd: -1, errno: readErrno(lib.symbols.__error) };
				const ev = new ArrayBuffer(32);
				const dv = new DataView(ev);
				dv.setBigUint64(0, BigInt(pid), true);
				dv.setInt16(8, EVFILT_PROC, true);
				dv.setUint16(10, EV_ADD | EV_ENABLE | EV_ONESHOT, true);
				dv.setUint32(12, NOTE_EXIT, true);
				const ts = new ArrayBuffer(16);
				for (;;) {
					const rc = lib.symbols.kevent(
						kq,
						ptr(new Uint8Array(ev)),
						1,
						null,
						0,
						ptr(new Uint8Array(ts)),
					);
					if (rc >= 0) return { fd: kq, errno: 0 };
					const err = readErrno(lib.symbols.__error);
					if (err === EINTR) continue;
					lib.symbols.close(kq);
					return { fd: -1, errno: err };
				}
			},
			makePipe: () => {
				const fds = new Int32Array(2);
				if (lib.symbols.pipe(ptr(fds)) !== 0) {
					throw new StoreError({
						code: "exit_watch_pipe",
						message: `pipe() failed with errno ${readErrno(lib.symbols.__error)}`,
					});
				}
				return [fds[0] ?? -1, fds[1] ?? -1] as const;
			},
			writeWake: (fd) => {
				const byte = new Uint8Array([1]);
				lib.symbols.write(fd, ptr(byte), 1n);
			},
			closeFd: (fd) => {
				if (fd >= 0) lib.symbols.close(fd);
			},
		};
	}

	if (process.platform === "linux") {
		const lib = dlopen("libc.so.6", {
			syscall: { args: [FFIType.i64, FFIType.i32, FFIType.u32], returns: FFIType.i32 },
			pipe: { args: [FFIType.ptr], returns: FFIType.i32 },
			write: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
			close: { args: [FFIType.i32], returns: FFIType.i32 },
			__errno_location: { args: [], returns: FFIType.ptr },
		});
		return {
			platform: "linux",
			openWatch: (pid) => {
				for (;;) {
					const fd = lib.symbols.syscall(BigInt(SYS_PIDFD_OPEN), pid, 0);
					if (fd >= 0) return { fd, errno: 0 };
					const err = readErrno(lib.symbols.__errno_location);
					if (err === EINTR) continue;
					return { fd: -1, errno: err };
				}
			},
			makePipe: () => {
				const fds = new Int32Array(2);
				if (lib.symbols.pipe(ptr(fds)) !== 0) {
					throw new StoreError({
						code: "exit_watch_pipe",
						message: `pipe() failed with errno ${readErrno(lib.symbols.__errno_location)}`,
					});
				}
				return [fds[0] ?? -1, fds[1] ?? -1] as const;
			},
			writeWake: (fd) => {
				const byte = new Uint8Array([1]);
				lib.symbols.write(fd, ptr(byte), 1n);
			},
			closeFd: (fd) => {
				if (fd >= 0) lib.symbols.close(fd);
			},
		};
	}

	throw new StoreError({
		code: "unsupported_platform",
		message: `Kernel ExitWatch is unsupported on ${process.platform}`,
	});
}

function getNativeExitFns(): NativeExitFns {
	cachedNative ??= loadNativeExitFns();
	return cachedNative;
}

const DARWIN_WORKER_CODE = `
import { dlopen, FFIType, ptr, read } from "bun:ffi";
const lib = dlopen("libSystem.B.dylib", {
  kevent: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  __error: { args: [], returns: FFIType.ptr },
});
self.onmessage = (event) => {
  const { kq, wakeReadFd, timeoutMs } = event.data;
  const reg = new ArrayBuffer(32);
  const regDv = new DataView(reg);
  regDv.setBigUint64(0, BigInt(wakeReadFd), true);
  regDv.setInt16(8, ${EVFILT_READ}, true);
  regDv.setUint16(10, ${EV_ADD | EV_ENABLE | EV_ONESHOT}, true);
  const ts0 = new ArrayBuffer(16);
  lib.symbols.kevent(kq, ptr(new Uint8Array(reg)), 1, null, 0, ptr(new Uint8Array(ts0)));
  const out = new ArrayBuffer(32);
  const outDv = new DataView(out);
  const ts = new ArrayBuffer(16);
  const tsDv = new DataView(ts);
  const infinite = timeoutMs === undefined || timeoutMs < 0;
  const deadline = infinite ? 0 : performance.now() + timeoutMs;
  for (;;) {
    let tsPtr = null;
    if (!infinite) {
      const rem = Math.max(0, deadline - performance.now());
      const sec = Math.floor(rem / 1000);
      const nsec = Math.floor((rem - sec * 1000) * 1_000_000);
      tsDv.setBigInt64(0, BigInt(sec), true);
      tsDv.setBigInt64(8, BigInt(nsec), true);
      tsPtr = ptr(new Uint8Array(ts));
    }
    const rc = lib.symbols.kevent(kq, null, 0, ptr(new Uint8Array(out)), 1, tsPtr);
    if (rc > 0) {
      const filter = outDv.getInt16(8, true);
      postMessage({ outcome: filter === ${EVFILT_READ} ? "cancelled" : "exited" });
      return;
    }
    if (rc === 0) {
      postMessage({ outcome: "timeout" });
      return;
    }
    const errPtr = lib.symbols.__error();
    const err = errPtr ? read.i32(errPtr) : 0;
    if (err === ${EINTR}) continue;
    postMessage({ outcome: "exited", errno: err });
    return;
  }
};
`;

const LINUX_WORKER_CODE = `
import { dlopen, FFIType, ptr, read } from "bun:ffi";
const lib = dlopen("libc.so.6", {
  poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
  __errno_location: { args: [], returns: FFIType.ptr },
});
self.onmessage = (event) => {
  const { pidfd, wakeReadFd, timeoutMs } = event.data;
  const buf = new ArrayBuffer(16);
  const dv = new DataView(buf);
  dv.setInt32(0, pidfd, true);
  dv.setInt16(4, 1, true);
  dv.setInt16(6, 0, true);
  dv.setInt32(8, wakeReadFd, true);
  dv.setInt16(12, 1, true);
  dv.setInt16(14, 0, true);
  const infinite = timeoutMs === undefined || timeoutMs < 0;
  const deadline = infinite ? 0 : performance.now() + timeoutMs;
  for (;;) {
    const rem = infinite ? -1 : Math.max(0, Math.ceil(deadline - performance.now()));
    const rc = lib.symbols.poll(ptr(new Uint8Array(buf)), 2n, rem);
    if (rc > 0) {
      const wakeRevents = dv.getInt16(14, true);
      postMessage({ outcome: wakeRevents !== 0 ? "cancelled" : "exited" });
      return;
    }
    if (rc === 0) {
      postMessage({ outcome: "timeout" });
      return;
    }
    const errPtr = lib.symbols.__errno_location();
    const err = errPtr ? read.i32(errPtr) : 0;
    if (err === ${EINTR}) continue;
    postMessage({ outcome: "exited", errno: err });
    return;
  }
};
`;

export function armExitWatchSync(target: ExitWatchTarget): ExitWatchArmResult {
	if (!Number.isSafeInteger(target.pid) || target.pid <= 0) {
		return { status: "already_exited", reason: "invalid_pid" };
	}

	const native = getNativeExitFns();
	const opened = native.openWatch(target.pid);
	if (opened.fd < 0) {
		if (opened.errno === ESRCH) {
			return { status: "already_exited", reason: "esrch" };
		}
		throw new StoreError({
			code: "exit_watch_arm_failed",
			message: `Failed to arm ExitWatch for pid ${target.pid}: errno ${opened.errno}`,
		});
	}

	const watchFd = opened.fd;
	let identity: ProcessIdentity;
	try {
		// invariant(W2-M5/exit-watch): verify bootId and processStart strictly AFTER arming the kernel watch to eliminate pre-exit and PID-reuse races.
		identity = readProcessIdentitySync(target.pid);
	} catch {
		native.closeFd(watchFd);
		return { status: "already_exited", reason: "esrch" };
	}

	if (
		(target.bootId !== undefined && identity.bootId !== target.bootId) ||
		(target.processStart !== undefined && identity.processStart !== target.processStart)
	) {
		native.closeFd(watchFd);
		return { status: "already_exited", reason: "identity_mismatch" };
	}

	let wakeReadFd = -1;
	let wakeWriteFd = -1;
	try {
		[wakeReadFd, wakeWriteFd] = native.makePipe();
	} catch (error) {
		native.closeFd(watchFd);
		throw error;
	}

	let closed = false;
	let activeWait: Promise<ExitWatchOutcome> | undefined;

	const finalizeFds = () => {
		native.closeFd(watchFd);
		native.closeFd(wakeReadFd);
		native.closeFd(wakeWriteFd);
	};

	const close = () => {
		if (closed) return;
		closed = true;
		if (activeWait !== undefined) {
			native.writeWake(wakeWriteFd);
			return;
		}
		finalizeFds();
	};

	const waitPromise = (timeoutMs?: number): Promise<ExitWatchOutcome> => {
		if (closed) return Promise.resolve("cancelled");
		if (activeWait !== undefined) return activeWait;
		const workerCode = native.platform === "darwin" ? DARWIN_WORKER_CODE : LINUX_WORKER_CODE;
		const workerUrl = URL.createObjectURL(
			new Blob([workerCode], { type: "application/javascript" }),
		);
		const worker = new Worker(workerUrl);
		const promise = new Promise<ExitWatchOutcome>((resolve) => {
			let settled = false;
			const finish = (outcome: ExitWatchOutcome) => {
				if (settled) return;
				settled = true;
				activeWait = undefined;
				worker.terminate();
				URL.revokeObjectURL(workerUrl);
				if (closed) finalizeFds();
				resolve(outcome);
			};
			worker.onmessage = (event: MessageEvent<{ readonly outcome: ExitWatchOutcome }>) => {
				finish(event.data.outcome);
			};
			worker.onerror = () => {
				finish("exited");
			};
			worker.postMessage(
				native.platform === "darwin"
					? { kq: watchFd, wakeReadFd, timeoutMs }
					: { pidfd: watchFd, wakeReadFd, timeoutMs },
			);
		});
		activeWait = promise;
		return promise;
	};

	return {
		status: "armed",
		pid: target.pid,
		identity,
		wait: (timeoutMs) =>
			Effect.tryPromise({
				try: () => waitPromise(timeoutMs),
				catch: (cause) =>
					new StoreError({
						code: "exit_watch_wait_failed",
						message: `ExitWatch wait failed for pid ${target.pid}: ${cause instanceof Error ? cause.message : String(cause)}`,
						cause,
					}),
			}),
		waitPromise,
		close,
	};
}

export function acquireExitWatch(
	target: ExitWatchTarget,
): Effect.Effect<ExitWatchArmResult, StoreError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.try({
			try: () => armExitWatchSync(target),
			catch: (cause) =>
				cause instanceof StoreError
					? cause
					: new StoreError({
							code: "exit_watch_arm_failed",
							message: cause instanceof Error ? cause.message : String(cause),
							cause,
						}),
		}),
		(result) =>
			Effect.sync(() => {
				if (result.status === "armed") result.close();
			}),
	);
}
