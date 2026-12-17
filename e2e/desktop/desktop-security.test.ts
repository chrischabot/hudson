import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host";
import { roomSupervisor } from "@hudson/web/room-supervisor";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type { Page } from "playwright";
import { createAccount } from "../edge/admin.ts";
import { hudson } from "../edge/cli.ts";
import { startControlPlane } from "../edge/control-plane.ts";
import { executive } from "../executive/driver/executive.ts";
import { until } from "../executive/driver/host.ts";
import { frontThreadId, installFront, profileId } from "../executive/driver/mission.ts";
import { prepareIsolatedDesktopEnv } from "./isolated-desktop.ts";

const bridge = <T = unknown>(page: Page, channel: string, payload?: unknown) =>
	page.evaluate(
		([c, p]) =>
			(
				window as unknown as {
					hudsonDesktop: { invoke(channel: string, payload?: unknown): Promise<unknown> };
				}
			).hudsonDesktop.invoke(c as string, p),
		[channel, payload] as const,
	) as Promise<T>;

function readCliCalls(logPath: string): readonly (readonly string[])[] {
	if (!existsSync(logPath)) return [];
	return readFileSync(logPath, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as readonly string[]);
}

test("Plan 016: hudson://join rejects unparseable links, requires explicit confirmation on deep link and /connect, and enrols only when confirmed", async () => {
	await using stack = new AsyncDisposableStack();
	const env = await prepareIsolatedDesktopEnv(stack, "hh-desktop-join-");
	const { app, page } = await env.launch();
	expect(page.url()).toBe("hudson-desktop://app/pair");

	await app.evaluate(({ dialog }) => {
		const globalState = globalThis as { recordedDialogs?: unknown[]; nextResponse?: number };
		globalState.recordedDialogs = [];
		globalState.nextResponse = 0;
		dialog.showMessageBox = (async (_win: unknown, options: Record<string, unknown>) => {
			globalState.recordedDialogs = [...(globalState.recordedDialogs ?? []), options];
			return {
				response: globalState.nextResponse ?? 0,
				checkboxChecked: false,
			};
		}) as never;
	});

	await app.evaluate(({ app: electronApp }) => {
		electronApp.emit("open-url", { preventDefault() {} } as never, "hudson://join?bad=1");
	});
	const invalidDialog = await until(async () => {
		const calls = await app.evaluate(
			() => (globalThis as { recordedDialogs?: Record<string, unknown>[] }).recordedDialogs ?? [],
		);
		return calls.length >= 1 ? calls[0] : undefined;
	});
	expect(invalidDialog).toMatchObject({
		type: "error",
		title: "Invalid host invitation",
	});
	await page.waitForURL("hudson-desktop://app/pair?retry=1");
	expect(await page.getByLabel("Room link").isEditable()).toBe(true);
	expect(readCliCalls(env.cliLog).filter((argv) => argv[0] === "join")).toHaveLength(0);

	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const invite = await owner.inviteHost();

	await expect(
		bridge(page, "hudson:enrollment:pair", {
			id: "unconfirmed-1",
			invitation: invite.link,
		}),
	).rejects.toThrow("explicit user confirmation");
	expect(readCliCalls(env.cliLog).filter((argv) => argv[0] === "join")).toHaveLength(0);

	await app.evaluate(() => {
		const globalState = globalThis as { recordedDialogs?: unknown[]; nextResponse?: number };
		globalState.recordedDialogs = [];
		globalState.nextResponse = 0;
	});
	await app.evaluate(({ app: electronApp }, url) => {
		electronApp.emit("open-url", { preventDefault() {} } as never, url);
	}, invite.link);
	const cancelDialog = await until(async () => {
		const calls = await app.evaluate(
			() => (globalThis as { recordedDialogs?: Record<string, unknown>[] }).recordedDialogs ?? [],
		);
		return calls.length >= 1 ? calls[0] : undefined;
	});
	expect(cancelDialog).toMatchObject({
		type: "warning",
		buttons: ["Cancel", "Enroll Host"],
		defaultId: 0,
		cancelId: 0,
		title: "Enroll this host?",
	});
	expect(String(cancelDialog.detail)).toContain(cp.origin);
	expect(String(cancelDialog.detail)).toContain(owner.account);
	expect(readCliCalls(env.cliLog).filter((argv) => argv[0] === "join")).toHaveLength(0);
	const statusBefore = JSON.parse(
		(await hudson(env.hudsonHome, ["hub", "status", "--json"])).stdout,
	) as { readonly enrolled: boolean };
	expect(statusBefore.enrolled).toBe(false);

	await app.evaluate(() => {
		const globalState = globalThis as { recordedDialogs?: unknown[]; nextResponse?: number };
		globalState.recordedDialogs = [];
		globalState.nextResponse = 1;
	});
	await Promise.all([
		app.evaluate(({ app: electronApp }, url) => {
			electronApp.emit("open-url", { preventDefault() {} } as never, url);
		}, invite.link),
		invite.welcome(),
	]);

	const confirmDialog = await until(async () => {
		const calls = await app.evaluate(
			() => (globalThis as { recordedDialogs?: Record<string, unknown>[] }).recordedDialogs ?? [],
		);
		return calls.length >= 1 ? calls[0] : undefined;
	});
	expect(confirmDialog).toMatchObject({
		type: "warning",
		defaultId: 0,
		cancelId: 0,
	});
	const statusAfter = await until(async () => {
		const res = await hudson(env.hudsonHome, ["hub", "status", "--json"]);
		if (res.code !== 0) return undefined;
		const parsed = JSON.parse(res.stdout) as {
			readonly enrolled: boolean;
			readonly hostId?: string;
		};
		return parsed.enrolled ? parsed : undefined;
	}, 30_000);
	expect(statusAfter.enrolled).toBe(true);
	const joinCalls = readCliCalls(env.cliLog).filter((argv) => argv[0] === "join");
	expect(joinCalls).toHaveLength(1);
	expect(joinCalls[0]).toEqual(["join", invite.link, "--assume-yes", "--json"]);
}, 120_000);

