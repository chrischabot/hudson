import { closeSync, constants, lstatSync, mkdirSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import {
	FORK_OFFER_TTL_MS,
	type ThreadForkPullParams,
	type ThreadForkPullResult,
	type ThreadForkToHostParams,
	type ThreadForkToHostResult,
	threadForkContracts,
} from "@hudson/protocol/ssp/thread-fork";
import { openPrivateFileSync } from "@hudson/store/fs";
import { makeIsolatedReaderService } from "@hudson/store/reader-child";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { withoutAgent } from "../mission-tools.ts";
import { contracted, type SspDeps, type SspHandlers } from "./context.ts";
import { callThreadRunner } from "./runner-call.ts";

const MAX_FORK_OFFERS = 64;
const DEFAULT_PULL_CHUNK_BYTES = 256 * 1024;
const MAX_PULL_CHUNK_BYTES = 1024 * 1024;

interface ForkPullOffer {
	readonly offerId: string;
	readonly sourceThreadId: string;
	readonly targetThreadId: string;
	readonly targetHostId: string;
	readonly snapshotDigest: string;
	readonly stagedPath: string;
	readonly stagingDir: string;
	readonly totalBytes: number;
	readonly expiresAtMs: number;
}

export interface ThreadForkOfferStore {
	readonly put: (offer: ForkPullOffer) => Effect.Effect<void>;
	readonly get: (offerId: string, nowMs: number) => Effect.Effect<ForkPullOffer | undefined>;
	readonly sweepExpired: (nowMs: number) => Effect.Effect<void>;
}

const cleanupOfferDir = (stagingDir: string): void => {
	try {
		rmSync(stagingDir, { recursive: true, force: true });
	} catch {}
};

export const makeThreadForkOfferStore = (
	exportsDir: string,
): Effect.Effect<ThreadForkOfferStore, never, Scope.Scope> =>
	Effect.gen(function* () {
		const offerScope = yield* Effect.scope;
		const offersRef = yield* Ref.make(new Map<string, ForkPullOffer>());
		yield* Effect.addFinalizer(() =>
			Ref.modify(offersRef, (current) => {
				for (const offer of current.values()) cleanupOfferDir(offer.stagingDir);
				return [undefined, new Map<string, ForkPullOffer>()] as const;
			}),
		);
		const sweepExpired = (nowMs: number): Effect.Effect<void> =>
			Ref.modify(offersRef, (current) => {
				let changed = false;
				const next = new Map(current);
				for (const [id, offer] of next) {
					if (nowMs >= offer.expiresAtMs || !offer.stagingDir.startsWith(exportsDir)) {
						next.delete(id);
						cleanupOfferDir(offer.stagingDir);
						changed = true;
					}
				}
				return [undefined, changed ? next : current] as const;
			});
		const put = (offer: ForkPullOffer): Effect.Effect<void> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				yield* sweepExpired(nowMs);
				yield* Ref.modify(offersRef, (current) => {
					const next = new Map(current);
					while (next.size >= MAX_FORK_OFFERS) {
						const oldest = next.entries().next().value as [string, ForkPullOffer] | undefined;
						if (!oldest) break;
						next.delete(oldest[0]);
						cleanupOfferDir(oldest[1].stagingDir);
					}
					next.set(offer.offerId, offer);
					return [undefined, next] as const;
				});
				const ttlMs = Math.max(1, offer.expiresAtMs - nowMs);
				yield* Effect.forkIn(
					Effect.sleep(Duration.millis(ttlMs)).pipe(
						Effect.andThen(
							Ref.modify(offersRef, (current) => {
								const existing = current.get(offer.offerId);
								if (existing !== offer) return [undefined, current] as const;
								const next = new Map(current);
								next.delete(offer.offerId);
								cleanupOfferDir(offer.stagingDir);
								return [undefined, next] as const;
							}),
						),
						Effect.ignore,
					),
					offerScope,
				);
			});
		const get = (offerId: string, nowMs: number): Effect.Effect<ForkPullOffer | undefined> =>
			Ref.modify(offersRef, (current) => {
				const offer = current.get(offerId);
				if (!offer) return [undefined, current] as const;
				if (nowMs >= offer.expiresAtMs) {
					const next = new Map(current);
					next.delete(offerId);
					cleanupOfferDir(offer.stagingDir);
					return [undefined, next] as const;
				}
				return [offer, current] as const;
			});
		return { put, get, sweepExpired };
	});

const makeLocalOfferStore = (): ThreadForkOfferStore => {
	const offersRef = Ref.makeUnsafe(new Map<string, ForkPullOffer>());
	const sweepExpired = (nowMs: number): Effect.Effect<void> =>
		Ref.modify(offersRef, (current) => {
			let changed = false;
			const next = new Map(current);
			for (const [id, offer] of next) {
				if (nowMs >= offer.expiresAtMs) {
					next.delete(id);
					cleanupOfferDir(offer.stagingDir);
					changed = true;
				}
			}
			return [undefined, changed ? next : current] as const;
		});
	return {
		sweepExpired,
		put: (offer) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				yield* sweepExpired(nowMs);
				yield* Ref.modify(offersRef, (current) => {
					const next = new Map(current);
					while (next.size >= MAX_FORK_OFFERS) {
						const oldest = next.entries().next().value as [string, ForkPullOffer] | undefined;
						if (!oldest) break;
						next.delete(oldest[0]);
						cleanupOfferDir(oldest[1].stagingDir);
					}
					next.set(offer.offerId, offer);
					return [undefined, next] as const;
				});
			}),
		get: (offerId, nowMs) =>
			Ref.modify(offersRef, (current) => {
				const offer = current.get(offerId);
				if (!offer) return [undefined, current] as const;
				if (nowMs >= offer.expiresAtMs) {
					const next = new Map(current);
					next.delete(offerId);
					cleanupOfferDir(offer.stagingDir);
					return [undefined, next] as const;
				}
				return [offer, current] as const;
			}),
	};
};

