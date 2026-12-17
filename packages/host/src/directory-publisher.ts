import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { type DirectoryThreadSummary, sealDirectoryShell } from "@hudson/protocol/directory-seal";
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

const shellClass = (row: PublishableThread) => (row.kind === "chief" ? 2 : row.pinned ? 1 : 0);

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

		const publishOne = (
			row: PublishableThread,
			keyEpoch: number,
			digest: string,
			recipients: Parameters<typeof sealDirectoryShell>[3],
		) =>
			Effect.gen(function* () {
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
				const rev = row.published_rev + 1;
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
				yield* deps.peer.putShells([shell]);
				yield* deps.store.write((tx) =>
					tx.run(
						"UPDATE threads SET published_rev = ? WHERE thread_id = ? AND published_rev < ?",
						rev,
						row.thread_id,
						rev,
					),
				);
				published.set(row.thread_id, digest);
			});

		const sync: DirectoryPublisherService["sync"] = lock.withPermit(
			Effect.gen(function* () {
				const { keyEpoch, recipients } = yield* deps.peer.directoryRecipients;
				if (recipients.length === 0) return;
				const rows = yield* deps.store.read((tx) =>
					tx.all<PublishableThread>(
						`SELECT thread_id, project_id, kind, lifecycle, title, pinned, placement_epoch,
						        published_rev, created_ms, updated_ms
						 FROM threads
						 WHERE placement_state = 'here' AND lifecycle != 'creating' AND host_id = ?`,
						deps.hostId,
					),
				);
				const audience = recipients
					.map((r) => r.principalId)
					.sort()
					.join(",");
				for (const row of rows) {
					const digest = sha256Hex(
						canonicalJson({
							keyEpoch,
							audience,
							title: row.title,
							kind: row.kind,
							lifecycle: row.lifecycle,
							projectId: row.project_id,
							pinned: row.pinned,
							epoch: row.placement_epoch,
							updatedMinute: Math.floor(row.updated_ms / 60_000),
						}),
					);
					if (published.get(row.thread_id) === digest) continue;
					yield* publishOne(row, keyEpoch, digest, recipients).pipe(
						Effect.catch((error) =>
							Effect.logWarning(
								`Directory shell for ${row.thread_id} was not published: ${error.message}`,
							),
						),
					);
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
