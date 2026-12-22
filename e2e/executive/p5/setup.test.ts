import { expect, test } from "bun:test";
import { join } from "node:path";
import { makeSspSession } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import type { SspSubscriptionCursor } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { frontThreadId, installFront, projectCli } from "../driver/mission.ts";

test("The owner previews a scoped project, confirms twice and reopens the single activated team", async () => {
	await using resources = new AsyncDisposableStack();
	const account = `acct_${"c".repeat(26)}`;
	const p = await executive(resources, { scope: account });
	await installFront(p.home, account);
	const room = await chromeRoom(resources, p.home, frontThreadId);
	await room.page.goto(new URL("/chief", room.page.url()).href, { waitUntil: "domcontentloaded" });
	await room.page.getByRole("heading", { name: "Chief of staff", exact: true }).waitFor();
	await room.page.goto(new URL("/today", room.page.url()).href, { waitUntil: "domcontentloaded" });
	await room.page.locator('[data-slot="nav-row-action"][aria-label="New project"]').click();
	await room.page
		.getByLabel("Describe the project in one paragraph")
		.fill(
			"Coordinate Ferrite support. Verify the backup every 15 minutes, up to 3 records, before briefing the owner. Daily, read up to 2 records for inventory and check weather hourly.",
		);
	const submitted = room.page.waitForResponse(
		(r) =>
			r.url().endsWith("/room/setup") && r.request().postDataJSON()?.action === "preview" && r.ok(),
	);
	await room.page.getByRole("button", { name: "Preview setup" }).click();
	const card = room.page.locator('[data-slot="setup-card"]');
	await card.getByText("Project manager · gpt-5.2-pro").waitFor();
	const cardText = await card.textContent();
	if (cardText === null) throw new Error("Missing setup card text");
	expect(cardText).toContain("Nothing is preauthorized to spend money.");
	const size = async () => ((await p.home.call("thread.list")).threads as unknown[]).length;
	expect(await size()).toBe(3);
	const preview = (await (await submitted).json()).setup.card;
	expect(preview).toMatchObject({
		accountId: account,
		sweepMinutes: 5,
		inspections: ["mission_progress", "support_queue", "review_evidence", "backup_proof"],
	});
	await p.home.armCut("before:project-created-publish");
	await card.getByRole("button", { name: "Activate project" }).click();
	const cut = await p.home.cut("before:project-created-publish");
	expect(cut.daemon).toBe(true);
	await p.home.armCut("after:project-created-delivery");
	await p.home.restart();

	const scope = Effect.runSync(Scope.make());
	resources.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	const session = await Effect.runPromise(
		makeSspSession({
			hostId: p.home.hostId,
			candidates: Effect.succeed([
				{ carrier: "unix", address: p.home.home, hostId: p.home.hostId },
			]),
			dial: dialUnixSsp(() =>
				Effect.promise(async () => {
					const discovery = await Bun.file(join(p.home.home, "daemon.json")).json();
					return { path: discovery.ownerSock, token: discovery.ownerToken };
				}),
			),
		}).pipe(Scope.provide(scope)),
	);
	const projects = (from?: SspSubscriptionCursor) =>
		Effect.runPromise(
			session
				.subscribe("host:projects", from ? { from } : undefined)
				.pipe(Stream.interruptWhen(Effect.sleep("750 millis")), Stream.runCollect),
		);
	expect((await p.home.cut("after:project-created-delivery")).requestId).toBe(cut.requestId);
	await p.home.restart();
	const head = await until(async () => {
		const [first] = await projects();
		return first;
	});
	const cursor = head.cursor as { epoch: string; seq: number };
	const replay = await projects({ epoch: cursor.epoch, seq: cursor.seq - 1 });
	expect(replay.map((frame) => [frame.kind, frame.reset])).toEqual([
		["snap", false],
		["update", false],
	]);
	const [, replayedUpdate] = replay;
	if (!replayedUpdate) throw new Error("Missing replayed update frame");
	expect(replayedUpdate.cursor).toEqual(cursor);
	const events = [replayedUpdate.body];
	expect(await projects(cursor)).toEqual([
		expect.objectContaining({ kind: "snap", reset: false, cursor }),
	]);
	const listed = room.page.locator('[data-slot="project-entry"][data-room-action="open-project"]', {
		hasText: preview.name,
	});
	await until(async () => {
		await room.page.goto(new URL("/projects", room.page.url()).href, {
			waitUntil: "domcontentloaded",
		});
		return listed.waitFor({ timeout: 2000 }).then(
			() => true,
			() => undefined,
		);
	}, 30000);
	expect(await size()).toBe(8);
	await room.page.reload({ waitUntil: "domcontentloaded" });
	await listed.click();
	await room.page.waitForURL(/\/p\/proj_/);
	await room.send("Report on the new project");
	await room.page.getByText("Verified supervised answer.", { exact: false }).first().waitFor();
	const trigger = room.page.getByRole("button", { name: /specialists? active/ });
	await trigger.click();
	const drawer = room.page.getByRole("complementary", { name: "Team & Plan Drawer" });
	for (const role of ["Support lead", "Reviewer"]) {
		const staff = drawer
			.locator("div")
			.filter({ has: room.page.getByText(role, { exact: true }) })
			.last();
		const log = room.page.waitForResponse(
			(r) => r.url().endsWith("/room/inspect") && r.request().postDataJSON().kind === "log",
		);
		await staff.getByRole("button", { name: "Log", exact: true }).click();
		expect((await log).status()).toBe(200);
		await drawer.getByRole("region", { name: "Inspector" }).waitFor();
	}
	const logged = await drawer
		.getByRole("region", { name: "Inspector" })
		.locator("pre")
		.textContent();
	if (logged === null) throw new Error("Missing inspector log text");
	await drawer.getByRole("button", { name: "Open in panel" }).click();
	const panels = room.page.getByRole("complementary", { name: "Panels" });
	await panels.getByRole("tab").first().waitFor({ state: "attached" });
	const dockLog = await panels.locator('[data-slot="dock-log"]').textContent();
	if (dockLog === null) throw new Error("Missing dock log text");
	expect(dockLog).toBe(logged);
	await room.page.keyboard.press("Escape");
	await drawer.waitFor({ state: "hidden" });
	expect(await trigger.getAttribute("aria-expanded")).toBe("false");
	const separators = "Line\u2028separator and paragraph\u2029separator";
	await p.home.call("thread.submit", {
		thread: preview.roles.find((role: { role: string }) => role.role === "manager").thread,
		text: separators,
	});
	await room.page.getByText(separators, { exact: true }).first().waitFor();
	await p.home.call("thread.submit", {
		thread: preview.roles.find((role: { role: string }) => role.role === "manager").thread,
		text: "Transcript advanced past both separators.",
	});
	await room.page
		.getByText("Transcript advanced past both separators.", { exact: true })
		.first()
		.waitFor();
	expect(await size()).toBe(8);
	expect(events).toEqual([
		{
			kind: "project.created",
			eventId: `project.created/${cut.requestId}`,
			project: expect.objectContaining({
				projectId: preview.projectId,
			}),
		},
	]);
	expect(preview.watches).toEqual([
		{ domain: "backup_proof", limit: 3, intervalMinutes: 15 },
		{ domain: "inventory", limit: 2, intervalMinutes: 1440 },
		{ domain: "weather", limit: 8, intervalMinutes: 60 },
	]);
	const ops = await p.home.call("project.read", { projectId: preview.projectId, view: "ops" });
	const scheduled = (ops.rows as { spec: { read: { domain: string } } }[]).map((r) => r.spec);
	expect(scheduled).toHaveLength(3);
	for (const watch of preview.watches)
		expect(scheduled.find((spec) => spec.read.domain === watch.domain)).toMatchObject({
			intervalMs: watch.intervalMinutes * 60000,
			read: { domain: watch.domain, limit: watch.limit },
		});
	for (const role of preview.roles)
		expect((await p.home.call("thread.get", { threadId: role.thread })).thread).toMatchObject({
			project_id: preview.projectId,
			account_id: account,
			model_id: role.family,
		});
	expect(await projectCli(p.home, "archive", preview.projectId)).toMatchObject({
		status: "applied",
	});
	const [, archived] = await projects(cursor);
	expect(archived?.body).toMatchObject({
		kind: "project.updated",
		project: { projectId: preview.projectId, status: "archived" },
	});
	const registered = (await p.home.call("project.create", { name: "Registered only" })) as {
		projectId: string;
	};
	expect(await projectCli(p.home, "archive", registered.projectId)).toMatchObject({
		status: "applied",
	});
	expect((await projectCli(p.home, "list")).projects).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ projectId: preview.projectId, status: "archived" }),
			expect.objectContaining({ projectId: registered.projectId, status: "archived" }),
		]),
	);
	await expect(projectCli(p.home, "create", "Side project")).rejects.toThrow("New project flow");
}, 75000);

