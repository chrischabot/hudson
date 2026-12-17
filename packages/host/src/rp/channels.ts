import type { MirrorFrame } from "@hudson/channels";
import { sha256Hex } from "@hudson/protocol/canonical";
import { derivedKey } from "@hudson/protocol/crypto";
import { rpMethodTable } from "@hudson/protocol/rp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mapStoreErr } from "../call-support.ts";
import type { HostChannelsService } from "../channels-runtime.ts";
import { HostCallError } from "../errors.ts";
import type { RpDaemonDispatcherDeps, RpHandler, RpHandlers } from "./context.ts";

const decode = (method: string, params: unknown) =>
	Schema.decodeUnknownEffect(rpMethodTable[method]?.params as Schema.Codec<unknown>)(params).pipe(
		Effect.map((value) => value as Record<string, unknown>),
		Effect.mapError(
			(error) => new HostCallError({ code: "invalid", message: `${method}: ${error.message}` }),
		),
	);

const unavailable = new HostCallError({
	code: "unavailable",
	message: "Channels are not running on this host.",
});

const ownerChat = (deps: RpDaemonDispatcherDeps, channels: HostChannelsService) =>
	Effect.gen(function* () {
		const spoken = yield* deps.store
			.read((tx) =>
				tx.get<{ readonly bindingId: string; readonly conversationId: string }>(
					"SELECT json_extract(sender_json,'$.bindingId') AS bindingId, json_extract(sender_json,'$.conversationId') AS conversationId FROM deliveries WHERE json_extract(sender_json,'$.origin') = 'channel' AND json_extract(sender_json,'$.principalKind') = 'owner' ORDER BY received_ms DESC LIMIT 1",
				),
			)
			.pipe(Effect.mapError(mapStoreErr));
		if (spoken) return spoken;
		const { local } = channels;
		const owner = yield* local.gateway.storage
			.read((state) =>
				Effect.succeed(
					[...state.identities.values()]
						.filter(
							(identity) =>
								identity.principalKind === "owner" &&
								state.bindings.get(identity.bindingId)?.status === "active",
						)
						.sort((a, b) => b.linkedAt - a.linkedAt || a.bindingId.localeCompare(b.bindingId))[0],
				),
			)
			.pipe(Effect.mapError(toHostError));
		const adapter = owner ? yield* local.gateway.adapters.get(owner.bindingId) : undefined;
		if (!owner || !adapter)
			return yield* new HostCallError({
				code: "not_found",
				message: "The owner has not linked a channel on this host.",
			});
		const dm = yield* adapter
			.perform({
				kind: "openDM",
				bindingId: owner.bindingId,
				generation: adapter.generation,
				userId: owner.platformUserId,
			})
			.pipe(Effect.mapError(toHostError));
		if (dm.kind !== "room" || !dm.room) return yield* unavailable;
		return { bindingId: owner.bindingId, conversationId: dm.room };
	});

const channelTool = (
	deps: RpDaemonDispatcherDeps,
	channels: HostChannelsService,
	call: Record<string, unknown>,
) =>
	Effect.gen(function* () {
		const { local } = channels;
		const tool = String(call.tool);
		if (tool === "owner") return yield* ownerChat(deps, channels);
		const args = call.args as Record<string, string | number | undefined>;
		const bindingId = typeof args.bindingId === "string" ? args.bindingId : undefined;
		if (tool === "status") {
			const bindings = yield* local.bindings().pipe(Effect.mapError(toHostError));
			return bindings
				.filter((b) => bindingId === undefined || b.bindingId === bindingId)
				.map((b) => ({
					bindingId: b.bindingId,
					platform: b.platform,
					label: b.label,
					status: b.status,
					listenerLive: b.listenerLive,
				}));
		}
		if (!bindingId || !(yield* local.owns(bindingId).pipe(Effect.mapError(toHostError))))
			return yield* new HostCallError({
				code: "not_found",
				message: `Channel binding ${bindingId ?? ""} is not served by this host.`,
			});
		if (tool === "contact") {
			return yield* local.gateway.contacts
				.describeRecipient(bindingId, String(args.recipient))
				.pipe(Effect.mapError(toHostError));
		}
		if (tool === "handoff") {
			yield* local.gateway.delivery
				.setRoute({
					bindingId,
					matchKind: "conversation",
					matchValue: String(args.conversationId),
					targetKind: "manager",
					targetId: String(args.projectId),
				})
				.pipe(Effect.mapError(toHostError));
			return { routed: true, projectId: String(args.projectId) };
		}
		const adapter = yield* local.gateway.adapters.get(bindingId);
		if (!adapter) return yield* unavailable;
		const page = yield* adapter
			.perform({
				kind: "history",
				bindingId,
				generation: adapter.generation,
				conversation: String(args.conversationId),
				scope: args.scope === "room" ? "room" : "conversation",
				options: {
					direction: args.direction === "forward" ? "forward" : "backward",
					limit: typeof args.limit === "number" ? args.limit : 20,
					...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}),
				},
			})
			.pipe(Effect.mapError(toHostError));
		return page.kind === "history"
			? { messages: page.messages, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }
			: { messages: [] };
	});

const toHostError = (error: { readonly message: string; readonly code?: string }) =>
	new HostCallError({
		code: error.code === "binding_not_found" ? "not_found" : "unavailable",
		message: error.message,
	});

const STAGED_PREFIX = "blob/";
const STAGE_CHUNK_BYTES = 4 * 1024 * 1024;

