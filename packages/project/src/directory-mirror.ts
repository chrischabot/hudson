import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import type { DirectoryUpdate } from "./bus.ts";
import { buildBoundedPhoneShell, type PhoneProjectShell } from "./projection.ts";

// invariant(AD-26/Outbox): the account directory mirrors each project's own record; a snapshot from an older home epoch, or an older source sequence in the same epoch, leaves the row unchanged.
export function mirrorProjectDirectorySync(
	tx: SqliteSyncTx,
	update: DirectoryUpdate,
	nowMs: number,
): void {
	const row = tx.get<{
		readonly home_epoch: number;
		readonly source_seq: number;
		readonly shell_revision: number;
		readonly rich_revision: number;
		readonly shell_json: string;
		readonly deleted_at: number | null;
		readonly recovery_until: number | null;
	}>("SELECT * FROM account_directory WHERE project_id = ?", update.projectId);
	if (
		row &&
		(row.home_epoch > update.homeEpoch ||
			(row.home_epoch === update.homeEpoch && row.source_seq >= update.sourceSeq))
	)
		return;
	const prior = row ? (JSON.parse(row.shell_json) as PhoneProjectShell) : undefined;
	const richRevision = (row?.rich_revision ?? 0) + 1;
	const bounded = buildBoundedPhoneShell({
		id: update.projectId,
		name: update.name,
		status: update.status,
		homeHostId: update.homeHostId,
		homeEpoch: update.homeEpoch,
		sourceSeq: update.sourceSeq,
		shellRevision: (row?.shell_revision ?? 0) + 1,
		attentionCount: prior?.attentionCount ?? 0,
		headline: prior?.headline ?? update.goal,
	});
	const deleted = update.status === "deleted";
	tx.run(
		`INSERT INTO account_directory(
			project_id, name, goal, status, home_host_id, home_epoch, source_seq, shell_revision, rich_revision,
			shell_json, rich_json, dir_put_pending, dir_put_json, dir_acked_seq, deleted_at, recovery_until, updated_at
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, ?, ?, ?)
		ON CONFLICT(project_id) DO UPDATE SET name = excluded.name, goal = excluded.goal, status = excluded.status,
			home_host_id = excluded.home_host_id, home_epoch = excluded.home_epoch, source_seq = excluded.source_seq,
			shell_revision = excluded.shell_revision, rich_revision = excluded.rich_revision, shell_json = excluded.shell_json,
			rich_json = excluded.rich_json, dir_put_pending = 1, dir_put_json = excluded.dir_put_json,
			deleted_at = excluded.deleted_at, recovery_until = excluded.recovery_until, updated_at = excluded.updated_at`,
		update.projectId,
		update.name,
		update.goal,
		update.status,
		update.homeHostId,
		update.homeEpoch,
		update.sourceSeq,
		bounded.shell.shellRevision,
		richRevision,
		bounded.json,
		canonicalJson({
			projectId: update.projectId,
			name: update.name,
			goal: update.goal,
			status: update.status,
			richRevision,
		}),
		canonicalJson({
			t: "DIR_PUT",
			projectId: update.projectId,
			homeHostId: update.homeHostId,
			homeEpoch: update.homeEpoch,
			sourceSeq: update.sourceSeq,
			shell: bounded.shell,
		}),
		deleted ? (row?.deleted_at ?? nowMs) : null,
		deleted ? (row?.recovery_until ?? nowMs + 30 * 86_400_000) : null,
		nowMs,
	);
	tx.run("UPDATE account_meta SET op_seq=op_seq+1");
}
