import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import { CARRIER_REQUEST_TIMEOUT_MS, type LocalMacMessagesTransport } from "./adapters.ts";
import { CarrierFailure } from "./algebra.ts";

export interface ImsgClient {
	readonly call: (method: string, params: object) => Effect.Effect<unknown, CarrierFailure>;
	readonly messages: Queue.Queue<Record<string, unknown>, CarrierFailure>;
}

interface ImsgMessage {
	readonly guid?: string;
	readonly chat_guid?: string;
	readonly sender?: string;
	readonly text?: string;
	readonly created_at?: string;
	readonly is_from_me?: boolean;
}

const RPC_TIMEOUT_MS = 1_500;

const unavailable = (message: string) =>
	new CarrierFailure({ code: "unavailable", message, platform: "imessage" });
const ambiguous = (message: string) =>
	new CarrierFailure({ code: "ambiguous", message, platform: "imessage" });
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

const refusal = (method: string, value: unknown) => {
	const message = `imsg ${method} failed: ${JSON.stringify(value)}`;
	const data = (value as { data?: { retry_safe?: unknown } } | null)?.data;
	return data?.retry_safe === true ? unavailable(message) : ambiguous(message);
};

const addressOf = (chat: string | undefined) => chat?.split(";").at(-1);

export function imsgPacketBody(m: Record<string, unknown>): Record<string, unknown> {
	const chatGuid = String(m.chat_guid ?? "");
	const attachments = Array.isArray(m.attachments)
		? (m.attachments as Record<string, unknown>[])
		: [];
	const text = [
		typeof m.text === "string" ? m.text : "",
		...attachments.map(
			(a) =>
				`[Attachment ${String(a.transfer_name || a.mime_type || "file")}${a.missing ? " unavailable" : " on the signed-in Mac"}]`,
		),
	]
		.filter(Boolean)
		.join("\n");
	const reply = m.reply_to_guid ?? m.thread_originator_guid;
	return {
		guid: typeof m.guid === "string" && m.guid ? m.guid : String(m.id),
		sender: m.sender,
		...(typeof m.sender_name === "string" ? { displayName: m.sender_name } : {}),
		chatGuid,
		senderVerified: true,
		isGroup: typeof m.is_group === "boolean" ? m.is_group : !chatGuid.includes(";-;"),
		text,
		isFromMe: m.is_from_me === true,
		...(typeof reply === "string" && reply ? { replyToGuid: reply } : {}),
		attachments: [],
	};
}

