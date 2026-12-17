import { canonicalJson } from "@hudson/protocol/canonical";
import type { Domain } from "@hudson/protocol/executive-connectors";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import type { ProjectGrantClaims } from "./home.ts";

export const observationDdl =
	"CREATE TABLE IF NOT EXISTS mission_observations(mission TEXT NOT NULL,generation INTEGER NOT NULL,domain TEXT NOT NULL,evidence TEXT NOT NULL,audience TEXT NOT NULL,summary TEXT NOT NULL,PRIMARY KEY(mission,generation,domain,evidence),FOREIGN KEY(mission,generation) REFERENCES missions(id,generation)) STRICT";
const Evidence = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_.:/-]{1,160}$/u));
const Result = Schema.Struct({
	state: Schema.Literal("ready"),
	reviewAudience: Schema.Array(Schema.String),
	records: Schema.Array(
		Schema.Struct({
			evidence: Schema.String,
			attributes: Schema.Record(
				Schema.String,
				Schema.Union([Schema.String, Schema.Boolean, Schema.Finite]),
			),
		}),
	),
});
const failures = [
	"credentials_expired",
	"verification_failed",
	"checksum_mismatch",
	"unreachable",
	"timeout",
];
export function recordObservations(
	tx: SqliteSyncTx,
	mission: string,
	generation: number,
	domain: typeof Domain.Type,
	input: unknown,
) {
	const decoded = Schema.decodeUnknownOption(Result)(input);
	if (decoded._tag === "None" || !decoded.value.reviewAudience.length) return;
	for (const record of decoded.value.records) {
		if (!Schema.is(Evidence)(record.evidence)) continue;
		const attributes = Object.fromEntries(
			Object.entries(record.attributes).filter(
				([key, v]) =>
					typeof v === "number" ||
					typeof v === "boolean" ||
					(key === "failureCode" && failures.includes(v)),
			),
		);
		tx.run(
			"INSERT INTO mission_observations VALUES(?,?,?,?,?,?) ON CONFLICT(mission,generation,domain,evidence) DO UPDATE SET summary=excluded.summary,audience=excluded.audience",
			mission,
			generation,
			domain,
			record.evidence,
			canonicalJson(decoded.value.reviewAudience),
			canonicalJson(attributes),
		);
	}
}
export function inspectObservations(
	tx: SqliteReadSyncTx,
	grant: ProjectGrantClaims,
	missions: readonly string[],
) {
	return tx
		.all<{ mission: string; domain: string; evidence: string; summary: string }>(
			"SELECT o.mission,o.domain,o.evidence,o.summary FROM mission_observations o JOIN missions m ON m.id=o.mission AND m.generation=o.generation WHERE m.current=1 AND m.id IN(SELECT value FROM json_each(?)) AND EXISTS(SELECT 1 FROM json_each(o.audience) WHERE value=?) ORDER BY o.rowid DESC LIMIT 16",
			canonicalJson(missions),
			grant.seat,
		)
		.map(({ summary, ...r }) => ({ ...r, attributes: JSON.parse(summary) }));
}
