import { dlopen, FFIType, ptr } from "bun:ffi";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readlinkSync,
	readSync,
	realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { PrivatePathError } from "./errors.ts";

const MAX_SYMLINK_EXPANSIONS = 40;
const O_RDONLY = constants.O_RDONLY ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? (process.platform === "darwin" ? 0x0004 : 0x0800);
const O_NOFOLLOW = constants.O_NOFOLLOW ?? (process.platform === "darwin" ? 0x0100 : 0x20000);
const O_DIRECTORY = constants.O_DIRECTORY ?? (process.platform === "darwin" ? 0x100000 : 0x10000);
const O_CLOEXEC = (constants as Record<string, number | undefined>).O_CLOEXEC ?? 0;
const DENIED_GIT_SEGMENTS = new Set([".git", ".gitmodules", ".lfsconfig"]);

interface PosixSymbols {
	readonly openat: (dirfd: number, path: Uint8Array, flags: number) => number;
	readonly getFdPath?: (fd: number, buf: Uint8Array) => number;
}
let cachedPosix: PosixSymbols | undefined;

const pathErr = (path: string, code: PrivatePathError["code"], message: string, cause?: unknown) =>
	new PrivatePathError({ path, code, message, ...(cause !== undefined ? { cause } : {}) });

function loadPosixSymbols(): PosixSymbols {
	if (cachedPosix !== undefined) return cachedPosix;
	const libs =
		process.platform === "darwin"
			? ["libSystem.B.dylib"]
			: ["libc.so.6", "libc.so", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"];
	let lastError: unknown;
	for (const libName of libs) {
		try {
			if (process.platform === "darwin") {
				const arm64 = process.arch === "arm64";
				const fcntlArgs = arm64
					? [
							FFIType.i32,
							FFIType.i32,
							FFIType.u64,
							FFIType.u64,
							FFIType.u64,
							FFIType.u64,
							FFIType.u64,
							FFIType.u64,
							FFIType.ptr,
						]
					: [FFIType.i32, FFIType.i32, FFIType.ptr];
				const lib = dlopen(libName, {
					openat: { args: [FFIType.i32, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
					// external(darwin-abi): fcntl is variadic; arm64 Darwin passes variadic args on the stack after x0-x7.
					fcntl: { args: fcntlArgs, returns: FFIType.i32 },
					proc_pidfdinfo: {
						args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.i32],
						returns: FFIType.i32,
					},
				});
				cachedPosix = {
					openat: (dirfd, path, flags) => lib.symbols.openat(dirfd, path, flags),
					getFdPath: (fd, buf) => {
						const fn = lib.symbols.fcntl as (...args: number[]) => number;
						const rc = arm64 ? fn(fd, 50, 0, 0, 0, 0, 0, 0, ptr(buf)) : fn(fd, 50, ptr(buf));
						const nul = rc === 0 ? buf.indexOf(0) : -1;
						if (nul > 0) return nul;
						const vinfo = new Uint8Array(1208);
						if (lib.symbols.proc_pidfdinfo(process.pid, fd, 2, ptr(vinfo), 1208) < 1200) return -1;
						const slice = vinfo.subarray(176, 1200);
						const end = slice.indexOf(0);
						const len = end >= 0 ? end : slice.byteLength;
						if (len <= 0) return -1;
						buf.set(slice.subarray(0, len), 0);
						buf[len] = 0;
						return len;
					},
				};
				return cachedPosix;
			}
			const lib = dlopen(libName, {
				openat: { args: [FFIType.i32, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
			});
			cachedPosix = { openat: (dirfd, path, flags) => lib.symbols.openat(dirfd, path, flags) };
			return cachedPosix;
		} catch (error) {
			lastError = error;
		}
	}
	throw pathErr("/", "io", `Failed to load POSIX openat: ${String(lastError)}`);
}

export function isWithinCanonicalRoot(candidate: string, root: string): boolean {
	return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export function checkForbiddenRepoSegment(
	segment: string,
	parentDir: string | undefined,
	options?: { readonly denyDotGit?: boolean; readonly denyDotHudson?: boolean },
): string | undefined {
	const lower = segment.toLowerCase();
	if (segment.includes(":")) return `NTFS alternate data stream path rejected: ${segment}`;
	if (options?.denyDotGit !== false) {
		if (DENIED_GIT_SEGMENTS.has(lower))
			return `Access to Git metadata path "${segment}" is forbidden`;
		if (
			lower === "head" &&
			parentDir !== undefined &&
			lstatSync(join(parentDir, "objects"), { throwIfNoEntry: false })?.isDirectory() === true &&
			lstatSync(join(parentDir, "refs"), { throwIfNoEntry: false })?.isDirectory() === true
		)
			return "Access to bare Git repository HEAD is forbidden";
	}
	if (options?.denyDotHudson === true && lower === ".hudson")
		return `Access to protected path "${segment}" is forbidden`;
	return undefined;
}

function resolveFdKernelPath(fd: number, label: string): string {
	if (process.platform === "darwin") {
		const buf = new Uint8Array(4096);
		const len = loadPosixSymbols().getFdPath?.(fd, buf) ?? -1;
		if (len <= 0)
			throw pathErr(label, "io", `Failed to verify kernel file descriptor path for ${label}`);
		return new TextDecoder("utf-8").decode(buf.subarray(0, len));
	}
	if (process.platform === "linux") {
		let link: string;
		try {
			link = readlinkSync(`/proc/self/fd/${fd}`);
		} catch (error) {
			throw pathErr(label, "io", `Failed to read /proc/self/fd/${fd}`, error);
		}
		if (link.endsWith(" (deleted)"))
			throw pathErr(label, "inode_changed", `File descriptor refers to an unlinked file: ${label}`);
		return link;
	}
	throw pathErr(label, "io", `Kernel descriptor verification unsupported on ${process.platform}`);
}

function verifyFdConfinementSync(
	fd: number,
	canonicalRoot: string,
	options?: {
		readonly requireRegularFile?: boolean;
		readonly requireStrictChild?: boolean;
		readonly targetPath?: string;
	},
): string {
	const label = options?.targetPath ?? canonicalRoot;
	if (options?.requireRegularFile !== false && !fstatSync(fd, { bigint: true }).isFile())
		throw pathErr(label, "not_regular_file", "Symlinks and non-regular files are not permitted");
	const resolvedKernel = resolve(resolveFdKernelPath(fd, label));
	const resolvedRoot = realpathSync(canonicalRoot);
	if (
		!isWithinCanonicalRoot(resolvedKernel, resolvedRoot) ||
		(options?.requireStrictChild !== false && resolvedKernel === resolvedRoot)
	)
		throw pathErr(
			resolvedKernel,
			"symlink",
			`Descriptor path "${resolvedKernel}" escapes root "${resolvedRoot}"`,
		);
	return resolvedKernel;
}

export function openWorkspaceFileNoFollowFd(
	realRoot: string,
	segments: readonly string[],
	writeExisting = false,
	options?: { readonly allowHardLinks?: boolean },
): number {
	if (segments.length === 0) throw pathErr(realRoot, "not_regular_file", "Target path is empty");
	const canonicalRoot = realpathSync(realRoot);
	const posix = loadPosixSymbols();
	const stepDirFlags = O_RDONLY | O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC;
	const leafFileFlags =
		(writeExisting ? constants.O_WRONLY : O_RDONLY) | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
	let curFd = openSync(canonicalRoot, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
	let verifiedParentPath: string | undefined;
	try {
		if (!fstatSync(curFd).isDirectory())
			throw pathErr(canonicalRoot, "not_directory", "Workspace root is not a directory");
		for (let i = 0; i < segments.length; i++) {
			const seg = segments[i];
			if (!seg || seg === "." || seg === ".." || /[\0/\\]/u.test(seg))
				throw pathErr(join(canonicalRoot, ...segments), "io", "Invalid asset path");
			const isLeaf = i === segments.length - 1;
			if (isLeaf && options?.allowHardLinks) {
				verifiedParentPath = verifyFdConfinementSync(curFd, canonicalRoot, {
					requireRegularFile: false,
					requireStrictChild: i > 0,
					targetPath: join(canonicalRoot, ...segments.slice(0, i)),
				});
			}
			const nextFd = posix.openat(
				curFd,
				Buffer.from(`${seg}\0`, "utf8"),
				isLeaf ? leafFileFlags : stepDirFlags,
			);
			closeSync(curFd);
			curFd = -1;
			if (nextFd < 0)
				throw pathErr(
					join(canonicalRoot, ...segments.slice(0, i + 1)),
					"symlink",
					"Symlinks and non-regular files are not permitted",
				);
			curFd = nextFd;
		}
		const targetLabel = join(canonicalRoot, ...segments);
		const st = fstatSync(curFd, { bigint: true });
		if (options?.allowHardLinks && st.nlink > 1n && verifiedParentPath !== undefined) {
			const leafEntry = join(verifiedParentPath, segments[segments.length - 1] as string);
			const lst = lstatSync(leafEntry, { bigint: true });
			if (lst.isSymbolicLink() || !lst.isFile() || lst.dev !== st.dev || lst.ino !== st.ino)
				throw pathErr(targetLabel, "inode_changed", `File changed while opening ${targetLabel}`);
			try {
				const kPath = resolveFdKernelPath(curFd, targetLabel);
				const parts = kPath.split(/[\\/]/u).filter(Boolean);
				for (let j = 0; j < parts.length; j++) {
					const denied = checkForbiddenRepoSegment(
						parts[j] as string,
						j > 0 ? join(sep, ...parts.slice(0, j)) : undefined,
						{ denyDotGit: true, denyDotHudson: true },
					);
					if (denied !== undefined) throw pathErr(kPath, "symlink", denied);
				}
			} catch (err) {
				if (err instanceof PrivatePathError && err.code === "symlink") throw err;
			}
		} else {
			verifyFdConfinementSync(curFd, canonicalRoot, { targetPath: targetLabel });
		}
		const out = curFd;
		curFd = -1;
		return out;
	} finally {
		if (curFd >= 0) {
			try {
				closeSync(curFd);
			} catch {}
		}
	}
}

interface ConfinedFileReadResult {
	readonly bytes: Uint8Array;
	readonly canonicalPath: string;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly nlink: bigint;
	readonly mode: number;
	readonly size: number;
}

export function readConfinedRegularFileSync(
	realRoot: string,
	segments: readonly string[],
	options?: { readonly maxBytes?: number; readonly rejectHardLinks?: boolean },
): ConfinedFileReadResult {
	const canonicalRoot = realpathSync(realRoot);
	const label = join(canonicalRoot, ...segments);
	const fd = openWorkspaceFileNoFollowFd(canonicalRoot, segments, false);
	try {
		const st = fstatSync(fd, { bigint: true });
		if (!st.isFile())
			throw pathErr(label, "not_regular_file", "Symlinks and non-regular files are not permitted");
		if (options?.rejectHardLinks !== false && st.nlink !== 1n)
			throw pathErr(label, "nlink_mismatch", "Hard-linked files are not permitted");
		const maxBytes = options?.maxBytes;
		const tooLarge = () =>
			pathErr(label, "size_mismatch", `File exceeds maximum allowed size (${maxBytes} bytes)`);
		if (maxBytes !== undefined && st.size > BigInt(maxBytes)) throw tooLarge();
		const chunks: Buffer[] = [];
		let totalRead = 0;
		const buf = Buffer.allocUnsafe(
			Math.min(Math.max((maxBytes ?? Number(st.size)) + 1, 1), 65_536),
		);
		for (;;) {
			const toRead =
				maxBytes !== undefined
					? Math.min(buf.byteLength, maxBytes + 1 - totalRead)
					: buf.byteLength;
			if (toRead <= 0) break;
			const n = readSync(fd, buf, 0, toRead, totalRead);
			if (n === 0) break;
			totalRead += n;
			if (maxBytes !== undefined && totalRead > maxBytes) throw tooLarge();
			chunks.push(Buffer.from(buf.subarray(0, n)));
		}
		const after = fstatSync(fd, { bigint: true });
		if (
			st.dev !== after.dev ||
			st.ino !== after.ino ||
			st.size !== after.size ||
			st.mtimeNs !== after.mtimeNs
		)
			throw pathErr(label, "inode_changed", `File changed during read: ${label}`);
		return {
			bytes: new Uint8Array(Buffer.concat(chunks, totalRead)),
			canonicalPath: verifyFdConfinementSync(fd, canonicalRoot, { targetPath: label }),
			dev: st.dev,
			ino: st.ino,
			nlink: st.nlink,
			mode: Number(st.mode & 0o7777n),
			size: totalRead,
		};
	} finally {
		closeSync(fd);
	}
}

const tryReal = (p: string) => {
	try {
		return realpathSync(resolve(p));
	} catch {
		return resolve(p);
	}
};

export function resolveConfinedWorkspacePathSync(options: {
	readonly rawPath: string;
	readonly cwd: string;
	readonly allowedRoots: readonly string[];
	readonly denyDotGit?: boolean;
	readonly denyDotHudson?: boolean;
}): { readonly canonicalPath: string; readonly root: string; readonly relativeToRoot: string } {
	const { rawPath, cwd, allowedRoots } = options;
	if (!rawPath || rawPath.includes("\0"))
		throw pathErr(rawPath, "io", `Invalid file path: ${JSON.stringify(rawPath)}`);
	const rawRoots = allowedRoots.map((r) => resolve(r));
	const canonicalRoots = rawRoots.map(tryReal);
	const findRoot = (candidate: string): string | undefined => {
		let best: string | undefined;
		for (const r of canonicalRoots)
			if (isWithinCanonicalRoot(candidate, r) && (best === undefined || r.length > best.length))
				best = r;
		if (best !== undefined) return best;
		const rawIdx = rawRoots.findIndex((r) => isWithinCanonicalRoot(candidate, r));
		return rawIdx >= 0 ? canonicalRoots[rawIdx] : undefined;
	};
	const baseFor = (candidate: string, root: string): string =>
		isWithinCanonicalRoot(candidate, root)
			? root
			: (rawRoots.find(
					(r, i) => canonicalRoots[i] === root && isWithinCanonicalRoot(candidate, r),
				) ?? root);
	const lexical = isAbsolute(rawPath) ? resolve(rawPath) : resolve(tryReal(cwd), rawPath);
	let currentRoot = findRoot(lexical);
	if (currentRoot === undefined)
		throw pathErr(rawPath, "symlink", `Path "${rawPath}" escapes the allowed workspace boundary.`);
	const queue = relative(baseFor(lexical, currentRoot), lexical)
		.split(/[\\/]+/u)
		.filter(Boolean);
	const resolvedSegs: string[] = [];
	let expansions = 0;
	let cursorIdx = 0;

	while (cursorIdx < queue.length) {
		const segment = queue[cursorIdx++] as string;
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (resolvedSegs.length === 0)
				throw pathErr(
					rawPath,
					"symlink",
					`Path "${rawPath}" escapes the allowed workspace boundary.`,
				);
			resolvedSegs.pop();
			continue;
		}
		const parentDir = join(currentRoot, ...resolvedSegs);
		const forbidden = checkForbiddenRepoSegment(segment, parentDir, options);
		if (forbidden !== undefined) throw pathErr(join(parentDir, segment), "io", forbidden);
		const nextPath = join(parentDir, segment);
		const st = lstatSync(nextPath, { bigint: true, throwIfNoEntry: false });
		if (st === undefined) {
			resolvedSegs.push(segment);
			continue;
		}
		if (st.isSymbolicLink()) {
			if (++expansions > MAX_SYMLINK_EXPANSIONS)
				throw pathErr(
					nextPath,
					"symlink",
					`Symbolic link expansion limit (${MAX_SYMLINK_EXPANSIONS}) exceeded at ${rawPath}`,
				);
			const linkTarget = readlinkSync(nextPath);
			if (linkTarget.includes("\0"))
				throw pathErr(nextPath, "symlink", `Invalid symlink target at ${nextPath}`);
			const targetLexical = isAbsolute(linkTarget)
				? resolve(linkTarget)
				: resolve(parentDir, linkTarget);
			const nextRoot = findRoot(targetLexical);
			if (nextRoot === undefined)
				throw pathErr(
					rawPath,
					"symlink",
					`Symbolic link "${nextPath}" points outside the allowed workspace boundary.`,
				);
			const targetParts = relative(baseFor(targetLexical, nextRoot), targetLexical)
				.split(/[\\/]+/u)
				.filter(Boolean);
			queue.splice(0, queue.length, ...targetParts, ...queue.slice(cursorIdx));
			currentRoot = nextRoot;
			resolvedSegs.length = 0;
			cursorIdx = 0;
			continue;
		}
		if (cursorIdx < queue.length && !st.isDirectory())
			throw pathErr(nextPath, "not_directory", `Path component "${nextPath}" is not a directory`);
		if (!st.isDirectory() && !st.isFile())
			throw pathErr(
				nextPath,
				"not_regular_file",
				`Refusing to access non-regular file ${nextPath}`,
			);
		resolvedSegs.push(segment);
	}

	const canonicalPath = join(currentRoot, ...resolvedSegs);
	if (!canonicalRoots.some((r) => isWithinCanonicalRoot(canonicalPath, r)))
		throw pathErr(rawPath, "symlink", `Path "${rawPath}" escapes the allowed workspace boundary.`);
	return { canonicalPath, root: currentRoot, relativeToRoot: relative(currentRoot, canonicalPath) };
}
