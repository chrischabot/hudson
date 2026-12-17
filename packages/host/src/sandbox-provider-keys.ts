import { canonicalBytes, canonicalJson } from "@hudson/protocol/canonical";
import { base64UrlDecode, base64UrlEncode } from "@hudson/protocol/crypto";
import { hpkeOpen, hpkeSeal } from "@hudson/protocol/hpke";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { HostCallError, type HostStoreError } from "./errors.ts";
import type { HostIdentityRecord } from "./identity.ts";
import { type FlyAccess, flyApp, flyEndpoint } from "./sandbox-fly.ts";
import type { HostStoreWorkerService } from "./store.ts";

const PROVIDER_KEY_INFO = "hudson/sandbox-provider-key/v1";
const providerKeyAddress = (provider: string) => `sandbox.provider:${provider}`;
const HEAD_PREFIX = "sandbox.provider.head:";
const headAddress = (provider: string) => `${HEAD_PREFIX}${provider}`;
const ackAddress = (target: string, provider: string) =>
	`sandbox.provider.ack:${target}:${provider}`;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export const validProviderKey = (provider: string, raw: unknown) =>
	provider === "docker"
		? Effect.fail(
				new HostCallError({ code: "invalid", message: "Docker sandboxes need no provider key" }),
			)
		: typeof raw === "string" && raw !== "" && raw.trim() === raw && !/[^\x20-\x7e]/u.test(raw)
			? Effect.succeed(raw)
			: Effect.fail(
					new HostCallError({
						code: "invalid",
						message: "A provider key is one line of printable ASCII",
					}),
				);

export interface ReplicaHead {
	readonly provider: string;
	readonly revision: number;
	readonly source: string;
	readonly action: "set" | "remove";
}

interface ReplicaChange extends ReplicaHead {
	readonly key?: string;
}

const newer = (change: ReplicaHead, head: ReplicaHead | undefined) =>
	head === undefined ||
	change.revision > head.revision ||
	(change.revision === head.revision && change.source > head.source);

const readHead = (tx: Pick<SqliteSyncTx, "get">, provider: string) => {
	const row = tx.get<{ readonly value_json: string }>(
		"SELECT value_json FROM kv WHERE key = ?",
		headAddress(provider),
	);
	return row ? (JSON.parse(row.value_json) as ReplicaHead) : undefined;
};

