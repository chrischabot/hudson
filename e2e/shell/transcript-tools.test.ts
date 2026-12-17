import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import type { Page } from "playwright";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");

type Item = { readonly role?: string; readonly call_id?: string; readonly output?: unknown };

function lastUserText(request: Record<string, unknown>): string {
	const input = (request.input ?? []) as Item[];
	return JSON.stringify(input.findLast((item) => item.role === "user") ?? "");
}

function answered(request: Record<string, unknown>, callId: string): boolean {
	return ((request.input ?? []) as Item[]).some(
		(item) => item.call_id === callId && item.output !== undefined,
	);
}

async function startRoom(
	stack: AsyncDisposableStack,
	threadId: string,
	choose: Parameters<typeof startResponses>[0],
) {
	const { endpoint } = startResponses(choose);
	stack.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	stack.defer(() => host.stop());
	const init = Bun.spawnSync(
		[
			process.execPath,
			join(REPO, "apps/cli/src/main.ts"),
			"init",
			"--no-login",
			"--name",
			"Ada",
			"--timezone",
			"UTC",
		],
		{
			cwd: REPO,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HUDSON_HOME: host.home,
				LANG: "en_US.UTF-8",
			},
		},
	);
	expect(init.exitCode).toBe(0);
	await host.call("thread.create", {
		threadId,
		title: "Transcript tools",
		harness: "native",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	const { page } = await openRoom(stack, { home: host.home, threadId });
	return { page, host };
}

async function send(page: Page, text: string, waitFor: string) {
	await page.getByRole("textbox", { name: "Message composer" }).fill(text);
	await page.getByRole("button", { name: "Send message" }).click();
	await page.getByText(waitFor, { exact: false }).first().waitFor({ timeout: 30000 });
}

test("tool steps say what they did, show only the real output and the diff once", async () => {
	await using stack = new AsyncDisposableStack();
	const { page } = await startRoom(stack, "thr_01J9G6T001STEPS00000000001", (request) => {
		const said = lastUserText(request);
		if (said.includes("Run the check")) {
			if (!answered(request, "exec-1"))
				return [
					{
						name: "exec_command",
						id: "exec-1",
						args: { cmd: "printf 'hello-from-exec\\n'; echo oops >&2; exit 3" },
					},
				];
			return "The check exited with code 3.";
		}
		if (said.includes("Write the notes")) {
			if (!answered(request, "patch-1"))
				return [
					{
						name: "apply_patch",
						id: "patch-1",
						args: {
							input: "*** Begin Patch\n*** Add File: notes.md\n+# Notes\n+hello\n*** End Patch",
						},
					},
				];
			if (!answered(request, "patch-2"))
				return [
					{
						name: "apply_patch",
						id: "patch-2",
						args: {
							input:
								"*** Begin Patch\n*** Update File: notes.md\n@@\n # Notes\n-hello\n+hello world\n*** End Patch",
						},
					},
				];
			return "Notes written.";
		}
		return "Hello.";
	});

	await send(page, "Run the check", "The check exited with code 3.");
	const exec = page.locator('[data-slot="tool-step"][data-tool-name="exec_command"]');
	await expect(exec.locator('[data-slot="tool-step-title"]').textContent()).resolves.toBe(
		"printf 'hello-from-exec\\n'; echo oops >&2; exit 3",
	);
	await exec.getByText("Exit code 3", { exact: true }).waitFor({ state: "visible" });
	const execText = (await exec.textContent()) ?? "";
	expect(execText).toContain("hello-from-exec");
	expect(execText).toContain("oops");
	expect(execText).not.toContain("Wall time");
	expect(execText).not.toContain("Process exited");
	expect(execText).not.toContain("[Full output");
	expect(execText).not.toContain("exec_command");
	expect(await exec.getByRole("button", { name: "Open log" }).count()).toBe(1);

	await send(page, "Write the notes", "Notes written.");
	const steps = page.locator('[data-slot="tool-step"][data-tool-name="apply_patch"]');
	await expect(steps.locator('[data-slot="tool-step-title"]').allTextContents()).resolves.toEqual([
		"Created notes.md",
		"Edited notes.md",
	]);
	expect(await page.getByText("Used 1 tool", { exact: true }).count()).toBe(0);
	const edited = steps.nth(1);
	const editedText = (await edited.textContent()) ?? "";
	expect(editedText.split("+hello world").length - 1).toBe(1);
	expect(editedText).toContain("+++ b/notes.md");
	expect(editedText).not.toContain("workspace/");
	expect(editedText).not.toContain("Applied patch");
	expect(editedText).not.toContain("====");
	expect(await edited.getByRole("button", { name: "Open log" }).count()).toBe(0);
	const added = edited.locator('[data-diff-line="add"]');
	await expect(added.allTextContents()).resolves.toEqual(["+hello world"]);
	await expect(edited.locator('[data-diff-line="remove"]').allTextContents()).resolves.toEqual([
		"-hello",
	]);

	await edited.getByRole("button", { name: "Inspect diff" }).click();
	const inspector = page.locator('[data-slot="dock-region"][data-region="inspector"]');
	await inspector.getByText("+hello world").first().waitFor();
	expect(await inspector.textContent()).not.toContain("====");

	const transcript = await page.locator('[data-slot="conversation-row"]').allInnerTexts();
	expect(transcript.join("\n")).not.toMatch(/output-available|input-available|run-end/u);
}, 120000);

test("Regenerate appears on the latest answer only and replaces it", async () => {
	await using stack = new AsyncDisposableStack();
	let betaCount = 0;
	const { page } = await startRoom(stack, "thr_01J9G6T001REGEN00000000001", (request) => {
		const said = lastUserText(request);
		if (said.includes("Second prompt")) {
			betaCount += 1;
			return `Beta reply ${betaCount}`;
		}
		return "Alpha reply";
	});

	await send(page, "First prompt", "Alpha reply");
	const regenerate = page.getByRole("button", { name: "Regenerate" });
	await regenerate.first().waitFor({ timeout: 15000 });
	expect(await regenerate.count()).toBe(1);

	await send(page, "Second prompt", "Beta reply 1");
	await page
		.locator('article[data-row-kind="response"]', { hasText: "Beta reply 1" })
		.getByRole("button", { name: "Regenerate" })
		.waitFor({ timeout: 15000 });
	expect(await regenerate.count()).toBe(1);
	expect(
		await page
			.locator('article[data-row-kind="response"]', { hasText: "Alpha reply" })
			.getByRole("button", { name: "Regenerate" })
			.count(),
	).toBe(0);

	await regenerate.click();
	await page.getByText("Replace this answer with a new one?", { exact: true }).waitFor();
	await page.getByRole("button", { name: "Confirm", exact: true }).click();
	await page.getByText("Beta reply 2", { exact: true }).waitFor({ timeout: 30000 });
	await page
		.getByText("Beta reply 1", { exact: true })
		.waitFor({ state: "detached", timeout: 15000 });
	await page
		.locator('article[data-row-kind="response"]', { hasText: "Beta reply 2" })
		.getByRole("button", { name: "Regenerate" })
		.waitFor({ timeout: 15000 });
}, 150000);

test("a failed run says what went wrong and Try again re-runs the turn", async () => {
	await using stack = new AsyncDisposableStack();
	let healthy = false;
	let calls = 0;
	const { page, host } = await startRoom(stack, "thr_01J9G6T001RETRY00000000001", (request) => {
		const said = lastUserText(request);
		if (!said.includes("Summarise the plan")) return "Hello.";
		calls += 1;
		if (!healthy) return new Response("upstream exploded", { status: 500 });
		return "Here is the summary after trying again.";
	});

	await page.getByRole("textbox", { name: "Message composer" }).fill("Summarise the plan");
	await page.getByRole("button", { name: "Send message" }).click();
	const notice = page.locator('[data-row-kind="notice"][data-notice-kind="run-end"]');
	await notice.getByText("The model service had a temporary problem.").waitFor({ timeout: 60000 });
	const noticeText = (await notice.textContent()) ?? "";
	expect(noticeText).not.toContain("run-end");
	expect(noticeText).not.toContain("The run failed");
	const retry = notice.getByRole("button", { name: "Try again" });
	await retry.waitFor();

	healthy = true;
	const before = calls;
	await retry.click();
	await page
		.getByText("Here is the summary after trying again.", { exact: true })
		.waitFor({ timeout: 60000 });
	expect(calls).toBeGreaterThan(before);
	await retry.waitFor({ state: "detached", timeout: 10000 });

	const entries = (await host.call("thread.entries", {
		thread: "thr_01J9G6T001RETRY00000000001",
		conversation: "active",
		bodies: "full",
		limit: 50,
	})) as { readonly entries: readonly { readonly kind: string }[] };
	expect(entries.entries.filter((entry) => entry.kind === "user")).toHaveLength(1);
}, 150000);

test("the room and CLI explain a reply cutoff and the owner can continue from the partial answer", async () => {
	await using stack = new AsyncDisposableStack();
	const threadId = "thr_01J9G6T001BRKPT00000000001";
	const cuts = [
		["max_output_tokens", "The reply reached the model's output limit. Ask Hudson to continue."],
		["content_filter", "The model's content filter stopped this reply."],
		["unknown", "The model stopped before the reply was complete."],
	] as const;
	let continued = false;
	const { page, host } = await startRoom(stack, threadId, (request) => {
		const said = lastUserText(request);
		if (said.includes("Continue from there")) {
			continued = JSON.stringify(request.input).includes("First paragraph");
			return "Second paragraph.";
		}
		const cut = cuts.find(([reason]) => said.includes(`Show ${reason}`));
		if (!cut) return "Ready.";
		const [reason] = cut;
		const response = { id: `resp_short_${reason}` };
		const text = `First paragraph (${reason}).`;
		const events = [
			{ type: "response.created", response },
			{ type: "response.output_text.delta", delta: text },
			{ type: "response.incomplete", response: { ...response, incomplete_details: { reason } } },
		];
		return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	});
	const notices = page.locator('[data-row-kind="notice"][data-notice-kind="run-end"]');
	for (const [reason, message] of cuts) {
		await send(page, `Show ${reason}`, message);
		expect(
			await page.locator('article[data-row-kind="response"]').allTextContents(),
		).toContainEqual(expect.stringContaining(`First paragraph (${reason}).`));
		const notice = notices.filter({ hasText: message });
		await notice.waitFor({ timeout: 15000 });
		expect(await notice.getByRole("button", { name: "Try again" }).count()).toBe(
			reason === "unknown" ? 1 : 0,
		);
		if (reason === "max_output_tokens") {
			await send(page, "Continue from there", "Second paragraph.");
			expect(continued).toBe(true);
		}
	}
	const attached = Bun.spawnSync(
		[process.execPath, join(REPO, "apps/cli/src/main.ts"), "attach", threadId, "--no-follow"],
		{
			cwd: REPO,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HUDSON_HOME: host.home,
				LANG: "en_US.UTF-8",
			},
		},
	);
	expect(attached.exitCode).toBe(0);
	const transcript = attached.stdout.toString();
	for (const [reason, message] of cuts) {
		expect(transcript).toContain(`First paragraph (${reason}).\n  ${message}`);
	}
	expect(transcript).not.toContain("Check the sign-in");
}, 120000);

