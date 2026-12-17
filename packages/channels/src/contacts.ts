import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base32Encode,
	hmacSha256,
	randomBytes,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import { openObject, sealObject } from "@hudson/protocol/hpke";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { GatewayMessage } from "./algebra.ts";
import { ChannelError, type ChannelPlatform } from "./profiles.ts";
import {
	aliasKey,
	type ChannelStateSnapshot,
	type ChannelStorageService,
	contactSnapshotKey,
	type IdentityRecord,
	identityKey,
	type PrincipalKind,
} from "./storage.ts";

const LINK_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const LINK_CODE_TTL_MS = 10 * 60 * 1_000;
const LINK_FAILURE_WINDOW_MS = 60 * 60 * 1_000;
const LINK_MAX_FAILURES_PER_HOUR = 5;
export const STRANGER_EXPIRY_MS = 60 * 60 * 1_000;
const STRANGER_REPLY_WINDOW_MS = 60 * 60 * 1_000;
const STRANGER_MAX_PENDING_PER_BINDING = 3;

const utf8Encoder = new TextEncoder();

type ChannelKind = "messenger" | "workplace" | "public" | "email" | "owner";

interface ContactFact {
	readonly platform: string;
	readonly recipient: string;
	readonly known: boolean;
	readonly since?: number;
	readonly evidence: "platform_history" | "gateway_conversation" | "none";
}

interface RecipientFacts {
	readonly channelKind: ChannelKind;
	readonly status: "owner" | "existing" | "new";
	readonly historyAvailable?: boolean;
	readonly contact: ContactFact;
}

const CHANNEL_KINDS: Readonly<Record<string, Exclude<ChannelKind, "owner">>> = {
	telegram: "messenger",
	whatsapp: "messenger",
	imessage: "messenger",
	slack: "workplace",
	teams: "workplace",
	discord: "workplace",
	github: "public",
	email: "email",
};

function newLinkCode(): string {
	return Array.from(randomBytes(8), (byte) => LINK_ALPHABET.charAt(byte & 31)).join("");
}

export function hashLinkCode(code: string): string {
	const digest = sha256(toOwnedBytes(utf8Encoder.encode(code)));
	return base32Encode(digest);
}

export function messageContactDigest(bindingId: string, recipient: string): string {
	const normalized = recipient.trim().toLowerCase();
	return base32Encode(sha256(canonicalBytes(["imsg-contact", bindingId, normalized])));
}

function nativeLinkInstruction(
	platform: ChannelPlatform,
	address: string | null,
	code: string,
): string {
	switch (platform) {
		case "telegram":
			return address
				? `https://t.me/${encodeURIComponent(address.replace(/^@/u, ""))}?start=${code}`
				: `/start ${code}`;
		case "whatsapp":
			return `https://wa.me/${(address ?? "").replace(/\D/gu, "")}?text=${encodeURIComponent(`link ${code}`)}`;
		case "slack":
			return `/hudson link ${code}`;
		case "discord":
			return `/link ${code}`;
		case "imessage":
			return `link ${code}`;
		case "github":
			return "Link your GitHub login through the GitHub App OAuth flow.";
	}
}

export function extractLinkCodeFromMessage(message: GatewayMessage): string | undefined {
	// invariant(AD-32): link codes require a non-bot human DM message or command
	if (
		message.bot ||
		!message.direct ||
		(message.kind !== "message" && message.kind !== "command")
	) {
		return undefined;
	}
	return /^(?:(?:\/start|\/link|link|\/hudson\s+link)\s+)?([A-HJ-NP-Z2-9]{8})$/iu
		.exec(message.text.trim())?.[1]
		?.toUpperCase();
}

export function isExplicitLinkAttempt(text: string): boolean {
	return /^(?:\/start|\/link|link|\/hudson\s+link)\s/iu.test(text.trim());
}

export function resolveIdentityInState(
	state: Readonly<ChannelStateSnapshot>,
	bindingId: string,
	userId: string | null,
): IdentityRecord | undefined {
	if (!userId) return undefined;
	const direct = state.identities.get(identityKey(bindingId, userId));
	if (direct) return direct;
	const canonicalUserId = state.identityAliases.get(aliasKey(bindingId, userId));
	if (!canonicalUserId) return undefined;
	return state.identities.get(identityKey(bindingId, canonicalUserId));
}

export function resolvePrincipalInState(
	state: Readonly<ChannelStateSnapshot>,
	bindingId: string,
	userId: string | null,
): PrincipalKind | null {
	return resolveIdentityInState(state, bindingId, userId)?.principalKind ?? null;
}

