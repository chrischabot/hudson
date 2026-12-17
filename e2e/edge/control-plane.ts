import { Database } from "bun:sqlite";
import {
	AccountHubObject,
	type CloudflareDurableObjectState,
	type ControlWorkerEnv,
	handleControlFetch,
	IngestShardObject,
} from "@hudson/control";
import type {
	DurableSqlBinding,
	DurableSqlCursor,
	WebSocketPairResult,
	WebSocketPort,
} from "@hudson/hub/storage";
import { makeMemoryR2Bucket } from "@hudson/hub/storage";
import { HUB_SUBPROTOCOL } from "@hudson/protocol/hub";
import type { ServerWebSocket } from "bun";
import * as Effect from "effect/Effect";

interface Bridge {
	ws: ServerWebSocket<{ bridge: Bridge }> | undefined;
	readonly queued: (string | Uint8Array)[];
	readonly server: WebSocketPort;
	readonly client: WebSocketPort;
	readonly owner: AccountHubObject;
	closed: boolean;
}

function durableState(name: string, onAlarm: () => void, sockets: Set<WebSocketPort>) {
	const db = new Database(":memory:");
	const kv = new Map<string, unknown>();
	let alarmAt: number | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const arm = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
		if (alarmAt === null) return;
		timer = setTimeout(
			() => {
				alarmAt = null;
				onAlarm();
			},
			Math.max(0, alarmAt - Date.now()),
		);
	};
	const sql = {
		exec<Row extends Record<string, unknown> = Record<string, unknown>>(
			statement: string,
			...bindings: readonly DurableSqlBinding[]
		): DurableSqlCursor<Row> {
			const args = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
			const rows = db.query(statement).all(...(args as never[])) as Row[];
			const written = db.query<{ n: number }, []>("SELECT changes() AS n").get()?.n ?? 0;
			return {
				toArray: () => rows,
				one: () => rows[0] as Row,
				rowsWritten: written,
				[Symbol.iterator]: () => rows[Symbol.iterator](),
			};
		},
	};
	let autoResponse: { request: string; response: string } | undefined;
	const state: CloudflareDurableObjectState = {
		id: { name, toString: () => name },
		storage: {
			sql,
			transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
			get: async <T = unknown>(key: string) => kv.get(key) as T | undefined,
			put: async <T = unknown>(key: string, value: T) => {
				kv.set(key, value);
			},
			delete: async (key: string) => kv.delete(key),
			list: async <T = unknown>(opts?: { prefix?: string; limit?: number }) =>
				new Map(
					[...kv]
						.filter(([k]) => k.startsWith(opts?.prefix ?? ""))
						.slice(0, opts?.limit)
						.map(([k, v]) => [k, v as T]),
				),
			getAlarm: async () => alarmAt,
			setAlarm: async (at: number) => {
				alarmAt = at;
				arm();
			},
			deleteAlarm: async () => {
				alarmAt = null;
				arm();
			},
		},
		acceptWebSocket: (ws) => {
			sockets.add(ws);
		},
		getWebSockets: () => [...sockets].filter((s) => s.readyState === 1),
		setWebSocketAutoResponse: (pair) => {
			autoResponse = pair;
		},
		getWebSocketAutoResponseTimestamp: () => null,
		blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
	};
	return {
		state,
		db,
		autoResponse: () => autoResponse,
		close: () => {
			if (timer) clearTimeout(timer);
			db.close();
		},
	};
}

async function signingKeySecret(): Promise<string> {
	const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	]);
	return JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
}

export interface LocalControlPlane {
	readonly origin: string;
	readonly env: ControlWorkerEnv;
	readonly hub: (account: string) => AccountHubObject;
	readonly hubDb: (account: string) => Database;
	readonly frames: (account: string) => readonly Uint8Array[];
	readonly requests: () => readonly string[];
}

