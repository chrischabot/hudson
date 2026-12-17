import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { canonicalBytes, canonicalJson } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	hexEncode,
	p256Verify,
	sha256,
} from "@hudson/protocol/crypto";
import { MISSION_PEER_MAX_BYTES } from "@hudson/protocol/executive";
import { AccountId, HostId, InferenceProfileId, ProjectId, ThreadId } from "@hudson/protocol/ids";
import { hostIdFromSigningKey } from "@hudson/protocol/trust";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import type { HostIdentityRecord } from "./identity.ts";
import { makeMissionBridge } from "./mission-bridge.ts";
import type { HostStoreWorkerService } from "./store.ts";

function validEndpoint(value: string | undefined) {
	if (!value) return false;
	const url = URL.parse(value);
	return (
		!!url &&
		url.protocol === "https:" &&
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash &&
		url.pathname === "/mission"
	);
}
const PublicKey = Schema.Struct({
	kty: Schema.Literal("EC"),
	crv: Schema.Literal("P-256"),
	x: Schema.String,
	y: Schema.String,
});
const Peer = Schema.Struct({
	hostId: HostId,
	socketPath: Schema.optionalKey(Schema.NonEmptyString),
	endpoint: Schema.optionalKey(Schema.NonEmptyString),
	bridge: Schema.optionalKey(Schema.Literal(true)),
	publicKey: PublicKey,
});
const MissionNetwork = Schema.Struct({
	projectId: Schema.Union([ProjectId, AccountId]),
	homeHostId: HostId,
	profileId: InferenceProfileId,
	homeEpoch: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
	ops: Schema.optionalKey(
		Schema.Struct({
			threadId: ThreadId,
			hostId: HostId,
			epoch: Schema.Int.check(Schema.isGreaterThan(0)),
		}),
	),
	peers: Schema.Array(Peer).check(Schema.isMaxLength(32)),
});
const PEER_ACTIONS = ["peer-inbox", "peer-call", "peer-part"] as const;
export type PeerAction = (typeof PEER_ACTIONS)[number];
const isPeerAction = Schema.is(Schema.Literals(PEER_ACTIONS));
const Message = Schema.Struct({
	source: HostId,
	target: HostId,
	project: Schema.Union([ProjectId, AccountId]),
	action: Schema.Literals([
		"agents",
		"principal-tool",
		"principal-mount",
		"worker-observation",
		"run-observed",
		"room-offer",
		"room-wakes",
		"room-cards",
		"events-report",
		"events-routes",
		"principal-role",
		"principal-fence",
		"principal-location",
		"principal-reserve",
		"publication",
		"publication-alive",
		"dream-context",
		"investigator-slice",
		"investigator-receipt",
		"source-mask",
		"source-read",
		"owner-log",
		"payment-settle",
		"source-forget",
		"home-route",
		"deliver",
		"work-deliver",
		"command",
		"move",
		"inspect",
		"location",
		"move-key",
		"move-seed",
		"move-arbiter",
		"move-preflight",
		"home-checkpoint-begin",
		"home-checkpoint-part",
		"home-checkpoint-publish",
		"home-move-check",
		"home-move-part",
		"home-move-stage",
		"home-move-adopt",
		"home-move-manifest",
		"home-move-proof",
		"move-part",
		"move-cancel",
		"move-stage",
		"move-activate",
		"project-preferences",
		...PEER_ACTIONS,
	]),
	body: Schema.Record(Schema.String, Schema.Json),
	nonce: Schema.NonEmptyString,
	expires: Schema.Int,
});
type Packet = typeof Message.Type;
const Signed = Schema.Struct({ message: Message, signature: Schema.String });
const MISSION_PEER_MAX_SEEN_NONCES = 10_000;
const NONCE_KV_PREFIX = "mission_nonce:";
const NONCE_KV_END = "mission_nonce;";
const denial = () =>
	new HostCallError({ code: "forbidden", message: "Mission peer is outside the project binding." });
