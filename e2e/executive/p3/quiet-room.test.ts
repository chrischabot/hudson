import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalJson } from "@hudson/protocol/canonical";
import { chromeRoom, visibleReceipt } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, opsThreadId, projectId, startMissionProject } from "../driver/mission.ts";
import { pairedEdge } from "../driver/paired-edge.ts";
import { startResponses } from "../fixtures/responses.ts";

async function room(clean: AsyncDisposableStack, scope = projectId) {
	const modelWakes: string[] = [];
	const provider = startResponses((body) => {
		modelWakes.push(JSON.stringify(body.input));
		return "NO_REPLY";
	});
	const edge = pairedEdge(clean, scope.startsWith("acct_") ? scope : undefined);
	clean.defer(() => provider.endpoint.stop(true));
	const { home, front } = await startMissionProject(
		clean,
		provider.endpoint.url.origin,
		1,
		undefined,
		scope,
		edge.config,
	);
	await installFront(home, scope, front);
	const op = async (op: string, args: Record<string, unknown> = {}) => {
		const reply = await home.call("project.op", { projectId: scope, op, args });
		return reply.result as Record<string, unknown>;
	};
	const state = async () =>
		(await op("room_state")) as {
			cards: { question: string; id: string; digest: string; version: number }[];
			notices: {
				id: string;
				class: string;
				body: { eventCount: number; groups: { source: string; subject: string; count: number }[] };
			}[];
		};
	const source = async (id: string) => {
		const keys = generateKeyPairSync("ed25519");
		await op("room_source", {
			source: id,
			publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
		});
		return async (event: string, fingerprint: string, severity: number, subject = event) => {
			const signal = { source: id, id: event, fingerprint, severity, class: "event", subject };
			return op("room_signal", {
				signal,
				signature: sign(
					null,
					Buffer.from(canonicalJson([scope, signal])),
					keys.privateKey,
				).toString("base64url"),
			});
		};
	};
	const ask = async (id: string) =>
		home.call("project.op", {
			projectId: scope,
			op: "decision_open",
			args: {
				decisionId: id,
				foldKey: id,
				authority: "owner",
				question: `Approve ${id}?`,
				options: ["Yes", "No"],
			},
		});
	return {
		modelWakes,
		home,
		front,
		op,
		state,
		source,
		ask,
		profiledSource: () =>
			edge.source(home, scope, "sentry", async (source) =>
				String(
					(
						await op("signal_profile", {
							source,
							ingress: "webhook",
							audience: ["owner", "manager"],
							quietThrough: 0,
							digestThrough: 2,
							digestAnchorMs: 0,
							cadenceMs: 60000,
							reason: "Build status changed",
							options: ["Inspect build", "Wait for next check"],
							recommendation: "Inspect build",
						})
					).profileDigest,
				),
			),
		carrierSource: (provider?: "sentry" | "github") => edge.source(home, scope, provider),
	};
}
for (const scope of [projectId, `acct_${"c".repeat(26)}`]) {
	test("J26 a verified outage and an overnight question remain separate in " +
		scope.slice(0, 4), async () => {
		await using clean = new AsyncDisposableStack();
		const r = await room(clean, scope),
			monitor = await r.carrierSource();
		await r.ask("rollout");
		const phone = await chromeRoom(clean, r.home, r.front);
		const sent = phone.page.waitForResponse((r) => r.url().endsWith("/room/presence") && r.ok());
		await phone.composer.fill("Draft still open");
		await sent;
		await monitor.send("finished", "build", 3);
		expect((await r.state()).notices).toHaveLength(0);
		await expect(
			r.op("room_signal", {
				signal: {
					source: monitor.source,
					id: "forged",
					fingerprint: "outage",
					severity: 5,
					class: "event",
					subject: "unauthorized outage",
				},
				signature: Buffer.alloc(64).toString("base64url"),
			}),
		).rejects.toThrow();
		const spike = scope === projectId;
		const level = spike ? "warning" : "fatal";
		const event = spike
			? await monitor.send("outage", "outage", 3, 17)
			: await monitor.send("outage", "outage", 5);
		await until(async () =>
			r.modelWakes.some(
				(raw) =>
					raw.includes(event) &&
					raw.includes("outage") &&
					raw.includes(level) &&
					raw.includes(monitor.source),
			)
				? true
				: undefined,
		);
		expect(
			r.modelWakes.filter((raw) => raw.includes(event)).every((raw) => !raw.includes("finished")),
		).toBe(true);
		expect(await r.state()).toMatchObject({
			cards: [{ id: "rollout" }],
			notices: [
				{
					class: "alert",
					body: {
						eventCount: 1,
						groups: [
							{
								subject: "outage",
								latest: {
									externalId: event,
									excerpt: expect.stringContaining(level),
									digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
								},
							},
						],
					},
				},
			],
		});
		const { page } = await chromeRoom(clean, r.home, r.front);
		if (scope.startsWith("acct_"))
			await page.goto(new URL("/chief", page.url()).href, { waitUntil: "domcontentloaded" });
		const visible = page.getByRole("region", { name: "Executive room" });
		await visible.getByRole("button", { name: "Yes", exact: true }).waitFor();
		await visibleReceipt(page, visible.getByRole("alert").getByText("outage", { exact: true }));
		expect(await visible.getByText("Approve rollout?", { exact: true }).isVisible()).toBe(true);
		await r.home.crash();
		await r.home.restart();
		await r.home.advance(14 * 60000);
		expect((await r.state()).notices).toHaveLength(1);
		await r.home.advance(60001);
		expect(await r.state()).toMatchObject({
			cards: [{ id: "rollout" }],
			notices: [{ class: "digest", body: { eventCount: 1 } }, { class: "alert" }],
		});
		await r.home.advance(8 * 3600000);
		expect((await r.state()).cards).toHaveLength(1);
		await page.reload({ waitUntil: "domcontentloaded" });
		await visible.getByText("finished", { exact: true }).waitFor();
		await visible.getByRole("button", { name: "Yes", exact: true }).click();
		await visible.getByRole("button", { name: "Yes", exact: true }).waitFor({ state: "detached" });
		expect((await r.state()).cards).toHaveLength(0);
	}, 30000);
}
test("J10 active typing blocks routine delivery until its 75 second lease expires", async () => {
	await using clean = new AsyncDisposableStack();
	const r = await room(clean),
		emit = await r.source("builds");
	const before = Date.now();
	const lease = await r.op("room_presence", { surface: "web", typing: true });
	expect(Number(lease.expiresMs) - before).toBeGreaterThanOrEqual(75000);
	await emit("ready", "ci", 3);
	await r.home.advance(70000);
	expect((await r.state()).notices).toEqual([]);
	await r.home.advance(5100);
	expect((await r.state()).notices).toMatchObject([
		{ class: "digest", body: { groups: [{ subject: "ready" }] } },
	]);
});
test("J18 forty completions coalesce across actual event offers and an independent emergency claims only its items", async () => {
	await using clean = new AsyncDisposableStack();
	const r = await room(clean),
		a = await r.profiledSource();
	await r.ask("strategy");
	await Promise.all(Array.from({ length: 40 }, (_, i) => a.send(`Completed ${i}`, "same-work", 3)));
	expect((await r.state()).notices).toHaveLength(0);
	await a.send("Outage", "same-work", 5);
	const surface = await chromeRoom(clean, r.home, r.front);
	await visibleReceipt(surface.page, surface.page.getByText("Outage", { exact: true }).first());
	await surface.page.getByText("Approve strategy?", { exact: true }).waitFor();
	expect((await r.state()).notices).toMatchObject([
		{ class: "alert", body: { eventCount: 1, groups: [{ subject: "Outage" }] } },
	]);
	await r.home.advance(900001);
	expect((await r.state()).notices[0]).toMatchObject({
		class: "digest",
		body: { eventCount: 40, groups: [{ count: 40 }] },
	});
	expect((await r.state()).cards).toHaveLength(1);
}, 30000);
test("J18 a fresh-group storm folds new groups from its source", async () => {
	await using clean = new AsyncDisposableStack();
	const r = await room(clean),
		a = await r.profiledSource();
	await r.ask("progress");
	await Promise.all(Array.from({ length: 56 }, (_, i) => a.send(`Group ${i}`, `group-${i}`, 3)));
	await r.home.advance(900001);
	const { occurrences } = await r.op("signal_ledger");
	expect(new Set((occurrences as { fingerprint: string }[]).map((o) => o.fingerprint)).size).toBe(
		56,
	);
	const all = (await r.state()).notices.flatMap((n) => n.body.groups);
	expect(all.some((g) => g.source === a.source && g.count > 1)).toBe(true);
}, 30000);

