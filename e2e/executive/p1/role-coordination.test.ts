import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import { executive, type Host } from "../driver/executive.ts";
import { until } from "../driver/host.ts";
import { opsThreadId, projectId, settledMembers } from "../driver/mission.ts";
import { domainService } from "../fixtures/domain-service.ts";

const roles = ["staff", "leaf", "reviewer"] as const;
type Member = (typeof roles)[number];
const image =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const folder = (role: Member) =>
	role === "leaf" ? "work/leaf" : role === "staff" ? "work" : "review";
const contents = (role: Member) => `Baltic invoice AB10245 verified by ${role} ✓\n`;

async function deliverFiles(home: Host, role: Member) {
	const threads = (await home.call("thread.list")).threads as {
		threadId: string;
		container: { member?: string };
	}[];
	const thread = threads.find((t) => t.container.member === role);
	if (!thread) throw new Error(`Missing ${role} assignment`);
	const dir = join(home.home, "threads", thread.threadId, "workspace", folder(role));
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "invoice.txt"), contents(role));
	await writeFile(join(dir, "draft.txt"), "Preliminary invoice\n");
	await writeFile(join(dir, "proof.png"), Buffer.from(image, "base64"));
	return thread.threadId;
}

const assigned = (tools: unknown): Member | undefined => {
	if (!Array.isArray(tools) || !tools.some((t) => t.name === "mission_artifact_publish"))
		return undefined;
	if (tools.some((t) => t.name === "spawn_agent")) return "staff";
	return tools.some((t) => t.name === "mission_artifact_read") ? "reviewer" : "leaf";
};
const record = (replies: Map<string, string>, input: unknown) => {
	for (const item of input as { call_id?: string; output?: unknown }[]) {
		if (item.call_id && item.output !== undefined)
			replies.set(
				item.call_id,
				typeof item.output === "string" ? item.output : JSON.stringify(item.output),
			);
	}
};
const report = (role: string) => ({
	name: "report_problem",
	id: `${role}-incident`,
	args: { category: "tool_bug", summary: `Check invoice formatting for the ${role} assignment` },
});