export const makeChannelsHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const channels = deps.channels;
	const stagedBytes = (sha256: string, bytes: number, name: string) =>
		Effect.gen(function* () {
			const stored = deps.blobs.stat(sha256);
			if (!stored || stored.bytes !== bytes)
				return yield* new HostCallError({
					code: "not_found",
					message: `The file ${name} is not staged on this host; adopt its bytes before sending it.`,
				});
			return stored;
		});
	const withFileBytes = (frame: MirrorFrame) =>
		Effect.gen(function* () {
			if ((frame.t !== "post" && frame.t !== "stream.close") || !frame.files?.length) return frame;
			const files = yield* Effect.forEach(frame.files, (file) => {
				const filename = file.filename ?? (file as { readonly name?: string }).name ?? file.sha256;
				return file.data
					? Effect.succeed({ ...file, filename })
					: stagedBytes(file.sha256, file.bytes, filename).pipe(
							Effect.andThen(deps.blobs.readRange(file.sha256, 0, file.bytes)),
							Effect.map((data) => ({ ...file, filename, data })),
						);
			});
			return { ...frame, files };
		});
	const uploadGatewayFiles = (frame: MirrorFrame) =>
		Effect.gen(function* () {
			if (!channels || (frame.t !== "post" && frame.t !== "stream.close") || !frame.files?.length)
				return frame;
			const files = yield* Effect.forEach(frame.files, (file) =>
				Effect.gen(function* () {
					const filename =
						file.filename ?? (file as { readonly name?: string }).name ?? file.sha256;
					const bytes =
						file.data ??
						(yield* stagedBytes(file.sha256, file.bytes, filename).pipe(
							Effect.andThen(deps.blobs.readRange(file.sha256, 0, file.bytes)),
						));
					const uploaded = yield* channels.uploadGatewayFile({
						sha256: file.sha256,
						mimeType: file.mimeType,
						bytes,
					});
					const { data: _data, ...rest } = file;
					return { ...rest, filename, r2Key: uploaded.r2Key };
				}),
			);
			return { ...frame, files };
		});
	const output: RpHandler = ({ method, params, threadId }) =>
		Effect.gen(function* () {
			if (!channels) return yield* unavailable;
			const p = yield* decode(method, params);
			const bindingId = String(p.bindingId);
			const frame = p.frame as MirrorFrame;
			const local = yield* channels.local.owns(bindingId).pipe(Effect.mapError(toHostError));
			const prepared = local ? yield* withFileBytes(frame) : yield* uploadGatewayFiles(frame);
			const ack = yield* channels.deliverChannelOutput({
				threadId,
				bindingId,
				frame: prepared,
				requestId: String(p.requestId),
			});
			return { ...ack };
		});
	return {
		"channel.output": output,
		"channel.mirror.origin": () => Effect.succeed({ origin: channels?.appOrigin() ?? null }),
		"agent.notify": ({ method, params, threadId }) =>
			Effect.gen(function* () {
				if (!channels) return yield* unavailable;
				const p = yield* decode(method, params);
				const input = p.input as {
					readonly urgency: "routine" | "important" | "urgent";
					readonly markdown: string;
					readonly fold_key?: string;
					readonly link?: string;
				};
				const notice = yield* channels.notify({
					threadId,
					noticeId: `ntc_${derivedKey("hudson/agent-notice/v1", threadId, String(p.requestId))}`,
					urgency: input.urgency,
					markdown: input.markdown,
					...(input.fold_key ? { foldKey: input.fold_key } : {}),
					...(input.link ? { link: input.link } : {}),
				});
				return {
					status: "applied",
					seq: notice.seq,
					result: { noticeId: notice.noticeId, disposition: notice.disposition },
				};
			}),
		"channel.tool": ({ method, params }) =>
			Effect.gen(function* () {
				if (!channels) return yield* unavailable;
				const p = yield* decode(method, params);
				return { result: yield* channelTool(deps, channels, p.call as Record<string, unknown>) };
			}),
		"channel.file.stage": ({ method, params, connection }) =>
			Effect.gen(function* () {
				const p = (yield* decode(method, params)) as {
					readonly attachmentId: string;
					readonly kind: "image" | "file" | "audio" | "voice" | "video";
					readonly mimeType: string;
					readonly bytes: number;
					readonly sha256: string;
					readonly name?: string;
				};
				if (!deps.blobs.stat(p.sha256)) {
					const chunks: Uint8Array[] = [];
					for (let offset = 0; offset < p.bytes || chunks.length === 0; ) {
						const read = yield* connection.call("blob.read", {
							hash: p.sha256,
							offset,
							length: Math.min(STAGE_CHUNK_BYTES, p.bytes - offset),
						});
						const chunk = Buffer.from(
							String((read.result as { dataBase64Url?: unknown }).dataBase64Url ?? ""),
							"base64url",
						);
						chunks.push(chunk);
						offset += chunk.byteLength;
						if (chunk.byteLength === 0) break;
					}
					const data = new Uint8Array(Buffer.concat(chunks));
					if (data.byteLength !== p.bytes || sha256Hex(data) !== p.sha256)
						return yield* new HostCallError({
							code: "invalid",
							message: `The staged bytes for ${p.name ?? p.attachmentId} do not match their size and digest.`,
						});
					yield* deps.blobs.publish(data, p.mimeType).pipe(Effect.mapError(mapStoreErr));
				}
				yield* stagedBytes(p.sha256, p.bytes, p.name ?? p.attachmentId);
				return {
					attachmentId: p.attachmentId,
					kind: p.kind,
					mimeType: p.mimeType,
					bytes: p.bytes,
					sha256: p.sha256,
					...(p.name !== undefined ? { name: p.name } : {}),
					r2Key: `${STAGED_PREFIX}${p.sha256}`,
				};
			}),
	};
};
