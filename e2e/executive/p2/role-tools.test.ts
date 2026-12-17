import { expect, test } from "bun:test";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { executive } from "../driver/executive.ts";
import { until } from "../driver/host.ts";
import { installFront, opsThreadId, profileId, projectId } from "../driver/mission.ts";

const history = ["history_search", "history_read"];
const memory = [...history, "memory_read", "memory_write"];
const frontstage = [
	...memory,
	"tool_search",
	"ui_render",
	"html_render",
	"suggest_replies",
	"prd_update",
	"checklist_update",
	"goal_update",
	"staff_hire",
	"staff_charter_update",
	"schedule_set",
	"candidate_inbox",
	"candidate_promote",
	"inspect_backstage",
	"mission_dispatch",
	"requested_briefing",
	"owner_status_update",
	"decision_propose",
];
const deferred = [
	"events_ack",
	"events_snooze",
	"events_mute",
	"events_subscribe",
	"events_unsubscribe",
	"events_policy",
	"events_record",
	"report_problem",
	"brief_update",
	"plan_page",
	"work_find",
	"work_message",
];
const roles = {
	manager: [...frontstage, "project_snapshot"],
	chief: [...frontstage, "account_snapshot"],
	ops: [
		...history,
		"spawn_agent",
		"candidate_inbox",
		"candidate_filter",
		"connector_read",
		"connector_prepare",
		"connector_reconcile",
		"mission_steer",
		"mission_cancel",
		"mission_dispatch",
		"fast_path",
		"prepare_commit",
		"fast_path_finish",
		"report_problem",
	],
	dream: memory,
};
type Role = keyof typeof roles;
type Declaration = { name: string; parameters: { type: string } };
type Step = { name: string; args: Record<string, unknown>; id: string };
const dream = "thr_01J9MANT000000000000000350";
const sorted = (values: readonly string[]) => [...values].sort();

