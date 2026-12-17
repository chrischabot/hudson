import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { join } from "node:path";
import { homeMoveTables } from "@hudson/project/move-tables";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { direct } from "../driver/direct.ts";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import {
	installFront,
	profileId,
	projectCli,
	projectId,
	startMissionProject,
} from "../driver/mission.ts";
import { pairedEdge } from "../driver/paired-edge.ts";
import { domainService } from "../fixtures/domain-service.ts";
import { startResponses } from "../fixtures/responses.ts";

test("Natural-language room messages dispatch missions and ops exposes mission_dispatch without memory_read", async () => {
	await using stack = new AsyncDisposableStack();
	let opsTools: string[] | undefined;
	let dispatchedMissionId: string | undefined;
	const provider = startResponses((body) => {
		const instructions = String(body.instructions ?? "");
		const inputs = (body.input ?? []) as {
			call_id?: string;
			output?: string;
			content?: { text?: string }[];
		}[];
		if (instructions.includes("Classify each supplied source")) {
			const sources = inputs.find((item) => Array.isArray(item.content));
			const supplied = JSON.parse(sources?.content?.[0]?.text ?? "[]") as unknown[];
			return JSON.stringify({
				findings: supplied.map((_: unknown, index: number) => ({
					index,
					status: "relevant",
					topic: "other",
					reference: null,
				})),
			});
		}
		if (instructions.includes("Coordinate missions")) {
			opsTools = ((body.tools ?? []) as { name?: string }[])
				.map((t) => t.name)
				.filter((name): name is string => typeof name === "string");
			return "Ops received the mission handoff.";
		}
		if (instructions.includes("You manage this project")) {
			const searchOut = inputs.find((r) => r.call_id === "find-nl" && r.output);
			const dispatchOut = inputs.find((r) => r.call_id === "dispatch-nl" && r.output);
			if (dispatchOut?.output) {
				const parsed = JSON.parse(dispatchOut.output) as { missionId?: string };
				dispatchedMissionId = parsed.missionId;
				return "Dispatched the mission to Ops.";
			}
			if (searchOut?.output) {
				const parsed = JSON.parse(searchOut.output) as
					| { owner_submission_ref?: Record<string, unknown> }[]
					| { hits?: { owner_submission_ref?: Record<string, unknown> }[] };
				const list = Array.isArray(parsed) ? parsed : (parsed.hits ?? []);
				const ref = list[0]?.owner_submission_ref;
				if (!ref) return "No owner submission found.";
				return [
					{
						id: "dispatch-nl",
						name: "mission_dispatch",
						args: {
							owner_submission_ref: ref,
							terms: {
								brief: "Prepare cloud provider comparison.",
								targetHostId: home.hostId,
								audience: ["owner", "manager"],
							},
						},
					},
				];
			}
			return [
				{
					id: "find-nl",
					name: "history_search",
					args: { threadId: front, query: "Compare three cloud providers" },
				},
			];
		}
		return "NO_REPLY";
	});
	stack.defer(() => provider.endpoint.stop(true));
	const { home, front } = await startMissionProject(
		stack,
		provider.endpoint.url.origin,
		1,
		undefined,
		projectId,
	);
	await installFront(home, projectId, front);
	const room = await chromeRoom(stack, home, front);
	const submitted = room.page.waitForResponse(
		(r) => r.url().endsWith("/room/submit") && r.request().method() === "POST",
	);
	await room.send("Compare three cloud providers for the migration.");
	expect((await submitted).status()).toBe(200);
	const missionId = await until(async () => dispatchedMissionId, 20000);
	expect(missionId).toBeTruthy();
	await until(async () => (opsTools ? true : undefined), 20000);
	expect(opsTools).toContain("mission_dispatch");
	expect(opsTools).not.toContain("memory_read");
	const pinnedTerms = {
		brief: "Explicit pinned brief.",
		targetHostId: home.hostId,
		audience: ["owner", "manager"],
	};
	const grantRes = await home.call("project.op", {
		projectId,
		op: "executive_principal_set",
		args: {
			role: "manager",
			threadId: front,
			audience: ["owner", "manager"],
			placement: { hostId: home.hostId, epoch: 1 },
			expectedGeneration: 1,
		},
	});
	const managerToken = String((grantRes.result as { grantToken: string }).grantToken);
	await expect(
		home.call("project.op", {
			projectId,
			op: "mission_dispatch",
			args: { terms: pinnedTerms, owner_quote: "approve" },
			grantToken: managerToken,
		}),
	).rejects.toThrow();
	await home.call("thread.submit", {
		thread: front,
		text: "Explicit dispatch instruction.",
		data: {
			historyAudience: ["manager", "owner"],
			objective: {
				operation: "mission_dispatch",
				target: projectId,
				payloadDigest: sha256Hex(canonicalJson({ scope: projectId, terms: pinnedTerms })),
			},
		},
	});
	const found = await until(async () => {
		const res = await home.call("project.op", {
			projectId,
			op: "history_search",
			args: { threadId: front, query: "Explicit dispatch instruction.", limit: 1 },
		});
		return (res.result as { hits: { submission?: Record<string, unknown> }[] }).hits[0]?.submission;
	});
	await expect(
		home.call("project.op", {
			projectId,
			op: "mission_dispatch",
			args: {
				terms: { ...pinnedTerms, brief: "Tampered brief." },
				owner_submission_ref: found,
			},
			grantToken: managerToken,
		}),
	).rejects.toThrow();
}, 45000);

