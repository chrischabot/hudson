import type { BpCapabilityCard } from "@hudson/protocol/bp";
import type { BrokerLedgerService } from "./ledger.ts";

type Source = { source_id: string; kind: string; cards_json: string };

export function catalogueSources(
	ledger: BrokerLedgerService,
	owners: readonly string[] | undefined,
) {
	const starting = new Map(owners?.map((name) => [`mcp/${name}`, name]));
	const ready = new Set<string>();
	let cache: BpCapabilityCard[] | undefined;
	const cards = () => {
		if (cache) return cache;
		const rows = ledger.db
			.query<Source, []>(
				"SELECT source_id, kind, cards_json FROM broker_catalogue_source ORDER BY source_id ASC",
			)
			.all();
		const all: BpCapabilityCard[] = [];
		for (const row of rows) {
			if (
				owners &&
				row.kind === "mcp" &&
				row.source_id.startsWith("mcp/") &&
				!ready.has(row.source_id)
			)
				continue;
			for (const card of JSON.parse(row.cards_json) as BpCapabilityCard[]) all.push(card);
		}
		cache = all;
		return all;
	};
	const connected = (sourceId: string) => {
		starting.delete(sourceId);
		ready.add(sourceId);
	};
	const removed = (sourceId: string) => {
		ready.delete(sourceId);
		return starting.delete(sourceId);
	};
	const pending = (visible: (candidates: readonly string[]) => boolean) => {
		const names: string[] = [];
		for (const [source, name] of starting) {
			if (visible([source, name, `ns:${name}`, `mcp:${name}/`])) names.push(name);
		}
		return names;
	};
	return {
		cards,
		connected,
		removed,
		pending,
		clear: () => {
			cache = undefined;
		},
	};
}