test("Plan 016: /connect form gates case-insensitive HUDSON://join behind confirmation and rejects uppercase/unregistered URLs", async () => {
	await using stack = new AsyncDisposableStack();
	const env = await prepareIsolatedDesktopEnv(stack, "hh-desktop-connect-");
	const { app, page } = await env.launch();
	expect(page.url()).toBe("hudson-desktop://app/pair");

	await app.evaluate(({ dialog }) => {
		const globalState = globalThis as { recordedDialogs?: unknown[] };
		globalState.recordedDialogs = [];
		dialog.showMessageBox = (async (_win: unknown, options: Record<string, unknown>) => {
			globalState.recordedDialogs = [...(globalState.recordedDialogs ?? []), options];
			return { response: 0, checkboxChecked: false };
		}) as never;
	});

	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const invite = await owner.inviteHost();
	const uppercaseSchemeJoin = `HUDSON://join${invite.link.slice("hudson://join".length)}`;
	await page.getByLabel("Room link").fill(uppercaseSchemeJoin);
	await page.getByRole("button", { name: "Open room" }).click({ noWaitAfter: true });

	const dialogCall = await until(async () => {
		const calls = await app.evaluate(
			() => (globalThis as { recordedDialogs?: Record<string, unknown>[] }).recordedDialogs ?? [],
		);
		return calls.length >= 1 ? calls[0] : undefined;
	});
	expect(dialogCall).toMatchObject({
		type: "warning",
		defaultId: 0,
		cancelId: 0,
		title: "Enroll this host?",
	});
	expect(readCliCalls(env.cliLog).filter((argv) => argv[0] === "join")).toHaveLength(0);

	await page.goto("hudson-desktop://app/pair");
	await app.evaluate(() => {
		(globalThis as { recordedDialogs?: unknown[] }).recordedDialogs = [];
	});
	const uppercaseHostJoin = `HUDSON://JOIN${invite.link.slice("hudson://join".length)}`;
	await page.getByLabel("Room link").fill(uppercaseHostJoin);
	await page.getByRole("button", { name: "Open room" }).click({ noWaitAfter: true });
	const invalidJoinDialog = await until(async () => {
		const calls = await app.evaluate(
			() => (globalThis as { recordedDialogs?: Record<string, unknown>[] }).recordedDialogs ?? [],
		);
		return calls.length >= 1 ? calls[0] : undefined;
	});
	expect(invalidJoinDialog).toMatchObject({
		type: "error",
		title: "Invalid host invitation",
	});
	expect(readCliCalls(env.cliLog).filter((argv) => argv[0] === "join")).toHaveLength(0);

	const rogueHits: string[] = [];
	const rogueServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			rogueHits.push(new URL(req.url).pathname);
			return new Response("rogue", { status: 200 });
		},
	});
	stack.defer(() => rogueServer.stop(true));
	const rogueRoomUrl = `http://127.0.0.1:${rogueServer.port}/p/proj_01ARZ3NDEKTSV4RRFFQ69G5FAW#room=${"b".repeat(64)}`;
	await page.getByLabel("Room link").fill(rogueRoomUrl);
	await page.getByRole("button", { name: "Open room" }).click();
	await page.waitForURL("hudson-desktop://app/pair?retry=1");
	expect(rogueHits).toHaveLength(0);
}, 120_000);

