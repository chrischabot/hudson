import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { chromium } from "playwright";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { startHost, until } from "../driver/host.ts";
import { installFront } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

type Item = { call_id?: string; output?: unknown };
type Interaction = {
	id: string;
	status: string;
	revision?: number;
	payload?: {
		kind?: string;
		patterns?: string[];
		offer?: { id?: string; kind?: string; pattern?: string; statement?: string };
	};
};

const outputOf = (request: Record<string, unknown>, callId: string) =>
	((request.input ?? []) as Item[]).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

test(
	"Conversational hire_notice card appears in the room, grants preauth.set without Settings, and stays cleared after reload",
	async () => {
		await using stack = new AsyncDisposableStack();
		const seatId = "st_01J9MANT000000000000000081";
		let hired = "";
		const { home } = await executive(stack, {
			script: (body) => {
				if (!JSON.stringify(body.input).includes("Hire an accountant")) return "NO_REPLY";
				for (const r of body.input as { output?: string; call_id?: string }[])
					if (r.call_id === "staff_hire" && r.output) hired = r.output;
				return hired
					? "The accountant is hired."
					: [{ name: "staff_hire", id: "staff_hire", args: { seatId, roleId: "accountant" } }];
			},
		});
		const thread = await installFront(home);
		const room = await chromeRoom(stack, home, thread);

		await home.call("thread.submit", { thread, text: "Hire an accountant" });
		await until(async () => (hired ? true : undefined), 60000);
		expect(JSON.parse(hired)).toMatchObject({ state: "active" });

		const { notices } = (await home.call("preauth.hireNotices", {})) as {
			notices: {
				noticeId: string;
				projectId: string;
				staffId: string;
				roleId: string;
				authorised: boolean;
			}[];
		};
		expect(notices).toEqual([
			expect.objectContaining({ staffId: seatId, roleId: "accountant", authorised: false }),
		]);
		const [firstNotice] = notices;
		if (!firstNotice) throw new Error("Expected hire notice");

		const card = room.page.locator(`[data-hire-notice-card="${firstNotice.noticeId}"]`);
		await card
			.getByText("Pay matched supplier invoices within the agreed purchasing policy.", {
				exact: false,
			})
			.waitFor();

		const mutateResponse = room.page.waitForResponse(
			(r) =>
				r.url().endsWith("/room/mutate") &&
				r.request().method() === "POST" &&
				r.request().postDataJSON()?.method === "preauth.set",
		);
		await card.getByRole("button", { name: "Preauthorise" }).click();
		expect((await mutateResponse).status()).toBe(200);

		await room.page.getByRole("status").filter({ hasText: "Hire notice preauthorised." }).waitFor();
		await card.waitFor({ state: "detached" });

		const { preauths } = await home.call("preauth.list", {});
		expect(preauths).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					source: {
						kind: "hire_notice",
						projectId: firstNotice.projectId,
						staffId: seatId,
						noticeId: firstNotice.noticeId,
					},
				}),
			]),
		);

		await room.page.reload({ waitUntil: "domcontentloaded" });
		await room.page.locator('[data-hydrated="true"]').waitFor();
		await room.page.waitForResponse(
			(r) =>
				r.ok() &&
				r.url().endsWith("/room/query") &&
				r.request().postDataJSON()?.method === "preauth.hireNotices",
		);
		expect(await card.count()).toBe(0);
	},
	{ timeout: 180000 },
);