test("The Chief previews only requested work and asks about an unspecified watch cadence", async () => {
	await using resources = new AsyncDisposableStack();
	const account = `acct_${"c".repeat(26)}`;
	const p = await executive(resources, { scope: account });
	await installFront(p.home, account);
	const room = await chromeRoom(resources, p.home, frontThreadId);
	await room.page.locator('[data-slot="nav-row-action"][aria-label="New project"]').click();
	const preview = async (goal: string) => {
		await room.page.getByLabel("Describe the project in one paragraph").fill(goal);
		const response = room.page.waitForResponse(
			(r) => r.url().endsWith("/room/setup") && r.request().postDataJSON()?.goal === goal && r.ok(),
		);
		await room.page.getByRole("button", { name: "Preview setup" }).click();
		const { setup } = await (await response).json();
		await room.page
			.locator('[data-slot="setup-card"]')
			.getByRole("heading", { name: setup.card.name, exact: true })
			.waitFor();
		return setup.card;
	};
	const denied = await preview("Do not set up customer support. Never read my calendar.");
	expect(denied.roles.map((r: { role: string }) => r.role)).toEqual(["manager", "ops"]);
	expect(denied.watches).toEqual([]);
	expect((await preview("Check inventory and lectures twice a day.")).watches).toMatchObject([
		{ domain: "inventory", intervalMinutes: 720 },
		{ domain: "lectures", intervalMinutes: 720 },
	]);
	expect((await preview("Check inventory every two hours.")).watches).toMatchObject([
		{ domain: "inventory", intervalMinutes: 120 },
	]);
	expect((await preview("Check lectures at 9am and 6pm.")).watches).toMatchObject([
		{ domain: "lectures", timesUtc: [540, 1080] },
	]);
	expect(
		(await preview("Launch Ferrite. Check the launch board daily and the launch metrics hourly."))
			.watches,
	).toMatchObject([
		{ domain: "launch_board", intervalMinutes: 1440 },
		{ domain: "ferrite_metrics", intervalMinutes: 60 },
	]);
	const ambiguous = await preview("Watch inventory regularly. Allocate a $500 budget.");
	expect(ambiguous.clarifications).toHaveLength(1);
	expect(ambiguous.omittedAuthority.join(" ")).toContain("$500");
	expect(await room.page.getByRole("button", { name: "Activate project" }).count()).toBe(0);
}, 90000);

