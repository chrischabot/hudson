import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const DIFFERENT = 24;
const readLabel = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ label: Schema.NonEmptyString })),
);

interface ShownGroup {
	readonly group_id: string;
	readonly source_id: string;
	readonly severity: number;
	readonly unseen_count: number;
	readonly latest_event_id: string | null;
	readonly subject: string;
}

export const feedLabel = (config: string | null | undefined): string | undefined =>
	Option.getOrUndefined(readLabel(config))?.label.slice(0, 80);

// invariant(mission-control-08): one conversation can hold sixty repeats and one report that matters. Every different message in it reaches the manager, the rarest first, so a repeat never hides it.
export function groupNotice(tx: SqliteReadSyncTx, group: ShownGroup, batchId: string) {
	const said = tx.all<{
		text: string;
		times: number;
		people: number;
		sender: string | null;
		named: string | null;
		build: string | null;
	}>(
		"SELECT text,count(*) AS times,count(DISTINCT sender) AS people,max(sender) AS sender,max(named) AS named,build FROM (SELECT e.seq,e.subject AS text,json_extract(e.payload_json,'$.facts.actor') AS sender,json_extract(e.payload_json,'$.facts.typed.senderName') AS named,json_extract(e.payload_json,'$.facts.typed.build') AS build FROM wake_items w JOIN ingested_events e USING(seq) WHERE w.batch_id=? AND e.group_id=?) GROUP BY text,build ORDER BY times,min(seq)",
		batchId,
		group.group_id,
	);
	const messages = said.map(({ build, named, people, sender, text, times }) => ({
		text,
		times,
		...(people > 1 ? { people } : {}),
		...(people === 1 ? { sender, ...(named === null ? {} : { senderName: named }) } : {}),
		...(build === null ? {} : { build: String(build) }),
	}));
	const from = feedLabel(
		tx.get<{ config: string }>(
			"SELECT config_json AS config FROM event_sources WHERE source_id=?",
			group.source_id,
		)?.config,
	);
	return {
		source: group.source_id,
		...(from ? { from } : {}),
		subject: group.subject,
		latest: tx.get<{ event: string; externalId: string; excerpt: string; digest: string | null }>(
			"SELECT event_id AS event,external_id AS externalId,substr(excerpt,1,160) AS excerpt,json_extract(payload_json,'$.evidenceDigest') AS digest FROM ingested_events WHERE event_id=?",
			group.latest_event_id ?? "",
		),
		count: group.unseen_count,
		severity: group.severity,
		...(messages.length > 1 || said.some(({ build, people }) => people > 0 || build !== null)
			? { messages: messages.slice(0, DIFFERENT) }
			: {}),
		...(messages.length > DIFFERENT ? { moreDifferent: messages.length - DIFFERENT } : {}),
	};
}
