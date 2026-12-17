import { expect, test } from "bun:test";
import { until } from "../driver/host.ts";
import { installFront, profileId, projectId, startMissionProject } from "../driver/mission.ts";
import { pairedEdge } from "../driver/paired-edge.ts";
import { domainService } from "../fixtures/domain-service.ts";
import { startResponses } from "../fixtures/responses.ts";

const account = `acct_${"c".repeat(26)}`;
const projectThread = "thr_01J9MANT000000000000000099";
const projectOps = "thr_01J9MANT000000000000000097";

type Setup = { hookUrl: string; secret: string };
type Group = { groupId: string; sourceId: string; title: string; state: string; count: number };
type Step = { id: string; name: string; args: Record<string, unknown> };
type Item = { type?: string; role?: string; call_id?: string; output?: unknown };

const turnOutputs = (request: Record<string, unknown>) => {
	const input = (request.input ?? []) as Item[];
	const lastUser = input.findLastIndex((item) => item.role === "user");
	const outputs = new Map<string, string>();
	for (const item of input.slice(lastUser + 1)) {
		if (item.type === "function_call_output" && item.call_id) {
			outputs.set(item.call_id, JSON.stringify(item.output));
		}
	}
	return outputs;
};

const useTool = (key: string, name: string, args: Record<string, unknown>): Step[] => [
	{ id: `${key}-search`, name: "tool_search", args: { query: name.replaceAll("_", " ") } },
	{ id: `${key}-call`, name, args },
];

async function room(clean: AsyncDisposableStack, homeScope: string) {
	const wakes: string[] = [];
	const results = new Map<string, string>();
	const plans = new Map<string, Step[]>();
	const provider = startResponses((body) => {
		const raw = JSON.stringify(body);
		if (raw.includes("decision_inbound_event_triage"))
			return JSON.stringify({
				urgency: {
					choice: "routine",
					probabilities: [{ value: "routine", probability: 0.9 }],
					confidence: 0.9,
					refused: false,
				},
				target_project: {
					choice: "account",
					probabilities: [{ value: "account", probability: 0.9 }],
					confidence: 0.9,
					refused: false,
				},
				action_needed: { probability: 0.8, refused: false },
				prompt_injection: { probability: 0.01, refused: false },
			});
		if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Events" });
		const input = (body.input ?? []) as Item[];
		const turn = JSON.stringify(input.slice(input.findLastIndex((item) => item.role === "user")));
		wakes.push(JSON.stringify(body.input));
		const done = turnOutputs(body);
		for (const [id, output] of done) results.set(id, output);
		for (const [key, steps] of plans) {
			if (!turn.includes(key)) continue;
			const next = steps.find((step) => !done.has(step.id));
			if (next) return [next];
		}
		return "NO_REPLY";
	});
	clean.defer(() => provider.endpoint.stop(true));
	const edge = pairedEdge(clean, account);
	const { home, front } = await startMissionProject(
		clean,
		provider.endpoint.url.origin,
		1,
		undefined,
		homeScope,
		edge.config,
	);
	if (!homeScope.startsWith("acct_")) await installFront(home, homeScope);
	await edge.bind(home);
	const target = (scope: string) =>
		scope.startsWith("acct_") ? { kind: "account", id: scope } : { kind: "project", id: scope };
	const created = (await home.call("events.source.create", {
		target: target(homeScope),
		provider: "sentry",
		config: {},
		consent: true,
	})) as { sourceId: string; setup: Setup };
	await until(async () => {
		const hook = await edge.hook(`hk_${created.sourceId.slice(4)}`);
		return hook?.active ? hook : undefined;
	}, 20000);
	const send = (subject: string, group: string, severity: 1 | 2 | 3 | 4 | 5) => {
		const token = created.setup.hookUrl.split("/").at(-1);
		if (!token) throw new Error(`Invalid hookUrl: ${created.setup.hookUrl}`);
		return edge.deliver(
			home,
			{
				token,
				secret: created.setup.secret,
				provider: "sentry",
			},
			subject,
			group,
			severity,
		);
	};
	const groups = async (scope = homeScope) =>
		((await home.call("events.groups.list", { target: target(scope) })) as { groups: Group[] })
			.groups;
	const woke = (text: string) => wakes.some((w) => w.includes(text));
	return { home, front, edge, wakes, woke, results, plans, target, send, groups, created };
}

