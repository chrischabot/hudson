import { expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { viewMissionBriefing } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { startMissionProject } from "../driver/mission.ts";
import { receiptLink } from "../fixtures/receipt-link.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J21 steering and cancelling Mission A leaves Mission B free to finish", async () => {
	await using clean = new AsyncDisposableStack();
	let remote = "",
		started = false,
		originalRound = 0,
		revised = false,
		attempted = false;
	const allowB = Promise.withResolvers<void>(),
		allowWorker = Promise.withResolvers<void>();
	const { endpoint, dispatchFromRoom } = startResponses(async (body) => {
		const text = JSON.stringify(body.input);
		if (String(body.instructions).includes("Execute the assigned mission")) {
			if (text.includes("Independent B")) {
				await allowB.promise;
				return "B finished independently.";
			}
			if (text.includes("Revised A")) {
				revised = true;
				return [{ name: "await", id: "sleep-a", args: { mode: "sleep", timeout_s: 60 } }];
			}
			if (originalRound++ === 0)
				return [
					{
						name: "spawn_agent",
						id: "child-a",
						args: {
							target_host: remote,
							message: "Long running A worker",
							write_paths: ["interval.txt"],
						},
					},
				];
			return [{ name: "await", id: "wait-a", args: { mode: "all", timeout_s: 60 } }];
		}
		if (text.includes("Long running A worker")) {
			started = true;
			await allowWorker.promise;
			if (!attempted) {
				attempted = true;
				return [
					{
						name: "apply_patch",
						id: "interval",
						args: { input: "*** Begin Patch\n*** Add File: interval.txt\n+effect\n*** End Patch" },
					},
				];
			}
			return "Late A outcome.";
		}
		return "Ops received B.";
	});
	clean.defer(() => endpoint.stop(true));
	const inbound = await receiptLink(clean),
		outbound = await receiptLink(clean);
	inbound.unblock();
	outbound.unblock();
	const p = await startMissionProject(clean, endpoint.url.origin, 2, (src, dst, path) =>
		src === 1 && dst === 0 ? outbound.route(path) : inbound.route(path),
	);
	clean.defer(() => {
		allowB.resolve();
		allowWorker.resolve();
	});
	const worker = p.hosts[1];
	if (!worker) throw new Error("Expected remote worker");
	remote = worker.hostId;
	const { id, change } = await dispatchFromRoom(clean, p.home, "First A");
	const { id: b } = await dispatchFromRoom(clean, p.home, "Independent B");
	const a = await until(async () => {
		const state = await p.mission(id);
		return started && state?.state === "waiting" ? state : undefined;
	});
	expect((await p.mission(b))?.state).toBe("reserved");
	const [child] = (await worker.call("thread.list")).threads as { threadId: string }[];
	if (!child) throw new Error("Expected worker child thread");
	const ledger = join(worker.home, "threads", child.threadId, "workspace", "interval.txt");
	const effects = () =>
		stat(ledger).then(
			() => 1,
			(err: NodeJS.ErrnoException) => {
				if (err.code === "ENOENT") return 0;
				throw err;
			},
		);
	expect(await effects()).toBe(0);
	inbound.setOffline(true);
	outbound.setOffline(true);
	const edit = await change("mission_steer", {
		generation: 1,
		revision: a.revision,
		brief: "Revised A",
	});
	expect(edit).toMatchObject({ generation: 2 });
	const next = await until(async () => {
		const st = await p.mission(id);
		return revised && st?.generation === 2 && st.state === "waiting" ? st : undefined;
	});
	const cancel = await change("mission_cancel", { generation: 2, revision: next.revision });
	expect(cancel).toMatchObject({ state: "cancelled", generation: 3 });
	allowWorker.resolve();
	await until(async () => {
		const page = await worker.call("thread.entries", {
			thread: child.threadId,
			conversation: "active",
			bodies: "full",
			limit: 32,
		});
		const entries = JSON.stringify(page);
		return attempted &&
			entries.includes("interval") &&
			/offline|denied|unavailable|refused|obsolete|unknown.tool|not registered|not mounted|not found/i.test(
				entries,
			)
			? true
			: undefined;
	});
	expect(await effects()).toBe(0);
	allowB.resolve();
	const events = JSON.stringify(await p.briefing("B finished independently."));
	expect(events.match(/"outcome_summary"/g)).toHaveLength(1);
	expect(events).not.toContain("Late A outcome.");
	inbound.setOffline(false);
	outbound.setOffline(false);
	await viewMissionBriefing(clean, p.home, "B finished independently.");
	await until(async () => ((await p.mission(id))?.state === "cancelled" ? true : undefined));
	expect(await effects()).toBe(0);
}, 45000);
