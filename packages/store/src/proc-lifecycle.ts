import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

interface ProcessStartInfo {
	readonly pid: number;
	readonly ppid: number;
	readonly pgid: number;
	readonly startSignature: string;
	readonly command: string;
	readonly uniqueId?: bigint;
	readonly isZombieOrExiting: boolean;
}

const PROC_PGRP_ONLY = 2;
const PROC_PIDT_SHORTBSDINFO = 13;
const PROC_PIDUNIQIDENTIFIERINFO = 17;
const SZOMB = 5;
const PROC_FLAG_INEXIT = 4;

const EVFILT_PROC = -5;
const EV_ADD = 0x0001;
const EV_ONESHOT = 0x0010;
const NOTE_EXIT = 0x80000000;

const P_PID = 1;
const WNOHANG = 0x01;
const WEXITED = 0x04;
const WNOWAIT = 0x20;
const CLD_STOPPED = 5;

const SYS_PIDFD_OPEN = process.arch === "arm64" || process.arch === "x64" ? 434 : -1;

const openDarwinSymbols = () =>
	dlopen("libSystem.B.dylib", {
		proc_pidinfo: {
			args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
			returns: FFIType.i32,
		},
		proc_listpids: {
			args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32],
			returns: FFIType.i32,
		},
		kqueue: { args: [], returns: FFIType.i32 },
		kevent: {
			args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr],
			returns: FFIType.i32,
		},
		waitid: {
			args: [FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.i32],
			returns: FFIType.i32,
		},
		close: { args: [FFIType.i32], returns: FFIType.i32 },
	}).symbols;

const openLinuxSymbols = (libName: string) =>
	dlopen(libName, {
		waitid: {
			args: [FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.i32],
			returns: FFIType.i32,
		},
		syscall: { args: [FFIType.i64, FFIType.i32, FFIType.u32], returns: FFIType.i32 },
		poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
		close: { args: [FFIType.i32], returns: FFIType.i32 },
	}).symbols;

type DarwinProcLib = ReturnType<typeof openDarwinSymbols>;
type LinuxProcLib = ReturnType<typeof openLinuxSymbols>;

let cachedDarwin: DarwinProcLib | null | undefined;
let cachedLinux: LinuxProcLib | null | undefined;

function getDarwinLib(): DarwinProcLib | null {
	if (process.platform !== "darwin") return null;
	if (cachedDarwin !== undefined) return cachedDarwin;
	try {
		cachedDarwin = openDarwinSymbols();
	} catch {
		cachedDarwin = null;
	}
	return cachedDarwin;
}

function getLinuxLib(): LinuxProcLib | null {
	if (process.platform !== "linux") return null;
	if (cachedLinux !== undefined) return cachedLinux;
	for (const libName of ["libc.so.6", "libc.so", "libc.musl-x86_64.so.1"]) {
		try {
			cachedLinux = openLinuxSymbols(libName);
			return cachedLinux;
		} catch {}
	}
	cachedLinux = null;
	return null;
}

function readDarwinUniqueId(lib: DarwinProcLib, pid: number): bigint | undefined {
	const buf = new Uint8Array(56);
	const ret = lib.proc_pidinfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 0n, ptr(buf), 56);
	if (ret < 32) return undefined;
	return new DataView(buf.buffer).getBigUint64(16, true);
}

function readDarwinProcessInfo(pid: number): ProcessStartInfo | null {
	const lib = getDarwinLib();
	if (!lib) return null;
	const uniqueBefore = readDarwinUniqueId(lib, pid);
	if (uniqueBefore === undefined || uniqueBefore === 0n) return null;
	const shortBuf = new Uint8Array(64);
	const ret = lib.proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0n, ptr(shortBuf), 64);
	if (ret < 36) return null;
	const uniqueAfter = readDarwinUniqueId(lib, pid);
	if (uniqueAfter !== uniqueBefore) return null;
	const dv = new DataView(shortBuf.buffer);
	const actualPid = dv.getUint32(0, true);
	const ppid = dv.getUint32(4, true);
	const pgid = dv.getUint32(8, true);
	const status = dv.getUint32(12, true);
	const commBytes = shortBuf.subarray(16, 32);
	const nul = commBytes.indexOf(0);
	const command = new TextDecoder("utf-8").decode(
		nul >= 0 ? commBytes.subarray(0, nul) : commBytes,
	);
	const flags = dv.getUint32(32, true);
	const isZombieOrExiting = status === SZOMB || (flags & PROC_FLAG_INEXIT) !== 0;
	return {
		pid: actualPid,
		ppid,
		pgid,
		startSignature: uniqueBefore.toString(10),
		command,
		uniqueId: uniqueBefore,
		isZombieOrExiting,
	};
}