for (const role of ["manager", "chief", "ops", "dream"] as const) {
	test(`the ${role} model receives its exact permitted declarations and can use its tools through the running host`, async () => {
		await using stack = new AsyncDisposableStack();
		const scope = role === "chief" ? `acct_${"c".repeat(26)}` : projectId;
		const summary = `Recheck the ${role} report from the fixture`;
		const incident = { category: "tool_bug", summary };
		const outputs = new Map<string, string>();
		const rounds: Declaration[][] = [];
		const fresh = "Check a fresh turn without discovering additional tools.";
		let nextTurn: Declaration[] | undefined;
		const steps = (seat: Role): Step[] => {
			if (seat === "dream") return [{ name: "memory_read", args: {}, id: "recall" }];
			if (seat === "ops")
				return [
					{
						name: "history_search",
						args: { threadId: opsThreadId, query: "missing-parcel" },
						id: "history",
					},
					{ name: "report_problem", args: incident, id: "report" },
				];
			return [
				{ name: "tool_search", args: { query: "", limit: 20 }, id: "discover" },
				{
					name: seat === "manager" ? "project_snapshot" : "account_snapshot",
					args: {},
					id: "snapshot",
				},
				{ name: "report_problem", args: incident, id: "report" },
				{
					name: "call_tool",
					args: { name: "web_fetch", arguments: { url: "https://example.invalid/" } },
					id: "denied",
				},
				{ name: "memory_read", args: {}, id: "recall" },
			];
		};
		const plan = steps(role);
		if (role === "ops")
			plan.push(
				{
					id: "no-child-send",
					name: "send_input",
					args: { target: "unbound", message: "Check the agenda." },
				},
				{ id: "no-child-close", name: "close_agent", args: { target: "unbound" } },
			);
		if (role !== "dream") plan.push({ name: "candidate_inbox", args: {}, id: "inbox" });
		if (role === "manager" || role === "chief")
			plan.push({ name: "inspect_backstage", args: {}, id: "backstage" });
		const citation = "Baltic order AB10245 was filed. Private note for the reader.";
		plan.push(
			{ name: "history_search", id: "evidence", args: { threadId: opsThreadId, query: "AB10245" } },
			{ name: "history_read", id: "open", args: {} },
		);
		if (role === "manager" || role === "chief")
			plan.push(
				{
					name: "memory_write",
					id: "save",
					args: {
						action: "save",
						expectedRevision: 0,
						category: "knowledge",
						entryId: "order-archive",
						subject: "Order archive",
						text: "Order AB10245 was filed.",
					},
				},
				{ name: "memory_read", id: "saved", args: { entryId: "order-archive" } },
			);
		const marker =
			role === "dream"
				? `Investigate authorized history for thread ${opsThreadId}`
				: `Verify permitted tools for ${role}`;
		const finished = `Checked ${role} tools.`;
		const { home, front, grant, transcript, op, submit } = await executive(stack, {
			scope,
			script: async (body) => {
				if (String(body.instructions).includes("Classify each supplied source"))
					return JSON.stringify({
						findings: JSON.stringify(body.input).includes("AB10245")
							? [{ index: 0, status: "relevant", topic: "order", reference: "AB10245" }]
							: [],
					});
				if (
					String(body.instructions).includes("Give this conversation a title") ||
					!JSON.stringify(body.input).includes(marker)
				)
					return "Received.";
				if (JSON.stringify(body.input).includes(fresh)) {
					nextTurn = (body.tools ?? []) as Declaration[];
					return "Fresh turn complete.";
				}
				rounds.push((body.tools ?? []) as Declaration[]);
				for (const item of body.input as { call_id?: string; output?: string }[])
					if (item.call_id && item.output !== undefined) outputs.set(item.call_id, item.output);
				const next = plan[rounds.length - 1];
				if (next?.id === "open" || next?.id === "save") {
					const hit = JSON.parse(outputs.get("evidence") ?? "[]")[0];
					if (!hit?.span) return finished;
					return [
						{
							...next,
							args:
								next.id === "open"
									? { threadId: opsThreadId, entryId: hit.span.entryId }
									: { ...next.args, source_spans: [hit.span] },
						},
					];
				}
				return next ? [next] : finished;
			},
		});
		const thread =
			role === "chief"
				? front
				: role === "ops"
					? opsThreadId
					: role === "manager"
						? await installFront(home, scope)
						: dream;
		const witness = await submit(opsThreadId, citation, {
			historyAudience: role === "ops" ? ["operations"] : ["*"],
		});
		if (role === "ops") {
			const changed = await op("executive_principal_set", {
				role,
				threadId: opsThreadId,
				expectedGeneration: 1,
				audience: ["owner", "operations"],
				placement: { hostId: home.hostId, epoch: 1 },
			});
			expect(changed).toMatchObject({ status: "applied" });
		}
		if (role === "dream") {
			await home.call("thread.create", {
				threadId: thread,
				projectId,
				role: "dream",
				inferenceProfileId: profileId,
			});

			await grant({
				role: "dream",
				threadId: thread,
				audience: ["research"],
				placement: { hostId: home.hostId, epoch: 1 },
			});

			expect(
				await op("investigator_schedule", {
					id: "kit",
					thread,
					sources: [opsThreadId],
					firstMs: Date.now(),
					intervalMs: 86400000,
					family: "pro",
				}),
			).toMatchObject({ status: "applied" });
		} else await home.call("thread.submit", { thread, text: marker });
		const log = await until(async () => {
			if (!rounds.length) return;
			const value = await transcript(thread);
			return value.includes(finished) ? value : undefined;
		}, 35000);
		for (const id of ["evidence", "open"]) {
			const output = outputs.get(id) ?? "";
			expect(output, `${role} ${id}`).toContain("AB10245");
			expect(output).not.toContain("Private note");
			expect(JSON.parse(output)).toMatchObject([
				{
					reference: "AB10245",
					status: "relevant",
					topic: "order",
					span: { threadId: opsThreadId, entryId: witness.span.entryId },
				},
			]);
		}
		if (role === "manager" || role === "chief") {
			expect(outputs.get("save")).toContain("revision");
			expect(JSON.parse(outputs.get("saved") ?? "null")).toMatchObject({
				hits: [{ entryId: "order-archive", revision: 1, text: "Order AB10245 was filed." }],
			});
		}
		if (role !== "dream") expect(JSON.parse(outputs.get("inbox") ?? "null")).toEqual([]);
		if (role === "manager" || role === "chief")
			expect(JSON.parse(outputs.get("backstage") ?? "null")).toMatchObject({ missions: [] });
		if (role === "ops")
			for (const key of ["no-child-send", "no-child-close"])
				expect(outputs.get(key)).toMatch(
					/not available|unknown tool|not found|not mounted|not allowed|not registered|unavailable/i,
				);
		expect(rounds.length).toBe(plan.length + 1);
		for (const [round, declarations] of rounds.entries()) {
			const loaded = round > 0 && (role === "chief" || role === "manager") ? deferred : [];
			expect(sorted(declarations.map((tool) => tool.name))).toEqual(
				sorted([...roles[role], ...loaded]),
			);
			for (const tool of declarations) expect(tool.parameters?.type).toBe("object");
		}
		if (role === "chief" || role === "manager") {
			expect(JSON.parse(outputs.get("snapshot") ?? "null")).toMatchObject({
				scope,
				homeEpoch: 1,
				missions: [],
			});
			const page = JSON.parse(outputs.get("discover") ?? "{}") as {
				tools: Declaration[];
				invoke: string;
			};
			expect(sorted(page.tools.map((tool) => tool.name))).toEqual(sorted(deferred));
			for (const tool of page.tools) expect(tool.parameters.type).toBe("object");
			expect(page.tools.find((tool) => tool.name === "events_subscribe")?.parameters).toMatchObject(
				{
					properties: { provider: { type: "string" }, config: { type: "object" } },
					required: ["provider", "config"],
				},
			);
			expect(page.invoke).toBe("Call a listed tool by its name.");
			expect(outputs.get("denied")).toContain("not registered");
			await home.call("thread.submit", { thread, text: fresh });
			const current = await until(async () => nextTurn, 15000);
			expect(sorted(current.map((t) => t.name))).toEqual(sorted(roles[role]));
		}
		if (role !== "dream") {
			expect(outputs.get("report")).toContain("Recorded problem prob_");
			const entries = JSON.parse(log).entries as {
				payload: { kind?: string; summary?: string; threadId?: string; blocking?: boolean };
			}[];
			expect(
				entries
					.filter((entry) => entry.payload.kind === "harness_problem")
					.map((entry) => entry.payload),
			).toMatchObject([{ summary, threadId: thread, blocking: false }]);
		}
		if (role === "ops" || role === "dream")
			expect(JSON.parse(outputs.get(role === "ops" ? "history" : "recall") ?? "null")).toEqual([]);
		else expect(JSON.parse(outputs.get("recall") ?? "null")).toMatchObject({ hits: [] });
	}, 65000);
}