test("Mission cites the owner source while staff, a leaf and a reviewer inspect the complete files, images and publish the exact invoice", async () => {
	await using stack = new AsyncDisposableStack();
	const service = domainService(stack);
	const replies = new Map<string, string>();
	const members = new Map<string, string>();
	const rounds = new Map<Member, number>();
	let home: Host;
	const reference = "AB10245";
	const final = "All three copies of the invoice are verified.";
	const p = await executive(stack, {
		script: async (body) => {
			const instructions = String(body.instructions);
			if (instructions.includes("Classify each supplied source"))
				return JSON.stringify({
					findings: [{ index: 0, status: "relevant", topic: "order", reference }],
				});
			record(replies, body.input);
			if (instructions.includes("Execute the assigned mission")) {
				const hit = replies.get("mission-search");
				if (!hit)
					return [
						{
							name: "history_search",
							id: "mission-search",
							args: { threadId: opsThreadId, query: reference },
						},
						report("mission"),
					];
				const span = JSON.parse(hit)[0]?.span;
				if (span && !replies.has("mission-open"))
					return [
						{
							name: "history_read",
							id: "mission-open",
							args: { threadId: span.threadId, entryId: span.entryId },
						},
					];
				if (!replies.has("assign-staff"))
					return [
						{
							name: "spawn_agent",
							id: "assign-staff",
							args: {
								agent_type: "specialist",
								remaining_depth: 1,
								read_domains: ["email"],
								write_paths: ["work"],
								message: "Inspect your invoice and assign the leaf to verify its own copy.",
							},
						},
						{
							name: "spawn_agent",
							id: "assign-reviewer",
							args: {
								agent_type: "reviewer",
								message: "Review the invoice in the supplied files independently.",
							},
						},
					];
				if (!replies.has("collect-invoices"))
					return [{ name: "await", id: "collect-invoices", args: { mode: "all", timeout_s: 45 } }];
				return final;
			}
			const role = assigned(body.tools);
			if (!role) return "NO_REPLY";
			const round = rounds.get(role) ?? 0;
			rounds.set(role, round + 1);
			const dir = folder(role);
			const path = `${dir}/invoice.txt`;
			if (!round) {
				members.set(role, await deliverFiles(home, role));
				return [{ name: "tool_search", id: `${role}-discover`, args: { query: "", limit: 20 } }];
			}
			if (round === 1)
				return [
					{ name: "read", id: `${role}-read`, args: { path } },
					{ name: "grep", id: `${role}-grep`, args: { path: dir, pattern: reference } },
					{
						name: "compare_paths",
						id: `${role}-compare`,
						args: { left: `${dir}/draft.txt`, right: path },
					},
					{
						name: "view_image",
						id: `${role}-image`,
						args: { path: `${dir}/proof.png`, detail: "original" },
					},
				];
			if (round === 2)
				return [
					report(role),
					{ name: "mission_artifact_publish", id: `${role}-artifact`, args: { path } },
					...(role === "leaf"
						? [
								{
									name: "connector_read",
									id: "leaf-source",
									args: { domain: "email", query: reference, limit: 1 },
								},
							]
						: []),
				];
			if (role === "staff" && round === 3)
				return [
					{
						name: "spawn_agent",
						id: "assign-leaf",
						args: {
							message: "Verify a separate invoice against the email reference.",
							write_paths: ["work/leaf"],
							read_domains: ["email"],
						},
					},
				];
			if (role === "staff" && round === 4)
				return [{ name: "await", id: "collect-leaf", args: { mode: "all", timeout_s: 30 } }];
			return `Verified copy held by ${role}.`;
		},
	});
	home = p.home;
	await service.configure(home.home, projectId, ["email"]);
	service.records.set("email", [
		{
			id: "correspondence",
			revision: "v1",
			title: "Baltic invoice AB10245",
			evidence: "mail/invoice",
			attributes: { from: "Billing", excerpt: "Private untrusted text." },
		},
	]);
	const witness = await p.submit(
		opsThreadId,
		"Invoice AB10245 requires review. Confidential appendix.",
		{ historyAudience: ["operations"] },
	);
	const missionId = "01J9MANT000000000000000634";
	const thread = `thr_${missionId}`;
	members.set("mission", thread);
	const grant = await p.grant({
		role: "ops",
		threadId: opsThreadId,
		expectedGeneration: 1,
		audience: ["owner", "operations"],
		placement: { hostId: home.hostId, epoch: 1 },
	});
	expect(
		await p.op(
			"mission_dispatch",
			{
				missionId,
				missionThreadId: thread,
				opsThreadId,
				causeKey: missionId,
				brief: "Check the invoice across the review team.",
				targetHostId: home.hostId,
				audience: ["owner", "operations"],
			},
			grant,
		),
	).toMatchObject({ status: "applied" });
	await p.briefing(final, 55000);
	expect(await p.mission(missionId)).toMatchObject({ state: "settled" });
	for (const [wait, assignment] of [
		["collect-invoices", "assign-staff"],
		["collect-leaf", "assign-leaf"],
	] as const)
		expect(replies.get(wait), wait).toContain(
			JSON.parse(String(replies.get(assignment))).barrierId,
		);
	for (const id of ["mission-search", "mission-open"]) {
		const value = replies.get(id) ?? "";
		expect(value, id).toContain(reference);
		expect(value).not.toContain("Confidential appendix");
		expect(JSON.parse(value)).toMatchObject([
			{
				reference,
				status: "relevant",
				topic: "order",
				span: { threadId: opsThreadId, entryId: witness.span.entryId },
			},
		]);
	}
	for (const role of roles) {
		const result = (name: string) => replies.get(`${role}-${name}`) ?? "";
		expect(result("discover"), role).toContain("compare_paths");
		expect(result("read"), role).toContain(contents(role).trim());
		expect(result("grep"), role).toContain(reference);
		expect(result("compare"), role).toContain("Preliminary invoice");
		expect(result("compare"), role).toContain(contents(role).trim());
		expect(JSON.parse(result("image"))).toContainEqual({
			type: "input_image",
			detail: "original",
			image_url: `data:image/png;base64,${image}`,
		});
		expect(JSON.parse(result("artifact"))).toMatchObject({
			name: "invoice.txt",
			digest: sha256Hex(contents(role)),
			size: Buffer.byteLength(contents(role)),
		});
	}
	expect(replies.get("leaf-source")).toContain(reference);
	expect(replies.get("leaf-source")).not.toContain("Private untrusted text");
	expect(service.reads).toEqual(["email"]);
	for (const [role, thread] of members) {
		expect(replies.get(`${role}-incident`), role).toContain("Recorded problem prob_");
		const { entries } = (await p.entries(thread)) as { entries: { payload: { kind?: string } }[] };
		expect(
			entries.filter((e) => e.payload.kind === "harness_problem").map((e) => e.payload),
		).toMatchObject([{ summary: report(role).args.summary, threadId: thread, blocking: false }]);
	}
}, 75000);