test("Quiet guard refreshes after an expired overnight question, caps typing presence at 5 minutes, and blocks emergencyAllowed=false sources", async () => {
	await using stack = new AsyncDisposableStack();
	const provider = startResponses(() => "NO_REPLY");
	stack.defer(() => provider.endpoint.stop(true));
	const edge = pairedEdge(stack);
	const { home, front } = await startMissionProject(
		stack,
		provider.endpoint.url.origin,
		1,
		undefined,
		projectId,
		edge.config,
	);
	await installFront(home, projectId, front);
	const op = async (name: string, args: Record<string, unknown> = {}) =>
		(await home.call("project.op", { projectId, op: name, args })).result as Record<
			string,
			unknown
		>;
	const state = async () =>
		(await op("room_state")) as {
			cards: { id: string }[];
			notices: { id: string; class: string; body: Record<string, unknown> }[];
		};
	const keys = generateKeyPairSync("ed25519");
	await op("room_source", {
		source: "build-hook",
		publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
	});
	const sendSigned = (signal: Record<string, unknown>) =>
		op("room_signal", {
			signal,
			signature: sign(
				null,
				Buffer.from(canonicalJson([projectId, signal])),
				keys.privateKey,
			).toString("base64url"),
		});
	await op("decision_open", {
		decisionId: "overnight",
		foldKey: "overnight",
		authority: "owner",
		question: "Approve overnight item?",
		options: ["Yes", "No"],
	});
	await home.advance(16 * 60_000);
	await sendSigned({
		source: "build-hook",
		id: "evt-1",
		fingerprint: "fp-1",
		severity: 3,
		class: "event",
		subject: "Overnight build finished",
	});
	await home.advance(60_001);
	expect((await state()).notices.length).toBe(1);
	await op("decision_open", {
		decisionId: "morning",
		foldKey: "morning",
		authority: "owner",
		question: "Approve morning release?",
		options: ["Yes", "No"],
	});
	await sendSigned({
		source: "build-hook",
		id: "evt-2",
		fingerprint: "fp-2",
		severity: 3,
		class: "event",
		subject: "Morning routine update",
	});
	await home.advance(60_001);
	expect((await state()).notices.length).toBe(1);
	await home.advance(15 * 60_000);
	expect((await state()).notices.length).toBe(2);

	const noEmergencyKeys = generateKeyPairSync("ed25519");
	await op("room_source", {
		source: "noisy-webhook",
		publicKey: noEmergencyKeys.publicKey
			.export({ type: "spki", format: "der" })
			.toString("base64url"),
	});
	const configured = await op("signal_profile", {
		source: "noisy-webhook",
		ingress: "mcp",
		audience: ["owner", "manager"],
		quietThrough: 0,
		digestThrough: 5,
		digestAnchorMs: 0,
		cadenceMs: 60_000,
		reason: "Webhook activity",
		options: ["Inspect", "Ignore"],
		recommendation: "Inspect",
		emergencyAllowed: false,
	});
	await op("room_presence", { surface: "web-tab", typing: true });
	const noisySignal = {
		source: "noisy-webhook",
		id: "fake-emergency-1",
		fingerprint: "noisy-fp",
		severity: 5,
		class: "security",
		subject: "Claimed severity 5 security alert",
		profileDigest: String(configured.profileDigest),
	};
	const admittedNoisy = await op("room_signal", {
		signal: noisySignal,
		signature: sign(
			null,
			Buffer.from(canonicalJson([projectId, noisySignal])),
			noEmergencyKeys.privateKey,
		).toString("base64url"),
	});
	expect(admittedNoisy).toMatchObject({ tier: 2 });
	expect((await state()).notices.length).toBe(2);

	await sendSigned({
		source: "build-hook",
		id: "evt-3",
		fingerprint: "fp-3",
		severity: 3,
		class: "event",
		subject: "Queued during continuous typing",
	});
	for (let minute = 1; minute <= 4; minute++) {
		await home.advance(60_000);
		await op("room_presence", { surface: "web-tab", typing: true });
	}
	expect((await state()).notices.length).toBe(2);
	await home.advance(60_001);
	await op("room_presence", { surface: "web-tab", typing: true });
	const afterCap = await state();
	expect(
		afterCap.notices.some((n) => JSON.stringify(n).includes("Queued during continuous typing")),
	).toBe(true);
	expect(
		afterCap.notices.some((n) => JSON.stringify(n).includes("Claimed severity 5 security alert")),
	).toBe(true);
	await op("room_presence", { surface: "web-tab", typing: false });
	const freshHold = (await op("room_presence", { surface: "web-tab", typing: true })) as {
		expiresMs: number;
	};
	expect(freshHold.expiresMs).toBeGreaterThan(Date.now());
}, 45000);

