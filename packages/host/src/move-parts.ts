import { existsSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlDecode, base64UrlEncode, randomBytes } from "@hudson/protocol/crypto";
import { hpkeOpen, hpkeSeal, openObject, sealObject } from "@hudson/protocol/hpke";
import { atomicPublishSync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import type { makeMissionNetwork } from "./mission-peer.ts";
import type { HostSchedulerService } from "./scheduler.ts";
import type { HostEdgeUplinkService } from "./uplink.ts";

export const MOVE_BLOCK_BYTES = 65536;
const MOVE_PART_BYTES = 8 * 1024 * 1024;
const SEAL_OVERHEAD = 28;
const KEY_INFO = "hudson/move-parts/key/v1";
const hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const b64 = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/u));

export const MoveR2Parts = Schema.Struct({
	blob: Schema.String.check(Schema.isPattern(/^blb_[A-Za-z0-9_-]{16,64}$/u)),
	partBytes: Schema.Int.check(Schema.isGreaterThan(0)),
	parts: Schema.Array(hash).check(Schema.isMinLength(1)),
	enc: b64,
	key: b64,
});
export type MoveR2Parts = typeof MoveR2Parts.Type;

export interface MoveEdge {
	readonly uplink: HostEdgeUplinkService;
	readonly accountId: string;
}

export interface MissionMoveHooks {
	readonly onMoveWake?: () => void;
	readonly onMissionWake?: () => void;
	readonly onDeliveryWake?: () => void;
	readonly scheduler?: HostSchedulerService;
	readonly edge?: () => MoveEdge | undefined;
}

type Network = Effect.Success<ReturnType<typeof makeMissionNetwork>>;
type Incoming = {
	readonly id: string;
	readonly size: number;
	readonly r2?: MoveR2Parts | undefined;
};

const fail = (code: HostCallError["code"], message: string) => new HostCallError({ code, message });
const invalid = () => fail("invalid", "Invalid mission transfer.");
const utf8 = (text: string) => new TextEncoder().encode(text);
const partAad = (id: string, index: number, count: number) => utf8(`${id}:${index}:${count}`);
const io = <A>(run: () => Promise<A>) =>
	Effect.tryPromise({
		try: run,
		catch: (e) =>
			e instanceof HostCallError
				? e
				: fail("unavailable", e instanceof Error ? e.message : "Move parts are unavailable."),
	});
const VerifiedParts = Schema.Record(Schema.String, hash);

export const canPull = (net: Network, project: string, source: string) =>
	Effect.gen(function* () {
		const peer = (yield* net.lookup(project)).peers.find((p) => p.hostId === source);
		if (!peer) return false;
		return peer.bridge !== true || net.bridge.attached(source, yield* Clock.currentTimeMillis);
	});