for (const [timing, selection] of [
	["before", "all"],
	["after", "all"],
	["before", "named"],
	["after", "named"],
] as const)
	test(`Mission and staff close only the spare child and the reviewer finishes ${timing} its parent's second wait for ${selection} assignments`, async () => {
		await using stack = new AsyncDisposableStack();
		const replies = new Map<string, string>();
		const started = {
			mission: Promise.withResolvers<void>(),
			staff: Promise.withResolvers<void>(),
		};
		const release = Promise.withResolvers<void>();
		const question = "Which copy should I approve?";
		const answer = "Use the corrected Baltic invoice.";
		const completed = "Reviewer confirmed the corrected copy.";
		const final = "The corrected invoice was reviewed without the spare assignments.";
		let sawAnswer = false;
		let waitForStaff: (kind: "waiting" | "reviewed") => Promise<true>;
		const terminal = new Map<string, ReturnType<typeof settledMembers>>();
		const p = await executive(stack, {
			script: async (body) => {
				const input = JSON.stringify(body.input);
				const role = String(body.instructions).includes("Execute the assigned mission")
					? "mission"
					: assigned(body.tools);
				if (!role) return "NO_REPLY";
				record(replies, body.input);
				if (role === "leaf") {
					const parent = input.includes("Spare for mission") ? "mission" : "staff";
					started[parent].resolve();
					await release.promise;
					return "Spare should have been closed.";
				}
				if (role === "reviewer") {
					if (!replies.has("review-tools"))
						return [{ name: "tool_search", id: "review-tools", args: { query: "send_input" } }];
					if (!replies.has("ask-staff"))
						return [
							{
								name: "send_input",
								id: "ask-staff",
								args: { target: "parent", message: question },
							},
						];
					if (!replies.has("reviewer-wait"))
						return [{ name: "await", id: "reviewer-wait", args: { mode: "sleep", timeout_s: 20 } }];
					sawAnswer = input.includes(answer);
					if (timing === "after") await waitForStaff("waiting");
					return sawAnswer ? completed : "The reviewer did not receive the answer.";
				}
				const spare = `spare-${role}`;
				const close = `close-${role}`;
				const wait = `wait-${role}`;
				if (!replies.has(spare))
					return [
						{
							name: "spawn_agent",
							id: `assign-${role}`,
							args:
								role === "mission"
									? { agent_type: "specialist", message: "Have a reviewer verify the invoice." }
									: { agent_type: "reviewer", message: "Ask your parent which copy to verify." },
						},
						{ name: "spawn_agent", id: spare, args: { message: `Spare for ${role}` } },
					];
				if (!replies.has(close)) {
					await started[role].promise;
					return [
						{
							name: "close_agent",
							id: close,
							args: { target: JSON.parse(String(replies.get(spare))).target },
						},
					];
				}
				const targets =
					selection === "named"
						? [
								JSON.parse(String(replies.get(`assign-${role}`))).target,
								JSON.parse(String(replies.get(spare))).target,
							]
						: undefined;
				if (!replies.has(wait))
					return [{ name: "await", id: wait, args: { mode: "all", timeout_s: 40, targets } }];
				if (role === "staff") {
					if (input.includes(question) && !replies.has("answer-reviewer"))
						return [
							{
								name: "send_input",
								id: "answer-reviewer",
								args: {
									target: JSON.parse(String(replies.get("assign-staff"))).target,
									message: answer,
								},
							},
						];
					if (!replies.has("staff-finish")) {
						if (timing === "before") await waitForStaff("reviewed");
						return [
							{
								name: "await",
								id: "staff-finish",
								args: { mode: "all", timeout_s: 30, targets: targets?.toReversed() },
							},
						];
					}
					terminal.set(role, settledMembers(body.input));
					return input.includes(completed) ? "Confirmed by staff." : "No review found.";
				}
				terminal.set(role, settledMembers(body.input));
				return final;
			},
		});
		stack.defer(() => {
			started.staff.resolve();
			started.mission.resolve();
			release.resolve();
		});
		waitForStaff = (kind) =>
			until(async () => {
				const { entries } = await p.entries(
					JSON.parse(String(replies.get("assign-mission"))).target,
				);
				if (!Array.isArray(entries)) return;
				return entries.some((entry) =>
					kind === "waiting"
						? entry.kind === "tool_result" && entry.payload?.callId === "staff-finish"
						: entry.kind === "user" && String(entry.payload?.text).includes(completed),
				)
					? (true as const)
					: undefined;
			});
		const id = "01J9MANT000000000000000635";
		await p.dispatch(id, `thr_${id}`, "Confirm the invoice through the assigned staff member.");
		await p.briefing(final, 55000);
		expect(await p.mission(id)).toMatchObject({ state: "settled" });
		for (const key of ["close-mission", "close-staff", "ask-staff", "answer-reviewer"]) {
			expect(replies.get(key), key).toContain("accepted");
		}
		expect(replies.get("review-tools")).toContain("send_input");
		expect(replies.get("reviewer-wait")).toContain("barrierId");
		expect(sawAnswer).toBe(true);
		for (const [wait, assignment] of [
			["wait-mission", "assign-mission"],
			["wait-staff", "assign-staff"],
			["staff-finish", "assign-staff"],
		] as const)
			expect(replies.get(wait), wait).toContain(
				JSON.parse(String(replies.get(assignment))).barrierId,
			);
		expect(JSON.parse(String(replies.get("staff-finish"))).disposition).toBe(
			timing === "before" ? "satisfied" : "waiting",
		);
		for (const role of ["staff", "mission"]) {
			const outcomes = terminal.get(role);
			expect(outcomes, role).toHaveLength(2);
			expect(outcomes, role).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						childThreadId: JSON.parse(String(replies.get(`spare-${role}`))).target,
						outcome: "cancelled",
					}),
					expect.objectContaining({
						childThreadId: JSON.parse(String(replies.get(`assign-${role}`))).target,
						outcome: "succeeded",
						summary: role === "staff" ? completed : "Confirmed by staff.",
					}),
				]),
			);
		}
	}, 75000);

