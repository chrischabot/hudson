import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { lstatSync } from "node:fs";
import { PrivatePathError } from "./errors.ts";

const LOCAL_SYSTEM_SID = "S-1-5-18";

interface Win32AceEntry {
	readonly type: "allow" | "deny" | "other";
	readonly sid: string;
	readonly mask: number;
}

interface Win32SecurityDescriptorInfo {
	readonly ownerSid: string;
	readonly daclPresent: boolean;
	readonly daclNull: boolean;
	readonly aces: readonly Win32AceEntry[];
}

export function evaluateWin32DaclEntries(
	descriptor: Win32SecurityDescriptorInfo,
	currentUserSid: string,
	targetPath: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
	const allowedSids = new Set([currentUserSid, LOCAL_SYSTEM_SID]);
	if (!allowedSids.has(descriptor.ownerSid)) {
		return {
			ok: false,
			reason: `Unexpected owner SID ${descriptor.ownerSid} on ${targetPath}; expected ${currentUserSid}`,
		};
	}
	if (!descriptor.daclPresent || descriptor.daclNull) {
		return {
			ok: false,
			reason: `Null or missing DACL rejected on ${targetPath}`,
		};
	}
	for (const ace of descriptor.aces) {
		if (ace.type === "allow" && !allowedSids.has(ace.sid)) {
			return {
				ok: false,
				reason: `Disallowed ACE SID ${ace.sid} on ${targetPath}`,
			};
		}
	}
	return { ok: true };
}

interface Win32SecurityApi {
	readonly inspectPathSecurity: (path: string) => {
		readonly descriptor: Win32SecurityDescriptorInfo;
		readonly currentUserSid: string;
	};
}

let cachedWin32Security: Win32SecurityApi | undefined;

function toUtf16NullTerminated(text: string): Uint8Array {
	const buf = new Uint8Array((text.length + 1) * 2);
	const view = new DataView(buf.buffer);
	for (let i = 0; i < text.length; i++) {
		view.setUint16(i * 2, text.charCodeAt(i), true);
	}
	return buf;
}

function readWideCString(pointerVal: number | bigint): string {
	if (!pointerVal) return "";
	const bytes: number[] = [];
	const p = Number(pointerVal);
	for (let i = 0; i < 512; i++) {
		const ch = read.u16(p as never, i * 2);
		if (ch === 0) break;
		bytes.push(ch);
	}
	return String.fromCharCode(...bytes);
}

