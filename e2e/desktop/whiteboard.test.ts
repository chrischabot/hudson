import { expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	renameSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { executive } from "../executive/driver/executive.ts";
import { until } from "../executive/driver/host.ts";
import { installFront, projectId } from "../executive/driver/mission.ts";
import { joinAudio, virtualAudio } from "./fixtures/whiteboard-peer.ts";
import { prepareIsolatedDesktopEnv } from "./isolated-desktop.ts";

const fixture = new URL("./fixtures/whiteboard-codex.ts", import.meta.url).pathname;

async function room(
	stack: AsyncDisposableStack,
	project = false,
	options: Parameters<typeof executive>[1] = {},
) {
	const scope = project ? projectId : `acct_${"c".repeat(26)}`;
	const { home, op, dispatch, briefing } = await executive(stack, {
		...options,
		scope,
		manageRooms: true,
	});
	await installFront(home, scope);
	const opened = await home.call("room.open", {
		scope: project ? scope : "chief",
		surface: "desktop",
	});
	const env = await prepareIsolatedDesktopEnv(stack, "hh-board-", { hudsonHome: home.home });
	const root = env.root;
	const shim = join(env.fakeBin, "codex");
	writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "${root}" "$@"\n`);
	chmodSync(shim, 0o755);
	const mode = (value: string) => writeFileSync(join(root, "mode"), value);
	mode("allowed");
	const { app, page } = await env.launch([
		...virtualAudio,
		...(project ? [`--owner-room=${opened.url}`] : []),
	]);
	await page.waitForURL(/^http:\/\/127\.0\.0\.1:/u);
	if (!project) await page.getByText("Chief", { exact: true }).first().click();
	const open = async () => {
		await page.locator("[data-whiteboard-open]").click();
		await page
			.locator(".wb-save")
			.filter({ hasText: "Saved on this device" })
			.waitFor({ state: "attached" });
	};
	await open();
	const calls = () =>
		existsSync(join(root, "calls"))
			? readFileSync(join(root, "calls"), "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l) as Record<string, unknown>)
			: [];
	const tool = async (id: string) => until(async () => calls().find((c) => c.id === id));
	const button = (key: string) => page.locator(`[data-wb="${key}"]`);
	const stage = page.locator("[data-wb-stage]");
	const ask = async (text: string) => {
		const field = page.getByRole("textbox", { name: "Question for Hudson" });
		await field.fill(text);
		await field.press("Enter");
		if (text !== "Limit")
			await until(async () => ((await field.inputValue()) === "" ? true : undefined));
	};
	return {
		app,
		home,
		op,
		dispatch,
		briefing,
		page,
		open,
		mode,
		root,
		calls,
		tool,
		button,
		stage,
		ask,
	};
}

test("The project board finds an earlier Hudson worker’s result without reopening the mission", async () => {
	await using stack = new AsyncDisposableStack();
	let stage = 0;
	const finding = "The counter sample reached 83 requests.";
	const summary = "The load test is done.";
	const { home, dispatch, briefing, page, button, root, ask, calls } = await room(stack, true, {
		script: (request) => {
			const seat = String(request.instructions);
			if (seat.includes("Execute the assigned mission")) {
				if (stage++ === 0)
					return [
						{
							name: "spawn_agent",
							id: "sample",
							args: { message: "Measure the load on checkout." },
						},
					];
				if (stage === 2)
					return [{ name: "await", id: "wait", args: { mode: "all", timeout_s: 15 } }];
				return summary;
			}
			if (seat.includes("Coordinate missions")) return "Received the briefing.";
			return finding;
		},
	});
	const id = "01J9MANT000000000000000051";
	await dispatch(id, `thr_${id}`, "Review traffic.");
	await briefing(summary);
	const inspect = () => home.call("project.read", { projectId, view: "mission_team", id });
	const previous = await inspect();
	expect(previous.rows).toMatchObject([
		{ role: "orchestrator", result: summary },
		{ role: "builder", result: finding },
	]);
	await button("sources").click();
	await button("project").click();
	await button("dismiss").click();
	await button("call").click();
	await joinAudio(page, root);
	await button("mute").click();
	await ask("NoAccess");
	await until(async () => calls().find((c) => c.id === "quick-NoAccess" && c.ok === false));
	expect(calls().filter((c) => c.assignment)).toHaveLength(0);
	await ask("Previous");
	await button("evidence").waitFor();
	await button("evidence").click();
	expect(await page.locator(".wb-findings").textContent()).toContain(finding);
	expect(await page.locator(".wb-finding summary").textContent()).toContain(`missions/${id}:`);
	await button("dismiss").click();
	for (const [prompt, id, count] of [
		["Point", "worker", 3],
		["Mark", "marker", 4],
	] as const) {
		await ask(prompt);
		await page.locator(`.wb-note[data-object="${id}"][data-selected="true"]`).waitFor();
		await page.waitForFunction(
			(expected) => {
				const top = document.querySelector(".wb-toolbar")?.getBoundingClientRect().bottom;
				const bottom = document.querySelector(".wb-zoom")?.getBoundingClientRect().top;
				const boxes = [...document.querySelectorAll(".wb-note")].map((el) =>
					el.getBoundingClientRect(),
				);
				return (
					top &&
					bottom &&
					boxes.length === expected &&
					boxes.every(
						(box) =>
							box.top > top &&
							box.bottom < bottom &&
							box.left >= 0 &&
							box.right <= window.innerWidth,
					)
				);
			},
			count,
			{ timeout: 3000 },
		);
	}
	expect(
		calls()
			.filter((c) => c.assignment)
			.map((c) => c.assignment),
	).toEqual(["project"]);
	expect((await inspect()).rows).toEqual(previous.rows);
	await button("end").click();
}, 60000);

test("Investigating from the project board finds fresh project records and code with isolated Hudson workers", async () => {
	await using stack = new AsyncDisposableStack();
	const { app, home, op, page, button, root, calls, tool, ask } = await room(stack, true);
	const folder = join(root, "shop");
	mkdirSync(join(folder, "src"), { recursive: true });
	const agreed = "The agreed expiry is 47 minutes.";
	const implementation = "export const expiryMinutes = 29";
	const code = join(folder, "src/expiry.ts");
	writeFileSync(code, `type Policy = number\n${implementation}\n`);
	const outside = join(root, "outside.ts");
	writeFileSync(outside, "This must never reach the worker");
	writeFileSync(join(folder, ".gitignore"), "ignored.ts\n");
	for (const name of [".env", "ignored.ts", "credentials.json"])
		writeFileSync(join(folder, name), "This must never reach the worker");
	symlinkSync(outside, join(folder, "shortcut.ts"));
	linkSync(outside, join(folder, "extra.ts"));
	writeFileSync(join(folder, "settings.ts"), `const password = ${"x".repeat(30)}`);
	await app.evaluate(({ dialog }, target) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
	}, folder);
	await button("sources").click();
	await button("project").click();
	await button("folder").click();
	await button("forget-folder").waitFor();
	await button("dismiss").click();
	await button("call").click();
	await joinAudio(page, root);
	await button("mute").click();
	expect(
		await op("work_create", { workItemId: "work-expiry", title: "Check expiry", brief: agreed }),
	).toMatchObject({ status: "applied" });
	const projectView = async (view: string) =>
		(await home.call("project.read", { projectId, view })).rows;
	const before = await projectView("missions");
	const work = await projectView("work");
	await ask("Check");
	await button("evidence").waitFor();
	expect((await tool("investigate-Check")).ok).toBe(true);
	await page.locator(".wb-note").filter({ hasText: "expiryMinutes = 29" }).waitFor();
	expect((await page.locator(".wb-note").textContent())?.replace(/\s+/gu, " ")).toContain(agreed);
	expect((await tool("read-Check")).context).toBe("");
	expect(
		calls()
			.filter((c) => c.model)
			.map((c) => c.tools),
	).toEqual([
		["read_whiteboard", "draw_whiteboard", "investigate_project"],
		["list_sources", "search_sources", "read_source"],
		["list_sources", "search_sources", "read_source"],
		[],
	]);
	expect(
		calls()
			.filter((c) => c.model)
			.every((c) => c.isolated && c.model === "plan-default"),
	).toBe(true);
	expect(calls().filter((c) => c.method === "model/list")).toHaveLength(1);
	const recorded = JSON.stringify(calls());
	for (const forbidden of [
		"extra.ts",
		"shortcut.ts",
		"credentials.json",
		"ignored.ts",
		".env",
		"This must never reach",
		"x".repeat(30),
	])
		expect(recorded).not.toContain(forbidden);
	for (const prefix of ["escape-", "worker-edit-", "sensitive-"])
		expect(calls().find((c) => String(c.id).startsWith(prefix) && c.ok !== undefined)?.ok).toBe(
			false,
		);
	await button("evidence").click();
	await page.getByText("src/expiry.ts:2", { exact: true }).click();
	expect(await page.locator(".wb-finding pre:visible").textContent()).toBe(implementation);
	expect(await page.locator(".wb-findings").textContent()).toContain("work/work-expiry");
	await button("dismiss").click();
	writeFileSync(code, "type Policy = number\nexport const expiryMinutes = 47\n");
	await ask("Explain");
	await page.locator(".wb-note").filter({ hasText: "Earlier evidence" }).waitFor();
	expect((await page.locator(".wb-note").textContent())?.replace(/\s+/gu, " ")).toContain(
		"expiryMinutes = 29",
	);
	expect(calls().filter((c) => c.assignment)).toHaveLength(2);
	await ask("Again");
	await page.locator(".wb-note").filter({ hasText: "expiryMinutes = 47" }).waitFor();
	renameSync(code, `${code}.hidden`);
	renameSync(join(folder, "settings.ts"), join(folder, ".settings.ts"));
	await ask("Partial");
	await page.locator(".wb-investigation").filter({ hasText: "Partial answer" }).waitFor();
	await page.locator(".wb-note").filter({ hasText: "No readable files" }).waitFor();
	expect((await tool("investigate-Partial")).ok).toBe(true);
	expect((await page.locator(".wb-note").textContent())?.replace(/\s+/gu, " ")).toContain(agreed);
	renameSync(`${code}.hidden`, code);
	await ask("Invent");
	expect((await tool("investigate-Invent")).ok).toBe(false);
	expect((await tool("investigated-invented")).ok).toBe(false);
	await page.locator(".wb-investigation").filter({ hasText: "couldn’t verify" }).waitFor();
	await ask("Cancel");
	await until(async () => calls().find((c) => c.question === "Cancel" && c.assignment));
	await button("stop-inquiry").click();
	expect((await tool("abandoned")).ok).toBe(false);
	await page.locator(".wb-investigation").filter({ hasText: "stopped" }).waitFor();
	expect(calls().some((c) => c.method === "turn/interrupt")).toBe(true);
	expect((await page.locator(".wb-note").textContent())?.replace(/\s+/gu, " ")).toContain(
		"No readable files",
	);
	expect(await projectView("missions")).toEqual(before);
	expect(await projectView("work")).toEqual(work);
	expect(readFileSync(outside, "utf8")).toBe("This must never reach the worker");
	await button("end").click();
	await button("sources").click();
	expect(await button("project").getAttribute("aria-pressed")).toBe("false");
	expect(await button("forget-folder").count()).toBe(0);
}, 60000);

test("A first question gets cited project and code evidence and a diagram without a separate planning or drawing turn", async () => {
	await using stack = new AsyncDisposableStack();
	const { app, page, op, button, root, calls, tool, ask } = await room(stack, true);
	const folder = join(root, "returns");
	mkdirSync(folder);
	const file = join(folder, "policy.ts");
	writeFileSync(file, "export const refundDays = 14;\n");
	for (let i = 0; i < 10; i++)
		writeFileSync(join(folder, `refund-${i}.md`), "Check the refund window.\n".repeat(90));
	writeFileSync(join(folder, ".gitignore"), "ignored.ts\n");
	writeFileSync(join(folder, "ignored.ts"), "const refundDays = 888;\n");
	writeFileSync(
		join(folder, "config.ts"),
		`const refundDays = 999; const password = ${"x".repeat(30)}`,
	);
	await app.evaluate(({ dialog }, path) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
	}, folder);
	await button("sources").click();
	await button("project").click();
	await button("folder").click();
	await button("forget-folder").waitFor();
	await button("dismiss").click();
	await button("call").click();
	await joinAudio(page, root);
	await button("mute").click();
	expect(
		await op("work_create", {
			workItemId: "returns",
			title: "Returns",
			brief: "Our refund window is 30 days.",
		}),
	).toMatchObject({ status: "applied" });
	await ask("Interrupt");
	await until(async () => calls().find((c) => c.findings));
	await button("stop-inquiry").click();
	await page.locator(".wb-investigation").filter({ hasText: "stopped" }).waitFor();
	writeFileSync(join(root, "proceed"), "go");
	expect((await tool("quick-Interrupt")).ok).toBe(false);
	expect(await page.locator(".wb-note").count()).toBe(0);
	writeFileSync(file, "export const refundDays = 21;\n");
	await ask("Compare");
	await page.locator(".wb-note").filter({ hasText: "folder 21 days" }).waitFor();
	expect(await page.locator(".wb-note").allTextContents()).toEqual([
		"project 30 days",
		"folder 21 days",
	]);
	expect(await page.locator(".wb-label").textContent()).toContain("difference");
	expect(await page.locator(".wb-investigation").textContent()).toContain(
		"project 30 days folder 21 days",
	);
	expect((await tool("duplicate")).ok).toBe(false);
	expect(calls().find((c) => c.voice)?.managed).toBe(true);
	const speech = () => calls().flatMap((c) => (c.spoken ? [c.spoken] : []));
	expect(speech()).toEqual(["project 30 days folder 21 days"]);
	expect(calls().find((c) => c.question === "Compare" && c.answer)?.answer).toMatchObject({
		drawn: true,
		revision: 1,
		status: "succeeded",
	});
	expect(
		calls()
			.filter((c) => c.question === "Compare" && c.assignment)
			.map((c) => c.assignment)
			.sort(),
	).toEqual(["folder", "project"]);
	expect(calls().filter((c) => c.method === "turn/start")).toHaveLength(8);
	const recorded = JSON.stringify(calls());
	for (const forbidden of [
		"read-Compare",
		"ignored.ts",
		"refundDays = 888",
		"refundDays = 999",
		"x".repeat(30),
	])
		expect(recorded).not.toContain(forbidden);
	await button("evidence").click();
	await page.getByText("policy.ts:1", { exact: true }).click();
	expect(await page.locator(".wb-finding pre:visible").textContent()).toBe(
		"export const refundDays = 21;",
	);
	expect(await page.locator(".wb-findings").textContent()).toContain("work/returns:");
	await button("dismiss").click();
	await ask("Highlight");
	expect((await tool("blind-change")).ok).toBe(false);
	expect((await tool("direct-focus")).ok).toBe(true);
	await page.locator('.wb-label[data-selected="true"]').waitFor();
	await ask("Refocus");
	expect((await tool("stale-focus")).ok).toBe(false);
	await page.locator(".wb-caption").filter({ hasText: "withheld" }).waitFor();
	expect(speech()).toEqual([
		"project 30 days folder 21 days",
		"Look at the difference.",
		"I withheld the answer because it appeared to contain credentials.",
	]);
	expect(await page.locator('.wb-label[data-selected="true"]').count()).toBe(1);
	await ask("Records");
	expect((await tool("quick-Records")).ok).toBe(true);
	expect(
		calls()
			.filter((c) => c.question === "Records" && c.assignment)
			.map((c) => c.assignment),
	).toEqual(["project"]);
	expect(calls().filter((c) => c.method === "turn/start")).toHaveLength(12);
	expect(await page.locator(".wb-note").count()).toBe(2);
	await button("undo").click();
	await page.locator(".wb-note").first().waitFor({ state: "detached" });
	await ask("Solo");
	await page.locator(".wb-label").filter({ hasText: "closes after" }).waitFor();
	expect(await page.locator(".wb-note").allTextContents()).toEqual(["Refund window", "30 days"]);
	expect(calls().filter((c) => c.method === "turn/start")).toHaveLength(14);
	const solo = await until(async () => calls().find((c) => c.question === "Solo" && c.answer));
	expect(solo.answer).toMatchObject({
		status: "succeeded",
		revision: 3,
		drawn: true,
	});
	await ask("Extend");
	expect((await tool("overwrite")).ok).toBe(false);
	expect((await tool("rewrite-link")).ok).toBe(false);
	expect((await tool("add-Extend")).ok).toBe(true);
	await page.locator(".wb-note").filter({ hasText: "Manual review" }).waitFor();
	expect(await page.locator(".wb-label").allTextContents()).toEqual(["closes after", "Then"]);
	expect(await page.locator('.wb-label[data-object="later"]').getAttribute("data-color")).toBe(
		"slate",
	);
	await button("undo").click();
	await page
		.locator(".wb-note")
		.filter({ hasText: "Manual review" })
		.waitFor({ state: "detached" });
	await ask("Reapply");
	expect((await tool("add-Reapply")).ok).toBe(false);
	expect(await page.locator(".wb-note").allTextContents()).toEqual(["Refund window", "30 days"]);
	const field = page.getByRole("textbox", { name: "Question for Hudson" });
	await field.fill("Readback");
	await field.press("Enter");
	await page.locator(".wb-error").filter({ hasText: "read the answer aloud" }).waitFor();
	expect(await page.locator(".wb-note").count()).toBe(2);
}, 60000);

test("Desktop whiteboard edits, moves, links, erases and restores a diagram without a voice connection", async () => {
	await using stack = new AsyncDisposableStack();
	const { page, open, button, stage, calls } = await room(stack);
	const label = page.locator(".wb-label");
	const note = (name: string) => page.locator(".wb-note").filter({ hasText: name });
	const save = async (text: string) => {
		await page.locator("[data-wb-text]").fill(text);
		await page.locator("[data-wb-save]").click();
		await page.locator(".wb-editor").waitFor({ state: "detached" });
	};
	await button("note").click();
	await stage.click({ position: { x: 260, y: 220 } });
	await save("Browser");
	await stage.dblclick({ position: { x: 720, y: 220 } });
	await save("Server");
	await button("arrow").click();
	await note("Browser").click();
	await note("Server").click();
	await label.waitFor();
	await button("edit").click();
	await save("request");
	expect(await label.textContent()).toBe("request");
	const wire = page.locator(".wb-wires path").first();
	const start = await wire.getAttribute("d");
	await note("Server").dragTo(stage, { targetPosition: { x: 720, y: 350 } });
	await until(async () => ((await wire.getAttribute("d")) !== start ? true : undefined));
	await button("pen").click();
	const box = await stage.boundingBox();
	if (!box) throw new Error("Missing drawing area");
	await page.mouse.move(box.x + 100, box.y + 150);
	await page.mouse.down();
	await page.mouse.move(box.x + 300, box.y + 200, { steps: 8 });
	await page.mouse.up();
	const ink = page.locator('.wb-wires [aria-label="Freehand stroke"]');
	await ink.waitFor();
	await button("undo").click();
	await ink.waitFor({ state: "detached" });
	await button("redo").click();
	await ink.waitFor();
	await button("erase").click();
	await note("Browser").click();
	await label.waitFor({ state: "detached" });
	await button("undo").click();
	await label.waitFor();
	await button("in").click();
	await button("reset").filter({ hasText: "120%" }).waitFor();
	await button("fit").click();
	await button("clear").click();
	await button("confirm-clear").click();
	await label.waitFor({ state: "detached" });
	await button("undo").click();
	await label.waitFor();
	await button("close").click();
	await open();
	await label.waitFor();
	expect(await note("Browser").count()).toBe(1);
	expect(await label.textContent()).toBe("request");
	expect(await ink.count()).toBe(1);
	const checks = [
		"initialize",
		"initialized",
		"config/read",
		"account/read",
		"account/rateLimits/read",
		"model/list",
	];
	expect(calls().filter((c) => c.method && !checks.includes(String(c.method)))).toEqual([]);
	await page.keyboard.press("Escape");
	await page.locator(".wb-dialog").waitFor({ state: "detached" });
}, 45000);

test("Whiteboard voice rejects API auth, an overridden endpoint, unavailable included usage and model fallback before starting voice", async () => {
	await using stack = new AsyncDisposableStack();
	const { page, mode, button, calls } = await room(stack);
	const permission = await page.evaluateHandle(() => {
		const getMedia = navigator.mediaDevices.getUserMedia;
		const pending = Promise.withResolvers<MediaStream>();
		let requested = 0;
		const denied = () => new DOMException("Permission denied", "NotAllowedError");
		navigator.mediaDevices.getUserMedia = () =>
			++requested === 1 ? pending.promise : Promise.reject(denied());
		return {
			count: () => requested,
			dismiss: () => pending.reject(denied()),
			restore: () => {
				navigator.mediaDevices.getUserMedia = getMedia;
			},
		};
	});
	for (const [state, message] of [
		["key", "Sign in to Codex with ChatGPT"],
		["override", "overrides voice"],
		["ws-override", "overrides voice"],
		["over", "included usage"],
		["unknown", "included usage"],
		["missing-account", "included usage"],
		["metered", "included usage"],
		["no-plan", "included usage"],
		["no-default", "did not offer a default"],
		["spent", "included usage"],
		["low", "included usage"],
		["rerouted", "isn’t available"],
	] as const) {
		mode(state);
		await button("call").click();
		await page.locator(".wb-error").filter({ hasText: message }).waitFor();
		await button("dismiss-error").click();
		await page.locator(".wb-error").waitFor({ state: "detached" });
	}
	expect(calls().some((c) => c.method === "thread/realtime/start" || c.secretInChild)).toBe(false);
	expect(
		calls()
			.filter((c) => c.method === "thread/start")
			.map((c) => c.mode),
	).toEqual(["spent", "rerouted"]);
	expect(await permission.evaluate((p) => p.count())).toBe(0);
	mode("allowed");
	await button("call").click();
	await until(async () => ((await permission.evaluate((p) => p.count())) === 1 ? true : undefined));
	await button("end").click();
	await button("call").waitFor();
	await permission.evaluate((p) => p.dismiss());
	await button("call").click();
	await page.locator(".wb-error").filter({ hasText: "microphone access" }).waitFor();
	await button("dismiss-error").click();
	mode("key");
	await button("call").click();
	await page.locator(".wb-error").filter({ hasText: "Sign in to Codex" }).waitFor();
	expect(await permission.evaluate((p) => p.count())).toBe(2);
	expect(calls().some((c) => c.method === "thread/realtime/start")).toBe(false);
	await permission.evaluate((p) => p.restore());
	await permission.dispose();
	await button("dismiss-error").click();
	mode("depleted");
	await button("call").click();
	await page.locator(".wb-error").filter({ hasText: "included usage" }).waitFor();
	const checks = Map.groupBy(
		calls().filter((c) => c.mode === "depleted" && c.method === "account/rateLimits/read"),
		(c) => c.pid,
	);
	expect(Math.max(...[...checks.values()].map((reads) => reads.length))).toBe(2);
	expect(calls().some((c) => c.method === "thread/realtime/start")).toBe(false);
}, 45000);

test("A voice conversation edits the whiteboard over isolated Codex stdio and WebRTC, respects selection, interruption and plan cut-off", async () => {
	await using stack = new AsyncDisposableStack();
	const { page, button, calls, tool, root, ask, open, mode } = await room(stack);
	mode("caption");
	await button("sources").click();
	const files = page.locator("[data-wb-files]");
	await files.setInputFiles({
		name: ".env",
		mimeType: "text/plain",
		buffer: Buffer.from("must stay private"),
	});
	await page.locator(".wb-error").filter({ hasText: "Hidden files" }).waitFor();
	await files.setInputFiles({
		name: "guide.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("Cache misses go upstream."),
	});
	await page.locator(".wb-file").waitFor();
	await button("dismiss").click();
	await button("call").click();
	await joinAudio(page, root);
	expect(calls().find((c) => c.model)).toMatchObject({
		model: "plan-default",
		isolated: true,
		tools: ["read_whiteboard", "draw_whiteboard"],
	});
	expect(calls().find((c) => c.voice)).toMatchObject({
		voice: "gpt-live-1.2-codex",
		managed: false,
		version: "v3",
		transport: "webrtc",
		startup: false,
	});
	expect(calls().some((c) => c.secretInChild)).toBe(false);
	await button("mute").click();
	await page.getByRole("button", { name: "Unmute", exact: true }).waitFor();
	const draft = page.getByRole("textbox", { name: "Question for Hudson" });
	await draft.fill("Disabled");
	await draft.press("ArrowLeft");
	writeFileSync(join(root, "caption"), "go");
	await page.locator(".wb-caption").filter({ hasText: "Ready to draw." }).waitFor();
	expect(await draft.inputValue()).toBe("Disabled");
	expect(
		await draft.evaluate((input) =>
			input instanceof HTMLInputElement && input === document.activeElement
				? input.selectionStart
				: null,
		),
	).toBe(7);
	await draft.press("Enter");
	expect((await tool("investigate-Disabled")).ok).toBe(false);
	await ask("Draw");
	const arrow = page.locator(".wb-label");
	await arrow.waitFor();
	expect(await arrow.textContent()).toBe("miss");
	await page.locator(".wb-caption").filter({ hasText: "cache asks the origin" }).waitFor();
	for (const id of ["foreign", "unread", "invalid", "stale"])
		expect((await tool(id)).ok).toBe(false);
	expect((await tool("read-Draw")).context).toBe("File guide.txt\nCache misses go upstream.");
	expect((await tool("draw")).ok).toBe(true);
	await button("undo").click();
	await arrow.waitFor({ state: "detached" });
	expect(await page.locator(".wb-note").count()).toBe(0);
	await button("redo").click();
	await arrow.waitFor();
	await arrow.click();
	await page.locator('.wb-label[data-selected="true"]').waitFor();
	await ask("Wait");
	expect((await tool("read-Wait")).selected).toBe("request");
	const cache = page.locator('.wb-note[data-object="source"]');
	await cache.click();
	await page.locator('.wb-note[data-object="source"][data-selected="true"]').waitFor();
	writeFileSync(join(root, "continue"), "late");
	expect((await tool("late")).ok).toBe(false);
	expect(await cache.textContent()).toBe("Cache");
	await ask("Point");
	expect((await tool("read-Point")).selected).toBe("source");
	await page.locator('.wb-note[data-object="target"][data-selected="true"]').waitFor();
	await page.locator('[data-wb="color"][data-color="green"][aria-pressed="true"]').waitFor();
	await ask("Limit");
	await page.locator(".wb-error").filter({ hasText: "included usage" }).waitFor();
	await until(async () => calls().find((c) => c.stopped));
	await button("close").click();
	await open();
	await arrow.waitFor();
	expect(await cache.textContent()).toBe("Cache");
	await button("history").click();
	expect(await page.locator(".wb-history").textContent()).not.toContain("cache asks the origin");
}, 60000);

test("The personal whiteboard works before host setup and cannot reach room data, other desktop actions or the camera", async () => {
	await using stack = new AsyncDisposableStack();
	const env = await prepareIsolatedDesktopEnv(stack, "hh-personal-board-");
	const root = env.root;
	const shim = join(env.fakeBin, "codex");
	writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "${root}" "$@"\n`, {
		mode: 0o755,
	});
	writeFileSync(join(root, "mode"), "allowed");
	const { page, app } = await env.launch(virtualAudio);
	const attempt = (op: string) =>
		page.evaluate(async (action) => {
			const desktop = (
				window as Window & {
					hudsonDesktop?: {
						invoke: (channel: string, data?: unknown) => Promise<unknown>;
						subscribe: (channel: string, listener: () => void) => () => void;
					};
				}
			).hudsonDesktop;
			if (!desktop) throw new Error("Missing desktop bridge");
			try {
				if (action === "camera") {
					const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
					for (const track of stream.getTracks()) track.stop();
					return true;
				}
				if (action === "auth-links") {
					desktop.subscribe("hudson:auth:link", () => {})();
					return true;
				}
				if (action === "info") {
					await desktop.invoke("hudson:app:info");
					return true;
				}
				const reply = await desktop.invoke("hudson:whiteboard:request", {
					session: crypto.randomUUID(),
					op: action,
					owner: "demo",
					threadId: "thr_01J9MANT000000000000000020",
				});
				return typeof reply === "object" && reply !== null && "ok" in reply && reply.ok === true;
			} catch {
				return false;
			}
		}, op);
	const enter = page.getByRole("button", { name: "Open personal whiteboard" });
	await enter.waitFor();
	expect(await attempt("personal")).toBe(false);
	await enter.click();
	await page.locator(".wb-empty").waitFor();
	expect(await attempt("info")).toBe(false);
	expect(await attempt("auth-links")).toBe(false);
	expect(await attempt("camera")).toBe(false);
	expect(await attempt("open")).toBe(false);
	await page.getByRole("button", { name: "Context", exact: true }).click();
	expect(await page.getByRole("button", { name: "Include recent messages" }).count()).toBe(0);
	await page.getByRole("button", { name: "Close panel" }).click();
	await page.getByRole("button", { name: "Start voice" }).click();
	await joinAudio(page, root);
	await page.getByRole("button", { name: "Mute", exact: true }).click();
	await page.getByRole("button", { name: "Unmute", exact: true }).waitFor();
	await page.getByRole("textbox", { name: "Question for Hudson" }).fill("Draw");
	await page.keyboard.press("Enter");
	await page.locator(".wb-label").waitFor();
	await app.evaluate(({ BrowserWindow }) => {
		BrowserWindow.getAllWindows()[0]?.setContentSize(480, 360);
	});
	await page.waitForFunction(() => {
		const toolbar = document.querySelector(".wb-toolbar");
		const zoom = document.querySelector(".wb-zoom");
		const notes = [...document.querySelectorAll(".wb-note")];
		return (
			window.innerWidth === 480 &&
			toolbar &&
			zoom &&
			toolbar.scrollWidth <= toolbar.clientWidth &&
			notes.length === 2 &&
			notes.every((note) => {
				const box = note.getBoundingClientRect();
				return (
					box.left >= 0 &&
					box.right <= window.innerWidth &&
					box.top > toolbar.getBoundingClientRect().bottom &&
					box.bottom < zoom.getBoundingClientRect().top
				);
			})
		);
	});
	await page.getByRole("button", { name: "Unmute", exact: true }).click();
	await page.getByRole("button", { name: "Mute", exact: true }).waitFor();
	await page.getByRole("button", { name: "Close whiteboard" }).click();
	await enter.waitFor();
	await until(async () =>
		readFileSync(join(root, "calls"), "utf8").includes('"stopped":true') ? true : undefined,
	);
	await enter.click();
	await page.locator(".wb-label").waitFor();
	expect(await page.locator(".wb-label").textContent()).toBe("miss");
	expect(await page.getByRole("button", { name: "Start voice" }).isEnabled()).toBe(true);
}, 45000);
