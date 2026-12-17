import { expect, test } from "bun:test";
import { until } from "../driver/host.ts";
import { installFront, profileId, projectId, startMissionProject } from "../driver/mission.ts";
import { pairedEdge } from "../driver/paired-edge.ts";
import { startResponses } from "../fixtures/responses.ts";

const account = `acct_${"c".repeat(26)}`;
const projectThread = "thr_01J9MANT000000000000000099";
const projectOps = "thr_01J9MANT000000000000000097";

type Setup = { hookUrl: string; secret: string };
type Group = { groupId: string; title: string; severity: number; urgency: string };

async function chief(
	clean: AsyncDisposableStack,
	homeScope: string,
	triage?: { target: string; urgency: string },
) {
	const wakes: string[] = [];
	const provider = startResponses((body) => {
		const raw = JSON.stringify(body);
		if (raw.includes("decision_inbound_event_triage"))
			return JSON.stringify({
				urgency: {
					choice: triage?.urgency ?? "routine",
					probabilities: [{ value: triage?.urgency ?? "routine", probability: 0.9 }],
					confidence: 0.9,
					refused: false,
				},
				target_project: {
					choice: triage?.target ?? "account",
					probabilities: [{ value: triage?.target ?? "account", probability: 0.9 }],
					confidence: 0.9,
					refused: false,
				},
				action_needed: { probability: 0.8, refused: false },
				prompt_injection: { probability: 0.01, refused: false },
			});
		wakes.push(JSON.stringify(body.input));
		return "NO_REPLY";
	});
	clean.defer(() => provider.endpoint.stop(true));
	const edge = pairedEdge(clean, account);
	const { home } = await startMissionProject(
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
	const create = async (scope = homeScope) =>
		(await home.call("events.source.create", {
			target: target(scope),
			provider: "sentry",
			config: {},
			consent: true,
		})) as { sourceId: string; setup: Setup; receipt: { status: string } };
	const hookOf = (sourceId: string) => `hk_${sourceId.slice(4)}`;
	const registered = (sourceId: string) =>
		until(async () => {
			const hook = await edge.hook(hookOf(sourceId));
			return hook?.active ? hook : undefined;
		}, 20000);
	const send = (setup: Setup, subject: string, group: string, severity: 1 | 2 | 3 | 4 | 5) => {
		const token = setup.hookUrl.split("/").at(-1);
		if (!token) throw new Error(`Invalid hookUrl: ${setup.hookUrl}`);
		return edge.deliver(
			home,
			{ token, secret: setup.secret, provider: "sentry" },
			subject,
			group,
			severity,
		);
	};
	const groups = async (scope: string) =>
		((await home.call("events.groups.list", { target: target(scope) })) as { groups: Group[] })
			.groups;
	const addProject = async () => {
		await home.call("mission.network.configure", {
			projectId,
			profileId,
			homeHostId: home.hostId,
			ops: { threadId: projectOps, hostId: home.hostId, epoch: 1 },
			peers: [],
		});
		await home.call("project.op", {
			projectId,
			op: "project_init",
			args: { name: "Checkout service", goal: "Keep the checkout service healthy" },
		});
		await home.call("thread.create", {
			threadId: projectOps,
			role: "ops",
			projectId,
			inferenceProfileId: profileId,
		});
		await installFront(home, projectId, projectThread);
	};
	return {
		scope: homeScope,
		home,
		edge,
		wakes,
		target,
		create,
		hookOf,
		registered,
		send,
		groups,
		addProject,
	};
}

test("UJ-14 an owner creates a webhook source and a severity rule over SSP and the next delivery lands as a ruled group", async () => {
	await using clean = new AsyncDisposableStack();
	const c = await chief(clean, projectId);
	const created = await c.create();
	expect(created.receipt.status).toBe("applied");
	expect(created.setup.hookUrl).toContain("/h/");
	const hook = await c.registered(created.sourceId);
	expect(hook).toMatchObject({ sourceId: created.sourceId, targetId: projectId });
	const rule = (await c.home.call("events.rule.put", {
		target: c.target(c.scope),
		rule: {
			priority: 10,
			kind: "severity",
			match: { provider: "sentry" },
			action: { severity: 4 },
		},
	})) as { ruleId: string; revision: number };
	expect(rule.revision).toBe(1);
	await expect(
		c.home.call("events.rule.put", {
			target: c.target(c.scope),
			expectedRevision: 0,
			rule: {
				ruleId: rule.ruleId,
				priority: 10,
				kind: "severity",
				match: { provider: "sentry" },
				action: { severity: 4 },
			},
		}),
	).rejects.toThrow();
	const listed = (await c.home.call("events.rules.list", { target: c.target(c.scope) })) as {
		rules: { ruleId: string; kind: string }[];
	};
	expect(listed.rules).toEqual([
		expect.objectContaining({ ruleId: rule.ruleId, kind: "severity" }),
	]);
	await c.send(created.setup, "Checkout latency rising", "checkout-latency", 2);
	const group = await until(async () =>
		(await c.groups(c.scope)).find((g) => g.title === "Checkout latency rising"),
	);
	expect(group.severity).toBe(4);
	await c.home.advance(60 * 60_000);
	await until(async () =>
		c.wakes.some((w) => w.includes("Checkout latency rising")) ? true : undefined,
	);
	const sources = (await c.home.call("events.sources.list", { target: c.target(c.scope) })) as {
		sources: { sourceId: string; health: { received24h: number; coverage: string } }[];
	};
	expect(sources.sources).toEqual([
		expect.objectContaining({
			sourceId: created.sourceId,
			health: expect.objectContaining({ received24h: 1, coverage: "healthy" }),
		}),
	]);
	await c.home.call("events.source.remove", {
		target: c.target(c.scope),
		sourceId: created.sourceId,
	});
	await until(async () =>
		(await c.edge.hook(c.hookOf(created.sourceId)))?.active ? undefined : true,
	);
	expect(c.edge.hookCalls.filter((h) => h.hookId === c.hookOf(created.sourceId))).toEqual([
		{ method: "POST", hookId: c.hookOf(created.sourceId) },
		{ method: "DELETE", hookId: c.hookOf(created.sourceId) },
	]);
}, 120000);

test("EV-1 a project route rule sends a matching account webhook to the project manager and triage routes the next one", async () => {
	await using clean = new AsyncDisposableStack();
	const c = await chief(clean, account, { target: projectId, urgency: "important" });
	await c.addProject();
	const created = await c.create();
	await c.registered(created.sourceId);
	await c.home.call("events.rule.put", {
		target: c.target(projectId),
		rule: {
			priority: 5,
			kind: "route",
			match: { provider: "sentry", severity_min: 4 },
			action: {},
		},
	});
	await c.send(created.setup, "Payment gateway down", "gateway", 4);
	const routed = await until(async () =>
		(await c.groups(projectId)).find((g) => g.title === "Payment gateway down"),
	);
	expect(routed.severity).toBe(4);
	expect((await c.groups(account)).map((g) => g.title)).not.toContain("Payment gateway down");
	await c.home.advance(60 * 60_000);
	await until(async () =>
		c.wakes.some((w) => w.includes("Payment gateway down")) ? true : undefined,
	);
	await c.send(created.setup, "Invoice export slow", "invoices", 2);
	const triaged = await until(async () =>
		(await c.groups(projectId)).find((g) => g.title === "Invoice export slow"),
	);
	expect(triaged.urgency).toBe("expedite");
	expect((await c.groups(account)).map((g) => g.title)).not.toContain("Invoice export slow");
}, 120000);

test("SH-1 a hook registration killed between claim and send is delivered once after restart, and one killed after send reconciles to a single hook", async () => {
	await using clean = new AsyncDisposableStack();
	const c = await chief(clean, projectId);
	await c.home.armCut("before:events.hook.register");
	const first = c.create();
	const cutBefore = await c.home.cut("before:events.hook.register");
	expect(cutBefore.daemon).toBe(true);
	await first.catch(() => undefined);
	await c.home.restart();
	await c.home.advance(31_000);
	const sources = async () =>
		(
			(await c.home.call("events.sources.list", { target: c.target(c.scope) })) as {
				sources: { sourceId: string }[];
			}
		).sources;
	const [before] = await until(async () => {
		const s = await sources();
		return s.length ? s : undefined;
	});
	if (!before) throw new Error("Expected registered source before restart");
	await c.registered(before.sourceId);
	expect(c.edge.hookCalls.filter((h) => h.hookId === c.hookOf(before.sourceId))).toHaveLength(1);

	await c.home.armCut("after:events.hook.register");
	const second = c.create();
	await c.home.cut("after:events.hook.register");
	await second.catch(() => undefined);
	const sent = c.edge.hookCalls.find((h) => h.hookId !== c.hookOf(before.sourceId));
	if (!sent) throw new Error("Expected second hook call");
	expect(sent.method).toBe("POST");
	await c.home.restart();
	await c.home.advance(65_000);
	await until(
		async () =>
			c.edge.hookCalls.filter((h) => h.hookId === sent.hookId).length >= 2 ? true : undefined,
		20000,
	);
	expect(await c.edge.hook(sent.hookId)).toMatchObject({ hookId: sent.hookId, active: true });
	const sourceId = `src_${sent.hookId.slice(3)}`;
	const posted = c.edge.hookCalls.length;
	const setup = (await c.home.call("events.source.rotate", {
		target: c.target(c.scope),
		sourceId,
	})) as { setup: Setup };
	await until(
		async () =>
			c.edge.hookCalls.slice(posted).some((h) => h.hookId === sent.hookId) ? true : undefined,
		20000,
	);
	await c.send(setup.setup, "After the crash", "crash-check", 3);
	await until(async () => (await c.groups(c.scope)).find((g) => g.title === "After the crash"));
}, 180000);

test("EV-3 a hub hook lease renews on the fake clock before it expires", async () => {
	await using clean = new AsyncDisposableStack();
	const c = await chief(clean, projectId);
	const created = await c.create();
	await c.registered(created.sourceId);
	const expiresAt = async () =>
		(
			(await c.home.call("events.sources.list", { target: c.target(c.scope) })) as {
				sources: { expiresAt?: number; health: { coverage: string } }[];
			}
		).sources[0];
	const leased = await until(async () => {
		const s = await expiresAt();
		return s?.health.coverage === "healthy" ? s : undefined;
	});
	const hookId = c.hookOf(created.sourceId);
	expect(c.edge.hookCalls.filter((h) => h.hookId === hookId)).toHaveLength(1);
	await c.home.advance(22 * 3_600_000);
	await Bun.sleep(250);
	expect(c.edge.hookCalls.filter((h) => h.hookId === hookId)).toHaveLength(1);
	await c.home.advance(90 * 60_000);
	const renewed = await until(async () => {
		const s = await expiresAt();
		return s?.health.coverage === "healthy" && (s.expiresAt ?? 0) > (leased.expiresAt ?? 0)
			? s
			: undefined;
	}, 20000);
	expect(c.edge.hookCalls.filter((h) => h.hookId === hookId)).toHaveLength(2);
	if (renewed.expiresAt === undefined || leased.expiresAt === undefined) {
		throw new Error("Expected leased and renewed expiresAt timestamps");
	}
	expect(renewed.expiresAt - leased.expiresAt).toBeGreaterThanOrEqual(23 * 3_600_000);
}, 120000);
