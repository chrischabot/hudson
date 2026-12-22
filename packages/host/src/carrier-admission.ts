import { isIP } from "node:net";
import type { VerifiedMembershipState, VerifiedPrincipal } from "@hudson/protocol/trust";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import type { HostCallError } from "./errors.ts";

type CarrierAdmissionTier = "paired" | "team" | "stranger";

interface CarrierAdmissionOptions {
	readonly initialMembership?: VerifiedMembershipState;
	readonly pairedConcurrency?: number;
	readonly teamConcurrency?: number;
	readonly strangerConcurrency?: number;
	readonly perSourceConcurrency?: number;
	readonly strikeCapacity?: number;
	readonly strikeThreshold?: number;
	readonly strikeCooldownMs?: number;
	readonly handshakeDeadlineMs?: number;
}

export interface CarrierAdmissionPermit {
	readonly sourceKey: string;
	readonly tier: CarrierAdmissionTier;
	readonly release: Effect.Effect<void>;
}

export interface CarrierAdmissionService {
	readonly handshakeDeadlineMs: number;
	readonly currentMembership: Effect.Effect<VerifiedMembershipState | undefined>;
	readonly updateMembership: (state: VerifiedMembershipState) => Effect.Effect<void>;
	readonly syncFrom: (
		loader: Effect.Effect<VerifiedMembershipState, HostCallError>,
	) => Effect.Effect<VerifiedMembershipState | undefined>;
	readonly resolvePrincipal: (
		accountId: string,
		principalId: string,
	) => Effect.Effect<VerifiedPrincipal | undefined>;
	readonly classifyTier: (
		accountId: string,
		principalId: string,
	) => Effect.Effect<CarrierAdmissionTier>;
	readonly isBlocked: (source: string | undefined) => Effect.Effect<boolean>;
	readonly recordStrike: (
		source: string | undefined,
	) => Effect.Effect<{ readonly strikes: number; readonly blocked: boolean }>;
	readonly clearStrikes: (source: string | undefined) => Effect.Effect<void>;
	readonly acquireAdmission: (
		source: string | undefined,
		tier: CarrierAdmissionTier,
	) => Effect.Effect<CarrierAdmissionPermit | undefined>;
	readonly upgradePermit: (
		permit: CarrierAdmissionPermit,
		nextTier: CarrierAdmissionTier,
	) => Effect.Effect<CarrierAdmissionPermit | undefined>;
	readonly stats: Effect.Effect<{
		readonly activeTotal: number;
		readonly strikeEntries: number;
		readonly membershipSeq: number | undefined;
	}>;
}

export class CarrierAdmission extends Context.Service<CarrierAdmission, CarrierAdmissionService>()(
	"@hudson/host/CarrierAdmission",
) {}

const DEFAULT_PAIRED_CONCURRENCY = 32;
const DEFAULT_TEAM_CONCURRENCY = 16;
const DEFAULT_STRANGER_CONCURRENCY = 8;
const DEFAULT_PER_SOURCE_CONCURRENCY = 8;
const DEFAULT_STRIKE_CAPACITY = 1_024;
const DEFAULT_STRIKE_THRESHOLD = 8;
const DEFAULT_STRIKE_COOLDOWN_MS = 60_000;
const DEFAULT_HANDSHAKE_DEADLINE_MS = 10_000;

interface StrikeEntry {
	strikes: number;
	blockedUntilMs: number;
	lastSeenMs: number;
}

function stripPortAndBrackets(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith("[")) {
		const end = trimmed.indexOf("]");
		if (end > 1) return trimmed.slice(1, end);
	}
	const colonCount = (trimmed.match(/:/gu) ?? []).length;
	if (colonCount === 1) {
		const idx = trimmed.indexOf(":");
		const candidate = trimmed.slice(0, idx);
		if (isIP(candidate) === 4) return candidate;
	}
	return trimmed;
}

function expandIpv6Prefix64(addr: string): string | undefined {
	const noZone = addr.split("%")[0] ?? addr;
	const parts = noZone.split("::");
	if (parts.length > 2) return undefined;
	const left = parts[0] ? parts[0].split(":").filter(Boolean) : [];
	const right = parts[1] ? parts[1].split(":").filter(Boolean) : [];
	const missing = 8 - (left.length + right.length);
	if (parts.length === 1 && missing !== 0) return undefined;
	if (parts.length === 2 && missing < 0) return undefined;
	const full = [...left, ...Array.from({ length: Math.max(0, missing) }, () => "0"), ...right];
	if (full.length !== 8) return undefined;
	const norm = full.slice(0, 4).map((h) => Number.parseInt(h, 16).toString(16));
	if (norm.some((h) => h === "NaN")) return undefined;
	return `v6:${norm.join(":")}::/64`;
}

