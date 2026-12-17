import { expect, test } from "bun:test";
import { chromeRoom } from "../driver/front-room.ts";
import { frontThreadId, installFront, projectId, startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("Twelve settled owner missions leave the desktop and phone composers in the viewport", async () => {
	await using stack = new AsyncDisposableStack();
	let host = "";
	const model = startResponses((body) => {
		if (String(body.instructions).includes("Classify each supplied source"))
			return JSON.stringify({
				findings: [{ index: 0, status: "relevant", topic: "schedule", reference: null }],
			});
		const items = body.input as {
			role?: string;
			content?: { text?: string }[];
			call_id?: string;
			output?: string;
		}[];
		const message = items.findLast((item) => item.role === "user")?.content?.[0]?.text ?? "";
		if (String(body.instructions).includes("Execute the assigned mission")) {
			const brief = /\n(Inspect release batch \d{2})\n/u.exec(message)?.[1];
			if (!brief) throw new Error("Missing batch in the assigned Mission brief.");
			return `Report for ${brief}`;
		}
		const goal = /^\/dispatch (Inspect release batch \d{2})$/u.exec(message)?.[1];
		if (!goal || !String(body.instructions).includes("You manage this project"))
			return "Acknowledged.";
		const read = `read-${goal.slice(-2)}`,
			dispatch = `dispatch-${goal.slice(-2)}`;
		const hitOutput = items.findLast((x) => x.call_id === read && x.output)?.output;
		if (!hitOutput)
			return [{ name: "history_search", id: read, args: { threadId: frontThreadId, query: goal } }];
		if (!items.some((x) => x.call_id === dispatch && x.output))
			return [
				{
					name: "mission_dispatch",
					id: dispatch,
					args: {
						owner_submission_ref: JSON.parse(hitOutput)[0].owner_submission_ref,
						terms: { brief: goal, targetHostId: host, audience: ["owner", "manager"] },
					},
				},
			];
		return "Dispatched.";
	});
	stack.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(stack, model.endpoint.url.origin, 1);
	host = p.home.hostId;
	const room = await chromeRoom(stack, p.home, await installFront(p.home));
	await room.page.goto(new URL(`/p/${projectId}`, room.page.url()).href);
	for (let n = 1; n <= 12; n++) {
		const goal = `Inspect release batch ${String(n).padStart(2, "0")}`;
		await room.send(`/dispatch ${goal}`);
		await room.page.getByText(`Report for ${goal}`, { exact: true }).waitFor();
	}
	for (const size of [
		{ width: 1280, height: 800 },
		{ width: 393, height: 852 },
	]) {
		await room.page.setViewportSize(size);
		expect(
			await room.page.locator('[data-slot="room-briefings"] [data-receipt-subject]').count(),
		).toBe(12);
		const box = await room.composer.boundingBox();
		if (!box) throw new Error("Missing composer bounding box");
		expect(box.y).toBeGreaterThanOrEqual(0);
		expect(box.y + box.height).toBeLessThanOrEqual(size.height);
		expect(await room.page.getByRole("button", { name: "Accept report" }).count()).toBe(0);
	}
}, 120000);
