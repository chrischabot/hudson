import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { viewMissionBriefing } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J17 a remote file effect survives lost ACK and reconciles once at the relocated parent", async () => {
	await using clean = new AsyncDisposableStack();
	const write = Promise.withResolvers<void>();
	let target = "",
		round = 0,
		workerRound = 0;
	const { dispatchFromRoom, endpoint, requests } = startResponses(async (body) => {
		if (String(body.instructions).includes("Execute the assigned mission")) {
			if (round++ === 0)
				return [
					{
						name: "spawn_agent",
						id: "publish",
						args: {
							target_host: target,
							message: "Publish the dispatch receipt.",
							write_paths: ["dispatch.txt"],
						},
					},
				];
			if (round === 2) return [{ name: "await", id: "wait", args: { mode: "all", timeout_s: 90 } }];
			return JSON.stringify(body.input).includes("succeeded")
				? "Receipt reconciled at the current placement."
				: "Receipt unavailable.";
		}
		if (String(body.instructions).includes("Coordinate missions")) return "Received.";
		if (workerRound++ === 0) {
			await write.promise;
			return [
				{
					name: "apply_patch",
					id: "write",
					args: {
						input: "*** Begin Patch\n*** Add File: dispatch.txt\n+received-order-17\n*** End Patch",
					},
				},
			];
		}
		if (workerRound === 2) return [{ name: "read", id: "verify", args: { path: "dispatch.txt" } }];
		return "Recorded the confirmed receipt.";
	});
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 3);
	clean.defer(() => write.resolve());
	const [a, b, c] = p.hosts;
	if (!a || !b || !c) throw new Error("Expected three hosts");
	target = c.hostId;
	await c.armCut("after:terminal-outbox");
	const { id, thread } = await dispatchFromRoom(clean, p.home, "Reconcile the dispatch receipt.");
	await until(async () => ((await p.mission(id))?.state === "waiting" ? true : undefined));
	const child = await until(async () => {
		const rows = (await c.call("thread.list")).threads as { threadId: string }[];
		return rows.length ? rows : undefined;
	});
	expect(child).toHaveLength(1);
	const [childThread] = child;
	if (!childThread) throw new Error("Expected child thread");
	const ledger = join(c.home, "threads", childThread.threadId, "workspace", "dispatch.txt");
	const migrationId = Bun.randomUUIDv7();
	await a.call("thread.move", { threadId: thread, migrationId, destinationHostId: b.hostId });
	write.resolve();
	const cut = await c.cut("after:terminal-outbox");
	expect(cut.daemon).toBe(true);
	const before = await stat(ledger);
	expect(await readFile(ledger, "utf8")).toBe("received-order-17\n");
	await until(async () =>
		JSON.stringify(await a.call("move.status", { migrationId })).includes('"phase":"complete"')
			? true
			: undefined,
	);
	await c.restart();
	const result = JSON.stringify(await p.briefing("Receipt reconciled at the current placement."));
	expect(result.match(/"outcome_summary"/g)).toHaveLength(1);
	expect((await stat(ledger)).ino).toBe(before.ino);
	expect((await stat(ledger)).mtimeMs).toBe(before.mtimeMs);
	expect(await readFile(ledger, "utf8")).toBe("received-order-17\n");
	expect(
		requests.some((r) => r.includes("received-order-17") && r.includes("function_call_output")),
	).toBe(true);
	await expect(a.call("thread.submit", { thread, text: "Stale placement" })).rejects.toThrow();
	await viewMissionBriefing(clean, p.home, "Receipt reconciled at the current placement.");
}, 60000);

