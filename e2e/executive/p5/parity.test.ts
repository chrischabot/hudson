import { expect, test } from "bun:test";
import { chromeRoom, confirmObjective } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import {
	frontThreadId,
	installFront,
	opsThreadId,
	projectId,
	startMissionProject,
} from "../driver/mission.ts";
import { slackRoomEdge } from "../driver/slack-room.ts";
import { surfaceRoom } from "../driver/surface-room.ts";
import { recordTrace } from "../driver/trace.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J20 desktop dispatch, phone inspection and paired answer survive offline replay and reopen", async () => {
	await using stack = new AsyncDisposableStack();
	const edge = await slackRoomEdge(stack);
	let hostId = "",
		targetHost = "",
		worker = false;
	const release = Promise.withResolvers<void>(),
		pm: string[] = [];
	const prefix = new Set<string>(),
		chiefPrefix = new Set<string>(),
		chiefInput: string[] = [];
	const goal = "Investigate the Ferrite release",
		privateLog = "backstage-observation-fc71",
		readLogTail = /[^+]long-log-tail/u;
	const model = startResponses(async (body) => {
		const instructions = String(body.instructions),
			input = body.input as { call_id?: string; output?: string }[],
			text = JSON.stringify(input);
		if (instructions.includes("Classify each supplied source"))
			return JSON.stringify({
				findings: [{ index: 0, status: "relevant", topic: "schedule", reference: null }],
			});
		if (instructions.includes("chief of staff.")) {
			chiefInput.push(text);
			chiefPrefix.add(
				JSON.stringify([body.instructions, body.tools, body.model, body.prompt_cache_key]),
			);
			return `Portfolio check ${chiefInput.length} complete.`;
		}
		if (instructions.includes("You manage this project")) {
			pm.push(text);
			prefix.add(
				JSON.stringify([body.instructions, body.tools, body.model, body.prompt_cache_key]),
			);
			if (text.includes("Recheck the executive summary"))
				return "The executive summary is current.";
			const refOutput = input.find((i) => i.call_id === "source" && i.output)?.output;
			if (!refOutput)
				return [
					{ name: "history_search", id: "source", args: { threadId: frontThreadId, query: goal } },
				];
			if (!input.some((i) => i.call_id === "dispatch" && i.output))
				return [
					{
						name: "mission_dispatch",
						id: "dispatch",
						args: {
							owner_submission_ref: JSON.parse(refOutput)[0].owner_submission_ref,
							terms: { brief: goal, audience: ["owner", "manager"], targetHostId: hostId },
						},
					},
				];
			return "Investigation dispatched.";
		}
		if (instructions.includes("Execute the assigned mission")) {
			if (!input.some((i) => i.call_id === "worker" && i.output))
				return [
					{
						name: "spawn_agent",
						id: "worker",
						args: {
							target_host: targetHost,
							message: privateLog,
							write_paths: ["work"],
						},
					},
				];
			if (!text.includes("succeeded"))
				return [{ name: "await", id: "wait", args: { mode: "all", timeout_s: 90 } }];
			return "Investigation complete.";
		}
		if (text.includes(privateLog)) {
			if (!input.some((item) => item.call_id === "write-log" && item.output))
				return [
					{
						name: "apply_patch",
						id: "write-log",
						args: {
							input: `*** Begin Patch\n*** Add File: work/log.txt\n+${"q".repeat(2000)}\n+long-log-tail\n*** End Patch`,
						},
					},
				];
			if (!input.some((item) => item.call_id === "long-log" && item.output))
				return [{ name: "read", id: "long-log", args: { path: "work/log.txt" } }];
			worker = true;
			await release.promise;
			return "Done.";
		}
		return "NO_REPLY";
	});
	stack.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(
		stack,
		model.endpoint.url.origin,
		2,
		undefined,
		projectId,
		edge.config,
	);
	hostId = p.home.hostId;
	const secondaryHost = p.hosts[1];
	if (!secondaryHost) throw new Error("Missing secondary host");
	targetHost = secondaryHost.hostId;
	stack.defer(() => release.resolve());
	const carrier = await edge.attach(p.home);
	await installFront(p.home);
	const personal = `acct_${"c".repeat(26)}`;
	const personalProject = await startMissionProject(
		stack,
		model.endpoint.url.origin,
		1,
		undefined,
		personal,
	);
	const chief = await chromeRoom(
		stack,
		personalProject.home,
		await installFront(personalProject.home, personal),
	);
	const chiefMarker = "private-portfolio-ledger-7a13";
	await personalProject.home.call("thread.submit", { thread: opsThreadId, text: chiefMarker });
	await chief.send("Check portfolio before inspection");
	await chief.page.getByText("Portfolio check 1 complete.", { exact: true }).first().waitFor();
	const desktopApp = await surfaceRoom(stack, p.home, frontThreadId, "desktop");
	let desktop = desktopApp.page;
	const desktopInfo = await desktop.evaluate(() =>
		Reflect.get(window, "hudsonDesktop").invoke("hudson:app:info"),
	);
	expect(desktopInfo).toMatchObject({ kind: "desktop", channel: "stable" });
	recordTrace("surface.desktop", {
		stage: "preload-ipc",
		bridgeVersion: desktopInfo.bridgeVersion,
	});
	const mobile = await surfaceRoom(stack, p.home, frontThreadId, "mobile"),
		phone = mobile.page;
	await desktop.getByRole("textbox", { name: "Message composer" }).fill(`/dispatch ${goal}`);
	await desktop.getByRole("button", { name: "Send message" }).click();
	await confirmObjective(desktop);
	await until(async () => (worker ? true : undefined));
	await phone.getByRole("button", { name: /specialists? active/ }).click();
	const drawer = phone.getByRole("complementary", { name: "Team & Plan Drawer" });
	await drawer.getByRole("heading", { name: goal }).waitFor();
	expect(await drawer.locator('[data-slot="ui-stage-track"]').count()).toBe(1);
	const specialist = drawer
		.locator("div")
		.filter({ has: phone.locator("strong", { hasText: "specialist" }) })
		.last();
	const pages: {
		offset: number;
		charOffset: number;
		next: number | null;
		continuation: number;
		length: number;
		tail: boolean;
		status: number;
	}[] = [];
	phone.on("response", async (response) => {
		if (!response.url().endsWith("/room/inspect")) return;
		const query = response.request().postDataJSON();
		if (query?.kind !== "log") return;
		const data = await response.json().catch(() => ({}));
		pages.push({
			offset: query.offset,
			charOffset: query.charOffset ?? 0,
			next: data.next,
			continuation: data.charOffset,
			length: data.text?.length ?? 0,
			tail: readLogTail.test(data.text ?? ""),
			status: response.status(),
		});
	});
	await specialist.getByRole("button", { name: "Log", exact: true }).click();
	await drawer.getByText(privateLog, { exact: false }).first().waitFor();
	const more = drawer.getByRole("button", { name: "Next page" });
	let requested: string | undefined;
	await until(async () => {
		if (await drawer.locator("pre").filter({ hasText: readLogTail }).count()) return true;
		const next = await more.evaluateAll((buttons) => buttons[0]?.getAttribute("data-room-value"));
		if (next && next !== requested) {
			requested = next;
			await more.click();
		}
		return undefined;
	}).catch((error) => {
		throw new Error(`Worker log pagination failed: ${JSON.stringify(pages.slice(-12))}`, {
			cause: error,
		});
	});
	await phone.keyboard.press("Escape");
	await chief.page.getByRole("button", { name: /specialists? active/ }).click();
	await chief.page.getByRole("complementary", { name: "Team & Plan Drawer" }).waitFor();
	await chief.page.locator(`[data-room-action="log"][data-room-value="${opsThreadId}"]`).click();
	await chief.page.locator("pre").filter({ hasText: chiefMarker }).waitFor();
	await chief.page.keyboard.press("Escape");
	await chief.send("Check portfolio after inspection");
	await chief.page.getByText("Portfolio check 2 complete.", { exact: true }).first().waitFor();
	expect(chiefInput).toHaveLength(2);
	expect(chiefInput.join(" ")).not.toContain(chiefMarker);
	expect(chiefInput.join(" ")).not.toMatch(
		/backstage-observation-fc71|long-log-tail|Strategic memory & wiki/,
	);
	expect(chiefPrefix.size).toBe(1);
	expect(await desktop.evaluate(() => navigator.userAgent)).toContain("Electron/");
	const agent = process.env.HUDSON_IOS_DEVICE_CLI;
	let nativeOffline: (() => Promise<void>) | undefined;
	let nativeQuestion: (() => Promise<void>) | undefined;
	if (agent) {
		const run = async (...args: string[]) => {
			const proc = Bun.spawn([agent, ...args], { stdout: "pipe", stderr: "pipe" });
			const [out, err, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			if (code)
				throw new Error(
					`iOS device command failed: ${err.replace(/room%3D[a-f0-9]+/giu, "<room>")}`,
				);
			return out;
		};
		await run("open", "com.hudson.app");
		const url = new URL(await mobile.nativeRoom());
		url.pathname = `/p/${projectId}`;
		const link = url.href;
		await run("open", "com.hudson.app", `hudson://room?${new URLSearchParams({ url: link })}`);
		const ref = await until(async () => {
			const snap = await run("snapshot", "-i");
			if (snap.includes("Open in “Hudson”?")) {
				const allow = snap
					.split("\n")
					.find((l) => l.includes('[button] "Open"'))
					?.match(/@e\d+/u)?.[0];
				if (allow) await run("press", allow, "--settle");
				return undefined;
			}
			return snap
				.split("\n")
				.find((l) => / specialists? active/u.test(l))
				?.match(/@e\d+/u)?.[0];
		}, 60000);
		await run("press", ref);
		await until(async () => {
			const tree = await run("snapshot");
			return tree.includes("Mission progress") && tree.includes(goal) ? true : undefined;
		}, 30000);
		nativeOffline = async () => {
			await run("open", "com.hudson.app", "--relaunch");
			const button = await until(async () => {
				const tree = await run("snapshot", "-i");
				return tree
					.split("\n")
					.find((l) => l.includes('[button] "Wait"'))
					?.match(/@e\d+/u)?.[0];
			}, 30000);
			mobile.disconnect();
			await run("press", button);
			await until(
				async () =>
					(await run("snapshot")).includes("Answer saved on this device.") ? true : undefined,
				30000,
			);
			await run("open", "com.hudson.app", "--relaunch");
			await until(
				async () =>
					(await run("snapshot")).includes("Answer saved on this device.") ? true : undefined,
				30000,
			);
		};
		nativeQuestion = async () => {
			await mobile.reconnect();
			await run("open", "com.hudson.app", "--relaunch");
			await until(async () => {
				const tree = await run("snapshot");
				return tree.includes("Review the next milestone?") &&
					tree.includes("Release Ferrite? · Answered Approve")
					? true
					: undefined;
			}, 30000);
			recordTrace("surface.native", {
				application: "com.hudson.app",
				stage: "native-winner",
				decision: "release",
				answer: "Approve",
				bundleDigest: process.env.HUDSON_IOS_BUNDLE_DIGEST,
			});
		};
	}
	const open = async (id: string, question: string) =>
		p.home.call("project.op", {
			projectId,
			op: "decision_open",
			args: {
				decisionId: id,
				foldKey: id,
				question,
				options: ["Approve", "Wait"],
				authority: "owner",
			},
		});
	await open("release", "Release Ferrite?");
	await desktop.getByText("Release Ferrite?").waitFor();
	await desktop.evaluate(async () => {
		await navigator.serviceWorker.ready;
	});
	const desktopBase = desktop.url();
	await desktop.context().setOffline(true);
	await desktop.getByRole("button", { name: "Wait", exact: true }).click();
	await desktop.getByText("Answer saved on this device.", { exact: false }).waitFor();
	await nativeOffline?.();
	await carrier.choose(0, await carrier.post("Release Ferrite?"));
	await until(async () => (edge.acks.length === 1 ? true : undefined));
	await open("follow-up", "Review the next milestone?");
	await desktop.reload({ waitUntil: "domcontentloaded" });
	expect(desktop.url()).toBe(desktopBase);
	if (!desktopApp.reopen) throw new Error("Missing desktop process handle");
	desktop = await desktopApp.reopen();
	expect(desktop.url()).toBe(new URL("/needs-you", desktopBase).href);
	await desktop.goto(desktopBase, { waitUntil: "domcontentloaded" });
	await desktop.getByText("Review the next milestone?").waitFor();
	await desktop
		.getByText("This decision changed or expired.", { exact: false })
		.waitFor({ timeout: 40000 });
	const decisions = (await p.home.call("project.read", { projectId, view: "decisions" })).rows as {
		id: string;
	}[];
	expect(decisions.find((d) => d.id === "release")).toMatchObject({
		answered_option: "Approve",
		state: "answered",
		version: 2,
	});
	const answered: unknown[] = [];
	for (let cursor: string | undefined; ; ) {
		const page = await p.home.call("project.read", {
			projectId,
			view: "events",
			limit: 200,
			...(cursor ? { cursor } : {}),
		});
		for (const event of page.rows as { op: string; changes: { id?: string; state?: string }[] }[])
			if (
				event.op === "decision_answer" &&
				event.changes.some((c) => c.id === "release" && c.state === "answered")
			)
				answered.push(event);
		cursor = page.nextCursor as string | undefined;
		if (!cursor) break;
	}
	expect(answered).toHaveLength(1);
	await nativeQuestion?.();
	for (const page of [desktop, phone]) {
		await page.getByRole("button", { name: "Wait", exact: true }).focus();
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.getByText("Review the next milestone?").waitFor();
		expect(await page.getByText("Release Ferrite?", { exact: true }).count()).toBe(0);
		await page.waitForFunction(() => document.activeElement?.textContent === "Wait");
	}
	const web = await chromeRoom(stack, p.home, frontThreadId);
	await web.send("Recheck the executive summary");
	await web.page.getByText("The executive summary is current.", { exact: false }).first().waitFor();
	expect(pm.every((input) => !input.includes(privateLog))).toBe(true);
	expect(prefix.size).toBe(1);
	expect(edge.acks).toHaveLength(1);
	await phone.getByRole("button", { name: /specialists? active/ }).click();
	await drawer.getByText("Strategic memory & wiki").waitFor();
	const revoke = await p.home.call("project.op", {
		projectId,
		op: "executive_principal_revoke",
		args: { seatId: `manager:${projectId}`, generation: 1 },
	});
	expect(revoke.status).toBe("applied");
	await phone.getByText("Room access was revoked.").waitFor();
	expect(await phone.locator("[data-decision-view]").count()).toBe(0);
	expect(await drawer.count()).toBe(0);
	release.resolve();
}, 180000);
