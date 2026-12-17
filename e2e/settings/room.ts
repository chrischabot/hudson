import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeSspSession } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { sspMethodTable } from "@hudson/protocol/ssp";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { chromium, type Page } from "playwright";
import { terminateProcessGroup, trackSubprocess } from "../process-group.ts";

const REPO = resolve(import.meta.dir, "../..");

export async function startDaemon(stack: AsyncDisposableStack, env: Record<string, string> = {}) {
	const home = await mkdtemp(join(tmpdir(), "hh-screens-"));
	stack.defer(() => rm(home, { recursive: true, force: true }));
	const daemon = Bun.spawn(
		[process.execPath, join(REPO, "apps/cli/src/main.ts"), "daemon", "run"],
		{
			cwd: REPO,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HUDSON_HOME: home,
				LANG: "en_US.UTF-8",
				...env,
			},
			detached: true,
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	trackSubprocess(daemon);
	stack.defer(() => terminateProcessGroup(daemon, 10_000));
	const deadline = performance.now() + 30000;
	while (!(await Bun.file(join(home, "daemon.json")).exists())) {
		if (daemon.exitCode !== null || performance.now() > deadline)
			throw new Error(await new Response(daemon.stderr as ReadableStream).text());
		await Bun.sleep(100);
	}
	const hostId: string = (await Bun.file(join(home, "identity.json")).json()).hostId;
	const scope = Effect.runSync(Scope.make());
	stack.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	const session = await Effect.runPromise(
		makeSspSession({
			hostId,
			candidates: Effect.succeed([{ carrier: "unix", address: home, hostId }]),
			dial: dialUnixSsp(() =>
				Effect.promise(async () => {
					const discovery = await Bun.file(join(home, "daemon.json")).json();
					return { path: discovery.ownerSock, token: discovery.ownerToken };
				}),
			),
		}).pipe(Scope.provide(scope)),
	);
	const call = async (
		method: keyof typeof sspMethodTable,
		params: Record<string, unknown> = {},
		// biome-ignore lint/suspicious/noExplicitAny: each result is checked against its protocol schema before it is returned
	): Promise<Record<string, any>> => {
		const descriptor = sspMethodTable[method];
		const result = await Effect.runPromise(
			descriptor.mutation
				? session.mutate<unknown>(method, params, Bun.randomUUIDv7())
				: session.read<unknown>(method, params),
		);
		if (!Schema.is(descriptor.result as Schema.Codec<unknown>)(result))
			throw new Error(`${method} returned a result outside its protocol schema`);
		return result as Record<string, unknown>;
	};
	const cli = (...args: string[]) =>
		Bun.spawnSync([process.execPath, join(REPO, "apps/cli/src/main.ts"), ...args], {
			cwd: REPO,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" },
		});
	const init = cli("init", "--no-login", "--name", "Ada", "--timezone", "Europe/Amsterdam");
	if (init.exitCode !== 0) throw new Error(init.stderr.toString());
	const created = cli("thread", "create", "--title", "Settings scene");
	const threadId = /thr_[0-9A-Z]{26}/u.exec(created.stdout.toString())?.[0];
	if (!threadId) throw new Error(created.stderr.toString());
	return { home, hostId, call, cli, threadId };
}

export async function openRoom(
	stack: AsyncDisposableStack,
	daemon: { readonly home: string; readonly threadId: string },
	viewport: { readonly width: number; readonly height: number } = { width: 1280, height: 720 },
) {
	const out = await mkdtemp(join(tmpdir(), "hh-screens-web-"));
	stack.defer(() => rm(out, { recursive: true, force: true }));
	const options = { home: daemon.home, assets: await buildWebApp(out), threadId: daemon.threadId };
	let room = await serveOwnerRoom(options);
	stack.defer(() => room.close());
	const browser = await chromium.launch();
	stack.defer(() => browser.close());
	const page = await browser.newPage({ viewport });
	const connected = page.waitForResponse((r) => r.ok() && r.url().endsWith("/room/info"));
	await page.goto(room.url, { waitUntil: "domcontentloaded" });
	await connected;
	await page.locator('[data-hydrated="true"]').waitFor();
	return {
		page,
		stop: () => room.close(),
		restart: async () => {
			room = await serveOwnerRoom(options);
		},
		settings: (title: string) => openSettings(page, title),
		go: (path: string) =>
			page.evaluate((to) => {
				history.pushState(null, "", to);
				dispatchEvent(new PopStateEvent("popstate"));
			}, path),
	};
}

async function openSettings(page: Page, title: string) {
	if (!(await page.locator('[data-slot="settings-screen"]').isVisible()))
		await page.locator("#sidebar-settings-trigger").click();
	await page
		.locator('[data-slot="settings-nav"]')
		.getByRole("button", { name: title, exact: true })
		.click();
	await page.locator('[data-slot="host-screen"]').waitFor();
}