function loadWin32SecurityApi(): Win32SecurityApi {
	if (cachedWin32Security !== undefined) return cachedWin32Security;
	const advapi = dlopen("advapi32.dll", {
		GetNamedSecurityInfoW: {
			args: [
				FFIType.ptr,
				FFIType.i32,
				FFIType.u32,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
			],
			returns: FFIType.u32,
		},
		GetAclInformation: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.i32],
			returns: FFIType.i32,
		},
		GetAce: {
			args: [FFIType.ptr, FFIType.u32, FFIType.ptr],
			returns: FFIType.i32,
		},
		ConvertSidToStringSidW: {
			args: [FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		OpenProcessToken: {
			args: [FFIType.ptr, FFIType.u32, FFIType.ptr],
			returns: FFIType.i32,
		},
		GetTokenInformation: {
			args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
			returns: FFIType.i32,
		},
	});
	const kernel = dlopen("kernel32.dll", {
		GetCurrentProcess: { args: [], returns: FFIType.ptr },
		CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
		LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
	});

	const sidToString = (sidPtr: number | bigint): string => {
		if (!sidPtr) return "";
		const outPtr = new BigUint64Array(1);
		const ok = advapi.symbols.ConvertSidToStringSidW(sidPtr as never, ptr(outPtr));
		if (!ok || !outPtr[0]) return "";
		try {
			return readWideCString(outPtr[0]);
		} finally {
			kernel.symbols.LocalFree(Number(outPtr[0]) as never);
		}
	};

	const readCurrentUserSid = (): string => {
		const tokenPtr = new BigUint64Array(1);
		const proc = kernel.symbols.GetCurrentProcess();
		const opened = advapi.symbols.OpenProcessToken(proc, 0x0008, ptr(tokenPtr));
		if (!opened || !tokenPtr[0]) {
			throw new Error("OpenProcessToken failed");
		}
		try {
			const buf = new Uint8Array(512);
			const retLen = new Uint32Array(1);
			const ok = advapi.symbols.GetTokenInformation(
				Number(tokenPtr[0]) as never,
				1,
				ptr(buf),
				buf.byteLength,
				ptr(retLen),
			);
			if (!ok) {
				throw new Error("GetTokenInformation(TokenUser) failed");
			}
			const userSidPtr = new DataView(buf.buffer).getBigUint64(0, true);
			return sidToString(userSidPtr);
		} finally {
			kernel.symbols.CloseHandle(Number(tokenPtr[0]) as never);
		}
	};

	cachedWin32Security = {
		inspectPathSecurity: (targetPath: string) => {
			const pathUtf16 = toUtf16NullTerminated(targetPath);
			const ownerOut = new BigUint64Array(1);
			const daclOut = new BigUint64Array(1);
			const sdOut = new BigUint64Array(1);
			const rc = advapi.symbols.GetNamedSecurityInfoW(
				ptr(pathUtf16),
				1,
				0x00000001 | 0x00000004,
				ptr(ownerOut),
				0 as never,
				ptr(daclOut),
				0 as never,
				ptr(sdOut),
			);
			if (rc !== 0) {
				throw new Error(`GetNamedSecurityInfoW failed with ${rc}`);
			}
			try {
				const ownerSid = sidToString(ownerOut[0] ?? 0n);
				const daclPtr = daclOut[0] ?? 0n;
				const aces: Win32AceEntry[] = [];
				if (daclPtr !== 0n) {
					const aclSizeInfo = new Uint32Array(3);
					const gotInfo = advapi.symbols.GetAclInformation(
						Number(daclPtr) as never,
						ptr(aclSizeInfo),
						aclSizeInfo.byteLength,
						2,
					);
					if (gotInfo) {
						const aceCount = aclSizeInfo[0] ?? 0;
						const aceOut = new BigUint64Array(1);
						for (let i = 0; i < aceCount; i++) {
							if (!advapi.symbols.GetAce(Number(daclPtr) as never, i, ptr(aceOut)) || !aceOut[0]) {
								continue;
							}
							const aceBase = Number(aceOut[0]);
							const aceTypeByte = read.u8(aceBase as never, 0);
							const mask = read.u32(aceBase as never, 4);
							const sid = sidToString(aceBase + 8);
							aces.push({
								type: aceTypeByte === 0 ? "allow" : aceTypeByte === 1 ? "deny" : "other",
								sid,
								mask,
							});
						}
					}
				}
				return {
					currentUserSid: readCurrentUserSid(),
					descriptor: {
						ownerSid,
						daclPresent: daclPtr !== 0n,
						daclNull: daclPtr === 0n,
						aces,
					},
				};
			} finally {
				if (sdOut[0]) {
					kernel.symbols.LocalFree(Number(sdOut[0]) as never);
				}
			}
		},
	};
	return cachedWin32Security;
}

export function auditWin32DaclSync(targetPath: string): void {
	const stat = lstatSync(targetPath, { throwIfNoEntry: false });
	if (stat?.isSymbolicLink()) {
		throw new PrivatePathError({
			path: targetPath,
			code: "symlink",
			message: `Reparse point rejected on ${targetPath}`,
		});
	}
	if (process.platform !== "win32") return;
	let inspected: ReturnType<Win32SecurityApi["inspectPathSecurity"]>;
	try {
		inspected = loadWin32SecurityApi().inspectPathSecurity(targetPath);
	} catch (error) {
		throw new PrivatePathError({
			path: targetPath,
			code: "io",
			message: `Failed to audit Win32 DACL on ${targetPath}: ${error instanceof Error ? error.message : String(error)}`,
			cause: error,
		});
	}
	const verdict = evaluateWin32DaclEntries(
		inspected.descriptor,
		inspected.currentUserSid,
		targetPath,
	);
	if (!verdict.ok) {
		throw new PrivatePathError({
			path: targetPath,
			code: "bad_mode",
			message: verdict.reason,
		});
	}
}
