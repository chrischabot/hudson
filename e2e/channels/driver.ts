import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { recordToolReceipts } from "../executive/driver/tool-coverage.ts";
import { killProcessGroup, trackProcessGroup, untrackProcessGroup } from "../process-group.ts";
import { chatFaults } from "./chat-doubles.ts";

const SWEEP_MS = 100;

export async function until<T>(
	probe: () => Promise<T | undefined> | T | undefined,
	timeout = 20000,
) {
	const deadline = performance.now() + timeout;
	let lastError: unknown;
	while (performance.now() < deadline) {
		try {
			const value = await probe();
			if (value !== undefined) return value;
		} catch (error) {
			lastError = error;
		}
		await Bun.sleep(50);
	}
	throw new Error(
		`Timed out waiting for channel state${lastError ? `: ${String(lastError)}` : ""}`,
	);
}

export interface TelegramCall {
	readonly method: string;
	readonly body: Record<string, unknown>;
}

export function startTelegramDouble(token = "123456:local-double") {
	const updates: Record<string, unknown>[] = [];
	const calls: TelegramCall[] = [];
	const messages = new Map<number, { chatId: string; text: string; markup?: unknown }>();
	const files = new Map<string, Uint8Array<ArrayBuffer>>();
	let nextUpdate = 1;
	let nextMessage = 100;
	let confirmed = 0;
	let holdEdit: ((call: TelegramCall) => boolean) | undefined;
	let holdSend: ((call: TelegramCall) => boolean) | undefined;
	let refuse: ((call: TelegramCall) => Response | undefined) | undefined;
	const held: (() => void)[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const [, bot, method] = url.pathname.split("/");
			if (bot === "file") {
				const found = files.get(url.pathname.split("/").at(-1) ?? "");
				return found ? new Response(found) : new Response(null, { status: 404 });
			}
			if (bot !== `bot${token}` || !method)
				return Response.json({ ok: false, error_code: 401 }, { status: 401 });
			const body: Record<string, unknown> = {};
			if (req.headers.get("content-type")?.startsWith("multipart/form-data"))
				for (const [key, value] of await req.formData())
					body[key] =
						typeof value === "string"
							? value
							: {
									filename: value.name,
									type: value.type,
									bytes: new Uint8Array(await value.arrayBuffer()),
								};
			else Object.assign(body, await req.json().catch(() => ({})));
			if (method === "getUpdates") {
				const offset = Number(body.offset ?? 0);
				confirmed = Math.max(confirmed, offset);
				const deadline = performance.now() + Math.min(Number(body.timeout ?? 0), 1) * 1000;
				for (;;) {
					const ready = updates.filter((u) => Number(u.update_id) >= offset);
					if (ready.length > 0 || performance.now() >= deadline)
						return Response.json({ ok: true, result: ready });
					await Bun.sleep(25);
				}
			}
			calls.push({ method, body });
			if (method === "getFile")
				return Response.json({
					ok: true,
					result: { file_path: `media/${url.searchParams.get("file_id")}` },
				});
			const refusal = refuse?.({ method, body });
			if (refusal) return refusal;
			if (method === "sendMessage") {
				const id = nextMessage++;
				messages.set(id, {
					chatId: String(body.chat_id),
					text: String(body.text),
					markup: body.reply_markup,
				});
				if (holdSend?.({ method, body })) {
					holdSend = undefined;
					await new Promise<void>((resolve) => held.push(resolve));
				}
				return Response.json({
					ok: true,
					result: { message_id: id, chat: { id: body.chat_id }, date: 0 },
				});
			}
			if (method === "editMessageText") {
				const id = Number(body.message_id);
				const message = messages.get(id);
				if (!message)
					return Response.json(
						{ ok: false, error_code: 400, description: "Bad Request: message to edit not found" },
						{ status: 400 },
					);
				if (message.text === String(body.text))
					return Response.json(
						{ ok: false, error_code: 400, description: "Bad Request: message is not modified" },
						{ status: 400 },
					);
				message.text = String(body.text);
				if ("reply_markup" in body) message.markup = body.reply_markup;
				if (holdEdit?.({ method, body })) {
					holdEdit = undefined;
					await new Promise<void>((resolve) => held.push(resolve));
				}
				return Response.json({
					ok: true,
					result: { message_id: id, chat: { id: body.chat_id }, date: 0 },
				});
			}
			return Response.json({ ok: true, result: true });
		},
	});
	return {
		apiBaseUrl: `http://127.0.0.1:${server.port}`,
		token,
		calls,
		messages,
		files,
		caughtUp: () => confirmed >= nextUpdate,
		sendText(chatId: number, text: string, more: Record<string, unknown> = {}, edits?: number) {
			const id = edits ?? nextMessage++;
			updates.push({
				update_id: nextUpdate++,
				[edits === undefined ? "message" : "edited_message"]: {
					message_id: id,
					date: Math.floor(Date.now() / 1000),
					chat: { id: chatId, type: "private" },
					from: { id: chatId, is_bot: false, first_name: "Owner" },
					...(more.caption === undefined ? { text } : {}),
					...more,
				},
			});
			return id;
		},
		press(chatId: number, label: string) {
			for (const [id, message] of [...messages].reverse()) {
				const rows =
					(message.markup as { inline_keyboard?: { text: string; callback_data?: string }[][] })
						?.inline_keyboard ?? [];
				const button = rows.flat().find((b) => b.text === label && b.callback_data);
				if (!button || message.chatId !== String(chatId)) continue;
				updates.push({
					update_id: nextUpdate++,
					callback_query: {
						id: `cb-${nextUpdate}`,
						from: { id: chatId, is_bot: false, first_name: "Owner" },
						message: { message_id: id, chat: { id: chatId, type: "private" }, date: 0 },
						data: button.callback_data,
					},
				});
				return message.text;
			}
			throw new Error(`No Telegram button labelled ${label}`);
		},
		holdNextEdit(match: (call: TelegramCall) => boolean) {
			holdEdit = match;
		},
		holdNextSend(match: (call: TelegramCall) => boolean) {
			holdSend = match;
		},
		refuse(answer: ((call: TelegramCall) => Response | undefined) | undefined) {
			refuse = answer;
		},
		release() {
			for (const resolve of held.splice(0)) resolve();
		},
		stop() {
			for (const resolve of held.splice(0)) resolve();
			server.stop(true);
		},
	};
}

