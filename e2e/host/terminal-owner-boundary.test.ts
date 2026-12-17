import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonRuntime } from "@hudson/host";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { mintPrefixedId, mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

type SspCallResult =
	| { readonly ok: true; readonly result: unknown }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

interface SspSubFrame {
	readonly header: Readonly<Record<string, unknown>>;
	readonly body: Uint8Array;
}

interface RawSspSubscription {
	readonly sid: number;
	readonly nextFrame: (
		match: (frame: SspSubFrame) => boolean,
		timeoutMs?: number,
	) => Promise<SspSubFrame | undefined>;
	readonly frames: () => readonly SspSubFrame[];
	readonly unsubscribe: () => void;
}

interface RawSspClient {
	readonly call: (method: string, params?: Record<string, unknown>) => Promise<SspCallResult>;
	readonly subscribe: (channel: string) => RawSspSubscription;
	readonly close: () => void;
}

async function until<T>(
	fn: () => Promise<T | undefined | false> | T | undefined | false,
	timeoutMs = 5_000,
	stepMs = 25,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await fn();
		if (value !== undefined && value !== false) return value;
		if (Date.now() >= deadline) {
			throw new Error(`Timed out after ${timeoutMs}ms`);
		}
		await Bun.sleep(stepMs);
	}
}

async function startTestDaemon(clean: AsyncDisposableStack) {
	const home = await mkdtemp(join(tmpdir(), "hh-term-owner-"));
	clean.defer(() => rm(home, { recursive: true, force: true }));
	await chmod(home, 0o700);
	const scope = Effect.runSync(Scope.make());
	clean.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	const runtime = await Effect.runPromise(
		startDaemonRuntime({
			homePath: home,
			version: "1.0.0",
			autoSpawnRunners: false,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
		}).pipe(Scope.provide(scope)),
	);
	return runtime;
}

function connectRawSsp(
	clean: AsyncDisposableStack,
	socketPath: string,
	authToken: string,
): Promise<RawSspClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder(sspSessionDefaults.limits.message);
		const socket: Socket = connect(socketPath);
		let nextCallId = 1;
		let nextSid = 1;
		let closed = false;
		const pendingCalls = new Map<number, (res: SspCallResult) => void>();
		const subscriptions = new Map<
			number,
			{
				readonly frames: SspSubFrame[];
				readonly waiters: Array<() => void>;
			}
		>();

		const closeSocket = () => {
			if (closed) return;
			closed = true;
			for (const sub of subscriptions.values()) {
				for (const wake of sub.waiters.splice(0)) wake();
			}
			socket.destroy();
		};
		clean.defer(closeSocket);

		socket.on("error", (error) => {
			if (!closed) rejectClient(error);
		});
		socket.on("close", () => {
			closed = true;
			for (const sub of subscriptions.values()) {
				for (const wake of sub.waiters.splice(0)) wake();
			}
		});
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
						call: (method, params = {}) =>
							new Promise((resolveCall) => {
								const id = nextCallId++;
								pendingCalls.set(id, resolveCall);
								socket.write(
									encodeFramedEnvelope({
										t: "call",
										id,
										method,
										params,
										requestId: Effect.runSync(mintUuidv7),
									}),
								);
							}),
						subscribe: (channel) => {
							const sid = nextSid++;
							const state = {
								frames: [] as SspSubFrame[],
								waiters: [] as Array<() => void>,
							};
							subscriptions.set(sid, state);
							socket.write(encodeFramedEnvelope({ t: "sub", sid, channel }));
							return {
								sid,
								nextFrame: async (match, timeoutMs = 5_000) => {
									const deadline = Date.now() + timeoutMs;
									let cursor = 0;
									for (;;) {
										while (cursor < state.frames.length) {
											const candidate = state.frames[cursor];
											cursor += 1;
											if (candidate && match(candidate)) return candidate;
										}
										if (closed || Date.now() >= deadline) return undefined;
										await new Promise<void>((resolve) => {
											state.waiters.push(resolve);
											setTimeout(resolve, 25);
										});
									}
								},
								frames: () => [...state.frames],
								unsubscribe: () => {
									subscriptions.delete(sid);
									if (!closed) {
										socket.write(encodeFramedEnvelope({ t: "unsub", sid }));
									}
								},
							};
						},
						close: closeSocket,
					});
					return;
				}
				if (hdr.t === "res" && typeof hdr.id === "number") {
					const cb = pendingCalls.get(hdr.id);
					if (cb) {
						pendingCalls.delete(hdr.id);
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
				if (
					(hdr.t === "snap" || hdr.t === "upd" || hdr.t === "end") &&
					typeof hdr.sid === "number"
				) {
					if (hdr.t === "upd" && typeof hdr.n === "number" && !closed) {
						socket.write(encodeFramedEnvelope({ t: "ack", sid: hdr.sid, n: hdr.n }));
					}
					const sub = subscriptions.get(hdr.sid);
					if (sub) {
						sub.frames.push({ header: hdr, body: env.body });
						for (const wake of sub.waiters.splice(0)) wake();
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

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") {
			return false;
		}
		return true;
	}
}

async function capturePtyPid(
	owner: RawSspClient,
	terminalId: string,
	sub: RawSspSubscription,
): Promise<number> {
	const decoder = new TextDecoder("utf-8", { fatal: false });
	const writeRes = await owner.call("terminal.write", {
		terminalId,
		data: "echo __PID__$$__\n",
	});
	expect(writeRes.ok).toBe(true);
	let accumulated = "";
	let pid: number | undefined;
	await sub.nextFrame((frame) => {
		if (frame.header.t !== "upd") return false;
		accumulated += decoder.decode(frame.body);
		const match = /__PID__(\d+)__/u.exec(accumulated);
		if (match?.[1]) {
			pid = Number(match[1]);
			return true;
		}
		return false;
	}, 10_000);
	if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
		throw new Error(
			`Failed to capture shell PID for ${terminalId}; output=${JSON.stringify(accumulated)}`,
		);
	}
	return pid;
}