function readLinuxProcessInfo(pid: number): ProcessStartInfo | null {
	try {
		const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
		const openParen = statText.indexOf("(");
		const closeParen = statText.lastIndexOf(")");
		if (openParen < 0 || closeParen <= openParen) return null;
		const command = statText.slice(openParen + 1, closeParen);
		const fields = statText
			.slice(closeParen + 1)
			.trim()
			.split(/\s+/u);
		const state = fields[0] ?? "";
		const ppid = Number(fields[1]);
		const pgid = Number(fields[2]);
		const startField = fields[19];
		if (!startField || !/^\d+$/u.test(startField) || !Number.isSafeInteger(pgid)) return null;
		return {
			pid,
			ppid: Number.isSafeInteger(ppid) ? ppid : 0,
			pgid,
			startSignature: startField,
			command,
			isZombieOrExiting: state === "Z" || state === "X",
		};
	} catch {
		return null;
	}
}

export function readProcessStartInfoSync(pid: number): ProcessStartInfo | null {
	if (!Number.isSafeInteger(pid) || pid <= 1) return null;
	if (process.platform === "darwin") return readDarwinProcessInfo(pid);
	if (process.platform === "linux") return readLinuxProcessInfo(pid);
	return null;
}

function listProcessGroupPidsSync(pgid: number): readonly number[] {
	if (!Number.isSafeInteger(pgid) || pgid <= 1) return [];
	if (process.platform === "darwin") {
		const lib = getDarwinLib();
		if (!lib) return [];
		let cap = 64;
		for (let attempt = 0; attempt < 4; attempt++) {
			const buf = new Int32Array(cap);
			const bytes = lib.proc_listpids(PROC_PGRP_ONLY, pgid >>> 0, ptr(buf), buf.byteLength);
			if (bytes <= 0) return [];
			const count = Math.floor(bytes / 4);
			if (count < cap) {
				const out: number[] = [];
				for (let i = 0; i < count; i++) {
					const p = buf[i] ?? 0;
					if (p > 1) out.push(p);
				}
				return out;
			}
			cap *= 2;
		}
		return [];
	}
	if (process.platform === "linux") {
		const out: number[] = [];
		try {
			for (const entry of readdirSync("/proc")) {
				if (!/^\d+$/u.test(entry)) continue;
				const pid = Number(entry);
				const info = readLinuxProcessInfo(pid);
				if (info && info.pgid === pgid && !info.isZombieOrExiting) {
					out.push(pid);
				}
			}
		} catch {}
		return out;
	}
	return [];
}

export function waitidNoWaitSync(pid: number): "exited" | "alive" | "echild" | "stopped" {
	if (!Number.isSafeInteger(pid) || pid <= 1) return "echild";
	const siginfo = new Uint8Array(128);
	if (process.platform === "darwin") {
		const lib = getDarwinLib();
		if (!lib) return "echild";
		const rc = lib.waitid(P_PID, pid >>> 0, ptr(siginfo), WEXITED | WNOWAIT | WNOHANG);
		if (rc !== 0) return "echild";
		const dv = new DataView(siginfo.buffer);
		const siPid = dv.getInt32(12, true);
		if (siPid === 0) return "alive";
		const siCode = dv.getInt32(8, true);
		if (siCode === CLD_STOPPED) return "stopped";
		return "exited";
	}
	if (process.platform === "linux") {
		const lib = getLinuxLib();
		if (!lib) return "echild";
		const rc = lib.waitid(P_PID, pid >>> 0, ptr(siginfo), WEXITED | WNOWAIT | WNOHANG);
		if (rc !== 0) return "echild";
		const dv = new DataView(siginfo.buffer);
		const siPid = dv.getInt32(16, true);
		if (siPid === 0) return "alive";
		const siCode = dv.getInt32(8, true);
		if (siCode === CLD_STOPPED) return "stopped";
		return "exited";
	}
	return "echild";
}

function pollKqueuePidsOnce(pids: readonly number[], timeoutMs: number): boolean {
	const lib = getDarwinLib();
	if (!lib || pids.length === 0) return false;
	const kq = lib.kqueue();
	if (kq < 0) return false;
	try {
		const changes = new Uint8Array(32 * pids.length);
		const cdv = new DataView(changes.buffer);
		for (let i = 0; i < pids.length; i++) {
			const off = i * 32;
			cdv.setBigUint64(off, BigInt(pids[i] ?? 0), true);
			cdv.setInt16(off + 8, EVFILT_PROC, true);
			cdv.setUint16(off + 10, EV_ADD | EV_ONESHOT, true);
			cdv.setUint32(off + 12, NOTE_EXIT, true);
		}
		const out = new Uint8Array(32);
		const ts = new Uint8Array(16);
		const sec = Math.floor(Math.max(0, timeoutMs) / 1000);
		const nsec = Math.floor((Math.max(0, timeoutMs) % 1000) * 1_000_000);
		const tdv = new DataView(ts.buffer);
		tdv.setBigInt64(0, BigInt(sec), true);
		tdv.setBigInt64(8, BigInt(nsec), true);
		const n = lib.kevent(kq, ptr(changes), pids.length, ptr(out), 1, ptr(ts));
		return n > 0;
	} finally {
		lib.close(kq);
	}
}

