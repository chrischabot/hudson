import * as Effect from "effect/Effect";
import type { ShellControllerRuntime } from "./controller-context.ts";

const LOCAL_PENDING = new Set(["queued", "sending", "uncertain"]);

export function reconcileQueuedInputs(runtime: ShellControllerRuntime) {
	const { state, notify, outbox, saveComposerDraft } = runtime;
	const wasRunning = new Map<string, boolean>();
	const floor = new Map<string, number>();
	const placedIn = (threadId: string) => {
		const thread = state.workspace.threads[threadId];
		const users = (thread?.rows ?? []).flatMap((row) => (row.kind === "user" ? [row] : []));
		const latest = Math.max(0, ...users.map((row) => row.entryId ?? 0));
		const placed = new Set<string>();
		for (const item of thread?.composerQueuedInputs ?? []) {
			if (!floor.has(item.requestId)) floor.set(item.requestId, latest);
			const after = floor.get(item.requestId) ?? 0;
			if (
				users.some(
					(row) =>
						row.requestId === item.requestId ||
						((row.entryId ?? 0) > after && row.text.trim() === item.text.trim()),
				)
			) {
				placed.add(item.requestId);
				floor.delete(item.requestId);
			}
		}
		return placed;
	};
	const settle = (threadId: string) =>
		Effect.gen(function* () {
			yield* Effect.sleep("750 millis");
			const thread = state.workspace.threads[threadId];
			if (!thread || thread.running || thread.composerQueuedInputs.length === 0) return;
			const pending = yield* outbox.listPending().pipe(Effect.orElseSucceed(() => []));
			const local = new Set(
				pending.filter((rec) => LOCAL_PENDING.has(rec.status)).map((rec) => rec.requestId),
			);
			const placed = placedIn(threadId);
			const current = state.workspace.threads[threadId];
			if (!current || current.running) return;
			const dropped = current.composerQueuedInputs.filter(
				(item) => !placed.has(item.requestId) && !local.has(item.requestId),
			);
			if (dropped.length === 0) return;
			const restore = current.composerDraft.trim() === "";
			const draft = restore ? dropped.map((item) => item.text).join("\n\n") : current.composerDraft;
			state.workspace = {
				...state.workspace,
				threads: {
					...state.workspace.threads,
					[threadId]: {
						...current,
						composerQueuedInputs: current.composerQueuedInputs.filter(
							(item) => !dropped.includes(item),
						),
						...(restore
							? {
									composerDraft: draft,
									composerCaret: draft.length,
									composerAttachments: dropped.flatMap((item) => item.attachments),
								}
							: {}),
					},
				},
			};
			notify();
			if (restore) yield* saveComposerDraft(threadId, draft);
		});
	return () => {
		for (const thread of Object.values(state.workspace.threads)) {
			const before = wasRunning.get(thread.threadId) === true;
			wasRunning.set(thread.threadId, thread.running);
			if (thread.composerQueuedInputs.length === 0) continue;
			if (before && !thread.running) Effect.runFork(settle(thread.threadId));
			const placed = placedIn(thread.threadId);
			if (thread.composerQueuedInputs.some((item) => placed.has(item.requestId))) {
				state.workspace = {
					...state.workspace,
					threads: {
						...state.workspace.threads,
						[thread.threadId]: {
							...thread,
							composerQueuedInputs: thread.composerQueuedInputs.filter(
								(item) => !placed.has(item.requestId),
							),
						},
					},
				};
				notify();
				return;
			}
		}
	};
}
