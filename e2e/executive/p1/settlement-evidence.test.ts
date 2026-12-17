import { expect, test } from "bun:test";
import { join } from "node:path";
import {
	openProjectHomeScoped,
	type ProjectGrantClaims,
	signProjectGrantToken,
} from "@hudson/project/home";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import { startHost } from "../driver/host.ts";
import { opsThreadId, profileId, projectId } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

async function provisionOps(clean: AsyncDisposableStack) {
	const { endpoint } = startResponses(() => "Ready.");
	clean.defer(() => endpoint.stop(true));
	const home = await startHost(endpoint.url.origin);
	clean.defer(home.stop);
	const hosts = [home];
	const ops = home;
	const peers = await Promise.all(
		hosts.map(async (h) => ({
			hostId: h.hostId,
			publicKey: (await h.call("host.identity")).signingPublicJwk,
			socketPath: join(h.home, "mission.sock"),
		})),
	);
	for (const h of hosts)
		await h.call("mission.network.configure", {
			projectId,
			homeHostId: home.hostId,
			profileId,
			ops: { threadId: opsThreadId, hostId: ops.hostId, epoch: 1 },
			peers: peers.filter((p) => p.hostId !== h.hostId),
		});
	expect(
		await home.call("project.op", {
			projectId,
			op: "project_init",
			args: { name: "Signed evidence" },
		}),
	).toMatchObject({ status: "applied" });
	expect(
		await home.call("project.op", {
			projectId,
			op: "executive_principal_set",
			args: {
				role: "ops",
				threadId: opsThreadId,
				placement: { hostId: ops.hostId, epoch: 1 },
				audience: ["owner"],
			},
		}),
	).toMatchObject({ status: "applied" });
	for (const h of hosts) await h.crash();
	return { home, ops, path: join(home.home, "projects", `${projectId}.sqlite`) };
}

function signedSubmit(
	home: Effect.Success<ReturnType<typeof openProjectHomeScoped>>,
	host: string,
	key: Uint8Array,
) {
	return (
		seat: ProjectGrantClaims["seat"],
		actor: string,
		op: string,
		args: Record<string, unknown>,
		requestId: string = Bun.randomUUIDv7(),
	) =>
		Effect.gen(function* () {
			const grant: ProjectGrantClaims = {
				issuer: host,
				projectId,
				hostId: host,
				actorId: actor,
				threadId: actor,
				seat,
				...(seat === "ops" || seat === "mission"
					? {
							generation:
								typeof args.generation === "number" && seat === "mission" ? args.generation : 1,
							seatId: `${seat}:${seat === "ops" ? projectId : args.missionId}`,
							workspace: `threads/${actor}/workspace`,
						}
					: {}),
				actorPlacement: { hostId: host, epoch: 1 },
				homeEpoch: 1,
				audience: ["owner"],
				allowedOps: [op],
			};
			const grantToken = yield* Effect.promise(() => signProjectGrantToken(grant, key));
			const outcome = yield* home.apply({ op, args, grant, grantToken, requestId });
			if (outcome.status !== "ok") throw new Error(JSON.stringify(outcome));
			return outcome.result;
		});
}

test(
	"owner briefing publishes the durable failed receipt when the signed settlement misstates member evidence",
	async () => {
		await using clean = new AsyncDisposableStack();
		const admitted = await provisionOps(clean);
		const host = admitted.home.hostId,
			key = crypto.getRandomValues(new Uint8Array(32)),
			missionId = "01J9MANT000000000000000091",
			thread = `thr_${missionId}`,
			child = "thr_01J9MANT000000000000000092",
			barrierId = "01J9MANT000000000000000093";
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(admitted.path, {
						grantVerifyKey: key,
						expectedIssuer: host,
					});
					const submit = signedSubmit(home, host, key);
					yield* submit("ops", opsThreadId, "mission_dispatch", {
						missionId,
						opsThreadId,
						missionThreadId: thread,
						causeKey: "audited",
						brief: "Collect evidence",
						targetHostId: host,
						audience: ["owner"],
					});
					const ref = { missionId, generation: 1 },
						member = { childRunId: "actual-run", childThreadId: child };
					yield* submit("mission", thread, "spawn_agent", {
						...ref,
						barrierId,
						parentTaskId: 1,
						deadlineMs: Date.now() + 60000,
						contract: {
							...member,
							targetHostId: host,
							epoch: 1,
							role: "leaf",
							remainingDepth: 0,
							message: "Verify",
							write_paths: [],
						},
					});
					const requestId = Bun.randomUUIDv7(),
						evidenceDigest = "a".repeat(64);
					const receipt = yield* submit(
						"staff",
						child,
						"mission_member_result",
						{
							...ref,
							...member,
							barrierId,
							requestId,
							childEpoch: 1,
							outcome: "failed",
							evidenceDigest,
						},
						requestId,
					);
					const falseOutcome = {
						generation: 1,
						run: member.childRunId,
						outcome: "succeeded",
						evidenceDigest: "b".repeat(64),
					};
					yield* submit("mission", thread, "mission_settle", {
						...ref,
						revision: receipt.revision,
						packet: {
							...ref,
							outcome: "succeeded",
							outcome_summary: "Verification finished.",
							member_outcomes: [falseOutcome, { ...falseOutcome, run: "invented-run" }],
							metrics_delta: [],
							goal_progress: [],
							risks_and_stalls: [],
							decisions_needed: [],
							strategic_fact_candidates: [],
							audience: ["owner"],
							artifact_refs: [],
						},
					});
					const events = yield* home.read({ view: "events", callerAudience: ["owner"] });
					const result = events.page.items.find(
						(row) =>
							typeof row === "object" && row !== null && "op" in row && row.op === "mission_settle",
					);
					expect(result).toMatchObject({
						changes: [
							{
								packet: {
									member_outcomes: [
										{
											generation: 1,
											run: member.childRunId,
											outcome: "failed",
											evidenceDigest: sha256Hex(canonicalJson(["failed", 1, evidenceDigest])),
										},
									],
								},
							},
						],
					});
					expect(JSON.stringify(result)).not.toContain("invented-run");
				}),
			),
		);
	},
	{ timeout: 60_000 },
);