export function awaitPidExit(
	pid: number,
	timeoutMs: number,
	expectedStartSignature?: string,
): Effect.Effect<boolean> {
	if (!Number.isSafeInteger(pid) || pid <= 1) return Effect.succeed(true);
	if (process.platform === "darwin") {
		const lib = getDarwinLib();
		if (lib) {
			return Effect.gen(function* () {
				const kq = lib.kqueue();
				if (kq < 0) return true;
				try {
					const ev = new Uint8Array(32);
					const dv = new DataView(ev.buffer);
					dv.setBigUint64(0, BigInt(pid), true);
					dv.setInt16(8, EVFILT_PROC, true);
					dv.setUint16(10, EV_ADD | EV_ONESHOT, true);
					dv.setUint32(12, NOTE_EXIT, true);
					const reg = lib.kevent(kq, ptr(ev), 1, 0 as never, 0, 0 as never);
					if (reg < 0) {
						return true;
					}
					const out = new Uint8Array(32);
					const zeroTs = new Uint8Array(16);
					const clock = yield* Clock.Clock;
					const deadline = clock.currentTimeMillisUnsafe() + Math.max(0, timeoutMs);
					for (;;) {
						const info = readDarwinProcessInfo(pid);
						if (!info || info.isZombieOrExiting) return true;
						if (expectedStartSignature && info.startSignature !== expectedStartSignature) {
							return true;
						}
						const ready = lib.kevent(kq, 0 as never, 0, ptr(out), 1, ptr(zeroTs));
						if (ready > 0) return true;
						const remaining = deadline - clock.currentTimeMillisUnsafe();
						if (remaining <= 0) return false;
						yield* clock.sleep(Duration.millis(Math.min(15, remaining)));
					}
				} finally {
					lib.close(kq);
				}
			});
		}
	}
	if (process.platform === "linux") {
		const lib = getLinuxLib();
		if (lib && SYS_PIDFD_OPEN > 0) {
			return Effect.gen(function* () {
				const pidfd = lib.syscall(SYS_PIDFD_OPEN, pid, 0);
				if (pidfd < 0) {
					const info = readLinuxProcessInfo(pid);
					return !info || info.isZombieOrExiting;
				}
				try {
					const pollFd = new Uint8Array(8);
					const pdv = new DataView(pollFd.buffer);
					pdv.setInt32(0, pidfd, true);
					pdv.setInt16(4, 0x0001, true);
					const clock = yield* Clock.Clock;
					const deadline = clock.currentTimeMillisUnsafe() + Math.max(0, timeoutMs);
					for (;;) {
						const info = readLinuxProcessInfo(pid);
						if (!info || info.isZombieOrExiting) return true;
						if (expectedStartSignature && info.startSignature !== expectedStartSignature) {
							return true;
						}
						if (lib.poll(ptr(pollFd), 1n as never, 0) > 0) return true;
						const remaining = deadline - clock.currentTimeMillisUnsafe();
						if (remaining <= 0) return false;
						yield* clock.sleep(Duration.millis(Math.min(15, remaining)));
					}
				} finally {
					lib.close(pidfd);
				}
			});
		}
	}
	return Effect.sync(() => {
		const info = readProcessStartInfoSync(pid);
		return !info || info.isZombieOrExiting;
	});
}

export function killGroupUntilEmptySync(
	pgid: number,
	options?: { readonly leaderPid?: number; readonly maxPasses?: number },
): boolean {
	if (!Number.isSafeInteger(pgid) || pgid <= 1) return false;
	let anyExisted = false;
	if (options?.leaderPid !== undefined && options.leaderPid > 1) {
		// invariant(06 §3.3): inspect leader with waitid(WNOWAIT) before killing the group so a zombie leader pins its PGID against reuse until teardown finishes.
		const st = waitidNoWaitSync(options.leaderPid);
		if (st === "alive" || st === "stopped") anyExisted = true;
	}
	const maxPasses = options?.maxPasses ?? 16;
	for (let pass = 0; pass < maxPasses; pass++) {
		const pids = listProcessGroupPidsSync(pgid);
		const alive: number[] = [];
		for (const pid of pids) {
			const info = readProcessStartInfoSync(pid);
			if (info && info.pgid === pgid && !info.isZombieOrExiting) {
				alive.push(pid);
			}
		}
		if (alive.length === 0) return anyExisted;
		anyExisted = true;
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {}
		for (const pid of alive) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		if (process.platform === "darwin") {
			pollKqueuePidsOnce(alive, 20);
		}
	}
	return anyExisted;
}
