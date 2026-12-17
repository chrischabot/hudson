import { type DirectoryKeyOpener, openDirectoryShell } from "@hudson/protocol/directory-seal";
import type { HubShellRecord } from "@hudson/protocol/hub";
import type { ThreadSummary } from "@hudson/shared/conversation";
import { threadSummaryFromHostRow } from "@hudson/shared/thread-summary";
import * as Effect from "effect/Effect";

export interface HubDirectoryDevice {
	readonly account: string;
	readonly principalId: string;
	readonly kxPrivateKey: Uint8Array | DirectoryKeyOpener;
}

export interface HubDirectoryListing {
	readonly threads: readonly ThreadSummary[];
	readonly unreadable: readonly string[];
	readonly moved: readonly { readonly threadId: string; readonly movedTo: string }[];
}

export function threadsFromHubShells(
	device: HubDirectoryDevice,
	shells: readonly HubShellRecord[],
): Effect.Effect<HubDirectoryListing> {
	return Effect.gen(function* () {
		const threads: ThreadSummary[] = [];
		const unreadable: string[] = [];
		const moved: { threadId: string; movedTo: string }[] = [];
		for (const shell of shells) {
			if (shell.movedTo !== undefined) {
				moved.push({ threadId: shell.thread, movedTo: shell.movedTo });
				continue;
			}
			const opened = yield* openDirectoryShell({
				account: device.account,
				shell,
				principalId: device.principalId,
				kxPrivateKey: device.kxPrivateKey,
			}).pipe(Effect.option);
			if (opened._tag === "None") {
				unreadable.push(shell.thread);
				continue;
			}
			const summary = opened.value;
			if (summary.lifecycle === "deleted" || summary.lifecycle === "erasing") continue;
			const thread = threadSummaryFromHostRow(
				{
					thread_id: summary.threadId,
					host_id: shell.host,
					summary_rev: shell.rev,
					title: summary.title,
					title_source: summary.title.length > 0 ? "user" : "none",
					kind: summary.kind,
					lifecycle: summary.lifecycle,
					placement_state: "here",
					placement_epoch: shell.epoch,
					pinned: summary.pinned ? 1 : 0,
					created_ms: summary.createdMs,
					updated_ms: summary.updatedMs,
				},
				shell.host,
			);
			if (thread) threads.push(thread);
		}
		threads.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
		return { threads, unreadable, moved };
	});
}
