import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonRuntime } from "@hudson/host";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

type Header = Record<string, unknown>;

async function daemon(clean: AsyncDisposableStack) {
	const home = await mkdtemp(join(tmpdir(), "hh-ssp-hello-"));
	clean.defer(() => rm(home, { recursive: true, force: true }));
	const scope = Effect.runSync(Scope.make());
	clean.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	return Effect.runPromise(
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
}

async function wire(path: string) {
	const socket: Socket = connect(path);
	const frames: Header[] = [];
	const waiters: (() => void)[] = [];
	let closed = false;
	const decoder = new FrameDecoder(sspSessionDefaults.limits.message);
	socket.on("data", (chunk: Buffer) =>
		decoder.push(
			new Uint8Array(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength),
			(frame) => {
				frames.push(decodeEnvelope(frame).header as Header);
				for (const wake of waiters.splice(0)) wake();
			},
		),
	);
	socket.on("close", () => {
		closed = true;
		for (const wake of waiters.splice(0)) wake();
	});
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	const next = async (match: (h: Header) => boolean, timeout = 5000) => {
		const deadline = Date.now() + timeout;
		for (;;) {
			const index = frames.findIndex(match);
			if (index >= 0) return frames.splice(index, 1)[0];
			if (closed || Date.now() > deadline) return undefined;
			await new Promise<void>((resolve) => {
				waiters.push(resolve);
				setTimeout(resolve, 50);
			});
		}
	};
	return {
		send: (header: Header, body?: Uint8Array) => socket.write(encodeFramedEnvelope(header, body)),
		next,
		closed: () => closed,
		end: () => socket.destroy(),
	};
}

const hello = (token: string, overrides: Header = {}) => ({
	t: "hello",
	protocol: SSP_PROTOCOL_MAJOR,
	minor: SSP_PROTOCOL_MINOR,
	role: "client",
	auth: token,
	features: [],
	compression: [],
	calls: 16,
	limits: sspSessionDefaults.limits,
	time: Date.now(),
	...overrides,
});

test("SSP hello negotiates the minor version and session limits, and refuses bad hellos with bye", async () => {
	await using clean = new AsyncDisposableStack();
	const host = await daemon(clean);
	const sock = host.layout.ownerSock;
	const token = host.discovery.ownerToken ?? "";

	const newer = await wire(sock);
	newer.send(
		hello(token, {
			minor: SSP_PROTOCOL_MINOR + 7,
			calls: 3,
			limits: { message: 65_536, decoded: 262_144 },
		}),
	);
	const ack = await newer.next((h) => h.t === "hello.ack");
	expect(ack?.minor).toBe(SSP_PROTOCOL_MINOR);
	expect(ack?.calls).toBe(3);
	expect(ack?.limits).toEqual({ message: 65_536, decoded: 262_144 });
	newer.send({ t: "call", id: 1, method: "host.status", params: {} });
	expect((await newer.next((h) => h.t === "res" && h.id === 1))?.ok).toBe(true);
	newer.send({ t: "call", id: 2, method: "host.status", params: { pad: "x".repeat(70_000) } });
	expect(await newer.next((h) => h.t === "bye")).toBeDefined();
	expect(newer.closed() || (await newer.next(() => false, 500)) === undefined).toBe(true);

	const older = await wire(sock);
	older.send(hello(token, { minor: 0 }));
	expect((await older.next((h) => h.t === "hello.ack"))?.minor).toBe(0);
	older.end();

	const major = await wire(sock);
	major.send(hello(token, { protocol: SSP_PROTOCOL_MAJOR + 1 }));
	expect(String((await major.next((h) => h.t === "bye"))?.reason)).toContain(
		`SSP/${SSP_PROTOCOL_MAJOR}`,
	);

	const malformed = await wire(sock);
	malformed.send({ t: "hello", protocol: SSP_PROTOCOL_MAJOR, role: "client", auth: token });
	expect(String((await malformed.next((h) => h.t === "bye"))?.reason)).toContain("Malformed hello");

	const zero = await wire(sock);
	zero.send(hello(token, { limits: { message: 0, decoded: 0 } }));
	expect(await zero.next((h) => h.t === "bye")).toBeDefined();
}, 30_000);

test("A continue resume with nothing to replay acks cleanly, stays connected and receives later Home changes", async () => {
	await using clean = new AsyncDisposableStack();
	const host = await daemon(clean);
	const sock = host.layout.ownerSock;
	const token = host.discovery.ownerToken ?? "";

	const first = await wire(sock);
	first.send(hello(token));
	await first.next((h) => h.t === "hello.ack");
	first.send({
		t: "call",
		id: 1,
		method: "account.op",
		params: { op: "setup", args: { ownerName: "Owner", timezone: "UTC" } },
	});
	const setup = (await first.next((h) => h.t === "res" && h.id === 1)) ?? {};
	expect(setup.ok).toBe(true);
	const accountId = String((setup.result as { result: { accountId: string } }).result.accountId);
	const channel = `home:${accountId}`;
	first.send({ t: "sub", sid: 1, channel });
	const fresh = await first.next((h) => h.t === "snap" && h.sid === 1);
	const cursor = fresh?.cursor as { epoch: string; seq: number };
	expect(typeof cursor.epoch).toBe("string");
	first.end();

	const resumed = await wire(sock);
	resumed.send(hello(token));
	await resumed.next((h) => h.t === "hello.ack");
	resumed.send({ t: "sub", sid: 7, channel, from: { epoch: cursor.epoch, seq: cursor.seq } });
	const snap = (await resumed.next((h) => h.t === "snap" && h.sid === 7)) ?? {};
	expect(snap.mode).toBe("continue");
	expect((snap.cursor as { seq: number }).seq).toBe(cursor.seq);
	resumed.send({ t: "ack", sid: 7, n: cursor.seq });
	resumed.send({ t: "ping", n: 41 });
	expect((await resumed.next((h) => h.t === "pong"))?.n).toBe(41);
	expect(await resumed.next((h) => h.t === "bye", 300)).toBeUndefined();

	resumed.send({
		t: "call",
		id: 3,
		method: "account.op",
		params: {
			op: "decision_open",
			args: {
				decisionId: "resume-probe",
				foldKey: "resume-probe",
				authority: "owner",
				question: "Keep the resumed session?",
				options: ["Yes", "No"],
			},
		},
	});
	expect((await resumed.next((h) => h.t === "res" && h.id === 3))?.ok).toBe(true);
	const update = await resumed.next((h) => h.t === "upd" && h.sid === 7);
	expect(update?.n).toBe(cursor.seq + 1);
	resumed.send({ t: "ack", sid: 7, n: cursor.seq + 1 });
	resumed.send({ t: "ping", n: 42 });
	expect((await resumed.next((h) => h.t === "pong"))?.n).toBe(42);
	resumed.send({ t: "call", id: 4, method: "account.read", params: { view: "decisions" } });
	const decisions = await resumed.next((h) => h.t === "res" && h.id === 4);
	expect(JSON.stringify(decisions?.result)).toContain("Keep the resumed session?");
	expect(resumed.closed()).toBe(false);
	resumed.end();
}, 30_000);