test("a long tool loop explains its step limit and the owner can resume with the last result intact", async () => {
	await using stack = new AsyncDisposableStack();
	const threadId = "thr_01J9G6T001STEPS00000000032";
	let step = 0;
	let resumed = false;
	const { page, host } = await startRoom(stack, threadId, (request) => {
		if (!lastUserText(request).includes("Review the atlas")) return "Hello.";
		if (resumed)
			return answered(request, "read-32") ? "Last page verified." : "Missing the last page.";
		step++;
		if (step === 1)
			return [
				{
					name: "apply_patch",
					id: "map",
					args: { input: "*** Begin Patch\n*** Add File: atlas.txt\n+Polaris 🧭\n*** End Patch" },
				},
			];
		return [{ name: "read", id: `read-${step}`, args: { path: "atlas.txt" } }];
	});
	await send(page, "Review the atlas", "This run reached its step limit before it finished.");
	expect(step).toBe(32);
	const retry = page
		.locator('[data-row-kind="notice"][data-notice-kind="run-end"]')
		.getByRole("button", { name: "Try again" });
	await retry.waitFor({ timeout: 10_000 });
	resumed = true;
	await retry.click();
	await page.getByText("Last page verified.", { exact: true }).waitFor({ timeout: 20_000 });
	await retry.waitFor({ state: "detached", timeout: 10_000 });
	const { entries } = await host.call("thread.entries", {
		thread: threadId,
		conversation: "active",
		bodies: "full",
		limit: 200,
	});
	if (!Array.isArray(entries)) throw new Error("Missing transcript");
	expect(entries.filter((e) => e.kind === "user")).toHaveLength(1);
	expect(
		entries.filter((e) => e.kind === "tool_result" && e.payload?.toolName === "apply_patch"),
	).toHaveLength(1);
	const result = entries.find((e) => e.kind === "tool_result" && e.payload?.callId === "read-32");
	expect(result?.payload?.isError).toBe(false);
	expect(JSON.stringify(result?.payload?.result)).toContain("Polaris 🧭");
}, 120_000);