test("daemon.sock rejects terminal.* RPCs and terminal:* streams while owner.sock completes PTY round-trip", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);
	const daemon = await connectRawSsp(clean, runtime.layout.daemonSock, runtime.discovery.token);

	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	const created = await owner.call("thread.create", {
		threadId,
		title: "Terminal Owner Boundary",
	});
	if (!created.ok) {
		throw new Error(`thread.create failed: ${created.error.code}: ${created.error.message}`);
	}
	expect(created.ok).toBe(true);

	const opened = await owner.call("terminal.open", { threadId, cols: 80, rows: 24 });
	expect(opened.ok).toBe(true);
	if (!opened.ok) throw new Error("Expected terminal.open on owner.sock to succeed");
	const ownerTermId = (opened.result as { readonly terminalId: string }).terminalId;
	expect(ownerTermId).toMatch(/^term_/u);

	try {
		const ownerSub = owner.subscribe(`terminal:${ownerTermId}`);
		const ownerSnap = await ownerSub.nextFrame((frame) => frame.header.t === "snap");
		expect(ownerSnap?.header.t).toBe("snap");

		const daemonOpen = await daemon.call("terminal.open", { threadId, cols: 80, rows: 24 });
		expect(daemonOpen).toMatchObject({ ok: false, error: { code: "forbidden" } });

		const daemonWrite = await daemon.call("terminal.write", {
			terminalId: ownerTermId,
			data: "echo UNAUTHORIZED\n",
		});
		expect(daemonWrite).toMatchObject({ ok: false, error: { code: "forbidden" } });

		const daemonResize = await daemon.call("terminal.resize", {
			terminalId: ownerTermId,
			cols: 120,
			rows: 40,
		});
		expect(daemonResize).toMatchObject({ ok: false, error: { code: "forbidden" } });

		const daemonClose = await daemon.call("terminal.close", { terminalId: ownerTermId });
		expect(daemonClose).toMatchObject({ ok: false, error: { code: "forbidden" } });

		const daemonSubActive = daemon.subscribe(`terminal:${ownerTermId}`);
		const activeEnd = await daemonSubActive.nextFrame((frame) => frame.header.t === "end");
		expect(activeEnd?.header).toMatchObject({
			t: "end",
			sid: daemonSubActive.sid,
			reason: "forbidden",
		});
		expect(
			daemonSubActive
				.frames()
				.some((frame) => frame.header.t === "snap" || frame.header.t === "upd"),
		).toBe(false);

		const daemonSubSynthetic = daemon.subscribe("terminal:term_00000000000000000000000000000000");
		const syntheticEnd = await daemonSubSynthetic.nextFrame((frame) => frame.header.t === "end");
		expect(syntheticEnd?.header).toMatchObject({
			t: "end",
			sid: daemonSubSynthetic.sid,
			reason: "forbidden",
		});
		expect(
			daemonSubSynthetic
				.frames()
				.some((frame) => frame.header.t === "snap" || frame.header.t === "upd"),
		).toBe(false);

		const statusAfterDeniedSub = await daemon.call("host.status");
		expect(statusAfterDeniedSub.ok).toBe(true);

		const resized = await owner.call("terminal.resize", {
			terminalId: ownerTermId,
			cols: 100,
			rows: 30,
		});
		expect(resized.ok).toBe(true);

		const pid = await capturePtyPid(owner, ownerTermId, ownerSub);

		const textDecoder = new TextDecoder("utf-8", { fatal: false });
		const wroteMarker = await owner.call("terminal.write", {
			terminalId: ownerTermId,
			data: "echo OWNER_PTY_OK_MARKER\n",
		});
		expect(wroteMarker.ok).toBe(true);

		let markerOutput = "";
		const markerFrame = await ownerSub.nextFrame((frame) => {
			if (frame.header.t !== "upd") return false;
			markerOutput += textDecoder.decode(frame.body);
			return markerOutput.includes("OWNER_PTY_OK_MARKER");
		}, 10_000);
		expect(markerFrame).toBeDefined();

		const closed = await owner.call("terminal.close", { terminalId: ownerTermId });
		expect(closed.ok).toBe(true);

		const endFrame = await ownerSub.nextFrame((frame) => frame.header.t === "end");
		expect(endFrame?.header).toMatchObject({
			t: "end",
			sid: ownerSub.sid,
			reason: "terminal_closed",
		});

		await until(() => (!isPidAlive(pid) ? true : undefined));

		const writeAfterClose = await owner.call("terminal.write", {
			terminalId: ownerTermId,
			data: "echo AFTER_CLOSE\n",
		});
		expect(writeAfterClose).toMatchObject({ ok: false, error: { code: "not_found" } });
	} finally {
		await owner.call("terminal.close", { terminalId: ownerTermId });
	}
}, 30_000);