export function verifyOwnerAuthorityInState(
	state: Readonly<ChannelStateSnapshot>,
	bindingId: string,
	message: Pick<GatewayMessage, "userId" | "bot" | "displayName" | "forwarded" | "replyTo">,
): boolean {
	// invariant(AD-32): display name, attachment captions, quotes, and forwarded text NEVER confer owner authority
	if (message.bot || !message.userId) return false;
	return resolvePrincipalInState(state, bindingId, message.userId) === "owner";
}

export function isOwnerRecipientInState(
	state: Readonly<ChannelStateSnapshot>,
	bindingId: string,
	recipient: string,
): boolean {
	if (resolvePrincipalInState(state, bindingId, recipient) === "owner") return true;
	const destConvs = state.contactPaths.get(identityKey(bindingId, recipient));
	if (!destConvs) return false;
	for (const convId of destConvs) {
		const conv = state.conversations.get(convId);
		if (!conv || conv.bindingId !== bindingId || !conv.isDirect) continue;
		for (const identity of state.identities.values()) {
			if (identity.bindingId !== bindingId || identity.principalKind !== "owner") continue;
			const ownerConvs = state.contactPaths.get(identityKey(bindingId, identity.platformUserId));
			if (ownerConvs?.has(convId)) return true;
		}
	}
	return false;
}

export function rotateAliasInState(
	state: ChannelStateSnapshot,
	bindingId: string,
	prior: string,
	current: string,
): Effect.Effect<boolean, ChannelError> {
	const identity = resolveIdentityInState(state, bindingId, prior);
	if (!identity) return Effect.succeed(false);
	const collision = resolveIdentityInState(state, bindingId, current);
	if (collision && collision.platformUserId !== identity.platformUserId) {
		return Effect.fail(
			new ChannelError({
				code: "alias_collision",
				message: `Channel alias ${current} belongs to another identity`,
			}),
		);
	}
	if (current === identity.platformUserId) return Effect.succeed(true);
	state.identityAliases.set(aliasKey(bindingId, current), identity.platformUserId);
	const aliases = [...new Set([...identity.aliases, current])].sort();
	state.identities.set(identityKey(bindingId, identity.platformUserId), {
		...identity,
		aliases,
	});
	return Effect.succeed(true);
}

export function claimLinkInState(params: {
	readonly state: ChannelStateSnapshot;
	readonly bindingId: string;
	readonly userId: string;
	readonly codeHash: string;
	readonly now: number;
	readonly countFailure: boolean;
}): { readonly claimed: boolean; readonly rateLimited: boolean } {
	const { state, bindingId, userId, codeHash, now, countFailure } = params;
	const recentFailures = state.linkFailures.filter(
		(f) => f.bindingId === bindingId && f.userId === userId && f.at > now - LINK_FAILURE_WINDOW_MS,
	);
	if (recentFailures.length >= LINK_MAX_FAILURES_PER_HOUR) {
		return { claimed: false, rateLimited: true };
	}

	const code = state.linkCodes.get(codeHash);
	if (!code || code.bindingId !== bindingId || code.usedAt !== null || code.expiresAt <= now) {
		if (countFailure) {
			state.linkFailures = state.linkFailures.filter(
				(f) =>
					!(
						f.bindingId === bindingId &&
						f.userId === userId &&
						f.at <= now - LINK_FAILURE_WINDOW_MS
					),
			);
			state.linkFailures.push({ bindingId, userId, at: now });
		}
		return { claimed: false, rateLimited: false };
	}

	// invariant(AD-32): link code is atomically consumed once inside the transaction
	state.linkCodes.set(codeHash, { ...code, usedAt: now });
	const existing = state.identities.get(identityKey(bindingId, userId));
	state.identities.set(identityKey(bindingId, userId), {
		bindingId,
		platformUserId: userId,
		principalKind: "owner",
		principalId: code.mintedBy,
		display: existing?.display ?? null,
		aliases: existing?.aliases ?? [],
		linkedAt: now,
		linkedBy: "link_code",
	});
	state.strangers.delete(identityKey(bindingId, userId));
	state.linkFailures = state.linkFailures.filter(
		(f) => !(f.bindingId === bindingId && f.userId === userId),
	);
	const binding = state.bindings.get(bindingId);
	if (binding) {
		state.bindings.set(bindingId, {
			...binding,
			updatedAt: Math.max(binding.updatedAt + 1, now),
		});
	}
	return { claimed: true, rateLimited: false };
}

