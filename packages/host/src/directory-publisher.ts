import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { type DirectoryThreadSummary, sealDirectoryShell } from "@hudson/protocol/directory-seal";
import { type HubShellRecord, hubLimits } from "@hudson/protocol/hub";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { HubPeerService } from "./hub-peer.ts";
import type { HostStoreWorkerService } from "./store.ts";

interface PublishableThread extends Record<string, unknown> {
	readonly thread_id: string;
	readonly project_id: string | null;
	readonly kind: string;
	readonly lifecycle: string;
	readonly title: string;
	readonly pinned: number;
	readonly placement_state: string;
	readonly moved_to_host_id: string | null;
	readonly placement_epoch: number;
	readonly published_rev: number;
	readonly created_ms: number;
	readonly updated_ms: number;
}

export interface DirectoryPublisherService {
	readonly sync: Effect.Effect<void>;
	readonly changed: () => void;
}

const COALESCE_MS = 1_000;
const DIR_PUT_BATCH_SIZE = hubLimits.maxDirectoryBatch;

const shellClass = (row: PublishableThread) => (row.kind === "chief" ? 2 : row.pinned ? 1 : 0);

interface PreparedShell {
	readonly threadId: string;
	readonly rev: number;
	readonly digest: string;
	readonly shell: HubShellRecord;
}

export const startDirectoryPublisher = (deps: {
	readonly store: HostStoreWorkerService;
	readonly accountId: string;
	readonly hostId: string;
	readonly peer: HubPeerService;
}): Effect.Effect<DirectoryPublisherService, never, Scope.Scope> =>
	Effect.gen(function* () {
		const published = new Map<string, string>();
		const lock = Semaphore.makeUnsafe(1);
		const runFork = yield* FiberSet.makeRuntime();

		const prepareShell = (
			row: PublishableThread,
			keyEpoch: number,
			digest: string,
			recipients: Parameters<typeof sealDirectoryShell>[3],
		) =>
			Effect.gen(function* () {
				const rev = row.published_rev + 1;
				const isTombstone =
					row.lifecycle === "deleted" ||
					row.lifecycle === "erasing" ||
					row.placement_state !== "here";
				if (isTombstone) {
					const movedTo =
						row.placement_state !== "here" && row.moved_to_host_id !== null
							? row.moved_to_host_id
							: undefined;
					const shell: HubShellRecord = {
						thread: row.thread_id,
						host: deps.hostId,
						rev,
						epoch: row.placement_epoch,
						class: shellClass(row),
						sortMinute: Math.floor(row.updated_ms / 60_000),
						keyEpoch,
						tkid: 0,
						keyWrap: new Uint8Array(0),
						sealed: new Uint8Array(0),
						...(movedTo !== undefined ? { movedTo } : {}),
					};
					return { threadId: row.thread_id, rev, digest, shell } satisfies PreparedShell;
				}
				const summary: DirectoryThreadSummary = {
					threadId: row.thread_id,
					title: row.title,
					kind: row.kind,
					lifecycle: row.lifecycle,
					projectId: row.project_id,
					pinned: row.pinned === 1,
					createdMs: row.created_ms,
					updatedMs: row.updated_ms,
				};
				const shell = yield* sealDirectoryShell(
					deps.accountId,
					{
						thread: row.thread_id,
						host: deps.hostId,
						rev,
						epoch: row.placement_epoch,
						class: shellClass(row),
						sortMinute: Math.floor(row.updated_ms / 60_000),
						keyEpoch,
						tkid: 0,
					},
					summary,
					recipients,
				);
				return { threadId: row.thread_id, rev, digest, shell } satisfies PreparedShell;
			});

		const commitBatch = (items: readonly PreparedShell[]) =>
			Effect.gen(function* () {
				if (items.length === 0) return;
				yield* deps.store.write((tx) => {
					for (const item of items) {
						tx.run(
							"UPDATE threads SET published_rev = ? WHERE thread_id = ? AND published_rev < ?",
							item.rev,
							item.threadId,
							item.rev,
						);
					}
				});
				for (const item of items) {
					published.set(item.threadId, item.digest);
				}
			});

		const flushBatch = (batch: readonly PreparedShell[]) =>
			deps.peer.putShells(batch.map((item) => item.shell)).pipe(
				Effect.andThen(commitBatch(batch)),
				Effect.catch(() =>
					Effect.forEach(
						batch,
						(item) =>
							deps.peer.putShells([item.shell]).pipe(
								Effect.andThen(commitBatch([item])),
								Effect.catch((error) =>
									Effect.logWarning(
										`Directory shell for ${item.threadId} was not published: ${error.message}`,
									),
								),
							),
						{ discard: true },
					),
				),
			);

		const sync: DirectoryPublisherService["sync"] = lock.withPermit(
			Effect.gen(function* () {
				const { keyEpoch, recipients } = yield* deps.peer.directoryRecipients;
				if (recipients.length === 0) return;
				const rows = yield* deps.store.read((tx) =>
					tx.all<PublishableThread>(
						`SELECT thread_id, project_id, kind, lifecycle, title, pinned,
						        placement_state, moved_to_host_id, placement_epoch,
						        published_rev, created_ms, updated_ms
						 FROM threads
						 WHERE lifecycle != 'creating' AND host_id = ?
						   AND ((placement_state = 'here' AND lifecycle NOT IN ('erasing', 'deleted'))
						     OR published_rev > 0)`,
						deps.hostId,
					),
				);
				const audience = recipients
					.map((r) => r.principalId)
					.sort()
					.join(",");
				const pending: PreparedShell[] = [];
				for (const row of rows) {
					const digest = sha256Hex(
						canonicalJson({
							keyEpoch,
							audience,
							title: row.title,
							kind: row.kind,
							lifecycle: row.lifecycle,
							placementState: row.placement_state,
							movedToHostId: row.moved_to_host_id,
							projectId: row.project_id,
							pinned: row.pinned,
							epoch: row.placement_epoch,
							updatedMinute: Math.floor(row.updated_ms / 60_000),
						}),
					);
					if (published.get(row.thread_id) === digest) continue;
					const prepared = yield* prepareShell(row, keyEpoch, digest, recipients).pipe(
						Effect.option,
					);
					if (prepared._tag === "Some") {
						pending.push(prepared.value);
						if (pending.length >= DIR_PUT_BATCH_SIZE) {
							const chunk = pending.splice(0, DIR_PUT_BATCH_SIZE);
							yield* flushBatch(chunk);
						}
					}
				}
				if (pending.length > 0) {
					yield* flushBatch(pending);
				}
			}).pipe(
				Effect.catch((error) => Effect.logWarning(`Directory was not published: ${error.message}`)),
			),
		);

		let scheduled = false;
		const changed = () => {
			if (scheduled) return;
			scheduled = true;
			runFork(
				Effect.sleep(Duration.millis(COALESCE_MS)).pipe(
					Effect.andThen(
						Effect.sync(() => {
							scheduled = false;
						}),
					),
					Effect.andThen(sync),
				),
			);
		};
		return { sync, changed };
	});
