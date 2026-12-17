import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SynchronizedRef from "effect/SynchronizedRef";
import {
	DENIED_MOUNT,
	decodeMount,
	type MountCacheState,
	type MountFence,
	type MountValue,
	type WorkRuntimeState,
} from "./types.ts";

interface MountCache {
	readonly liveMount: () => Effect.Effect<MountValue>;
	readonly invalidateAllMount: Effect.Effect<void>;
	readonly invalidateAssignedMount: Effect.Effect<void>;
	readonly getPrincipalGeneration: (taskGeneration: number) => number | undefined;
}

export function makeMountCache(input: {
	readonly journal: ThreadJournalService;
	readonly boundRole: string;
	readonly isAssignedRole: boolean;
	readonly state: WorkRuntimeState;
}): Effect.Effect<MountCache> {
	return Effect.gen(function* () {
		let initialGeneration: number | undefined;
		let assignedGeneration: number | undefined;
		const mountEpochRef = yield* Ref.make(0);
		const mountCacheRef = yield* SynchronizedRef.make<MountCacheState>({});
		const invalidateAllMount = Ref.update(mountEpochRef, (n) => n + 1);
		const invalidateAssignedMount = input.isAssignedRole ? invalidateAllMount : Effect.void;

		const readMountFence: Effect.Effect<MountFence | undefined> = input.journal
			.read((tx) => {
				const metaRow = tx.getMeta();
				const turn = tx.get<{
					readonly id: number;
					readonly conversation_id: number;
					readonly phase: string;
					readonly updated_ms: number;
					readonly abort_requested: number;
				}>(
					"SELECT id, conversation_id, phase, updated_ms, abort_requested FROM thread_tasks WHERE kind = 'hudson.turn' AND status = 'running' ORDER BY id DESC LIMIT 1",
				);
				const convId = turn?.conversation_id ?? metaRow.active_conversation_id;
				const context = tx.getContext(convId);
				const launchSubmission = tx.get<{
					readonly id: number;
					readonly generation: number | null;
				}>(
					"SELECT id, json_extract(payload_json, '$.data.generation') AS generation FROM thread_submissions WHERE conversation_id = ? AND json_extract(payload_json, '$.data.kind') IN ('launch', 'dispatch') ORDER BY id DESC LIMIT 1",
					convId,
				);
				const latestSubmission = tx.get<{ readonly latestId: number }>(
					"SELECT COALESCE(MAX(id), 0) AS latestId FROM thread_submissions WHERE conversation_id = ?",
					convId,
				);
				const rawGen = launchSubmission?.generation;
				const submissionGeneration =
					typeof rawGen === "number" && Number.isSafeInteger(rawGen) ? rawGen : null;
				return {
					turnId: turn?.id ?? 0,
					phase: turn?.phase ?? "",
					taskUpdatedMs: turn?.updated_ms ?? 0,
					abortRequested: turn?.abort_requested ?? 0,
					writerEpoch: metaRow.writer_epoch,
					placementEpoch: metaRow.placement_epoch,
					placementState: metaRow.placement_state,
					prefixEpoch: context?.prefix_epoch ?? 0,
					submissionId: launchSubmission?.id ?? 0,
					latestSubmissionId: latestSubmission?.latestId ?? 0,
					submissionGeneration,
				};
			})
			.pipe(Effect.orElseSucceed(() => undefined));

		const fetchMount = (submissionGeneration: number | null) =>
			Effect.gen(function* () {
				const session = input.state.session;
				if (!session) return DENIED_MOUNT;
				const mount = yield* session
					.retryDisconnectedCall("mission.tool", { tool: "principal_mount" })
					.pipe(
						Effect.map((reply) => decodeMount(reply.header.result)),
						Effect.orElseSucceed(Option.none),
					);
				if (Option.isNone(mount) || mount.value.role !== input.boundRole) return DENIED_MOUNT;
				if (input.isAssignedRole) {
					if (submissionGeneration !== null && mount.value.generation !== submissionGeneration)
						return DENIED_MOUNT;
					assignedGeneration = mount.value.generation;
					return mount.value;
				}
				initialGeneration ??= mount.value.generation;
				return initialGeneration === mount.value.generation ? mount.value : DENIED_MOUNT;
			});

		const liveMount = () =>
			Effect.gen(function* () {
				if (!input.state.session || input.state.unloading) {
					yield* invalidateAllMount;
					return DENIED_MOUNT;
				}
				return yield* SynchronizedRef.modifyEffect(mountCacheRef, (cacheState) =>
					Effect.gen(function* () {
						for (let attempt = 0; attempt < 3; attempt++) {
							const epochBefore = yield* Ref.get(mountEpochRef);
							const fence = yield* readMountFence;
							if (
								input.state.unloading ||
								!fence ||
								fence.abortRequested === 1 ||
								fence.placementState !== "active"
							) {
								return [DENIED_MOUNT, {}] as const;
							}
							const entry = cacheState.entry;
							const hit =
								fence.turnId !== 0 &&
								entry !== undefined &&
								entry.invalidationEpoch === epochBefore &&
								entry.fence.turnId === fence.turnId &&
								entry.fence.writerEpoch === fence.writerEpoch &&
								entry.fence.placementEpoch === fence.placementEpoch &&
								(!input.isAssignedRole ||
									(entry.fence.phase === fence.phase &&
										entry.fence.taskUpdatedMs === fence.taskUpdatedMs &&
										entry.fence.prefixEpoch === fence.prefixEpoch &&
										entry.fence.submissionId === fence.submissionId &&
										entry.fence.latestSubmissionId === fence.latestSubmissionId));
							if (hit) return [entry.mount, cacheState] as const;
							const mount = yield* fetchMount(fence.submissionGeneration);
							if (input.state.unloading) return [DENIED_MOUNT, {}] as const;
							const epochAfter = yield* Ref.get(mountEpochRef);
							if (epochAfter !== epochBefore) continue;
							const cacheable =
								fence.turnId !== 0 &&
								mount !== DENIED_MOUNT &&
								(!input.isAssignedRole || !mount.turnHeld);
							return [
								mount,
								cacheable ? { entry: { mount, invalidationEpoch: epochBefore, fence } } : {},
							] as const;
						}
						return [DENIED_MOUNT, {}] as const;
					}),
				);
			});

		return {
			liveMount,
			invalidateAllMount,
			invalidateAssignedMount,
			getPrincipalGeneration: (taskGeneration: number) =>
				input.boundRole === "mission" ? taskGeneration : (assignedGeneration ?? initialGeneration),
		};
	});
}
