import {
	encodeHubBinaryFrame,
	type HubShellRecord,
	hubDirectoryLiveIntervalsMs,
	hubLimits,
} from "@hudson/protocol/hub";
import { DEFAULT_TOMBSTONE_LIFETIME_MS } from "@hudson/protocol/version";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import {
	type DurableStoragePort,
	execRun,
	fromSqlBlob,
	queryAll,
	queryOne,
	runTx,
	toSqlBlob,
	type WebSocketPort,
} from "./storage.ts";

interface DirectorySnapshotResult {
	readonly kind: "snapshot";
	readonly dirRev: number;
	readonly tombstoneFloor: number;
	readonly shells: readonly HubShellRecord[];
	readonly remainderByHost: Readonly<Record<string, number>>;
}

interface DirectoryDeltaResult {
	readonly kind: "delta";
	readonly dirRev: number;
	readonly shells: readonly HubShellRecord[];
}

type DirectorySubscribeResult = DirectorySnapshotResult | DirectoryDeltaResult;

interface DirectoryPageResult {
	readonly shells: readonly HubShellRecord[];
	readonly remaining: number;
}

interface DirectoryWatcherSummary {
	readonly count: number;
	readonly liveEvery: (typeof hubDirectoryLiveIntervalsMs)[number];
}

export interface DirectoryServiceApi {
	readonly putShells: (params: {
		readonly ownerHostId: string;
		readonly shells: readonly HubShellRecord[];
		readonly verifyPlacement?: (threadId: string, hostId: string, epoch: number) => boolean;
	}) => Effect.Effect<
		{ readonly dirRev: number; readonly applied: readonly HubShellRecord[] },
		HubError
	>;
	readonly subscribe: (params: {
		readonly since?: number;
	}) => Effect.Effect<DirectorySubscribeResult, HubError>;
	readonly pageHost: (params: {
		readonly hostId: string;
		readonly beforeSortMinute: number;
		readonly beforeThreadId: string;
		readonly limit?: number;
	}) => Effect.Effect<DirectoryPageResult, HubError>;
	readonly relayLive: (params: {
		readonly ownerHostId: string;
		readonly liveBytes: Uint8Array;
		readonly watchers: readonly {
			readonly ws: WebSocketPort;
			readonly watching: boolean;
		}[];
	}) => Effect.Effect<number, HubError>;
	readonly recordKeeperLossRev: () => Effect.Effect<number, HubError>;
	readonly purgeExpiredTombstones: () => Effect.Effect<
		{ readonly purged: number; readonly tombstoneFloor: number },
		HubError
	>;
	readonly getDirectoryRev: () => Effect.Effect<number, HubError>;
	readonly countHostShells: (hostId: string) => Effect.Effect<number, HubError>;
	readonly computeWatchers: (
		watchers: readonly { readonly watching: boolean; readonly liveEvery?: number }[],
	) => DirectoryWatcherSummary;
}

interface ShellRow extends Record<string, unknown> {
	readonly thread_id: string;
	readonly host_id: string;
	readonly rev: number;
	readonly epoch: number;
	readonly shell_class: number;
	readonly sort_minute: number;
	readonly key_epoch: number;
	readonly tkid: number;
	readonly key_wrap: unknown;
	readonly sealed: unknown;
	readonly dir_rev: number;
}

interface TombstoneRow extends Record<string, unknown> {
	readonly thread_id: string;
	readonly host_id: string;
	readonly rev: number;
	readonly epoch: number;
	readonly shell_class: number;
	readonly sort_minute: number;
	readonly key_epoch: number;
	readonly tkid: number;
	readonly key_wrap: unknown;
	readonly moved_to: string;
	readonly dir_rev: number;
}

function getDirMeta(storage: DurableStoragePort, key: string): number {
	const row = queryOne<{ value: number }>(
		storage.sql,
		`SELECT value FROM directory_meta WHERE key = ?`,
		key,
	);
	return row?.value ?? 0;
}

function setDirMeta(storage: DurableStoragePort, key: string, value: number): void {
	execRun(
		storage.sql,
		`INSERT OR REPLACE INTO directory_meta (key, value) VALUES (?, ?)`,
		key,
		value,
	);
}

function shellRowToRecord(row: ShellRow): HubShellRecord {
	return {
		thread: row.thread_id,
		host: row.host_id,
		rev: row.rev,
		epoch: row.epoch,
		class: row.shell_class,
		sortMinute: row.sort_minute,
		keyEpoch: row.key_epoch,
		tkid: row.tkid,
		keyWrap: fromSqlBlob(row.key_wrap),
		sealed: fromSqlBlob(row.sealed),
	};
}

