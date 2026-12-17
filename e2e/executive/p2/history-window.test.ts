import { expect, test } from "bun:test";
import { executive } from "../driver/executive.ts";
import { until } from "../driver/host.ts";
import { installFront, opsThreadId, profileId, projectId } from "../driver/mission.ts";

test("PM can locate a dated source in a half-open interval without exposing private text", async () => {
	await using stack = new AsyncDisposableStack();
	const manager = "thr_01J9MANT000000000000000571";
	let windowStart = 0;
	let reply: string | undefined;
	let arrived = false;
	const { home, grant, submit, result } = await executive(stack, {
		script: async (body) => {
			if (String(body.instructions).includes("Classify each supplied source")) {
				if (!arrived) {
					arrived = true;
					await submit(opsThreadId, "Decision ruby", { historyAudience: ["manager"] });
				}
				return JSON.stringify({
					findings: [{ index: 0, status: "relevant", topic: "message", reference: null }],
				});
			}
			if (!String(body.instructions).includes("You manage this project")) return "Received.";
			for (const entry of body.input as { call_id?: string; output?: string }[])
				if (entry.call_id === "recap" && entry.output !== undefined) reply = entry.output;
			if (reply !== undefined) return "Found the dated source.";
			return [
				{
					name: "history_search",
					id: "recap",
					args: {
						threadId: opsThreadId,
						query: "",
						sinceMs: windowStart,
						limit: 1,
					},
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
	const token = await grant({
		role: "manager",
		threadId: manager,
		audience: ["manager"],
		placement: { hostId: home.hostId, epoch: 1 },
	});
	const visible = await submit(opsThreadId, "Decision sapphire", { historyAudience: ["manager"] });
	if (visible.writtenMs === undefined) throw new Error("Expected a dated submission");
	windowStart = visible.writtenMs;
	await submit(opsThreadId, "Decision amber", { historyAudience: ["owner"] });
	const search = (bounds: Record<string, number>) =>
		result("history_search", { threadId: opsThreadId, query: "Decision", ...bounds }, token);
	expect(await search({ untilMs: windowStart })).toMatchObject({ hits: [] });
	expect(await search({ sinceMs: windowStart, untilMs: windowStart + 1 })).toMatchObject({
		hits: [{ span: visible.span, writtenMs: windowStart }],
	});
	expect(await search({ sinceMs: windowStart })).toMatchObject({ hits: [{ span: visible.span }] });
	await expect(search({ sinceMs: windowStart, untilMs: windowStart })).rejects.toThrow();
	await expect(
		result(
			"history_search",
			{ threadId: manager, events: true, query: "", sinceMs: 5, untilMs: 5 },
			token,
		),
	).rejects.toThrow("sinceMs must precede untilMs");
	await home.call("thread.submit", { thread: manager, text: "What changed?" });
	const output = await until(async () => reply, 30000);
	expect(JSON.parse(output)).toMatchObject([{ writtenMs: windowStart, span: visible.span }]);
	expect(output).not.toContain("sapphire");
	expect(output).not.toContain("amber");
	expect(arrived).toBe(true);
	expect(output).not.toContain("ruby");
	expect(await search({ sinceMs: windowStart })).toMatchObject({
		hits: [{ snippet: "Decision ruby" }, { span: visible.span }],
	});
}, 45000);

test.each(["manager", "chief"] as const)(
	"the %s can find a dated event on its own route without replaying the raw message",
	async (role) => {
		await using stack = new AsyncDisposableStack();
		const scope = role === "manager" ? projectId : `acct_${"c".repeat(26)}`;
		let threadId = "";
		const results = new Map<string, string>();
		const { home, front } = await executive(stack, {
			scope,
			script: async (body) => {
				if (String(body.instructions).includes("Classify each supplied source"))
					return JSON.stringify({
						findings: [{ index: 0, status: "relevant", topic: "incident", reference: "INC-731" }],
					});
				if (!JSON.stringify(body.input).includes("Recall recent events")) return "NO_REPLY";
				for (const item of body.input as { call_id?: string; output?: string }[])
					if (item.call_id && item.output !== undefined) results.set(item.call_id, item.output);
				if (!results.has("find-tool"))
					return [{ name: "tool_search", id: "find-tool", args: { query: "events_record" } }];
				const recorded = results.get("record");
				if (!recorded)
					return [
						{
							name: "events_record",
							id: "record",
							args: { external_id: "recovery", title: "INC-731 Checkout recovered", to: "self" },
						},
					];
				const at = JSON.parse(recorded).occurred_at;
				const args = { threadId, events: true, query: "Checkout", sinceMs: at, untilMs: at + 1 };
				if (!results.has("event")) return [{ name: "history_search", id: "event", args }];
				if (!results.has("past"))
					return [
						{ name: "history_search", id: "past", args: { ...args, sinceMs: 0, untilMs: at } },
					];
				if (!results.has("foreign"))
					return [
						{ name: "history_search", id: "foreign", args: { ...args, threadId: opsThreadId } },
					];
				return "NO_REPLY";
			},
		});
		threadId = role === "manager" ? await installFront(home, scope) : front;
		await home.call("thread.submit", { thread: threadId, text: "Recall recent events" });
		await until(async () => results.get("foreign"), 30000);
		const receipt = JSON.parse(results.get("record") ?? "null");
		expect(JSON.parse(results.get("event") ?? "null")).toMatchObject([
			{
				evidenceClass: "event",
				eventId: receipt.event_id,
				receivedMs: receipt.occurred_at,
				reference: "INC-731",
			},
		]);
		expect(results.get("event")).not.toContain("Checkout recovered");
		expect(JSON.parse(results.get("past") ?? "null")).toEqual([]);
		expect(results.get("foreign")).not.toContain(receipt.event_id);
	},
	45000,
);
