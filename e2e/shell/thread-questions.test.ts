import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

const REPO = resolve(import.meta.dir, "../..");
const THREAD = "thr_01J9G6QVEST10N000000000001";

test("a question the agent asks is answered inside the thread and the run carries on with the answer", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((body) => {
		const input = (body.input ?? []) as { call_id?: string; output?: unknown }[];
		const answered = input.find((item) => item.call_id === "ask-1" && item.output !== undefined);
		if (answered)
			return `You picked ${JSON.stringify(answered.output).includes("Green") ? "Green" : "nothing"}.`;
		return [
			{
				name: "request_user_input",
				id: "ask-1",
				args: {
					questions: [
						{
							id: "color",
							header: "Color",
							question: "Which color should the button be?",
							options: [{ label: "Blue" }, { label: "Green" }],
						},
					],
				},
			},
		];
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	const init = Bun.spawnSync(
		[process.execPath, join(REPO, "apps/cli/src/main.ts"), "init", "--no-login", "--name", "Ada"],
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
		threadId: THREAD,
		title: "Button colour",
		harness: "native",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});

	const { page } = await openRoom(clean, { home: host.home, threadId: THREAD });
	await page.getByRole("textbox", { name: "Message composer" }).fill("Pick a colour with me");
	await page.getByRole("button", { name: "Send message" }).click();

	const card = page.locator('[data-slot="thread-questionnaire-host"]');
	await card.waitFor({ timeout: 30000 });
	expect(await card.getByText("Which color should the button be?").count()).toBe(1);
	expect(await card.getByText(/Step \d|Question \d/u).count()).toBe(0);

	await card.getByRole("button", { name: "Submit" }).click();
	await card.getByText("Answer every question first.").waitFor({ timeout: 5000 });

	const { interactions } = (await host.call("interaction.list", { threadId: THREAD })) as {
		interactions: { id: string; revision: number; status: string }[];
	};
	const question = interactions.find((i) => i.status === "open");
	if (!question) throw new Error("The question never opened on the host.");
	expect(
		await host
			.call("interaction.answer", {
				threadId: THREAD,
				interactionId: question.id,
				revision: question.revision,
				resolution: { kind: "approval", decision: "allow_once" },
			})
			.then(
				() => "accepted",
				(error: unknown) => String(error),
			),
	).toContain("does not fit");

	await card.getByText("Green", { exact: true }).click();
	await card.getByRole("button", { name: "Submit" }).click();
	await page.getByText("You picked Green.").first().waitFor({ timeout: 30000 });
	await card.waitFor({ state: "detached", timeout: 10000 });

	expect(
		await host
			.call("interaction.answer", {
				threadId: THREAD,
				interactionId: question.id,
				revision: question.revision,
				resolution: { kind: "question", outcome: "answered", answers: { color: { text: "Blue" } } },
			})
			.then(
				() => "accepted",
				(error: unknown) => String(error),
			),
	).toContain("already answered");
}, 180000);

const checkProposal = async (kind: "direct" | "errand") => {
	await using clean = new AsyncDisposableStack();
	const results = new Map<string, string>();
	const { endpoint } = startResponses((request) => {
		if (JSON.stringify(request).includes("Give this conversation a title"))
			return JSON.stringify({ title: "Plan" });
		for (const item of request.input as { call_id?: string; output?: string }[]) {
			if (item.call_id && item.output !== undefined) results.set(item.call_id, item.output);
		}
		if (!results.has("find"))
			return [{ id: "find", name: "tool_search", args: { query: "select:submit_plan" } }];
		const titles = ["Release proposal", "Revised proposal", "Final proposal"];
		for (const [index, title] of titles.entries()) {
			const id = `plan-${index + 1}`;
			if (!results.has(id))
				return [
					{
						name: "call_tool",
						id,
						args: {
							name: "submit_plan",
							arguments: {
								title,
								summary: "Verify the report.",
								markdown: "## Programme\nRead the input.\n\nPreserve the ending 🧭",
								assumptions: ["Local data only"],
								steps: ["Check the data", "Review changes"],
							},
						},
					},
				];
		}
		return "Review process complete.";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	const init = Bun.spawnSync(
		[process.execPath, join(REPO, "apps/cli/src/main.ts"), "init", "--no-login", "--name", "Ada"],
		{ cwd: REPO, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: host.home } },
	);
	expect(init.exitCode).toBe(0);
	const { threadId } = await host.call("thread.create", {
		title: "Plan",
		kind,
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	const next = async (title: string) =>
		until(async () => {
			const { interactions } = await host.call("interaction.list", { threadId });
			return Array.isArray(interactions)
				? interactions.find(
						(i) =>
							i.status === "open" &&
							i.payload?.kind === "plan_review" &&
							i.payload?.title === title,
					)
				: undefined;
		}, 25000);
	await host.call("thread.submit", { threadId, text: "Propose a plan for review." });
	const initial = await next("Release proposal");
	expect(JSON.parse(results.get("find") ?? "{}").tools[0]?.name).toBe("submit_plan");
	expect(initial.payload.plan.revision).toBe(1);
	await host.crash();
	await host.restart();
	expect((await next("Release proposal")).id).toBe(initial.id);
	const answer = (item: typeof initial, outcome: string, planRevision: number, feedback?: string) =>
		host.call("interaction.answer", {
			threadId,
			interactionId: item.id,
			revision: item.revision,
			resolution: { kind: "plan_review", outcome, planRevision, ...(feedback ? { feedback } : {}) },
		});
	await expect(answer(initial, "approve", 0)).rejects.toThrow(/revision/iu);
	await answer(initial, "request_changes", 1, "Include all sections.");
	const revised = await next("Revised proposal");
	expect(results.get("plan-1")).toContain("Include all sections.");
	expect(revised.payload.plan.revision).toBe(2);
	await answer(revised, "reject", 2);
	await next("Final proposal");
	expect(results.get("plan-2")).toContain("reject");
	const { page } = await openRoom(clean, { home: host.home, threadId: String(threadId) });
	const card = page.locator('[data-slot="thread-questionnaire-host"]');
	await card.waitFor({ timeout: 20000 });
	for (const part of [
		"Final proposal",
		"Verify the report.",
		"Preserve the ending 🧭",
		"Local data only",
		"Review changes",
	])
		expect(await card.textContent()).toContain(part);
	await card.getByText("Approve plan", { exact: true }).click();
	await card.getByRole("button", { name: "Next" }).click();
	await card.getByRole("button", { name: "Submit" }).click();
	await page.getByText("Review process complete.").first().waitFor({ timeout: 20000 });
	expect(results.get("plan-3")).toContain("approve");
	expect(results.get("plan-3")).not.toContain("Include all sections.");
	await card.waitFor({ state: "detached" });
};
test.each(["direct", "errand"] as const)(
	"[%s] a proposal stays open across a restart, rejects a stale review and returns the owner's decision and feedback",
	checkProposal,
	120000,
);
