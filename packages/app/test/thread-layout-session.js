import { defaultViewportFacts } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import {
	createRowRenderInstrumentation,
	createThreadViewData,
	mountHudsonApp,
} from "../src/index.ts";

const params = new URL(location.href).searchParams;
const count = Number(params.get("count"));
const body =
	"A settled assistant response with a working tree diff.\n\n```diff\n" +
	Array.from({ length: 8 }, (_, n) => `+ added line ${n}`).join("\n") +
	"\n```";
const row = (n) => ({
	kind: "response",
	key: `response-${n}`,
	turn: `turn-${n}`,
	at: n,
	entryId: n,
	model: "codex",
	streaming: false,
	final: true,
	blocks: [{ kind: "text", key: `b${n}`, markdown: body, state: "done", citations: [] }],
});
const rows = Array.from({ length: count }, (_, n) => row(n));
const instrumentation = createRowRenderInstrumentation();
const thread = createThreadViewData({
	threadId: "long",
	title: "Long thread",
	running: true,
	rows: [...rows],
	scrollerMode: "virtual",
});
const mount = await Effect.runPromise(
	mountHudsonApp(document.querySelector("#root"), {
		initialHref: "/t/long",
		sidebarOpen: false,
		viewportFacts: {
			...defaultViewportFacts(),
			viewportWidthPx: innerWidth,
			viewportHeightPx: innerHeight,
			mainWidthPx: innerWidth,
		},
		instrumentation,
		workspace: { threads: { long: thread } },
	}),
);
const frames = async (n = 3) => {
	for (let frame = 0; frame < n; frame++)
		await new Promise((resolve) => requestAnimationFrame(resolve));
};
await frames(12);
async function measureThreadLayout() {
	const selector = (slot) => document.querySelector(`[data-slot="${slot}"]`);
	const rect = (node) => node.getBoundingClientRect();
	const composer = selector("composer"),
		viewport = selector("message-scroller-viewport"),
		actions = document.querySelector('[aria-label="Thread actions"]');
	const trigger = selector("thread-menu-trigger");
	const docked = mount.controller.getState().layout.inspectorPlacement === "docked";
	if (!docked || mount.controller.getState().inspectorSplit.collapsed) {
		document.querySelector('button[aria-label="Session details"]').click();
		await frames();
	}
	const inspector = selector(docked ? "inspector-dock" : "drawer-popup");
	const panel = rect(inspector);
	const inspectorFits =
		panel.width > 0 &&
		panel.height > 0 &&
		panel.left >= 0 &&
		panel.right <= innerWidth + 1 &&
		panel.bottom <= innerHeight + 1 &&
		(!docked || panel.left >= rect(trigger).right - 1);
	if (!docked) {
		inspector.querySelector('[data-slot="drawer-close"]').click();
		await frames();
	}
	trigger.click();
	await frames();
	const buttons = [...actions.querySelectorAll("button")];
	const wrappedActions =
		actions.matches(":popover-open") &&
		buttons.length >= 5 &&
		new Set(buttons.map((button) => rect(button).top)).size === buttons.length;
	const actionsFit = buttons.every(
		(button) =>
			rect(button).width > 0 && rect(button).left >= 0 && rect(button).right <= innerWidth,
	);
	trigger.click();
	await frames();
	const start = rect(composer).top,
		width = innerWidth,
		height = innerHeight;
	let cls = 0,
		displacement = 0,
		mutations = 0;
	const metrics = new PerformanceObserver((entries) => {
		for (const e of entries.getEntries()) if (!e.hadRecentInput) cls += e.value;
	});
	metrics.observe({ type: "layout-shift" });
	const observers = [...viewport.querySelectorAll('[data-row-key^="response-"]')].map((el) => {
		const o = new MutationObserver((records) => (mutations += records.length));
		o.observe(el, { childList: true, subtree: true, characterData: true, attributes: true });
		return o;
	});
	const beforeSettlement = instrumentation.snapshotCounts();
	for (let n = count; n < count + 5; n++) {
		rows.push(row(n));
		mount.controller.reconcileThreadRows("long", [...rows]);
		await frames(3);
		displacement = Math.max(displacement, Math.abs(rect(composer).top - start));
	}
	const before = instrumentation.totalRowViews();
	for (let i = 0; i < 24; i++) {
		mount.controller.appendStreamingToken(
			"long",
			i % 3 === 0
				? `\n\`\`\`diff\n${"+ new code\n".repeat(12)}\`\`\`\n`
				: `${"Streamed text ".repeat(50)}\n`,
			{ rowKey: "live", streaming: true },
		);
		await frames(2);
		displacement = Math.max(displacement, Math.abs(rect(composer).top - start));
	}
	await frames();

	const streamingRenders = instrumentation.totalRowViews() - before;

	metrics.disconnect();
	for (const observer of observers) observer.disconnect();
	const renderedAgain = Object.entries(beforeSettlement)
		.filter(([key, value]) => instrumentation.getRowViewCount(key) > value)
		.map(([key]) => key);
	const result = {
		inspectorFits,
		streamingRenders,
		repeatedSettledRenders: renderedAgain.length,
		mutations,
		displacement,
		layoutShift: cls,
		fitsViewport:
			rect(composer).bottom <= height &&
			document.documentElement.scrollHeight === height &&
			document.documentElement.scrollWidth === width,
		transcriptScrollable:
			viewport.clientHeight > 0 && viewport.clientHeight < viewport.scrollHeight,
		wrappedActions,
		actionsFit,
		followedStream:
			Math.abs(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight) <= 1,
	};
	viewport.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
	await frames(2);
	viewport.scrollTop -= 120;
	await frames(3);
	const readingTop = viewport.scrollTop;
	mount.controller.appendStreamingToken("long", "Another streamed paragraph. ".repeat(120), {
		rowKey: "live",
		streaming: true,
	});
	await frames(3);
	const heldReadingPosition = Math.abs(viewport.scrollTop - readingTop) <= 1;
	const jump = [...selector("message-scroller").querySelectorAll("button")].find(
		(button) =>
			button.getAttribute("aria-label") === "Jump to latest" ||
			button.textContent === "Jump to latest",
	);
	jump?.click();
	await frames(3);
	result.readingPositionPreserved =
		heldReadingPosition &&
		!!jump &&
		Math.abs(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight) <= 1;
	document.body.dataset.layoutResult = JSON.stringify(result);
	await Effect.runPromise(mount.dispose());
}
await measureThreadLayout();
