import { expect, test } from "bun:test";
import { join } from "node:path";
import { direct } from "../driver/direct.ts";
import { effectDestination } from "../driver/executive.ts";
import { until } from "../driver/host.ts";
import { opsThreadId, projectId, startMissionProject } from "../driver/mission.ts";
import { receiptLink } from "../fixtures/receipt-link.ts";
import { startResponses } from "../fixtures/responses.ts";

const hour = 3600000;
test("J16 a recent child effect and an unreachable worker each postpone a stall until observations confirm silence", async () => {
	await using stack = new AsyncDisposableStack();
	const link = await receiptLink(stack);
	link.unblock();
	let target = "",
		child = "",
		turn = 0;
	const recorded = Promise.withResolvers<void>(),
		sleeping = Promise.withResolvers<void>(),
		work = Promise.withResolvers<void>(),
		finished = Promise.withResolvers<void>(),
		started = Promise.withResolvers<void>();
	const model = startResponses(async (b) => {
		const input = JSON.stringify(b.input);
		if (String(b.instructions).includes("Execute the assigned mission")) {
			if (turn++ === 0)
				return [
					{
						id: "create-worker",
						name: "spawn_agent",
						args: {
							target_host: target,
							message: "Generate progress report",
							write_paths: ["progress.txt"],
						},
					},
					{
						id: "silent-worker",
						name: "spawn_agent",
						args: { target_host: target, message: "Watch independent job", write_paths: [] },
					},
				];
			if (turn === 2) {
				const output = (b.input as { call_id?: string; output?: string }[]).find(
					(o) => o.call_id === "create-worker" && o.output,
				);
				if (!output?.output) throw new Error("Missing create-worker output");
				child = JSON.parse(output.output).target;
				return [{ id: "await-worker", name: "await", args: { mode: "all", timeout_s: 86400 } }];
			}
			return "Progress checked.";
		}
		if (input.includes("Watch independent job")) {
			sleeping.resolve();
			await finished.promise;
			return "Watch complete.";
		}
		if (input.includes("Generate progress report")) {
			started.resolve();
			await work.promise;
			if (!input.includes("record-progress"))
				return [
					{
						name: "apply_patch",
						id: "record-progress",
						args: {
							input:
								"*** Begin Patch\n*** Add File: progress.txt\n+Verified one case.\n*** End Patch",
						},
					},
				];
			recorded.resolve();
			await finished.promise;
			return "Documented.";
		}
		return "NO_REPLY";
	});
	stack.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(
		stack,
		model.endpoint.url.origin,
		2,
		(source, _target, socket) => (source === 0 ? link.route(socket) : socket),
	);
	const remote = p.hosts[1];
	if (!remote) throw new Error("Missing second host");
	stack.defer(() => {
		work.resolve();
		finished.resolve();
	});
	target = remote.hostId;
	const id = "01J9MANT000000000000000079";
	await p.dispatch(id, `thr_${id}`, "Track an active remote specialist");
	await started.promise;
	await until(async () => ((await p.mission(id))?.state === "waiting" ? true : undefined));
	const notices = async () =>
		(
			(await p.home.call("project.op", { projectId, op: "room_state", args: {} })).result as {
				notices: { body: { reason?: string } }[];
			}
		).notices.filter((n) => n.body.reason === "stalled");
	const advance = (ms: number) => Promise.all([remote.advance(ms), p.home.advance(ms)]);
	await sleeping.promise;
	await advance(40 * 60000);
	work.resolve();
	await until(async () =>
		(await Bun.file(join(remote.home, "threads", child, "workspace", "progress.txt")).exists())
			? true
			: undefined,
	);
	await recorded.promise;
	await advance(6 * 60000);
	await advance(8 * hour - 46 * 60000);
	await p.home.pauseAt("after:sweep-observed");
	await advance(4 * hour + 300001);
	await p.home.paused("after:sweep-observed");
	expect(await notices()).toHaveLength(0);
	await p.home.resume("after:sweep-observed");
	link.setOffline(true);
	await p.home.pauseAt("after:sweep-unreachable");
	await advance(9 * hour);
	await p.home.paused("after:sweep-unreachable");
	expect(await notices()).toHaveLength(0);
	await p.home.resume("after:sweep-unreachable");
	link.setOffline(false);
	await advance(302000);
	await until(async () => ((await notices()).length === 1 ? true : undefined));
	finished.resolve();
}, 45000);
test("J16 a confirmed stall holds the Mission executor before transmission of an approved payment", async () => {
	await using stack = new AsyncDisposableStack();
	const d = await direct(stack);
	const run = await d.open();
	const { ledger: orders, blob } = await effectDestination(stack, d.home.home, [
		{ operation: "spend", recipient: "parts" },
	]);
	const digest = await blob("a replacement part");
	const action = {
			op: "spend",
			recipient: "parts",
			currency: "USD",
			amountMinor: 100,
			orderDigest: digest,
		},
		effectKey = "replace-part";
	await d.owner("effect_authorize", {
		thread: opsThreadId,
		generation: 1,
		effectKey,
		action,
		expiresMs: Date.now() + 24 * hour,
	});
	const hold = Promise.withResolvers<void>();
	stack.defer(hold.resolve);
	d.missionGates.set(run, hold.promise);
	d.transferred.set(run, { effectKey, action });
	await d.home.advance(121000);
	expect(await d.missionLedger(run)).toMatchObject({ run, state: "mission" });
	await d.home.advance(12 * hour + 310000);
	await until(async () =>
		JSON.stringify(
			await d.home.call("project.op", { projectId, op: "room_state", args: {} }),
		).includes('"reason":"stalled"')
			? true
			: undefined,
	);
	hold.resolve();
	const thread = String((await d.call("effect_receipts", { run })).missionThreadId);
	const entry = await until(async () => {
		const log = await d.home.call("thread.entries", {
			thread,
			conversation: "active",
			bodies: "full",
		});
		return (log.entries as unknown[]).find((e) =>
			JSON.stringify(e).includes("mission_spend_on_hold"),
		);
	});
	expect(JSON.stringify(entry)).toContain("held");
	expect(d.replayed.has(run)).toBe(false);
	expect(orders).toHaveLength(0);
}, 45000);
