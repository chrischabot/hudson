import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executiveEvaluationContract } from "@hudson/agent/evaluation";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { roomSupervisor } from "@hudson/web/room-supervisor";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import { chromium } from "playwright";
import { hudson, hudsonProcess, waitFor } from "../edge/cli.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import {
	DOUBLE_ACCOUNT,
	type SignInDouble,
	startSignInDouble,
	throughDouble,
} from "../inference/fixtures/openai-double.ts";

async function beginLogin(home: string) {
	const login = hudsonProcess(home, ["inference", "login", "--no-browser", "--json"]);
	const reader = login.stderr.getReader();
	const decoder = new TextDecoder();
	let printed = "";
	const stderr = (async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return printed;
			printed += decoder.decode(value, { stream: true });
		}
	})();
	const authUrl = await waitFor(() => printed.match(/https:\/\/auth\.openai\.com\/\S+/u)?.[0]);
	return { login, authUrl, stderr };
}

async function visitInBrowser(double: SignInDouble, authUrl: string) {
	const consent = await fetch(throughDouble(double.origin, authUrl) ?? authUrl, {
		redirect: "manual",
	});
	const callback = consent.headers.get("location");
	if (consent.status !== 302 || !callback)
		throw new Error(`Authorization page did not redirect (${consent.status})`);
	expect(new URL(callback).hostname).toBe("127.0.0.1");
	return fetch(callback);
}

async function runCliJson(home: string, args: readonly string[]) {
	const result = await hudson(home, [...args, "--json"]);
	expect(result.code, result.stderr || result.stdout).toBe(0);
	const line = result.stdout.trim().split("\n").at(-1) ?? "{}";
	return JSON.parse(line) as Record<string, unknown>;
}

async function startRoomDaemon(homePath: string, inferenceBaseURL: string) {
	const scope = Effect.runSync(Scope.make());
	const daemon = await Effect.runPromise(
		startDaemonRuntime({
			homePath,
			evaluationContract: executiveEvaluationContract,
			rooms: roomSupervisor(homePath),
			inferenceBaseURL,
			loopbackCatalogueCredential: () => Effect.succeed({ accessToken: "local-executive-fixture" }),
			inferenceCredentials: {
				token: (request) =>
					Effect.succeed({
						profileId: request.binding.profileId,
						accessToken: Redacted.make("local-executive-fixture"),
						tokenId: "0000000000000001",
						generation: 1,
						shortGrant: false,
						expiresAtMs: Date.now() + 3_600_000,
					}),
			},
			runnerExecutableArgs: [new URL("../../apps/cli/src/main.ts", import.meta.url).pathname],
		}).pipe(Scope.provide(scope)),
	);
	return {
		stop: async () => {
			await Effect.runPromise(daemon.shutdown("stop").pipe(Effect.ignore));
			await Effect.runPromise(Scope.close(scope, Exit.void));
		},
	};
}

