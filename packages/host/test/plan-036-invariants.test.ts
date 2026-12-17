import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { mintUuidv7 } from "@hudson/shared/identity";
import { openThreadJournal } from "@hudson/store";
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

describe("plan-036 invariants", () => {
	test("read-only executive room ops, room_log, and cursor-paged room_briefings execute via homeRead with 0 signGrant calls, and attestMemoryChange batches 3 spans in 1 child process", async () => {
		const { root, home } = makeTempHome("hudson-p036-");
		const projectId = "proj_01J9MANT000000000000000020";
		const frontThreadId = "thr_01J9MANT000000000000000098";
		const altManagerId = "thr_01J9MANT000000000000000097";
		const opsThreadId = "thr_01J9MANT000000000000000020";
		const profileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
		const keyPair = generateKeyPairSync("ed25519");
		const publicKey = keyPair.publicKey
			.export({ type: "spki", format: "der" })
			.toString("base64url");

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
						const client = yield* Effect.acquireRelease(
							Effect.promise(() =>
								connectOwnerSsp(daemon.discovery.ownerSock, daemon.discovery.ownerToken ?? ""),
							),
							(c) => Effect.sync(() => c.close()),
						);

						const netRes = yield* Effect.promise(() =>
							client.call("mission.network.configure", {
								projectId,
								profileId,
								homeHostId: daemon.identity.hostId,
								ops: { threadId: opsThreadId, hostId: daemon.identity.hostId, epoch: 1 },
								peers: [],
							}),
						);
						expect(netRes.ok).toBe(true);

						const initRes = yield* Effect.promise(() =>
							client.call("project.op", {
								projectId,
								op: "project_init",
								args: { name: "Plan 036 Home" },
							}),
						);
						expect(initRes.ok).toBe(true);

						const createFront = yield* Effect.promise(() =>
							client.call("thread.create", {
								threadId: frontThreadId,
								projectId,
								kind: "project",
								role: "project-manager",
							}),
						);
						expect(createFront.ok).toBe(true);

						const seatRes = yield* Effect.promise(() =>
							client.call("project.op", {
								projectId,
								op: "executive_principal_set",
								args: {
									role: "manager",
									threadId: frontThreadId,
									audience: ["owner", "manager"],
									placement: { hostId: daemon.identity.hostId, epoch: 1 },
								},
							}),
						);
						expect(seatRes, JSON.stringify(seatRes)).toMatchObject({ ok: true });

						const threadDir = join(home, "threads", frontThreadId);
						const journal = yield* openThreadJournal({
							directory: threadDir,
							runner: {
								hostId: daemon.identity.hostId,
								runnerInstanceId: "run_01ARZ3NDEKTSV4RRFFQ69G5FAV",
								runnerVersion: "1.0.0-test",
							},
							init: {
								threadId: frontThreadId,
								accountId: daemon.identity.principalId,
								kind: "project",
								lifecycle: "active",
								title: "Plan 036 Front",
								titleSource: "auto",
								projectId,
								staffId: null,
								role: "project-manager",
								compactionProfile: "default",
								accessJson: JSON.stringify({ privacy: "normal" }),
								hostId: daemon.identity.hostId,
								placementEpoch: 1,
								placementState: "active",
								createdMs: 1_700_000_000_000,
							},
						});
						const submissions = [
							["Plan 036 span one alpha", "req-p036-1"],
							["Plan 036 span two beta", "req-p036-2"],
							["Plan 036 span three gamma", "req-p036-3"],
						] as const;
						const spans: Record<string, unknown>[] = [];
						for (const [i, [text, requestId]] of submissions.entries()) {
							const subBody = {
								text,
								sender: { kind: "owner_device", humanVerified: true, publicKey },
								data: { historyAudience: ["owner"], roomRequest: requestId },
							};
							const signature = sign(
								null,
								Buffer.from(canonicalJson(subBody)),
								keyPair.privateKey,
							).toString("base64url");
							const subOutcome = yield* journal.commitBatch(
								[
									{
										_tag: "SubmitInput",
										conversationId: 1,
										requestId,
										kind: "input",
										status: "queued",
										payloadJson: JSON.stringify({ ...subBody, signature }),
										createdMs: 1_700_000_000_000 + i,
									},
								],
								(applied) => applied.outcomes[0],
							);
							const submissionId =
								subOutcome._tag === "Committed" && subOutcome.value?._tag === "SubmitInput"
									? subOutcome.value.submissionId
									: 0;
							const entryOutcome = yield* journal.commitBatch(
								[
									{
										_tag: "AppendEntry",
										conversationId: 1,
										kind: "user",
										searchText: text,
										payloadJson: JSON.stringify({ requestId, text }),
									},
								],
								(applied) =>
									applied.outcomes[0]?._tag === "AppendEntry" ? applied.outcomes[0].entryId : 0,
							);
							const entryId = entryOutcome._tag === "Committed" ? entryOutcome.value : 0;
							yield* journal.commitBatch(
								[
									{
										_tag: "SettleSubmissions",
										submissionIds: [submissionId],
										status: "placed",
										placedEntryId: entryId,
										settledMs: 1_700_000_000_010 + i,
									},
								],
								() => true,
							);
							const hitRes = yield* Effect.promise(() =>
								client.call("project.op", {
									projectId,
									op: "history_search",
									args: { threadId: frontThreadId, query: text },
								}),
							);
							expect(hitRes.ok).toBe(true);
							if (hitRes.ok) {
								const hits = (
									hitRes.result as { result: { hits: { span: Record<string, unknown> }[] } }
								).result.hits;
								const firstHit = hits[0];
								if (!firstHit) throw new Error("Expected at least one history_search hit");
								spans.push(firstHit.span);
							}
						}
						yield* journal.finish;
						expect(spans).toHaveLength(3);

						const originalSpawn = Bun.spawn;
						let spawnCount = 0;
						Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
							spawnCount++;
							return originalSpawn(...args);
						}) as typeof Bun.spawn;

						let saveRes: Awaited<ReturnType<typeof client.call>>;
						try {
							saveRes = yield* Effect.promise(() =>
								client.call("project.op", {
									projectId,
									op: "memory_write",
									args: {
										action: "save",
										entryId: "wiki-p036-1",
										expectedRevision: 0,
										category: "knowledge",
										subject: "Plan 036 Wiki",
										text: "Batched wiki content",
										source_spans: spans,
									},
								}),
							);
							expect(saveRes.ok).toBe(true);
							expect(spawnCount).toBe(1);
						} finally {
							Bun.spawn = originalSpawn;
						}

						const roomSeat = {
							thread: frontThreadId,
							host: daemon.identity.hostId,
							epoch: 1,
							generation: 1,
						};

						const originalSign = crypto.subtle.sign.bind(crypto.subtle);
						let signCalls = 0;
						crypto.subtle.sign = (async (...args: Parameters<typeof crypto.subtle.sign>) => {
							signCalls++;
							return originalSign(...args);
						}) as typeof crypto.subtle.sign;

						try {
							const backstage = yield* Effect.promise(() =>
								client.call("project.op", {
									projectId,
									op: "room_backstage",
									args: { roomSeat, offset: 0 },
								}),
							);
							expect(backstage, JSON.stringify(backstage)).toMatchObject({
								ok: true,
								result: { status: "applied" },
							});
							const wikiId = String(
								(
									backstage as {
										ok: true;
										result: { result: { memory: { id: string }[] } };
									}
								).result.result.memory[0]?.id,
							);
							const readCalls = [
								["room_bind", { thread: frontThreadId, host: daemon.identity.hostId, epoch: 1 }],
								["room_log_access", { roomSeat, thread: frontThreadId }],
								["room_log", { roomSeat, thread: frontThreadId, offset: 0, charOffset: 0 }],
								["room_backstage", { roomSeat, offset: 0 }],
								["room_wiki", { roomSeat, id: wikiId, offset: 0 }],
								["room_setup_state", { roomSeat }],
								["signal_ledger", {}],
								["investigator_status", {}],
								["guest_tracker", { sources: ["src-1", "src-2"] }],
								["room_briefings", { roomSeat, cursor: { head: 0, cursor: 0 } }],
							] as const;
							for (const [op, args] of readCalls) {
								const r = yield* Effect.promise(() =>
									client.call("project.op", { projectId, op, args }),
								);
								expect(r, `${op}: ${JSON.stringify(r)}`).toMatchObject({
									ok: true,
									result: { status: "applied" },
								});
							}
							const proofMiss = yield* Effect.promise(() =>
								client.call("project.op", {
									projectId,
									op: "room_proof",
									args: { roomSeat, id: "missing-proof", offset: 0 },
								}),
							);
							expect(proofMiss.ok).toBe(false);
							expect(signCalls).toBe(0);
						} finally {
							crypto.subtle.sign = originalSign;
						}

						const originalSpawn2 = Bun.spawn;
						spawnCount = 0;
						Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
							spawnCount++;
							return originalSpawn2(...args);
						}) as typeof Bun.spawn;
						try {
							spawnCount = 0;
							const badTokenRes = yield* Effect.promise(() =>
								client.call("project.op", {
									projectId,
									op: "history_read",
									grantToken: "invalid-token",
									args: { threadId: frontThreadId, entryId: 1 },
								}),
							);
							expect(badTokenRes.ok).toBe(false);
							expect(spawnCount).toBe(0);

							yield* Effect.promise(() =>
								client.call("thread.create", {
									threadId: altManagerId,
									projectId,
									kind: "project",
									role: "project-manager",
								}),
							);
							const altGrantRes = yield* Effect.promise(() =>
								client.call("project.op", {
									projectId,
									op: "executive_principal_set",
									args: {
										role: "manager",
										expectedGeneration: 1,
										threadId: altManagerId,
										audience: ["owner", "manager"],
										placement: { hostId: daemon.identity.hostId, epoch: 1 },
									},
								}),
							);
							expect(altGrantRes.ok).toBe(true);
							const altToken = String(
								(altGrantRes as { ok: true; result: { result: { grantToken: string } } }).result
									.result.grantToken,
							);
							const revokeAlt = yield* Effect.promise(() =>
								client.call("project.op", {
									projectId,
									op: "executive_principal_revoke",
									args: { seatId: `manager:${projectId}`, generation: 2 },
								}),
							);
							expect(revokeAlt.ok).toBe(true);

							spawnCount = 0;
							const revokedReadRes = yield* Effect.promise(() =>
								client.call("project.op", {
									projectId,
									op: "history_read",
									grantToken: altToken,
									args: { threadId: frontThreadId, entryId: 1 },
								}),
							);
							expect(revokedReadRes.ok).toBe(false);
							expect(spawnCount).toBe(0);
						} finally {
							Bun.spawn = originalSpawn2;
						}
					}),
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);
});