test("An owner previews exact free RSVP terms and Home activates only that lecture consent", async () => {
	await using stack = new AsyncDisposableStack();
	const account = `acct_${"c".repeat(26)}`;
	const p = await executive(stack, { scope: account });
	await installFront(p.home, account);
	const { page } = await chromeRoom(stack, p.home, frontThreadId);
	await page.locator('[data-slot="nav-row-action"][aria-label="New project"]').click();
	expect(await page.getByText("Optional free lecture RSVP authorization").count()).toBe(0);
	await page
		.getByLabel("Describe the project in one paragraph")
		.fill("Read lectures daily. Keep a $500 budget.");
	const consent = {
		merchant: "Gresham College",
		recipients: ["registrar"],
		fields: ["attendee email"],
		body: "One free seat",
		terms: "Single fulfillment",
		currency: "GBP",
		limit: 2,
		expiresMs: Date.now() + 86400000,
	};
	await page.route("**/room/setup", async (route) => {
		const raw = route.request().postDataJSON() as Record<string, unknown> | null;
		if (raw?.action === "preview") {
			await route.continue({
				postData: JSON.stringify({ ...raw, lectureConsent: consent }),
			});
			return;
		}
		await route.continue();
	});
	const promised = page.waitForResponse(
		(r) =>
			r.url().endsWith("/room/setup") && r.request().postDataJSON()?.action === "preview" && r.ok(),
	);
	await page.getByRole("button", { name: "Preview setup" }).click();
	const { card } = (await (await promised).json()).setup;
	await page
		.getByRole("region", { name: "Bounded lecture authorization" })
		.getByText("Merchant: Gresham College")
		.waitFor();
	await page.getByText("Authority not granted: Keep a $500 budget").waitFor();
	await page.getByRole("button", { name: "Activate project" }).click();
	await page.getByRole("button", { name: "Open project", exact: true }).waitFor();
	type Watch = {
		source: string;
		watchDigest: string;
		consent: { state: string; watchDigest: string } | null;
		consentHistory: unknown[];
	};
	const watches = async () =>
		(await p.home.call("project.read", { projectId: card.projectId, view: "ops" })).rows as Watch[];
	const lecture = (await watches()).find((w) => w.consent?.state === "active");
	expect(lecture?.consent).toMatchObject({
		limit: 2,
		currency: "GBP",
		merchant: "Gresham College",
		recipients: ["registrar"],
		fields: ["attendee email"],
		homeEpoch: 1,
		watchDigest: lecture?.watchDigest,
		thread: card.roles.find((r: { role: string }) => r.role === "ops").thread,
		submission: {
			threadId: card.roles.find((r: { role: string }) => r.role === "manager").thread,
			submissionDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
		},
	});
	const revoked = await p.home.call("project.op", {
		projectId: card.projectId,
		op: "lecture_revoke",
		args: { source: lecture?.source, watchDigest: lecture?.watchDigest },
	});
	expect(revoked.status).toBe("applied");
	const after = (await watches()).find((w) => w.source === lecture?.source);
	expect(after?.consent?.state).toBe("revoked");
	expect(after?.watchDigest).toBe(lecture?.watchDigest);
}, 60000);

