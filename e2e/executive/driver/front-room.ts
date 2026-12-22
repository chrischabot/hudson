import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { chromium, type Locator, type Page } from "playwright";
import { killProcessGroup, trackProcessGroup, untrackProcessGroup } from "../../process-group.ts";
import type { startHost } from "./host.ts";
import { installFront, projectId } from "./mission.ts";
import { recordTrace } from "./trace.ts";
export async function chromeRoom(
	stack: AsyncDisposableStack,
	host: Awaited<ReturnType<typeof startHost>>,
	threadId: string,
	beforeOpen?: () => void,
	trustLocalCertificate = false,
	hosted?: { url: string; resolver: string },
) {
	const path = await mkdtemp(join(tmpdir(), "hudson-front-"));
	stack.defer(() => rm(path, { recursive: true, force: true }));
	const opts = { home: host.home, assets: await buildWebApp(path), threadId };
	let room: Awaited<ReturnType<typeof serveOwnerRoom>> = hosted
		? { url: hosted.url, close: () => {} }
		: await serveOwnerRoom(opts);
	stack.defer(() => room.close());
	const browser = await chromium.launch(
		hosted ? { args: [`--host-resolver-rules=${hosted.resolver}`, "--no-proxy-server"] } : {},
	);
	const browserPid =
		"process" in browser && typeof browser.process === "function"
			? (browser.process() as { readonly pid?: number } | null)?.pid
			: undefined;
	if (typeof browserPid === "number") trackProcessGroup(browserPid);
	stack.defer(async () => {
		try {
			await browser.close();
		} finally {
			if (typeof browserPid === "number") {
				try {
					killProcessGroup(browserPid, "SIGKILL");
				} catch {}
				untrackProcessGroup(browserPid);
			}
		}
	});
	const context = await browser.newContext({ ignoreHTTPSErrors: trustLocalCertificate });
	if (beforeOpen) await context.addInitScript(beforeOpen);
	const page = await context.newPage();
	traceRoomPage(page);
	const connected = page.waitForResponse(
		async (r) =>
			r.ok() &&
			((new URL(r.url()).pathname === "/room/events" && "state" in (await r.json())) ||
				(r.url().endsWith("/room/info") && !(await r.json()).executive)),
	);
	await page.goto(hosted?.url ?? room.url, { waitUntil: "domcontentloaded" });
	await connected;
	const composer = page.getByRole("textbox", { name: "Message composer" });
	return {
		page,
		composer,
		bridgePort: room.bridgePort,
		restartBridge: async () => {
			room.close();
			room = await serveOwnerRoom(opts);
			return room;
		},
		send: async (text: string) => {
			await composer.fill(text);
			await page.getByRole("button", { name: "Send message" }).click();
			if (text.startsWith("/") || /^commit all git changes/iu.test(text))
				await confirmObjective(page);
		},
	};
}
export const confirmObjective = (page: Page) =>
	page
		.getByRole("region", { name: "Confirm request" })
		.getByRole("button", { name: "Confirm", exact: true })
		.click();
export async function viewMissionBriefing(
	stack: AsyncDisposableStack,
	home: Awaited<ReturnType<typeof startHost>>,
	summary: string,
	scope = projectId,
) {
	const thread = await installFront(home, scope);
	const room = await chromeRoom(stack, home, thread);
	await room.page.goto(new URL(`/p/${scope}`, room.page.url()).href, {
		waitUntil: "domcontentloaded",
	});
	await visibleReceipt(room.page, room.page.getByText(summary, { exact: true }).first());
}
type Projection = { subjects: Map<string, string>; attempt?: string };
const projections = new WeakMap<Page, Projection>();
const digest = (value: unknown) =>
	new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
