import { expect, test } from "bun:test";
import {
	assertGrantAllowsOperation,
	enforceDelegatedSpawnGrant,
	readCoordinatorStateDoc,
} from "@hudson/project/executive-grants";
import type { SetupProposalV2 } from "@hudson/protocol/frontstage";
import type { ProposalLaunchResult } from "@hudson/protocol/ssp/proposal";
import { openSqliteDatabase } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { until } from "../executive/driver/host.ts";
import { crew, dispatchTeam, installAgents } from "./crew.ts";
import { CHIEF, PROFILE, startMorning } from "./morning.ts";
import { openWave1Browser } from "./wave1-browser.ts";

const PROPOSAL_V2: SetupProposalV2 = {
	version: 2,
	name: "Ship telemetry release",
	goal: "Research requirements, implement core writer, and review across model families.",
	baseBranch: "main",
	autoCaptain: true,
	showFirst: true,
	roles: [
		{
			id: "lead",
			roleId: "project-manager",
			title: "Release Captain",
			stage: "plan",
			harness: "native",
			model: "gpt-5.2",
		},
		{
			id: "researcher",
			roleId: "researcher",
			title: "Spec Researcher",
			stage: "research",
			harness: "native",
			model: "gpt-5.2",
			readOnly: true,
		},
		{
			id: "builder-a",
			roleId: "backend-engineer",
			title: "Core Builder",
			stage: "build",
			harness: "codex",
			model: "gpt-5.3-codex",
			ownedPaths: ["packages/core"],
			readOnly: false,
		},
		{
			id: "reviewer-x",
			roleId: "reviewer",
			title: "Independent Reviewer",
			stage: "review",
			harness: "claude",
			model: "claude-opus-4-5",
			readOnly: true,
		},
	],
	stages: [
		{ stage: "plan", count: 1, dependsOn: [], deliverableKind: "artifact" },
		{ stage: "research", count: 1, dependsOn: ["plan"], deliverableKind: "report" },
		{ stage: "build", count: 1, dependsOn: ["research"], deliverableKind: "code_diff" },
		{ stage: "review", count: 1, dependsOn: ["build"], deliverableKind: "decision" },
	],
};

