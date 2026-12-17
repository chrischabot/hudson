import { expect, test } from "bun:test";
import { waitFor } from "./cli.ts";
import {
	bindSlackOwner,
	enrolledDaemon,
	slackDirectMessage,
	slackGatewayEdge,
} from "./slack-gateway.ts";

test("SYS-04: a gateway channel binding the owner adds on the edge reaches the production daemon, which discovers it from the control plane and admits the owner's message to the Chief", async () => {
	await using stack = new AsyncDisposableStack();
	const { cp } = await slackGatewayEdge(stack);
	const { owner, chiefThreadId, call } = await enrolledDaemon(stack, cp);
	const bindingId = "bnd_slack_edge_owner";
	const signingSecret = crypto.randomUUID();
	await bindSlackOwner(owner, bindingId, signingSecret);

	const sent = await slackDirectMessage(
		cp.origin,
		bindingId,
		signingSecret,
		"Please move the board review to Thursday",
	);
	expect(sent.status, await sent.clone().text()).toBe(200);

	const delivered = await waitFor(async () => {
		const res = (await call("delivery.list", { threadId: chiefThreadId })) as {
			deliveries: { kind: string; payload_json?: string; payload?: unknown }[];
		};
		return res.deliveries.find((d) =>
			JSON.stringify(d).includes("Please move the board review to Thursday"),
		);
	}, 45_000);
	expect(JSON.stringify(delivered)).toContain(bindingId);
	expect(
		cp.requests().filter((r) => r === `GET /v1/accounts/${owner.account}/channels/bindings`).length,
	).toBeGreaterThan(0);
}, 120_000);
