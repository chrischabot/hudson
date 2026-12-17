import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProjectBriefings } from "@hudson/client/project";
import {
	executiveRoom,
	executiveRoomRead,
	READ_ONLY_EXECUTIVE_ROOM_OPS,
} from "@hudson/project/executive-room";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { encodeUlidAt } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import {
	makeProjectHomeService,
	openProjectDatabase,
	type ProjectGrantClaims,
	signProjectGrantToken,
} from "../src/index.ts";

const tempRoots: string[] = [];

afterEach(() => {
	for (let root = tempRoots.pop(); root !== undefined; root = tempRoots.pop()) {
		rmSync(root, { recursive: true, force: true });
	}
});

function makeTempDir(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	chmodSync(root, 0o700);
	tempRoots.push(root);
	return root;
}

describe("Plan 036 roomBriefings batching & guest_tracker invariants", () => {
	test("readProjectBriefings drains 65 settled briefings in 2 RPCs (50 + 15) and handles >256 KiB byte caps without stalling", async () => {
		const root = makeTempDir("hh-plan036-project-");
		const projectId = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
		const hostId = `host_${"a".repeat(26)}`;
		const ownerThread = "thr_01J9MANT000000000000000098";
		const opsThread = "thr_01J9MANT000000000000000099";
		const key = crypto.getRandomValues(new Uint8Array(32));

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const conn = yield* openProjectDatabase(join(root, "project.sqlite"));
					const service = yield* makeProjectHomeService(conn, { grantVerifyKey: key });
					const baseOwner: ProjectGrantClaims = {
						issuer: "hudson:host:primary",
						actorId: "owner_1",
						seat: "owner",
						threadId: ownerThread,
						projectId,
						homeEpoch: 1,
						hostId,
						audience: ["owner"],
						allowedOps: ["*"],
					};
					const initToken = yield* Effect.promise(() => signProjectGrantToken(baseOwner, key));
					const initOutcome = yield* service.apply({
						requestId: "req-init-036",
						op: "project_init",
						args: { projectId, name: "Plan 036 Project", homeHostId: hostId },
						grant: baseOwner,
						grantToken: initToken,
					});
					expect(initOutcome.status, JSON.stringify(initOutcome)).toBe("ok");
					const applySigned = (
						op: string,
						args: Record<string, unknown>,
						grant: ProjectGrantClaims,
					) =>
						Effect.gen(function* () {
							const scopedGrant = { ...grant, allowedOps: [op] };
							const grantToken = yield* Effect.promise(() =>
								signProjectGrantToken(scopedGrant, key),
							);
							const out = yield* service.apply({
								op,
								args,
								grant: scopedGrant,
								grantToken,
								requestId: Bun.randomUUIDv7(),
							});
							expect(out.status, `${op}: ${JSON.stringify(out)}`).toBe("ok");
						});

					const systemGrant: ProjectGrantClaims = {
						...baseOwner,
						seat: "system",
					};
					for (let i = 0; i < 65; i++) {
						const missionId = encodeUlidAt(
							1_700_000_000_000 + i,
							crypto.getRandomValues(new Uint8Array(16)),
						);
						const missionThreadId =
							"thr_" +
							encodeUlidAt(1_700_000_000_000 + i, crypto.getRandomValues(new Uint8Array(16)));
						yield* applySigned(
							"mission_dispatch",
							{
								brief: `Mission ${i}`,
								targetHostId: hostId,
								audience: ["owner"],
								causeKey: sha256Hex(canonicalJson({ i, missionId })),
								opsThreadId: opsThread,
								missionId,
								missionThreadId,
							},
							systemGrant,
						);
						const missionGrant: ProjectGrantClaims = {
							...baseOwner,
							seat: "mission",
							actorId: missionThreadId,
							threadId: missionThreadId,
							generation: 1,
							seatId: `mission:${missionId}`,
							workspace: `threads/${missionThreadId}/workspace`,
							actorPlacement: { hostId, epoch: 1 },
						};
						yield* applySigned(
							"mission_settle",
							{
								missionId,
								generation: 1,
								revision: 1,
								packet: {
									missionId,
									generation: 1,
									outcome: "succeeded",
									outcome_summary: `Completed mission ${i}`,
									metrics_delta: [],
									goal_progress: [],
									risks_and_stalls: [],
									decisions_needed: [],
									strategic_fact_candidates: [],
									audience: ["owner"],
									artifact_refs: [],
								},
							},
							missionGrant,
						);
					}

					let rpcCalls = 0;
					const pageSizes: number[] = [];
					const feed = yield* Effect.promise(() =>
						readProjectBriefings(
							projectId,
							async (after, cursor) => {
								rpcCalls++;
								const page = await Effect.runPromise(
									cursor
										? conn.readQueryOnly((tx) =>
												executiveRoomRead(
													tx,
													projectId,
													"room_briefings",
													{ cursor: JSON.parse(cursor) },
													1_700_000_001_000,
												),
											)
										: conn.writeImmediate((tx) =>
												executiveRoom(
													tx,
													projectId,
													"room_briefings",
													{ after },
													1_700_000_001_000,
												),
											),
								);
								pageSizes.push((page.rows as unknown[]).length);
								return page;
							},
							0,
						),
					);
					expect(rpcCalls).toBe(2);
					expect(pageSizes).toEqual([50, 15]);
					expect(feed?.packets).toHaveLength(65);
					expect(feed?.seq).toBe(65);

					yield* conn.writeImmediate((tx) => {
						const hugePacket = JSON.stringify({
							missionId: encodeUlidAt(
								1_700_000_100_000,
								crypto.getRandomValues(new Uint8Array(16)),
							),
							generation: 1,
							outcome: "succeeded",
							outcome_summary: "x".repeat(270_000),
							metrics_delta: [],
							goal_progress: [],
							risks_and_stalls: [],
							decisions_needed: [],
							strategic_fact_candidates: [],
							audience: ["owner"],
							artifact_refs: [],
						});
						const smallPacket = JSON.stringify({
							missionId: encodeUlidAt(
								1_700_000_100_001,
								crypto.getRandomValues(new Uint8Array(16)),
							),
							generation: 1,
							outcome: "succeeded",
							outcome_summary: "small-after-huge",
							metrics_delta: [],
							goal_progress: [],
							risks_and_stalls: [],
							decisions_needed: [],
							strategic_fact_candidates: [],
							audience: ["owner"],
							artifact_refs: [],
						});
						tx.run(
							"INSERT INTO executive_briefings(event_key,packet) VALUES(?,?),(?,?)",
							"huge-event-key",
							hugePacket,
							"small-event-key",
							smallPacket,
						);
					});

					const hugeDrainSizes: number[] = [];
					const hugeFeed = yield* Effect.promise(() =>
						readProjectBriefings(
							projectId,
							async (after, cursor) => {
								const page = await Effect.runPromise(
									conn.readQueryOnly((tx) =>
										executiveRoomRead(
											tx,
											projectId,
											"room_briefings",
											cursor
												? { cursor: JSON.parse(cursor) }
												: { after, cursor: { head: 67, cursor: 65 } },
											1_700_000_002_000,
										),
									),
								);
								hugeDrainSizes.push((page.rows as unknown[]).length);
								return page;
							},
							65,
						),
					);
					expect(hugeDrainSizes).toEqual([1, 1]);
					expect(hugeFeed?.packets.map((p) => p.outcome_summary)).toEqual(["small-after-huge"]);
				}),
			),
		);
	});

	test("guest_tracker preserves single-source output and supports batched sources under readQueryOnly", async () => {
		const root = makeTempDir("hh-plan036-guests-");
		const projectId = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAW";
		const hostId = "host_primary";
		const ownerThread = "thr_01J1ABCDEFGHJKMNPQRSTVWXYZ";
		const key = crypto.getRandomValues(new Uint8Array(32));
		const sourceKeys = generateKeyPairSync("ed25519");
		const publicKey = sourceKeys.publicKey
			.export({ type: "spki", format: "der" })
			.toString("base64url");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const conn = yield* openProjectDatabase(join(root, "guests.sqlite"));
					const service = yield* makeProjectHomeService(conn, { grantVerifyKey: key });
					const owner: ProjectGrantClaims = {
						issuer: "hudson:host:primary",
						actorId: "owner_1",
						seat: "owner",
						threadId: ownerThread,
						projectId,
						homeEpoch: 1,
						hostId,
						audience: ["owner", "*"],
						allowedOps: ["*"],
					};
					const initToken = yield* Effect.promise(() => signProjectGrantToken(owner, key));
					const initOutcome = yield* service.apply({
						requestId: "req-init-guests",
						op: "project_init",
						args: { projectId, name: "Guest Batch Project", homeHostId: hostId },
						grant: owner,
						grantToken: initToken,
					});
					expect(initOutcome.status).toBe("ok");

					yield* conn.writeImmediate((tx) => {
						const digests = new Map<string, string>();
						for (const source of ["src-alpha", "src-beta"]) {
							const configured = executiveRoom(
								tx,
								projectId,
								"signal_profile",
								{
									source,
									ingress: "mcp",
									audience: ["owner"],
									quietThrough: 1,
									digestThrough: 2,
									digestAnchorMs: 0,
									cadenceMs: 60000,
									reason: "Track guest RSVPs",
									options: ["Accept", "Ignore"],
									recommendation: "Accept",
								},
								1000,
							) as { profileDigest: string };
							digests.set(source, configured.profileDigest);
							executiveRoom(tx, projectId, "room_source", { source, publicKey }, 1000);
						}
						const sendGuest = (
							source: string,
							id: string,
							guest: string,
							status: "accepted" | "tentative",
						) => {
							const profileDigest = digests.get(source);
							if (!profileDigest) {
								throw new Error(`Missing profile digest for ${source}`);
							}
							const signal = {
								source,
								profileDigest,
								id,
								fingerprint: source,
								severity: 1 as const,
								class: "event" as const,
								subject: `RSVP from ${guest}`,
								guest: { id: guest, observedMs: 1000, status },
							};
							executiveRoom(
								tx,
								projectId,
								"room_signal",
								{
									signal,
									signature: sign(
										null,
										Buffer.from(canonicalJson([projectId, signal])),
										sourceKeys.privateKey,
									).toString("base64url"),
								},
								1000,
							);
						};
						sendGuest("src-alpha", "occ-a1", "alice@example.test", "accepted");
						sendGuest("src-beta", "occ-b1", "bob@example.test", "tentative");
					});

					expect(READ_ONLY_EXECUTIVE_ROOM_OPS.has("guest_tracker")).toBe(true);
					const single = yield* conn.readQueryOnly((tx) =>
						executiveRoomRead(tx, projectId, "guest_tracker", { source: "src-alpha" }, 2000),
					);
					expect(single).toEqual({
						guests: [{ guest: "alice@example.test", status: "accepted", occurrence: "occ-a1" }],
					});

					const batched = yield* conn.readQueryOnly((tx) =>
						executiveRoomRead(
							tx,
							projectId,
							"guest_tracker",
							{ sources: ["src-alpha", "src-beta"] },
							2000,
						),
					);
					expect(batched).toEqual({
						guests: [
							{
								source: "src-alpha",
								guest: "alice@example.test",
								status: "accepted",
								occurrence: "occ-a1",
							},
							{
								source: "src-beta",
								guest: "bob@example.test",
								status: "tentative",
								occurrence: "occ-b1",
							},
						],
						bySource: {
							"src-alpha": [
								{ guest: "alice@example.test", status: "accepted", occurrence: "occ-a1" },
							],
							"src-beta": [
								{ guest: "bob@example.test", status: "tentative", occurrence: "occ-b1" },
							],
						},
					});
				}),
			),
		);
	});
});
