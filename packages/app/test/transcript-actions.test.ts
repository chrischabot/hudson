import { expect, test } from "bun:test";
import { createVolatileClientPersistence, type HostQueryCallFn } from "@hudson/client";
import { sspMethodTable } from "@hudson/protocol/ssp";
import type { TranscriptRow } from "@hudson/shared/conversation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Window as HappyWindow } from "happy-dom";
import { createLiveThreadProjection, createThreadViewData, mountHudsonApp } from "../src/index.ts";

const flush = () => new Promise((r) => setTimeout(r, 30));

test("all transcript row actions emit strict SSP packets or host queries", async () => {
	const threadId = "thr_01J9G6ACTION00000000000001";
	const hostId = "host_00000000000000000000000000000000";
	const win = new HappyWindow({ url: `https://hudson.local/t/${threadId}` });
	const doc = win.document as unknown as Document;
	const container = doc.createElement("div");
	doc.body.appendChild(container);

	const prevWin = globalThis.window;
	const prevDoc = globalThis.document;
	const prevNav = globalThis.navigator;
	const prevEvent = globalThis.Event;
	const prevCustomEvent = globalThis.CustomEvent;
	const prevHtmlElement = globalThis.HTMLElement;
	const prevMutationObserver = globalThis.MutationObserver;
	const prevResizeObserver = globalThis.ResizeObserver;
	const copied: string[] = [];
	Object.assign(globalThis, {
		window: win,
		document: doc,
		Event: win.Event,
		CustomEvent: win.CustomEvent,
		HTMLElement: win.HTMLElement,
		MutationObserver: win.MutationObserver,
		ResizeObserver:
			win.ResizeObserver ??
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		navigator: { clipboard: { writeText: async (t: string) => void copied.push(t) } },
	});

	const persistence = await Effect.runPromise(createVolatileClientPersistence());
	const scope = { accountId: "acct_g6", principalId: "prin_g6" };
	const queries: { readonly method: string; readonly params: unknown }[] = [];
	const hostQueryCall: HostQueryCallFn = (_h, method, params) => {
		queries.push({ method, params });
		return Effect.succeed({ entries: [] });
	};

	const fixtureRows: readonly TranscriptRow[] = [
		{
			kind: "earlier",
			key: "earlier:10",
			turn: null,
			at: 900,
			beforeEntryId: 10,
			hasMore: true,
			loading: false,
		},
		{ kind: "gap", key: "gap:11", turn: null, at: 950, after: 10, upTo: 11, loading: false },
		{
			kind: "user",
			key: "user:12",
			turn: "user:12",
			entryId: 12,
			at: 1000,
			anchor: true,
			status: "failed",
			delivery: "start",
			author: { kind: "owner", deviceId: "dev" },
			text: "Retry this message",
			attachments: [],
			failure: { reason: "transport", text: "Send failed", retryable: true },
			branch: { index: 1, count: 2, conversations: ["1", "2"] },
		},
		{
			kind: "notice",
			key: "cp:13",
			turn: "user:12",
			entryId: 13,
			at: 1005,
			noticeKind: "rewind",
			tone: "info",
			text: "Before edit",
			checkpointId: "chk_1",
			canRestore: true,
		},
		{
			kind: "response",
			key: "resp:14",
			turn: "user:12",
			entryId: 14,
			at: 1010,
			streaming: false,
			model: "standard",
			final: true,
			blocks: [
				{
					kind: "text",
					key: "t:14",
					markdown: "Full assistant answer",
					state: "done",
					citations: [],
				},
			],
			stop: { kind: "length", text: "Response reached limit", canContinue: true },
			suggestedReplies: ["Follow up now"],
			footer: {
				copyText: "Full assistant answer",
				sources: [],
				files: [],
				canRetry: true,
				canFork: true,
				canRewind: true,
			},
		},
	];

	const mounted = await Effect.runPromise(
		mountHudsonApp(container, {
			initialHref: `/t/${threadId}`,
			persistence,
			scope,
			rootDocument: doc,
			hostQueryCall,
			workspace: {
				activeThreadId: threadId,
				threads: {
					[threadId]: createThreadViewData({
						threadId,
						hostId,
						title: "All actions",
						rows: fixtureRows,
					}),
				},
			},
		}),
	);
	try {
		await Effect.runPromise(mounted.controller.services.hostQueries.attachHost(hostId));
		await flush();

		const clickButton = async (match: (btn: HTMLButtonElement) => boolean) => {
			const button = Array.from(container.querySelectorAll("button")).find(match);
			expect(button).toBeDefined();
			button?.click();
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
		};

		await clickButton((b) => b.getAttribute("aria-label") === "Copy answer");
		expect(copied).toEqual(["Full assistant answer"]);

		await clickButton((b) => b.getAttribute("aria-label") === "Regenerate");
		await clickButton((b) => b.textContent?.trim() === "Confirm");

		await clickButton((b) => b.getAttribute("aria-label") === "Fork");

		await clickButton((b) => b.getAttribute("aria-label") === "Rewind");
		await clickButton((b) => b.textContent?.trim() === "Confirm");

		await clickButton((b) => b.textContent?.trim() === "Continue");
		await clickButton((b) => b.textContent?.trim() === "Retry");
		await clickButton((b) => b.getAttribute("aria-label") === "Previous branch");
		await clickButton((b) => b.textContent?.trim() === "Restore checkpoint");
		await clickButton((b) => b.textContent?.trim() === "Confirm");
		await clickButton((b) => b.textContent?.trim() === "Follow up now");
		const projection = await Effect.runPromise(
			createLiveThreadProjection({
				hostId,
				threadId,
				windowSize: 2,
				initialEntries: [
					{ entryId: 1, createdAt: 100, kind: "user", text: "One" },
					{ entryId: 2, createdAt: 101, kind: "assistant", text: "Two" },
					{ entryId: 3, createdAt: 102, kind: "user", text: "Three" },
					{ entryId: 4, createdAt: 103, kind: "assistant", text: "Four" },
					{ entryId: 5, createdAt: 104, kind: "user", text: "Five" },
					{ entryId: 6, createdAt: 105, kind: "assistant", text: "Six" },
				],
			}),
		);
		await Effect.runPromise(mounted.controller.bindThreadProjection(threadId, projection));
		await flush();
		await clickButton((b) => (b.textContent ?? "").includes("Load earlier"));

		const outbox = await Effect.runPromise(persistence.listOutbox(scope));
		const targets = outbox.map((rec) => rec.receiptTargetKey);
		expect(targets.filter((t) => t === `thread.rewind:${threadId}`).length).toBe(4);
		expect(targets).toContain(`thread.fork:${threadId}`);
		expect(targets).toContain(`thread.continue:${threadId}`);
		expect(targets.filter((t) => t === `thread.submit:${threadId}`).length).toBe(2);

		const rewindPayloads = outbox
			.filter((r) => r.receiptTargetKey === `thread.rewind:${threadId}`)
			.map(
				(r) =>
					Schema.decodeUnknownSync(
						sspMethodTable["thread.rewind"].params as unknown as Schema.Decoder<unknown>,
					)(JSON.parse(r.payloadJson)) as Record<string, unknown>,
			);
		expect(rewindPayloads.some((p) => p.mode === "regenerate" && p.toEntryId === 12)).toBe(true);
		expect(
			rewindPayloads.some(
				(p) =>
					p.restoreFiles === false &&
					p.mode === undefined &&
					p.continueFromHere === undefined &&
					p.toEntryId === 12,
			),
		).toBe(true);
		expect(rewindPayloads.some((p) => p.continueFromHere === true && p.toEntryId === 12)).toBe(
			true,
		);
		expect(rewindPayloads.some((p) => p.restoreFiles === true && p.toEntryId === 12)).toBe(true);
		expect(queries.some((q) => q.method === "thread.entries")).toBe(true);
	} finally {
		await Effect.runPromise(mounted.dispose());
		Object.assign(globalThis, {
			window: prevWin,
			document: prevDoc,
			Event: prevEvent,
			CustomEvent: prevCustomEvent,
			HTMLElement: prevHtmlElement,
			MutationObserver: prevMutationObserver,
			ResizeObserver: prevResizeObserver,
			navigator: prevNav,
		});
	}
}, 20000);
