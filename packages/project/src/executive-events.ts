import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import { RefusalSignal } from "./refusals.ts";
import { ingestPlacedEventsSync, type PlacedEventInput } from "./wake-engine.ts";

type RoutedEvent = PlacedEventInput & {
	readonly route?: { readonly thread: string; readonly generation: number };
};

export function ingestOnce(tx: SqliteSyncTx, { route, ...event }: RoutedEvent) {
	const prior = tx.get<{ payload_json: string }>(
		"SELECT payload_json FROM ingested_events WHERE event_id=?",
		event.eventId,
	);
	if (prior && prior.payload_json !== canonicalJson(event.payload))
		throw new RefusalSignal("idempotency_conflict");
	const [result] = ingestPlacedEventsSync(tx, [event]);
	if (!result) throw new Error("Event ingestion returned no receipt");
	if (route && !result.deduplicated)
		tx.run(
			"INSERT OR IGNORE INTO executive_offer_routes(event_id,thread,generation) VALUES(?,?,?)",
			result.eventId,
			route.thread,
			route.generation,
		);
	return result;
}
