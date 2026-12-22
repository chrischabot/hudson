import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { hostHistoryContracts } from "@hudson/protocol/ssp/host-history";
import { assertPrivateDirectorySync, syncDirectorySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { generateDaemonUlid } from "../call-support.ts";
import { sanitizeSspBoundary } from "../error-router.ts";
import { HostCallError } from "../errors.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { HostLayout } from "../layout.ts";
import type { HostRemovalService } from "../removal.ts";
import type { RunnerSupervisorService } from "../runners.ts";
import type { ChannelPublisherService } from "../session.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "../store.ts";
import { contracted, ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";

interface HostHistoryClearInput {
	readonly layout: HostLayout;
	readonly store: HostStoreWorkerService;
	readonly identity: HostIdentityRecord;
	readonly requestId: string;
	readonly clearMirrors?: boolean;
	readonly vacuum?: boolean;
	readonly runners?: Pick<RunnerSupervisorService, "fenceThread">;
	readonly removal?: Pick<HostRemovalService, "deleteThread" | "purgeExpiredTrash">;
	readonly publisher?: Pick<ChannelPublisherService, "publish">;
}

interface HostHistoryClearReceipt {
	readonly cleared: true;
	readonly scope: "history";
	readonly receiptId: string;
	readonly clearedThreads: readonly string[];
	readonly preservedHostId: string;
	readonly preservedDeviceCount: number;
	readonly clearedAtMs: number;
	readonly replayed: boolean;
}

const utf8Encoder = new TextEncoder();

function removeOwnedDirSafeSync(targetPath: string, expectedRoot: string): void {
	const rootStat = lstatSync(expectedRoot, { throwIfNoEntry: false });
	if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
	const canonicalRoot = assertPrivateDirectorySync(expectedRoot).canonicalPath;
	const resolvedTarget = resolve(targetPath);
	const prefix = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
	if (!resolvedTarget.startsWith(prefix)) return;
	const targetStat = lstatSync(resolvedTarget, { throwIfNoEntry: false });
	if (!targetStat) return;
	if (targetStat.isSymbolicLink()) {
		rmSync(resolvedTarget, { force: true });
		return;
	}
	if (targetStat.isDirectory()) {
		assertPrivateDirectorySync(resolvedTarget, canonicalRoot);
	}
	rmSync(resolvedTarget, { recursive: true, force: true });
	if (existsSync(dirname(resolvedTarget))) {
		syncDirectorySync(dirname(resolvedTarget));
	}
}

function listOwnedChildNamesSync(dirPath: string): readonly string[] {
	const st = lstatSync(dirPath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
	return readdirSync(dirPath, { withFileTypes: true }).map((e) => e.name);
}

function clearHostHistory(
	input: HostHistoryClearInput,
): Effect.Effect<HostHistoryClearReceipt, HostCallError> {
	return Effect.gen(function* () {
		const journalReqId = `history_clear:${input.requestId}`;
		const digest = hexEncode(
			sha256(
				utf8Encoder.encode(
					canonicalJson({
						scope: "history",
						clearMirrors: input.clearMirrors !== false,
					}),
				),
			),
		);

		const prior = yield* input.store
			.read((tx) =>
				tx.get<{
					readonly request_digest: string;
					readonly state: string;
					readonly receipt_json: string | null;
				}>(
					"SELECT request_digest, state, receipt_json FROM removal_journal WHERE request_id = ?",
					journalReqId,
				),
			)
			.pipe(Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })));

		if (prior) {
			if (prior.request_digest !== digest) {
				return yield* new HostCallError({
					code: "idempotency_conflict",
					message: `History clear request ${input.requestId} conflicts with prior parameters`,
				});
			}
			if (prior.state === "completed" && prior.receipt_json) {
				const parsed = JSON.parse(prior.receipt_json) as HostHistoryClearReceipt;
				return { ...parsed, replayed: true };
			}
		}

		const nowMs = yield* Clock.currentTimeMillis;
		const receiptId = `hclr_${generateDaemonUlid(nowMs)}`;

		const snapshot = yield* input.store
			.write(
				(tx, txNowMs) => {
					const threadRows = tx.all<{
						readonly thread_id: string;
						readonly placement_epoch: number;
						readonly directory_path: string;
					}>("SELECT thread_id, placement_epoch, directory_path FROM threads ORDER BY thread_id");
					const deviceCount =
						tx.get<{ readonly cnt: number }>(
							"SELECT COUNT(*) AS cnt FROM kv WHERE key >= ? AND key < ?",
							...kvPrefixBounds("device:"),
						)?.cnt ?? 0;
					const pairingCount =
						tx.get<{ readonly cnt: number }>(
							"SELECT COUNT(*) AS cnt FROM kv WHERE key >= ? AND key < ?",
							...kvPrefixBounds("pairing:"),
						)?.cnt ?? 0;
					tx.run(
						`INSERT OR IGNORE INTO removal_journal (
							removal_id, kind, target_id, request_id, request_digest, placement_epoch,
							state, trash_path, purge_after_ms, receipt_json, created_ms, updated_ms
						) VALUES (?, 'host_remove', 'history', ?, ?, NULL, 'reserved', NULL, NULL, NULL, ?, ?)`,
						receiptId,
						journalReqId,
						digest,
						txNowMs,
						txNowMs,
					);
					return {
						threadRows,
						preservedDeviceCount: deviceCount + pairingCount,
					};
				},
				{ priority: "priority", durable: true },
			)
			.pipe(Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })));

		for (const thread of snapshot.threadRows) {
			if (input.runners) {
				yield* input.runners
					.fenceThread(thread.thread_id, Number.MAX_SAFE_INTEGER)
					.pipe(Effect.ignore);
			}
			if (thread.directory_path.length > 0) {
				yield* Effect.try({
					try: () => removeOwnedDirSafeSync(thread.directory_path, input.layout.threadsDir),
					catch: (error) =>
						new HostCallError({
							code: "unavailable",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
			}
		}

		yield* Effect.try({
			try: () => {
				for (const name of listOwnedChildNamesSync(input.layout.threadsDir)) {
					removeOwnedDirSafeSync(join(input.layout.threadsDir, name), input.layout.threadsDir);
				}
				for (const name of listOwnedChildNamesSync(input.layout.trashDir)) {
					removeOwnedDirSafeSync(join(input.layout.trashDir, name), input.layout.trashDir);
				}
				for (const name of listOwnedChildNamesSync(input.layout.exportsDir)) {
					removeOwnedDirSafeSync(join(input.layout.exportsDir, name), input.layout.exportsDir);
				}
				if (input.clearMirrors !== false) {
					const mirrorsDir = join(input.layout.home, "memory-mirrors");
					if (existsSync(mirrorsDir)) {
						for (const name of listOwnedChildNamesSync(mirrorsDir)) {
							removeOwnedDirSafeSync(join(mirrorsDir, name), mirrorsDir);
						}
					}
				}
			},
			catch: (error) =>
				new HostCallError({
					code: "unavailable",
					message: error instanceof Error ? error.message : String(error),
				}),
		});

		const clearedThreads = [
			...new Set([
				...snapshot.threadRows.map((t) => t.thread_id),
				...listOwnedChildNamesSync(input.layout.threadsDir).map((name) => basename(name)),
			]),
		].sort();

		const receipt: HostHistoryClearReceipt = {
			cleared: true,
			scope: "history",
			receiptId,
			clearedThreads,
			preservedHostId: input.identity.hostId,
			preservedDeviceCount: snapshot.preservedDeviceCount,
			clearedAtMs: nowMs,
			replayed: false,
		};

		yield* input.store
			.write(
				(tx, txNowMs) => {
					tx.exec("PRAGMA secure_delete = ON");
					for (const table of [
						"deliveries",
						"runner_deadlines",
						"host_spawn_reservations",
						"change_watches",
						"placements",
						"runners",
						"migrations",
						"export_receipts",
						"threads",
					] as const) {
						tx.run(`DELETE FROM ${table}`);
					}
					for (const prefix of [
						"runner_launch:",
						"runner_heartbeat:",
						"runner_unloading:",
						"thread_wake:",
						"export_receipt:",
						"import:",
					]) {
						tx.run("DELETE FROM kv WHERE key >= ? AND key < ?", ...kvPrefixBounds(prefix));
					}
					tx.run("DELETE FROM removal_journal WHERE kind = 'thread_delete'");
					tx.run(
						`UPDATE removal_journal
						 SET state = 'completed', receipt_json = ?, updated_ms = ?
						 WHERE request_id = ?`,
						canonicalJson(receipt),
						txNowMs,
						journalReqId,
					);
				},
				{ priority: "priority", durable: true },
			)
			.pipe(Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })));

		if (input.vacuum !== false) {
			yield* Effect.try({
				try: () => {
					if (!input.store.connection.isClosed()) {
						input.store.connection.rawDatabase.exec("PRAGMA incremental_vacuum(64)");
					}
				},
				catch: () => undefined,
			}).pipe(Effect.ignore);
		}

		input.publisher?.publish(
			"host:threads",
			{
				kind: "host.history.cleared",
				receiptId: receipt.receiptId,
				clearedThreads: receipt.clearedThreads,
				clearedAtMs: receipt.clearedAtMs,
			},
			{ nowMs },
		);

		return receipt;
	});
}

export const makeHostHistoryHandlers = (deps: SspDeps): SspHandlers => ({
	"host.history.clear": ownerOnly(
		contracted(
			(call) =>
				sanitizeSspBoundary(
					clearHostHistory({
						layout: deps.layout,
						store: deps.store,
						identity: deps.identity,
						requestId: call.reqId,
						runners: deps.runners,
						removal: deps.removal,
						publisher: deps.publisher,
						...(typeof call.params.clearMirrors === "boolean"
							? { clearMirrors: call.params.clearMirrors }
							: {}),
						...(typeof call.params.vacuum === "boolean" ? { vacuum: call.params.vacuum } : {}),
					}),
					"host.history.clear",
				),
			deps.store,
			hostHistoryContracts["host.history.clear"],
		),
	),
});