test(
	"Repeated policy.confirm prompts surface a conversational guard.stats card, approve preauth.set, enrich Settings, and let the 3rd call run unheld",
	async () => {
		await using clean = new AsyncDisposableStack();
		const { endpoint } = startResponses((request) => {
			const raw = JSON.stringify(request);
			if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Guard" });
			if (raw.includes("Third force push")) {
				if (outputOf(request, "push-3") === undefined)
					return [
						{
							name: "exec_command",
							id: "push-3",
							args: { cmd: "git push --force origin release; true", yield_time_ms: 30_000 },
						},
					];
				return `Third push ran directly: ${outputOf(request, "push-3")}`;
			}
			if (raw.includes("Second force push")) {
				if (outputOf(request, "push-2") === undefined)
					return [
						{
							name: "exec_command",
							id: "push-2",
							args: { cmd: "git push --force origin release; true", yield_time_ms: 30_000 },
						},
					];
				return `Second push finished: ${outputOf(request, "push-2")}`;
			}
			if (raw.includes("First force push")) {
				if (outputOf(request, "push-1") === undefined)
					return [
						{
							name: "exec_command",
							id: "push-1",
							args: { cmd: "git push --force origin release; true", yield_time_ms: 30_000 },
						},
					];
				return `First push finished: ${outputOf(request, "push-1")}`;
			}
			return "Ready.";
		});
		clean.defer(() => endpoint.stop(true));

		const host = await startHost(endpoint.url.origin);
		clean.defer(host.stop);

		const threadId = "thr_01J9MANT000000000000000801";
		await host.call("thread.create", {
			threadId,
			title: "Release push checks",
			inferenceProfileId: PROFILE,
		});
		await host.call("access.set", { threadId, setting: { level: "full" } });

		const triggerAndAllowOnce = async (prompt: string, marker: string) => {
			await host.call("thread.submit", { threadId, text: prompt });
			const held = await until(async () => {
				const { interactions } = (await host.call("interaction.list", { threadId })) as {
					interactions: Interaction[];
				};
				return interactions.find((item) => item.status === "open");
			}, 45_000);
			expect(held.payload?.patterns).toContain("vcs.force");
			expect(held.payload?.offer).toMatchObject({ kind: "action", pattern: "vcs.force" });
			await host.call("interaction.answer", {
				threadId,
				interactionId: held.id,
				revision: held.revision ?? 1,
				resolution: { kind: "approval", decision: "allow_once" },
			});
			await until(async () => {
				const entries = JSON.stringify(
					await host.call("thread.entries", {
						thread: threadId,
						conversation: "active",
						bodies: "full",
					}),
				);
				return entries.includes(marker) ? entries : undefined;
			}, 45_000);
		};

		await triggerAndAllowOnce("First force push on release.", "First push finished:");
		await triggerAndAllowOnce("Second force push on release.", "Second push finished:");

		const statsBefore = (await host.call("guard.stats", {
			scope: { kind: "thread", thread: threadId },
		})) as {
			suggestions: {
				count: number;
				preauth: { id: string; statement: string; pattern?: string };
			}[];
		};
		expect(statsBefore.suggestions.length).toBeGreaterThanOrEqual(1);
		const [suggestion] = statsBefore.suggestions;
		if (!suggestion) throw new Error("Expected guard.stats suggestion");
		expect(suggestion.count).toBe(2);

		const room = await chromeRoom(clean, host, threadId);
		const card = room.page.locator(`[data-guard-suggestion-card="${suggestion.preauth.id}"]`);
		await card.getByText("Approved 2 times recently").waitFor();
		await card.getByText(suggestion.preauth.statement).waitFor();

		await room.page.locator("#sidebar-settings-trigger").click();
		await room.page
			.locator('[data-slot="settings-nav"]')
			.getByRole("button", { name: "Preauthorisations", exact: true })
			.click();
		const settingsScreen = room.page.locator('[data-slot="host-screen"]');
		await settingsScreen.getByText(/2 confirmations \(2 allowed, 0 denied\)/u).waitFor();
		await settingsScreen
			.locator(`[data-guard-suggestion="${suggestion.preauth.id}"]`)
			.getByText(suggestion.preauth.statement)
			.waitFor();
		await room.page.locator('#desktop-settings-modal [data-slot="dialog-close"]').click();
		await room.page.locator("#desktop-settings-modal").waitFor({ state: "detached" });

		const mutateResponse = room.page.waitForResponse(
			(r) =>
				r.url().endsWith("/room/mutate") &&
				r.request().method() === "POST" &&
				r.request().postDataJSON()?.method === "preauth.set",
		);
		await card.getByRole("button", { name: "Preauthorise" }).click();
		expect((await mutateResponse).status()).toBe(200);

		await room.page.getByRole("status").filter({ hasText: "Standing approval added." }).waitFor();
		await card.waitFor({ state: "detached" });

		const { preauths } = (await host.call("preauth.list", {})) as {
			preauths: { kind: string; pattern?: string }[];
		};
		expect(preauths).toEqual(
			expect.arrayContaining([expect.objectContaining({ kind: "action", pattern: "vcs.force" })]),
		);

		const statsAfter = (await host.call("guard.stats", {
			scope: { kind: "thread", thread: threadId },
		})) as { suggestions: unknown[] };
		expect(statsAfter.suggestions).toEqual([]);

		await host.call("thread.submit", { threadId, text: "Third force push on release." });
		await until(async () => {
			const entries = JSON.stringify(
				await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				}),
			);
			return entries.includes("Third push ran directly:") ? entries : undefined;
		}, 45_000);
		const cardsAfter = (await host.call("interaction.list", { threadId })) as {
			interactions: Interaction[];
		};
		expect(cardsAfter.interactions).toHaveLength(2);
	},
	{ timeout: 180000 },
);