test("owner.sock enforces 16 concurrent PTY cap, releases slots on close, and leaks zero shells", async () => {
	await using clean = new AsyncDisposableStack();
	const runtime = await startTestDaemon(clean);
	const owner = await connectRawSsp(
		clean,
		runtime.layout.ownerSock,
		runtime.discovery.ownerToken ?? "",
	);

	const threadId = Effect.runSync(mintPrefixedId("thr_"));
	const created = await owner.call("thread.create", {
		threadId,
		title: "Terminal Concurrency Cap",
	});
	if (!created.ok) {
		throw new Error(`thread.create failed: ${created.error.code}: ${created.error.message}`);
	}
	expect(created.ok).toBe(true);

	const openIds: string[] = [];
	const trackedPids: number[] = [];

	try {
		for (let i = 0; i < 14; i += 1) {
			const res = await owner.call("terminal.open", { threadId, cols: 80, rows: 24 });
			expect(res.ok).toBe(true);
			if (res.ok) {
				openIds.push((res.result as { readonly terminalId: string }).terminalId);
			}
		}

		const burst = await Promise.all(
			Array.from({ length: 5 }, () =>
				owner.call("terminal.open", { threadId, cols: 80, rows: 24 }),
			),
		);
		const burstSuccess = burst.filter(
			(item): item is { readonly ok: true; readonly result: unknown } => item.ok,
		);
		const burstBusy = burst.filter((item) => !item.ok && item.error.code === "busy");
		for (const item of burstSuccess) {
			openIds.push((item.result as { readonly terminalId: string }).terminalId);
		}
		expect(burstSuccess.length).toBe(2);
		expect(burstBusy.length).toBe(3);
		expect(openIds.length).toBe(16);

		const seventeenth = await owner.call("terminal.open", { threadId, cols: 80, rows: 24 });
		expect(seventeenth).toMatchObject({ ok: false, error: { code: "busy" } });

		for (const id of openIds) {
			const sub = owner.subscribe(`terminal:${id}`);
			const snap = await sub.nextFrame((frame) => frame.header.t === "snap");
			expect(snap?.header.t).toBe("snap");
			const pid = await capturePtyPid(owner, id, sub);
			trackedPids.push(pid);
			sub.unsubscribe();
		}

		const evictedId = openIds.shift();
		const evictedPid = trackedPids.shift();
		if (!evictedId || evictedPid === undefined) {
			throw new Error("Expected at least one open terminal");
		}
		const closedOne = await owner.call("terminal.close", { terminalId: evictedId });
		expect(closedOne.ok).toBe(true);
		await until(() => (!isPidAlive(evictedPid) ? true : undefined));

		const replacement = await owner.call("terminal.open", { threadId, cols: 80, rows: 24 });
		expect(replacement.ok).toBe(true);
		if (replacement.ok) {
			const replacementId = (replacement.result as { readonly terminalId: string }).terminalId;
			openIds.push(replacementId);
			const sub = owner.subscribe(`terminal:${replacementId}`);
			const snap = await sub.nextFrame((frame) => frame.header.t === "snap");
			expect(snap?.header.t).toBe("snap");
			const pid = await capturePtyPid(owner, replacementId, sub);
			trackedPids.push(pid);
			sub.unsubscribe();
		}

		const overCapAgain = await owner.call("terminal.open", { threadId, cols: 80, rows: 24 });
		expect(overCapAgain).toMatchObject({ ok: false, error: { code: "busy" } });
	} finally {
		for (const id of [...openIds]) {
			await owner.call("terminal.close", { terminalId: id });
		}
		for (const pid of trackedPids) {
			await until(() => (!isPidAlive(pid) ? true : undefined));
		}
	}
}, 45_000);
