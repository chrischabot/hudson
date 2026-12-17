import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { chromium } from "playwright";
import { traceRoomPage, visibleReceipt } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { frontThreadId, projectId, startMissionProject } from "../driver/mission.ts";
import { receiptLink } from "../fixtures/receipt-link.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J00 a revised briefing after parent relocation retains the failed child and fences two stale receipts", async () => {
	await using clean = new AsyncDisposableStack();
	const link = await receiptLink(clean);
	const oldAnswer = Promise.withResolvers<void>();
	let a = "",
		b = "",
		round = 0;
	const { endpoint, dispatchFromRoom } = startResponses(async (body) => {
		const text = JSON.stringify(body.input);
		if (String(body.instructions).includes("Execute the assigned mission")) {
			if (text.includes("Prepare the revised summary")) return "Revised mission concluded.";
			if (round++ === 0)
				return [
					{
						name: "spawn_agent",
						id: "local-fail",
						args: { target_host: a, message: "Check the failed local assignment." },
					},
					{
						name: "spawn_agent",
						id: "remote-old",
						args: { target_host: b, message: "Proceed with the old assignment." },
					},
				];
			if (round === 2) return [{ name: "await", id: "wait", args: { mode: "all", timeout_s: 60 } }];
			return "Obsolete mission completed.";
		}
		if (text.includes("Check the failed local assignment."))
			return Response.json(
				{ error: { type: "invalid_request_error", message: "Fixture rejected local assignment" } },
				{ status: 400 },
			);
		if (text.includes("Proceed with the old assignment.")) {
			await oldAnswer.promise;
			return "PRIVATE-WORKER-MARKER";
		}
		return "Ops acknowledged.";
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 3, (src, dst, socket) =>
		src === 1 && dst === 0 ? link.route(socket) : socket,
	);
	clean.defer(() => oldAnswer.resolve());
	const [source, worker, dest] = project.hosts;
	if (!source || !worker || !dest) throw new Error("Expected three hosts");
	a = source.hostId;
	b = worker.hostId;
	const {
		id: missionId,
		thread,
		change,
	} = await dispatchFromRoom(clean, project.home, "Coordinate two assignments.");
	await until(async () => (round >= 2 ? true : undefined));
	oldAnswer.resolve();
	await link.arrived;
	const migrationId = Bun.randomUUIDv7();
	await source.call("thread.move", {
		threadId: thread,
		migrationId,
		destinationHostId: dest.hostId,
	});
	await until(async () =>
		JSON.stringify(await source.call("move.status", { migrationId })).includes('"phase":"complete"')
			? true
			: undefined,
	);
	const { revision } = await until(async () => {
		const m = await project.mission(missionId);
		return m && m.revision >= 5 ? m : undefined;
	});
	const edit = await change("mission_steer", {
		generation: 1,
		revision,
		brief: "Prepare the revised summary",
	});
	expect(edit).toMatchObject({ generation: 2 });
	link.setOffline(true);
	const one = await link.replay();
	expect(one.result).toMatchObject({ disposition: "obsolete" });
	await expect(link.replay()).rejects.toThrow("Receipt replay failed: 403");
	link.setOffline(false);
	link.unblock();
	const projection = JSON.stringify(await project.briefing("Revised mission concluded."));
	expect(projection.match(/"outcome_summary"/g)).toHaveLength(1);
	expect(projection).toContain("failed");
	expect(projection).toContain("superseded");
	expect(projection).toContain("evidenceDigest");
	expect(projection).not.toContain("PRIVATE-WORKER-MARKER");
	const root = await mkdtemp(join(tmpdir(), "hudson-briefing-"));
	clean.defer(() => rm(root, { recursive: true, force: true }));
	const room = await serveOwnerRoom({
		assets: await buildWebApp(root),
		threadId: frontThreadId,
		home: source.home,
	});
	clean.defer(room.close);
	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const page = await browser.newPage();
	traceRoomPage(page);
	const url = new URL(room.url);
	url.pathname = `/p/${projectId}`;
	const milestones: string[] = [];
	page.on("response", (res) => {
		const path = new URL(res.url()).pathname;
		if (path.startsWith("/room/") && path !== "/room/events")
			milestones.push(`${path} ${res.status()}`);
	});
	page.on("requestfailed", (r) =>
		milestones.push(`${new URL(r.url()).pathname} ${r.failure()?.errorText}`),
	);
	page.on("pageerror", (err) => milestones.push(err.message));
	await page.goto(url.href, { waitUntil: "domcontentloaded" });
	const reports = page.locator(`[data-receipt-subject="${missionId}/2"]`);
	const receipt = projection.match(/"evidenceDigest":"([0-9a-f]{64})"/u)?.[1];
	expect(receipt).toBeDefined();
	const assertBriefing = async () => {
		try {
			await reports
				.getByText("Revised mission concluded.", { exact: true })
				.waitFor({ timeout: 30000 });
			milestones.push("briefing rendered");
			for (const label of [
				"Attempt 1: failed",
				"Attempt 1: replaced by a later attempt",
				`Receipt SHA-256 ${receipt}`,
			])
				expect(await reports.getByText(label, { exact: true }).isVisible()).toBe(true);
			expect(await reports.getByText("Revised mission concluded.", { exact: true }).count()).toBe(
				1,
			);
			expect(await reports.textContent()).not.toContain("PRIVATE-WORKER-MARKER");
		} catch (error) {
			throw new Error(`Owner room milestones: ${milestones.join(", ")}`, { cause: error });
		}
	};
	await assertBriefing();
	await page.reload({ waitUntil: "domcontentloaded" });
	await assertBriefing();
	await visibleReceipt(page, reports.getByText(`Receipt SHA-256 ${receipt}`, { exact: true }));
	const trace = process.env.HUDSON_EXECUTIVE_TRACE_DIR;
	if (trace) await reports.screenshot({ path: join(trace, "project-briefing.png") });
}, 100000);
