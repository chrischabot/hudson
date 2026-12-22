import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openProjectDatabase } from "@hudson/project/storage";
import * as Effect from "effect/Effect";
import { projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const VALID_ACCOUNT_TAGS = new Set(["Ready", "Reconnect", "Limited", "NotEligible"]);

describe("End-to-end live daemon hardening journey (CustodyAuthority, PolicyAccountView, open-world threads)", () => {
	test("owner SSP enforces discriminated inference.policy.get, open-world model thread creation, and active->migrating->active custody fencing", async () => {
		await using clean = new AsyncDisposableStack();
		const { endpoint } = startResponses(() => "Acknowledged.");
		clean.defer(() => endpoint.stop(true));
		const mission = await startMissionProject(clean, endpoint.url.origin, 1);
		const host = mission.home;
		const projectDbPath = join(host.home, "projects", `${projectId}.sqlite`);

		const policy = (await host.call("inference.policy.get", { projectId })) as {
			readonly revision: number;
			readonly account: { readonly _tag: string; readonly profileId: string } | null;
			readonly roles: readonly unknown[];
			readonly models: readonly unknown[];
		};
		expect(typeof policy.revision).toBe("number");
		if (policy.account !== null) {
			expect(VALID_ACCOUNT_TAGS.has(policy.account._tag)).toBe(true);
			expect(typeof policy.account.profileId).toBe("string");
		}
		expect(Array.isArray(policy.roles)).toBe(true);

		const createdThread = (await host.call("thread.create", {
			threadId: "thr_01J9MANT000000000000009901",
			projectId,
			kind: "project",
			role: "project-manager",
			title: "Open-world model journey",
			modelId: "claude-sonnet-9-preview",
		})) as { readonly threadId: string };
		expect(createdThread.threadId).toBe("thr_01J9MANT000000000000009901");

		await host.call("project.op", {
			projectId,
			op: "executive_principal_set",
			args: {
				role: "manager",
				threadId: createdThread.threadId,
				audience: ["owner", "manager"],
				placement: { hostId: host.hostId, epoch: 1 },
			},
		});

		const savedActive = (await host.call("instruction.save", {
			scope: projectId,
			instructionId: null,
			version: 0,
			body: {
				words: "Always run bun run ready before pushing",
				example: "Verify static checks and affected suites",
				except: "Never skip safety gates",
				until: null,
			},
		})) as { readonly instructions: readonly { readonly instructionId: string }[] };
		expect(savedActive.instructions).toHaveLength(1);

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

		let fencedInstructionErr: unknown;
		try {
			await host.call("instruction.save", {
				scope: projectId,
				instructionId: null,
				version: 0,
				body: {
					words: "Should fail while migrating",
					example: "Must be fenced",
					except: "None",
					until: null,
				},
			});
		} catch (error) {
			fencedInstructionErr = error;
		}
		expect(fencedInstructionErr).toBeDefined();
		expect(String(fencedInstructionErr)).toMatch(/migrating|wrong_home|conflict|moved/iu);

		let fencedStudioErr: unknown;
		try {
			await host.call("studio.direct", {
				scope: projectId,
				placeId: "place_journey_1",
				goal: "Must not write while migrating",
				evidence: "CustodyAuthority gate",
			});
		} catch (error) {
			fencedStudioErr = error;
		}
		expect(fencedStudioErr).toBeDefined();
		expect(String(fencedStudioErr)).toMatch(/migrating|wrong_home|conflict|moved/iu);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const conn = yield* openProjectDatabase(projectDbPath);
					yield* conn.writeImmediate((tx) => {
						tx.run("UPDATE project_meta SET status = 'active'");
					});
				}),
			),
		);

		const savedAfterRestore = (await host.call("instruction.save", {
			scope: projectId,
			instructionId: null,
			version: 0,
			body: {
				words: "Writes resume cleanly once custody returns to active",
				example: "Post-recovery edit",
				except: "None",
				until: null,
			},
		})) as { readonly instructions: readonly { readonly instructionId: string }[] };
		expect(savedAfterRestore.instructions).toHaveLength(2);
	}, 30_000);
});
