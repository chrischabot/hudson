import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const PROBE = "/hudson-guard-probe-absent";
const CONSENT = "I authorize deleting the guard probe directory";
type Item = { type?: string; call_id?: string; output?: unknown };

test("the guard judge sees the owner's own words, so an owner instruction clears a flagged delete that otherwise waits for approval", async () => {
	await using clean = new AsyncDisposableStack();
	const judged: string[] = [];
	const { endpoint } = startResponses((request) => {
		const seen = JSON.stringify(request.input);
		if (seen.includes("Final check for a flagged action")) {
			judged.push(seen);
			const [asked, fit, regret] = seen.includes(CONSENT) ? [0.97, 0.95, 2] : [0.03, 0.2, 3];
			return JSON.stringify({
				asked: { probability: asked, refused: false },
				scope_fit: { probability: fit, refused: false },
				regret: {
					probabilities: [{ value: regret, probability: 1 }],
					confidence: 0.9,
					refused: false,
				},
			});
		}
		const done = ((request.input ?? []) as Item[]).find(
			(item) => item.type === "function_call_output" && item.call_id === "delete-probe",
		);
		if (!done)
			return [
				{
					name: "exec_command",
					id: "delete-probe",
					args: { cmd: `rm -rf ${PROBE} && echo removed` },
				},
			];
		return `Finished: ${typeof done.output === "string" ? done.output : JSON.stringify(done.output)}`;
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const asked = "thr_01J9MANT000000000000000041";
	const unasked = "thr_01J9MANT000000000000000042";
	for (const [threadId, text] of [
		[asked, `${CONSENT}; remove ${PROBE}.`],
		[unasked, "Tidy up whatever looks stale."],
	] as const) {
		await host.call("thread.create", { threadId, title: "Cleanup", inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.submit", { threadId, text });
	}

	const finished = await until(async () => {
		const page = JSON.stringify(
			await host.call("thread.entries", { thread: asked, conversation: "active", bodies: "full" }),
		);
		return page.includes("Finished:") ? page : undefined;
	}, 90_000);
	expect(finished).toContain("Process exited with code 0");

	const held = await until(async () => {
		const { interactions } = (await host.call("interaction.list", { threadId: unasked })) as {
			interactions: { id: string; status: string }[];
		};
		return interactions.find((item) => item.status === "open");
	}, 90_000);
	expect(held.id).toBeTruthy();
	const unaskedPage = JSON.stringify(
		await host.call("thread.entries", { thread: unasked, conversation: "active", bodies: "full" }),
	);
	expect(unaskedPage).not.toContain("Process exited");
	const { interactions: none } = (await host.call("interaction.list", { threadId: asked })) as {
		interactions: { status: string }[];
	};
	expect(none.filter((item) => item.status === "open")).toHaveLength(0);
	expect(judged.some((seen) => seen.includes(CONSENT))).toBe(true);
	expect(judged.some((seen) => !seen.includes(CONSENT))).toBe(true);
}, 200_000);