test("J18 independent sources retain separate groups across an open question", async () => {
	await using clean = new AsyncDisposableStack();
	const r = await room(clean),
		a = await r.profiledSource(),
		b = await r.profiledSource();
	await r.ask("progress");
	await a.send("First check", "shared-name", 3);
	await b.send("Independent check", "shared-name", 3);
	expect((await r.state()).notices).toEqual([]);
	await r.home.advance(900001);
	const groups = (await r.state()).notices.flatMap((n) => n.body.groups);
	expect(groups.map((g) => g.source).sort()).toEqual([a.source, b.source].sort());
	expect(groups.every((g) => g.count === 1)).toBe(true);
}, 30000);

test("A verified emergency held for a day survives fingerprint reuse and later routine wakes after reopening Home", async () => {
	await using clean = new AsyncDisposableStack();
	const r = await room(clean),
		send = await r.source("monitor");
	await r.op("project_pause");
	await send("outage", "service", 5);
	await r.home.advance(86400001);
	await send("recovered", "service", 3);
	expect((await r.state()).notices).toEqual([]);
	await r.home.crash();
	await r.home.restart();
	await r.home.advance(86400001);
	await r.op("project_resume");
	expect((await r.state()).notices).toMatchObject([
		{ class: "alert", body: { groups: [{ subject: "outage", count: 1 }] } },
	]);
	await r.home.advance(60001);
	expect((await r.state()).notices[0]).toMatchObject({
		class: "digest",
		body: { groups: [{ subject: "recovered", count: 1 }] },
	});
	await send("deployed", "release", 3);
	await r.home.advance(3600001);
	expect((await r.state()).notices[0]).toMatchObject({
		class: "digest",
		body: { groups: [{ subject: "deployed" }] },
	});
}, 30000);