export function countStrangerInState(params: {
	readonly state: ChannelStateSnapshot;
	readonly bindingId: string;
	readonly userId: string;
	readonly now: number;
	readonly pairing: boolean;
}): { readonly reply?: string; readonly code?: string } {
	const { state, bindingId, userId, now, pairing } = params;
	const key = identityKey(bindingId, userId);
	const prev = state.strangers.get(key);
	const nextRecord = prev
		? {
				...prev,
				lastSeen: Math.max(prev.lastSeen, now),
				count: prev.count + 1,
			}
		: {
				bindingId,
				platformUserId: userId,
				firstSeen: now,
				lastSeen: now,
				count: 1,
				pairingCodeHash: null,
				pairingExpiresAt: null,
				repliedAt: null,
			};
	state.strangers.set(key, nextRecord);

	if (
		!pairing ||
		(prev?.repliedAt !== null &&
			prev?.repliedAt !== undefined &&
			prev.repliedAt > now - STRANGER_REPLY_WINDOW_MS)
	) {
		return {};
	}

	let pendingCount = 0;
	for (const stranger of state.strangers.values()) {
		if (
			stranger.bindingId === bindingId &&
			stranger.pairingExpiresAt !== null &&
			stranger.pairingExpiresAt > now
		) {
			pendingCount += 1;
		}
	}
	if (pendingCount >= STRANGER_MAX_PENDING_PER_BINDING) {
		return {};
	}

	const code = newLinkCode();
	state.strangers.set(key, {
		...nextRecord,
		pairingCodeHash: hashLinkCode(code),
		pairingExpiresAt: now + STRANGER_EXPIRY_MS,
		repliedAt: now,
	});
	return { reply: `Pairing code: ${code}`, code };
}

interface IssuedLinkResult {
	readonly code: string;
	readonly instruction: string;
	readonly platform: ChannelPlatform;
	readonly address: string | null;
	readonly expiresAt: number;
}

export interface ChannelContactsService {
	readonly issueLinkCode: (params: {
		readonly bindingId: string;
		readonly requestId: string;
		readonly principalId: string;
	}) => Effect.Effect<IssuedLinkResult, ChannelError>;
	readonly claimLinkCode: (params: {
		readonly bindingId: string;
		readonly userId: string;
		readonly code: string;
		readonly direct: boolean;
		readonly bot: boolean;
		readonly countFailure?: boolean;
	}) => Effect.Effect<{ readonly claimed: boolean; readonly rateLimited: boolean }, ChannelError>;
	readonly approveStranger: (params: {
		readonly bindingId: string;
		readonly platformUserId: string;
		readonly pairingCode: string;
		readonly approvedByPrincipalId: string;
		readonly display?: string;
	}) => Effect.Effect<IdentityRecord, ChannelError>;
	readonly rotateAlias: (params: {
		readonly bindingId: string;
		readonly prior: string;
		readonly current: string;
	}) => Effect.Effect<boolean, ChannelError>;
	readonly linkKnownAliases: (params: {
		readonly bindingId: string;
		readonly ids: readonly string[];
	}) => Effect.Effect<void, ChannelError>;
	readonly resolvePrincipal: (
		bindingId: string,
		userId: string | null,
	) => Effect.Effect<PrincipalKind | null, ChannelError>;
	readonly verifyOwner: (
		bindingId: string,
		message: Pick<GatewayMessage, "userId" | "bot" | "displayName" | "forwarded" | "replyTo">,
	) => Effect.Effect<boolean, ChannelError>;
	readonly describeRecipient: (
		bindingId: string,
		recipient: string,
	) => Effect.Effect<RecipientFacts, ChannelError>;
	readonly owners: (
		mailboxes?: readonly string[],
		guardAddresses?: readonly string[],
	) => Effect.Effect<ReadonlySet<string>, ChannelError>;
}

interface ChannelContactsConfig {
	readonly accountId: string;
	readonly ingressKey: Uint8Array<ArrayBuffer> | CryptoKey;
}

