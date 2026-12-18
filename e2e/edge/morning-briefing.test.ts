import { expect, test } from "bun:test";
import { waitFor } from "./cli.ts";
import {
	bindSlackOwner,
	enrolledDaemon,
	slackDirectMessage,
	slackGatewayEdge,
} from "./slack-gateway.ts";

function zoneAtLocalNoon(nowMs: number) {
	const offset = 12 - new Date(nowMs).getUTCHours();
	return offset === 0 ? "Etc/GMT" : offset > 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${-offset}`;
}

test("SYS-05: an account reachable only through an edge gateway binding receives its morning briefing on Slack, filled with the owner's open decisions", async () => {
	await using stack = new AsyncDisposableStack();
	const { cp, posts } = await slackGatewayEdge(stack);
	const { owner, accountId, call } = await enrolledDaemon(
		stack,
		cp,
		{ HUDSON_CHANNEL_SWEEP_MS: "1000" },
		["--timezone", zoneAtLocalNoon(Date.now())],
	);
	expect(
		await call("project.op", {
			projectId: accountId,
			op: "decision_open",
			args: {
				decisionId: "board-review",
				foldKey: "board-review",
				authority: "owner",
				question: "Move the board review to Thursday?",
				options: ["Move it", "Keep Tuesday"],
			},
		}),
	).toMatchObject({ status: "applied" });

	const bindingId = "bnd_slack_briefing";
	const signingSecret = crypto.randomUUID();
	await bindSlackOwner(owner, bindingId, signingSecret);
	const sent = await slackDirectMessage(cp.origin, bindingId, signingSecret, "Morning");
	expect(sent.status, await sent.clone().text()).toBe(200);

	const briefing = await waitFor(
		async () => posts.find((post) => JSON.stringify(post).includes("Good morning, Owner")),
		60_000,
	);
	const text = JSON.stringify(briefing);
	expect(text).toContain("Waiting on you");
	expect(text).toContain("Move the board review to Thursday?");
	expect(briefing.channel).toBe("D0OWNER");
	expect(
		cp
			.requests()
			.some(
				(r) => r === `POST /v1/accounts/${owner.account}/channels/bindings/${bindingId}/output`,
			),
	).toBe(true);
	for (let sweep = 0; sweep < 3; sweep++) await call("chief.briefing", { dispatch: true });
	expect(posts.filter((post) => JSON.stringify(post).includes("Good morning")).length).toBe(1);
}, 150_000);