export function startImsgClient(
	command: readonly string[],
	rpcTimeoutMs?: number,
): Effect.Effect<ImsgClient, CarrierFailure, Scope.Scope> {
	return Effect.gen(function* () {
		const messages = yield* Queue.unbounded<Record<string, unknown>, CarrierFailure>();
		const pending = new Map<number, (outcome: { ok: boolean; value: unknown }) => void>();
		let nextId = 1;
		let closed = false;
		let stdoutDone = false;
		let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
		let procRef: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;

		const clearExitDrainTimer = () => {
			if (exitDrainTimer !== undefined) {
				clearTimeout(exitDrainTimer);
				exitDrainTimer = undefined;
			}
		};

		const rejectPending = (reason: string) => {
			closed = true;
			const waiters = [...pending.values()];
			pending.clear();
			for (const settle of waiters) settle({ ok: false, value: reason });
		};

		const teardown = (reason: string) => {
			rejectPending(reason);
			Queue.failCauseUnsafe(messages, Cause.fail(unavailable(reason)));
			if (procRef && procRef.exitCode === null && !procRef.killed) {
				try {
					procRef.kill();
				} catch {}
			}
		};

		const child = yield* Effect.acquireRelease(
			Effect.try({
				try: () => {
					const proc = Bun.spawn([...command], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
					procRef = proc;
					return proc;
				},
				catch: (error) =>
					unavailable(
						`Failed starting imsg: ${error instanceof Error ? error.message : String(error)}`,
					),
			}),
			() =>
				Effect.sync(() => {
					stdoutDone = true;
					clearExitDrainTimer();
					teardown("imsg stopped");
					Queue.shutdownUnsafe(messages);
				}),
		);

		void child.exited.then(() => {
			rejectPending("imsg exited");
			if (!stdoutDone && exitDrainTimer === undefined) {
				exitDrainTimer = setTimeout(() => {
					exitDrainTimer = undefined;
					teardown("imsg exited");
				}, 50);
			}
		});

		void (async () => {
			const streamDecoder = new TextDecoder("utf-8", { fatal: false });
			let buffered = "";
			const reader = child.stdout.getReader();
			try {
				for (;;) {
					const { value: chunk, done } = await reader.read();
					if (done) {
						buffered += streamDecoder.decode();
						break;
					}
					buffered += streamDecoder.decode(chunk, { stream: true });
					for (
						let newline = buffered.indexOf("\n");
						newline >= 0;
						newline = buffered.indexOf("\n")
					) {
						const line = buffered.slice(0, newline).trim();
						buffered = buffered.slice(newline + 1);
						if (!line) continue;
						let frame: Record<string, unknown>;
						try {
							frame = JSON.parse(line) as Record<string, unknown>;
						} catch {
							continue;
						}
						if (typeof frame.id === "number" && pending.has(frame.id)) {
							const settle = pending.get(frame.id);
							pending.delete(frame.id);
							settle?.(
								frame.error === undefined
									? { ok: true, value: frame.result }
									: { ok: false, value: frame.error },
							);
						} else if (frame.method === "message") {
							const message = (frame.params as { message?: unknown } | undefined)?.message;
							if (message && typeof message === "object")
								Queue.offerUnsafe(messages, message as Record<string, unknown>);
						}
					}
				}
			} catch {
			} finally {
				stdoutDone = true;
				clearExitDrainTimer();
				teardown("imsg exited");
				try {
					reader.releaseLock();
				} catch {}
			}
		})();

		const call: ImsgClient["call"] = (method, params) =>
			Effect.suspend(() => {
				const sends = method === "send";
				// external(https://github.com/steipete/imsg/blob/main/docs/rpc.md): a send answers only after imsg has looked for the sent row, for up to eight seconds, and one whose reply is lost may still have been delivered
				const lost = sends ? ambiguous : unavailable;
				const timeoutMs = Math.max(
					1,
					rpcTimeoutMs ??
						(sends || method === "messages.search" ? CARRIER_REQUEST_TIMEOUT_MS : RPC_TIMEOUT_MS),
				);
				if (closed || child.exitCode !== null || child.killed) {
					return Effect.fail(unavailable("imsg client is closed"));
				}
				return Effect.tryPromise({
					try: (signal) =>
						new Promise<unknown>((resolve, reject) => {
							if (closed || child.exitCode !== null || child.killed) {
								reject(unavailable("imsg client is closed"));
								return;
							}
							const id = nextId++;
							let settled = false;
							let timer: ReturnType<typeof setTimeout> | undefined;
							const finish = (fn: () => void) => {
								if (settled) return;
								settled = true;
								if (timer !== undefined) {
									clearTimeout(timer);
									timer = undefined;
								}
								pending.delete(id);
								signal.removeEventListener("abort", onAbort);
								fn();
							};
							const onAbort = () => {
								finish(() => reject(lost(`imsg ${method} aborted`)));
							};
							timer = setTimeout(() => {
								finish(() => {
									teardown("imsg rpc timeout");
									reject(lost(`imsg ${method} timed out`));
								});
							}, timeoutMs);
							signal.addEventListener("abort", onAbort, { once: true });
							pending.set(id, (outcome) => {
								finish(() =>
									outcome.ok ? resolve(outcome.value) : reject(refusal(method, outcome.value)),
								);
							});
							const broken = (error: unknown) =>
								finish(() => {
									teardown("imsg stdin write failed");
									reject(unavailable(`imsg ${method} failed: ${describe(error)}`));
								});
							try {
								child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
								void Promise.resolve(child.stdin.flush()).catch(broken);
							} catch (error) {
								broken(error);
							}
						}),
					catch: (error) =>
						error instanceof CarrierFailure
							? error
							: ambiguous(`imsg ${method} failed: ${describe(error)}`),
				});
			});
		return { call, messages };
	});
}

export function imsgTransport(
	resolveClient: () => ImsgClient | undefined,
): LocalMacMessagesTransport {
	return {
		send: ({ conversation, text }) => {
			const client = resolveClient();
			if (!client) {
				return Effect.fail(unavailable("imsg client is not connected"));
			}
			// invariant(AD-32): imsg answers initialize while a send is still running, so a child that misses it is hung and is torn down without waiting out the send
			const alive = client.call("initialize", {}).pipe(Effect.catch(() => Effect.void));
			const send = client.call("send", {
				chat_guid: conversation.startsWith("imessage:") ? conversation.slice(9) : conversation,
				text,
			});
			return Effect.all([send, alive], { concurrency: "unbounded" }).pipe(
				Effect.map(([result]) => {
					const guid = (result as { guid?: unknown } | null)?.guid;
					return typeof guid === "string" && guid ? [guid] : [];
				}),
			);
		},
		find: ({ conversation, text }) => {
			const client = resolveClient();
			if (!client) return Effect.fail(unavailable("imsg client is not connected"));
			return client.call("messages.search", { query: text, match: "exact", limit: 100 }).pipe(
				Effect.map((result) =>
					((result as { messages?: readonly ImsgMessage[] } | null)?.messages ?? []).flatMap(
						(message) =>
							message.guid && addressOf(message.chat_guid) === addressOf(conversation)
								? [
										{
											id: message.guid,
											threadId: conversation,
											channelId: conversation,
											authorId: message.sender ?? "",
											author: message.sender ?? "",
											text: message.text ?? "",
											at: Date.parse(message.created_at ?? "") || 0,
											isMe: message.is_from_me === true,
										},
									]
								: [],
					),
				),
			);
		},
		openDM: (userId) => Effect.succeed(`imessage:any;-;${userId}`),
	};
}
