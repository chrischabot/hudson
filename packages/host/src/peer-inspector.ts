import { dlopen, FFIType, ptr } from "bun:ffi";

export interface PeerUidInspector {
	readonly inspectPeerUid: (fd: number | undefined) => number | null;
}

let cachedNativePeerInspector: PeerUidInspector | undefined;

export function createPeerInspector(): PeerUidInspector {
	if (cachedNativePeerInspector !== undefined) {
		return cachedNativePeerInspector;
	}
	if (process.platform === "darwin") {
		const libc = dlopen("libSystem.B.dylib", {
			getpeereid: {
				args: [FFIType.i32, FFIType.ptr, FFIType.ptr],
				returns: FFIType.i32,
			},
		});
		cachedNativePeerInspector = {
			inspectPeerUid: (fd) => {
				if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return null;
				const euid = new Uint32Array(1);
				const egid = new Uint32Array(1);
				const rc = libc.symbols.getpeereid(fd, ptr(euid), ptr(egid));
				return rc === 0 ? (euid[0] ?? null) : null;
			},
		};
		return cachedNativePeerInspector;
	}
	if (process.platform === "linux") {
		const libc = dlopen("libc.so.6", {
			getsockopt: {
				args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
				returns: FFIType.i32,
			},
		});
		// external(linux-ucred): SOL_SOCKET = 1, SO_PEERCRED = 17, struct ucred { pid_t pid; uid_t uid; gid_t gid; } places uid at index 1.
		cachedNativePeerInspector = {
			inspectPeerUid: (fd) => {
				if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return null;
				const ucred = new Uint32Array(3);
				const optlen = new Uint32Array([12]);
				const rc = libc.symbols.getsockopt(fd, 1, 17, ptr(ucred), ptr(optlen));
				return rc === 0 && optlen[0] === 12 ? (ucred[1] ?? null) : null;
			},
		};
		return cachedNativePeerInspector;
	}
	cachedNativePeerInspector = {
		inspectPeerUid: () => null,
	};
	return cachedNativePeerInspector;
}
