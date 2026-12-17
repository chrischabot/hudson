import { defaultViewportFacts } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import {
	createLiveThreadProjection,
	createRowRenderInstrumentation,
	createThreadViewData,
	mountHudsonApp,
} from "../src/index.ts";

const threadId = "rolling";
const projection = await Effect.runPromise(
	createLiveThreadProjection({ threadId, windowSize: 18 }),
);
const instrumentation = createRowRenderInstrumentation();
const thread = createThreadViewData({ threadId, title: "Code review", rows: [], running: true });
const mount = await Effect.runPromise(
	mountHudsonApp(document.querySelector("#root"), {
		initialHref: "/t/rolling",
		sidebarOpen: false,
		viewportFacts: {
			...defaultViewportFacts(),
			viewportWidthPx: innerWidth,
			viewportHeightPx: innerHeight,
			mainWidthPx: innerWidth,
		},
		threadProjections: { [threadId]: projection },
		workspace: { activeThreadId: threadId, threads: { [threadId]: thread } },
		instrumentation,
	}),
);
const frame = () => new Promise(requestAnimationFrame);
await frame();
await frame();
const viewport = document.querySelector('[data-slot="message-scroller-viewport"]');
const composer = document.querySelector('[data-slot="composer"]');
let turn = 0;
async function feedTurn() {
	const n = ++turn;
	const entryId = n * 4;
	const answer = `Change ${n}\n\n\`\`\`diff\n--- a/work.ts\n+++ b/work.ts\n@@ -1 +1 @@\n-old\n+${"x".repeat(360)}\n\`\`\``;
	await Effect.runPromise(
		projection.ingest([{ kind: "user", entryId, createdAt: entryId, text: `Review change ${n}` }]),
	);
	await frame();
	mount.controller.appendStreamingToken(threadId, answer, { rowKey: `live-${n}` });
	await frame();
	mount.controller.clearStreamingTail(threadId);
	await Effect.runPromise(
		projection.ingest([
			{
				kind: "assistant",
				entryId: entryId + 1,
				createdAt: entryId + 1,
				openerEntryId: entryId,
				text: answer,
			},
			{
				kind: "hudson.run_end",
				entryId: entryId + 2,
				createdAt: entryId + 2,
				openerEntryId: entryId,
				outcome: "answered",
				filesChanged: 1,
			},
		]),
	);
	await frame();
}
window.replay = {
	async run(count) {
		const shifts = [];
		const layout = new PerformanceObserver((list) => shifts.push(...list.getEntries()));
		layout.observe({ type: "layout-shift" });
		let mutations = 0;
		const upgraded = new WeakSet();
		const isHighlightUpgrade = ({ type, target, attributeName, addedNodes, removedNodes }) =>
			target.nodeName === "CODE" &&
			!upgraded.has(target) &&
			((type === "attributes" &&
				attributeName === "data-engine" &&
				target.getAttribute("data-engine") === "shiki") ||
				(type === "childList" &&
					[...removedNodes].every((node) => node.nodeType === Node.TEXT_NODE) &&
					[...addedNodes].every((node) => node.dataset?.slot === "code-line")));
		const swapped = new WeakMap();
		const isKeyedHighlightSwap = ({ type, target, addedNodes, removedNodes }) => {
			if (type !== "childList" || target.dataset?.slot !== "md-code-pre") return false;
			const nodes = [...addedNodes, ...removedNodes];
			if (nodes.length !== 1 || nodes[0].nodeName !== "CODE") return false;
			if (target.querySelector(":scope > code")?.getAttribute("data-engine") !== "shiki")
				return false;
			const seen = swapped.get(target) ?? 0;
			swapped.set(target, seen + 1);
			return seen < 2;
		};
		const changed = new MutationObserver((records) => {
			for (const record of records) {
				const { target } = record;
				const element = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
				if (
					!element?.closest('[data-slot="message-scroller-item"]') ||
					element.closest('[aria-label="Turn actions"]')
				)
					continue;
				if (isKeyedHighlightSwap(record)) continue;
				if (isHighlightUpgrade(record)) {
					if (record.type === "attributes") upgraded.add(target);
					continue;
				}
				mutations++;
			}
		});
		changed.observe(viewport, {
			subtree: true,
			childList: true,
			attributes: true,
			characterData: true,
		});
		const initialTop = composer.getBoundingClientRect().top;
		let displacement = 0,
			visibleDiffFrames = 0,
			handle;
		const sample = () => {
			displacement = Math.max(
				displacement,
				Math.abs(composer.getBoundingClientRect().top - initialTop),
			);
			const bounds = viewport.getBoundingClientRect();
			if (
				[...viewport.querySelectorAll('[data-slot="md-code-pre"]')].some((el) => {
					const rect = el.getBoundingClientRect();
					return (
						rect.bottom > bounds.top &&
						rect.top < bounds.bottom &&
						el.textContent.includes("@@ -1 +1 @@")
					);
				})
			)
				visibleDiffFrames++;
			handle = requestAnimationFrame(sample);
		};
		sample();
		try {
			for (let i = 0; i < count; i++) await feedTurn();
			await frame();
			shifts.push(...layout.takeRecords());
			return {
				shift: shifts.reduce((sum, entry) => sum + (entry.hadRecentInput ? 0 : entry.value), 0),
				displacement,
				visibleDiffFrames,
				mutations,
				repeatedRows: Object.entries(instrumentation.snapshotCounts())
					.filter(([key, views]) => views > (key.startsWith("resp:") ? 2 : 1))
					.map(([key]) => key),
				regenerateRows: [...viewport.querySelectorAll('[aria-label="Regenerate"]')].map(
					(button) => button.closest("[data-row-key]")?.dataset.rowKey,
				),
				evicted: !viewport.querySelector('[data-row-key="user:4"]'),
			};
		} finally {
			cancelAnimationFrame(handle);
			layout.disconnect();
			changed.disconnect();
		}
	},
	feedTurn,
	readerRow() {
		const top = viewport.getBoundingClientRect().top;
		const row = [...viewport.querySelectorAll('[data-slot="message-scroller-item"]')].find(
			(el) => el.getBoundingClientRect().bottom > top + 1,
		);
		return { key: row.dataset.rowKey, offset: row.getBoundingClientRect().top - top };
	},
	dispose: () => Effect.runPromise(mount.dispose()),
};