function normalizeCarrierSource(source: string | undefined): string {
	if (!source) return "unknown";
	const host = stripPortAndBrackets(source);
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(host);
	const ipv4 = mapped?.[1] ?? (isIP(host) === 4 ? host : undefined);
	if (ipv4) {
		const octets = ipv4.split(".");
		if (octets.length === 4) {
			return `v4:${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
		}
	}
	if (isIP(host) === 6) {
		return expandIpv6Prefix64(host) ?? `v6:${host.toLowerCase()}`;
	}
	return `host:${host.toLowerCase()}`;
}

export function makeCarrierAdmission(
	options: CarrierAdmissionOptions = {},
): Effect.Effect<CarrierAdmissionService> {
	return Effect.gen(function* () {
		const pairedCap = options.pairedConcurrency ?? DEFAULT_PAIRED_CONCURRENCY;
		const teamCap = options.teamConcurrency ?? DEFAULT_TEAM_CONCURRENCY;
		const strangerCap = options.strangerConcurrency ?? DEFAULT_STRANGER_CONCURRENCY;
		const perSourceCap = options.perSourceConcurrency ?? DEFAULT_PER_SOURCE_CONCURRENCY;
		const strikeCap = options.strikeCapacity ?? DEFAULT_STRIKE_CAPACITY;
		const strikeThreshold = options.strikeThreshold ?? DEFAULT_STRIKE_THRESHOLD;
		const strikeCooldownMs = options.strikeCooldownMs ?? DEFAULT_STRIKE_COOLDOWN_MS;
		const handshakeDeadlineMs = options.handshakeDeadlineMs ?? DEFAULT_HANDSHAKE_DEADLINE_MS;

		const membershipRef = yield* Ref.make<VerifiedMembershipState | undefined>(
			options.initialMembership,
		);
		const syncSem = Semaphore.makeUnsafe(1);
		const tierSemaphores: Record<CarrierAdmissionTier, Semaphore.Semaphore> = {
			paired: Semaphore.makeUnsafe(pairedCap),
			team: Semaphore.makeUnsafe(teamCap),
			stranger: Semaphore.makeUnsafe(strangerCap),
		};
		const activeBySource = new Map<string, number>();
		const strikes = new Map<string, StrikeEntry>();
		const permitStates = new WeakMap<
			CarrierAdmissionPermit,
			{ readonly sourceKey: string; tier: CarrierAdmissionTier; released: boolean }
		>();
		let activeTotal = 0;

		const touchStrike = (key: string, entry: StrikeEntry) => {
			strikes.delete(key);
			strikes.set(key, entry);
			while (strikes.size > strikeCap) {
				const oldest = strikes.keys().next().value;
				if (oldest === undefined) break;
				strikes.delete(oldest);
			}
		};

		const isBlockedSync = (key: string, nowMs: number): boolean => {
			const entry = strikes.get(key);
			if (!entry) return false;
			if (entry.blockedUntilMs > nowMs) {
				entry.lastSeenMs = nowMs;
				touchStrike(key, entry);
				return true;
			}
			if (entry.blockedUntilMs > 0 && entry.blockedUntilMs <= nowMs) {
				strikes.delete(key);
			}
			return false;
		};

		const resolvePrincipal: CarrierAdmissionService["resolvePrincipal"] = (
			accountId,
			principalId,
		) =>
			Effect.gen(function* () {
				const state = yield* Ref.get(membershipRef);
				if (!state || state.account !== accountId) return undefined;
				const principal = state.principals.get(principalId);
				if (!principal || principal.revoked !== undefined || principal.record.kind !== "device")
					return undefined;
				if (principal.record.principalId !== principalId) return undefined;
				if (typeof principal.record.nx !== "string" || principal.record.nx.length === 0)
					return undefined;
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				if (principal.record.notAfter !== null && nowSeconds >= principal.record.notAfter)
					return undefined;
				return principal;
			});

		const classifyTier: CarrierAdmissionService["classifyTier"] = (accountId, principalId) =>
			Effect.gen(function* () {
				const state = yield* Ref.get(membershipRef);
				if (!state || state.account !== accountId) return "stranger";
				const principal = state.principals.get(principalId);
				if (!principal || principal.revoked !== undefined) return "stranger";
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				if (principal.record.notAfter !== null && nowSeconds >= principal.record.notAfter)
					return "stranger";
				if (principal.record.kind === "device") return "paired";
				if (principal.record.kind === "host") return "team";
				return "stranger";
			});

		return {
			handshakeDeadlineMs,
			currentMembership: Ref.get(membershipRef),
			updateMembership: (state) => Ref.set(membershipRef, state),
			syncFrom: (loader) =>
				syncSem.withPermit(
					loader.pipe(
						Effect.tap((state) => Ref.set(membershipRef, state)),
						Effect.map((state) => state as VerifiedMembershipState | undefined),
						Effect.catch(() => Ref.get(membershipRef)),
					),
				),
			resolvePrincipal,
			classifyTier,
			isBlocked: (source) =>
				Clock.currentTimeMillis.pipe(
					Effect.map((nowMs) => isBlockedSync(normalizeCarrierSource(source), nowMs)),
				),
			recordStrike: (source) =>
				Clock.currentTimeMillis.pipe(
					Effect.map((nowMs) => {
						const key = normalizeCarrierSource(source);
						const existing = strikes.get(key);
						const resetWindow =
							existing !== undefined &&
							existing.blockedUntilMs > 0 &&
							existing.blockedUntilMs <= nowMs;
						const nextStrikes = resetWindow ? 1 : (existing?.strikes ?? 0) + 1;
						const blocked = nextStrikes >= strikeThreshold;
						const entry: StrikeEntry = {
							strikes: nextStrikes,
							blockedUntilMs: blocked ? nowMs + strikeCooldownMs : (existing?.blockedUntilMs ?? 0),
							lastSeenMs: nowMs,
						};
						touchStrike(key, entry);
						return { strikes: entry.strikes, blocked };
					}),
				),
			clearStrikes: (source) =>
				Effect.sync(() => {
					strikes.delete(normalizeCarrierSource(source));
				}),
			acquireAdmission: (source, tier) =>
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const key = normalizeCarrierSource(source);
					if (isBlockedSync(key, nowMs)) return undefined;
					const currentSourceCount = activeBySource.get(key) ?? 0;
					if (currentSourceCount >= perSourceCap) return undefined;
					const sem = tierSemaphores[tier];
					const acquired = yield* Semaphore.takeIfAvailable(sem, 1);
					if (!acquired) return undefined;
					activeBySource.set(key, currentSourceCount + 1);
					activeTotal += 1;
					const state = { sourceKey: key, tier, released: false };
					const release = Effect.suspend(() => {
						if (state.released) return Effect.void;
						state.released = true;
						const next = Math.max(0, (activeBySource.get(key) ?? 1) - 1);
						if (next === 0) activeBySource.delete(key);
						else activeBySource.set(key, next);
						activeTotal = Math.max(0, activeTotal - 1);
						return Semaphore.release(tierSemaphores[state.tier], 1).pipe(Effect.asVoid);
					});
					const permit: CarrierAdmissionPermit = { sourceKey: key, tier, release };
					permitStates.set(permit, state);
					return permit;
				}),
			upgradePermit: (permit, nextTier) =>
				Effect.gen(function* () {
					const state = permitStates.get(permit);
					if (!state || state.released) return undefined;
					if (state.tier === nextTier) return permit;
					const acquired = yield* Semaphore.takeIfAvailable(tierSemaphores[nextTier], 1);
					if (!acquired) return undefined;
					const previousTier = state.tier;
					state.tier = nextTier;
					yield* Semaphore.release(tierSemaphores[previousTier], 1);
					const upgraded: CarrierAdmissionPermit = {
						sourceKey: state.sourceKey,
						tier: nextTier,
						release: permit.release,
					};
					permitStates.set(upgraded, state);
					return upgraded;
				}),
			stats: Ref.get(membershipRef).pipe(
				Effect.map((state) => ({
					activeTotal,
					strikeEntries: strikes.size,
					membershipSeq: state?.head.seq,
				})),
			),
		} satisfies CarrierAdmissionService;
	});
}

export const CarrierAdmissionLayer = (options: CarrierAdmissionOptions = {}) =>
	Layer.effect(CarrierAdmission, makeCarrierAdmission(options));
