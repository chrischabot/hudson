import { expect, test } from "bun:test";
import { newThreadId, profileId, startHarnessHost, until } from "./driver.ts";

const reviewIds = async (host: Awaited<ReturnType<typeof startHarnessHost>>, thread: string) => [
	...new Set((await host.entries(thread)).match(/rev_[0-9A-HJKMNP-TV-Z]{26}/gu) ?? []),
];

test("UJ-26 harness sign-in, held bus review and Claude to native handoff", async () => {
	const host = await startHarnessHost();
	try {
		const claudeAuth = await host.cli("harness", "auth", "start", "claude", "--json");
		expect(claudeAuth.code).not.toBe(0);
		expect(claudeAuth.stderr).toContain("claude auth login");

		const agy = JSON.parse(
			(await host.cli("harness", "auth", "start", "antigravity", "--json")).stdout,
		);
		expect(agy.method).toBe("stdin_code");
		expect(agy.authorizeUrl).toContain("https://accounts.fixture.test/");
		const completed = await host.cli(
			"harness",
			"auth",
			"complete",
			agy.attemptId,
			"--code",
			"fixture-code",
			"--json",
		);
		expect(JSON.parse(completed.stdout).status).toBe("completed");
		expect(
			(await host.vendor()).some((e) => e.event === "login" && e.code === "fixture-code"),
		).toBe(true);

		const abandoned = JSON.parse(
			(await host.cli("harness", "auth", "start", "antigravity", "--json")).stdout,
		);
		expect(
			JSON.parse(
				(await host.cli("harness", "auth", "cancel", abandoned.attemptId, "--json")).stdout,
			),
		).toEqual({ cancelled: true });
		const stale = await host.cli("harness", "auth", "complete", abandoned.attemptId, "--json");
		expect(JSON.parse(stale.stdout).status).toBe("failed");

		const codex = JSON.parse(
			(await host.cli("harness", "auth", "start", "codex", "--json")).stdout,
		);
		expect(codex).toMatchObject({ method: "device_code", userCode: "ABCD-12345" });
		expect(codex.verificationUri).toContain("https://auth.fixture.test/");
		expect(
			JSON.parse((await host.cli("harness", "auth", "complete", codex.attemptId, "--json")).stdout)
				.status,
		).toBe("completed");

		const thread = newThreadId();
		await host.call("thread.create", {
			threadId: thread,
			harness: "claude",
			inferenceProfileId: profileId,
		});
		await host.peer("thread.submit", { thread, text: "Bus relay one." });
		const first = await until(async () => {
			const ids = await reviewIds(host, thread);
			return ids.length === 1 ? ids[0] : undefined;
		});
		const dismissed = await host.cli("harness", "review", "dismiss", thread, first, "--json");
		expect(JSON.parse(dismissed.stdout)).toEqual({ dismissed: true });

		await host.peer("thread.submit", { thread, text: "Bus relay two." });
		const second = await until(async () =>
			(await reviewIds(host, thread)).find((id) => id !== first),
		);
		const dispatched = await host.cli(
			"harness",
			"review",
			"dispatch",
			thread,
			second,
			"--text",
			"Edited relay two.",
			"--json",
		);
		expect(JSON.parse(dispatched.stdout).dispatched).toBe(true);
		await host.answered(thread, "claude answered.");
		const prompts = (await host.vendor()).filter((e) => e.event === "prompt");
		expect(prompts.map((e) => e.text)).toEqual(["Edited relay two."]);
		expect(prompts.some((e) => e.text?.includes("Bus relay"))).toBe(false);

		const toNative = await host.cli("harness", "switch", thread, "native", "--json");
		expect(JSON.parse(toNative.stdout).appliesAt).toBe("next_load");
		await host.call("thread.submit", { thread, text: "Continue natively." });
		await host.answered(thread, "Hudson native answered.");

		await host.cli("harness", "switch", thread, "claude", "--json");
		await host.call("thread.submit", { thread, text: "Back to Claude." });
		const handoff = await until(async () =>
			(await host.vendor()).find(
				(e) => e.event === "prompt" && e.text?.includes("Back to Claude."),
			),
		);
		expect(handoff.text).toContain("Hudson native answered.");
		const spawns = (await host.vendor()).filter(
			(e) => e.event === "spawn" && e.harness === "claude",
		);
		expect(spawns.at(-1)?.resume).toBeNull();
	} finally {
		await host.stop();
	}
}, 120000);