export async function startChannelHost(
	endpoint: string,
	options: {
		imsgDirectory?: string;
		clockOffsetMs?: number;
		home?: string;
		appOrigin?: string;
	} = {},
) {
	const home = options.home ?? (await mkdtemp(join(tmpdir(), "hh-chan-")));
	const acks = new Map<string, (reply: { result?: unknown; error?: string }) => void>();
	const request = async (message: Record<string, unknown>) => {
		const id = crypto.randomUUID();
		const done = Promise.withResolvers<{ result?: unknown; error?: string }>();
		acks.set(id, done.resolve);
		proc.send({ id, ...message });
		const reply = await done.promise;
		acks.delete(id);
		if (reply.error) throw new Error(reply.error);
		return reply.result as Record<string, unknown>;
	};
	const launched: number[] = [];
	const launch = () => {
		const spawned = Bun.spawn(
			[
				process.execPath,
				new URL("./fixtures/channel-host.ts", import.meta.url).pathname,
				home,
				endpoint,
				options.imsgDirectory ?? "",
			],
			{
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					LANG: "en_US.UTF-8",
					HUDSON_CHANNEL_CLOCK_OFFSET_MS: String(options.clockOffsetMs ?? 0),
					...(options.appOrigin ? { HUDSON_APP_ORIGIN: options.appOrigin } : {}),
				},
				ipc: (msg: { id: string; result?: unknown; error?: string }) => acks.get(msg.id)?.(msg),
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
				detached: true,
			},
		);
		launched.push(spawned.pid);
		trackProcessGroup(spawned.pid);
		return spawned;
	};
	let proc = launch();
	let stderr = new Response(proc.stderr).text();
	const connect = () =>
		until(async () => {
			if (proc.exitCode !== null) throw new Error(await stderr);
			const text = await readFile(join(home, "daemon.json"), "utf8").catch(() => undefined);
			if (!text) return undefined;
			const record = JSON.parse(text) as { ownerSock: string; ownerToken: string; hostId: string };
			const call = openOwnerSocket(record);
			const identity = await call("host.identity");
			return identity.hostId === record.hostId ? { record, call } : undefined;
		}, 30000);
	let connected = await connect().catch(async (error) => {
		proc.kill("SIGKILL");
		await rm(home, { recursive: true, force: true });
		throw error;
	});
	const advance = (advanceMs: number) => request({ advanceMs });
	return {
		home,
		advance,
		pass: async (ms: number) => {
			await advance(ms);
			await request({ sweeps: Math.ceil(ms / SWEEP_MS) });
		},
		serveDiscord: (discord: { bindingId: string; apiBaseUrl: string }) => request({ discord }),
		reply: (reply: {
			bindingId: string;
			conversationId: string;
			threadId: string;
			markdown: string;
		}) => request({ reply }),
		get hostId() {
			return connected.record.hostId;
		},
		get pid() {
			return proc.pid;
		},
		call: async (
			method: string,
			params: Record<string, unknown> = {},
			requestId: string = Bun.randomUUIDv7(),
		) => {
			const response = await connected.call(method, params, requestId);
			if (method === "thread.entries" && params.bodies === "full")
				await recordToolReceipts(
					endpoint,
					response.entries,
					params.thread ?? params.threadId,
					connected.call,
				);
			return response;
		},
		notify: (notice: {
			threadId: string;
			noticeId: string;
			urgency: "routine" | "important" | "urgent";
			markdown: string;
			foldKey?: string;
		}) =>
			request({ notify: notice }) as Promise<{
				noticeId: string;
				seq: number;
				disposition: string;
			}>,
		crash: async () => {
			proc.kill("SIGKILL");
			await proc.exited;
		},
		restart: async () => {
			proc = launch();
			stderr = new Response(proc.stderr).text();
			connected = await connect();
		},
		stop: async () => {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
			const timer = setTimeout(() => proc.kill("SIGKILL"), 3000);
			await proc.exited;
			clearTimeout(timer);
			for (const pid of launched) {
				killProcessGroup(pid, "SIGKILL");
				untrackProcessGroup(pid);
			}
			await rm(home, { recursive: true, force: true });
		},
	};
}

