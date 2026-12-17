import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { startHost } from "../driver/host.ts";
import { profileId, projectCli } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

const hudson = async (home: string, ...args: string[]) => {
	const proc = Bun.spawn(
		[
			process.execPath,
			new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname,
			...args,
			"--json",
		],
		{ env: { PATH: process.env.PATH, HUDSON_HOME: home }, stdout: "pipe", stderr: "pipe" },
	);
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	if (code) throw new Error(stderr || stdout);
	return JSON.parse(stdout);
};

test("A fresh home runs hudson init, opens the Chief room and gets an answer in the browser", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses();
	clean.defer(() => model.endpoint.stop(true));
	const host = await startHost(model.endpoint.url.origin, "unqualified", undefined, true);
	clean.defer(() => host.stop());

	await expect(host.call("account.read", { view: "overview" })).rejects.toThrow("hudson init");
	const init = await hudson(
		host.home,
		"init",
		"--no-login",
		"--profile",
		profileId,
		"--name",
		"Owner",
		"--timezone",
		"UTC",
	);
	expect(init).toMatchObject({ signedIn: true, next: "hudson project open chief" });
	expect(init.accountId).toMatch(/^acct_[a-z2-7]{26}$/u);
	const again = await hudson(host.home, "init", "--no-login");
	expect(again).toMatchObject({ accountId: init.accountId, chiefThreadId: init.chiefThreadId });

	const overview = await hudson(host.home, "project", "status", init.accountId);
	expect(overview.rows[0]).toMatchObject({
		id: init.accountId,
		chiefThreadId: init.chiefThreadId,
		ownerName: "Owner",
		timezone: "UTC",
	});
	const staff = await host.call("account.read", { view: "staff" });
	expect(JSON.stringify(staff.rows)).toContain(init.chiefThreadId);
	expect(await host.call("thread.get", { threadId: init.chiefThreadId })).toMatchObject({
		thread: { role: "chief", account_id: init.accountId },
	});

	const opened = new URL((await projectCli(host, "open", "chief")).url);
	expect(opened.pathname).toBe("/chief");
	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const page = await browser.newPage();
	const connected = page.waitForResponse(
		async (r) => r.ok() && new URL(r.url()).pathname === "/room/events",
	);
	await page.goto(opened.href, { waitUntil: "domcontentloaded" });
	await connected;
	const composer = page.getByRole("textbox", { name: "Message composer" });
	await composer.fill("Good morning, Chief.");
	await page.getByRole("button", { name: "Send message" }).click();
	await page
		.getByText("Verified supervised answer.", { exact: false })
		.first()
		.waitFor({ timeout: 30000 });
}, 90000);

test("hudson init makes an empty home private and names the fix for a shared one at once", async () => {
	await using clean = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-init-home-"));
	clean.defer(() => rm(root, { recursive: true, force: true }));
	const shared = join(root, "shared");
	await mkdir(shared, { mode: 0o755 });
	await chmod(shared, 0o755);
	await writeFile(join(shared, "notes.txt"), "mine");
	const started = performance.now();
	const refused = Bun.spawnSync(
		[
			process.execPath,
			new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname,
			"init",
			"--no-login",
		],
		{ env: { PATH: process.env.PATH, HUDSON_HOME: shared, LANG: "en_US.UTF-8" } },
	);
	expect(performance.now() - started).toBeLessThan(20000);
	expect(refused.exitCode).not.toBe(0);
	expect(refused.stderr.toString()).toContain(
		`Hudson cannot use ${shared} because other people on this computer can open it. Make it private with chmod 700`,
	);
	expect(existsSync(join(shared, "daemon.json"))).toBe(false);

	const empty = join(root, "empty");
	await mkdir(empty, { mode: 0o755 });
	await chmod(empty, 0o755);
	clean.defer(async () => {
		const record = await readFile(join(empty, "daemon.json"), "utf8").catch(() => undefined);
		if (record) process.kill((JSON.parse(record) as { pid: number }).pid, "SIGTERM");
	});
	const init = await hudson(empty, "init", "--no-login", "--name", "Owner", "--timezone", "UTC");
	expect(init).toMatchObject({ ownerName: "Owner", signedIn: false });
	expect((await stat(empty)).mode & 0o777).toBe(0o700);
	const printed = Bun.spawnSync(
		[
			process.execPath,
			new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname,
			"project",
			"open",
			"--no-browser",
		],
		{ env: { PATH: process.env.PATH, HUDSON_HOME: empty, LANG: "en_US.UTF-8" } },
	);
	const line = printed.stdout.toString().trim();
	expect(line).toStartWith(
		"Open your Chief room with this link. It works once, so run hudson project open again for another device: http://127.0.0.1:",
	);
	expect(new URL(line.slice(line.lastIndexOf(" ") + 1)).hash).toStartWith("#room=");
}, 120000);