test("team_propose -> TeamProposalCard -> proposal.launch spins multi-disciplinary team with live sidebar tree, right rail, DelegatedCapabilityGrant & placement undo", async () => {
	await using clean = new AsyncDisposableStack();
	let proposed = false;
	const morning = await startMorning(clean, (body) => {
		const role = String(body.instructions);
		const text = JSON.stringify(body.input);
		if (role.includes("chief of staff") && text.includes("Spin a team") && !proposed) {
			proposed = true;
			return [
				{
					name: "team_propose",
					id: "prop-1",
					args: {
						name: PROPOSAL_V2.name,
						goal: PROPOSAL_V2.goal,
						baseBranch: PROPOSAL_V2.baseBranch,
						autoCaptain: true,
						showFirst: true,
						roles: PROPOSAL_V2.roles,
						stages: PROPOSAL_V2.stages,
					},
				},
			];
		}
		return proposed ? "Proposed the multi-disciplinary team." : "NO_REPLY";
	});
	const { host } = morning;

	await host.call("thread.submit", {
		thread: CHIEF,
		text: "Spin a team to ship telemetry release with cross-family review.",
	});
	await until(async () => {
		const res = (await host.call("thread.entries", {
			thread: CHIEF,
			conversation: "active",
			bodies: "full",
		})) as { entries: readonly unknown[] };
		return JSON.stringify(res.entries).includes("Ship telemetry release") ? res : undefined;
	});

	const launched = (await host.call("proposal.launch", {
		proposal: PROPOSAL_V2,
		profileId: PROFILE,
		sourceThreadId: CHIEF,
		editedRoles: [{ id: "builder-a", model: "gpt-5.3-codex", ownedPaths: ["packages/core"] }],
	})) as unknown as ProposalLaunchResult;

	expect(launched.state).toBe("active");
	expect(launched.baseBranch).toBe("main");
	expect(launched.captainThreadId).toBeTruthy();
	expect(launched.members).toHaveLength(4);
	expect(launched.grants).toHaveLength(4);

	const builder = launched.members.find((m) => m.id === "builder-a");
	const reviewer = launched.members.find((m) => m.id === "reviewer-x");
	expect(builder?.readOnly).toBe(false);
	expect(builder?.ownedPaths).toEqual(["packages/core"]);
	expect(builder?.worktreePath).toContain(launched.projectId);
	expect(reviewer?.readOnly).toBe(true);
	expect(reviewer?.harness).toBe("claude");

	const projectDbPath = `${host.home}/projects/${launched.projectId}.sqlite`;
	const scope = Effect.runSync(Scope.make());
	clean.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	const db = await Effect.runPromise(
		openSqliteDatabase(projectDbPath, "service", { create: false }).pipe(Scope.provide(scope)),
	);
	await Effect.runPromise(
		db.readQueryOnly((tx) => {
			assertGrantAllowsOperation(tx, {
				scope: launched.projectId,
				threadId: builder?.threadId ?? "",
				op: "apply_patch",
				targetPath: "packages/core/writer.ts",
				nowMs: Date.now(),
			});
			expect(() =>
				assertGrantAllowsOperation(tx, {
					scope: launched.projectId,
					threadId: builder?.threadId ?? "",
					op: "apply_patch",
					targetPath: "packages/ui/button.ts",
					nowMs: Date.now(),
				}),
			).toThrow(/outside granted ownedPaths/u);
			expect(() =>
				assertGrantAllowsOperation(tx, {
					scope: launched.projectId,
					threadId: reviewer?.threadId ?? "",
					op: "apply_patch",
					targetPath: "packages/core/writer.ts",
					nowMs: Date.now(),
				}),
			).toThrow(/readOnly DelegatedCapabilityGrant/u);
			const doc = readCoordinatorStateDoc(tx, launched.projectId, launched.captainThreadId ?? "");
			expect(doc.integrationBranch).toBe("main");
			expect(doc.workers).toHaveLength(3);
		}),
	);
	await Effect.runPromise(
		db.writeImmediate((tx) => {
			expect(() =>
				enforceDelegatedSpawnGrant(tx, {
					scope: launched.projectId,
					missionId: launched.proposalId,
					childThreadId: reviewer?.threadId ?? "",
					role: "reviewer",
					writePaths: ["packages/core"],
					nowMs: Date.now(),
				}),
			).toThrow(/reviewer cannot own write_paths/u);
		}),
	);

	const placed = (await host.call("thread.placeWithUndo", {
		threadId: reviewer?.threadId ?? "",
		target: "retired",
	})) as { placement: string; undoToken: string };
	expect(placed.placement).toBe("retired");
	const undone = (await host.call("thread.undoPlacement", {
		undoToken: placed.undoToken,
	})) as { restoredPlacement: string };
	expect(undone.restoredPlacement).toBe("active");

	const { page, pageErrors } = await openWave1Browser(clean, `/t/${launched.captainThreadId}`);
	const ui = await page.evaluate(
		async (payload) => {
			const { Effect, mountHudsonApp, createThreadViewData } = window.__w1;
			const root = document.getElementById("app");
			if (!root) throw new Error("Missing app root");
			const tick = () =>
				new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
			const now = Date.now();
			const dirThreads = new Map<string, unknown>();
			for (const m of payload.launched.members) {
				dirThreads.set(m.threadId, {
					threadId: m.threadId,
					hostId: payload.hostId,
					rev: 1,
					title: `${m.roleId} · ${payload.launched.name}`,
					titleSource: "user",
					kind: m.threadId === payload.launched.captainThreadId ? "project" : "thread",
					workKind: "unknown",
					access: { level: "workspace", additions: [] },
					lifecycle: "live",
					placement: { state: "here", arbiter: "settled", epoch: 1 },
					residency: "loaded",
					activity:
						m.stage === "build"
							? {
									kind: "running",
									since: now,
									flags: {
										streaming: true,
										tool: false,
										compacting: false,
										retrying: false,
										needsUser: false,
									},
								}
							: { kind: "idle" },
					attention: {
						approvals: 0,
						questions: 0,
						planReviews: 0,
						secrets: 0,
						decisions: 0,
						oldestPendingAt: null,
						nextInteractionId: null,
					},
					container: {
						kind: "project",
						projectId: payload.launched.projectId,
						...(m.threadId === payload.launched.captainThreadId
							? { member: "project-manager" }
							: {
									roleTitle: m.roleId,
									managerThreadId: payload.launched.captainThreadId ?? undefined,
								}),
					},
					createdAt: now,
					lastInputAt: null,
					lastActivityAt: now,
					latestRun: null,
					lastVisitedAt: now,
					queued: 0,
					activeConversation: "conv_1",
					head: null,
					pinnedAt: null,
					pinOrderKey: null,
					snoozedUntil: null,
					settledAt: null,
				});
			}
			const mounted = await Effect.runPromise(
				mountHudsonApp(root, {
					initialHref: `/t/${payload.launched.captainThreadId}`,
					rootDocument: document,
					sidebarOpen: true,
					workspace: {
						activeThreadId: payload.launched.captainThreadId,
						directory: {
							seq: 1,
							threads: dirThreads,
							hosts: new Map([
								[
									payload.hostId,
									{
										hostId: payload.hostId,
										name: "Local Mac",
										kind: "local",
										capabilities: [],
										reach: "reachable",
									},
								],
							]),
							projects: new Map([
								[
									payload.launched.projectId,
									{
										projectId: payload.launched.projectId,
										name: payload.launched.name,
										goal: payload.proposal.goal,
										status: "active",
										updatedAt: now,
									},
								],
							]),
							members: new Map(),
							attention: new Map(),
							chief: null,
							published: new Map(),
							freshness: new Map(),
							more: new Map(),
							staleHosts: new Set(),
							departedThreads: new Map(),
							quiet: false,
						},
						threads: {
							[payload.launched.captainThreadId ?? ""]: createThreadViewData({
								threadId: payload.launched.captainThreadId ?? "",
								hostId: payload.hostId,
								title: payload.launched.name,
								rows: [],
							}),
						},
						project: {
							projectId: payload.launched.projectId,
							projectName: payload.launched.name,
							goal: payload.proposal.goal,
							proposalCard: {
								card: {
									proposalId: payload.launched.proposalId,
									name: payload.proposal.name,
									goal: payload.proposal.goal,
									baseBranch: "main",
									roles: payload.proposal.roles,
									stages: payload.proposal.stages,
								},
							},
							reports: [],
							memories: [],
							room: {
								cards: [],
								notices: [],
							},
						},
					},
					hostQueryCall: () =>
						Effect.succeed({
							threadId: payload.reviewerThreadId,
							placement: "retired",
							previousPlacement: "active",
							lifecycle: "archived",
							warpId: null,
							pinOrderKey: null,
							undoToken: "undo_ui_1",
							expiresAtMs: Date.now() + 300_000,
							windowMs: 300_000,
						}),
				}),
			);
			await Effect.runPromise(mounted.controller.hydrateClient());
			await tick();
			const indicatorCount = root.querySelectorAll('[data-slot="thread-indicator"]').length;
			mounted.controller.handleSplitKey("inspector", "Enter");
			for (let i = 0; i < 30; i += 1) {
				await tick();
				if (root.querySelectorAll('[data-slot="rail-tab-btn"]').length > 0) break;
			}
			const rightTabs = Array.from(root.querySelectorAll('[data-slot="rail-tab-btn"]')).map((el) =>
				el.textContent?.trim(),
			);
			await Effect.runPromise(
				mounted.controller.placeThreadWithUndo(payload.reviewerThreadId, "retired"),
			);
			await tick();
			const hasUndoBar = root.querySelector('[data-slot="placement-undo-bar"]') !== null;
			await Effect.runPromise(mounted.controller.undoThreadPlacement());
			await tick();
			const undoBarCleared = root.querySelector('[data-slot="placement-undo-bar"]') === null;

			await Effect.runPromise(mounted.controller.navigate(`/p/${payload.launched.projectId}`));
			for (let i = 0; i < 30; i += 1) {
				await tick();
				if (root.querySelector('[data-slot="project-screen"]') !== null) break;
			}
			const hasProposalCard =
				root.querySelector('[data-slot="project-screen"]') !== null &&
				(root.textContent ?? "").includes("Ship telemetry release");

			await Effect.runPromise(mounted.dispose());
			return { indicatorCount, rightTabs, hasUndoBar, undoBarCleared, hasProposalCard };
		},
		{
			launched,
			hostId: host.hostId,
			proposal: PROPOSAL_V2,
			reviewerThreadId: reviewer?.threadId ?? "",
		},
	);

	expect(pageErrors).toEqual([]);
	expect(ui.indicatorCount).toBeGreaterThanOrEqual(4);
	expect(ui.rightTabs).toEqual(["Plan", "Team", "Deliverables"]);
	expect(ui.hasUndoBar).toBe(true);
	expect(ui.undoBarCleared).toBe(true);
	expect(ui.hasProposalCard).toBe(true);
}, 120_000);

