import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelError, makeChannelListener } from "@hudson/channels";
import { acquireSqliteChannelStorage } from "@hudson/channels/local";
import { type LocalChannelRuntime, startLocalChannelRuntime } from "@hudson/channels/local-runtime";
import { p256Keygen, p256PublicKeyFromPrivate } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import { startResponses } from "../executive/fixtures/responses.ts";
import { connectSlack, startChannelHost, startSlackDouble, until } from "./driver.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

test("a host linked to Slack over Socket Mode acknowledges every envelope, cards a held force push to the owner's DM, and runs it once when the owner allows it from Slack", async () => {
	await using clean = new AsyncDisposableStack();
	let marker = "";
	const model = startResponses((request) => {
		const output = (request.input as { call_id?: string; output?: string }[]).findLast(
			(item) => item.call_id === "push-1" && typeof item.output === "string",
		)?.output;
		if (output === undefined)
			return [
				{
					name: "exec_command",
					id: "push-1",
					args: {
						cmd: `echo run >> ${marker}; git push --force origin main; true`,
						yield_time_ms: 30000,
					},
				},
			];
		return `Push finished: ${output}`;
	});
	clean.defer(() => model.endpoint.stop(true));
	const slack = startSlackDouble();
	clean.defer(async () => slack.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await connectSlack(host, slack);
	expect(slack.opens).toEqual(["Bearer xapp-local-double"]);

	const threadId = "thr_01J9CHAN000000000000000921";
	marker = join(host.home, "slack-push.log");
	await host.call("thread.create", { threadId, title: "Push", inferenceProfileId: PROFILE });
	await host.call("access.set", { threadId, setting: { level: "full" } });
	await host.call("thread.submit", { threadId, text: "Force push main." });

	const card = await until(
		() =>
			slack.posts.find((p) =>
				p.blocks.some((b) => (b.elements ?? []).some((e) => e.text?.text === "Allow")),
			),
		45000,
	);
	expect(card.channel).toBe("D0OWNER");
	expect(JSON.stringify(card.blocks)).toContain("git push --force");
	expect(existsSync(marker)).toBe(false);

	const pressed = slack.press("Allow");
	const answered = await until(async () => {
		const text = JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		);
		return text.includes("Push finished:") ? text : undefined;
	}, 45000);
	expect(answered).toContain("Process exited with code 0");
	expect(readFileSync(marker, "utf8")).toBe("run\n");
	expect(slack.acks).toContain(pressed);
	expect(slack.acks).toEqual([...new Set(slack.acks)]);
	const { interactions } = (await host.call("interaction.list", { threadId })) as {
		interactions: { status: string }[];
	};
	expect(interactions.map((i) => i.status)).toEqual(["answered"]);
}, 120000);