export const chiefThreadId = "thr_01J9CHAN000000000000000001";
export const profileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

export const accountId = `acct_${"c".repeat(26)}`;

export async function createChief(
	host: Awaited<ReturnType<typeof startChannelHost>>,
	timezone = "UTC",
) {
	await host.call("thread.create", {
		threadId: chiefThreadId,
		accountId,
		kind: "chief",
		role: "chief",
		inferenceProfileId: profileId,
	});
	await host.call("project.op", {
		projectId: accountId,
		op: "account_init",
		args: { chiefThreadId, ownerName: "Owner", timezone },
	});
	const seat = await host.call("project.op", {
		projectId: accountId,
		op: "executive_principal_set",
		args: {
			role: "chief",
			threadId: chiefThreadId,
			audience: ["owner", "chief"],
			placement: { hostId: host.hostId, epoch: 1 },
		},
	});
	if (seat.status !== "applied")
		throw new Error(`Could not seat the Chief: ${JSON.stringify(seat)}`);
	return chiefThreadId;
}

export async function connectTelegram(
	host: Awaited<ReturnType<typeof startChannelHost>>,
	telegram: ReturnType<typeof startTelegramDouble>,
	ownerChat: number,
) {
	const created = await host.call("channel.binding.create", {
		platform: "telegram",
		label: "Owner bot",
		runtime: "local",
		secrets: { botToken: telegram.token, apiBaseUrl: telegram.apiBaseUrl },
	});
	const bindingId = String((created.binding as { bindingId: string }).bindingId);
	const link = await host.call("channel.link.begin", { bindingId });
	telegram.sendText(ownerChat, `/start ${link.code}`);
	await until(() =>
		telegram.calls.some((c) => c.method === "sendMessage" && c.body.text === "Linked to Hudson")
			? true
			: undefined,
	);
	return bindingId;
}

export interface SlackPost {
	readonly method: string;
	readonly channel: string;
	readonly text: string;
	readonly ts: string;
	readonly blocks: readonly {
		readonly elements?: readonly {
			readonly action_id: string;
			readonly value?: string;
			readonly text?: { readonly text: string };
		}[];
	}[];
}

