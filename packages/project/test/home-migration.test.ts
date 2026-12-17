import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	advanceMissionPlacement,
	drainMissionOutbox,
	type MissionDelivery,
} from "@hudson/project/mission-routing";
import { canonicalJson } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import {
	openAccountHomeScoped,
	openProjectHomeScoped,
	type ProjectGrantClaims,
	signProjectGrantToken,
} from "../src/index.ts";
import { ACCOUNT_SCHEMA_V1_DDL, PROJECT_SCHEMA_V1_DDL } from "./fixtures/schema-v1-ddl.ts";

for (const kind of ["project", "account"] as const) {
	test(
		"a populated v1 " +
			kind +
			" Home preserves its owner and replays a signed mission after H2 migration",
		async () => {
			const dir = await mkdtemp(join(tmpdir(), "hudson-h1-"));
			await using clean = new AsyncDisposableStack();
			clean.defer(() => rm(dir, { recursive: true, force: true }));
			const file = join(dir, `${kind}.sqlite`);
			const id = `${kind === "project" ? "proj_" : "acct_"}01J9MANT000000000000000071`;
			const host = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa",
				ops = "thr_01J9MANT000000000000000072";
			const db = new Database(file, { create: true });
			try {
				await chmod(file, 0o600);
				for (const ddl of kind === "project" ? PROJECT_SCHEMA_V1_DDL : ACCOUNT_SCHEMA_V1_DDL)
					db.exec(ddl);
				db.query("INSERT INTO schema_meta VALUES('schema_kind',?),('schema_version','1')").run(
					kind,
				);
				if (kind === "project")
					db.query(
						"INSERT INTO project_meta(id,account_id,name,goal,status,home_host_id,home_epoch,op_seq,version,settings_json,created_at,updated_at) VALUES(?,'acct_legacy','Existing home','Stored goal','active',?,1,0,1,'{}',1,1)",
					).run(id, host);
				else
					db.query("INSERT INTO account_meta VALUES(?,?,?,'Existing owner','UTC',1,1,1)").run(
						id,
						ops,
						host,
					);
			} finally {
				db.close();
			}
			const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
				"sign",
				"verify",
			]);
			const audience = `hudson:${kind}:${id}`;
			const grant: ProjectGrantClaims = {
				issuer: host,
				projectId: id,
				hostId: host,
				actorId: ops,
				threadId: ops,
				seat: "ops",
				seatId: `ops:${id}`,
				generation: 1,
				workspace: `threads/${ops}/workspace`,
				actorPlacement: { hostId: host, epoch: 1 },
				homeEpoch: 1,
				audience: ["owner"],
				allowedOps: ["mission_dispatch"],
			};
			const grantToken = await signProjectGrantToken(grant, pair.privateKey, {
				jwtAudience: audience,
			});
			const operation = {
				requestId: Bun.randomUUIDv7(),
				grantToken,
				grant,
				op: "mission_dispatch",
				args: {
					missionId: "01J9MANT000000000000000073",
					missionThreadId: "thr_01J9MANT000000000000000073",
					opsThreadId: ops,
					causeKey: "legacy-home",
					brief: "Investigate after upgrade.",
					targetHostId: host,
					audience: ["owner"],
				},
			};
			const options = {
				expectedIssuer: host,
				expectedAudience: audience,
				grantVerifyKey: pair.publicKey,
			};
			const deliveries: MissionDelivery[] = [];
			const openHome = Effect.gen(function* () {
				if (kind === "project") return yield* openProjectHomeScoped(file, options);
				const service = yield* openAccountHomeScoped(file, options);
				return { connection: service.connection, apply: service.applyMission };
			});
			const open = (request = operation) =>
				Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const home = yield* openHome;
							const response = yield* home.apply(request);
							yield* drainMissionOutbox(home.connection, (d) =>
								Effect.sync(() => {
									deliveries.push(d);
									return true;
								}),
							);
							return response;
						}),
					),
				);
			const owner: ProjectGrantClaims = {
				...grant,
				seat: "system",
				allowedOps: ["executive_principal_set"],
			};
			const initGrant = await signProjectGrantToken(owner, pair.privateKey, {
				jwtAudience: audience,
			});
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const command = {
							op: "executive_principal_set",
							requestId: Bun.randomUUIDv7(),
							grant: owner,
							grantToken: initGrant,
							args: { role: "ops", threadId: ops, audience: ["owner"] },
						};
						const home = yield* openHome;
						expect((yield* home.apply(command)).status).toBe("refused");
						command.requestId = Bun.randomUUIDv7();
						yield* home.connection.writeImmediate((tx) =>
							tx.run(
								"INSERT INTO seat_changes(scope,seat,thread,request_id,command,generation,ready,source_args,fence_plan,operation) VALUES(?,?,?,?,?,1,1,?,'[]','executive_principal_set')",
								id,
								`ops:${id}`,
								ops,
								command.requestId,
								canonicalJson({ ...command.args, placement: { hostId: host, epoch: 1 } }),
								canonicalJson(command.args),
							),
						);
						expect((yield* home.apply(command)).status).toBe("ok");
					}),
				),
			);
			const { actorPlacement, ...unplaced } = grant;
			const rejected = async (claims: ProjectGrantClaims) => {
				const token = await signProjectGrantToken(claims, pair.privateKey, {
					jwtAudience: audience,
				});
				expect(await open({ ...operation, grant: claims, grantToken: token })).toMatchObject({
					status: "refused",
					code: "invalid_grant",
				});
			};
			await rejected(unplaced);
			expect(await open()).toMatchObject({ status: "ok", replayed: false });
			await rejected(unplaced);
			await rejected({ ...grant, actorPlacement: { hostId: host, epoch: 2 } });
			expect(await open()).toMatchObject({ status: "ok", replayed: true });
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]).toMatchObject({ kind: "dispatch", hostId: host, generation: 1 });
			const destination = "host_bbbbbbbbbbbbbbbbbbbbbbbbbb";
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const home = yield* openHome;
						expect(
							yield* advanceMissionPlacement(home.connection, ops, host, 1, destination, host),
						).toBe(true);
					}),
				),
			);
			await rejected(grant);
			const movedGrant = { ...grant, actorPlacement: { hostId: destination, epoch: 2 } };
			expect(
				await open({
					...operation,
					grant: movedGrant,
					grantToken: await signProjectGrantToken(movedGrant, pair.privateKey, {
						jwtAudience: audience,
					}),
				}),
			).toMatchObject({ status: "ok", replayed: true });
			const reopened = new Database(file);
			try {
				expect(
					reopened
						.query(
							kind === "project"
								? "SELECT name AS original FROM project_meta"
								: "SELECT owner_name AS original FROM account_meta",
						)
						.get(),
				).toEqual({ original: kind === "project" ? "Existing home" : "Existing owner" });
				expect(reopened.query("SELECT count(*) AS n FROM mission_outbox").get()).toEqual({ n: 1 });
				expect(() =>
					reopened
						.query(
							"INSERT INTO schema_meta(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO NOTHING",
						)
						.run("1"),
				).toThrow("Home writer requires schema version 2");
			} finally {
				reopened.close();
			}
		},
	);
}
