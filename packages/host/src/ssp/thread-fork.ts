import { join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { withoutAgent } from "../mission-tools.ts";
import type { SspDeps } from "./context.ts";
import { callThreadRunner } from "./runner-call.ts";

export const forkThread = (
	deps: SspDeps,
	fork: {
		readonly sourceThreadId: string;
		readonly atEntryId: unknown;
		readonly title: unknown;
		readonly workspace: unknown;
		readonly nowMs: number;
		readonly reqId: string;
		readonly threadId?: string;
		readonly launch?: Readonly<Record<string, unknown>>;
	},
) =>
	Effect.gen(function* () {
		const { identity, layout, publisher, store } = deps;
		const { launch, nowMs, reqId, sourceThreadId } = fork;
		const source = yield* store
			.read((tx) =>
				tx.get<Record<string, unknown>>(
					"SELECT t.*, k.value_json AS launch_json FROM threads t LEFT JOIN kv k ON k.key = 'runner_launch:' || t.thread_id WHERE t.thread_id = ?",
					sourceThreadId,
				),
			)
			.pipe(Effect.mapError(mapStoreErr));
		if (!source)
			return yield* new HostCallError({
				code: "unknown_thread",
				message: `Thread ${sourceThreadId} not found`,
			});
		const newThreadId = fork.threadId ?? `thr_${generateDaemonUlid(nowMs)}`;
		const newDir = join(layout.threadsDir, newThreadId);
		const forked = asRecord(
			yield* callThreadRunner(deps, sourceThreadId, "thread.fork", {
				atEntryId: fork.atEntryId,
				targetThreadId: newThreadId,
				targetDirectory: newDir,
				workspace: fork.workspace === "worktree" ? "worktree" : "shared",
				requestId: reqId,
			}),
		);
		const title =
			typeof fork.title === "string" && fork.title.length > 0
				? fork.title
				: `Fork of ${String(source.title || sourceThreadId)}`;
		// invariant(01-effect-v4-core-layers-protocol-store §CopyLive): a fork of the Chief or a project room is the owner's own ordinary thread, as the forked journal already records; copying the room's kind and role would seat a second Chief or manager.
		const room =
			["chief", "project"].includes(String(source.kind)) ||
			["chief", "chief-of-staff", "manager", "project-manager"].includes(String(source.role));
		const assigned = ["mission", "leaf", "reviewer", "assigned_staff", "ops"].includes(
			String(source.role),
		);
		const plain = room || assigned || launch !== undefined;
		yield* store
			.write((tx, txNowMs) => {
				tx.run(
					`INSERT INTO threads (
						thread_id, account_id, project_id, staff_id, kind, lifecycle, title, title_source, role,
						harness, model_id, directory_path, placement_state, placement_epoch, writer_epoch, host_id,
						moved_to_host_id, active_conversation_id, last_entry_id, pinned, pin_order_key, summary_rev,
						published_rev, interactive_score, crash_count, crash_window_start_ms, retry_after_ms, summary_json, created_ms, updated_ms
					) VALUES (?, ?, ?, NULL, ?, 'live', ?, 'user', ?, ?, ?, ?, 'here', 1, 0, ?, NULL, ?, 0, 0, NULL, 1, 0, 0, 0, NULL, NULL, '{}', ?, ?)`,
					newThreadId,
					(source.account_id as string | null) ?? null,
					room ? null : ((source.project_id as string | null) ?? null),
					plain ? "direct" : String(source.kind ?? "direct"),
					title,
					plain ? "assistant" : String(source.role ?? "assistant"),
					String(source.harness ?? "native"),
					(source.model_id as string | null) ?? null,
					newDir,
					identity.hostId,
					typeof forked.conversationId === "number" ? forked.conversationId : 1,
					txNowMs,
					txNowMs,
				);
				tx.run(
					`INSERT INTO placements (
						thread_id, account_id, host_id, placement_epoch, writer_epoch, state, migration_id,
						peer_host_id, snapshot_digest, deadline_ms, arbiter_json, updated_ms
					) VALUES (?, ?, ?, 1, 0, 'settled', NULL, NULL, NULL, NULL, '{}', ?)`,
					newThreadId,
					(source.account_id as string | null) ?? null,
					identity.hostId,
					txNowMs,
				);
				// invariant(mission-control-11): a copy of a worker's conversation belongs to the owner. It gets none of the worker's assignment, account or folder.
				const kept = typeof source.launch_json === "string" ? source.launch_json : "{}";
				const { profileId, thinkingLevel } = asRecord(JSON.parse(kept));
				if (launch !== undefined || typeof source.launch_json === "string")
					tx.run(
						"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?)",
						`runner_launch:${newThreadId}`,
						launch === undefined && !assigned
							? withoutAgent(kept)
							: canonicalJson({
									ownerCopy: true,
									...(profileId ? { profileId } : {}),
									...(thinkingLevel ? { thinkingLevel } : {}),
									...launch,
								}),
						txNowMs,
					);
			})
			.pipe(Effect.mapError(mapStoreErr));
		publisher.publish(
			"host:threads",
			{ kind: "thread.forked", sourceThreadId, threadId: newThreadId },
			{ nowMs },
		);
		return { task: String(forked.task ?? reqId), thread: newThreadId };
	});
