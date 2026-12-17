import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonRuntime } from "@hudson/host";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { base64UrlDecode } from "@hudson/protocol/crypto";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { IdentityFactoryLive, mintPrefixedId, mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

interface RawSspClient {
	readonly call: (
		method: string,
		params?: Record<string, unknown>,
		body?: Uint8Array<ArrayBuffer>,
	) => Promise<
		| { readonly ok: true; readonly result: unknown }
		| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
	>;
	readonly close: () => void;
}

function connectRawSsp(socketPath: string, authToken: string): Promise<RawSspClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder();
		const socket = connect(socketPath);
		let nextId = 1;
		const pending = new Map<
			number,
			(
				res:
					| { readonly ok: true; readonly result: unknown }
					| {
							readonly ok: false;
							readonly error: { readonly code: string; readonly message: string };
					  },
			) => void
		>();

		socket.on("error", rejectClient);
		socket.on("connect", () => {
			socket.write(
				encodeFramedEnvelope({
					t: "hello",
					protocol: SSP_PROTOCOL_MAJOR,
					minor: SSP_PROTOCOL_MINOR,
					role: "client",
					auth: authToken,
					features: [],
					compression: [],
					calls: sspSessionDefaults.calls,
					limits: sspSessionDefaults.limits,
					time: Date.now(),
				}),
			);
		});
		socket.on("data", (chunk: Buffer) => {
			const bytes = new Uint8Array(new ArrayBuffer(chunk.byteLength));
			bytes.set(chunk);
			decoder.push(bytes, (rawFrame) => {
				const env = decodeEnvelope(rawFrame);
				const hdr = env.header as Record<string, unknown>;
				if (hdr.t === "hello.ack") {
					resolveClient({
						call: (method, params = {}, body) =>
							new Promise((resolveCall) => {
								const id = nextId++;
								pending.set(id, resolveCall);
								socket.write(
									encodeFramedEnvelope(
										{
											t: "call",
											id,
											method,
											params,
											requestId: Effect.runSync(mintUuidv7),
										},
										body,
									),
								);
							}),
						close: () => {
							socket.end();
						},
					});
					return;
				}
				if (hdr.t === "res" && typeof hdr.id === "number") {
					const cb = pending.get(hdr.id);
					if (cb) {
						pending.delete(hdr.id);
						if (hdr.ok === true) {
							cb({ ok: true, result: hdr.result });
						} else {
							const err = (hdr.error ?? {}) as Record<string, unknown>;
							cb({
								ok: false,
								error: {
									code: String(err.code ?? "unavailable"),
									message: String(err.message ?? "SSP call failed"),
								},
							});
						}
					}
					return;
				}
				if (hdr.t === "bye") {
					rejectClient(new Error(`SSP bye: ${String(hdr.reason)}`));
				}
			});
		});
	});
}

async function startIsolatedRuntime(clean: AsyncDisposableStack) {
	const root = mkdtempSync(join(tmpdir(), "hh-plan005-"));
	chmodSync(root, 0o700);
	clean.defer(() => {
		rmSync(root, { recursive: true, force: true });
	});
	const home = join(root, "home");
	mkdirSync(home, { mode: 0o700 });
	const scope = Effect.runSync(Scope.make());
	clean.defer(async () => {
		await Effect.runPromise(Scope.close(scope, Exit.void));
	});
	const runtime = await Effect.runPromise(
		startDaemonRuntime({
			homePath: home,
			version: "1.0.0",
			autoSpawnRunners: false,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
		}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(scope)),
	);
	const discovery = JSON.parse(readFileSync(runtime.layout.daemonJson, "utf8")) as {
		readonly daemonSock: string;
		readonly ownerSock: string;
		readonly token: string;
		readonly ownerToken: string;
	};
	const daemonSsp = await connectRawSsp(discovery.daemonSock, discovery.token);
	clean.defer(() => daemonSsp.close());
	const ownerSsp = await connectRawSsp(discovery.ownerSock, discovery.ownerToken);
	clean.defer(() => ownerSsp.close());
	return { root, home, runtime, daemonSsp, ownerSsp };
}

