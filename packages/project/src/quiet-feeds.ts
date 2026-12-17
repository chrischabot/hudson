import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { activeEventRules } from "./event-rules.ts";
import { feedLabel } from "./wake-voices.ts";

export interface QuietFeed {
	readonly sourceId: string;
	readonly label: string;
	readonly detail: string;
	readonly asOf: number | null;
}

export interface MutedFeed {
	readonly ruleId: string;
	readonly label: string;
	readonly reason: string;
	readonly mutedAt: number;
	readonly forMs: number | null;
}

const Quieted = Schema.Struct({
	sourceId: Schema.String,
	sender: Schema.optionalKey(Schema.String),
});
const readQuieted = Schema.decodeUnknownOption(Quieted, { onExcessProperty: "error" });

const Renewal = Schema.fromJsonString(Schema.Struct({ expiresAtMs: Schema.Finite }));
const readRenewal = Schema.decodeUnknownOption(Renewal);
const nameOf = ({ config_json, provider }: { config_json: string; provider: string }) =>
	feedLabel(config_json) ?? provider.charAt(0).toUpperCase() + provider.slice(1);

const senderName = (tx: SqliteReadSyncTx, sourceId: string, sender: string) => {
	const said = tx.get<{ name: string | null }>(
		"SELECT json_extract(payload_json,'$.facts.typed.senderName') AS name FROM ingested_events WHERE source_id=? AND json_extract(payload_json,'$.facts.actor')=? ORDER BY seq DESC LIMIT 1",
		sourceId,
		sender,
	);
	return said?.name ? `${said.name} (${sender})` : sender;
};

// invariant(mission-control-14): an agent may mute a noisy feed or one sender by itself, and the owner hears that it did, because everything they say afterwards stays quiet.
export const mutedFeeds = (tx: SqliteReadSyncTx, now: number): readonly MutedFeed[] =>
	activeEventRules(tx, now).flatMap((rule) => {
		if (rule.kind !== "mute" || rule.createdBy === "owner") return [];
		const quieted = Option.getOrUndefined(readQuieted(rule.match));
		if (!quieted) return [];
		const source = tx.get<{ provider: string; config_json: string }>(
			"SELECT provider,config_json FROM event_sources WHERE source_id=? AND state<>'removed'",
			quieted.sourceId,
		);
		return source
			? [
					{
						ruleId: rule.ruleId,
						label: quieted.sender
							? `${senderName(tx, quieted.sourceId, quieted.sender)} in ${nameOf(source)}`
							: nameOf(source),
						reason: rule.reason ?? "",
						mutedAt: rule.createdAt,
						forMs: rule.expiresAt === null ? null : rule.expiresAt - rule.createdAt,
					},
				]
			: [];
	});

// invariant(mission-control-14): a connected service that stopped delivering leaves a gap in what the owner can know, so it counts against “you’re all caught up” the same way a computer that is away does.
export const quietFeeds = (tx: SqliteReadSyncTx, now: number): readonly QuietFeed[] =>
	tx
		.all<{
			source_id: string;
			provider: string;
			config_json: string;
			state: string;
			renewal_json: string | null;
			last: number | null;
		}>(
			"SELECT s.source_id,s.provider,s.config_json,s.state,s.renewal_json,(SELECT max(received_at) FROM ingested_events e WHERE e.source_id=s.source_id) AS last FROM event_sources s WHERE s.provider<>'placed' AND s.state<>'removed' ORDER BY s.created_at,s.source_id",
		)
		.flatMap((row) => {
			const ended = Option.match(readRenewal(row.renewal_json), {
				onNone: () => false,
				onSome: ({ expiresAtMs }) => expiresAtMs <= now,
			});
			if (row.state !== "paused" && !ended) return [];
			return [
				{
					sourceId: row.source_id,
					label: nameOf(row),
					detail: row.state === "paused" ? "is paused" : "has stopped getting through",
					asOf: row.last,
				},
			];
		});
