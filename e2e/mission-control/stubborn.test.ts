import { expect, test } from "bun:test";
import type { InboxItem, InboxMember } from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import { crew, dispatchTeam, installAgents } from "./crew.ts";
import { startMorning } from "./morning.ts";

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("MC24 MC28 A37 a worker that ignores being asked to stop is ended, its unfinished part never counts, and its place is free again", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	await agents.mark("stubborn");
	const { reply } = crew({
		builders: ["Build part dates [wait]", "Build part teams [wait]"],
		reviewers: ["Check it."],
	});
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { decide, homes, host } = morning;
	await host.call("agents.save", { harness: "antigravity", profileId: "default", atOnce: 1 });
	const team = [{ stage: "build", count: 2, agent: "Gemini 2.5 Pro" }];
	const detailOf = async (itemId: string) =>
		(await host.call("inbox.get", { itemId })) as unknown as {
			readonly item: InboxItem | null;
			readonly team: readonly InboxMember[];
			readonly artifacts: readonly unknown[];
		};
	const yes = async () => {
		const ask = await until(async () => {
			const { items } = (await host.call("inbox.list", {})) as unknown as {
				readonly items: readonly InboxItem[];
			};
			return items.find((item) => item.ask.includes("build this?"));
		}, 60_000);
		await decide(ask.itemId, "Yes, for this project");
	};
	const prompts = async () => (await agents.events()).filter(({ event }) => event === "prompt");
	const first = await dispatchTeam(morning, team);
	await yes();
	const [busy] = await until(async () => {
		const seen = await prompts();
		return seen.length === 1 ? seen : undefined;
	}, 60_000);
	const pid = Number(busy?.pid);
	expect(alive(pid)).toBe(true);

	const { item } = await detailOf(first.itemId);
	const stopped = await homes.fieldnotes.op("mission_cancel", {
		missionId: first.missionId,
		generation: 1,
		revision: item?.revision ?? 0,
	});
	expect(stopped.status).toBe("applied");
	await until(async () => (alive(pid) ? undefined : true), 60_000);
	expect(
		(await agents.events()).some(({ event, pid: who }) => event === "ignored" && who === pid),
	).toBe(true);

	const second = await dispatchTeam(morning, [{ ...team[0], count: 1 }]);
	await until(async () => ((await prompts()).length === 2 ? true : undefined), 60_000);
	await agents.go();
	const ended = await detailOf(first.itemId);
	expect(ended.item?.tab).toBe("closed");
	expect(ended.artifacts).toEqual([]);
	expect(ended.team.filter(({ state }) => state === "working")).toEqual([]);
	expect(await prompts()).toHaveLength(2);
	const { action } = (await host.call("inbox.get", { itemId: second.itemId })) as {
		action: unknown;
	};
	expect(action).toBeDefined();
}, 180_000);