describe("Plan 005: threadId/directoryPath validation and workspace confinement", () => {
	test(
		"thread.create and thread.delete validate threadId and restrict directoryPath across daemon and owner sockets",
		async () => {
			await using clean = new AsyncDisposableStack();
			const { root, runtime, daemonSsp, ownerSsp } = await startIsolatedRuntime(clean);

			const sentinelDir = join(root, "escape");
			mkdirSync(sentinelDir, { mode: 0o700 });
			writeFileSync(join(sentinelDir, "keep.txt"), "do-not-delete");

			const badThreadIds: unknown[] = [
				"../escape",
				"..\\escape",
				"thr_a/b",
				"thr_a\\b",
				".",
				"..",
				"thr_a\0b",
				"",
				"thr_bad.name",
				"not_prefixed",
				123,
			];
			for (const badId of badThreadIds) {
				const daemonCreate = await daemonSsp.call("thread.create", {
					threadId: badId,
					title: "bad",
				});
				expect(daemonCreate).toMatchObject({ ok: false, error: { code: "invalid" } });
				const ownerCreate = await ownerSsp.call("thread.create", {
					threadId: badId,
					title: "bad",
				});
				expect(ownerCreate).toMatchObject({ ok: false, error: { code: "invalid" } });
				const daemonDelete = await daemonSsp.call("thread.delete", { threadId: badId });
				expect(daemonDelete).toMatchObject({ ok: false, error: { code: "forbidden" } });
				const ownerDelete = await ownerSsp.call("thread.delete", { threadId: badId });
				expect(ownerDelete).toMatchObject({ ok: false, error: { code: "invalid" } });
			}
			expect(existsSync(join(sentinelDir, "keep.txt"))).toBe(true);

			const externalDir = join(root, "external-dir");
			mkdirSync(externalDir, { mode: 0o700 });
			const validInsideThreads = join(runtime.layout.threadsDir, "custom-owner-dir");

			for (const customDir of [externalDir, validInsideThreads, runtime.layout.home]) {
				const nonOwnerCustom = await daemonSsp.call("thread.create", {
					threadId: Effect.runSync(mintPrefixedId("thr_")),
					title: "custom",
					directoryPath: customDir,
				});
				expect(nonOwnerCustom).toMatchObject({ ok: false, error: { code: "not_authorised" } });
			}

			const symlinkInThreads = join(runtime.layout.threadsDir, "sym-escape");
			symlinkSync(externalDir, symlinkInThreads);
			const invalidOwnerDirs: unknown[] = [
				runtime.layout.home,
				runtime.layout.threadsDir,
				runtime.layout.identityJson,
				runtime.layout.hostDb,
				join(homedir(), ".ssh"),
				externalDir,
				join(runtime.layout.threadsDir, "..", "escape"),
				join(symlinkInThreads, "nested"),
				symlinkInThreads,
				"relative-dir",
				"../escape",
				`${validInsideThreads}\0bad`,
				"",
			];
			for (const badDir of invalidOwnerDirs) {
				const res = await ownerSsp.call("thread.create", {
					threadId: Effect.runSync(mintPrefixedId("thr_")),
					title: "bad-dir",
					directoryPath: badDir,
				});
				expect(res).toMatchObject({ ok: false, error: { code: "invalid" } });
			}

			const ownerValidCustom = await ownerSsp.call("thread.create", {
				threadId: Effect.runSync(mintPrefixedId("thr_")),
				title: "owner-inside-threads",
				directoryPath: validInsideThreads,
			});
			expect(ownerValidCustom.ok).toBe(true);
			expect(existsSync(validInsideThreads)).toBe(true);

			const legacyIdRes = await daemonSsp.call("thread.create", {
				threadId: "th_valid_legacy_1",
				title: "legacy-id",
			});
			expect(legacyIdRes.ok).toBe(true);
			const daemonDeniedLegacyDelete = await daemonSsp.call("thread.delete", {
				threadId: "th_valid_legacy_1",
			});
			expect(daemonDeniedLegacyDelete).toMatchObject({ ok: false, error: { code: "forbidden" } });
			const invalidEpochDelete = await ownerSsp.call("thread.delete", {
				threadId: "th_valid_legacy_1",
				placementEpoch: -1,
			});
			expect(invalidEpochDelete).toMatchObject({ ok: false, error: { code: "invalid" } });
			const legacyDeleteRes = await ownerSsp.call("thread.delete", {
				threadId: "th_valid_legacy_1",
			});
			expect(legacyDeleteRes.ok).toBe(true);

			const uuidv7ThreadId = Bun.randomUUIDv7();
			const uuidv7CreateRes = await daemonSsp.call("thread.create", {
				threadId: uuidv7ThreadId,
				title: "uuidv7-thread",
			});
			expect(uuidv7CreateRes.ok).toBe(true);
			const daemonDeniedUuidDelete = await daemonSsp.call("thread.delete", {
				threadId: uuidv7ThreadId,
				placementEpoch: 1,
			});
			expect(daemonDeniedUuidDelete).toMatchObject({ ok: false, error: { code: "forbidden" } });
			const uuidv7DeleteRes = await ownerSsp.call("thread.delete", {
				threadId: uuidv7ThreadId,
				placementEpoch: 1,
			});
			expect(uuidv7DeleteRes.ok).toBe(true);
		},
		{ timeout: 90_000 },
	);

	test(
		"workspace.read and workspace.search confine to <threadDir>/workspace, block thread.sqlite*/.hudson, and enforce O_NOFOLLOW",
		async () => {
			await using clean = new AsyncDisposableStack();
			const { root, daemonSsp, ownerSsp } = await startIsolatedRuntime(clean);

			const outsideSecret = join(root, "outside-secret.txt");
			writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE");

			const threadId = Effect.runSync(mintPrefixedId("thr_"));
			const created = await ownerSsp.call("thread.create", {
				threadId,
				title: "Confined workspace thread",
			});
			expect(created.ok).toBe(true);
			const threadDir = String(
				(created as { ok: true; result: { thread: { directory_path: string } } }).result.thread
					.directory_path,
			);

			writeFileSync(join(threadDir, "thread.sqlite"), "SQLITE_RAW_BYTES");
			writeFileSync(join(threadDir, "thread.sqlite-wal"), "SQLITE_WAL_BYTES");
			writeFileSync(join(threadDir, "thread.sqlite-shm"), "SQLITE_SHM_BYTES");
			writeFileSync(join(threadDir, "thread.sqlite-journal"), "SQLITE_JRN_BYTES");
			writeFileSync(join(threadDir, "decoy-in-root.txt"), "SHOULD_NOT_FALL_BACK");

			const missingRead = await daemonSsp.call("workspace.read", {
				threadId,
				path: "decoy-in-root.txt",
			});
			expect(missingRead).toMatchObject({ ok: false, error: { code: "not_found" } });
			const missingRootSqlite = await daemonSsp.call("workspace.read", {
				threadId,
				path: "thread.sqlite",
			});
			expect(missingRootSqlite).toMatchObject({ ok: false, error: { code: "forbidden" } });
			const missingSearch = await daemonSsp.call("workspace.search", {
				threadId,
				query: "decoy",
			});
			expect(missingSearch).toMatchObject({ ok: false, error: { code: "not_found" } });

			const workspaceDir = join(threadDir, "workspace");
			mkdirSync(workspaceDir, { mode: 0o700 });
			mkdirSync(join(workspaceDir, "sub"), { mode: 0o700 });
			writeFileSync(join(workspaceDir, "notes.txt"), "hello workspace\n");
			writeFileSync(join(workspaceDir, "sub", "info.md"), "# Info\n");

			writeFileSync(join(workspaceDir, "thread.sqlite"), "DECOY_SQLITE");
			writeFileSync(join(workspaceDir, "thread.sqlite-wal"), "DECOY_WAL");
			mkdirSync(join(workspaceDir, ".hudson"), { mode: 0o700 });
			writeFileSync(join(workspaceDir, ".hudson", "secret.txt"), "HUDSON_SECRET");
			mkdirSync(join(workspaceDir, "mixed"), { mode: 0o700 });
			writeFileSync(join(workspaceDir, "mixed", "Thread.Sqlite"), "MIXED_SQLITE");
			mkdirSync(join(workspaceDir, "mixed", ".Hudson"), { mode: 0o700 });
			writeFileSync(join(workspaceDir, "mixed", ".Hudson", "secret.txt"), "MIXED_HUDSON");

			symlinkSync(outsideSecret, join(workspaceDir, "escape.txt"));
			symlinkSync(join(workspaceDir, "notes.txt"), join(workspaceDir, "internal-link.txt"));
			symlinkSync(join(workspaceDir, "sub"), join(workspaceDir, "dirlink"));

			const okRead = await daemonSsp.call("workspace.read", {
				threadId,
				path: "notes.txt",
			});
			expect(okRead.ok).toBe(true);
			if (okRead.ok) {
				const res = okRead.result as { path: string; blob: { hash: string } };
				expect(res.path).toBe("notes.txt");
				const blob = await daemonSsp.call("blob.get", { hash: res.blob.hash });
				expect(blob.ok).toBe(true);
				if (blob.ok) {
					const decoded = base64UrlDecode(
						String((blob.result as { dataBase64Url: string }).dataBase64Url),
					);
					expect(new TextDecoder().decode(decoded)).toBe("hello workspace\n");
				}
			}

			const okSearch = await daemonSsp.call("workspace.search", {
				threadId,
				query: "info",
			});
			expect(okSearch).toMatchObject({
				ok: true,
				result: {
					entries: [{ name: "info.md", path: "sub/info.md", kind: "file" }],
					hasMore: false,
				},
			});

			const forbiddenPaths = [
				"../thread.sqlite",
				"../thread.sqlite-wal",
				"../decoy-in-root.txt",
				outsideSecret,
				"thread.sqlite",
				"thread.sqlite-wal",
				"thread.sqlite-shm",
				"thread.sqlite-journal",
				".hudson/secret.txt",
				"mixed/Thread.Sqlite",
				"mixed/.Hudson/secret.txt",
				"escape.txt",
				"internal-link.txt",
				"dirlink/info.md",
				".",
			];
			for (const badPath of forbiddenPaths) {
				const readRes = await daemonSsp.call("workspace.read", {
					threadId,
					path: badPath,
				});
				expect(readRes).toMatchObject({ ok: false, error: { code: "forbidden" } });
			}
			const emptyPathRead = await daemonSsp.call("workspace.read", {
				threadId,
				path: "",
			});
			expect(emptyPathRead).toMatchObject({ ok: false, error: { code: "invalid" } });

			for (const hiddenQuery of [
				"thread.sqlite",
				"Thread.Sqlite",
				".hudson",
				".Hudson",
				"escape",
				"internal-link",
				"dirlink",
			]) {
				const searchHidden = await daemonSsp.call("workspace.search", {
					threadId,
					query: hiddenQuery,
				});
				expect(searchHidden).toMatchObject({
					ok: true,
					result: { entries: [], hasMore: false },
				});
			}

			const allEntriesRes = await daemonSsp.call("workspace.search", {
				threadId,
				query: "",
			});
			expect(allEntriesRes.ok).toBe(true);
			if (allEntriesRes.ok) {
				const paths = (allEntriesRes.result as { entries: { path: string }[] }).entries.map(
					(e) => e.path,
				);
				expect(paths).toEqual(["mixed", "notes.txt", "sub", "sub/info.md"]);
			}

			const symWorkspaceThreadId = Effect.runSync(mintPrefixedId("thr_"));
			const createdSymWs = await ownerSsp.call("thread.create", {
				threadId: symWorkspaceThreadId,
				title: "Symlinked workspace root",
			});
			expect(createdSymWs.ok).toBe(true);
			const symThreadDir = String(
				(createdSymWs as { ok: true; result: { thread: { directory_path: string } } }).result.thread
					.directory_path,
			);
			const externalWorkspaceTarget = join(root, "external-ws");
			mkdirSync(externalWorkspaceTarget, { mode: 0o700 });
			writeFileSync(join(externalWorkspaceTarget, "leak.txt"), "LEAK");
			symlinkSync(externalWorkspaceTarget, join(symThreadDir, "workspace"));

			const symRootRead = await daemonSsp.call("workspace.read", {
				threadId: symWorkspaceThreadId,
				path: "leak.txt",
			});
			expect(symRootRead).toMatchObject({ ok: false, error: { code: "forbidden" } });
			const symRootSearch = await daemonSsp.call("workspace.search", {
				threadId: symWorkspaceThreadId,
				query: "",
			});
			expect(symRootSearch).toMatchObject({ ok: false, error: { code: "forbidden" } });
		},
		{ timeout: 90_000 },
	);

	test(
		"thread.create resolves custom directoryPath when threadsDir does not exist yet and rejects symlinked threadsDir",
		async () => {
			await using clean = new AsyncDisposableStack();
			const { root, runtime, ownerSsp } = await startIsolatedRuntime(clean);

			rmSync(runtime.layout.threadsDir, { recursive: true, force: true });
			const freshCustomDir = join(runtime.layout.threadsDir, "fresh-custom-dir");
			const missingRootRes = await ownerSsp.call("thread.create", {
				threadId: Effect.runSync(mintPrefixedId("thr_")),
				title: "missing-threads-root",
				directoryPath: freshCustomDir,
			});
			expect(missingRootRes.ok).toBe(true);
			expect(existsSync(freshCustomDir)).toBe(true);

			rmSync(runtime.layout.threadsDir, { recursive: true, force: true });
			const symThreadsTarget = join(root, "sym-threads-target");
			mkdirSync(symThreadsTarget, { mode: 0o700 });
			symlinkSync(symThreadsTarget, runtime.layout.threadsDir);
			const symThreadsRes = await ownerSsp.call("thread.create", {
				threadId: Effect.runSync(mintPrefixedId("thr_")),
				title: "symlinked-threads-root",
				directoryPath: join(runtime.layout.threadsDir, "child"),
			});
			expect(symThreadsRes).toMatchObject({ ok: false, error: { code: "invalid" } });
		},
		{ timeout: 90_000 },
	);
});