function tombstoneRowToRecord(row: TombstoneRow): HubShellRecord {
	return {
		thread: row.thread_id,
		host: row.host_id,
		rev: row.rev,
		epoch: row.epoch,
		class: row.shell_class,
		sortMinute: row.sort_minute,
		keyEpoch: row.key_epoch,
		tkid: row.tkid,
		keyWrap: fromSqlBlob(row.key_wrap),
		sealed: new Uint8Array(0),
		movedTo: row.moved_to,
	};
}

export function makeDirectoryService(storage: DurableStoragePort): DirectoryServiceApi {
	return {
		putShells(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					let dirRev = getDirMeta(storage, "dir_rev");
					const applied: HubShellRecord[] = [];
					for (const shell of params.shells) {
						if (shell.host !== params.ownerHostId) {
							throw hubError("forbidden", 403, "DIR_PUT host does not match authenticated owner");
						}
						if (
							params.verifyPlacement &&
							!params.verifyPlacement(shell.thread, shell.host, shell.epoch)
						) {
							throw hubError("fenced", 409, "DIR_PUT placement epoch fenced", {
								thread: shell.thread,
							});
						}
						const existingShell = queryOne<{ epoch: number; rev: number }>(
							storage.sql,
							`SELECT epoch, rev FROM directory_shells WHERE thread_id = ?`,
							shell.thread,
						);
						const existingTombstone = queryOne<{ epoch: number; rev: number }>(
							storage.sql,
							`SELECT epoch, rev FROM directory_tombstones WHERE thread_id = ?`,
							shell.thread,
						);
						const current = existingShell ?? existingTombstone;
						if (
							current &&
							(shell.epoch < current.epoch ||
								(shell.epoch === current.epoch && shell.rev <= current.rev))
						) {
							continue;
						}
						dirRev += 1;
						if (shell.sealed.byteLength === 0 && shell.movedTo !== undefined) {
							execRun(
								storage.sql,
								`DELETE FROM directory_shells WHERE thread_id = ?`,
								shell.thread,
							);
							execRun(
								storage.sql,
								`INSERT OR REPLACE INTO directory_tombstones (
									thread_id, host_id, rev, epoch, shell_class, sort_minute,
									key_epoch, tkid, key_wrap, moved_to, dir_rev, tombstoned_at
								) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
								shell.thread,
								shell.host,
								shell.rev,
								shell.epoch,
								shell.class,
								shell.sortMinute,
								shell.keyEpoch,
								shell.tkid,
								toSqlBlob(shell.keyWrap),
								shell.movedTo,
								dirRev,
								nowMs,
							);
						} else {
							execRun(
								storage.sql,
								`DELETE FROM directory_tombstones WHERE thread_id = ?`,
								shell.thread,
							);
							execRun(
								storage.sql,
								`INSERT OR REPLACE INTO directory_shells (
									thread_id, host_id, rev, epoch, shell_class, sort_minute,
									key_epoch, tkid, key_wrap, sealed, dir_rev, updated_at
								) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
								shell.thread,
								shell.host,
								shell.rev,
								shell.epoch,
								shell.class,
								shell.sortMinute,
								shell.keyEpoch,
								shell.tkid,
								toSqlBlob(shell.keyWrap),
								toSqlBlob(shell.sealed),
								dirRev,
								nowMs,
							);
						}
						applied.push(shell);
					}
					if (applied.length > 0) {
						setDirMeta(storage, "dir_rev", dirRev);
					}
					return { dirRev, applied };
				});
			});
		},

		subscribe(params) {
			return runTx(storage, () => {
				const dirRev = getDirMeta(storage, "dir_rev");
				const floor = getDirMeta(storage, "tombstone_floor");
				const keeperLossRev = getDirMeta(storage, "keeper_loss_rev");
				const canDelta =
					params.since !== undefined &&
					params.since >= floor &&
					params.since <= dirRev &&
					keeperLossRev <= params.since;
				if (canDelta && params.since !== undefined) {
					const shellRows = queryAll<ShellRow>(
						storage.sql,
						`SELECT * FROM directory_shells WHERE dir_rev > ? ORDER BY dir_rev ASC`,
						params.since,
					);
					const tombRows = queryAll<TombstoneRow>(
						storage.sql,
						`SELECT * FROM directory_tombstones WHERE dir_rev > ? ORDER BY dir_rev ASC`,
						params.since,
					);
					return {
						kind: "delta" as const,
						dirRev,
						shells: [...shellRows.map(shellRowToRecord), ...tombRows.map(tombstoneRowToRecord)],
					};
				}
				const hosts = queryAll<{ host_id: string }>(
					storage.sql,
					`SELECT DISTINCT host_id FROM directory_shells ORDER BY host_id ASC`,
				);
				const shells: HubShellRecord[] = [];
				const remainderByHost: Record<string, number> = {};
				const cap = hubLimits.maxDirectoryBatch;
				for (const { host_id: hostId } of hosts) {
					const allHostShells = queryAll<ShellRow>(
						storage.sql,
						`SELECT * FROM directory_shells
						 WHERE host_id = ?
						 ORDER BY sort_minute DESC, thread_id DESC`,
						hostId,
					);
					const page = allHostShells.slice(0, cap);
					for (const row of page) {
						shells.push(shellRowToRecord(row));
					}
					remainderByHost[hostId] = Math.max(0, allHostShells.length - page.length);
				}
				return {
					kind: "snapshot" as const,
					dirRev,
					tombstoneFloor: floor,
					shells,
					remainderByHost,
				};
			});
		},

		pageHost(params) {
			return runTx(storage, () => {
				const limit = Math.max(
					1,
					Math.min(params.limit ?? hubLimits.maxDirectoryBatch, hubLimits.maxDirectoryBatch),
				);
				const rows = queryAll<ShellRow>(
					storage.sql,
					`SELECT * FROM directory_shells
					 WHERE host_id = ?
					   AND (sort_minute < ? OR (sort_minute = ? AND thread_id < ?))
					 ORDER BY sort_minute DESC, thread_id DESC`,
					params.hostId,
					params.beforeSortMinute,
					params.beforeSortMinute,
					params.beforeThreadId,
				);
				const page = rows.slice(0, limit).map(shellRowToRecord);
				return {
					shells: page,
					remaining: Math.max(0, rows.length - page.length),
				};
			});
		},

		relayLive(params) {
			return Effect.sync(() => {
				if (!params.ownerHostId) {
					throw hubError("forbidden", 403, "DIR_LIVE requires authenticated host");
				}
				const frame = encodeHubBinaryFrame({ kind: "DIR_LIVE", live: params.liveBytes });
				let delivered = 0;
				for (const watcher of params.watchers) {
					if (!watcher.watching) continue;
					try {
						watcher.ws.send(frame);
						delivered++;
					} catch {}
				}
				return delivered;
			});
		},

		recordKeeperLossRev() {
			return runTx(storage, () => {
				const nextRev = getDirMeta(storage, "dir_rev") + 1;
				setDirMeta(storage, "dir_rev", nextRev);
				setDirMeta(storage, "keeper_loss_rev", nextRev);
				return nextRev;
			});
		},

		purgeExpiredTombstones() {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const cutoff = nowMs - DEFAULT_TOMBSTONE_LIFETIME_MS;
				return yield* runTx(storage, () => {
					const expired = queryAll<{ thread_id: string; dir_rev: number }>(
						storage.sql,
						`SELECT thread_id, dir_rev FROM directory_tombstones WHERE tombstoned_at <= ?`,
						cutoff,
					);
					if (expired.length === 0) {
						return { purged: 0, tombstoneFloor: getDirMeta(storage, "tombstone_floor") };
					}
					let maxRev = getDirMeta(storage, "tombstone_floor");
					for (const row of expired) {
						if (row.dir_rev > maxRev) maxRev = row.dir_rev;
					}
					const purged = execRun(
						storage.sql,
						`DELETE FROM directory_tombstones WHERE tombstoned_at <= ?`,
						cutoff,
					);
					setDirMeta(storage, "tombstone_floor", maxRev);
					return { purged, tombstoneFloor: maxRev };
				});
			});
		},

		getDirectoryRev() {
			return runTx(storage, () => getDirMeta(storage, "dir_rev"));
		},

		countHostShells(hostId) {
			return runTx(storage, () => {
				const row = queryOne<{ count: number }>(
					storage.sql,
					`SELECT COUNT(*) AS count FROM directory_shells WHERE host_id = ?`,
					hostId,
				);
				return row?.count ?? 0;
			});
		},

		computeWatchers(watchers) {
			let count = 0;
			let fastest: (typeof hubDirectoryLiveIntervalsMs)[number] = hubDirectoryLiveIntervalsMs[1];
			for (const w of watchers) {
				if (!w.watching) continue;
				count++;
				if (w.liveEvery === hubDirectoryLiveIntervalsMs[0]) {
					fastest = hubDirectoryLiveIntervalsMs[0];
				}
			}
			return { count, liveEvery: fastest };
		},
	};
}