export async function startControlPlane(
	stack: AsyncDisposableStack,
	extraEnv: Partial<ControlWorkerEnv> & Record<string, unknown> = {},
): Promise<LocalControlPlane> {
	const hubMasterKey = "edge-journey-hub-master-secret-at-least-32-bytes";
	const hookUrlKey = "edge-journey-hook-url-secret-at-least-32-bytes";
	const blobs = makeMemoryR2Bucket();
	const hubs = new Map<string, AccountHubObject>();
	const states = new Map<string, ReturnType<typeof durableState>>();
	const shards = new Map<string, IngestShardObject>();
	const bridges = new Map<WebSocketPort, Bridge>();
	const frames = new Map<string, Uint8Array[]>();
	stack.defer(() => {
		for (const state of states.values()) state.close();
	});

	const pairFactory = (owner: AccountHubObject): WebSocketPairResult => {
		let attachment: unknown;
		let ready = 1;
		const bridge: Bridge = {
			ws: undefined,
			queued: [],
			owner,
			closed: false,
			server: {
				get readyState() {
					return ready;
				},
				send(message) {
					const bytes =
						typeof message === "string"
							? message
							: message instanceof Uint8Array
								? message.slice()
								: new Uint8Array(message);
					if (bridge.ws) bridge.ws.send(bytes);
					else bridge.queued.push(bytes);
				},
				close(code = 1000, reason = "") {
					ready = 3;
					bridge.closed = true;
					bridge.ws?.close(code, reason);
				},
				serializeAttachment(value) {
					attachment = structuredClone(value);
				},
				deserializeAttachment() {
					return attachment;
				},
			},
			client: {
				readyState: 1,
				send() {},
				close() {},
				serializeAttachment() {},
				deserializeAttachment: () => undefined,
			},
		};
		bridges.set(bridge.client, bridge);
		return { client: bridge.client, server: bridge.server };
	};

	const env = {} as { -readonly [K in keyof ControlWorkerEnv]: ControlWorkerEnv[K] };
	const hubFor = (name: string): AccountHubObject => {
		let hub = hubs.get(name);
		if (hub) return hub;
		const sockets = new Set<WebSocketPort>();
		const state = durableState(
			name,
			() => {
				void hubs.get(name)?.alarm();
			},
			sockets,
		);
		states.set(name, state);
		let created: AccountHubObject | undefined;
		hub = new AccountHubObject(state.state, {
			HUB_MASTER_KEY: hubMasterKey,
			HOOK_URL_KEY: hookUrlKey,
			BLOBS: blobs,
			...(env.DEPLOYMENT_ORIGIN !== undefined ? { DEPLOYMENT_ORIGIN: env.DEPLOYMENT_ORIGIN } : {}),
			TICKET_KEY: env.TICKET_KEY,
			WEB_SOCKET_PAIR_FACTORY: () => {
				if (!created) throw new Error("Account object is not constructed");
				return pairFactory(created);
			},
			...(extraEnv as Record<string, unknown>),
		});
		created = hub;
		hubs.set(name, hub);
		return hub;
	};

	const requests: string[] = [];
	const server = Bun.serve<{ bridge: Bridge }, never>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, srv) {
			requests.push(`${request.method} ${new URL(request.url).pathname}`);
			const upgrading = request.headers.get("upgrade")?.toLowerCase() === "websocket";
			const response = await Effect.runPromise(handleControlFetch(request, env));
			if (upgrading && response.status === 101) {
				const client = (response as Response & { webSocket?: WebSocketPort }).webSocket;
				const bridge = client ? bridges.get(client) : undefined;
				if (!bridge) return new Response("upgrade bridge missing", { status: 500 });
				bridges.delete(client as WebSocketPort);
				if (
					srv.upgrade(request, {
						data: { bridge },
						headers: { "sec-websocket-protocol": HUB_SUBPROTOCOL },
					})
				)
					return undefined;
				return new Response("upgrade failed", { status: 500 });
			}
			return response;
		},
		websocket: {
			open(ws) {
				const bridge = ws.data.bridge;
				bridge.ws = ws;
				for (const message of bridge.queued.splice(0)) ws.send(message);
				if (bridge.closed) ws.close();
			},
			async message(ws, message) {
				const bridge = ws.data.bridge;
				const account = [...hubs].find(([, hub]) => hub === bridge.owner)?.[0] ?? "";
				if (typeof message === "string") {
					const auto = states.get(account)?.autoResponse();
					if (auto && message === auto.request) {
						ws.send(auto.response);
						return;
					}
					await bridge.owner.webSocketMessage(bridge.server, message);
					return;
				}
				const bytes = new Uint8Array(message);
				const log = frames.get(account) ?? [];
				frames.set(account, log);
				log.push(bytes.slice());
				await bridge.owner.webSocketMessage(bridge.server, bytes);
			},
			async close(ws, code) {
				const bridge = ws.data.bridge;
				if (!bridge.closed) {
					bridge.server.close(code, "peer_closed");
				}
				await bridge.owner.webSocketClose(bridge.server, code);
			},
		},
	});
	stack.defer(() => server.stop(true));
	const origin = `http://localhost:${server.port}`;

	const namespace = (lookup: (name: string) => { fetch(request: Request): Promise<Response> }) => ({
		getByName: lookup,
		jurisdiction: () => ({ getByName: lookup }),
	});

	Object.assign(env, {
		ACCOUNT_CREATION: "open",
		TOKEN_SIGNING_KEY: await signingKeySecret(),
		TICKET_KEY: "edge-journey-ticket-secret-at-least-32-bytes",
		HUB_MASTER_KEY: hubMasterKey,
		HOOK_URL_KEY: hookUrlKey,
		PASSKEY_DISCOVERY_KEY: "edge-journey-passkey-secret-at-least-32-bytes",
		DEPLOYMENT_ORIGIN: origin,
		APPS_ORIGIN: "https://hudson-sandbox.invalid",
		BLOBS: blobs,
		HUB: namespace((name) => {
			const hub = hubFor(name);
			return { fetch: (request: Request) => hub.fetch(request) };
		}),
		SHARD: namespace((name) => {
			let shard = shards.get(name);
			if (!shard) {
				const state = durableState(name, () => {}, new Set());
				states.set(`shard:${name}`, state);
				shard = new IngestShardObject(state.state, {
					HUB_MASTER_KEY: hubMasterKey,
					HOOK_URL_KEY: hookUrlKey,
					BLOBS: blobs,
				});
				shards.set(name, shard);
			}
			const target = shard;
			return { fetch: (request: Request) => target.fetch(request) };
		}),
		...extraEnv,
	});

	return {
		origin,
		env,
		hub: hubFor,
		hubDb: (account) => {
			hubFor(account);
			const state = states.get(account);
			if (!state) throw new Error(`No hub state for ${account}`);
			return state.db;
		},
		frames: (account) => frames.get(account) ?? [],
		requests: () => requests,
	};
}
