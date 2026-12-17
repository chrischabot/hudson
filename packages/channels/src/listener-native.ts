import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeSync,
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { ChannelListenerService, ListenerContactPage, ListenerIdentity } from "./listener.ts";
import { ChannelError } from "./profiles.ts";

interface NativeListenerStagingHandle {
	readonly directory: string;
	readonly stageTransientFile: (
		outboundId: string,
		filename: string,
		bytes: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<string, ChannelError>;
	readonly cleanupOutboundDir: (outboundId: string) => Effect.Effect<void>;
	readonly syncContacts: (
		identity: ListenerIdentity,
		pages: readonly ListenerContactPage[],
	) => Effect.Effect<number, ChannelError>;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/u;

function assertSafeSegment(value: string): string {
	if (value === "." || value === ".." || !SAFE_SEGMENT_RE.test(value)) {
		throw new Error("Unsafe native listener file path segment");
	}
	return value;
}

function containedChild(parent: string, segment: string): string {
	assertSafeSegment(segment);
	const root = resolve(parent);
	const child = resolve(root, segment);
	const rel = relative(root, child);
	if (
		rel === "" ||
		rel === ".." ||
		rel.startsWith(`..${sep}`) ||
		isAbsolute(rel) ||
		rel.includes(sep)
	) {
		throw new Error("Native listener path escapes staging directory");
	}
	return child;
}

function assertDirectRealChild(realRoot: string, targetPath: string): void {
	const realTarget = realpathSync(targetPath);
	const rel = relative(realRoot, realTarget);
	if (
		rel === "" ||
		rel === ".." ||
		rel.startsWith(`..${sep}`) ||
		isAbsolute(rel) ||
		rel.includes(sep)
	) {
		throw new Error("Native listener path escapes staging directory");
	}
}

function assertSafeDirectory(dir: string): void {
	const st = lstatSync(dir);
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new Error("Native listener staging directory is invalid");
	}
}

export function acquireNativeListenerRuntime(params: {
	readonly filesDirectory: string;
	readonly listener: ChannelListenerService;
}): Effect.Effect<NativeListenerStagingHandle, ChannelError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.try({
			try: () => {
				const existing = lstatSync(params.filesDirectory, { throwIfNoEntry: false });
				if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
					throw new Error("Native listener staging directory is invalid");
				}
				mkdirSync(params.filesDirectory, { recursive: true, mode: 0o700 });
				assertSafeDirectory(params.filesDirectory);
				const realRoot = realpathSync(params.filesDirectory);
				for (const name of readdirSync(params.filesDirectory)) {
					if (!name.startsWith("out_")) continue;
					const candidate = containedChild(params.filesDirectory, name);
					const st = lstatSync(candidate, { throwIfNoEntry: false });
					if (!st || st.isSymbolicLink()) continue;
					assertDirectRealChild(realRoot, candidate);
					rmSync(candidate, { recursive: true, force: true });
				}
				return params.filesDirectory;
			},
			catch: (error) =>
				new ChannelError({
					code: "storage_failed",
					message:
						error instanceof Error ? error.message : "Failed initializing native listener dir",
				}),
		}),
		(dir) =>
			Effect.sync(() => {
				try {
					const rootStat = lstatSync(dir, { throwIfNoEntry: false });
					if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
					const realRoot = realpathSync(dir);
					for (const name of readdirSync(dir)) {
						if (!name.startsWith("out_")) continue;
						const candidate = containedChild(dir, name);
						const st = lstatSync(candidate, { throwIfNoEntry: false });
						if (!st || st.isSymbolicLink()) continue;
						assertDirectRealChild(realRoot, candidate);
						rmSync(candidate, { recursive: true, force: true });
					}
				} catch {}
			}),
	).pipe(
		Effect.map((directory): NativeListenerStagingHandle => {
			const stageTransientFile: NativeListenerStagingHandle["stageTransientFile"] = (
				outboundId,
				filename,
				bytes,
			) =>
				Effect.try({
					try: () => {
						assertSafeDirectory(directory);
						const realRoot = realpathSync(directory);
						const sub = containedChild(directory, outboundId);
						const subStat = lstatSync(sub, { throwIfNoEntry: false });
						if (subStat?.isSymbolicLink()) {
							throw new Error("Native listener staging subdirectory must not be a symlink");
						}
						if (subStat && !subStat.isDirectory()) {
							throw new Error("Native listener staging subdirectory is not a directory");
						}
						mkdirSync(sub, { recursive: true, mode: 0o700 });
						assertDirectRealChild(realRoot, sub);
						const full = containedChild(sub, filename);
						const fullStat = lstatSync(full, { throwIfNoEntry: false });
						if (fullStat?.isSymbolicLink()) {
							throw new Error("Native listener target file must not be a symlink");
						}
						if (fullStat && !fullStat.isFile()) {
							throw new Error("Native listener target path is not a regular file");
						}
						let fd: number | undefined;
						try {
							const flags =
								constants.O_WRONLY |
								constants.O_CREAT |
								constants.O_TRUNC |
								(constants.O_NOFOLLOW ?? 0);
							fd = openSync(full, flags, 0o600);
							if (!fstatSync(fd).isFile()) {
								throw new Error("Native listener target path is not a regular file");
							}
							let offset = 0;
							while (offset < bytes.byteLength) {
								const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
								if (written <= 0) {
									throw new Error("Short write staging native listener file");
								}
								offset += written;
							}
						} finally {
							if (fd !== undefined) {
								try {
									closeSync(fd);
								} catch {}
							}
						}
						return full;
					},
					catch: (error) =>
						new ChannelError({
							code: "storage_failed",
							message:
								error instanceof Error ? error.message : "Failed staging native listener file",
						}),
				});

			const cleanupOutboundDir: NativeListenerStagingHandle["cleanupOutboundDir"] = (outboundId) =>
				Effect.sync(() => {
					try {
						const rootStat = lstatSync(directory, { throwIfNoEntry: false });
						if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
						const target = containedChild(directory, outboundId);
						const targetStat = lstatSync(target, { throwIfNoEntry: false });
						if (!targetStat || targetStat.isSymbolicLink()) return;
						assertDirectRealChild(realpathSync(directory), target);
						rmSync(target, { recursive: true, force: true });
					} catch {}
				});

			const syncContacts: NativeListenerStagingHandle["syncContacts"] = (identity, pages) =>
				Effect.gen(function* () {
					let total = 0;
					for (const page of pages) {
						const res = yield* params.listener.applyContactSnapshotPage({ identity, page });
						total += res.storedCount;
					}
					return total;
				});

			return {
				directory,
				stageTransientFile,
				cleanupOutboundDir,
				syncContacts,
			};
		}),
	);
}