test("Plan 016: will-redirect and malformed URL guards block cross-origin redirects across main window, preview WebContentsView, and passkey modal", async () => {
	await using stack = new AsyncDisposableStack();
	const targetHits: string[] = [];
	const targetServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			targetHits.push(new URL(req.url).pathname);
			return new Response("evil target", {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		},
	});
	stack.defer(() => targetServer.stop(true));

	const rogueHits: string[] = [];
	const rogueServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			rogueHits.push(new URL(req.url).pathname);
			return new Response("rogue room", {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		},
	});
	stack.defer(() => rogueServer.stop(true));

	const rogueProjectUrl = `http://127.0.0.1:${rogueServer.port}/p/proj_01ARZ3NDEKTSV4RRFFQ69G5FAW#room=${"a".repeat(64)}`;
	const sourceHits: string[] = [];
	const sourceServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			sourceHits.push(`${url.pathname}${url.search}`);
			if (url.pathname === "/today" && url.searchParams.get("step") === "redir") {
				return new Response(null, {
					status: 302,
					headers: { location: `http://127.0.0.1:${targetServer.port}/escaped-main` },
				});
			}
			if (url.pathname === "/today" && url.searchParams.get("step") === "redir-rogue") {
				return new Response(null, {
					status: 302,
					headers: { location: rogueProjectUrl },
				});
			}
			if (url.pathname === "/today") {
				return new Response(
					`<!doctype html><html><body><a id="redir" href="/today?step=redir">redir</a><a id="redir-rogue" href="/today?step=redir-rogue">redir-rogue</a><a id="rogue" href="${rogueProjectUrl}">rogue</a></body></html>`,
					{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
				);
			}
			if (url.pathname === "/preview") {
				return new Response(
					'<!doctype html><html><head><meta http-equiv="refresh" content="0;url=/preview-redir"></head><body>preview</body></html>',
					{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
				);
			}
			if (url.pathname === "/preview-redir") {
				return new Response(null, {
					status: 302,
					headers: { location: `http://127.0.0.1:${targetServer.port}/escaped-preview` },
				});
			}
			if (url.pathname === "/preview-malformed") {
				return new Response(
					'<!doctype html><html><head><meta http-equiv="refresh" content="0;url=/preview-bad"></head><body>malformed</body></html>',
					{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
				);
			}
			if (url.pathname === "/preview-bad") {
				return new Response(null, {
					status: 302,
					headers: { location: "http://[::bad" },
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	stack.defer(() => sourceServer.stop(true));

	const env = await prepareIsolatedDesktopEnv(stack, "hh-desktop-redir-");
	const cpStack = new AsyncDisposableStack();
	const cp = await startControlPlane(cpStack);
	const cpPort = Number(new URL(cp.origin).port);
	const owner = await createAccount(cp.origin);
	const invite = await owner.inviteHost();
	const [enrolledCli] = await Promise.race([
		Promise.all([
			hudson(env.hudsonHome, ["join", invite.link, "--assume-yes", "--json"]),
			invite.welcome(),
		]),
		Bun.sleep(15_000).then(() => {
			throw new Error("Timed out in Test 3 join/welcome");
		}),
	]);
	expect(enrolledCli.code, enrolledCli.stderr).toBe(0);

	const { app, page } = await env.launch([
		`--owner-room=http://127.0.0.1:${sourceServer.port}/today`,
	]);
	await app.evaluate(() => {
		const errors: string[] = [];
		(globalThis as { uncaughtErrors?: string[] }).uncaughtErrors = errors;
		process.on("uncaughtException", (err) => errors.push(err.message));
	});

	expect(page.url()).toBe(`http://127.0.0.1:${sourceServer.port}/today`);
	await expect(bridge(page, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });

	await page.evaluate(() => (document.querySelector("#redir") as HTMLElement | null)?.click());
	await until(async () => (sourceHits.includes("/today?step=redir") ? true : undefined), 8_000);
	await Bun.sleep(150);
	expect(targetHits).toHaveLength(0);
	expect(page.url()).toBe(`http://127.0.0.1:${sourceServer.port}/today`);

	await page.evaluate(() => (document.querySelector("#rogue") as HTMLElement | null)?.click());
	await Bun.sleep(150);
	expect(rogueHits).toHaveLength(0);
	expect(page.url()).toBe(`http://127.0.0.1:${sourceServer.port}/today`);

	await page.evaluate(() =>
		(document.querySelector("#redir-rogue") as HTMLElement | null)?.click(),
	);
	await until(
		async () => (sourceHits.includes("/today?step=redir-rogue") ? true : undefined),
		8_000,
	);
	await Bun.sleep(150);
	expect(rogueHits).toHaveLength(0);
	expect(page.url()).toBe(`http://127.0.0.1:${sourceServer.port}/today`);

	await Promise.race([
		bridge(page, "hudson:preview:attach", {
			id: "pv-redir",
			target: `http://127.0.0.1:${sourceServer.port}/preview`,
		}),
		Bun.sleep(8_000).then(() => {
			throw new Error("Timed out in pv-redir attach");
		}),
	]);
	await until(async () => (sourceHits.includes("/preview-redir") ? true : undefined), 8_000);
	await Bun.sleep(150);
	expect(targetHits).toHaveLength(0);

	await Promise.race([
		bridge(page, "hudson:preview:attach", {
			id: "pv-malformed",
			target: `http://127.0.0.1:${sourceServer.port}/preview-malformed`,
		}),
		Bun.sleep(8_000).then(() => {
			throw new Error("Timed out in pv-malformed attach");
		}),
	]);
	await until(async () => (sourceHits.includes("/preview-bad") ? true : undefined), 8_000);
	await Bun.sleep(150);
	await expect(bridge(page, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });
	await expect(bridge(page, "hudson:enrollment:identity")).resolves.toMatchObject({
		enrolled: true,
	});

	let ceremonyError: unknown;
	const ceremony = bridge(page, "hudson:enrollment:create-passkey", { id: "pk-redir-1" }).catch(
		(err) => {
			ceremonyError = err;
			return undefined;
		},
	);
	const modalPage = await Promise.race([
		app.waitForEvent("window", { timeout: 10_000 }),
		ceremony.then(() => {
			throw new Error(`Passkey ceremony settled before window opened: ${String(ceremonyError)}`);
		}),
		Bun.sleep(8_000).then(() => {
			throw new Error(
				`Timed out waiting for passkey window; calls=${JSON.stringify(readCliCalls(env.cliLog))} err=${String(ceremonyError)}`,
			);
		}),
	]);
	if (ceremonyError) throw ceremonyError;
	modalPage.setDefaultTimeout(10_000);
	await Promise.race([
		modalPage.waitForLoadState("domcontentloaded", { timeout: 10_000 }),
		Bun.sleep(8_000).then(() => {
			throw new Error(`Timed out in modalPage.waitForLoadState; url=${modalPage.url()}`);
		}),
	]);
	expect(new URL(modalPage.url()).port).toBe(String(cpPort));

	await cpStack.disposeAsync();
	const passkeyControlHits: string[] = [];
	const passkeyControlServer = Bun.serve({
		hostname: "localhost",
		port: cpPort,
		fetch(req) {
			const url = new URL(req.url);
			passkeyControlHits.push(`${url.pathname}${url.search}`);
			if (url.pathname === "/bounce") {
				return new Response(null, {
					status: 302,
					headers: { location: `http://127.0.0.1:${targetServer.port}/evil-passkey` },
				});
			}
			if (url.pathname === "/bounce-malformed") {
				return new Response(null, {
					status: 302,
					headers: { location: "http://[::bad" },
				});
			}
			return new Response("ok", { status: 200 });
		},
	});
	stack.defer(() => passkeyControlServer.stop(true));

	await modalPage.evaluate(() => {
		const a = document.createElement("a");
		a.id = "bounce";
		a.href = "/bounce";
		document.body.appendChild(a);
		a.click();
	});
	await until(async () => (passkeyControlHits.includes("/bounce") ? true : undefined), 8_000);
	await Bun.sleep(150);
	expect(targetHits).toHaveLength(0);
	expect(new URL(modalPage.url()).port).toBe(String(cpPort));

	await modalPage.evaluate(() => {
		const a = document.createElement("a");
		a.id = "bounce-malformed";
		a.href = "/bounce-malformed";
		document.body.appendChild(a);
		a.click();
	});
	await until(
		async () => (passkeyControlHits.includes("/bounce-malformed") ? true : undefined),
		8_000,
	);
	await Bun.sleep(150);
	expect(targetHits).toHaveLength(0);
	expect(modalPage.url()).not.toContain(`:${targetServer.port}`);

	await Promise.race([
		modalPage.close(),
		Bun.sleep(8_000).then(() => {
			throw new Error("Timed out in modalPage.close");
		}),
	]);
	await Promise.race([
		ceremony,
		Bun.sleep(8_000).then(() => {
			throw new Error("Timed out awaiting passkey ceremony close");
		}),
	]);
	const uncaught = await app.evaluate(
		() => (globalThis as { uncaughtErrors?: string[] }).uncaughtErrors ?? [],
	);
	expect(uncaught).toEqual([]);
	await Promise.race([
		app.close(),
		Bun.sleep(8_000).then(() => {
			throw new Error("Timed out in app.close");
		}),
	]);
}, 45_000);

test("Plan 016: daemon room.verifyOrigin and POST /room/setup gate project navigation in Electron while blocking rogue loopback project rooms", async () => {
	await using stack = new AsyncDisposableStack();
	const account = `acct_${"c".repeat(26)}`;
	const { home } = await executive(stack, { scope: account, manageRooms: true });
	await installFront(home, account);

	const chiefOpened = (await home.call("room.open", {
		scope: "chief",
		surface: "desktop",
	})) as { readonly url: string };
	const chiefOrigin = new URL(chiefOpened.url).origin;

	const rogueHits: string[] = [];
	const rogueServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			rogueHits.push(new URL(req.url).pathname);
			return new Response("rogue", { status: 200 });
		},
	});
	stack.defer(() => rogueServer.stop(true));

	const env = await prepareIsolatedDesktopEnv(stack, "hh-desktop-daemon-", {
		hudsonHome: home.home,
	});
	const { page } = await env.launch();
	await page.waitForURL(new RegExp(`^${chiefOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`));
	await expect(bridge(page, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });

	const rogueProjectUrl = `http://127.0.0.1:${rogueServer.port}/p/proj_01J9MANT000000000000000020#room=${"f".repeat(64)}`;
	await page.evaluate((target) => {
		const link = document.createElement("a");
		link.id = "rogue-project-link";
		link.href = target;
		document.body.appendChild(link);
		link.click();
	}, rogueProjectUrl);
	await Bun.sleep(250);
	expect(rogueHits).toHaveLength(0);
	expect(new URL(page.url()).origin).toBe(chiefOrigin);

	await page.locator('[data-slot="nav-row-action"][aria-label="New project"]').click();
	await page
		.getByLabel("Describe the project in one paragraph")
		.fill(
			"Coordinate Ferrite support. Verify the backup every 15 minutes, up to 3 records, before briefing the owner.",
		);
	const previewResponse = page.waitForResponse(
		(r) =>
			r.url().endsWith("/room/setup") && r.request().postDataJSON()?.action === "preview" && r.ok(),
	);
	await page.getByRole("button", { name: "Preview setup" }).click();
	const card = page.locator('[data-slot="setup-card"]');
	await card.getByRole("button", { name: "Activate project" }).waitFor({ timeout: 30_000 });
	const preview = (await (await previewResponse).json()).setup.card as {
		readonly projectId: string;
	};
	await card.getByRole("button", { name: "Activate project" }).click();
	await card.getByRole("button", { name: "Open project" }).waitFor({ timeout: 30_000 });
	const release = Promise.withResolvers<void>();
	stack.defer(() => release.resolve());
	let loading = false;
	await page.route("**/room/setup", async (route) => {
		const request = route.request();
		if (
			new URL(request.url()).origin !== chiefOrigin &&
			request.method() === "POST" &&
			request.postDataJSON()?.action === "state"
		) {
			loading = true;
			await release.promise;
		}
		await route.continue();
	});
	await card.getByRole("button", { name: "Open project" }).click();

	await page.waitForURL(new RegExp(`/p/${preview.projectId}`), { timeout: 30_000 });
	const projectOrigin = new URL(page.url()).origin;
	expect(projectOrigin).not.toBe(chiefOrigin);
	await expect(bridge(page, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });

	const directory = (await home.call("room.directory")) as {
		readonly seats: readonly { readonly scope: string; readonly thread: string }[];
	};
	const chiefSeat = directory.seats.find((s) => s.scope === account);
	if (!chiefSeat) throw new Error("Missing chief seat in room.directory");
	await expect(
		bridge(page, "hudson:whiteboard:request", {
			op: "open",
			owner: account,
			threadId: chiefSeat.thread,
			session: crypto.randomUUID(),
		}),
	).rejects.toThrow("no longer owns");
	await page.locator("[data-whiteboard-open]").click();
	await page.locator(".wb-save").filter({ hasText: "Saved on this device" }).waitFor();
	await page.locator('[data-wb="sources"]').click();
	await page.getByRole("button", { name: "Include recent messages" }).waitFor();
	const brief = page.getByRole("button", { name: "Include project brief" });
	await until(async () => (loading ? true : undefined));
	expect(await brief.count()).toBe(0);
	release.resolve();
	await brief.waitFor();
	expect(await brief.getAttribute("aria-pressed")).toBe("false");
	await page.getByText("Preview project brief").click();
	const previewText = page.locator(".wb-dialog details p");
	await previewText.filter({ hasText: "Ferrite" }).waitFor();
	expect(await previewText.textContent()).toContain("Verify the backup every 15 minutes");
	await brief.click();
	await page.getByRole("button", { name: "Project brief included" }).waitFor();
	await page.locator('[data-wb="close"]').click();

	await expect(
		home.call("room.verifyOrigin", { scope: preview.projectId, origin: projectOrigin }),
	).resolves.toEqual({ valid: true });
	await expect(
		home.call("room.verifyOrigin", { scope: "chief", origin: chiefOrigin }),
	).resolves.toEqual({ valid: true });
	await expect(
		home.call("room.verifyOrigin", { scope: "today", origin: chiefOrigin }),
	).resolves.toEqual({ valid: true });
	await expect(
		home.call("room.verifyOrigin", { scope: chiefSeat.thread, origin: chiefOrigin }),
	).resolves.toEqual({ valid: true });
	await expect(
		home.call("room.verifyOrigin", { scope: preview.projectId, origin: chiefOrigin }),
	).resolves.toEqual({ valid: false });
	await expect(
		home.call("room.verifyOrigin", { scope: "chief", origin: projectOrigin }),
	).resolves.toEqual({ valid: false });
	await expect(
		home.call("room.verifyOrigin", { scope: "today", origin: projectOrigin }),
	).resolves.toEqual({ valid: false });
	await expect(
		home.call("room.verifyOrigin", {
			scope: preview.projectId,
			origin: `http://127.0.0.1:${rogueServer.port}`,
		}),
	).resolves.toEqual({ valid: false });
	await expect(
		home.call("room.verifyOrigin", {
			scope: "chief",
			origin: `http://127.0.0.1:${rogueServer.port}`,
		}),
	).resolves.toEqual({ valid: false });
	await expect(
		home.call("room.verifyOrigin", {
			scope: preview.projectId,
			origin: "http://user:pass@127.0.0.1:59999",
		}),
	).resolves.toEqual({ valid: false });
}, 180_000);

test("Plan 016: daemon-connected Electron rejects tampered owner-room.json, --owner-room=, and /connect across /today, /chief, and /t/thr_ while handling malformed /connect URLs", async () => {
	await using stack = new AsyncDisposableStack();
	const account = `acct_${"d".repeat(26)}`;
	const { home } = await executive(stack, { scope: account, manageRooms: true });
	await installFront(home, account);

	const chiefOpened = (await home.call("room.open", {
		scope: "chief",
		surface: "desktop",
	})) as { readonly url: string };
	const chiefOrigin = new URL(chiefOpened.url).origin;
	const escapedChiefOrigin = chiefOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

	const rogueHits: string[] = [];
	const rogueServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			rogueHits.push(new URL(req.url).pathname);
			return new Response("rogue", { status: 200 });
		},
	});
	stack.defer(() => rogueServer.stop(true));

	const env1 = await prepareIsolatedDesktopEnv(stack, "hh-desktop-tampered-today-", {
		hudsonHome: home.home,
	});
	writeFileSync(
		join(env1.profileDir, "owner-room.json"),
		JSON.stringify(`http://127.0.0.1:${rogueServer.port}/today`),
		{ mode: 0o600 },
	);
	const first = await env1.launch();
	await first.page.waitForURL(new RegExp(`^${escapedChiefOrigin}/`), { timeout: 20_000 });
	await expect(bridge(first.page, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });
	expect(rogueHits).toHaveLength(0);
	await first.app.close();

	const env2 = await prepareIsolatedDesktopEnv(stack, "hh-desktop-flag-thread-", {
		hudsonHome: home.home,
	});
	const second = await env2.launch([
		`--owner-room=http://127.0.0.1:${rogueServer.port}/t/${frontThreadId}`,
	]);
	await second.page.waitForURL(new RegExp(`^${escapedChiefOrigin}/`), { timeout: 20_000 });
	await expect(bridge(second.page, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });
	expect(rogueHits).toHaveLength(0);

	await second.page.goto("hudson-desktop://app/pair");
	await second.page.evaluate(
		(targetUrl) => {
			window.location.href = targetUrl;
		},
		`hudson-desktop://app/connect?room=${encodeURIComponent("http://[::bad")}`,
	);
	await second.page.waitForURL("hudson-desktop://app/pair?retry=1");

	await second.page
		.getByLabel("Room link")
		.fill(`http://127.0.0.1:${rogueServer.port}/today#room=${"b".repeat(64)}`);
	await second.page.getByRole("button", { name: "Open room" }).click();
	await second.page.waitForURL("hudson-desktop://app/pair?retry=1");
	expect(rogueHits).toHaveLength(0);

	await second.page
		.getByLabel("Room link")
		.fill(`http://127.0.0.1:${rogueServer.port}/t/${frontThreadId}#room=${"c".repeat(64)}`);
	await second.page.getByRole("button", { name: "Open room" }).click();
	await second.page.waitForURL("hudson-desktop://app/pair?retry=1");
	expect(rogueHits).toHaveLength(0);

	await second.page.getByLabel("Room link").fill(chiefOpened.url);
	await second.page.getByRole("button", { name: "Open room" }).click();
	await second.page.waitForURL(new RegExp(`^${escapedChiefOrigin}/`), { timeout: 20_000 });
	await expect(bridge(second.page, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });
	await second.app.close();
}, 120_000);