test("Plan 022 GAP-022: Slack SQLite listener queue never persists x-slack-socket-token and scrubs legacy rows on restart", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hh-slack-scrub-"));
	const slack = startSlackDouble();
	try {
		const kx = p256Keygen();
		const inboundPublicKey = p256PublicKeyFromPrivate(kx.privateKey, false);
		const inboundPrivateKey = kx.privateKey;
		const deliveries: { text: string }[] = [];
		let failNextEpochFor = false;
		let bindingId = "";

		const makeHomePorts = () => ({
			epochFor: () =>
				Effect.gen(function* () {
					if (failNextEpochFor) {
						failNextEpochFor = false;
						return yield* Effect.fail(
							new ChannelError({ code: "storage_failed", message: "transient epoch hold" }),
						);
					}
					return 1;
				}),
			threadFor: () => Effect.succeed("thr_01J9CHAN000000000000000999"),
			managerNamed: () => Effect.succeed(null),
			insertDelivery: ({ rendered }: { readonly rendered: { readonly envelope: string } }) =>
				Effect.sync(() => {
					deliveries.push({ text: rendered.envelope });
					return { submissionId: `sub_${deliveries.length}`, settled: true };
				}),
		});

		const runRuntime = async (fn: (rt: LocalChannelRuntime) => Promise<void>) => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rt = yield* startLocalChannelRuntime({
							accountId: "acct_slackscrub00000000000000",
							hostId: "host_slackscrub0000000000000",
							directory: dir,
							inboundPublicKey,
							inboundPrivateKey,
							sweepIntervalMs: 50,
							home: makeHomePorts(),
						});
						yield* Effect.promise(() => fn(rt));
					}),
				),
			);
		};

		await runRuntime(async (rt) => {
			const created = await Effect.runPromise(
				rt.upsertBinding({
					bindingId: "bnd_slack_scrub",
					platform: "slack",
					label: "Scrub workspace",
					secrets: {
						botToken: "xoxb-scrub-double",
						appToken: "xapp-secret-never-sqlite",
						socketForwardingSecret: "fwd-secret-never-sqlite",
						apiBaseUrl: slack.apiBaseUrl,
					},
				}),
			);
			bindingId = created.bindingId;
			await until(() => (slack.connected() ? true : undefined));
			const link = await Effect.runPromise(
				rt.gateway.contacts.issueLinkCode({
					bindingId,
					requestId: "req-slack-scrub-1",
					principalId: "p_slackscrub00000000000",
				}),
			);
			slack.dm(`link ${link.code}`);
			await until(() =>
				slack.posts.some((p) => p.text === "Linked to Hudson") ? true : undefined,
			);

			failNextEpochFor = true;
			slack.dm("check queued persistence");
			await until(() => {
				const db = new Database(join(dir, "channels.sqlite"), { readonly: true });
				try {
					const rows = db
						.query("SELECT payload_json FROM channel_listener_queue WHERE binding_id = ?")
						.all(bindingId) as { payload_json: string }[];
					return rows.length > 0 ? rows : undefined;
				} finally {
					db.close();
				}
			}, 5_000);

			const dbDuringHold = new Database(join(dir, "channels.sqlite"), { readonly: true });
			try {
				const rows = dbDuringHold
					.query("SELECT payload_json FROM channel_listener_queue")
					.all() as { payload_json: string }[];
				const dumped = rows.map((r) => r.payload_json).join("\n");
				expect(dumped.toLowerCase()).not.toContain("x-slack-socket-token");
				expect(dumped).not.toContain("xapp-secret-never-sqlite");
				expect(dumped).not.toContain("fwd-secret-never-sqlite");
			} finally {
				dbDuringHold.close();
			}
		});

		await runRuntime(async () => {
			await until(
				() =>
					deliveries.some((d) => d.text.includes("check queued persistence")) ? true : undefined,
				10_000,
			);
		});

		const legacyPayloadBody = JSON.stringify({
			type: "event_callback",
			team_id: "T0TEAM",
			event_id: "EvLegacyScrub1",
			event: {
				type: "message",
				channel_type: "im",
				channel: "D0OWNER",
				user: "U0OWNER",
				text: "legacy scrubbed message",
				ts: `${Date.now() / 1000}`,
			},
		});
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const storage = yield* acquireSqliteChannelStorage(join(dir, "channels.sqlite"));
					const listener = makeChannelListener(storage);
					const identity = {
						accountId: "acct_slackscrub00000000000000",
						hostId: "host_slackscrub0000000000000",
						bindingId,
						generation: 1,
					};
					yield* listener.bindSession(identity);
					yield* listener.enqueueWithCursor({
						identity,
						eventId: "slack:env-legacy-scrub-1",
						kind: "event",
						payload: {
							method: "EVENT",
							url: `${slack.apiBaseUrl}/socket`,
							headers: {
								"content-type": "application/json",
								"X-Slack-Socket-Token": "legacy-plaintext-app-token",
							},
							body: Buffer.from(legacyPayloadBody, "utf8").toString("base64url"),
							receivedAt: Date.now(),
							transport: "socket",
						},
					});
				}),
			),
		);

		const dbBeforeRestart = new Database(join(dir, "channels.sqlite"), { readonly: true });
		try {
			const rows = dbBeforeRestart
				.query("SELECT payload_json FROM channel_listener_queue")
				.all() as { payload_json: string }[];
			expect(rows.some((r) => r.payload_json.includes("legacy-plaintext-app-token"))).toBe(true);
		} finally {
			dbBeforeRestart.close();
		}

		failNextEpochFor = true;
		await runRuntime(async () => {
			await until(() => {
				const db = new Database(join(dir, "channels.sqlite"), { readonly: true });
				try {
					const rows = db
						.query("SELECT payload_json FROM channel_listener_queue WHERE event_id = ?")
						.all("slack:env-legacy-scrub-1") as { payload_json: string }[];
					const firstRow = rows[0];
					if (!firstRow) return undefined;
					expect(firstRow.payload_json.toLowerCase()).not.toContain("x-slack-socket-token");
					expect(firstRow.payload_json).not.toContain("legacy-plaintext-app-token");
					return true;
				} finally {
					db.close();
				}
			}, 5_000);
		});

		failNextEpochFor = false;
		await runRuntime(async () => {
			await until(
				() =>
					deliveries.some((d) => d.text.includes("legacy scrubbed message")) ? true : undefined,
				10_000,
			);
		});
	} finally {
		slack.stop();
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

test("Plan 029: transient listener failures retry without stalling, poison frames dead-letter, and x-slack-socket-token stays out of SQLite", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hh-slack-stall-"));
	const slack = startSlackDouble();
	try {
		const kx = p256Keygen();
		const inboundPublicKey = p256PublicKeyFromPrivate(kx.privateKey, false);
		const inboundPrivateKey = kx.privateKey;
		const deliveries: { text: string }[] = [];
		let failNextEpochFor = false;
		let failNextInsertDelivery = false;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const rt = yield* startLocalChannelRuntime({
						accountId: "acct_slackstall0000000000000",
						hostId: "host_slackstall000000000000",
						directory: dir,
						inboundPublicKey,
						inboundPrivateKey,
						sweepIntervalMs: 50,
						home: {
							epochFor: () =>
								Effect.gen(function* () {
									if (failNextEpochFor) {
										failNextEpochFor = false;
										return yield* Effect.fail(
											new ChannelError({
												code: "storage_failed",
												message: "transient storage failure",
											}),
										);
									}
									return 1;
								}),
							threadFor: () => Effect.succeed("thr_01J9CHAN000000000000000998"),
							managerNamed: () => Effect.succeed(null),
							insertDelivery: ({
								rendered,
							}: {
								readonly rendered: { readonly envelope: string };
							}) =>
								Effect.gen(function* () {
									if (failNextInsertDelivery) {
										failNextInsertDelivery = false;
										return yield* Effect.fail(
											new ChannelError({
												code: "destination_unavailable",
												message: "transient home unavailable",
											}),
										);
									}
									deliveries.push({ text: rendered.envelope });
									return { submissionId: `sub_${deliveries.length}`, settled: true };
								}),
						},
					});

					yield* Effect.promise(async () => {
						const created = await Effect.runPromise(
							rt.upsertBinding({
								bindingId: "bnd_slack_stall",
								platform: "slack",
								label: "Stall guard workspace",
								secrets: {
									botToken: "xoxb-stall-double",
									appToken: "xapp-stall-secret",
									socketForwardingSecret: "fwd-stall-secret",
									apiBaseUrl: slack.apiBaseUrl,
								},
							}),
						);
						await until(() => (slack.connected() ? true : undefined));
						const link = await Effect.runPromise(
							rt.gateway.contacts.issueLinkCode({
								bindingId: created.bindingId,
								requestId: "req-slack-stall-1",
								principalId: "p_slackstall0000000000",
							}),
						);
						slack.dm(`link ${link.code}`);
						await until(() =>
							slack.posts.some((p) => p.text === "Linked to Hudson") ? true : undefined,
						);

						failNextEpochFor = true;
						slack.dm("first after storage failure");
						await until(
							() =>
								deliveries.some((d) => d.text.includes("first after storage failure"))
									? true
									: undefined,
							10_000,
						);
						slack.dm("second after storage recovery");
						await until(
							() =>
								deliveries.some((d) => d.text.includes("second after storage recovery"))
									? true
									: undefined,
							10_000,
						);

						failNextInsertDelivery = true;
						slack.dm("first after destination unavailable");
						await until(
							() =>
								deliveries.some((d) => d.text.includes("first after destination unavailable"))
									? true
									: undefined,
							10_000,
						);
						slack.dm("second after destination recovery");
						await until(
							() =>
								deliveries.some((d) => d.text.includes("second after destination recovery"))
									? true
									: undefined,
							10_000,
						);

						await Effect.runPromise(
							Effect.scoped(
								Effect.gen(function* () {
									const storage = yield* acquireSqliteChannelStorage(join(dir, "channels.sqlite"));
									const listener = makeChannelListener(storage);
									yield* listener.enqueueWithCursor({
										identity: {
											accountId: "acct_slackstall0000000000000",
											hostId: "host_slackstall000000000000",
											bindingId: created.bindingId,
											generation: 1,
										},
										eventId: "slack:poison-frame-1",
										kind: "event",
										payload: {
											method: "EVENT",
											url: `${slack.apiBaseUrl}/socket`,
											headers: { "content-type": "application/json" },
											body: "!!!invalid-base64-poison!!!",
											receivedAt: Date.now(),
											transport: "socket",
										},
									});
								}),
							),
						);

						slack.dm("valid after poison frame");
						await until(
							() =>
								deliveries.some((d) => d.text.includes("valid after poison frame"))
									? true
									: undefined,
							10_000,
						);

						const db = new Database(join(dir, "channels.sqlite"), { readonly: true });
						try {
							const remaining = db
								.query("SELECT event_id, payload_json FROM channel_listener_queue")
								.all() as { event_id: string; payload_json: string }[];
							expect(remaining.length).toBe(0);
						} finally {
							db.close();
						}
					});
				}),
			),
		);
	} finally {
		slack.stop();
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

test("Slack Socket Mode reconnects with backoff after an unexpected server WebSocket close and delivers subsequent messages", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hh-slack-reconnect-"));
	let opens = 0;
	const clients = new Set<{ close: () => void; send: (data: string) => void }>();
	const posts: string[] = [];
	const server: Bun.Server<undefined> = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req, srv): Promise<Response | undefined> {
			const url = new URL(req.url);
			if (url.pathname === "/apps.connections.open") {
				opens += 1;
				return Response.json({ ok: true, url: `ws://127.0.0.1:${server.port}/ws` });
			}
			if (url.pathname === "/ws" && srv.upgrade(req)) return;
			if (url.pathname === "/chat.postMessage") {
				posts.push(await req.text());
				return Response.json({ ok: true, ts: "1700000000.000100" });
			}
			return new Response("not found", { status: 404 });
		},
		websocket: {
			open(ws) {
				clients.add(ws);
			},
			close(ws) {
				clients.delete(ws);
			},
			message() {},
		},
	});
	try {
		const kx = p256Keygen();
		const inboundPublicKey = p256PublicKeyFromPrivate(kx.privateKey, false);
		const deliveries: { text: string }[] = [];
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const rt = yield* startLocalChannelRuntime({
						accountId: "acct_slackreconnect000000000",
						hostId: "host_slackreconnect00000000",
						directory: dir,
						inboundPublicKey,
						inboundPrivateKey: kx.privateKey,
						sweepIntervalMs: 50,
						home: {
							epochFor: () => Effect.succeed(1),
							threadFor: () => Effect.succeed("thr_01J9CHAN000000000000000997"),
							managerNamed: () => Effect.succeed(null),
							insertDelivery: ({
								rendered,
							}: {
								readonly rendered: { readonly envelope: string };
							}) =>
								Effect.sync(() => {
									deliveries.push({ text: rendered.envelope });
									return { submissionId: `sub_${deliveries.length}`, settled: true };
								}),
						},
					});
					const created = yield* rt.upsertBinding({
						bindingId: "bnd_slack_reconnect",
						platform: "slack",
						label: "Reconnect workspace",
						secrets: {
							botToken: "xoxb-reconnect-double",
							appToken: "xapp-reconnect-double",
							apiBaseUrl: `http://127.0.0.1:${server.port}`,
						},
					});
					yield* Effect.promise(async () => {
						await until(() => (clients.size === 1 ? true : undefined), 10_000);
						const link = await Effect.runPromise(
							rt.gateway.contacts.issueLinkCode({
								bindingId: created.bindingId,
								requestId: "req-slack-reconnect-1",
								principalId: "p_slackreconnect00000",
							}),
						);
						for (const ws of [...clients]) ws.close();
						await until(() => (opens >= 2 && clients.size === 1 ? true : undefined), 15_000);
						const ws = [...clients][0];
						if (!ws) throw new Error("Expected reconnected WebSocket");
						const baseTs = Date.now() / 1000;
						ws.send(
							JSON.stringify({
								envelope_id: "env-after-reconnect-1",
								type: "events_api",
								payload: {
									type: "event_callback",
									team_id: "T0TEAM",
									event_id: "EvAfterReconnect1",
									event: {
										type: "message",
										channel_type: "im",
										channel: "D0OWNER",
										user: "U0OWNER",
										text: `link ${link.code}`,
										ts: `${baseTs}`,
									},
								},
							}),
						);
						await until(
							() => (posts.some((p) => p.includes("Linked to Hudson")) ? true : undefined),
							10_000,
						);
						ws.send(
							JSON.stringify({
								envelope_id: "env-after-reconnect-2",
								type: "events_api",
								payload: {
									type: "event_callback",
									team_id: "T0TEAM",
									event_id: "EvAfterReconnect2",
									event: {
										type: "message",
										channel_type: "im",
										channel: "D0OWNER",
										user: "U0OWNER",
										text: "survived websocket drop",
										ts: `${baseTs + 0.001}`,
									},
								},
							}),
						);
						await until(
							() =>
								deliveries.some((d) => d.text.includes("survived websocket drop"))
									? true
									: undefined,
							10_000,
						);
					});
				}),
			),
		);
		expect(opens).toBeGreaterThanOrEqual(2);
	} finally {
		server.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}
}, 45_000);