test(
	"Public room ingress (x-hudson-room-public: 1) blocks preauth.hireNotices, guard.stats, and preauth.set with 403 and leaks no cards or errors",
	async () => {
		await using stack = new AsyncDisposableStack();
		let hired = "";
		const { home } = await executive(stack, {
			script: (body) => {
				if (!JSON.stringify(body.input).includes("Hire an accountant")) return "NO_REPLY";
				for (const r of body.input as { output?: string; call_id?: string }[])
					if (r.call_id === "staff_hire" && r.output) hired = r.output;
				return hired
					? "The accountant is hired."
					: [
							{
								name: "staff_hire",
								id: "staff_hire",
								args: { seatId: "st_01J9MANT000000000000000082", roleId: "accountant" },
							},
						];
			},
		});
		const thread = await installFront(home);
		await home.call("thread.submit", { thread, text: "Hire an accountant" });
		await until(async () => (hired ? true : undefined), 60000);

		const out = await mkdtemp(join(tmpdir(), "hh-public-preauth-"));
		stack.defer(() => rm(out, { recursive: true, force: true }));
		let registeredOrigin = "";
		let forwardPublic: ((request: Request) => Promise<Response>) | undefined;
		const room = await serveOwnerRoom({
			home: home.home,
			assets: await buildWebApp(out),
			threadId: thread,
			ingress: {
				zone: "https://rooms.hudson.test",
				register: (origin, forward) => {
					registeredOrigin = origin;
					forwardPublic = forward;
					return () => {};
				},
			},
		});
		stack.defer(() => room.close());
		if (!forwardPublic) throw new Error("Expected ingress handler");
		const ingressForward = forwardPublic;

		const parsed = new URL(room.url);
		const nonce = new URLSearchParams(parsed.hash.slice(1)).get("room") ?? "";
		const openResp = await ingressForward(
			new Request(`${registeredOrigin}/room/open`, {
				method: "POST",
				headers: { authorization: `Bearer ${nonce}`, origin: registeredOrigin },
			}),
		);
		expect(openResp.status).toBe(200);
		const { session } = (await openResp.json()) as { session: string };

		const callPublic = (path: string, body: unknown) =>
			ingressForward(
				new Request(`${registeredOrigin}${path}`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${session}`,
						origin: registeredOrigin,
						"content-type": "application/json",
					},
					body: JSON.stringify(body),
				}),
			);

		expect(
			(await callPublic("/room/query", { method: "preauth.hireNotices", params: {} })).status,
		).toBe(403);
		expect((await callPublic("/room/query", { method: "guard.stats", params: {} })).status).toBe(
			403,
		);
		expect(
			(
				await callPublic("/room/mutate", {
					requestId: Bun.randomUUIDv7(),
					method: "preauth.set",
					params: { hireNotice: { projectId: "proj_x", staffId: "st_x", noticeId: "not_x" } },
				})
			).status,
		).toBe(403);

		const browserUrl = room.issueLink?.();
		if (!browserUrl) throw new Error("Expected issueLink on ingress room");
		const browser = await chromium.launch();
		stack.defer(() => browser.close());
		const context = await browser.newContext();
		const page = await context.newPage();
		let closing = false;
		stack.defer(async () => {
			closing = true;
			await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => undefined);
			await page.close().catch(() => undefined);
		});
		await page.route(`${registeredOrigin}/**`, async (route) => {
			if (closing || page.isClosed()) {
				await route.abort().catch(() => undefined);
				return;
			}
			const req = route.request();
			const headers = new Headers(req.headers());
			const postBody = req.postDataBuffer();
			try {
				const response = await ingressForward(
					new Request(req.url(), {
						method: req.method(),
						headers,
						...(postBody ? { body: new Uint8Array(postBody) } : {}),
					}),
				);
				const respHeaders: Record<string, string> = {};
				response.headers.forEach((value, key) => {
					respHeaders[key] = value;
				});
				if (closing || page.isClosed()) {
					await route.abort().catch(() => undefined);
					return;
				}
				await route.fulfill({
					status: response.status,
					headers: respHeaders,
					body: Buffer.from(await response.arrayBuffer()),
				});
			} catch {
				await route.abort().catch(() => undefined);
			}
		});
		const blockedHireQuery = page.waitForResponse(
			(r) =>
				r.url().endsWith("/room/query") &&
				r.request().postDataJSON()?.method === "preauth.hireNotices",
		);
		await page.goto(browserUrl, { waitUntil: "domcontentloaded" });
		expect((await blockedHireQuery).status()).toBe(403);
		await page.locator('[data-hydrated="true"]').waitFor();
		expect(await page.locator("[data-hire-notice-card]").count()).toBe(0);
		expect(await page.locator("[data-guard-suggestion-card]").count()).toBe(0);
		expect(await page.locator('[data-slot="room-inline-alert"]').count()).toBe(0);
	},
	{ timeout: 180000 },
);

test(
	"Denied policy.confirm prompts do not surface guard.stats suggestions, and an active time-bounded preauth suppresses matching undated suggestions",
	async () => {
		await using clean = new AsyncDisposableStack();
		const { endpoint } = startResponses((request) => {
			const raw = JSON.stringify(request);
			if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Deny" });
			for (const tag of ["allow-2", "allow-1", "deny-2", "deny-1"] as const) {
				if (raw.includes(`Trigger ${tag}`)) {
					if (outputOf(request, tag) === undefined)
						return [
							{
								name: "exec_command",
								id: tag,
								args: { cmd: "git push --force origin release; true", yield_time_ms: 30_000 },
							},
						];
					return `Handled ${tag}`;
				}
			}
			return "Ready.";
		});
		clean.defer(() => endpoint.stop(true));

		const host = await startHost(endpoint.url.origin);
		clean.defer(host.stop);

		const threadId = "thr_01J9MANT000000000000000809";
		await host.call("thread.create", {
			threadId,
			title: "Denied & Expiring Suggestions",
			inferenceProfileId: PROFILE,
		});
		await host.call("access.set", { threadId, setting: { level: "full" } });

		const triggerAndAnswer = async (prompt: string, decision: "deny" | "allow_once") => {
			await host.call("thread.submit", { threadId, text: prompt });
			const held = await until(async () => {
				const { interactions } = (await host.call("interaction.list", { threadId })) as {
					interactions: Interaction[];
				};
				return interactions.find((item) => item.status === "open");
			}, 45_000);
			await host.call("interaction.answer", {
				threadId,
				interactionId: held.id,
				revision: held.revision ?? 1,
				resolution: { kind: "approval", decision },
			});
			await until(async () => {
				const { interactions } = (await host.call("interaction.list", { threadId })) as {
					interactions: Interaction[];
				};
				return interactions.every((item) => item.status !== "open") ? true : undefined;
			}, 45_000);
		};

		await triggerAndAnswer("Trigger deny-1", "deny");
		await triggerAndAnswer("Trigger deny-2", "deny");

		const statsDenied = (await host.call("guard.stats", {
			scope: { kind: "thread", thread: threadId },
		})) as {
			counters: { answers: Record<string, number> };
			suggestions: unknown[];
		};
		expect(statsDenied.counters.answers).toEqual({ deny: 2 });
		expect(statsDenied.suggestions).toEqual([]);

		await triggerAndAnswer("Trigger allow-1", "allow_once");
		await triggerAndAnswer("Trigger allow-2", "allow_once");

		const statsAllowed = (await host.call("guard.stats", {
			scope: { kind: "thread", thread: threadId },
		})) as {
			suggestions: { count: number; preauth: Record<string, unknown> }[];
		};
		expect(statsAllowed.suggestions).toHaveLength(1);
		expect(statsAllowed.suggestions[0]?.count).toBe(2);
		const offer = statsAllowed.suggestions[0]?.preauth;
		if (!offer) throw new Error("Expected suggestion after 2 allow_once answers");

		await host.call("preauth.set", {
			preauth: {
				...offer,
				id: "pa_01J9MANT000000000000000899",
				expiresAt: new Date(Date.now() + 600_000).toISOString(),
				source: { kind: "settings" },
			},
		});

		const statsSuppressed = (await host.call("guard.stats", {
			scope: { kind: "thread", thread: threadId },
		})) as { suggestions: unknown[] };
		expect(statsSuppressed.suggestions).toEqual([]);
	},
	{ timeout: 180000 },
);