export async function visibleReceipt(page: Page, locator: Locator) {
	await locator.waitFor({ state: "visible" });
	const state = projections.get(page);
	const subject = await locator.evaluate((el) => {
		const parent = el.closest<HTMLElement>(
			"[data-receipt-subject],[data-decision-view],[data-memory-id]",
		);
		if (parent?.dataset.decisionView) return JSON.parse(parent.dataset.decisionView).id as string;
		if (parent) return parent.dataset.receiptSubject ?? parent.dataset.memoryId;
		if (el.textContent?.includes("decision link is stale"))
			return new URL(location.href).searchParams.get("decisionId");
		if (el.textContent?.includes("could not be saved"))
			return document.documentElement.dataset.attemptedDecision;
	});
	if (!subject || !state?.subjects.has(subject)) {
		// biome-ignore lint/performance/useDomNodeTextContent: Playwright locator text, not a DOM node
		const shown = (await locator.innerText()).slice(0, 100);
		throw new Error(`No Home projection for displayed subject ${subject} (${shown})`);
	}
	recordTrace("browser.receipt", {
		origin: new URL(page.url()).hostname,
		subject,
		// biome-ignore lint/performance/useDomNodeTextContent: Playwright locator text, not a DOM node
		assertion: (await locator.innerText()).trim(),
		digest: state.subjects.get(subject),
	});
}
export async function recordControlReceipt(page: Page, response: import("playwright").Response) {
	const body = await response.json();
	const request = response.request().postDataJSON();
	const ref = body.submission;
	if (
		!body.control ||
		!request?.requestId ||
		ref?.threadId !== request.thread ||
		!Number.isSafeInteger(ref.entryId) ||
		!/^[a-f0-9]{64}$/u.test(ref.submissionDigest)
	)
		throw new Error("Control has no placed owner entry.");
	const subject = `${ref.threadId}/${ref.entryId}`;
	const row = page
		.getByLabel("Request status")
		.and(page.locator(`[data-receipt-subject="${subject}"]`));
	await row.waitFor();
	if ((await row.getAttribute("data-receipt-subject")) !== subject)
		throw new Error("Displayed control receipt differs from the submitted entry.");
	recordTrace("browser.receipt", {
		origin: new URL(response.url()).hostname,
		requestId: request.requestId,
		wireDigest: digest(request),
		thread: request.thread,
		subject,
		submissionDigest: ref.submissionDigest,
		digest: digest(body),
		outcome: body.control,
	});
}
export function traceRoomPage(
	page: import("playwright").Page,
	surface: "web" | "desktop" | "mobile" = "web",
) {
	const observations: Projection = { subjects: new Map() };
	projections.set(page, observations);
	const capture = () =>
		document.addEventListener(
			"click",
			(e) => {
				const option = (e.target as Element).closest("[data-room-option]");
				const view = option?.closest<HTMLElement>("[data-decision-view]")?.dataset.decisionView;
				if (view) document.documentElement.dataset.attemptedDecision = JSON.parse(view).id;
			},
			true,
		);
	void page.addInitScript(capture);
	void page.evaluate(capture).catch(() => undefined);
	page.on("request", (req) => {
		if (req.method() !== "POST" || new URL(req.url()).pathname !== "/room/submit") return;
		const submission = req.postDataJSON();
		if (!submission?.requestId || !submission.thread) return;
		recordTrace("browser.submission", {
			origin: new URL(req.url()).hostname,
			surface,
			requestId: submission.requestId,
			thread: submission.thread,
			wireDigest: digest(submission),
			displayed: submission.decision?.displayed ?? [],
		});
	});
	const projected = (id: string, value: unknown) => {
		const projectionDigest = digest(value);
		observations.subjects.set(id, projectionDigest);
		recordTrace("browser.subject", {
			origin: new URL(page.url()).hostname,
			surface,
			subject: id,
			digest: projectionDigest,
		});
	};
	page.on("response", async (res) => {
		const path = new URL(res.url()).pathname;
		if (
			res.ok() &&
			["/room/events", "/room/project", "/room/inspect", "/room/memory", "/room/watches"].includes(
				path,
			)
		) {
			const body = await res.json().catch(() => undefined);
			const data = path === "/room/events" ? body?.state : body;
			if (data) {
				for (const row of [
					...(data.missions ?? []),
					...(data.cards ?? []),
					...(data.notices ?? []),
					...(data.answered ?? []),
					...(data.memory ?? []),
					...(data.evidence ?? []),
					...(data.hits ?? []),
					...(data.packets ?? []),
					...(path === "/room/watches"
						? data.watches.map((w: { source: string }) => ({ id: w.source, ...w }))
						: []),
				]) {
					const id = row.missionId ? `${row.missionId}/${row.generation}` : (row.id ?? row.entryId);
					if (typeof id === "string") projected(id, row);
				}
				if (path === "/room/inspect" && typeof data.text === "string") {
					const id = res.request().postDataJSON()?.id;
					if (id) projected(id, { id, projection: data });
				}
			}
		}
		if (path === "/room/submit" && res.ok()) {
			const request = res.request().postDataJSON();
			const body = await res.json().catch(() => undefined);
			if (request?.requestId && body) {
				const ref = body.submission;
				const decision = body.decision;
				const origin = new URL(res.url()).hostname;
				if (
					decision &&
					ref?.threadId === request.thread &&
					/^[0-9a-f]{64}$/u.test(ref.submissionDigest) &&
					request.decision?.displayed.some(
						(r: { id: string; version: number; digest: string }) =>
							r.id === decision.id &&
							r.version === decision.version &&
							r.digest === decision.digest,
					)
				) {
					recordTrace("browser.receipt", {
						origin,
						surface,
						requestId: request.requestId,
						thread: request.thread,
						wireDigest: digest(request),
						subject: decision.id,
						revision: decision.version,
						submissionDigest: ref.submissionDigest,
						digest: digest(body),
						outcome: body.kind,
					});
				} else if (
					ref?.threadId === request.thread &&
					Number.isSafeInteger(ref.entryId) &&
					/^[0-9a-f]{64}$/u.test(ref.submissionDigest)
				) {
					const subject = `${ref.threadId}/${ref.entryId}`;
					const row = body.control
						? page
								.getByLabel("Request status")
								.and(page.locator(`[data-receipt-subject="${subject}"]`))
						: page.locator(`[data-row-kind="user"][data-row-key="user:${ref.entryId}"]`);
					try {
						await row.waitFor({ state: "visible", timeout: 10000 });
						if (
							// biome-ignore lint/performance/useDomNodeTextContent: Playwright locator text, not a DOM node
							(await row.innerText()).includes(body.control ? "" : request.content[0].text)
						)
							recordTrace("browser.receipt", {
								origin,
								surface,
								requestId: request.requestId,
								thread: request.thread,
								wireDigest: digest(request),
								subject: `${ref.threadId}/${ref.entryId}`,
								submissionDigest: ref.submissionDigest,
								digest: digest(body),
								outcome: body.control ?? body.state,
							});
					} catch {}
				}
			}
		}
		if (
			res.ok() &&
			["/room/project", "/room/inspect", "/room/submit", "/room/events"].includes(path)
		)
			recordTrace("browser.projection", {
				surface,
				path,
				status: res.status(),
				origin: new URL(res.url()).hostname,
			});
	});
}