const checkEventMute = async (role: "manager" | "chief") => {
	await using clean = new AsyncDisposableStack();
	const scope = role === "manager" ? projectId : account;
	const r = await room(clean, scope);
	await r.send("Checkout latency rising", "checkout-latency", 2);
	const first = await until(async () =>
		(await r.groups()).find((g) => g.title === "Checkout latency rising"),
	);
	r.plans.set(
		"Checkout latency rising",
		useTool("snooze", "events_snooze", { group_ids: [first.groupId], for_minutes: 120 }),
	);
	await r.home.advance(60 * 60_000);
	const snoozed = await until(async () => {
		const g = (await r.groups()).find((row) => row.groupId === first.groupId);
		return g?.state === "snoozed" ? g : undefined;
	}, 40000);
	expect(snoozed.state).toBe("snoozed");
	expect(r.results.get("snooze-search")).toContain("events_snooze");
	expect(await until(async () => r.results.get("snooze-call"))).toContain('\\"snoozed\\":1');

	await r.send("Checkout latency still rising", "checkout-latency", 2);
	await until(async () =>
		(await r.groups()).find((g) => g.groupId === first.groupId && g.count === 2),
	);
	await r.home.advance(70 * 60_000);
	await Bun.sleep(250);
	expect(r.woke("Checkout latency still rising")).toBe(false);
	expect((await r.groups()).find((g) => g.groupId === first.groupId)?.state).toBe("snoozed");

	r.plans.set(
		"Checkout latency still rising",
		useTool("mute", "events_mute", {
			source_id: r.created.sourceId,
			reason: "Staging latency alerts need no action",
			for_hours: 24,
		}),
	);
	await r.home.advance(60 * 60_000);
	await until(async () => (r.woke("Checkout latency still rising") ? true : undefined), 40000);
	expect((await r.groups()).find((g) => g.groupId === first.groupId)?.state).toBe("open");
	const rules = await until(async () => {
		const listed = (await r.home.call("events.rules.list", { target: r.target(scope) })) as {
			rules: {
				kind: string;
				match: Record<string, unknown>;
				reason?: string;
				expiresAt?: number;
			}[];
		};
		return listed.rules.find((rule) => rule.kind === "mute") ? listed.rules : undefined;
	}, 40000);
	expect(rules).toEqual([
		expect.objectContaining({
			kind: "mute",
			match: { sourceId: r.created.sourceId },
			reason: "Staging latency alerts need no action",
		}),
	]);

	await r.send("Staging deploy noise", "staging-deploy", 2);
	await until(async () => (await r.groups()).find((g) => g.title === "Staging deploy noise"));
	await r.home.advance(90 * 60_000);
	await Bun.sleep(250);
	expect(r.woke("Staging deploy noise")).toBe(false);
};
test.each(["manager", "chief"] as const)(
	"EV-5 the %s snoozes a group until its deadline wakes it again, then mutes the noisy source with deferred event tools",
	checkEventMute,
	180000,
);

