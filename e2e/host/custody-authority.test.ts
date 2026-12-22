import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CustodyAuthority,
	capabilityAllowedInCustodyState,
	makeCustodyAuthority,
	readCustodyStateSync,
} from "@hudson/host/custody-authority";
import { bringOwnWork } from "@hudson/project/move-owner";
import { RefusalSignal } from "@hudson/project/refusals";
import { reserveSitting } from "@hudson/project/sittings";
import { openProjectDatabase } from "@hudson/project/storage";
import { HostPrincipalId, OwnerPrincipalId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("Slice 2: CustodyAuthority, FencedWriteTx capability tables, and HostPrincipalId/OwnerPrincipalId split", () => {
	test("CustodyAuthority enforces exhaustive capability tables across Active, Paused, DrainingRunnerFinish, and Moved", async () => {
		const dir = makeTempDir("hh-custody-auth-");
		const dbPath = join(dir, "project.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const conn = yield* openProjectDatabase(dbPath);
					const now = 1_760_000_000_000;
					yield* conn.writeImmediate((tx) => {
						tx.run(
							`INSERT INTO project_meta(id, account_id, name, goal, status, home_host_id, home_epoch, op_seq, version, settings_json, created_at, updated_at)
							 VALUES('proj_01J9MANT000000000000000101', 'acct_aaaaaaaaaaaaaaaaaaaaaaaaaa', 'Alpha', 'Ship', 'active', 'host_aaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 1, 1, '{}', ?, ?)`,
							now,
							now,
						);
					});

					const authorityLayer = Layer.succeed(
						CustodyAuthority,
						makeCustodyAuthority({
							maintenanceConnection: (_scope, work) => work(conn),
						}),
					);

					const withAuthority = <A>(
						cap:
							| "owner_instruction"
							| "studio_sitting"
							| "studio_direction"
							| "runner_finish"
							| "maintenance_migration",
						fn: () => A,
					) =>
						Effect.gen(function* () {
							const auth = yield* CustodyAuthority;
							return yield* auth.withHomeWrite("proj_01J9MANT000000000000000101", cap, () => fn());
						}).pipe(Effect.provide(authorityLayer), Effect.result);

					expect(
						capabilityAllowedInCustodyState(
							{ _tag: "DrainingRunnerFinish", homeHostId: "h", homeEpoch: 1 },
							"runner_finish",
						),
					).toBe(true);
					expect(
						capabilityAllowedInCustodyState(
							{ _tag: "DrainingRunnerFinish", homeHostId: "h", homeEpoch: 1 },
							"owner_instruction",
						),
					).toBe(false);

					const activeOk = yield* withAuthority("owner_instruction", () => "ok");
					expect(activeOk._tag).toBe("Success");

					yield* conn.writeImmediate((tx) => {
						tx.run("UPDATE project_meta SET status = 'paused'");
					});
					expect(yield* conn.readQueryOnly((tx) => readCustodyStateSync(tx)._tag)).toBe("Paused");
					expect((yield* withAuthority("owner_instruction", () => "ok"))._tag).toBe("Success");
					expect((yield* withAuthority("studio_direction", () => "no"))._tag).toBe("Failure");

					yield* conn.writeImmediate((tx) => {
						tx.run("UPDATE project_meta SET status = 'draining'");
					});
					expect(yield* conn.readQueryOnly((tx) => readCustodyStateSync(tx)._tag)).toBe(
						"DrainingRunnerFinish",
					);
					expect((yield* withAuthority("runner_finish", () => "ok"))._tag).toBe("Success");
					expect((yield* withAuthority("owner_instruction", () => "no"))._tag).toBe("Failure");
					expect((yield* withAuthority("studio_sitting", () => "no"))._tag).toBe("Failure");

					for (const movedStatus of ["migrating", "moved", "released"] as const) {
						yield* conn.writeImmediate((tx) => {
							tx.run("UPDATE project_meta SET status = ?", movedStatus);
						});
						expect(yield* conn.readQueryOnly((tx) => readCustodyStateSync(tx)._tag)).toBe("Moved");
						const denied = yield* withAuthority("owner_instruction", () => "no");
						expect(denied._tag).toBe("Failure");
						if (denied._tag === "Failure") {
							const cause =
								typeof denied.failure === "object" &&
								denied.failure !== null &&
								"cause" in denied.failure
									? (denied.failure as { readonly cause?: unknown }).cause
									: denied.failure;
							expect(cause).toBeInstanceOf(RefusalSignal);
						}
						expect((yield* withAuthority("maintenance_migration", () => "ok"))._tag).toBe(
							"Success",
						);
					}
				}),
			),
		);
	});

	test("instruction.save and studio.direct refuse writes once project_meta transitions to migrating/moved", async () => {
		await using clean = new AsyncDisposableStack();
		const { endpoint } = startResponses(() => "Acknowledged.");
		clean.defer(() => endpoint.stop(true));
		const mission = await startMissionProject(clean, endpoint.url.origin, 1);
		const host = mission.home;
		const projectDbPath = join(host.home, "projects", `${projectId}.sqlite`);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const conn = yield* openProjectDatabase(projectDbPath);
					yield* conn.writeImmediate((tx) => {
						tx.run("UPDATE project_meta SET status = 'migrating'");
					});
				}),
			),
		);

		let instructionErr: unknown;
		try {
			await host.call("instruction.save", {
				scope: projectId,
				instructionId: null,
				version: 0,
				body: {
					words: "Always run checks",
					example: "Before pushing",
					except: "Never skip tests",
					until: null,
				},
			});
		} catch (error) {
			instructionErr = error;
		}
		expect(instructionErr).toBeDefined();
		expect(String(instructionErr)).toMatch(/migrating|wrong_home|conflict|moved/iu);

		let studioErr: unknown;
		try {
			await host.call("studio.direct", {
				scope: projectId,
				placeId: "place_1",
				goal: "Change direction",
				evidence: "Board notes",
			});
		} catch (error) {
			studioErr = error;
		}
		expect(studioErr).toBeDefined();
		expect(String(studioErr)).toMatch(/migrating|wrong_home|conflict|moved/iu);
	});

	test("bringOwnWork migrates sittings and owner-scoped tables dynamically from HostPrincipalId to OwnerPrincipalId", async () => {
		const dir = makeTempDir("hh-move-owner-");
		const dbPath = join(dir, "project.sqlite");
		const fromHostPrincipal = Schema.decodeSync(HostPrincipalId)("p_aaaaaaaaaaaaaaaaaaaa");
		const toOwnerPrincipal = Schema.decodeSync(OwnerPrincipalId)("p_bbbbbbbbbbbbbbbbbbbb");
		const now = 1_760_000_000_000;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const conn = yield* openProjectDatabase(dbPath);
					yield* conn.writeImmediate((tx) => {
						reserveSitting(
							tx,
							{
								owner: fromHostPrincipal,
								placeId: "place_design",
								source: "thr_01J9MANT000000000000000201",
								threadId: "thr_01J9MANT000000000000000202",
								who: { name: "Designer", role: "contributor", remembers: true },
							},
							now,
						);
						tx.run(
							`INSERT INTO document_drafts(owner, base, blocks_json, clashes_json, revision, updated_ms)
							 VALUES(?, 1, '[]', '[]', 1, ?)`,
							fromHostPrincipal,
							now,
						);
					});

					yield* bringOwnWork(conn, fromHostPrincipal, toOwnerPrincipal);

					const sittingOwner = yield* conn.readQueryOnly((tx) =>
						tx.get<{ readonly owner: string }>("SELECT owner FROM sittings LIMIT 1"),
					);
					const draftOwner = yield* conn.readQueryOnly((tx) =>
						tx.get<{ readonly owner: string }>("SELECT owner FROM document_drafts LIMIT 1"),
					);
					expect(sittingOwner?.owner).toBe(toOwnerPrincipal);
					expect(draftOwner?.owner).toBe(toOwnerPrincipal);
				}),
			),
		);
	});
});