export function makeMoveParts(
	edge: (() => MoveEdge | undefined) | undefined,
	recipientPrivateKey: Uint8Array,
) {
	const linked = Effect.suspend(() => {
		const e = edge?.();
		return e
			? Effect.succeed(e)
			: Effect.fail(
					fail(
						"unavailable",
						"The destination cannot reach the source and this host is not linked to the control plane, so the move has no route.",
					),
				);
	});
	const refused = (what: string, res: Response) =>
		io(() => res.text()).pipe(
			Effect.orElseSucceed(() => ""),
			Effect.flatMap((text) =>
				Effect.fail(
					fail(
						res.status === 403 || res.status === 401 ? "not_authorised" : "unavailable",
						`The control plane refused the move ${what} (${res.status}${text ? `: ${text.slice(0, 160)}` : ""}).`,
					),
				),
			),
		);

	const dispose = (r2: { readonly blob: string } | undefined) =>
		Effect.gen(function* () {
			const e = r2 ? edge?.() : undefined;
			if (!r2 || !e) return;
			yield* e.uplink
				.authorizedFetch({ method: "DELETE", path: `/v1/blobs/${r2.blob}` })
				.pipe(Effect.ignore);
		});

	const upload = (id: string, path: string, size: number, recipient: Uint8Array) =>
		Effect.gen(function* () {
			const e = yield* linked;
			const count = Math.ceil(size / MOVE_PART_BYTES);
			const key = randomBytes(32);
			const wrapped = yield* hpkeSeal({
				recipientPublicKey: recipient,
				kem: "x25519",
				info: KEY_INFO,
				aad: utf8(id),
				plaintext: key,
			}).pipe(Effect.mapError(invalid));
			const created = yield* e.uplink.authorizedFetch({
				method: "POST",
				path: `/v1/accounts/${encodeURIComponent(e.accountId)}/blobs`,
				body: { expectedBytes: size + count * SEAL_OVERHEAD, expectedParts: count },
			});
			if (created.status !== 201) return yield* refused("parts grant", created);
			const grant = yield* io(() => created.json()).pipe(
				Effect.flatMap((raw) =>
					Schema.decodeUnknownEffect(Schema.Struct({ blobId: MoveR2Parts.fields.blob }))(raw),
				),
				Effect.mapError(invalid),
			);
			const r2 = { blob: grant.blobId, partBytes: MOVE_PART_BYTES, parts: [] as string[] };
			yield* Effect.gen(function* () {
				for (let index = 0; index < count; index++) {
					const at = index * MOVE_PART_BYTES;
					const plain = new Uint8Array(
						yield* io(() =>
							Bun.file(path)
								.slice(at, Math.min(size, at + MOVE_PART_BYTES))
								.arrayBuffer(),
						),
					);
					const sealed = yield* sealObject({
						key,
						aad: partAad(id, index, count),
						plaintext: plain,
					}).pipe(Effect.mapError(invalid));
					r2.parts.push(sha256Hex(sealed));
					const put = yield* e.uplink.authorizedFetch({
						method: "PUT",
						path: `/v1/blobs/${grant.blobId}/parts/${index}`,
						body: sealed,
					});
					if (put.status !== 204) return yield* refused(`part ${index}`, put);
				}
			}).pipe(Effect.tapError(() => dispose(r2)));
			return {
				...r2,
				enc: base64UrlEncode(wrapped.enc),
				key: base64UrlEncode(wrapped.ciphertext),
			} satisfies MoveR2Parts;
		});

	const write = (
		out: Awaited<ReturnType<typeof open>>,
		bytes: Uint8Array,
		at: number,
	): Effect.Effect<void, HostCallError> =>
		io(async () => {
			let pos = 0;
			while (pos < bytes.length) {
				const r = await out.write(bytes, pos, bytes.length - pos, at + pos);
				if (!r.bytesWritten) throw invalid();
				pos += r.bytesWritten;
			}
		});

	const pullDirect = (
		path: string,
		h: Incoming,
		pull: (at: number) => Effect.Effect<Record<string, unknown>, HostCallError>,
	) =>
		Effect.scoped(
			Effect.gen(function* () {
				const out = yield* Effect.acquireRelease(
					io(() => open(path, "w", 0o600)),
					(f) => Effect.promise(() => f.close()),
				);
				for (let at = 0; at < h.size; at += MOVE_BLOCK_BYTES) {
					const bytes = base64UrlDecode(String((yield* pull(at)).data));
					if (bytes.length !== Math.min(MOVE_BLOCK_BYTES, h.size - at)) return yield* invalid();
					yield* write(out, bytes, at);
				}
				yield* io(() => out.sync());
			}),
		);

	const download = (path: string, h: Incoming, r2: MoveR2Parts) =>
		Effect.gen(function* () {
			const e = yield* linked;
			const count = r2.parts.length;
			if (count !== Math.ceil(h.size / r2.partBytes)) return yield* invalid();
			const key = yield* Effect.try({
				try: () => ({ enc: base64UrlDecode(r2.enc), ciphertext: base64UrlDecode(r2.key) }),
				catch: invalid,
			}).pipe(
				Effect.flatMap((box) =>
					hpkeOpen({
						recipientKey: recipientPrivateKey,
						kem: "x25519",
						info: KEY_INFO,
						aad: utf8(h.id),
						box,
					}).pipe(Effect.mapError(invalid)),
				),
			);
			if (key.length !== 32) return yield* invalid();
			const ledger = join(dirname(path), "incoming.parts.json");
			const verified: Record<string, string> = existsSync(ledger)
				? yield* io(() => readFile(ledger, "utf8")).pipe(
						Effect.flatMap((text) =>
							Schema.decodeUnknownEffect(Schema.fromJsonString(VerifiedParts))(text),
						),
						Effect.orElseSucceed(() => ({})),
					)
				: {};
			yield* Effect.scoped(
				Effect.gen(function* () {
					const out = yield* Effect.acquireRelease(
						io(() => open(path, existsSync(path) ? "r+" : "w+", 0o600)),
						(f) => Effect.promise(() => f.close()),
					);
					for (let index = 0; index < count; index++) {
						const at = index * r2.partBytes;
						const plainBytes = Math.min(r2.partBytes, h.size - at);
						const kept = verified[String(index)];
						if (kept !== undefined) {
							const retained = new Uint8Array(plainBytes);
							const read = yield* io(() => out.read(retained, 0, plainBytes, at));
							// invariant(AD-21 M4): a resumed transfer re-measures every part it kept and refetches any whose bytes diverged from the digest recorded when the part was verified.
							if (read.bytesRead === plainBytes && sha256Hex(retained) === kept) continue;
						}
						const sealedBytes = plainBytes + SEAL_OVERHEAD;
						const sealedAt = at + index * SEAL_OVERHEAD;
						const res = yield* e.uplink.authorizedFetch({
							method: "GET",
							path: `/v1/blobs/${r2.blob}`,
							headers: { range: `bytes=${sealedAt}-${sealedAt + sealedBytes - 1}` },
						});
						if (res.status !== 206 && !(res.status === 200 && count === 1))
							return yield* refused(`part ${index}`, res);
						const sealed = new Uint8Array(yield* io(() => res.arrayBuffer()));
						// invariant(AD-21 M4): the destination checks each fetched part against the digest the source signed into the move header before it decrypts or keeps a byte of it.
						if (sealed.length !== sealedBytes || sha256Hex(sealed) !== r2.parts[index])
							return yield* fail(
								"invalid",
								`Move part ${index} does not match the digest the source recorded.`,
							);
						const plain = yield* openObject({
							key,
							aad: partAad(h.id, index, count),
							sealed,
						}).pipe(Effect.mapError(invalid));
						if (plain.length !== plainBytes) return yield* invalid();
						yield* write(out, plain, at);
						yield* io(() => out.sync());
						verified[String(index)] = sha256Hex(plain);
						yield* Effect.try({
							try: () => atomicPublishSync(ledger, utf8(canonicalJson(verified)), dirname(path)),
							catch: () => fail("unavailable", "Could not record a verified move part."),
						});
					}
					yield* io(() => out.truncate(h.size));
					yield* io(() => out.sync());
				}),
			);
		});

	const receive = (
		path: string,
		h: Incoming,
		pull: (at: number) => Effect.Effect<Record<string, unknown>, HostCallError>,
	) => (h.r2 ? download(path, h, h.r2) : pullDirect(path, h, pull));

	return { upload, receive, dispose };
}
