import type { NotificationRecord } from "@hudson/client";
import type { ThreadSummary } from "@hudson/shared/conversation";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { MountedHudsonApp } from "./shell.ts";

const ATTENTION_LABELS = [
	["approvals", "approval", "approvals"],
	["questions", "question", "questions"],
	["planReviews", "plan review", "plan reviews"],
	["secrets", "secret request", "secret requests"],
	["decisions", "decision", "decisions"],
] as const;

export function attentionNotices(
	router: MountedHudsonApp["controller"]["services"]["notifications"],
) {
	const announced = new Map<string, { readonly id: string; readonly signature: string }>();
	let generation = 0;
	let seeded = false;
	return (threads: readonly ThreadSummary[]) =>
		Effect.gen(function* () {
			const createdAt = yield* Clock.currentTimeMillis;
			const resolved = (id: string): NotificationRecord => ({
				id: `${id}:resolved`,
				kind: "info",
				title: "",
				body: "",
				resolves: id,
				createdAt,
			});
			const records: NotificationRecord[] = [];
			const live = new Map<string, { readonly id: string; readonly signature: string }>();
			let waiting = 0;
			for (const thread of threads) {
				if (thread.lifecycle === "archived") continue;
				const parts = ATTENTION_LABELS.flatMap(([key, one, many]) => {
					const count = thread.attention[key];
					return count > 0 ? [`${count} ${count === 1 ? one : many}`] : [];
				});
				if (parts.length === 0) continue;
				waiting += ATTENTION_LABELS.reduce((sum, [key]) => sum + thread.attention[key], 0);
				const signature = `${parts.join()}|${thread.attention.nextInteractionId ?? ""}`;
				const previous = announced.get(thread.threadId);
				if (previous?.signature === signature) {
					live.set(thread.threadId, previous);
					continue;
				}
				const id = `attention:${thread.threadId}:${++generation}`;
				live.set(thread.threadId, { id, signature });
				if (previous) records.push(resolved(previous.id));
				records.push({
					id,
					kind: "needs_you",
					title: `${thread.title || "A thread"} needs you`,
					body: `${parts.join(", ")} waiting for you.`,
					threadId: thread.threadId,
					hostId: thread.hostId,
					createdAt,
				});
			}
			for (const [threadId, previous] of announced)
				if (!live.has(threadId)) records.push(resolved(previous.id));
			announced.clear();
			for (const [threadId, notice] of live) announced.set(threadId, notice);
			if (seeded) for (const record of records) yield* router.receive("host", record);
			else yield* router.hostSnapshot(records);
			seeded = true;
			yield* router.updateBadgeCount(waiting);
		});
}
