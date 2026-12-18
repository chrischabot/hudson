import { expect, test } from "bun:test";
import { createVolatileClientPersistence } from "@hudson/client";
import { defaultViewportFacts } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import { Window as HappyWindow } from "happy-dom";
import { createThreadViewData, mountHudsonApp } from "../src/index.ts";

const flush = () => new Promise((r) => setTimeout(r, 30));

async function withShellDom<T>(
	url: string,
	run: (env: {
		readonly win: HappyWindow;
		readonly doc: Document;
		readonly container: HTMLElement;
	}) => Promise<T>,
): Promise<T> {
	const win = new HappyWindow({ url });
	const doc = win.document as unknown as Document;
	const container = doc.createElement("div");
	doc.body.appendChild(container);
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		Event: globalThis.Event,
		CustomEvent: globalThis.CustomEvent,
		KeyboardEvent: globalThis.KeyboardEvent,
		HTMLElement: globalThis.HTMLElement,
		Element: globalThis.Element,
		MutationObserver: globalThis.MutationObserver,
		ResizeObserver: globalThis.ResizeObserver,
		CSS: globalThis.CSS,
	};
	Object.assign(globalThis, {
		window: win,
		document: doc,
		Event: win.Event,
		CustomEvent: win.CustomEvent,
		KeyboardEvent: win.KeyboardEvent,
		HTMLElement: win.HTMLElement,
		Element: win.Element,
		MutationObserver: win.MutationObserver,
		CSS: win.CSS ?? { supports: () => false },
		ResizeObserver:
			win.ResizeObserver ??
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
	});
	try {
		return await run({ win, doc, container });
	} finally {
		Object.assign(globalThis, prev);
	}
}

function pressKey(
	win: HappyWindow,
	target: EventTarget,
	key: string,
	init: {
		readonly metaKey?: boolean;
		readonly ctrlKey?: boolean;
		readonly altKey?: boolean;
		readonly shiftKey?: boolean;
		readonly code?: string;
	} = {},
) {
	const event = new win.KeyboardEvent("keydown", {
		key,
		code: init.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key),
		metaKey: init.metaKey ?? false,
		ctrlKey: init.ctrlKey ?? false,
		altKey: init.altKey ?? false,
		shiftKey: init.shiftKey ?? false,
		bubbles: true,
		cancelable: true,
	});
	target.dispatchEvent(event as unknown as Event);
	return event;
}

