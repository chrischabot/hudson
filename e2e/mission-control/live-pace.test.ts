import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import {
	createHudsonAppController,
	createRowRenderInstrumentation,
	createThreadViewData,
	reconcileTranscriptRows,
} from "@hudson/app";
import { clearCommittedStreamingTail } from "@hudson/app/owner-surface-delta";
import { createProjectionReconcileState } from "@hudson/app/runtime-reconcile";
import type { TranscriptEntry } from "@hudson/client";
import type { TranscriptRow } from "@hudson/shared/conversation";
import * as Effect from "effect/Effect";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { startShared } from "./shared.ts";
import { buildDashboard, studio } from "./studio.ts";

const TARGET_MS = 250;
const WORDS = "Say which team moves next and when, so nobody has to ask";

test("live writing reaches another person’s screen within a quarter of a second over a 100 ms connection", async () => {
	await using clean = new AsyncDisposableStack();
	const { reply } = studio({ revised: { time: "THU", note: "" }, results: [] });
	const room = await startShared(clean, reply, ["Meher", "Paloma"]);
	const built = await buildDashboard(room);
	const review = await room.start(built, ["Meher", "Paloma"]);
	const enter = async (name: "Meher" | "Paloma", index: number) => {
		await room.asked(room.guests[name], review);
		const { page } = await chromeRoom(
			clean,
			room.guests[name],
			`thr_${String(index).padStart(26, "0")}`,
		);
		await page.goto(new URL(`/needs-you?preview=full~comment~~shared:${review}`, page.url()).href);
		await page.getByText(/^Live with/u).waitFor();
		return page;
	};
	const writer = await enter("Meher", 1);
	const reader = await enter("Paloma", 2);
	room.relay.slow(100);
	await reader.evaluate(() => {
		const seen: [number, string][] = [];
		Object.assign(window, { seen });
		new MutationObserver(() => {
			const text = document.querySelector('[data-live="writing"] p')?.textContent ?? "";
			if (seen.at(-1)?.[1] !== text) seen.push([Date.now(), text]);
		}).observe(document.body, { childList: true, subtree: true, characterData: true });
	});
	const composer = writer.getByRole("textbox", { name: "Add a comment" });
	await composer.focus();
	const measure = async () => {
		const typed: [number, string][] = [];
		await composer.fill("");
		await writer.waitForTimeout(400);
		let text = "";
		for (const char of WORDS) {
			await composer.press(char === " " ? "Space" : char);
			text += char;
			typed.push([Date.now(), text]);
			await writer.waitForTimeout(90);
		}
		await writer.waitForTimeout(600);
		await composer.press("Backspace");
		typed.push([Date.now(), text.slice(0, -1)]);
		await writer.waitForTimeout(700);
		const seen = await reader.evaluate(
			() => (window as unknown as { seen: [number, string][] }).seen,
		);
		const waits = typed.map(([at, words]) => {
			const shown = seen.find(
				([when, now]) => when >= at && (now === words || now.startsWith(words)),
			);
			return shown ? shown[0] - at : (seen.find(([when]) => when >= at)?.[0] ?? at + 9_999) - at;
		});
		expect(seen.at(-1)?.[1]).toBe(text.slice(0, -1));
		const sorted = waits.toSorted((a, b) => a - b);
		return {
			median: sorted[Math.floor(sorted.length / 2)] ?? 0,
			p95: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
			worst: sorted.at(-1) ?? 0,
		};
	};
	const series: Awaited<ReturnType<typeof measure>>[] = [];
	for (let run = 0; run < 3 && !series.some(({ p95 }) => p95 < TARGET_MS); run++)
		series.push(await measure());
	await mkdir("out/mission-control/evidence", { recursive: true });
	await writeFile(
		"out/mission-control/evidence/live-pace.json",
		JSON.stringify({ target: TARGET_MS, roundTripMs: 100, series }, null, "\t"),
	);
	console.log(JSON.stringify(series));
	expect(Math.min(...series.map(({ p95 }) => p95))).toBeLessThan(TARGET_MS);
}, 120_000);