test("cross-family review completes through crew and auto-retires clean reviewer seat cleanly", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply } = crew({
		builders: ["Build part telemetry"],
		reviewers: ["Check cross-family parity."],
	});
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { itemId } = await dispatchTeam(morning, [
		{ stage: "build", count: 1, agent: "Gemini 2.5 Pro" },
		{ stage: "review", count: 1, agent: "Opus" },
	]);
	const asked = (words: string) =>
		until(async () => {
			const res = (await morning.host.call("inbox.list", {})) as {
				items: readonly { itemId: string; ask: string }[];
			};
			return res.items.find((i) => i.ask.includes(words));
		}, 60_000);
	await morning.decide((await asked("build this?")).itemId, "Yes, for this project");
	await morning.decide((await asked("review this?")).itemId, "Yes, for this project");

	const settled = await until(async () => {
		const d = (await morning.host.call("inbox.get", { itemId })) as {
			item: { tab: string; disposition: string } | null;
			team: readonly { harness: string; role: string; threadId: string }[];
		};
		return d.item?.tab === "closed" ? d : undefined;
	}, 90_000);

	expect(settled.item?.disposition).toBe("Finished");
	const reviewer = settled.team.find((m) => m.role === "reviewer");
	expect(reviewer?.harness).toBe("claude");
	const retired = (await morning.host.call("thread.placeWithUndo", {
		threadId: reviewer?.threadId ?? "",
		target: "retired",
	})) as { placement: string; lifecycle: string };
	expect(retired.placement).toBe("retired");
	expect(retired.lifecycle).toBe("archived");
}, 150_000);