test("The shipped open command restores the Chief room on daemon boot and authenticates a port rebind", async () => {
	await using stack = new AsyncDisposableStack();
	const account = `acct_${"c".repeat(26)}`;
	const { home } = await executive(stack, { scope: account, manageRooms: true });
	await installFront(home, account);
	const first = new URL((await projectCli(home, "open", "chief")).url);
	expect(first.pathname).toBe("/chief");
	await home.crash();
	await home.restart();
	await until(
		async () => (await fetch(`${first.origin}/chief`).catch(() => null))?.ok || undefined,
	);
	const reopened = new URL((await projectCli(home, "open")).url);
	expect(reopened.origin).toBe(first.origin);
	expect(reopened.hash).not.toBe(first.hash);
	await home.crash();
	const blocker = Bun.serve({
		hostname: "127.0.0.1",
		port: Number(first.port),
		fetch: () => new Response("occupied", { status: 409 }),
	});
	stack.defer(() => blocker.stop(true));
	await home.restart();
	await expect(projectCli(home, "open", "chief")).rejects.toThrow("occupied");
	const rebound = new URL((await projectCli(home, "open", "--rebind")).url);
	expect(rebound.port).not.toBe(first.port);
	expect((await fetch(`${rebound.origin}/chief`)).ok).toBe(true);
}, 45000);

test("A setup preview without a proposed name names the project after the goal's first sentence cut at a word boundary", async () => {
	await using stack = new AsyncDisposableStack();
	const p = await executive(stack, {
		script: () => "Not a setup proposal.",
	});
	const front = await installFront(p.home);
	const roomSeat = (await p.op("room_bind", { thread: front, host: p.home.hostId, epoch: 1 }))
		.result;
	const goal =
		"Live check: write a short note listing three facts about the River Thames and brief the owner when it is done.";
	const { setup } = (await p.op("room_setup_preview", { roomSeat, goal })).result as {
		setup: { card: { name: string } };
	};
	expect(setup.card.name).toBe(
		"Live check: write a short note listing three facts about the River Thames and…",
	);
	expect(goal.startsWith(setup.card.name.slice(0, -1))).toBe(true);
	expect(Array.from(setup.card.name).length).toBeLessThanOrEqual(80);
});
