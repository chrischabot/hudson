import type { SqliteReadSyncTx } from "@hudson/store/sqlite";

export type BrokerTicketPrincipal =
	| "runner"
	| "browser_operator"
	| "remote_device"
	| "host"
	| "external_team";

const PRINCIPALS: readonly string[] = [
	"runner",
	"browser_operator",
	"remote_device",
	"host",
	"external_team",
] satisfies readonly BrokerTicketPrincipal[];

export const isBrokerTicketPrincipal = (value: string): value is BrokerTicketPrincipal =>
	PRINCIPALS.includes(value);

const connected =
	"r.runner_instance_id=? AND r.state='connected' AND r.writer_epoch=t.writer_epoch AND t.placement_epoch=? AND t.placement_state='here'";
const ordinary = (thread: "t" | "p") =>
	`${thread}.kind NOT IN ('project','chief','helper') AND coalesce(${thread}.role,'') NOT IN ('ops','mission','dream','quarantined_reader','manager','project-manager','chief','chief-of-staff','reviewer','leaf','staff','assigned_staff') AND ${thread}.staff_id IS NULL AND NOT EXISTS(SELECT 1 FROM kv WHERE key='executive_fence:'||${thread}.thread_id) AND NOT EXISTS(SELECT 1 FROM host_mission_assignments a WHERE a.thread_id=${thread}.thread_id)`;

const ordinarySql = `SELECT r.writer_epoch AS writer FROM threads t JOIN runners r USING(thread_id) WHERE t.thread_id=? AND ${connected} AND ${ordinary("t")}`;
const browserOperatorSql = `SELECT r.writer_epoch AS writer FROM threads t JOIN runners r USING(thread_id) JOIN kv c ON c.key='thread_helper_child:'||t.thread_id JOIN threads p ON p.thread_id=json_extract(c.value_json,'$.parent') JOIN kv h ON h.key='thread_helper:'||p.thread_id||':'||json_extract(c.value_json,'$.name') WHERE t.thread_id=? AND ${connected} AND t.kind='helper' AND json_extract(h.value_json,'$.shape')='browser' AND json_extract(h.value_json,'$.state')<>'closed' AND ${ordinary("p")}`;
const externalTeamSql = `SELECT r.writer_epoch AS writer FROM threads t JOIN runners r USING(thread_id) WHERE t.thread_id=? AND ${connected} AND 0=1`;

// invariant(mission-control-10): the host's own helper record decides who is a browser operator. A runner never names its own principal.
export const brokerAuthoritySql = (principal: BrokerTicketPrincipal | undefined) =>
	principal === "browser_operator"
		? browserOperatorSql
		: principal === "external_team"
			? externalTeamSql
			: ordinarySql;

export interface BrokerGrant {
	readonly writer: number;
	readonly principal: BrokerTicketPrincipal;
}

export function readBrokerGrant(
	tx: SqliteReadSyncTx,
	thread: string,
	runner: string,
	epoch: number,
): BrokerGrant | undefined {
	for (const principal of ["runner", "browser_operator"] as const) {
		const row = tx.get<{ readonly writer: number }>(
			brokerAuthoritySql(principal),
			thread,
			runner,
			epoch,
		);
		if (row) return { writer: row.writer, principal };
	}
	return undefined;
}