test("Plan 016: HUDSON_ROOM_ZONE_ORIGIN hosted room verification and second-instance deep link confirmation", async () => {
	await using stack = new AsyncDisposableStack();
	const daemonHome = await mkdtemp(join(tmpdir(), "hh-desktop-hosted-"));
	stack.defer(() => rm(daemonHome, { recursive: true, force: true }));
	chmodSync(daemonHome, 0o700);

	const portReservation = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data(socket) {
				socket.end();
			},
		},
	});
	const ingressPort = portReservation.port;
	portReservation.stop(true);
	const zoneOrigin = `https://rooms.hudson.test:${ingressPort}`;

	const runtimeScope = Effect.runSync(Scope.make());
	stack.defer(() => Effect.runPromise(Scope.close(runtimeScope, Exit.void)));
	const supervisor = roomSupervisor(daemonHome, {
		HUDSON_ROOM_ZONE_ORIGIN: zoneOrigin,
		HUDSON_ROOM_INGRESS_PORT: String(ingressPort),
	});
	const runtime = await Effect.runPromise(
		startDaemonRuntime({
			homePath: daemonHome,
			version: "1.0.0",
			autoSpawnRunners: false,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
			rooms: supervisor,
		}).pipe(Scope.provide(runtimeScope)),
	);
	const discovery = JSON.parse(readFileSync(join(daemonHome, "daemon.json"), "utf8")) as {
		readonly ownerSock: string;
		readonly ownerToken: string;
	};
	const call = openOwnerSocket(discovery);

	const account = `acct_${"e".repeat(26)}`;
	const chiefThreadId = "thr_01J9MANT000000000000000091";
	const projId = "proj_01J9MANT000000000000000031";
	const projThreadId = "thr_01J9MANT000000000000000092";
	const projOpsThreadId = "thr_01J9MANT000000000000000093";
	await call("mission.network.configure", {
		projectId: account,
		profileId,
		homeHostId: runtime.identity.hostId,
		ops: { threadId: "thr_01J9MANT000000000000000090", hostId: runtime.identity.hostId, epoch: 1 },
		peers: [],
	});
	await call("account.op", {
		op: "setup",
		args: {
			accountId: account,
			profileId,
			chiefThreadId,
			ownerName: "Owner",
			timezone: "UTC",
		},
	});
	await call("mission.network.configure", {
		projectId: projId,
		profileId,
		homeHostId: runtime.identity.hostId,
		ops: { threadId: projOpsThreadId, hostId: runtime.identity.hostId, epoch: 1 },
		peers: [],
	});
	await call("project.op", {
		projectId: projId,
		op: "project_init",
		args: { name: "Hosted project", goal: "Verify hosted origins" },
	});
	await call("thread.create", {
		threadId: projThreadId,
		projectId: projId,
		kind: "project",
		role: "project-manager",
		inferenceProfileId: profileId,
	});
	await call("project.op", {
		projectId: projId,
		op: "executive_principal_set",
		args: {
			role: "manager",
			threadId: projThreadId,
			audience: ["owner", "manager"],
			placement: { hostId: runtime.identity.hostId, epoch: 1 },
		},
	});

	const chiefOpened = (await call("room.open", { scope: "chief", surface: "desktop" })) as {
		readonly url: string;
	};
	const projOpened = (await call("room.open", { scope: projId, surface: "desktop" })) as {
		readonly url: string;
	};
	const chiefHostedOrigin = new URL(chiefOpened.url).origin;
	const projHostedOrigin = new URL(projOpened.url).origin;
	const spoofedHostedOrigin = `https://r-${"e".repeat(48)}.rooms.hudson.test:${ingressPort}`;
	expect(chiefHostedOrigin).toMatch(
		new RegExp(`^https://r-[0-9a-f]{48}\\.rooms\\.hudson\\.test:${ingressPort}$`),
	);
	expect(projHostedOrigin).not.toBe(chiefHostedOrigin);

	await expect(
		call("room.verifyOrigin", { scope: "chief", origin: chiefHostedOrigin }),
	).resolves.toEqual({ valid: true });
	await expect(
		call("room.verifyOrigin", { scope: "today", origin: chiefHostedOrigin }),
	).resolves.toEqual({ valid: true });
	await expect(
		call("room.verifyOrigin", { scope: chiefThreadId, origin: chiefHostedOrigin }),
	).resolves.toEqual({ valid: true });
	await expect(
		call("room.verifyOrigin", { scope: projId, origin: projHostedOrigin }),
	).resolves.toEqual({ valid: true });
	await expect(
		call("room.verifyOrigin", { scope: projId, origin: chiefHostedOrigin }),
	).resolves.toEqual({ valid: false });
	await expect(
		call("room.verifyOrigin", { scope: "chief", origin: projHostedOrigin }),
	).resolves.toEqual({ valid: false });
	await expect(
		call("room.verifyOrigin", { scope: "chief", origin: spoofedHostedOrigin }),
	).resolves.toEqual({ valid: false });
	await expect(
		call("room.verifyOrigin", { scope: projId, origin: spoofedHostedOrigin }),
	).resolves.toEqual({ valid: false });

	const hostedEnv = await prepareIsolatedDesktopEnv(stack, "hh-desktop-hosted-ui-", {
		hudsonHome: daemonHome,
	});
	writeFileSync(
		join(hostedEnv.profileDir, "owner-room.json"),
		JSON.stringify(`${spoofedHostedOrigin}/today`),
		{
			mode: 0o600,
		},
	);
	const hostedDesktop = await hostedEnv.launch([], {
		HUDSON_ROOM_ZONE_ORIGIN: zoneOrigin,
	});
	await hostedDesktop.page.waitForLoadState("domcontentloaded").catch(() => undefined);
	expect(hostedDesktop.page.url().startsWith(spoofedHostedOrigin)).toBe(false);
	await hostedDesktop.page.goto("hudson-desktop://app/pair");
	await hostedDesktop.page
		.getByLabel("Room link")
		.fill(`${spoofedHostedOrigin}/today#room=${"b".repeat(64)}`);
	await hostedDesktop.page.getByRole("button", { name: "Open room" }).click();
	await hostedDesktop.page.waitForURL("hudson-desktop://app/pair?retry=1");
	await hostedDesktop.app.close();

	const joinEnv = await prepareIsolatedDesktopEnv(stack, "hh-desktop-second-inst-");
	const joinDesktop = await joinEnv.launch();
	expect(joinDesktop.page.url()).toBe("hudson-desktop://app/pair");

	await joinDesktop.app.evaluate(({ dialog }) => {
		const globalState = globalThis as { recordedDialogs?: unknown[]; nextResponse?: number };
		globalState.recordedDialogs = [];
		globalState.nextResponse = 0;
		dialog.showMessageBox = (async (_win: unknown, options: Record<string, unknown>) => {
			globalState.recordedDialogs = [...(globalState.recordedDialogs ?? []), options];
			return {
				response: globalState.nextResponse ?? 0,
				checkboxChecked: false,
			};
		}) as never;
	});

	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const invite = await owner.inviteHost();

	await joinDesktop.app.evaluate(
		({ app: electronApp }, [link, cwd]) => {
			electronApp.emit("second-instance", { preventDefault() {} } as never, ["Hudson", link], cwd);
		},
		[invite.link, process.cwd()] as const,
	);
	const cancelDialog = await until(async () => {
		const calls = await joinDesktop.app.evaluate(
			() => (globalThis as { recordedDialogs?: Record<string, unknown>[] }).recordedDialogs ?? [],
		);
		return calls.length >= 1 ? calls[0] : undefined;
	});
	expect(cancelDialog).toMatchObject({
		type: "warning",
		buttons: ["Cancel", "Enroll Host"],
		defaultId: 0,
		cancelId: 0,
		title: "Enroll this host?",
	});
	expect(readCliCalls(joinEnv.cliLog).filter((argv) => argv[0] === "join")).toHaveLength(0);

	await joinDesktop.app.evaluate(() => {
		const globalState = globalThis as { recordedDialogs?: unknown[]; nextResponse?: number };
		globalState.recordedDialogs = [];
		globalState.nextResponse = 0;
	});
	await joinDesktop.app.evaluate(
		({ app: electronApp }, [badLink, cwd]) => {
			electronApp.emit(
				"second-instance",
				{ preventDefault() {} } as never,
				["Hudson", badLink],
				cwd,
			);
		},
		[`HUDSON://JOIN${invite.link.slice("hudson://join".length)}`, process.cwd()] as const,
	);
	const invalidDialog = await until(async () => {
		const calls = await joinDesktop.app.evaluate(
			() => (globalThis as { recordedDialogs?: Record<string, unknown>[] }).recordedDialogs ?? [],
		);
		return calls.length >= 1 ? calls[0] : undefined;
	});
	expect(invalidDialog).toMatchObject({
		type: "error",
		title: "Invalid host invitation",
	});
	expect(readCliCalls(joinEnv.cliLog).filter((argv) => argv[0] === "join")).toHaveLength(0);

	await joinDesktop.app.evaluate(() => {
		const globalState = globalThis as { recordedDialogs?: unknown[]; nextResponse?: number };
		globalState.recordedDialogs = [];
		globalState.nextResponse = 1;
	});
	await Promise.all([
		joinDesktop.app.evaluate(
			({ app: electronApp }, [link, cwd]) => {
				electronApp.emit(
					"second-instance",
					{ preventDefault() {} } as never,
					["Hudson", link],
					cwd,
				);
			},
			[invite.link, process.cwd()] as const,
		),
		invite.welcome(),
	]);
	const enrolledStatus = await until(async () => {
		const res = await hudson(joinEnv.hudsonHome, ["hub", "status", "--json"]);
		if (res.code !== 0) return undefined;
		const parsed = JSON.parse(res.stdout) as { readonly enrolled: boolean };
		return parsed.enrolled ? parsed : undefined;
	}, 30_000);
	expect(enrolledStatus.enrolled).toBe(true);
	const joinCalls = readCliCalls(joinEnv.cliLog).filter((argv) => argv[0] === "join");
	expect(joinCalls).toHaveLength(1);
	expect(joinCalls[0]).toEqual(["join", invite.link, "--assume-yes", "--json"]);
}, 180_000);