test("Ops dispatch binds the owner's exact objective, refuses changed terms and returns the same mission on replay", async () => {
	await using stack = new AsyncDisposableStack();
	const request = "Inspect the operational delivery schedule.";
	const terms: Record<string, unknown> = { brief: request, audience: ["owner", "operations"] };
	const outputs = new Map<string, string>();
	const worker: string[] = [];
	const { home, op } = await executive(stack, {
		script: async (body) => {
			const role = String(body.instructions);
			if (role.includes("Classify each supplied source"))
				return JSON.stringify({
					findings: [{ index: 0, status: "relevant", topic: "schedule", reference: null }],
				});
			if (role.includes("Execute the assigned mission")) {
				worker.push(JSON.stringify(body.input));
				return "Inspection complete.";
			}
			if (
				!Array.isArray(body.tools) ||
				!body.tools.some((t) => t.name === "mission_steer") ||
				!JSON.stringify(body.input).includes(request)
			)
				return "NO_REPLY";
			for (const item of body.input as { call_id?: string; output?: string }[])
				if (item.call_id && item.output) outputs.set(item.call_id, item.output);
			const source = outputs.get("dispatch-source");
			if (!source)
				return [
					{
						name: "history_search",
						id: "dispatch-source",
						args: { threadId: opsThreadId, query: request },
					},
				];
			const ref = JSON.parse(source)[0]?.owner_submission_ref;
			if (!ref) return "Request unavailable.";
			for (const id of ["changed-terms", "approved", "replay"]) {
				if (!outputs.has(id))
					return [
						{
							name: "mission_dispatch",
							id,
							args: {
								owner_submission_ref: ref,
								terms:
									id === "changed-terms"
										? { ...terms, brief: "Inspect a different location." }
										: terms,
							},
						},
					];
			}
			return "Approved request dispatched.";
		},
	});
	terms.targetHostId = home.hostId;
	expect(
		await op("executive_principal_set", {
			role: "ops",
			threadId: opsThreadId,
			expectedGeneration: 1,
			audience: ["owner", "operations"],
			placement: { hostId: home.hostId, epoch: 1 },
		}),
	).toMatchObject({ status: "applied" });
	await home.call("thread.submit", {
		thread: opsThreadId,
		text: request,
		data: {
			historyAudience: ["owner", "operations"],
			objective: {
				operation: "mission_dispatch",
				target: projectId,
				payloadDigest: sha256Hex(canonicalJson({ scope: projectId, terms })),
			},
		},
	});
	await until(async () => outputs.get("dispatch-source"));
	expect(JSON.parse(String(outputs.get("dispatch-source")))).toMatchObject([
		{ owner_submission_ref: { threadId: opsThreadId } },
	]);
	await until(async () => outputs.get("replay"));
	expect(outputs.get("changed-terms")).toContain("current project grant");
	expect(outputs.get("approved")).toContain("missionId");
	const receipt = JSON.parse(String(outputs.get("approved")));
	expect(receipt).toMatchObject({ disposition: "accepted", generation: 1 });
	expect(JSON.parse(String(outputs.get("replay")))).toMatchObject({
		missionId: receipt.missionId,
		disposition: "duplicate",
		generation: 1,
	});
	await until(async () => worker[0]);
	expect(worker[0]).toContain(request);
	expect((await home.call("project.read", { projectId, view: "missions" })).rows).toEqual([
		expect.objectContaining({ id: receipt.missionId }),
	]);
}, 45000);