test("EV-5 a project manager reports a blocked project to the chief with events_record, and the chief wakes with it", async () => {
	await using clean = new AsyncDisposableStack();
	const r = await room(clean, account);
	await r.home.call("mission.network.configure", {
		projectId,
		profileId,
		homeHostId: r.home.hostId,
		ops: { threadId: projectOps, hostId: r.home.hostId, epoch: 1 },
		peers: [],
	});
	await r.home.call("project.op", {
		projectId,
		op: "project_init",
		args: {
			accountId: account,
			name: "Checkout service",
			goal: "Keep the checkout service healthy",
		},
	});
	await r.home.call("thread.create", {
		threadId: projectOps,
		role: "ops",
		projectId,
		inferenceProfileId: profileId,
	});
	await installFront(r.home, projectId, projectThread);
	await r.home.call("events.rule.put", {
		target: r.target(projectId),
		rule: { priority: 5, kind: "route", match: { provider: "sentry" }, action: {} },
	});
	r.plans.set(
		"Payment provider outage",
		useTool("report", "events_record", {
			external_id: "payments-blocked",
			title: "Checkout blocked on the payment provider",
			kind: "project.blocked",
			severity: 4,
			to: "chief",
		}),
	);
	await r.send("Payment provider outage", "payments", 4);
	await until(async () =>
		(await r.groups(projectId)).find((g) => g.title === "Payment provider outage"),
	);
	await r.home.advance(60 * 60_000);
	const reported = await until(async () =>
		(await r.groups(account)).find((g) => g.title === "Checkout blocked on the payment provider"),
	);
	expect(await until(async () => r.results.get("report-call"))).toContain("event_id");
	await r.home.advance(60 * 60_000);
	await until(async () =>
		r.wakes.some(
			(w) => w.includes("Checkout blocked on the payment provider") && !w.includes("events_record"),
		)
			? true
			: undefined,
	);
	expect(reported.sourceId).toStartWith("src_");

	const message = {
		projectId,
		originEpoch: 1,
		destinationEpoch: 1,
		threadId: projectThread,
		taskId: "1",
		toolCallId: "owner-report",
		report: { external_id: "release-shipped", title: "Release 4.2 shipped", to: "chief" },
	};
	const submitted = await r.home.call("events.report.submit", message);
	expect(submitted.value).toMatchObject({ event_id: expect.stringMatching(/^[0-9a-f]{64}$/u) });
	await r.home.advance(5000);
	const resubmitted = await r.home.call("events.report.submit", {
		...message,
		taskId: "2",
		toolCallId: "next-report",
	});
	expect(resubmitted.value).toEqual(submitted.value);
	expect(
		(await r.groups(account)).filter((group) => group.title === message.report.title),
	).toHaveLength(1);
	await expect(
		r.home.call("events.report.submit", {
			projectId,
			originEpoch: 1,
			destinationEpoch: 7,
			threadId: projectThread,
			taskId: "1",
			toolCallId: "stale-report",
			report: { external_id: "stale", title: "Stale epoch", to: "chief" },
		}),
	).rejects.toThrow();
}, 180000);

test("EV-5 a focus block on the owner's calendar holds a routine event wake until the block ends", async () => {
	await using clean = new AsyncDisposableStack();
	const r = await room(clean, projectId);
	const calendar = domainService(clean);
	await calendar.configure(r.home.home, projectId, ["calendar"]);
	let advanced = 0;
	const advance = async (ms: number) => {
		advanced += ms;
		await r.home.advance(ms);
	};
	const now = Date.now() + advanced;
	calendar.records.set("calendar", [
		{
			id: "focus-1",
			title: "Quarterly planning",
			revision: "1",
			evidence: "calendar",
			attributes: { start: now - 60_000, end: now + 3 * 3_600_000, showAs: "focus" },
		},
		{
			id: "lunch-1",
			title: "Lunch",
			revision: "1",
			evidence: "calendar",
			attributes: { start: now, end: now + 3_600_000, showAs: "free" },
		},
	]);
	await advance(5 * 60_000);
	await until(async () => (calendar.reads.includes("calendar") ? true : undefined), 20000);
	await Bun.sleep(250);

	await r.send("Disk usage at 85%", "disk-usage", 2);
	await until(async () => (await r.groups()).find((g) => g.title === "Disk usage at 85%"));
	await advance(60 * 60_000);
	await Bun.sleep(250);
	expect(r.woke("Disk usage at 85%")).toBe(false);
	await advance(60 * 60_000);
	await Bun.sleep(250);
	expect(r.woke("Disk usage at 85%")).toBe(false);

	await advance(60 * 60_000);
	await until(async () => (r.woke("Disk usage at 85%") ? true : undefined), 40000);
	expect(calendar.reads.filter((domain) => domain === "calendar").length).toBeGreaterThan(1);
}, 180000);