test("J17 reconciles a committed external order after SIGKILL before acknowledgement", async () => {
	await using clean = new AsyncDisposableStack();
	let remote = "",
		missionRound = 0,
		workerRound = 0,
		confirmed = "",
		missing = false,
		observed = "";
	const ready = Promise.withResolvers<void>(),
		committed = Promise.withResolvers<void>(),
		recovered = Promise.withResolvers<void>();
	const { dispatchFromRoom, endpoint } = startResponses(async (body) => {
		if (String(body.instructions).includes("Coordinate missions")) return "Filed.";
		const input = JSON.stringify(body.input);
		if (String(body.instructions).includes("Execute the assigned mission")) {
			if (missionRound++ === 0)
				return [
					{
						name: "spawn_agent",
						id: "ship",
						args: {
							target_host: remote,
							message: "Submit order J17 to the external spool and reconcile its receipt.",
							write_paths: ["order.json"],
						},
					},
				];
			if (missionRound === 2)
				return [{ name: "await", id: "wait", args: { mode: "all", timeout_s: 90 } }];
			if (input.includes(`Reconciled external receipt ${confirmed}`) && confirmed)
				return `Reconciled external receipt ${confirmed}`;
			return "Awaiting receipt.";
		}
		if (workerRound++ === 0) {
			await ready.promise;
			return [
				{
					name: "apply_patch",
					id: "order",
					args: {
						input:
							'*** Begin Patch\n*** Add File: order.json\n+{"id":"J17","description":"dispatch receipt"}\n*** End Patch',
					},
				},
			];
		}
		if (workerRound === 2) {
			await committed.promise;
			return [{ name: "read", id: "receipt-first", args: { path: "order-receipt.txt" } }];
		}
		if (workerRound === 3) {
			observed = JSON.stringify((body.input as unknown[]).slice(-2));
			missing = input.includes("receipt-first") && /no file at order-receipt.txt/i.test(input);
			await recovered.promise;
			return [{ name: "read", id: "reconcile", args: { path: "order-receipt.txt" } }];
		}
		if (workerRound === 4 && confirmed && input.includes(confirmed))
			return [
				{
					name: "send_input",
					id: "evidence",
					args: { target: "parent", message: `Reconciled external receipt ${confirmed}` },
				},
			];
		return `Reconciled external receipt ${confirmed}`;
	});
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 3);
	clean.defer(() => {
		ready.resolve();
		committed.resolve();
		recovered.resolve();
	});
	const [home, parent, worker] = p.hosts;
	if (!home || !parent || !worker) throw new Error("Expected three hosts");
	remote = worker.hostId;
	const { thread } = await dispatchFromRoom(clean, p.home, "Reconcile the external order.");
	const child = await until(async () => {
		const r = (await worker.call("thread.list")).threads as { threadId: string }[];
		return r[0]?.threadId;
	});
	const directory = join(worker.home, "threads", child, "workspace"),
		ledger = join(worker.home, "orders.sqlite");
	const launch = (mode: string) =>
		Bun.spawn(
			[
				process.execPath,
				new URL("../fixtures/order-service.ts", import.meta.url).pathname,
				directory,
				ledger,
				mode,
			],
			{ env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
	const service = launch("hold");
	clean.defer(async () => {
		if (service.exitCode === null && service.signalCode === null) service.kill("SIGKILL");
		await service.exited;
	});
	ready.resolve();
	const witness = await new Response(
		service.stdout.pipeThrough(
			new TransformStream({
				transform(chunk, controller) {
					controller.enqueue(chunk);
					controller.terminate();
				},
			}),
		),
	).text();
	expect(witness.trim()).toBe("committed");
	expect(await Bun.file(join(directory, "order-receipt.txt")).exists()).toBe(false);
	service.kill("SIGKILL");
	await service.exited;
	expect(service.signalCode).toBe("SIGKILL");
	committed.resolve();
	const migrationId = Bun.randomUUIDv7();
	await home.call("thread.move", {
		threadId: thread,
		migrationId,
		destinationHostId: parent.hostId,
	});
	await until(async () =>
		JSON.stringify(await home.call("move.status", { migrationId })).includes('"phase":"complete"')
			? true
			: undefined,
	);
	await until(async () => (missing ? true : undefined)).catch((e) => {
		throw new Error(`External receipt read: ${observed}`, { cause: e });
	});
	const retry = launch("recover");
	expect(await retry.exited).toBe(0);
	confirmed = (await readFile(join(directory, "order-receipt.txt"), "utf8")).trim();
	recovered.resolve();
	const events = await p.briefing(`Reconciled external receipt ${confirmed}`);
	await viewMissionBriefing(clean, p.home, `Reconciled external receipt ${confirmed}`);
	expect(JSON.stringify(events).match(/"outcome_summary"/g)).toHaveLength(1);
	const db = new Database(ledger, { readonly: true });
	try {
		expect(db.query("SELECT * FROM orders").all()).toEqual([
			{ id: "J17", description: "dispatch receipt", receipt: confirmed },
		]);
	} finally {
		db.close();
	}
}, 70000);
