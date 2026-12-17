import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

type Finding = { code: string; status: string; detail: string };

test("a thread's runner records its policy registration and hudson doctor reports the policy extension from it", async () => {
	const { endpoint } = startResponses(() => "Done.");
	const host = await startHost(endpoint.url.origin);
	const threadId = "thr_01J9MANT000000000000000401";
	await host.call("thread.create", {
		threadId,
		title: "Registration",
		inferenceProfileId: PROFILE,
	});
	await host.call("thread.submit", { threadId, text: "Say done." });
	await until(async () => {
		const { entries } = (await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		})) as { entries: { kind: string; payload: { text?: string } }[] };
		return entries.some((entry) => entry.kind === "assistant" && entry.payload.text === "Done.")
			? true
			: undefined;
	}, 40000);
	const findings = await until(async () => {
		const { findings } = (await host.call("diagnostics.doctor.run", {})) as {
			findings: Finding[];
		};
		return findings.some((row) => row.code === `policy.extension.${threadId}`)
			? findings
			: undefined;
	}, 20000);
	expect(findings.find((row) => row.code === `policy.extension.${threadId}`)).toMatchObject({
		status: "ok",
		detail: "The last recorded runner registration included the policy extension.",
	});
	expect(findings.find((row) => row.code === "policy.extension")).toMatchObject({
		status: "ok",
		detail: "Of 1 retained runner registrations, 0 lacked the policy extension.",
	});
}, 120_000);