const checkEventManagement = async (role: "manager" | "chief") => {
	await using clean = new AsyncDisposableStack();
	const scope = role === "manager" ? projectId : account;
	const r = await room(clean, scope);
	const target = r.target(scope);
	const sources = async () =>
		(
			(await r.home.call("events.sources.list", { target })) as {
				sources: { sourceId: string; provider: string }[];
			}
		).sources;
	const submit = async (text: string, tools: Step[]) => {
		r.plans.set(text, tools);
		await r.home.call("thread.submit", { thread: r.front, text });
	};
	const output = async (name: string) => {
		const raw = await until(async () => r.results.get(`${name}-call`), 35000);
		expect(r.results.get(`${name}-search`)).toContain(`events_${name}`);
		expect(JSON.parse(raw)).toStartWith("{");
		return JSON.parse(JSON.parse(raw));
	};
	await r.send("Preview queue drained", "preview-queue", 2);
	const group = await until(async () =>
		(await r.groups()).find((g) => g.title === "Preview queue drained"),
	);
	await submit("Manage the preview alerts", [
		...useTool("policy", "events_policy", {}),
		...useTool("ack", "events_ack", {
			group_ids: [group.groupId],
			outcome: "handled",
			note: "Queue recovered",
		}),
		...useTool("subscribe", "events_subscribe", { provider: "github", config: {} }),
	]);
	const policy = await output("policy");
	expect(policy.policy.baseIntervalMs).toBeGreaterThan(0);
	expect(await output("ack")).toMatchObject({ acknowledged: 1, outcome: "handled" });
	expect((await r.groups()).find((g) => g.groupId === group.groupId)?.state).toBe("resolved");
	const added = await output("subscribe");
	expect(added.status).toBe("active");
	expect(added.source_id).toMatch(/^src_/u);
	expect(added.secret).toBeUndefined();
	expect(added.hookUrl).toBeUndefined();
	expect(await sources()).toContainEqual(
		expect.objectContaining({ sourceId: added.source_id, provider: "github" }),
	);
	const id = `hk_${added.source_id.slice(4)}`;
	await until(async () => ((await r.edge.hook(id))?.active ? true : undefined), 20000);
	await submit(
		"Stop only the new subscription",
		useTool("unsubscribe", "events_unsubscribe", { source_id: added.source_id }),
	);
	const removed = await output("unsubscribe");
	expect(removed).toMatchObject({
		receipt: { status: "applied", result: { state: "removed", sourceId: added.source_id } },
	});
	await until(async () => ((await r.edge.hook(id))?.active ? undefined : true), 20000);
	expect((await sources()).map((item) => item.sourceId)).toEqual([r.created.sourceId]);
	expect(r.edge.hookCalls.filter((item) => item.hookId === id).map((item) => item.method)).toEqual([
		"POST",
		"DELETE",
	]);
	const observation = {
		external_id: "queue-restored",
		title: "Queue restored after the outage",
		kind: "observation",
		to: "self",
	};
	await submit("Record the recovery twice using its original reference", [
		...useTool("record", "events_record", observation),
		...useTool("repeat", "events_record", observation),
	]);
	const event = await output("record");
	expect(event.event_id).toMatch(/^[0-9a-f]{64}$/u);
	const duplicate = await until(async () => r.results.get("repeat-call"), 35000);
	expect(JSON.parse(JSON.parse(duplicate))).toEqual(event);
	expect((await r.groups()).filter((g) => g.title === observation.title)).toHaveLength(1);
};
test.each(["manager", "chief"] as const)(
	"the %s acknowledges alerts, manages subscriptions and records an observation once",
	checkEventManagement,
	120000,
);
