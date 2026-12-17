import { Database } from "bun:sqlite";
import { makeReviewRelay, serveReviewRelay } from "@hudson/hub/review-relay";
import type { DurableSqlBinding, DurableSqlCursor, DurableStoragePort } from "@hudson/hub/storage";

const storageOf = (db: Database): DurableStoragePort => {
	const kv = new Map<string, unknown>();
	return {
		sql: {
			exec<Row extends Record<string, unknown> = Record<string, unknown>>(
				statement: string,
				...bindings: readonly DurableSqlBinding[]
			): DurableSqlCursor<Row> {
				const args = bindings.map((value) =>
					value instanceof ArrayBuffer ? new Uint8Array(value) : value,
				);
				const rows = db.query<Row, typeof args>(statement).all(...args);
				const rowsWritten = db.query<{ n: number }, []>("SELECT changes() AS n").get()?.n ?? 0;
				return {
					toArray: () => rows,
					one: () => {
						const [row] = rows;
						if (!row) throw new Error("No row.");
						return row;
					},
					rowsWritten,
					[Symbol.iterator]: () => rows[Symbol.iterator](),
				};
			},
		},
		transactionSync: (run) => db.transaction(run)(),
		get: async <T>(key: string) => kv.get(key) as T | undefined,
		put: async (key, value) => void kv.set(key, value),
		delete: async (key) => kv.delete(key),
		list: async <T>() => new Map(kv) as Map<string, T>,
		getAlarm: async () => null,
		setAlarm: async () => undefined,
		deleteAlarm: async () => undefined,
	};
};

export function startRelay(clean: AsyncDisposableStack) {
	const clock = Date.now;
	let ahead = 0;
	Date.now = () => clock() + ahead;
	clean.defer(() => {
		Date.now = clock;
	});
	const db = new Database(":memory:");
	const relay = makeReviewRelay(storageOf(db));
	const carried: string[] = [];
	let open = true;
	let oneWay = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 60,
		fetch: async (request) => {
			if (!open) return new Response(null, { status: 503 });
			carried.push(await request.clone().text());
			await Bun.sleep(oneWay);
			const answer = await serveReviewRelay(relay, request);
			await Bun.sleep(oneWay);
			return answer;
		},
	});
	clean.defer(async () => {
		await server.stop(true);
		db.close();
	});
	return {
		url: server.url.origin,
		carried,
		slow: (roundTripMs: number) => {
			oneWay = roundTripMs / 2;
		},
		cut: () => {
			open = false;
		},
		advance: (ms: number) => {
			ahead += ms;
		},
		mend: () => {
			open = true;
		},
	};
}