for (const scope of [projectId, `acct_${"d".repeat(26)}`])
	test(`Home move preserves event_policy, calendar_windows, account routes/rules, and covers all Home tables for ${scope.slice(0, 4)}`, async () => {
		await using stack = new AsyncDisposableStack();
		const p = await executive(stack, { scope, hosts: 2 });
		const { home } = p;
		const dest = p.hosts[1];
		if (!dest) throw new Error("Expected second host");
		const target = scope.startsWith("acct_")
			? { kind: "account" as const, id: scope }
			: { kind: "project" as const, id: scope };
		await home.call("events.policy.set", {
			target,
			set: { timezone: "America/New_York", baseIntervalMs: 120000 },
		});
		let accountRuleId: string | undefined;
		if (scope.startsWith("acct_")) {
			const createdRule = (await home.call("events.rule.put", {
				target,
				rule: {
					kind: "severity",
					priority: 10,
					match: { provider: "sentry" },
					action: { severity: 4 },
				},
			})) as { ruleId: string };
			accountRuleId = createdRule.ruleId;
		}
		const dbFile = scope.startsWith("acct_") ? "account.sqlite" : `${scope}.sqlite`;
		const sourceDbPath = join(home.home, "projects", dbFile);
		const calendar = domainService(stack);
		await calendar.configure(home.home, scope, ["calendar"]);
		const now = Date.now();
		calendar.records.set("calendar", [
			{
				id: "focus-1",
				title: "Deep work block",
				revision: "1",
				evidence: "calendar",
				attributes: {
					start: now + 10 * 60_000,
					end: now + 3_600_000,
					showAs: "focus",
					status: "confirmed",
				},
			},
		]);
		await home.advance(5 * 60_000);
		await dest.advance(5 * 60_000);
		await until(async () => (calendar.reads.includes("calendar") ? true : undefined), 20000);
		await until(async () => {
			const checkDb = new Database(sourceDbPath, { readonly: true });
			try {
				const row = checkDb
					.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM calendar_windows")
					.get();
				return (row?.c ?? 0) > 0 ? true : undefined;
			} finally {
				checkDb.close();
			}
		}, 20000);
		if (scope.startsWith("acct_")) {
			await home.call("mission.network.configure", {
				projectId,
				profileId,
				homeHostId: home.hostId,
				peers: [],
			});
			await home.call("project.op", {
				projectId,
				op: "project_init",
				args: { accountId: scope, name: "Route source", goal: "Declare route" },
			});
			await home.call("events.routes.declare", {
				declaration: {
					hookId: "hk_01J9MANT000000000000000001",
					projectId,
					revision: 1,
					rules: [],
				},
				owner: projectId,
				originEpoch: 1,
				ownerEpoch: 1,
				effectId: "routes:move_test:1",
			});
		}
		expect(await projectCli(home, "move", scope, dest.hostId, "1")).toMatchObject({
			homeEpoch: 2,
		});
		await p.configure(dest, dest.hostId);
		expect(await dest.call("events.policy.get", { target })).toMatchObject({
			policy: { timezone: "America/New_York", baseIntervalMs: 120000 },
		});
		const destDbPath = join(dest.home, "projects", dbFile);
		const destDb = new Database(destDbPath, { readonly: true });
		try {
			const windows = destDb
				.query<{ kind: string; titles_json: string }, []>(
					"SELECT kind,titles_json FROM calendar_windows",
				)
				.all();
			expect(windows).toEqual([{ kind: "focus", titles_json: '["Deep work block"]' }]);
			if (scope.startsWith("acct_")) {
				const declared = destDb
					.query<{ project_id: string; hook_id: string; revision: number }, []>(
						"SELECT project_id,hook_id,revision FROM declared_routes",
					)
					.all();
				expect(declared).toEqual([
					{ project_id: projectId, hook_id: "hk_01J9MANT000000000000000001", revision: 1 },
				]);
			}
			const moved = new Set(homeMoveTables(scope.startsWith("acct_")));
			const sourceDb = new Database(sourceDbPath, { readonly: true });
			try {
				const sourceTables = sourceDb
					.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
					.all()
					.map((r) => r.name);
				const localOnly = new Set([
					"schema_meta",
					"home_move_exports",
					"checkpoints",
					"sqlite_sequence",
					"prompt_publications",
					"seat_changes",
				]);
				expect(
					sourceTables.filter(
						(table) => !moved.has(table) && !localOnly.has(table) && !table.includes("_fts"),
					),
				).toEqual([]);
			} finally {
				sourceDb.close();
			}
		} finally {
			destDb.close();
		}
		if (scope.startsWith("acct_")) {
			expect(await dest.call("events.rules.list", { target })).toMatchObject({
				rules: [{ ruleId: accountRuleId }],
			});
		}
	}, 60000);