export const makeThreadForkHandlers = (
	deps: SspDeps,
	offerStore: ThreadForkOfferStore = makeLocalOfferStore(),
): SspHandlers => {
	const reader = makeIsolatedReaderService();
	const offersRoot = join(deps.layout.exportsDir, "fork-offers");

	return {
		"thread.forkToHost": contracted(
			({ params, nowMs }) =>
				Effect.gen(function* () {
					const p = params as ThreadForkToHostParams;
					const source = yield* deps.store
						.read((tx) =>
							tx.get<{
								readonly thread_id: string;
								readonly directory_path: string;
								readonly lifecycle: string;
								readonly placement_state: string;
							}>(
								"SELECT thread_id, directory_path, lifecycle, placement_state FROM threads WHERE thread_id = ?",
								p.threadId,
							),
						)
						.pipe(Effect.mapError(mapStoreErr));
					if (!source || source.lifecycle === "deleted" || source.placement_state !== "here") {
						return yield* Effect.fail(
							new HostCallError({
								code: "unknown_thread",
								message: `Thread ${p.threadId} is unavailable on this host`,
							}),
						);
					}
					const dbPath = join(source.directory_path, "thread.sqlite");
					if (!lstatSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
						return yield* Effect.fail(
							new HostCallError({
								code: "unavailable",
								message: `Thread database missing for ${p.threadId}`,
							}),
						);
					}
					const offerId = `fork_${generateDaemonUlid(nowMs)}`;
					const targetThreadId = `thr_${generateDaemonUlid(nowMs)}`;
					const stagingDir = join(offersRoot, offerId);
					mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
					const snapshot = yield* reader
						.snapshot({ databasePath: dbPath, stagedPath: join(stagingDir, "thread.sqlite") })
						.pipe(
							Effect.catch((error) =>
								Effect.sync(() => cleanupOfferDir(stagingDir)).pipe(
									Effect.andThen(
										Effect.fail(
											new HostCallError({
												code: "unavailable",
												message: `Failed snapshotting ${p.threadId} via IsolatedReader: ${error instanceof Error ? error.message : String(error)}`,
											}),
										),
									),
								),
							),
						);
					const ttlMs = Math.min(FORK_OFFER_TTL_MS, Math.max(1_000, p.ttlMs ?? FORK_OFFER_TTL_MS));
					const expiresAtMs = nowMs + ttlMs;
					yield* offerStore
						.put({
							offerId,
							sourceThreadId: p.threadId,
							targetThreadId,
							targetHostId: p.targetHostId,
							snapshotDigest: snapshot.sha256,
							stagedPath: snapshot.stagedPath,
							stagingDir,
							totalBytes: snapshot.bytes,
							expiresAtMs,
						})
						.pipe(Effect.onError(() => Effect.sync(() => cleanupOfferDir(stagingDir))));
					return {
						offerId,
						sourceThreadId: p.threadId,
						targetThreadId,
						sourceHostId: deps.identity.hostId,
						targetHostId: p.targetHostId,
						snapshotDigest: snapshot.sha256,
						bytes: snapshot.bytes,
						expiresAtMs,
						nonDestructive: true as const,
					} satisfies ThreadForkToHostResult;
				}),
			deps.store,
			threadForkContracts["thread.forkToHost"],
		),
		"thread.forkToHost.pull": contracted(
			({ params, nowMs }) =>
				Effect.gen(function* () {
					const p = params as ThreadForkPullParams;
					const offer = yield* offerStore.get(p.offerId, nowMs);
					if (!offer) {
						return yield* Effect.fail(
							new HostCallError({
								code: "not_found",
								message: `Fork offer ${p.offerId} not found or expired`,
							}),
						);
					}
					const offset = p.offset ?? 0;
					if (offset > offer.totalBytes) {
						return yield* Effect.fail(
							new HostCallError({
								code: "invalid",
								message: `Offset ${offset} exceeds snapshot size ${offer.totalBytes}`,
							}),
						);
					}
					const maxBytes = Math.min(MAX_PULL_CHUNK_BYTES, p.maxBytes ?? DEFAULT_PULL_CHUNK_BYTES);
					const toRead = Math.min(maxBytes, offer.totalBytes - offset);
					const chunk = yield* Effect.try({
						try: () => {
							const buf = Buffer.alloc(toRead);
							if (toRead > 0) {
								const fd = openPrivateFileSync(
									offer.stagedPath,
									constants.O_RDONLY,
									offer.stagingDir,
								);
								try {
									let readTotal = 0;
									while (readTotal < toRead) {
										const n = readSync(fd, buf, readTotal, toRead - readTotal, offset + readTotal);
										if (n <= 0) break;
										readTotal += n;
									}
									return buf.subarray(0, readTotal).toString("base64");
								} finally {
									closeSync(fd);
								}
							}
							return "";
						},
						catch: (error) =>
							new HostCallError({
								code: "unavailable",
								message: `Failed reading fork snapshot chunk: ${error instanceof Error ? error.message : String(error)}`,
							}),
					});
					const nextOffset = offset + Buffer.byteLength(chunk, "base64");
					return {
						offerId: offer.offerId,
						snapshotDigest: offer.snapshotDigest,
						offset,
						totalBytes: offer.totalBytes,
						eof: nextOffset >= offer.totalBytes,
						chunkBase64: chunk,
					} satisfies ThreadForkPullResult;
				}),
			deps.store,
			threadForkContracts["thread.forkToHost.pull"],
		),
	};
};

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