const putKv = (tx: SqliteSyncTx, nowMs: number, key: string, value: unknown) =>
	tx.run(
		`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
		 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
		key,
		canonicalJson(value),
		nowMs,
	);

const applyTx = (
	tx: SqliteSyncTx,
	nowMs: number,
	head: ReplicaHead,
	sealed: { readonly enc: string; readonly ciphertext: string } | undefined,
) => {
	if (sealed) putKv(tx, nowMs, providerKeyAddress(head.provider), sealed);
	else tx.run("DELETE FROM kv WHERE key = ?", providerKeyAddress(head.provider));
	putKv(tx, nowMs, headAddress(head.provider), head);
};

export interface ProviderKeys {
	readonly has: (provider: string) => Effect.Effect<boolean, HostStoreError>;
	readonly set: (
		provider: string,
		key: string,
	) => Effect.Effect<void, HostCallError | HostStoreError>;
	readonly remove: (provider: string) => Effect.Effect<void, HostStoreError>;
	readonly accept: (
		change: ReplicaChange,
	) => Effect.Effect<boolean, HostCallError | HostStoreError>;
	readonly originated: () => Effect.Effect<readonly ReplicaHead[], HostStoreError>;
	readonly reveal: (
		provider: string,
	) => Effect.Effect<string | undefined, HostCallError | HostStoreError>;
	readonly acked: (target: string, head: ReplicaHead) => Effect.Effect<boolean, HostStoreError>;
	readonly ack: (target: string, head: ReplicaHead) => Effect.Effect<void, HostStoreError>;
	readonly flyAccess: () => Effect.Effect<FlyAccess, HostCallError | HostStoreError>;
	readonly settings: () => Effect.Effect<Readonly<Record<string, unknown>>, HostStoreError>;
}

export const makeProviderKeys = (
	store: HostStoreWorkerService,
	identity: HostIdentityRecord,
): ProviderKeys => {
	const aad = (provider: string) => canonicalBytes({ hostId: identity.hostId, provider });
	const open = (provider: string) =>
		Effect.gen(function* () {
			const sealed = (yield* store.getKv(providerKeyAddress(provider))) as
				| { readonly enc: string; readonly ciphertext: string }
				| undefined;
			if (sealed === undefined) return undefined;
			const plain = yield* hpkeOpen({
				recipientKey: identity.x25519PrivateKey,
				info: PROVIDER_KEY_INFO,
				aad: aad(provider),
				box: { enc: base64UrlDecode(sealed.enc), ciphertext: base64UrlDecode(sealed.ciphertext) },
				kem: "x25519",
				aead: "aes-256-gcm",
			}).pipe(
				Effect.mapError(
					(error) =>
						new HostCallError({
							code: "not_authorised",
							message: `The stored ${provider} provider key does not open on this host: ${error.message}`,
						}),
				),
			);
			const key = utf8Decoder.decode(plain);
			plain.fill(0);
			return key;
		});
	const seal = (provider: string, key: string) =>
		Effect.gen(function* () {
			const plaintext = utf8Encoder.encode(key);
			const box = yield* hpkeSeal({
				recipientPublicKey: identity.x25519PublicKey,
				info: PROVIDER_KEY_INFO,
				aad: aad(provider),
				plaintext,
				kem: "x25519",
				aead: "aes-256-gcm",
			}).pipe(
				Effect.ensuring(Effect.sync(() => plaintext.fill(0))),
				Effect.mapError(
					(error) =>
						new HostCallError({ code: "invalid", message: `Sealing failed: ${error.message}` }),
				),
			);
			return { enc: base64UrlEncode(box.enc), ciphertext: base64UrlEncode(box.ciphertext) };
		});
	const settings = () =>
		store
			.getKv("host:settings")
			.pipe(Effect.map((value) => (value ?? {}) as Readonly<Record<string, unknown>>));
	return {
		has: (provider) =>
			store.getKv(providerKeyAddress(provider)).pipe(Effect.map((value) => value !== undefined)),
		set: (provider, key) =>
			Effect.gen(function* () {
				const sealed = yield* seal(provider, key);
				yield* store.write((tx, nowMs) =>
					applyTx(
						tx,
						nowMs,
						{
							provider,
							revision: (readHead(tx, provider)?.revision ?? 0) + 1,
							source: identity.hostId,
							action: "set",
						},
						sealed,
					),
				);
			}),
		remove: (provider) =>
			store.write((tx, nowMs) =>
				applyTx(
					tx,
					nowMs,
					{
						provider,
						revision: (readHead(tx, provider)?.revision ?? 0) + 1,
						source: identity.hostId,
						action: "remove",
					},
					undefined,
				),
			),
		accept: ({ key, ...head }) =>
			Effect.gen(function* () {
				if ((head.action === "set") !== (key !== undefined))
					return yield* new HostCallError({
						code: "invalid",
						message: "A provider key replica carries a key exactly when it sets one",
					});
				const sealed = key === undefined ? undefined : yield* seal(head.provider, key);
				return yield* store.write((tx, nowMs) => {
					if (!newer(head, readHead(tx, head.provider))) return false;
					applyTx(tx, nowMs, head, sealed);
					return true;
				});
			}),
		originated: () =>
			store.read((tx) =>
				tx
					.all<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
						HEAD_PREFIX,
						`${HEAD_PREFIX.slice(0, -1)};`,
					)
					.map((row) => JSON.parse(row.value_json) as ReplicaHead)
					.filter((head) => head.source === identity.hostId),
			),
		reveal: open,
		acked: (target, head) =>
			store
				.getKv(ackAddress(target, head.provider))
				.pipe(Effect.map((value) => !newer(head, value as ReplicaHead | undefined))),
		ack: (target, head) => store.setKv(ackAddress(target, head.provider), head).pipe(Effect.asVoid),
		flyAccess: () =>
			Effect.gen(function* () {
				const token = yield* open("fly");
				if (token === undefined)
					return yield* new HostCallError({
						code: "unavailable",
						message:
							"Fly sandboxes need a Fly Machines API token on this host; add one with sandbox.provider.set",
						details: { provider: "fly", problem: "provider_key_missing" },
					});
				return {
					endpoint: flyEndpoint((yield* settings())["sandbox.fly.endpoint"]),
					token,
					app: flyApp(identity.hostId),
				};
			}),
		settings,
	};
};
