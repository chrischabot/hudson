import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executive } from "../driver/executive.ts";
import { until } from "../driver/host.ts";
import { profileId, projectId } from "../driver/mission.ts";

const managed = (body: Record<string, unknown>) =>
	String(body.instructions).includes("You manage this project");

test("a manager turn with several tool rounds asks the host for its mount once", async () => {
	const traces = await mkdtemp(join(tmpdir(), "hudson-turn-context-"));
	const previous = process.env.HUDSON_EXECUTIVE_TRACE_DIR;
	process.env.HUDSON_EXECUTIVE_TRACE_DIR = traces;
	try {
		await using stack = new AsyncDisposableStack();
		const manager = "thr_01J9MANT000000000000000501";
		let rounds = 0;
		const results = new Map<string, string>();
		const { home, grant } = await executive(stack, {
			script: async (body) => {
				if (String(body.instructions).includes("Classify each supplied source"))
					return JSON.stringify({
						findings: [{ index: 0, status: "relevant", topic: "message", reference: null }],
					});
				if (!managed(body)) return "Received.";
				for (const entry of body.input as { call_id?: string; output?: string }[])
					if (entry.call_id && entry.output !== undefined) results.set(entry.call_id, entry.output);
				const query = rounds < 4 ? "bridges" : "ferries";
				if (rounds % 4 === 3) {
					rounds += 1;
					return `Checked the ${query} three times.`;
				}
				rounds += 1;
				return [
					{
						name: "history_search",
						id: `search-${query}-${rounds}`,
						args: { threadId: manager, query },
					},
				];
			},
		});
		await home.call("thread.create", {
			threadId: manager,
			kind: "project",
			role: "project-manager",
			projectId,
			inferenceProfileId: profileId,
		});
		await grant({
			role: "manager",
			threadId: manager,
			audience: ["manager"],
			placement: { hostId: home.hostId, epoch: 1 },
		});
		const mounts = async () =>
			(await readFile(join(traces, "events.jsonl"), "utf8").catch(() => ""))
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Record<string, unknown>)
				.filter(
					(event) =>
						event.event === "hudson.rp.request" &&
						event.method === "mission.tool" &&
						event.tool === "principal_mount" &&
						event.thread === manager,
				).length;
		const verifySearches = async (query: string, firstRound: number) => {
			const prompt = `Count the ${query}.`;
			await home.call("thread.submit", { thread: manager, text: prompt });
			const entries = await until(async () => {
				const page = (await home.call("thread.entries", {
					thread: manager,
					conversation: "active",
					bodies: "full",
				})) as {
					entries: {
						id: number;
						kind: string;
						payload: { text?: string; toolName?: string; callId?: string };
					}[];
				};
				return page.entries.some(
					(entry) => entry.payload.text === `Checked the ${query} three times.`,
				)
					? page.entries
					: undefined;
			}, 30000);
			const owner = entries.find((entry) => entry.kind === "user" && entry.payload.text === prompt);
			if (!owner) throw new Error("Missing owner question in manager history.");
			for (let i = firstRound; i < firstRound + 3; i++) {
				const id = `search-${query}-${i}`;
				const receipt = entries.find(
					(entry) => entry.kind === "tool_result" && entry.payload.callId === id,
				);
				expect(receipt?.payload).toMatchObject({
					toolName: "history_search",
					isError: false,
					interrupted: false,
					result: { truncated: false },
				});
				expect(JSON.parse(results.get(id) ?? "[]")).toMatchObject([
					{
						evidenceClass: "owner",
						status: "relevant",
						span: { threadId: manager, entryId: owner.id, sourceHome: projectId },
					},
				]);
			}
		};

		await verifySearches("bridges", 1);
		const first = await mounts();
		await verifySearches("ferries", 5);
		const second = (await mounts()) - first;

		expect(rounds).toBe(8);
		expect(first).toBeGreaterThanOrEqual(1);
		expect(first).toBeLessThanOrEqual(2);
		expect(second).toBe(1);
	} finally {
		if (previous === undefined) delete process.env.HUDSON_EXECUTIVE_TRACE_DIR;
		else process.env.HUDSON_EXECUTIVE_TRACE_DIR = previous;
		await rm(traces, { recursive: true, force: true });
	}
}, 90000);
