import { expect, test } from "bun:test";
import { createAccount } from "./admin.ts";
import { bindSlackOwner, slackGatewayEdge } from "./slack-gateway.ts";

const BINDING = "bnd_slack_repair";
const ANSWER = "The review is on Thursday at ten.";

test("a final answer Slack refuses is put right by the gateway itself, once, and then it rests", async () => {
	await using stack = new AsyncDisposableStack();
	const { cp, posts, shown, refusal, gatewayFor, takeAlarm } = await slackGatewayEdge(stack);
	const owner = await createAccount(cp.origin);
	await bindSlackOwner(owner, BINDING, crypto.randomUUID());
	const gateway = gatewayFor(BINDING);
	const outboundId = "out_review";
	const send = async (frame: Record<string, unknown>) => {
		const response = await gateway.fetch(
			new Request("https://gateway.internal/_internal/output", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-hudson-account": owner.account,
					"x-hudson-caller-kind": "host",
				},
				body: JSON.stringify({ threadId: "thr_review", requestId: Bun.randomUUIDv7(), frame }),
			}),
		);
		expect(response.status, await response.clone().text()).toBe(200);
		return (await response.json()) as { readonly state: string };
	};
	await send({ t: "stream.open", outboundId, conversationId: "slack:D0OWNER" });
	await send({ t: "stream.delta", outboundId, seq: 1, text: "The review" });
	refusal.edits = 2;
	const closed = await send({ t: "stream.close", outboundId, finalMarkdown: ANSWER });
	expect(closed.state).toBe("queued");
	expect([...shown.values()].join()).not.toContain(ANSWER);

	const wake = async () => {
		const due = await takeAlarm(BINDING);
		if (typeof due !== "number") return false;
		await Bun.sleep(Math.max(0, due - Date.now()));
		await gateway.alarm();
		return true;
	};
	for (let turn = 0; turn < 6 && ![...shown.values()].join().includes(ANSWER); turn++)
		expect(await wake()).toBe(true);
	expect(posts).toHaveLength(1);
	expect(shown.size).toBe(1);
	expect([...shown.values()].join()).toContain(ANSWER);
	expect(refusal).toEqual({ edits: 0, seen: 2 });
	expect(await wake()).toBe(false);
}, 60_000);