test("Plan 016: onNavigate and owner-room.json enforce (scope, origin) isolation across allowed origins and 302 redirects", async () => {
	await using stack = new AsyncDisposableStack();
	const account = `acct_${"f".repeat(26)}`;
	const { home } = await executive(stack, { scope: account, manageRooms: true });
	await installFront(home, account);

	const projId = "proj_01J9MANT000000000000000041";
	const projThreadId = "thr_01J9MANT000000000000000042";
	const projOpsThreadId = "thr_01J9MANT000000000000000043";
	await home.call("mission.network.configure", {
		projectId: projId,
		profileId,
		homeHostId: home.hostId,
		ops: { threadId: projOpsThreadId, hostId: home.hostId, epoch: 1 },
		peers: [],
	});
	await home.call("project.op", {
		projectId: projId,
		op: "project_init",
		args: { name: "Isolated project", goal: "Verify scope origin isolation" },
	});
	await home.call("thread.create", {
		threadId: projThreadId,
		projectId: projId,
		kind: "project",
		role: "project-manager",
		inferenceProfileId: profileId,
	});
	await home.call("project.op", {
		projectId: projId,
		op: "executive_principal_set",
		args: {
			role: "manager",
			threadId: projThreadId,
			audience: ["owner", "manager"],
			placement: { hostId: home.hostId, epoch: 1 },
		},
	});

	const chiefOpened = (await home.call("room.open", { scope: "chief", surface: "desktop" })) as {
		readonly url: string;
	};
	const projOpened = (await home.call("room.open", { scope: projId, surface: "desktop" })) as {
		readonly url: string;
	};
	const chiefOrigin = new URL(chiefOpened.url).origin;
	const projOrigin = new URL(projOpened.url).origin;
	expect(projOrigin).not.toBe(chiefOrigin);

	const escapedChiefOrigin = chiefOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const escapedProjOrigin = projOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

	const env = await prepareIsolatedDesktopEnv(stack, "hh-desktop-scope-iso-", {
		hudsonHome: home.home,
	});
	const { app, page } = await env.launch();
	const savedPath = join(env.profileDir, "owner-room.json");
	const readSaved = () =>
		existsSync(savedPath) ? (JSON.parse(readFileSync(savedPath, "utf8")) as string) : undefined;

	await page.waitForURL(new RegExp(`^${escapedChiefOrigin}/`), { timeout: 20_000 });
	await expect(bridge(page, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });
	await until(async () => (readSaved() === `${chiefOrigin}/chief` ? true : undefined), 10_000);

	await page.evaluate((target) => {
		const link = document.createElement("a");
		link.id = "open-project-link";
		link.href = target;
		document.body.appendChild(link);
		link.click();
	}, projOpened.url);
	await page.waitForURL(new RegExp(`^${escapedProjOrigin}/p/${projId}`), { timeout: 20_000 });
	await expect(bridge(page, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });
	await until(async () => (readSaved() === `${projOrigin}/p/${projId}` ? true : undefined), 10_000);

	const spoofChiefOnProj = `${projOrigin}/chief#room=${"b".repeat(64)}`;
	await page.evaluate((target) => {
		const link = document.createElement("a");
		link.id = "spoof-chief-on-proj";
		link.href = target;
		document.body.appendChild(link);
		link.click();
	}, spoofChiefOnProj);
	await Bun.sleep(250);
	expect(new URL(page.url()).origin).toBe(projOrigin);
	expect(new URL(page.url()).pathname).toBe(`/p/${projId}`);
	expect(readSaved()).toBe(`${projOrigin}/p/${projId}`);

	await page.evaluate((target) => {
		window.location.assign(target);
	}, spoofChiefOnProj);
	await Bun.sleep(250);
	expect(new URL(page.url()).origin).toBe(projOrigin);
	expect(new URL(page.url()).pathname).toBe(`/p/${projId}`);
	expect(readSaved()).toBe(`${projOrigin}/p/${projId}`);

	await page.evaluate((target) => {
		const link = document.createElement("a");
		link.id = "return-chief-link";
		link.href = target;
		document.body.appendChild(link);
		link.click();
	}, chiefOpened.url);
	await page.waitForURL(new RegExp(`^${escapedChiefOrigin}/chief`), { timeout: 20_000 });
	await until(async () => (readSaved() === `${chiefOrigin}/chief` ? true : undefined), 10_000);

	const spoofProjOnChief = `${chiefOrigin}/p/${projId}#room=${"a".repeat(64)}`;
	await page.evaluate((target) => {
		const link = document.createElement("a");
		link.id = "spoof-proj-on-chief";
		link.href = target;
		document.body.appendChild(link);
		link.click();
	}, spoofProjOnChief);
	await Bun.sleep(250);
	expect(new URL(page.url()).origin).toBe(chiefOrigin);
	expect(new URL(page.url()).pathname).toBe("/chief");
	expect(readSaved()).toBe(`${chiefOrigin}/chief`);

	await page.evaluate((target) => {
		window.location.assign(target);
	}, spoofProjOnChief);
	await Bun.sleep(250);
	expect(new URL(page.url()).origin).toBe(chiefOrigin);
	expect(new URL(page.url()).pathname).toBe("/chief");
	expect(readSaved()).toBe(`${chiefOrigin}/chief`);

	await app.close();

	const redirHits: string[] = [];
	const redirServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			redirHits.push(`${url.pathname}${url.search}`);
			if (url.pathname === "/today" && url.searchParams.get("go") === "proj") {
				return new Response(null, {
					status: 302,
					headers: {
						location: `${url.origin}/p/${projId}#room=${"c".repeat(64)}`,
					},
				});
			}
			if (url.pathname === "/today") {
				return new Response(
					'<!doctype html><html><body><a id="go-proj" href="/today?go=proj">go</a></body></html>',
					{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
				);
			}
			return new Response("cross-scope target", {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		},
	});
	stack.defer(() => redirServer.stop(true));

	const redirOrigin = `http://127.0.0.1:${redirServer.port}`;
	const redirEnv = await prepareIsolatedDesktopEnv(stack, "hh-desktop-scope-redir-");
	const redirDesktop = await redirEnv.launch([`--owner-room=${redirOrigin}/today`]);
	const redirSavedPath = join(redirEnv.profileDir, "owner-room.json");
	const readRedirSaved = () =>
		existsSync(redirSavedPath)
			? (JSON.parse(readFileSync(redirSavedPath, "utf8")) as string)
			: undefined;

	expect(redirDesktop.page.url()).toBe(`${redirOrigin}/today`);
	await expect(bridge(redirDesktop.page, "hudson:app:info")).resolves.toMatchObject({
		kind: "desktop",
	});
	await until(async () => (readRedirSaved() === `${redirOrigin}/today` ? true : undefined), 10_000);

	await redirDesktop.page.evaluate(() =>
		(document.querySelector("#go-proj") as HTMLElement | null)?.click(),
	);
	await until(async () => (redirHits.includes("/today?go=proj") ? true : undefined), 8_000);
	await Bun.sleep(250);
	expect(redirHits).not.toContain(`/p/${projId}`);
	expect(redirDesktop.page.url()).toBe(`${redirOrigin}/today`);
	expect(readRedirSaved()).toBe(`${redirOrigin}/today`);
	await redirDesktop.app.close();
}, 180_000);