export function makeChannelContacts(
	storage: ChannelStorageService,
	config: ChannelContactsConfig,
): ChannelContactsService {
	const linkSeedAad = canonicalBytes({ accountId: config.accountId, kind: "channel_link_codes" });

	const issueLinkCode: ChannelContactsService["issueLinkCode"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const binding = yield* storage.read((state) =>
				Effect.succeed(state.bindings.get(params.bindingId)),
			);
			if (!binding) {
				return yield* Effect.fail(
					new ChannelError({
						code: "binding_not_found",
						message: `Unknown channel binding: ${params.bindingId}`,
					}),
				);
			}
			const existingWrapped = yield* storage.read((state) =>
				Effect.succeed(state.privateKeys.get("link")),
			);
			let seed: Uint8Array<ArrayBuffer>;
			if (existingWrapped) {
				seed = yield* openObject({
					key: config.ingressKey,
					aad: linkSeedAad,
					sealed: existingWrapped,
				}).pipe(
					Effect.mapError(
						(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
					),
				);
			} else {
				seed = randomBytes(32);
				const wrapped = yield* sealObject({
					key: config.ingressKey,
					aad: linkSeedAad,
					plaintext: seed,
				}).pipe(
					Effect.mapError(
						(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
					),
				);
				yield* storage.transact((state) =>
					Effect.sync(() => {
						if (!state.privateKeys.has("link")) {
							state.privateKeys.set("link", wrapped);
						}
					}),
				);
				const committed = yield* storage.read((state) =>
					Effect.succeed(state.privateKeys.get("link")),
				);
				if (committed && committed !== wrapped) {
					seed = yield* openObject({
						key: config.ingressKey,
						aad: linkSeedAad,
						sealed: committed,
					}).pipe(
						Effect.mapError(
							(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
						),
					);
				}
			}

			const derived = hmacSha256(
				seed,
				canonicalBytes({ bindingId: params.bindingId, requestId: params.requestId }),
			);
			const code = Array.from(derived.subarray(0, 8), (x) => LINK_ALPHABET.charAt(x & 31)).join("");
			const expiresAt = now + LINK_CODE_TTL_MS;
			const codeHash = hashLinkCode(code);

			const persistedExpiresAt = yield* storage.transact((state) =>
				Effect.gen(function* () {
					// invariant(AD-32): insert-only link code issuance never re-arms a consumed code
					const byHash = state.linkCodes.get(codeHash);
					const byRequest =
						byHash ??
						[...state.linkCodes.values()].find(
							(entry) =>
								entry.bindingId === params.bindingId && entry.requestId === params.requestId,
						);
					if (byRequest) {
						if (byRequest.usedAt !== null) {
							return yield* Effect.fail(
								new ChannelError({
									code: "link_code_already_used",
									message: `Link code for request ${params.requestId} was already consumed`,
								}),
							);
						}
						// invariant(AD-32): reject re-issuing an already-expired unused link code
						if (byRequest.expiresAt <= now) {
							return yield* Effect.fail(
								new ChannelError({
									code: "link_code_expired",
									message: `Link code for request ${params.requestId} has expired`,
								}),
							);
						}
						return byRequest.expiresAt;
					}
					state.linkCodes.set(codeHash, {
						codeHash,
						bindingId: params.bindingId,
						requestId: params.requestId,
						mintedBy: params.principalId,
						expiresAt,
						usedAt: null,
					});
					return expiresAt;
				}),
			);

			return {
				code,
				instruction: nativeLinkInstruction(binding.platform, binding.linkAddress, code),
				platform: binding.platform,
				address: binding.linkAddress,
				expiresAt: persistedExpiresAt,
			};
		});

	const claimLinkCode: ChannelContactsService["claimLinkCode"] = (params) =>
		Effect.gen(function* () {
			if (params.bot || !params.direct) {
				return yield* Effect.fail(
					new ChannelError({
						code: "unauthorized",
						message: "Channel linking requires a direct message from a human user",
					}),
				);
			}
			const now = yield* Clock.currentTimeMillis;
			const codeHash = hashLinkCode(params.code.trim().toUpperCase());
			return yield* storage.transact((state) =>
				Effect.sync(() =>
					claimLinkInState({
						state,
						bindingId: params.bindingId,
						userId: params.userId,
						codeHash,
						now,
						countFailure: params.countFailure ?? true,
					}),
				),
			);
		});

	const approveStranger: ChannelContactsService["approveStranger"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const expectedHash = hashLinkCode(params.pairingCode.trim().toUpperCase());
			return yield* storage.transact((state) => {
				const key = identityKey(params.bindingId, params.platformUserId);
				const stranger = state.strangers.get(key);
				if (
					!stranger?.pairingCodeHash ||
					stranger.pairingExpiresAt === null ||
					stranger.pairingExpiresAt <= now ||
					stranger.pairingCodeHash !== expectedHash
				) {
					return Effect.fail(
						new ChannelError({
							code: "link_invalid",
							message: "Stranger pairing code is invalid or expired",
						}),
					);
				}
				const record: IdentityRecord = {
					bindingId: params.bindingId,
					platformUserId: params.platformUserId,
					principalKind: "known_contact",
					principalId: params.approvedByPrincipalId,
					display: params.display ?? null,
					aliases: [],
					linkedAt: now,
					linkedBy: "owner_approval",
				};
				state.identities.set(key, record);
				state.strangers.delete(key);
				return Effect.succeed(record);
			});
		});

	const rotateAlias: ChannelContactsService["rotateAlias"] = (params) =>
		storage.transact((state) =>
			rotateAliasInState(state, params.bindingId, params.prior, params.current),
		);

	const linkKnownAliases: ChannelContactsService["linkKnownAliases"] = (params) =>
		storage.transact((state) =>
			Effect.gen(function* () {
				for (const candidate of params.ids) {
					const known = resolveIdentityInState(state, params.bindingId, candidate);
					if (!known) continue;
					for (const next of params.ids) {
						if (next !== candidate) {
							yield* rotateAliasInState(state, params.bindingId, candidate, next);
						}
					}
					return;
				}
			}),
		);

	const resolvePrincipal: ChannelContactsService["resolvePrincipal"] = (bindingId, userId) =>
		storage.read((state) => Effect.succeed(resolvePrincipalInState(state, bindingId, userId)));

	const verifyOwner: ChannelContactsService["verifyOwner"] = (bindingId, message) =>
		storage.read((state) => Effect.succeed(verifyOwnerAuthorityInState(state, bindingId, message)));

	const describeRecipient: ChannelContactsService["describeRecipient"] = (bindingId, recipient) =>
		storage.read((state) => {
			const binding = state.bindings.get(bindingId);
			if (binding?.status !== "active") {
				return Effect.fail(
					new ChannelError({
						code: "binding_not_found",
						message: `Unknown active channel binding: ${bindingId}`,
					}),
				);
			}
			const convIds = state.contactPaths.get(identityKey(bindingId, recipient));
			let since: number | null = null;
			let isDirect = false;
			if (convIds) {
				for (const cid of convIds) {
					const conv = state.conversations.get(cid);
					if (!conv || conv.bindingId !== bindingId) continue;
					if (conv.isDirect) isDirect = true;
					if (conv.lastInboundAt !== null || conv.lastOutboundAt !== null) {
						const candidate = conv.firstContactAt ?? conv.lastInboundAt ?? conv.lastOutboundAt;
						if (candidate !== null && (since === null || candidate < since)) {
							since = candidate;
						}
					}
				}
			}
			const owner = isOwnerRecipientInState(state, bindingId, recipient);
			const usesMac =
				binding.platform === "imessage" &&
				(binding.runtime === "listener" || binding.runtime === "local");
			const session = state.listenerSessions.get(bindingId);
			const historyAvailable = Boolean(session?.live && session.activeContactSnapshot);
			const snapEntry =
				usesMac && session?.activeContactSnapshot
					? state.contactSnapshots.get(
							contactSnapshotKey(
								bindingId,
								session.activeContactSnapshot,
								messageContactDigest(bindingId, recipient),
							),
						)
					: undefined;
			const projected = Boolean(snapEntry);
			const known = usesMac ? historyAvailable && (projected || since !== null) : since !== null;
			const effectiveSince = usesMac && projected ? (snapEntry?.since ?? since) : since;

			const contact: ContactFact = {
				platform: binding.platform,
				recipient,
				known,
				...(known && effectiveSince !== null ? { since: effectiveSince } : {}),
				evidence: !known
					? "none"
					: usesMac && projected
						? "platform_history"
						: "gateway_conversation",
			};

			return Effect.succeed<RecipientFacts>({
				channelKind: owner
					? "owner"
					: binding.platform === "discord" && (isDirect || recipient.startsWith("discord:@me:"))
						? "messenger"
						: (CHANNEL_KINDS[binding.platform] ?? "messenger"),
				status: owner ? "owner" : contact.known ? "existing" : "new",
				...(usesMac ? { historyAvailable } : {}),
				contact,
			});
		});

	const owners: ChannelContactsService["owners"] = (mailboxes = [], guardAddresses = []) =>
		storage.read((state) => {
			const set = new Set<string>([...mailboxes, ...guardAddresses]);
			for (const identity of state.identities.values()) {
				if (identity.principalKind !== "owner") continue;
				set.add(identity.platformUserId);
				for (const alias of identity.aliases) set.add(alias);
			}
			return Effect.succeed<ReadonlySet<string>>(set);
		});

	return {
		issueLinkCode,
		claimLinkCode,
		approveStranger,
		rotateAlias,
		linkKnownAliases,
		resolvePrincipal,
		verifyOwner,
		describeRecipient,
		owners,
	};
}
