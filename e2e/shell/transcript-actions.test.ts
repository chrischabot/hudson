import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");

function runCli(home: string, ...args: string[]) {
	const result = Bun.spawnSync([process.execPath, join(REPO, "apps/cli/src/main.ts"), ...args], {
		cwd: REPO,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" },
	});
	if (result.exitCode !== 0) {
		throw new Error(
			`CLI failed (${result.exitCode}): ${args.join(" ")}\n${result.stderr.toString()}`,
		);
	}
	return result.stdout.toString();
}

function entryText(entry: Record<string, unknown>): string {
	const payload = entry.payload as Record<string, unknown> | undefined;
	if (typeof payload?.text === "string") return payload.text;
	const content = payload?.content;
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				typeof (part as { text?: unknown }).text === "string"
					? (part as { text: string }).text
					: "",
			)
			.join("");
	}
	return "";
}

test("rewind then fork works end-to-end from transcript UI and CLI", async () => {
	await using clean = new AsyncDisposableStack();
	let replyCount = 0;
	const { endpoint } = startResponses((body) => {
		const raw = JSON.stringify(body);
		if (raw.includes("Third prompt")) return "Gamma reply";
		if (raw.includes("Second prompt")) return "Beta reply";
		replyCount += 1;
		return replyCount === 1 ? "Alpha reply" : `Alpha reply ${replyCount}`;
	});
	clean.defer(() => endpoint.stop(true));

	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());

	const init = runCli(host.home, "init", "--no-login", "--name", "Ada", "--timezone", "UTC");
	expect(init).toContain("Hudson is set up for Ada (UTC)");

	const threadId = "thr_01J9G6TRANSCR0000000000001";
	await host.call("thread.create", {
		threadId,
		title: "Transcript journey",
		harness: "native",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});

	const { page } = await openRoom(clean, { home: host.home, threadId });
	const composer = page.getByRole("textbox", { name: "Message composer" });
	const send = page.getByRole("button", { name: "Send message" });

	await composer.fill("First prompt");
	await send.click();
	await page.getByText("Alpha reply", { exact: false }).first().waitFor({ timeout: 20000 });

	await composer.fill("Second prompt");
	await send.click();
	await page.getByText("Beta reply", { exact: false }).first().waitFor({ timeout: 20000 });

	const copyButtons = page.getByRole("button", { name: "Copy answer" });
	await copyButtons.last().click();
	await page.getByText("Copied answer", { exact: true }).waitFor({ timeout: 5000 });

	const rewindButtons = page.getByRole("button", { name: "Rewind" });
	await rewindButtons.last().click();
	await page.getByText("Rewind to before this message?", { exact: true }).waitFor();
	await page.getByRole("button", { name: "Confirm", exact: true }).click();
	await page.getByText("Beta reply", { exact: false }).waitFor({ state: "hidden", timeout: 10000 });
	await page.getByText("Alpha reply", { exact: false }).first().waitFor({ timeout: 5000 });

	const afterUiRewind = (await host.call("thread.entries", {
		thread: threadId,
		conversation: "active",
		bodies: "full",
		limit: 50,
	})) as { readonly entries: readonly Record<string, unknown>[] };
	const rewoundTexts = afterUiRewind.entries.map(entryText).join("\n");
	expect(rewoundTexts).toContain("First prompt");
	expect(rewoundTexts).toContain("Alpha reply");
	expect(rewoundTexts).not.toContain("Second prompt");
	expect(rewoundTexts).not.toContain("Beta reply");

	const forkButtons = page.getByRole("button", { name: "Fork" });
	await forkButtons.last().click();
	await page.waitForFunction(
		(orig) => location.pathname.startsWith("/t/thr_") && location.pathname !== `/t/${orig}`,
		threadId,
		{ timeout: 15000 },
	);
	const uiForkedId = new URL(page.url()).pathname.slice(3);
	expect(uiForkedId).not.toBe(threadId);
	await page.getByText("Alpha reply", { exact: false }).first().waitFor({ timeout: 15000 });

	const forkedEntries = (await host.call("thread.entries", {
		thread: uiForkedId,
		conversation: "active",
		bodies: "full",
		limit: 50,
	})) as { readonly entries: readonly Record<string, unknown>[] };
	expect(forkedEntries.entries.map(entryText).join("\n")).toContain("Alpha reply");

	runCli(host.home, "thread", "send", uiForkedId, "Third prompt", "--json");
	const deadline = performance.now() + 20000;
	let withThird: readonly Record<string, unknown>[] = [];
	while (performance.now() < deadline) {
		const res = (await host.call("thread.entries", {
			thread: uiForkedId,
			conversation: "active",
			bodies: "full",
			limit: 50,
		})) as { readonly entries: readonly Record<string, unknown>[] };
		withThird = res.entries;
		if (withThird.map(entryText).some((t) => t.includes("Gamma reply"))) break;
		await Bun.sleep(100);
	}
	const thirdUser = withThird.find(
		(e) => e.kind === "user" && entryText(e).includes("Third prompt"),
	);
	expect(thirdUser).toBeDefined();
	const thirdEntryId = Number(thirdUser?.id);

	const cliRewind = JSON.parse(
		runCli(host.home, "thread", "rewind", uiForkedId, "--entry", String(thirdEntryId), "--json"),
	) as { readonly action: string; readonly task: string };
	expect(cliRewind.action).toBe("rewind");
	expect(cliRewind.task.length).toBeGreaterThan(0);

	const afterCliRewind = (await host.call("thread.entries", {
		thread: uiForkedId,
		conversation: "active",
		bodies: "full",
		limit: 50,
	})) as { readonly entries: readonly Record<string, unknown>[] };
	const afterCliRewindText = afterCliRewind.entries.map(entryText).join("\n");
	expect(afterCliRewindText).toContain("Alpha reply");
	expect(afterCliRewindText).not.toContain("Third prompt");
	expect(afterCliRewindText).not.toContain("Gamma reply");

	const lastVisibleId = Number(afterCliRewind.entries.at(-1)?.id ?? 1);
	const cliFork = JSON.parse(
		runCli(
			host.home,
			"thread",
			"fork",
			uiForkedId,
			"--entry",
			String(lastVisibleId),
			"--title",
			"CLI Fork",
			"--json",
		),
	) as { readonly action: string; readonly thread: string };
	expect(cliFork.action).toBe("fork");
	expect(cliFork.thread).toMatch(/^thr_[0-9A-Z]{26}$/u);
	expect(cliFork.thread).not.toBe(uiForkedId);

	const attached = JSON.parse(runCli(host.home, "attach", cliFork.thread, "--json")) as {
		readonly entries: readonly { readonly id: number; readonly kind: string }[];
	};
	expect(attached.entries.length).toBeGreaterThanOrEqual(2);
}, 60000);
