import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { mintPrefixedId, mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import { startDaemonRuntime } from "../src/index.ts";

function makeTempHome(prefix: string): { readonly root: string; readonly home: string } {
	const root = mkdtempSync(join(tmpdir(), prefix));
	chmodSync(root, 0o700);
	const home = join(root, "home");
	mkdirSync(home, { mode: 0o700 });
	return { root, home };
}

interface OwnerSspClient {
	readonly call: (
		method: string,
		params?: Record<string, unknown>,
	) => Promise<
		| { readonly ok: true; readonly result: unknown }
		| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
	>;
	readonly close: () => void;
}

function connectOwnerSsp(socketPath: string, authToken: string): Promise<OwnerSspClient> {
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
						call: (method, params = {}) =>
							new Promise((resolveCall) => {
								const id = nextId++;
								pending.set(id, resolveCall);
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

describe("DIR-04 invariants", () => {
	test("guard.stats excludes denied confirmations and expired offers, and suppresses undated offers matching an active expiresAt preauth (but not an expired preauth)", async () => {
		const { root, home } = makeTempHome("hudson-dir04-");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const daemon = yield* startDaemonRuntime({
							homePath: home,
							version: "1.0.0",
							autoSpawnRunners: false,
							sspWebSocket: false,
							reconcileIntervalMs: 60_000,
							diskPressureIntervalMs: 60_000,
							deliveryPollIntervalMs: 60_000,
							schedulerIntervalMs: 60_000,
						});
						const client = yield* Effect.promise(() =>
							connectOwnerSsp(daemon.discovery.ownerSock, daemon.discovery.ownerToken ?? ""),
						);
						try {
							const threadId = yield* mintPrefixedId("thr_");
							const created = yield* Effect.promise(() =>
								client.call("thread.create", { threadId, title: "Guard Stats Thread" }),
							);
							expect(created.ok).toBe(true);

							const nowMs = Date.now();
							const pastIso = new Date(nowMs - 60_000).toISOString();
							const futureIso = new Date(nowMs + 600_000).toISOString();
							const createdIso = new Date(nowMs - 120_000).toISOString();

							const denyId1 = yield* mintPrefixedId("int_");
							const denyId2 = yield* mintPrefixedId("int_");
							const expOfferId1 = yield* mintPrefixedId("int_");
							const expOfferId2 = yield* mintPrefixedId("int_");
							const allowId1 = yield* mintPrefixedId("int_");
							const allowId2 = yield* mintPrefixedId("int_");

							const denyOffer1 = yield* mintPrefixedId("pa_");
							const denyOffer2 = yield* mintPrefixedId("pa_");
							const expOfferPa1 = yield* mintPrefixedId("pa_");
							const expOfferPa2 = yield* mintPrefixedId("pa_");
							const allowOfferPa1 = yield* mintPrefixedId("pa_");
							const allowOfferPa2 = yield* mintPrefixedId("pa_");

							yield* daemon.store.setKv(`interactions:${threadId}`, {
								[denyId1]: {
									id: denyId1,
									threadId,
									status: "open",
									revision: 1,
									updatedAtMs: nowMs,
									payload: {
										kind: "policy.confirm",
										source: "judge",
										tool: "exec_command",
										title: "Drop database 1",
										reason: "Risky database drop",
										offer: {
											id: denyOffer1,
											kind: "action",
											pattern: "db.destroy",
											scope: { kind: "thread", thread: threadId },
											statement: "Allow dropping databases",
											source: { kind: "card", interaction: denyId1 },
											createdAt: createdIso,
										},
									},
								},
								[denyId2]: {
									id: denyId2,
									threadId,
									status: "open",
									revision: 1,
									updatedAtMs: nowMs,
									payload: {
										kind: "policy.confirm",
										source: "judge",
										tool: "exec_command",
										title: "Drop database 2",
										reason: "Risky database drop",
										offer: {
											id: denyOffer2,
											kind: "action",
											pattern: "db.destroy",
											scope: { kind: "thread", thread: threadId },
											statement: "Allow dropping databases",
											source: { kind: "card", interaction: denyId2 },
											createdAt: createdIso,
										},
									},
								},
								[expOfferId1]: {
									id: expOfferId1,
									threadId,
									status: "open",
									revision: 1,
									updatedAtMs: nowMs,
									payload: {
										kind: "policy.confirm",
										source: "judge",
										tool: "exec_command",
										title: "Expired offer 1",
										reason: "Expired",
										offer: {
											id: expOfferPa1,
											kind: "action",
											pattern: "vcs.force",
											scope: { kind: "thread", thread: threadId },
											statement: "Allow force push",
											source: { kind: "card", interaction: expOfferId1 },
											expiresAt: pastIso,
											createdAt: createdIso,
										},
									},
								},
								[expOfferId2]: {
									id: expOfferId2,
									threadId,
									status: "open",
									revision: 1,
									updatedAtMs: nowMs,
									payload: {
										kind: "policy.confirm",
										source: "judge",
										tool: "exec_command",
										title: "Expired offer 2",
										reason: "Expired",
										offer: {
											id: expOfferPa2,
											kind: "action",
											pattern: "vcs.force",
											scope: { kind: "thread", thread: threadId },
											statement: "Allow force push",
											source: { kind: "card", interaction: expOfferId2 },
											expiresAt: pastIso,
											createdAt: createdIso,
										},
									},
								},
								[allowId1]: {
									id: allowId1,
									threadId,
									status: "open",
									revision: 1,
									updatedAtMs: nowMs,
									payload: {
										kind: "policy.confirm",
										source: "judge",
										tool: "exec_command",
										title: "Delete file 1",
										reason: "Destructive delete",
										offer: {
											id: allowOfferPa1,
											kind: "action",
											pattern: "fs.delete",
											scope: { kind: "thread", thread: threadId },
											statement: "Allow deleting files",
											source: { kind: "card", interaction: allowId1 },
											createdAt: createdIso,
										},
									},
								},
								[allowId2]: {
									id: allowId2,
									threadId,
									status: "open",
									revision: 1,
									updatedAtMs: nowMs,
									payload: {
										kind: "policy.confirm",
										source: "judge",
										tool: "exec_command",
										title: "Delete file 2",
										reason: "Destructive delete",
										offer: {
											id: allowOfferPa2,
											kind: "action",
											pattern: "fs.delete",
											scope: { kind: "thread", thread: threadId },
											statement: "Allow deleting files",
											source: { kind: "card", interaction: allowId2 },
											createdAt: createdIso,
										},
									},
								},
							});

							for (const [interactionId, decision] of [
								[denyId1, "deny"],
								[denyId2, "deny"],
								[expOfferId1, "allow_once"],
								[expOfferId2, "allow_once"],
								[allowId1, "allow_once"],
								[allowId2, "allow_once"],
							] as const) {
								const answered = yield* Effect.promise(() =>
									client.call("interaction.answer", {
										threadId,
										interactionId,
										revision: 1,
										resolution: { kind: "approval", decision },
									}),
								);
								expect(answered.ok).toBe(true);
							}

							const statsBefore = yield* Effect.promise(() =>
								client.call("guard.stats", { scope: { kind: "thread", thread: threadId } }),
							);
							expect(statsBefore.ok).toBe(true);
							if (statsBefore.ok) {
								const res = statsBefore.result as {
									readonly counters: { readonly answers: Record<string, number> };
									readonly suggestions: readonly {
										readonly count: number;
										readonly preauth: { readonly pattern?: string };
									}[];
								};
								expect(res.counters.answers).toEqual({ allow: 4, deny: 2 });
								expect(res.suggestions).toHaveLength(1);
								expect(res.suggestions[0]?.preauth.pattern).toBe("fs.delete");
								expect(res.suggestions[0]?.count).toBe(2);
							}

							const expiredPreauthId = yield* mintPrefixedId("pa_");
							const setExpired = yield* Effect.promise(() =>
								client.call("preauth.set", {
									preauth: {
										id: expiredPreauthId,
										kind: "action",
										pattern: "fs.delete",
										scope: { kind: "thread", thread: threadId },
										statement: "Allow deleting files",
										source: { kind: "settings" },
										expiresAt: pastIso,
										createdAt: createdIso,
									},
								}),
							);
							expect(setExpired.ok).toBe(true);

							const statsAfterExpired = yield* Effect.promise(() =>
								client.call("guard.stats", { scope: { kind: "thread", thread: threadId } }),
							);
							expect(statsAfterExpired.ok).toBe(true);
							if (statsAfterExpired.ok) {
								const res = statsAfterExpired.result as {
									readonly suggestions: readonly {
										readonly count: number;
										readonly preauth: { readonly pattern?: string };
									}[];
								};
								expect(res.suggestions).toHaveLength(1);
								expect(res.suggestions[0]?.preauth.pattern).toBe("fs.delete");
							}

							const activePreauthId = yield* mintPrefixedId("pa_");
							const setActive = yield* Effect.promise(() =>
								client.call("preauth.set", {
									preauth: {
										id: activePreauthId,
										kind: "action",
										pattern: "fs.delete",
										scope: { kind: "thread", thread: threadId },
										statement: "Allow deleting files",
										source: { kind: "settings" },
										expiresAt: futureIso,
										createdAt: createdIso,
									},
								}),
							);
							expect(setActive.ok).toBe(true);

							const statsAfterActive = yield* Effect.promise(() =>
								client.call("guard.stats", { scope: { kind: "thread", thread: threadId } }),
							);
							expect(statsAfterActive.ok).toBe(true);
							if (statsAfterActive.ok) {
								const res = statsAfterActive.result as { readonly suggestions: readonly unknown[] };
								expect(res.suggestions).toEqual([]);
							}
						} finally {
							client.close();
						}
					}),
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});
