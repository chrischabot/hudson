import { Effect } from "effect";
import type { DesktopRendererHandle } from "../../apps/desktop/src/renderer.ts";
import { runW7ViewersBenchmark, summarizeTimingMs } from "../../apps/workbench/src/benchmarks.ts";
import { createThreadViewData } from "../../packages/app/src/index.ts";
import { w2History, w2Tokens } from "./dataset.ts";

export async function measureRendererWorkloads(
	renderer: DesktopRendererHandle,
	container: HTMLElement,
	presented: boolean,
) {
	const doc = container.ownerDocument;
	const win = doc.defaultView;
	if (!win) throw new Error("Missing renderer window");
	const threadId = "thr_01ARZ3NDEKTSV4RRFFQ69G5FAW";
	const controller = renderer.mounted.controller;
	controller.updateWorkspace((w) => ({
		...w,
		threads: {
			...w.threads,
			[threadId]: createThreadViewData({
				threadId,
				title: "W2 streaming",
				running: true,
				scrollerMode: "standard",
				rows: [],
			}),
		},
	}));
	await Effect.runPromise(controller.navigate(`/t/${threadId}`));
	await Effect.runPromise(controller.ingestThreadEntries(threadId, w2History));
	renderer.mounted.refresh();
	const tick = () =>
		presented
			? new Promise<void>((resolve) => win.requestAnimationFrame(() => resolve()))
			: Effect.runPromise(Effect.sleep("1 milli"));
	const rendered = async (check: () => boolean) => {
		const deadline = performance.now() + 5000;
		while (!check()) {
			if (performance.now() > deadline)
				throw new Error("Renderer did not display the committed W2 state");
			await tick();
		}
	};
	await rendered(
		() =>
			container.querySelectorAll('[data-slot="settled-row-wrapper"]').length === w2History.length,
	);
	const baseline = controller.instrumentation.totalRowViews();
	let expected = "";
	const samples: number[] = [];
	for (const delta of w2Tokens) {
		expected += delta;
		const start = performance.now();
		controller.appendStreamingToken(threadId, delta, { rowKey: "w2-live", streaming: true });
		if (presented) await tick();
		await rendered(
			() => container.querySelector('[data-row-kind="live-tail"]')?.textContent === expected,
		);
		samples.push(performance.now() - start);
	}
	const settledRowRerendersDuringStream = controller.instrumentation.totalRowViews() - baseline;
	const W2 = {
		measurementMode: presented ? "browser-raf" : "headless-dom-flush",
		settledRows: w2History.length,
		tokenLatency: summarizeTimingMs(samples),
		settledRowRerendersDuringStream,
		liveTailUpdateObserved: true,
		passed: settledRowRerendersDuringStream === 0,
	};
	const W7 = await runW7ViewersBenchmark({ rootDocument: doc, targetWindow: win });
	return { W2, W7 };
}