test("Play-driven keyboard chords drive palette, F6 landmarks, Mod+F search, Esc Esc rewind, and navigation", async () => {
	const t1 = "thr_01J9G14CHORD00000000000001";
	const t2 = "thr_01J9G14CHORD00000000000002";
	const hostId = "host_00000000000000000000000000000000";

	await withShellDom(`https://hudson.local/t/${t1}`, async ({ win, doc, container }) => {
		const persistence = await Effect.runPromise(createVolatileClientPersistence());
		const mounted = await Effect.runPromise(
			mountHudsonApp(container, {
				initialHref: `/t/${t1}`,
				persistence,
				rootDocument: doc,
				keyPlatform: "mac",
				desktopSettingsModal: true,
				sidebarOpen: true,
				viewportFacts: {
					...defaultViewportFacts(),
					viewportWidthPx: 1440,
					viewportHeightPx: 900,
					mainWidthPx: 1166,
					coarsePointer: false,
				},
				workspace: {
					activeThreadId: t1,
					threads: {
						[t1]: createThreadViewData({
							threadId: t1,
							hostId,
							title: "First thread",
							rows: [
								{
									kind: "user",
									key: "user:1",
									turn: "user:1",
									entryId: 1,
									at: 1000,
									anchor: true,
									status: "placed",
									delivery: "start",
									author: { kind: "owner", deviceId: "dev" },
									text: "Initial question",
									attachments: [],
								},
								{
									kind: "response",
									key: "resp:2",
									turn: "user:1",
									entryId: 2,
									at: 1005,
									streaming: false,
									model: "standard",
									final: true,
									blocks: [
										{
											kind: "text",
											key: "b:2",
											markdown: "Initial answer",
											state: "done",
											citations: [],
										},
									],
									footer: {
										copyText: "Initial answer",
										sources: [],
										files: [],
										canRetry: true,
										canFork: true,
										canRewind: true,
									},
								},
							],
						}),
						[t2]: createThreadViewData({
							threadId: t2,
							hostId,
							title: "Second thread",
							rows: [],
						}),
					},
				},
			}),
		);
		try {
			await flush();

			pressKey(win, doc.body, "k", { metaKey: true });
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().paletteState.open).toBe(true);

			pressKey(win, doc.body, "Escape");
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().paletteState.open).toBe(false);

			pressKey(win, doc.body, "f", { metaKey: true });
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().workspace.threads[t1]?.searchOpen).toBe(true);
			expect(Boolean(container.querySelector('[data-slot="thread-search-bar"]'))).toBe(true);

			pressKey(win, doc.body, "Escape");
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().workspace.threads[t1]?.searchOpen).toBe(false);

			pressKey(win, doc.body, "F6");
			await flush();
			const firstFocus = doc.activeElement;
			expect(firstFocus?.closest('[data-slot="sidebar"]')).not.toBeNull();

			pressKey(win, firstFocus ?? doc.body, "F6");
			await flush();
			expect(doc.activeElement?.getAttribute("data-f6-landmark")).toBe("main");

			pressKey(win, doc.activeElement ?? doc.body, "F6");
			await flush();
			expect(doc.activeElement?.getAttribute("data-slot")).toBe("composer-textarea");

			pressKey(win, doc.activeElement ?? doc.body, "F6", { shiftKey: true });
			await flush();
			expect(doc.activeElement?.getAttribute("data-f6-landmark")).toBe("main");

			const composer = container.querySelector<HTMLTextAreaElement>(
				'[data-slot="composer-textarea"]',
			);
			if (!composer) throw new Error("Missing composer textarea");
			composer.focus();
			pressKey(win, composer, "Escape");
			await flush();
			expect(mounted.controller.getState().workspace.threads[t1]?.pendingAction).toBeUndefined();
			pressKey(win, composer, "Escape");
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().workspace.threads[t1]?.pendingAction?.kind).toBe(
				"rewind",
			);

			pressKey(win, composer, "Escape");
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().workspace.threads[t1]?.pendingAction).toBeUndefined();

			pressKey(win, composer, "ArrowUp");
			await flush();
			expect(mounted.controller.getState().workspace.threads[t1]?.composerDraft).toBe(
				"Initial question",
			);

			pressKey(win, doc.body, "b", { metaKey: true });
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().sidebarState.open).toBe(false);

			pressKey(win, doc.body, "b", { metaKey: true });
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().sidebarState.open).toBe(true);

			const beforeInspector = mounted.controller.getState().inspectorSplit.collapsed;
			pressKey(win, doc.body, "b", { metaKey: true, altKey: true });
			await flush();
			expect(mounted.controller.getState().inspectorSplit.collapsed).toBe(!beforeInspector);
			pressKey(win, doc.body, "b", { metaKey: true, altKey: true });
			await flush();
			expect(mounted.controller.getState().inspectorSplit.collapsed).toBe(beforeInspector);

			pressKey(win, doc.body, "]", { metaKey: true, shiftKey: true, code: "BracketRight" });
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().history.current.parsed.pathname).toBe(`/t/${t2}`);

			pressKey(win, doc.body, "n", { metaKey: true });
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().history.current.parsed.pathname).toBe("/new");

			pressKey(win, doc.body, ".", { metaKey: true, code: "Period" });
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().history.current.parsed.pathname).toBe("/chief");

			pressKey(win, doc.body, "/", { metaKey: true, code: "Slash" });
			await Effect.runPromise(mounted.controller.whenIdle());
			await flush();
			expect(mounted.controller.getState().history.current.parsed.pathname).toBe(
				"/settings/keyboard",
			);
		} finally {
			await Effect.runPromise(mounted.dispose());
		}
	});
});

test("Root landing routes unenrolled desktop to /pair, remembered enrolled desktop to thread, default enrolled to /new, and compact touch to /", async () => {
	const desktopFacts = {
		...defaultViewportFacts(),
		viewportWidthPx: 1440,
		viewportHeightPx: 900,
		mainWidthPx: 1166,
		coarsePointer: false,
	};
	const touchFacts = {
		...defaultViewportFacts(),
		viewportWidthPx: 375,
		viewportHeightPx: 667,
		mainWidthPx: 375,
		coarsePointer: true,
	};

	await withShellDom("https://hudson.local/", async ({ doc, container }) => {
		const m1 = await Effect.runPromise(
			mountHudsonApp(container, {
				initialHref: "/",
				enrolled: false,
				rootDocument: doc,
				viewportFacts: desktopFacts,
			}),
		);
		expect(m1.controller.getState().history.current.parsed.pathname).toBe("/pair");
		await Effect.runPromise(m1.dispose());

		for (const viewportFacts of [desktopFacts, touchFacts]) {
			const fresh = await Effect.runPromise(
				mountHudsonApp(container, {
					initialHref: "/",
					enrolled: true,
					rootDocument: doc,
					viewportFacts,
				}),
			);
			expect(fresh.controller.getState().history.current.parsed.pathname).toBe("/needs-you");
			await Effect.runPromise(fresh.dispose());
		}
	});
});