export function startSlackDouble(owner = "U0OWNER", dm = "D0OWNER") {
	const posts: SlackPost[] = [];
	const faults = chatFaults();
	const messages = new Map<string, { text: string }>();
	const acks: string[] = [];
	const opens: string[] = [];
	const sockets = new Set<import("bun").ServerWebSocket<unknown>>();
	let nextEnvelope = 1;
	let nextTs = 1;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request, srv) {
			const url = new URL(request.url);
			const path = url.pathname;
			if (path === "/socket")
				return srv.upgrade(request) ? undefined : new Response(null, { status: 400 });
			const method = path.replace(/^\/api\//u, "");
			if (method === "apps.connections.open") {
				opens.push(request.headers.get("authorization") ?? "");
				return Response.json({ ok: true, url: `ws://127.0.0.1:${srv.port}/socket` });
			}
			const text = await request.text();
			let body: Record<string, unknown> = {};
			try {
				body = JSON.parse(text) as Record<string, unknown>;
			} catch {
				body = Object.fromEntries(new URLSearchParams(text));
			}
			if (method === "conversations.history" || method === "conversations.replies")
				return (
					faults.refused({ verb: "read", text: "" }) ??
					Response.json({
						ok: true,
						messages: [...messages]
							.reverse()
							.map(([ts, m]) => ({ type: "message", ts, bot_id: "B0HUDSON", ...m })),
					})
				);
			if (method === "chat.postMessage" || method === "chat.update") {
				const edits = method === "chat.update";
				const call = { verb: edits ? "edit" : "send", text: String(body.text ?? "") } as const;
				const refusal = faults.refused(call);
				if (refusal) return refusal;
				if (edits && !messages.has(String(body.ts)))
					return Response.json({ ok: false, error: "message_not_found" });
				const ts = edits
					? String(body.ts)
					: `${Math.floor(Date.now() / 1000)}.${String(nextTs++).padStart(6, "0")}`;
				messages.set(ts, { text: call.text });
				posts.push({
					method,
					channel: String(body.channel ?? dm),
					text: call.text,
					ts,
					blocks: (body.blocks as SlackPost["blocks"]) ?? [],
				});
				return faults.landed(call, Response.json({ ok: true, ts, channel: body.channel ?? dm }));
			}
			if (/^chat\.(?:start|append|stop)Stream$/u.test(method))
				return Response.json({
					ok: false,
					error: body.thread_ts ? "missing_recipient_team_id" : "invalid_thread_ts",
				});
			if (method === "conversations.open") return Response.json({ ok: true, channel: { id: dm } });
			if (method === "auth.test")
				return Response.json({ ok: true, user_id: "U0HUDSON", team_id: "T0TEAM" });
			return Response.json({ ok: true });
		},
		websocket: {
			open(ws) {
				sockets.add(ws);
				ws.send(JSON.stringify({ type: "hello", num_connections: 1 }));
			},
			message(_ws, message) {
				const ack = JSON.parse(String(message)) as { envelope_id?: string };
				if (ack.envelope_id) acks.push(ack.envelope_id);
			},
			close(ws) {
				sockets.delete(ws);
			},
		},
	});
	const envelope = (type: string, payload: Record<string, unknown>) => {
		const envelopeId = `env-${nextEnvelope++}`;
		const frame = JSON.stringify({
			envelope_id: envelopeId,
			type,
			payload,
			accepts_response_payload: false,
		});
		for (const ws of sockets) ws.send(frame);
		return envelopeId;
	};
	return {
		...faults,
		messages,
		apiBaseUrl: `http://127.0.0.1:${server.port}/api`,
		posts,
		acks,
		opens,
		connected: () => sockets.size > 0,
		dm(text: string) {
			return envelope("events_api", {
				type: "event_callback",
				team_id: "T0TEAM",
				event_id: `Ev${nextEnvelope}`,
				event: {
					type: "message",
					channel_type: "im",
					channel: dm,
					user: owner,
					text,
					ts: `${Date.now() / 1000}`,
				},
			});
		},
		press(label: string) {
			for (const post of [...posts].reverse()) {
				const action = post.blocks
					.flatMap((b) => b.elements ?? [])
					.find((a) => a.value !== undefined && a.text?.text === label);
				if (!action) continue;
				return envelope("interactive", {
					type: "block_actions",
					team: { id: "T0TEAM" },
					user: { id: owner },
					channel: { id: post.channel },
					message: { ts: post.ts },
					actions: [{ ...action, action_ts: `${Date.now() / 1000}` }],
				});
			}
			throw new Error(`No Slack button labelled ${label}`);
		},
		stop() {
			faults.release();
			server.stop(true);
		},
	};
}

export async function connectSlack(
	host: Awaited<ReturnType<typeof startChannelHost>>,
	slack: ReturnType<typeof startSlackDouble>,
) {
	const created = await host.call("channel.binding.create", {
		platform: "slack",
		label: "Owner workspace",
		runtime: "local",
		secrets: {
			botToken: "xoxb-local-double",
			appToken: "xapp-local-double",
			apiBaseUrl: slack.apiBaseUrl,
		},
	});
	const bindingId = String((created.binding as { bindingId: string }).bindingId);
	await until(() => (slack.connected() ? true : undefined));
	const link = await host.call("channel.link.begin", { bindingId });
	slack.dm(`link ${link.code}`);
	await until(() => (slack.posts.some((p) => p.text === "Linked to Hudson") ? true : undefined));
	return bindingId;
}