const invalid = () =>
	new HostCallError({ code: "invalid", message: "Invalid mission transport packet." });
const unavailable = () =>
	new HostCallError({ code: "unavailable", message: "The mission host is offline." });
const replySchema = Schema.Struct({
	result: Schema.Record(Schema.String, Schema.Json),
	signature: Schema.String,
});
async function readBoundedResponseJson(res: Response): Promise<unknown> {
	const contentLength = res.headers.get("content-length");
	if (contentLength !== null) {
		const declared = Number(contentLength);
		if (Number.isFinite(declared) && declared > MISSION_PEER_MAX_BYTES) {
			await res.body?.cancel().catch(() => {});
			throw unavailable();
		}
	}
	if (!res.body) throw unavailable();
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			totalBytes += value.byteLength;
			if (totalBytes > MISSION_PEER_MAX_BYTES) {
				await reader.cancel().catch(() => {});
				throw unavailable();
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return JSON.parse(new TextDecoder().decode(combined));
}
type Handler = (
	project: string,
	source: string,
	action: Packet["action"],
	body: Record<string, unknown>,
) => Effect.Effect<Record<string, unknown>, HostCallError>;
type PeerHandler = (
	account: string,
	source: string,
	action: PeerAction,
	body: Readonly<Record<string, unknown>>,
) => Effect.Effect<Record<string, unknown>, HostCallError>;
export function makeMissionNetwork(
	store: HostStoreWorkerService,
	identity: HostIdentityRecord,
	home: string,
	missionHandler: Handler,
) {
	let peerHandler: PeerHandler | undefined;
	const handle: Handler = (project, source, action, body) =>
		!isPeerAction(action)
			? missionHandler(project, source, action, body)
			: peerHandler
				? peerHandler(project, source, action, body)
				: Effect.fail(unavailable());
	const seenNonces = new Map<string, number>();
	const bridge = makeMissionBridge();
	const lookup = (project: string) =>
		store.getKv(`mission_network:${project}`).pipe(
			Effect.mapError(unavailable),
			Effect.flatMap((value) =>
				Schema.decodeUnknownEffect(MissionNetwork)(value).pipe(Effect.mapError(denial)),
			),
		);
	const hintSchema = Schema.Struct({
		homeHostId: HostId,
		homeEpoch: Schema.Int.check(Schema.isGreaterThan(0)),
	});
	const adopt = (project: string, authority: string, hint: unknown) =>
		Effect.gen(function* () {
			if (!Schema.is(hintSchema)(hint)) return;
			const now = yield* Clock.currentTimeMillis;
			yield* store
				.write((tx) => {
					const row = tx.get<{ value_json: string }>(
						"SELECT value_json FROM kv WHERE key=?",
						`mission_network:${project}`,
					);
					if (!row) return;
					const config = Schema.decodeUnknownSync(MissionNetwork)(JSON.parse(row.value_json));
					if (
						config.homeHostId !== authority ||
						hint.homeEpoch <= (config.homeEpoch ?? 1) ||
						(hint.homeHostId !== identity.hostId &&
							!config.peers.some((p) => p.hostId === hint.homeHostId))
					)
						return;
					tx.run(
						"UPDATE kv SET value_json=json_set(value_json,'$.homeHostId',?,'$.homeEpoch',?),revision=revision+1,updated_ms=? WHERE key=?",
						hint.homeHostId,
						hint.homeEpoch,
						now,
						`mission_network:${project}`,
					);
				})
				.pipe(Effect.mapError(unavailable));
		});
	const enroll = (raw: unknown, createOnly = false) =>
		Effect.gen(function* () {
			const config = yield* Schema.decodeUnknownEffect(MissionNetwork)(raw, {
				onExcessProperty: "error",
			}).pipe(Effect.mapError(invalid));
			if (
				config.peers.some(
					(p) =>
						hostIdFromSigningKey(p.publicKey) !== p.hostId ||
						(p.bridge
							? p.socketPath !== undefined || p.endpoint !== undefined
							: p.socketPath !== undefined
								? !isAbsolute(p.socketPath) || p.endpoint !== undefined
								: !validEndpoint(p.endpoint)) ||
						p.hostId === identity.hostId,
				) ||
				new Set(config.peers.map((p) => p.hostId)).size !== config.peers.length ||
				(config.homeHostId !== identity.hostId &&
					!config.peers.some((p) => p.hostId === config.homeHostId))
			)
				return yield* invalid();
			if (createOnly) {
				const compatible = yield* store
					.write((tx, now) => {
						const key = `mission_network:${config.projectId}`;
						tx.run(
							"INSERT OR IGNORE INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?)",
							key,
							canonicalJson(config),
							now,
						);
						const row = tx.get<{ value_json: string }>(
							"SELECT value_json FROM kv WHERE key=?",
							key,
						);
						if (!row) throw unavailable();
						const existing = Schema.decodeUnknownSync(MissionNetwork)(JSON.parse(row.value_json));
						return (
							existing.profileId === config.profileId &&
							existing.homeHostId === config.homeHostId &&
							canonicalJson(existing.ops ?? null) === canonicalJson(config.ops ?? null)
						);
					})
					.pipe(Effect.mapError(unavailable));
				if (!compatible) return yield* invalid();
			} else
				yield* store
					.setKv(`mission_network:${config.projectId}`, config)
					.pipe(Effect.mapError(unavailable));
			return { hostId: identity.hostId, projectId: config.projectId };
		});
	const receive = (raw: unknown) =>
		Effect.gen(function* () {
			const { message, signature } = yield* Schema.decodeUnknownEffect(Signed)(raw, {
				onExcessProperty: "error",
			}).pipe(Effect.mapError(invalid));
			const now = yield* Clock.currentTimeMillis;
			const config = yield* lookup(message.project);
			const peer = config.peers.find((p) => p.hostId === message.source);
			if (
				!peer ||
				message.target !== identity.hostId ||
				message.expires <= now ||
				message.expires > now + 60000 ||
				!p256Verify(
					peer.publicKey,
					canonicalBytes(["hudson/mission/request", message]),
					base64UrlDecode(signature),
					"raw",
				)
			)
				return yield* denial();
			for (const [seenKey, exp] of seenNonces) {
				if (exp <= now) seenNonces.delete(seenKey);
			}
			const nonceKey = `${message.source}\0${message.nonce}`;
			if (seenNonces.has(nonceKey)) return yield* denial();
			if (seenNonces.size >= MISSION_PEER_MAX_SEEN_NONCES)
				return yield* new HostCallError({
					code: "busy",
					message: "Mission peer replay cache is full.",
				});
			seenNonces.set(nonceKey, message.expires);
			const kvKey = `${NONCE_KV_PREFIX}${hexEncode(sha256(new TextEncoder().encode(nonceKey)))}`;
			const accepted = yield* store
				.write((tx) => {
					tx.run(
						"DELETE FROM kv WHERE key >= ? AND key < ? AND CAST(value_json AS INTEGER) <= ?",
						NONCE_KV_PREFIX,
						NONCE_KV_END,
						now,
					);
					const inserted = tx.run(
						"INSERT OR IGNORE INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)",
						kvKey,
						String(message.expires),
						now,
					);
					return inserted.changes === 1;
				})
				.pipe(
					Effect.tapError(() =>
						Effect.sync(() => {
							seenNonces.delete(nonceKey);
						}),
					),
					Effect.mapError(unavailable),
				);
			if (!accepted) return yield* denial();
			const result = yield* handle(message.project, message.source, message.action, message.body);
			return {
				result,
				signature: base64UrlEncode(
					identity.signEs256(canonicalBytes(["hudson/mission/reply", message, result])),
				),
			};
		});
	const exchange = (
		project: string,
		target: string,
		action: Packet["action"],
		body: Record<string, unknown>,
	) =>
		Effect.gen(function* () {
			if (target === identity.hostId) return yield* handle(project, target, action, body);
			const config = yield* lookup(project);
			const peer = config.peers.find((p) => p.hostId === target);
			if (!peer) return yield* denial();
			const now = yield* Clock.currentTimeMillis;
			const message = {
				source: identity.hostId,
				target,
				project,
				action,
				body,
				nonce: yield* mintUuidv7,
				expires: now + 30000,
			};
			const signed = {
				message,
				signature: base64UrlEncode(
					identity.signEs256(canonicalBytes(["hudson/mission/request", message])),
				),
			};
			const verified = (raw: unknown) => {
				const reply = Schema.decodeUnknownSync(replySchema)(raw);
				if (
					!p256Verify(
						peer.publicKey,
						canonicalBytes(["hudson/mission/reply", message, reply.result]),
						base64UrlDecode(reply.signature),
						"raw",
					)
				)
					throw denial();
				return reply.result;
			};
			const fail = (err: unknown) => (err instanceof HostCallError ? err : unavailable());
			if (peer.bridge || action === "move" || action.startsWith("move-") || action === "location") {
				const reply = yield* bridge.post(target, message.nonce, message.expires, signed);
				if (reply !== undefined)
					return yield* Effect.try({ try: () => verified(reply), catch: fail });
			}
			if (peer.bridge) return yield* unavailable();
			return yield* Effect.tryPromise({
				try: async () => {
					const res = await fetch(peer.endpoint ?? "http://localhost/mission", {
						...(peer.socketPath ? { unix: peer.socketPath } : {}),
						method: "POST",
						redirect: "error",
						signal: AbortSignal.timeout(15000),
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(signed),
					});
					if (!res.ok) throw res.status === 403 && isPeerAction(action) ? denial() : unavailable();
					return verified(await readBoundedResponseJson(res));
				},
				catch: fail,
			});
		});
	const send = (
		project: string,
		target: string,
		action: Packet["action"],
		body: Record<string, unknown>,
	) =>
		Effect.gen(function* () {
			const res = yield* exchange(project, target, action, body);
			if (res.code === "wrong_home" && action !== "deliver" && !action.startsWith("move-")) {
				yield* adopt(project, target, res.current);
				if (action !== "command") return yield* unavailable();
			}
			return res;
		});
	return Effect.gen(function* () {
		const socketPath = join(home, "mission.sock");
		yield* Effect.acquireRelease(
			Effect.try({
				try: () => {
					if (existsSync(socketPath)) {
						if (!lstatSync(socketPath).isSocket()) throw invalid();
						unlinkSync(socketPath);
					}
					const server = Bun.serve({
						unix: socketPath,
						maxRequestBodySize: MISSION_PEER_MAX_BYTES,
						async fetch(req) {
							if (req.method !== "POST" || new URL(req.url).pathname !== "/mission")
								return new Response(null, { status: 404 });
							try {
								const raw = await req.json();
								const outcome = await Effect.runPromise(receive(raw).pipe(Effect.result));
								return outcome._tag === "Success"
									? Response.json(outcome.success)
									: new Response(null, {
											status:
												outcome.failure.code === "unavailable" || outcome.failure.code === "busy"
													? 503
													: 403,
										});
							} catch {
								return new Response(null, { status: 400 });
							}
						},
					});
					chmodSync(socketPath, 0o600);
					return server;
				},
				catch: unavailable,
			}),
			(server) => Effect.promise(() => server.stop(true)),
		);
		return {
			enroll,
			adopt,
			lookup,
			send,
			answerPeers: (handler: PeerHandler) => {
				peerHandler = handler;
			},
			bridge: {
				attach: bridge.attach,
				close: bridge.close,
				attached: bridge.attached,
				next: bridge.next,
				settle: bridge.settle,
				apply: receive,
			},
			socketPath,
			publicKey: identity.signingPublicJwk,
		};
	});
}
