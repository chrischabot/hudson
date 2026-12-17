import { expect, test } from "bun:test";
import { startHost } from "../driver/host.ts";
import { profileId } from "../driver/mission.ts";

test("Executive evaluation rejects an unbound subscription on a fixture transport before any request", async () => {
	await using stack = new AsyncDisposableStack();
	let count = 0;
	const endpoint = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			count++;
			return Response.json({});
		},
	});
	stack.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	stack.defer(host.stop);
	await expect(
		host.call("inference.evaluation.start", {
			profileId,
			sessionRef: "ses_01J9MANT000000000000000021",
			model: "gpt-5.2-codex",
			maxRequests: 1,
			maxSeconds: 5,
			confirmed: true,
		}),
	).rejects.toThrow();
	expect(count).toBe(0);
}, 20000);