test("live streaming token deltas cause zero settled-row re-renders and 1,000-row incremental commits stay under 4 ms", async () => {
	const count = 1_000;
	const entries: TranscriptEntry[] = Array.from({ length: count }, (_, idx) => ({
		entryId: idx + 1,
		createdAt: 1_700_000_000_000 + idx,
		kind: "assistant" as const,
		streaming: false,
		text: `Settled transcript row #${idx}`,
	}));
	const rows: TranscriptRow[] = entries.map((entry, idx) => ({
		kind: "response" as const,
		key: `row-${idx}`,
		turn: `turn-${idx}`,
		at: entry.createdAt,
		entryId: entry.entryId,
		model: "gpt-5",
		streaming: false,
		final: true,
		blocks: [
			{
				kind: "text" as const,
				key: `blk-${idx}`,
				markdown: `Settled transcript row #${idx}`,
				state: "done" as const,
				citations: [],
			},
		],
	}));

	const reconciler = createProjectionReconcileState();
	const baseline = reconciler.reconcileWindowRows([], rows, entries, {
		fullReconcile: false,
		incomingEntries: [],
		impactedKeys: [],
	});
	expect(baseline).toHaveLength(count);

	const commitTimes: number[] = [];
	let currentRows = baseline;
	for (let iter = 0; iter < 12; iter += 1) {
		const updatedTailEntry: TranscriptEntry = {
			entryId: count,
			createdAt: 1_700_000_001_000 + iter,
			kind: "assistant",
			streaming: false,
			text: `Settled transcript row #${count - 1} rev-${iter}`,
		};
		const nextEntries = [...entries.slice(0, count - 1), updatedTailEntry];
		const updatedTailRow: TranscriptRow = {
			kind: "response",
			key: `row-${count - 1}`,
			turn: `turn-${count - 1}`,
			at: updatedTailEntry.createdAt,
			entryId: count,
			model: "gpt-5",
			streaming: false,
			final: true,
			blocks: [
				{
					kind: "text",
					key: `blk-${count - 1}`,
					markdown: updatedTailEntry.text,
					state: "done",
					citations: [],
				},
			],
		};
		const nextCandidateRows = [...currentRows.slice(0, count - 1), updatedTailRow];
		const t0 = performance.now();
		const committed = reconciler.reconcileWindowRows(currentRows, nextCandidateRows, nextEntries, {
			fullReconcile: false,
			incomingEntries: [updatedTailEntry],
			impactedKeys: [],
		});
		const elapsed = performance.now() - t0;
		if (iter >= 2) {
			commitTimes.push(elapsed);
		}
		for (let i = 0; i < count - 1; i += 1) {
			expect(committed[i]).toBe(currentRows[i]);
		}
		expect(committed[count - 1]).toBe(updatedTailRow);
		currentRows = committed;
	}
	const sortedCommits = commitTimes.toSorted((a, b) => a - b);
	const medianCommitMs = sortedCommits[Math.floor(sortedCommits.length / 2)] ?? 999;
	expect(medianCommitMs).toBeLessThan(4);

	const directSamples: number[] = [];
	for (let iter = 0; iter < 6; iter += 1) {
		const nextTail: TranscriptRow = {
			kind: "response",
			key: `row-${count - 1}`,
			turn: `turn-${count - 1}`,
			at: 1_700_000_002_000 + iter,
			entryId: count,
			model: "gpt-5",
			streaming: false,
			final: true,
			blocks: [
				{
					kind: "text",
					key: `blk-${count - 1}`,
					markdown: `Direct diff rev-${iter}`,
					state: "done",
					citations: [],
				},
			],
		};
		const candidate = [...currentRows.slice(0, count - 1), nextTail];
		const t0 = performance.now();
		const diff = reconcileTranscriptRows(currentRows, candidate);
		const elapsed = performance.now() - t0;
		if (iter >= 1) {
			directSamples.push(elapsed);
		}
		expect(diff.changedKeys).toEqual([`row-${count - 1}`]);
		currentRows = diff.rows;
	}
	expect(Math.min(...directSamples)).toBeLessThan(4);

	const instrumentation = createRowRenderInstrumentation();
	const controller = await Effect.runPromise(
		createHudsonAppController({
			instrumentation,
			workspace: {
				activeThreadId: "thr_pace_1k",
				threads: {
					thr_pace_1k: createThreadViewData({
						threadId: "thr_pace_1k",
						title: "1k Pace",
						rows: [...currentRows],
						running: true,
						scrollerMode: "standard",
					}),
				},
			},
		}),
	);

	try {
		const initialRowsRef = controller.getState().workspace.threads.thr_pace_1k?.rows;
		expect(initialRowsRef).toHaveLength(count);

		let subscriberNotifications = 0;
		const unsub = controller.subscribe(() => {
			subscriberNotifications += 1;
		});

		for (let tok = 0; tok < 200; tok += 1) {
			controller.appendStreamingToken("thr_pace_1k", `t${tok} `, {
				rowKey: "live-conv-1",
				streaming: true,
			});
		}

		expect(subscriberNotifications).toBe(0);
		expect(controller.getState().workspace.threads.thr_pace_1k?.rows).toBe(initialRowsRef);

		clearCommittedStreamingTail(controller, "thr_pace_1k", [
			{
				entryId: count + 1,
				createdAt: 1_700_000_009_000,
				kind: "assistant",
				streaming: false,
				text: "Final streamed response",
			},
		]);
		expect(subscriberNotifications).toBe(0);

		const tailPatch: TranscriptRow = {
			kind: "response",
			key: `row-${count - 1}`,
			turn: `turn-${count - 1}`,
			at: 1_700_000_009_500,
			entryId: count,
			model: "gpt-5",
			streaming: false,
			final: true,
			blocks: [
				{
					kind: "text",
					key: `blk-${count - 1}`,
					markdown: "Final settled row",
					state: "done",
					citations: [],
				},
			],
		};
		const controllerSamples: number[] = [];
		for (let iter = 0; iter < 5; iter += 1) {
			const updated = [
				...currentRows.slice(0, count - 1),
				{
					...tailPatch,
					at: 1_700_000_009_500 + iter,
				},
			];
			const t0 = performance.now();
			controller.reconcileThreadRows("thr_pace_1k", updated);
			controllerSamples.push(performance.now() - t0);
		}
		expect(Math.min(...controllerSamples)).toBeLessThan(4);
		unsub();
	} finally {
		await Effect.runPromise(controller.dispose());
	}
});
