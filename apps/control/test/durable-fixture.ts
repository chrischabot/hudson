import { Database } from "bun:sqlite";
import type {
	DurableObjectPort,
	DurableSqlBinding,
	DurableSqlCursor,
	DurableStoragePort,
	WebSocketPort,
} from "@hudson/hub";
import type { CloudflareDurableObjectState } from "../src/index.ts";
export function makeSqliteDO(name = "do-test"): DurableObjectPort & {
	readonly cfState: CloudflareDurableObjectState;
} {
	const db = new Database(":memory:");
	const kv = new Map<string, unknown>();
	const sockets = new Set<WebSocketPort>();
	let alarmTime: number | null = null;
	let depth = 0;

	const exec = <Row extends Record<string, unknown>>(
		statement: string,
		...bindings: readonly DurableSqlBinding[]
	): DurableSqlCursor<Row> => {
		const stmt = db.query(statement);
		const normalized = bindings.map((b) =>
			b instanceof ArrayBuffer ? new Uint8Array(b) : b,
		) as Parameters<typeof stmt.all>;
		const trimmed = statement.trimStart().toUpperCase();
		const isRead = trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA");
		const rows = isRead ? (stmt.all(...normalized) as Row[]) : [];
		const rowsWritten = isRead ? 0 : stmt.run(...normalized).changes;
		return {
			rowsWritten,
			toArray: () => rows,
			one: () => {
				if (!rows[0]) throw new Error("No row");
				return rows[0];
			},
			[Symbol.iterator]: () => rows[Symbol.iterator](),
		};
	};

	const storage: DurableStoragePort = {
		sql: { exec },
		transactionSync<T>(fn: () => T): T {
			if (depth > 0) return fn();
			db.exec("BEGIN IMMEDIATE");
			depth++;
			try {
				const out = fn();
				depth--;
				db.exec("COMMIT");
				return out;
			} catch (error) {
				depth--;
				db.exec("ROLLBACK");
				throw error;
			}
		},
		async get<T>(key: string) {
			return kv.get(key) as T | undefined;
		},
		async put<T>(key: string, value: T) {
			kv.set(key, value);
		},
		async delete(key: string) {
			return kv.delete(key);
		},
		async list<T>() {
			return new Map<string, T>();
		},
		async getAlarm() {
			return alarmTime;
		},
		async setAlarm(t: number) {
			alarmTime = t;
		},
		async deleteAlarm() {
			alarmTime = null;
		},
	};

	const acceptWebSocket = (ws: WebSocketPort) => {
		sockets.add(ws);
	};
	const getWebSockets = () => [...sockets].filter((ws) => ws.readyState === 1);
	const setWebSocketAutoResponse = () => {};
	const getWebSocketAutoResponseTimestamp = () => null;
	const blockConcurrencyWhile = async <T>(cb: () => Promise<T>) => cb();

	const cfState: CloudflareDurableObjectState = {
		id: { name, toString: () => name },
		storage,
		acceptWebSocket,
		getWebSockets,
		setWebSocketAutoResponse,
		getWebSocketAutoResponseTimestamp,
		blockConcurrencyWhile,
	};

	return {
		storage,
		acceptWebSocket,
		getWebSockets,
		setWebSocketAutoResponse,
		getWebSocketAutoResponseTimestamp,
		blockConcurrencyWhile,
		cfState,
	};
}
