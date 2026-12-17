import { createThreadViewData } from "@hudson/app";
import type { TranscriptEntry } from "@hudson/client";
import * as Effect from "effect/Effect";
import { createDesktopMessagePortPair, mountDesktopRenderer } from "../src/index.ts";

export async function openRestoreWindow(windowId: string) {
	const threadId = "thr_01ARZ3NDEKTSV4RRFFQ69G5FAW";
	const root = document.body.appendChild(document.createElement("main"));
	const ports = createDesktopMessagePortPair();
	const renderer = await Effect.runPromise(
		mountDesktopRenderer(root, {
			windowId,
			directoryPort: ports.rendererPort,
			appOptions: {
				initialHref: `/t/${threadId}`,
				workspace: {
					activeThreadId: threadId,
					threads: {
						[threadId]: createThreadViewData({ threadId, title: "Restore target", rows: [] }),
					},
				},
			},
			onRestoreCatchUp: (event) =>
				Effect.promise(async (): Promise<readonly TranscriptEntry[]> => {
					const response = await fetch(`/entries/${windowId}/${event.head}`);
					if (!response.ok) throw new Error(`Catch-up failed with HTTP ${response.status}`);
					return response.json();
				}),
		}),
	);
	const visibleRows = () =>
		Array.from(root.querySelectorAll<HTMLElement>('[data-row-kind="user"]'))
			.filter((row) => row.checkVisibility() && row.getBoundingClientRect().height > 0)
			.map((row) => row.textContent.trim());

	return {
		restore: (head: number, at: number) =>
			ports.utilityPort.postMessage({ kind: "restore", id: threadId, head, at }),
		waitForSurvivor: () =>
			new Promise<void>((resolve) => {
				const observer = new MutationObserver(check);
				function check() {
					if (visibleRows().some((row) => row.includes("Restored entry 1"))) {
						observer.disconnect();
						resolve();
					}
				}
				observer.observe(root, { childList: true, subtree: true, characterData: true });
				check();
			}),
		snapshot: async () => {
			await new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			);
			return {
				head: await Effect.runPromise(renderer.reconciledHeadForThread(threadId)),
				rows: visibleRows(),
			};
		},
		settle: () => Effect.runPromise(renderer.whenRestoreSettled()),
	};
}
