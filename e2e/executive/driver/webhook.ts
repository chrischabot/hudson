import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { AccountHub } from "@hudson/hub/hub";
import type { DurableSqlBinding, DurableStoragePort, WebSocketPort } from "@hudson/hub/storage";
import * as Effect from "effect/Effect";
import type { startHost } from "./host.ts";
import { until } from "./host.ts";
export function webhookQueue(stack: AsyncDisposableStack, account: string) {
	const db = new Database(":memory:");
	stack.defer(() => db.close());
	const values = new Map<string, unknown>();
	let alarm: number | null = null;
	const storage: DurableStoragePort = {
		sql: {
			exec<Row extends Record<string, unknown>>(
				sql: string,
				...bindings: readonly DurableSqlBinding[]
			) {
				const q = db.query(sql),
					args = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
				const rows = q.all(...args) as Row[];
				const changes = db.query<{ n: number }, []>("SELECT changes() AS n").get();
				if (!changes) throw new Error("Failed to read SQLite changes()");
				const writes = changes.n;
				return {
					rowsWritten: writes,
					toArray: () => rows,
					one: () => {
						const [first] = rows;
						if (rows.length !== 1 || first === undefined) throw Error("Expected one row");
						return first;
					},
					[Symbol.iterator]: () => rows[Symbol.iterator](),
				};
			},
		},
		transactionSync: (f) => db.transaction(f)(),
		get: async <T>(k: string) => values.get(k) as T | undefined,
		put: async (k, v) => {
			values.set(k, v);
		},
		delete: async (k) => values.delete(k),
		list: async <T>(opts?: { prefix?: string; limit?: number }) =>
			new Map(
				[...values]
					.filter(([k]) => k.startsWith(opts?.prefix ?? ""))
					.slice(0, opts?.limit)
					.map(([k, v]) => [k, v as T]),
			),
		getAlarm: async () => alarm,
		setAlarm: async (n) => {
			alarm = n;
		},
		deleteAlarm: async () => {
			alarm = null;
		},
	};
	const sockets = new Set<WebSocketPort>();
	const port = {
		storage,
		acceptWebSocket: (ws: WebSocketPort) => {
			sockets.add(ws);
		},
		getWebSockets: () => [...sockets].filter((s) => s.readyState === 1),
		setWebSocketAutoResponse() {},
		getWebSocketAutoResponseTimestamp: () => null,
		blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
	};
	const config = { accountId: account, masterSecret: crypto.getRandomValues(new Uint8Array(32)) };
	const hub = new AccountHub(port, config);
	const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => hub.fetch(req) });
	stack.defer(() => endpoint.stop(true));
	db.query("INSERT OR REPLACE INTO account_meta VALUES('account_id',?)").run(account);
	let receiving = "",
		serial = 0;
	const bind = async (host: Awaited<ReturnType<typeof startHost>>) => {
		receiving = host.hostId;
		const identity = await host.call("host.identity");
		db.query(
			"INSERT OR IGNORE INTO principals(principal_id,kind,role,host_id,sig_jwk,sig_jkt,kx_jwk,nx_pub,added_seq) VALUES(?,'host','admin',?,?,?,?,?,1)",
		).run(
			host.hostId,
			host.hostId,
			JSON.stringify(identity.signingPublicJwk),
			host.hostId,
			JSON.stringify(identity.kxPublicJwk),
			String(identity.x25519PublicKeyB64),
		);
	};
	const deliver = async (
		host: Awaited<ReturnType<typeof startHost>>,
		hook: { token: string; secret: string; provider: string },
		subject: string,
		group: string,
		severity: 1 | 2 | 3 | 4 | 5,
		issueCount?: number,
	) => {
		const provider = hook.provider;
		const externalId = `${provider}-${++serial}`,
			rawBody = new TextEncoder().encode(
				JSON.stringify(
					provider === "github"
						? {
								ref: group,
								repository: { full_name: "owner/repo" },
								head_commit: { message: subject },
								commits: [],
							}
						: {
								action: "created",
								organization: { slug: "hudson" },
								data: {
									issue: {
										id: group,
										title: subject,
										level:
											severity === 5
												? "fatal"
												: severity === 4
													? "error"
													: severity === 3
														? "warning"
														: "info",
										...(issueCount === undefined
											? {}
											: { count: issueCount, firstSeen: new Date().toISOString() }),
									},
								},
							},
				),
			);
		const sig = createHmac("sha256", hook.secret).update(rawBody).digest("hex");
		const response = await fetch(new URL(`/h/${hook.token}`, endpoint.url), {
			method: "POST",
			body: rawBody,
			headers:
				provider === "github"
					? {
							"x-github-event": "push",
							"x-github-delivery": externalId,
							"x-hub-signature-256": `sha256=${sig}`,
						}
					: {
							"sentry-hook-resource": "issue",
							"request-id": externalId,
							"sentry-hook-timestamp": String(Date.now() / 1000),
							"sentry-hook-signature": sig,
						},
		});
		const accepted = await response.json();
		const eventId = accepted.eventIds?.[0];
		if (!eventId) throw Error(JSON.stringify(accepted));
		await until(
			async () =>
				(await Effect.runPromise(
					hub.account.eventQueue.getOfferForHost({ hostId: host.hostId, eventId }),
				))
					? undefined
					: true,
			10000,
		);
		return externalId;
	};
	return {
		bind,
		deliver,
		hookUrl: (token: string) => new URL(`/h/${token}`, endpoint.url).toString(),
		register: (body: Parameters<typeof hub.account.eventIntake.registerHook>[0]) =>
			Effect.runPromise(hub.account.eventIntake.registerHook(body)),
		remove: (hookId: string) => Effect.runPromise(hub.account.eventIntake.deleteHook(hookId)),
		hook: (hookId: string) => Effect.runPromise(hub.account.eventIntake.getHook(hookId)),
		list: async () =>
			(await Effect.runPromise(hub.account.eventQueue.offerForHost({ hostId: receiving }))).map(
				({ payloadBlob, ...o }) => ({
					...o,
					...(payloadBlob
						? { payloadBase64Url: Buffer.from(payloadBlob).toString("base64url") }
						: {}),
				}),
			),
		ack: (eventIds: string[]) =>
			Effect.runPromise(hub.account.eventQueue.ackEvents({ hostId: receiving, eventIds })),
		async source(
			host: Awaited<ReturnType<typeof startHost>>,
			scope: string,
			source: string,
			provider: "sentry" | "github" = "sentry",
			signalProfileDigest?: string,
		) {
			await bind(host);
			const hookId = `hk_${source.slice(4)}`,
				token = crypto.randomUUID(),
				secret = crypto.randomUUID();
			await Effect.runPromise(
				hub.account.eventIntake.registerHook({
					hookId,
					sourceId: source,
					targetId: scope.startsWith("acct_") ? "account" : scope,
					hostId: host.hostId,
					provider,
					config: {
						secret,
						...(provider === "sentry" ? { issueCountThreshold: 17 } : {}),
						...(signalProfileDigest ? { signalProfileDigest } : {}),
					},
					token,
				}),
			);
			return {
				source,
				send: (subject: string, group: string, severity: 1 | 2 | 3 | 4 | 5, issueCount?: number) =>
					deliver(host, { token, secret, provider }, subject, group, severity, issueCount),
			};
		},
	};
}