test(
	"UJ-01: fresh init, OAuth sign-in, first browser and CLI turn, and daemon restart preserve the intact thread",
	async () => {
		await using clean = new AsyncDisposableStack();
		const double = await startSignInDouble();
		clean.defer(double.stop);
		const home = await realpath(await mkdtemp(join(tmpdir(), "hh-uj01-")));
		clean.defer(() => rm(home, { recursive: true, force: true }));

		const loginDaemon = Bun.spawn(
			[
				process.execPath,
				new URL("../inference/fixtures/double-host.ts", import.meta.url).pathname,
				home,
			],
			{
				env: { PATH: process.env.PATH, HUDSON_OPENAI_DOUBLE: double.origin },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		let loginDaemonStopped = false;
		const stopLoginDaemon = async () => {
			if (loginDaemonStopped) return;
			loginDaemonStopped = true;
			loginDaemon.kill("SIGTERM");
			await loginDaemon.exited;
		};
		clean.defer(stopLoginDaemon);

		await waitFor(async () => {
			if (loginDaemon.exitCode !== null)
				throw new Error(await new Response(loginDaemon.stderr).text());
			return (await readFile(join(home, "daemon.json"), "utf8").catch(() => undefined)) !==
				undefined
				? (await hudson(home, ["inference", "status", "--json"])).code === 0 || undefined
				: undefined;
		});

		const beforeStatus = await runCliJson(home, ["inference", "status"]);
		expect(beforeStatus.signedIn).toBe(false);

		const { login, authUrl, stderr } = await beginLogin(home);
		const landing = await visitInBrowser(double, authUrl);
		expect(landing.status).toBe(200);
		expect(await landing.text()).toContain("Return to Hudson");
		const [loginCode, loginOut, loginErr] = await Promise.all([
			login.exited,
			new Response(login.stdout).text(),
			stderr,
		]);
		expect({ loginCode, loginErr }).toMatchObject({ loginCode: 0 });
		const signedIn = JSON.parse(loginOut) as {
			signedIn: boolean;
			profileId: string;
			admission: string;
		};
		expect(signedIn).toMatchObject({ signedIn: true, admission: "ok" });
		expect(signedIn.profileId).toMatch(/^prof_[a-z2-7]{26}$/u);

		const sessionDir = join(home, "inference", "sessions");
		const sessionFiles = await Array.fromAsync(new Bun.Glob("*.json").scan(sessionDir));
		expect(sessionFiles).toHaveLength(1);
		for (const file of sessionFiles)
			expect((await stat(join(sessionDir, file))).mode & 0o777).toBe(0o600);

		const init = await runCliJson(home, [
			"init",
			"--no-login",
			"--profile",
			signedIn.profileId,
			"--name",
			DOUBLE_ACCOUNT.name,
			"--timezone",
			"UTC",
		]);
		expect(init).toMatchObject({ signedIn: true, next: "hudson project open chief" });
		expect(String(init.accountId)).toMatch(/^acct_[a-z2-7]{26}$/u);
		const chiefThreadId = String(init.chiefThreadId);
		const initAgain = await runCliJson(home, ["init", "--no-login"]);
		expect(initAgain).toMatchObject({
			accountId: init.accountId,
			chiefThreadId,
		});

		await stopLoginDaemon();

		const replyText = "Welcome aboard, Lighthouse Keeper. Your workspace is ready.";
		const model = startResponses(() => replyText);
		clean.defer(() => model.endpoint.stop(true));

		let activeDaemon = await startRoomDaemon(home, model.endpoint.url.origin);
		clean.defer(async () => activeDaemon.stop());

		const opened = await runCliJson(home, ["project", "open", "chief"]);
		const roomUrl = new URL(String(opened.url));
		expect(roomUrl.pathname).toBe("/chief");

		const browser = await chromium.launch();
		clean.defer(() => browser.close());
		const page = await browser.newPage();
		await page.goto(roomUrl.href, { waitUntil: "domcontentloaded" });
		const composer = page.getByRole("textbox", { name: "Message composer" });
		await composer.fill("Good morning, Chief. Summarize my setup.");
		await page.getByRole("button", { name: "Send message" }).click();
		await page.getByText(replyText, { exact: false }).first().waitFor({ timeout: 30_000 });

		const inspectedBefore = await runCliJson(home, ["thread", "inspect", chiefThreadId]);
		expect(inspectedBefore.threadId).toBe(chiefThreadId);
		const statusBefore = await runCliJson(home, ["project", "status", String(init.accountId)]);
		expect((statusBefore.rows as Record<string, unknown>[])[0]).toMatchObject({
			id: init.accountId,
			chiefThreadId,
			ownerName: DOUBLE_ACCOUNT.name,
		});

		await page.goto("about:blank");
		await activeDaemon.stop();
		activeDaemon = await startRoomDaemon(home, model.endpoint.url.origin);

		const reopened = await runCliJson(home, ["project", "open", "chief"]);
		await page.goto(String(reopened.url), { waitUntil: "domcontentloaded" });
		await page.getByText(replyText, { exact: false }).first().waitFor({ timeout: 30_000 });
		expect(await page.getByText(replyText, { exact: false }).count()).toBe(1);

		const afterStatus = await runCliJson(home, ["inference", "status"]);
		expect(afterStatus.signedIn).toBe(true);
		const hostDatabase = new Database(join(home, "host.sqlite"), { readonly: true });
		const dump = JSON.stringify(hostDatabase.query("SELECT key, value_json FROM kv").all());
		hostDatabase.close();
		for (const token of double.issuedAccess) expect(dump).not.toContain(token);
	},
	{ timeout: 180_000 },
);
