import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { chromium } from "playwright";
import { hudson } from "../edge/cli.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

import { holdForRestart, reattachCommand } from "../runner/reattach.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };

const outputOf = (request: Record<string, unknown>, callId: string) =>
	((request.input ?? []) as Item[]).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

test(
	"UJ-02: local coding thread answers request_user_input, queues a follow-up during streaming, recovers from runner SIGKILL, and inspects diff",
	async () => {
		await using clean = new AsyncDisposableStack();
		const assetsRoot = await mkdtemp(join(tmpdir(), "hh-uj02-web-"));
		clean.defer(() => rm(assetsRoot, { recursive: true, force: true }));

		let marker = "";
		const { endpoint } = startResponses((request) => {
			const input = (request.input ?? []) as Item[];
			const lastUser = JSON.stringify(
				input.findLast((item) => item.role === "user")?.content ?? "",
			);
			if (lastUser.includes("Summarize the fix")) {
				return "Follow-up summary: add() now returns a + b and the test suite passed.";
			}
			if (outputOf(request, "ask-strategy") === undefined) {
				return [
					{
						name: "request_user_input",
						id: "ask-strategy",
						args: {
							context: "src/math.ts currently subtracts instead of adding.",
							questions: [
								{
									id: "strategy",
									header: "Strategy",
									question: "Which addition semantics should add() use?",
									options: [
										{ label: "Standard number addition" },
										{ label: "Checked safe integer" },
									],
								},
							],
						},
					},
				];
			}
			if (outputOf(request, "patch-math") === undefined) {
				return [
					{
						name: "apply_patch",
						id: "patch-math",
						args: {
							input:
								"*** Begin Patch\n*** Update File: src/math.ts\n@@\n-export const add = (a: number, b: number) => a - b;\n+export const add = (a: number, b: number) => a + b;\n*** End Patch",
						},
					},
				];
			}
			const cmdOut = outputOf(request, "run-tests");
			if (cmdOut === undefined) {
				return [
					{
						name: "exec_command",
						id: "run-tests",
						args: {
							cmd: `echo run >> "${marker}"; ${holdForRestart(marker)}; echo tests-passed`,
							yield_time_ms: 30_000,
						},
					},
				];
			}
			return `Fix complete. ${cmdOut}`;
		});
		clean.defer(() => endpoint.stop(true));

		const host = await startHost(endpoint.url.origin);
		clean.defer(host.stop);

		const threadId = "thr_01J9MANT000000000000000022";
		await host.call("thread.create", {
			threadId,
			title: "Fix math addition",
			inferenceProfileId: PROFILE,
		});
		await host.call("access.set", { threadId, setting: { level: "full" } });
		marker = join(host.home, "test-runs.log");

		const info = await host.call("thread.get", { threadId });
		const workspace = join((info.thread as { directory_path: string }).directory_path, "workspace");
		await mkdir(join(workspace, "src"), { recursive: true });
		await writeFile(
			join(workspace, "src", "math.ts"),
			"export const add = (a: number, b: number) => a - b;\n",
			"utf8",
		);

		const preCheckpoint = await host.call("workspace.checkpoint", {
			bindingId: threadId,
			kind: "pre_action",
		});

		const assets = await buildWebApp(assetsRoot);
		const room = await serveOwnerRoom({ assets, threadId, home: host.home });
		clean.defer(room.close);

		const browser = await chromium.launch();
		clean.defer(() => browser.close());
		const page = await browser.newPage();
		await page.goto(room.url, { waitUntil: "domcontentloaded" });
		await page
			.getByRole("textbox", { name: "Message composer" })
			.fill("Fix add() in src/math.ts and run tests.");
		await page.getByRole("button", { name: "Send message" }).click();

		const openQuestion = await until(async () => {
			const { interactions } = (await host.call("interaction.list", { threadId })) as {
				interactions: { id: string; status: string; revision?: number }[];
			};
			return interactions.find((item) => item.status === "open");
		}, 45_000);

		const listedCli = await hudson(host.home, ["approval", "list", threadId, "--json"]);
		expect(listedCli.code, listedCli.stderr).toBe(0);
		expect(listedCli.stdout).toContain(openQuestion.id);

		await host.call("interaction.answer", {
			threadId,
			interactionId: openQuestion.id,
			revision: openQuestion.revision ?? 1,
			resolution: {
				kind: "question",
				outcome: "answered",
				answers: {
					strategy: { selected: ["Standard number addition"] },
				},
			},
		});

		await until(async () => (existsSync(marker) ? true : undefined), 45_000);

		const queued = await hudson(host.home, [
			"thread",
			"send",
			threadId,
			"--follow-up",
			"Summarize the fix and test result.",
			"--json",
		]);
		expect(queued.code, queued.stderr).toBe(0);
		expect(JSON.parse(queued.stdout)).toMatchObject({ threadId, whenBusy: "followUp" });

		await reattachCommand(host, threadId, marker);
		const transcriptText = await until(async () => {
			const entries = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			const serialized = JSON.stringify(entries);
			return serialized.includes("Follow-up summary:") ? serialized : undefined;
		}, 60_000);

		expect(transcriptText).toContain('"reconciliationReason":"reattached"');
		expect(transcriptText).toContain("tests-passed");
		expect(transcriptText).toContain("Fix complete.");
		expect(transcriptText).toContain("Follow-up summary: add() now returns a + b");
		expect(readFileSync(marker, "utf8")).toBe("run\n");

		const diff = await host.call("workspace.diff", {
			bindingId: threadId,
			from: String(preCheckpoint.commit),
			to: "worktree",
		});
		expect(diff.files).toEqual([{ path: "src/math.ts", status: "M" }]);
		const patchHash = (diff.patch as { hash: string }).hash;
		const threadDir = join(workspace, "..");
		const [patchFile] = [
			...new Bun.Glob(`**/${patchHash}`).scanSync({ cwd: threadDir, dot: true }),
		];
		if (!patchFile) throw new Error(`Missing patch blob ${patchHash}`);
		const patchBody = await readFile(join(threadDir, patchFile), "utf8");
		expect(patchBody).toContain("-export const add = (a: number, b: number) => a - b;");
		expect(patchBody).toContain("+export const add = (a: number, b: number) => a + b;");

		await page.reload({ waitUntil: "domcontentloaded" });
		await page
			.getByText("Follow-up summary: add() now returns a + b", { exact: false })
			.first()
			.waitFor({ timeout: 30_000 });
	},
	{ timeout: 180_000 },
);
