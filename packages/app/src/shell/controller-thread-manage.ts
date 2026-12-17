import type { SspMethodName } from "@hudson/protocol/ssp";
import { buildInteractionAnswerPacket } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import { currentElementsRoomBridge } from "../elements-state.ts";
import { RENAME_POPOVER } from "../workspace-views/thread-manage.ts";
import type { ThreadActionKind } from "../workspace-views.ts";
import type { ShellControllerRuntime } from "./controller-context.ts";
import { decodeStrictSspParams, normalizeSspDigestId, normalizeSspUlidId } from "./ssp-helpers.ts";

export const MANAGE_ACTIONS: ReadonlySet<ThreadActionKind> = new Set([
	"rename",
	"pin",
	"archive",
	"export",
	"delete",
]);

export function createThreadManage(runtime: ShellControllerRuntime) {
	const { state, notify, receipts, nextIntentId, flushOutbox, persistence, scope, history } =
		runtime;
	const setThread = (threadId: string, patch: Record<string, unknown>) => {
		const current = state.workspace.threads[threadId];
		if (current === undefined) return;
		state.workspace = {
			...state.workspace,
			threads: { ...state.workspace.threads, [threadId]: { ...current, ...patch } },
		};
		notify();
	};
	const setSummary = (threadId: string, patch: Record<string, unknown>) => {
		const summary = state.workspace.directory.threads.get(threadId);
		if (summary === undefined) return;
		const threads = new Map(state.workspace.directory.threads);
		threads.set(threadId, { ...summary, ...patch });
		state.workspace = {
			...state.workspace,
			directory: { ...state.workspace.directory, threads },
		};
		notify();
	};
	const hostOf = (threadId: string) =>
		normalizeSspDigestId(
			"host_",
			state.workspace.threads[threadId]?.hostId ??
				state.workspace.directory.threads.get(threadId)?.hostId ??
				state.workspace.settings.hostId,
		);
	const mutate = (threadId: string, method: SspMethodName, params: Record<string, unknown>) =>
		Effect.gen(function* () {
			const commit = yield* receipts.submitDurableIntent({
				clientIntentId: nextIntentId(`${method}-${threadId}`),
				hostId: hostOf(threadId),
				threadId,
				operationKind: "mutation",
				targetKey: `${method}:${threadId}`,
				payload: yield* decodeStrictSspParams(method, params),
			});
			yield* flushOutbox;
			const settled = yield* persistence.getUiReceipt(
				scope,
				commit.receipt.operationKind,
				commit.receipt.targetKey,
				commit.requestId,
			);
			return settled?.status ?? commit.receipt.status;
		});
	const refused = (threadId: string, message: string) =>
		setThread(threadId, { lastActionError: message, pendingAction: undefined });

	const renameThread = (threadId: string, title: string) =>
		Effect.gen(function* () {
			state.attachedWindow?.document
				.querySelector<HTMLElement>(`#${RENAME_POPOVER}:popover-open`)
				?.hidePopover();
			const next = title.trim().replace(/\s+/gu, " ").slice(0, 200);
			const previous = state.workspace.threads[threadId]?.title ?? "";
			if (next === "" || next === previous) return;
			setThread(threadId, { title: next, lastActionError: undefined });
			setSummary(threadId, { title: next });
			const status = yield* mutate(threadId, "thread.rename", {
				threadId: normalizeSspUlidId("thr_", threadId),
				title: next,
			});
			if (status === "rejected" || status === "failed") {
				setThread(threadId, { title: previous });
				setSummary(threadId, { title: previous });
				refused(threadId, "Hudson could not rename this thread. Try again.");
			}
		});

	const exportThread = (threadId: string) =>
		Effect.gen(function* () {
			const bridge = currentElementsRoomBridge();
			const doc = state.attachedWindow?.document;
			if (bridge === undefined || doc === undefined) {
				refused(
					threadId,
					"Export works from the Hudson room on the computer that runs this thread.",
				);
				return;
			}
			const file = yield* Effect.tryPromise(async () => {
				const response = await bridge.fetchRoom("/room/export", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ threadId }),
				});
				if (!response.ok) throw new Error(String(response.status));
				const disposition = response.headers.get("content-disposition") ?? "";
				const encoded = /filename\*=UTF-8''([^;]+)/u.exec(disposition)?.[1];
				const name = encoded
					? decodeURIComponent(encoded)
					: (/filename="([^"]+)"/u.exec(disposition)?.[1] ?? "thread.hudson-archive");
				return { name, blob: await response.blob() };
			}).pipe(Effect.option);
			if (file._tag === "None") {
				refused(threadId, "Hudson could not export this thread. Try again.");
				return;
			}
			const url = URL.createObjectURL(file.value.blob);
			const link = doc.createElement("a");
			link.href = url;
			link.download = file.value.name;
			doc.body.append(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
		});

	const manageThread = (threadId: string, kind: ThreadActionKind, confirmed: boolean) =>
		Effect.gen(function* () {
			const summary = state.workspace.directory.threads.get(threadId);
			switch (kind) {
				case "rename": {
					const doc = state.attachedWindow?.document;
					doc?.querySelector<HTMLElement>("#thread-action-menu:popover-open")?.hidePopover();
					const form = doc?.getElementById(RENAME_POPOVER);
					if (!form || form.matches(":popover-open")) return;
					form.showPopover();
					form.querySelector<HTMLInputElement>("input[name=title]")?.select();
					return;
				}
				case "pin": {
					const pinned = (summary?.pinnedAt ?? null) === null;
					setSummary(threadId, { pinnedAt: pinned ? state.workspace.nowMs : null });
					const status = yield* mutate(threadId, "thread.pin", {
						threadId: normalizeSspUlidId("thr_", threadId),
						pinned,
					});
					if (status === "rejected" || status === "failed") {
						setSummary(threadId, { pinnedAt: summary?.pinnedAt ?? null });
						refused(threadId, "Hudson could not change the pin on this thread. Try again.");
					}
					return;
				}
				case "archive":
					return yield* runtime
						.getController()
						.archiveThreads([threadId], summary?.lifecycle !== "archived");
				case "export":
					return yield* exportThread(threadId);
				case "delete": {
					if (!confirmed) {
						setThread(threadId, {
							pendingAction: { kind: "delete", label: "Delete this thread?", entryId: 0 },
						});
						return;
					}
					setThread(threadId, { pendingAction: undefined });
					const status = yield* mutate(threadId, "thread.delete", {
						threadId: normalizeSspUlidId("thr_", threadId),
					});
					if (status === "rejected" || status === "failed") {
						refused(threadId, "Hudson could not delete this thread. Try again.");
						return;
					}
					setSummary(threadId, { lifecycle: "deleted" });
					if (state.workspace.activeThreadId === threadId) {
						const next = yield* history.replace("/chief");
						runtime.syncBrowserHistory("replace", next);
						runtime.syncHistory(next);
						notify();
					}
					return;
				}
			}
		});

	const answerApproval = (
		threadId: string,
		interactionId: string,
		decision: "allow_once" | "deny",
	) =>
		Effect.gen(function* () {
			const approval = state.workspace.threads[threadId]?.approval;
			if (approval?.interactionId !== interactionId || approval.submitting) return;
			setThread(threadId, { approval: { ...approval, submitting: true, error: undefined } });
			const sent = yield* Effect.gen(function* () {
				const hostId = hostOf(threadId);
				const packet = yield* buildInteractionAnswerPacket({
					hostId,
					threadId: normalizeSspUlidId("thr_", threadId),
					interactionId: normalizeSspUlidId("int_", interactionId),
					displayedRevision: approval.revision,
					currentRevision: approval.revision,
					alreadyAnswered: false,
					resolution: decision,
				});
				const commit = yield* receipts.submitDurableIntent({
					clientIntentId: nextIntentId(`approval-${decision}-${interactionId}`),
					hostId,
					threadId,
					operationKind: "interaction.answer",
					payload: yield* decodeStrictSspParams("interaction.answer", packet.params),
				});
				yield* flushOutbox;
				const settled = yield* persistence.getUiReceipt(
					scope,
					commit.receipt.operationKind,
					commit.receipt.targetKey,
					commit.requestId,
				);
				return settled?.status ?? commit.receipt.status;
			}).pipe(Effect.option);
			const current = state.workspace.threads[threadId]?.approval;
			if (current?.interactionId !== interactionId) return;
			const status = sent._tag === "Some" ? sent.value : "failed";
			setThread(threadId, {
				approval:
					status === "rejected" || status === "failed"
						? {
								...current,
								submitting: false,
								error: "Hudson could not record your answer. Try again.",
							}
						: { ...current, submitting: true },
			});
		});

	return { renameThread, manageThread, answerApproval };
}