test("Refreshing a card and asking another question share the first fifteen-minute hold", async () => {
	await using clean = new AsyncDisposableStack();
	const r = await room(clean),
		send = await r.source("build-monitor");
	const terms = {
		thread: opsThreadId,
		generation: 1,
		effectKey: "order",
		action: {
			op: "spend",
			recipient: "orders",
			amountMinor: 2000,
			currency: "USD",
			orderDigest: "a".repeat(64),
		},
		expiresMs: Date.now() + 60000,
	};
	const card = {
		decisionId: "first",
		foldKey: "first",
		authority: "owner",
		question: "Approve the order?",
		options: ["Approve", "Decline"],
		approval: { option: "Approve", terms },
	};
	await r.op("decision_open", card);
	expect((await r.state()).cards).toMatchObject([{ id: "first", version: 1 }]);
	await send("stable", "build", 3);
	await r.home.advance(14 * 60000);
	await r.op("decision_open", {
		...card,
		expectedVersion: 1,
		question: "Approve the revised order?",
		approval: { option: "Approve", terms: { ...terms, expiresMs: Date.now() + 3600000 } },
	});
	expect((await r.state()).cards).toMatchObject([{ id: "first", version: 2 }]);
	await r.ask("second");
	expect((await r.state()).notices).toEqual([]);
	await r.home.crash();
	await r.home.restart();
	await r.home.advance(900001);
	const roomState = await r.state();
	expect(roomState.cards.map((c) => c.id).sort()).toEqual(["first", "second"]);
	expect(roomState.notices).toMatchObject([
		{ class: "digest", body: { groups: [{ subject: "stable" }] } },
	]);
}, 30000);