test("Fast-path overflow mission includes the active manager seat and routes its settlement briefing to the manager", async () => {
	await using stack = new AsyncDisposableStack();
	const managerInputs: string[] = [];
	const d = await direct(stack, undefined, projectId, (body) => {
		const role = String(body.instructions ?? "");
		if (role.includes("You manage this project")) {
			managerInputs.push(JSON.stringify(body.input));
			return "Manager noted the overflow mission settlement.";
		}
		return undefined;
	});
	const front = await installFront(d.home, projectId);
	const run = await d.open(120_000, "Inspect workspace status thoroughly.");
	let handoffReceipt: Record<string, unknown> = {};
	for (let i = 0; i < 8; i++)
		handoffReceipt = await d.step(run, `overflow-step-${i}`, { op: "workspace_status" });
	expect(handoffReceipt).toMatchObject({ disposition: "handoff", reason: "calls" });
	const missionId = String(handoffReceipt.missionId);
	await until(async () => {
		const out = await d.home.call("project.read", { projectId, view: "missions" });
		return (out.rows as { id: string; state: string }[]).some(
			(m) => m.id === missionId && m.state === "settled",
		)
			? true
			: undefined;
	});
	const db = new Database(join(d.home.home, "projects", `${projectId}.sqlite`), {
		readonly: true,
	});
	try {
		const row = db
			.query<{ audience: string }, [string]>("SELECT audience FROM missions WHERE id=?")
			.get(missionId);
		expect(JSON.parse(row?.audience ?? "[]")).toEqual(["owner", "manager"]);
		const briefingOutbox = db
			.query<{ kind: string; target_thread_id: string }, [string]>(
				"SELECT kind,target_thread_id FROM mission_outbox WHERE mission_id=? AND kind='briefing'",
			)
			.all(missionId);
		expect(briefingOutbox).toEqual([{ kind: "briefing", target_thread_id: front }]);
	} finally {
		db.close();
	}
	await until(async () => {
		const briefings = (
			await d.home.call("project.op", { projectId, op: "room_briefings", args: {} })
		).result as { rows: unknown[] };
		return briefings.rows.length > 0 ? true : undefined;
	});
	await until(
		async () => (managerInputs.some((input) => input.includes(missionId)) ? true : undefined),
		15000,
	);
	expect(managerInputs.some((input) => input.includes(missionId))).toBe(true);
}, 45000);