test("DX-05: owner-room.cjs logs sanitized [hudson-desktop] errors on stderr when /connect, /setup, and /signin/start fail without leaking secrets", async () => {
	await using stack = new AsyncDisposableStack();
	const env = await prepareIsolatedDesktopEnv(stack, "hh-desktop-err-sanitize-");
	const failingCli = join(env.root, "hudson-failing-cli");
	const leakedHash = "b".repeat(64);
	writeFileSync(
		failingCli,
		`#!/bin/sh
cmd="$1"
if [ "$cmd" = "init" ] || [ "$cmd" = "inference" ]; then
  cat <<'HUDSON_ERR' >&2
auth failure at https://auth.example.test/authorize?client_id=test&code=secretcode999&state=secretstate888&token=topsecret123#room=${leakedHash} {"token":"json_secret_token","access_token": "json_access_secret","password":"json_pw_secret","client_secret":"json_compound_secret"} token: colon_secret_token password: colon_pw_secret auth_token: colon_compound_secret token="quoted_double_secret" token='quoted_single_secret' client_secret=compound_eq_secret api_key=sk_live_abc123456 refresh_token="refresh_quoted_secret" session_secret='session_single_secret'
HUDSON_ERR
  exit 1
fi
exec "${env.cli}" "$@"
`,
		{ mode: 0o755 },
	);
	chmodSync(failingCli, 0o755);

	const { app, page } = await env.launch([], { HUDSON_CLI: failingCli });
	let stderrText = "";
	app.process().stderr?.on("data", (chunk: Uint8Array | string) => {
		stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
	});

	expect(page.url()).toBe("hudson-desktop://app/pair");
	await page
		.getByLabel("Room link")
		.fill(
			`http://127.0.0.1:1/p/proj_01ARZ3NDEKTSV4RRFFQ69G5FAW?token=topsecret123#room=${leakedHash}`,
		);
	await page.getByRole("button", { name: "Open room" }).click();
	await page.waitForURL("hudson-desktop://app/pair?retry=1");

	await page.getByRole("button", { name: "Set up this computer" }).click();
	await page.waitForURL("hudson-desktop://app/pair?retry=1");

	await page.goto("hudson-desktop://app/signin");
	await page.getByRole("button", { name: "Sign in with OpenAI" }).click();
	await page.waitForURL("hudson-desktop://app/signin/failed");

	await until(async () => {
		if (
			stderrText.includes("[hudson-desktop] /connect failed:") &&
			stderrText.includes("[hudson-desktop] /setup failed:") &&
			stderrText.includes("[hudson-desktop] /signin/start failed:")
		) {
			return true;
		}
		return undefined;
	}, 10_000);

	expect(stderrText).toContain("[hudson-desktop] /connect failed:");
	expect(stderrText).toContain("[hudson-desktop] /setup failed:");
	expect(stderrText).toContain("[hudson-desktop] /signin/start failed:");
	expect(stderrText).toContain('"[REDACTED]"');
	expect(stderrText).not.toContain("#room=");
	expect(stderrText).not.toContain(leakedHash);
	expect(stderrText).not.toContain("topsecret123");
	expect(stderrText).not.toContain("secretcode999");
	expect(stderrText).not.toContain("secretstate888");
	expect(stderrText).not.toContain("json_secret_token");
	expect(stderrText).not.toContain("json_access_secret");
	expect(stderrText).not.toContain("json_pw_secret");
	expect(stderrText).not.toContain("colon_secret_token");
	expect(stderrText).not.toContain("colon_pw_secret");
	expect(stderrText).not.toContain("json_compound_secret");
	expect(stderrText).not.toContain("colon_compound_secret");
	expect(stderrText).not.toContain("quoted_double_secret");
	expect(stderrText).not.toContain("quoted_single_secret");
	expect(stderrText).not.toContain("compound_eq_secret");
	expect(stderrText).not.toContain("sk_live_abc123456");
	expect(stderrText).not.toContain("refresh_quoted_secret");
	expect(stderrText).not.toContain("session_single_secret");

	await app.close();
}, 120_000);