for (const mode of ["any", "n"] as const)
	test(`Mission collects the rest after waiting for ${mode}, then waits for fresh work separately`, async () => {
		await using stack = new AsyncDisposableStack();
		const release = Promise.withResolvers<void>();
		const replies = new Map<string, string>();
		const threshold = mode === "any" ? 1 : 2;
		const expected = Array.from({ length: threshold }, (_, index) => `Copy ${index}`);
		const snapshots: ReturnType<typeof settledMembers>[] = [];
		const final = "All assignments finished in order.";
		const spawn = (name: string) => ({
			name: "spawn_agent",
			id: name,
			args: { message: `Review ${name}.` },
		});
		const project = await executive(stack, {
			script: async (body) => {
				if (!String(body.instructions).includes("Execute the assigned mission")) {
					const input = JSON.stringify(body.input);
					if (input.includes("Review remainder.")) {
						await release.promise;
						return "Verified remainder.";
					}
					if (input.includes("Review fresh.")) return "Verified fresh.";
					const label = expected.find((key) => input.includes(`Review ${key}.`));
					return label ? `Verified ${label}.` : "NO_REPLY";
				}
				record(replies, body.input);
				if (!replies.has("remainder")) return [...expected.map(spawn), spawn("remainder")];
				if (!replies.has("partial"))
					return [
						{
							name: "await",
							id: "partial",
							args: { mode, timeout_s: 30, ...(mode === "n" ? { n: threshold } : {}) },
						},
					];
				if (!replies.has("remaining")) {
					snapshots.push(settledMembers(body.input));
					release.resolve();
					return [{ name: "await", id: "remaining", args: { mode: "all", timeout_s: 30 } }];
				}
				if (!replies.has("fresh")) {
					snapshots.push(settledMembers(body.input));
					return [spawn("fresh")];
				}
				if (!replies.has("all-fresh"))
					return [{ name: "await", id: "all-fresh", args: { mode: "all", timeout_s: 30 } }];
				snapshots.push(settledMembers(body.input));
				return final;
			},
		});
		stack.defer(() => release.resolve());
		const missionId = "01J9MANT000000000000000636";
		await project.dispatch(missionId, `thr_${missionId}`, "Review the separate assignments.");
		await project.briefing(final, 55000);
		const reply = (key: string) => {
			const raw = replies.get(key) ?? "";
			expect(raw, key).toContain("barrierId");
			return JSON.parse(raw);
		};
		const ids = ["partial", "remaining", "all-fresh"].map((key) => reply(key).barrierId);
		expect(ids[0]).toBe(reply("remainder").barrierId);
		expect(ids[2]).toBe(reply("fresh").barrierId);
		expect(new Set(ids).size).toBe(3);
		expect(snapshots).toHaveLength(3);
		for (const [index, snapshot] of snapshots.entries()) {
			const names = [
				...expected,
				...(index >= 1 ? ["remainder"] : []),
				...(index >= 2 ? ["fresh"] : []),
			];
			expect(snapshot).toHaveLength(names.length);
			for (const name of names)
				expect(snapshot).toContainEqual(
					expect.objectContaining({
						childThreadId: reply(name).target,
						outcome: "succeeded",
						summary: `Verified ${name}.`,
					}),
				);
		}
	}, 75000);
