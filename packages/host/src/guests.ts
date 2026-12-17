import { join } from "node:path";
import {
	type CommittedLeaseRecord,
	type LeaseRevocationNotice,
	makeCredentialCustodian,
} from "@hudson/inference/lease";
import {
	LEASE_MAX_TTL_MS,
	LEASE_RENEW_BEFORE_MS,
	LEASE_RENEW_JITTER_MS,
	LeaseError,
} from "@hudson/inference/types";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { P256PublicJwk } from "@hudson/protocol/crypto";
import {
	CredentialLeaseId,
	type InferenceProfileId,
	PrincipalId,
	type ThreadId,
} from "@hudson/protocol/ids";
import { mintUuidv7 } from "@hudson/shared/identity";
import { atomicPublishSync, ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { generateDaemonUlid, mapStoreErr } from "./call-support.ts";
import { readUplinkConfig } from "./enrollment.ts";
import {
	type ContainerController,
	type ContainerRow,
	containerJournal,
	GUEST_ENROLMENT_TTL_MS,
	signContainerEnrollment,
} from "./environments.ts";
import { HostCallError, HostStoreError } from "./errors.ts";
import type { FleetHost, FleetService, GuestEnrolmentFacts } from "./fleet.ts";
import { relayMissionLink } from "./guest-link.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { HostInference } from "./inference.ts";
import type { HostLayout } from "./layout.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "./store.ts";

const CONTAINER_EXPORTS_PREFIX = "container_exports:";
const QUIESCE_LIMIT_MS = 120_000;
const LEASE_RENEW_TICK_MS = 30_000;
const LEASE_GRANT_MIN_VALIDITY_MS =
	LEASE_RENEW_BEFORE_MS + LEASE_RENEW_JITTER_MS + LEASE_RENEW_TICK_MS;
const LEASE_GRANT_TTL_MS = LEASE_MAX_TTL_MS - 5_000;

interface ContainerExportedThread {
	readonly threadId: string;
	readonly title: string;
	readonly path: string;
	readonly bytes: number;
	readonly sha256: string;
}

interface ContainerExportRecord {
	readonly containerHostId: string;
	readonly epoch: number;
	readonly quiesced: boolean;
	readonly atMs: number;
	readonly liveCommands: "wait" | "stop";
	readonly threads: readonly ContainerExportedThread[];
	readonly problem?: string;
}

interface EvacuatedThread {
	readonly threadId: string;
	readonly migrationId: string;
	readonly toHostId: string;
}

interface GuestThread {
	readonly threadId: string;
	readonly title: string;
	readonly projectId: string | null;
	readonly placementEpoch: number;
	readonly placementState: string;
	readonly running: boolean;
}

interface NetworkPeer {
	readonly hostId: string;
	readonly publicKey: unknown;
	readonly socketPath?: string;
	readonly endpoint?: string;
}

interface NetworkConfig {
	readonly projectId: string;
	readonly homeHostId: string;
	readonly profileId: string;
	readonly homeEpoch?: number;
	readonly ops?: unknown;
	readonly peers: readonly NetworkPeer[];
}

export const guestName = (row: ContainerRow) => {
	const journal = containerJournal(row);
	return journal.kind === "sandbox" ? journal.name : row.container_host_id;
};

const sha256Hex = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const guestThreads = (value: unknown): GuestThread[] =>
	(Array.isArray(value) ? value : []).flatMap((raw) => {
		const thread = (raw ?? {}) as Record<string, unknown>;
		const placement = (thread.placement ?? {}) as Record<string, unknown>;
		const activity = (thread.activity ?? {}) as Record<string, unknown>;
		const container = (thread.container ?? {}) as Record<string, unknown>;
		if (typeof thread.threadId !== "string") return [];
		if (thread.lifecycle === "deleted") return [];
		return [
			{
				threadId: thread.threadId,
				title: typeof thread.title === "string" ? thread.title : "",
				projectId: typeof container.projectId === "string" ? container.projectId : null,
				placementEpoch: typeof placement.epoch === "number" ? placement.epoch : 1,
				placementState: typeof placement.state === "string" ? placement.state : "here",
				running: activity.kind === "running",
			},
		];
	});

const guestLeaseRemaining = (value: unknown) => {
	const remaining = new Map<string, number>();
	for (const raw of Array.isArray(value) ? value : []) {
		const lease = (raw ?? {}) as Record<string, unknown>;
		if (
			typeof lease.leaseId === "string" &&
			typeof lease.remainingMonotonicMs === "number" &&
			lease.availability === "available"
		)
			remaining.set(lease.leaseId, lease.remainingMonotonicMs);
	}
	return remaining;
};

const isP256PublicJwk = (value: unknown): value is P256PublicJwk =>
	typeof value === "object" &&
	value !== null &&
	(value as Record<string, unknown>).kty === "EC" &&
	(value as Record<string, unknown>).crv === "P-256" &&
	typeof (value as Record<string, unknown>).x === "string" &&
	typeof (value as Record<string, unknown>).y === "string";

const leaseErrorToHostError = (error: LeaseError) =>
	new HostCallError({
		code:
			error.code === "revoked"
				? "fenced"
				: error.code === "generation_stale"
					? "conflict"
					: error.code === "expired" || error.code === "ttl_exceeded"
						? "invalid"
						: error.code === "storage_failed"
							? "unavailable"
							: "not_authorised",
		message: error.message,
		details: { lease: error.code },
	});

export const makeGuestParent = (deps: {
	readonly store: HostStoreWorkerService;
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly fleet: FleetService;
	readonly containers: ContainerController;
	readonly inference: HostInference;
	readonly scope: Scope.Scope;
}) =>
	Effect.gen(function* () {
		const { store, layout, identity, fleet, containers, inference } = deps;
		const links = new Map<string, Fiber.Fiber<unknown, unknown>>();
		const pendingTokenContext = new Map<
			string,
			{ readonly threadId: typeof ThreadId.Type; readonly placementEpoch: number }
		>();
		const linkSocket = (containerHostId: string) =>
			join(layout.home, "links", `${containerHostId}.sock`);
		const missionSocket = join(layout.home, "mission.sock");
		const exportsKey = (containerHostId: string) => `${CONTAINER_EXPORTS_PREFIX}${containerHostId}`;

		const findGuestByPrincipal = (recipientId: string) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const rows = yield* containers
					.list()
					.pipe(Effect.orElseSucceed(() => [] as ContainerRow[]));
				for (const row of rows) {
					if (row.observed_state !== "running") continue;
					const name = guestName(row);
					const found = yield* fleet.resolve(name).pipe(Effect.option);
					if (found._tag === "None" || found.value.state !== "ready") continue;
					const host = found.value;
					const enrolment = host.facts.enrolment as GuestEnrolmentFacts | undefined;
					if (
						!enrolment ||
						enrolment.principalId !== recipientId ||
						enrolment.epoch !== row.epoch ||
						enrolment.expiresAtMs <= nowMs ||
						!isP256PublicJwk(host.facts.kxPublicJwk)
					)
						continue;
					return { row, host, enrolment, kxPublicJwk: host.facts.kxPublicJwk };
				}
				return undefined;
			});

		const deliverRevocation = (notice: LeaseRevocationNotice) =>
			Effect.gen(function* () {
				if (notice.recipientId === undefined) return;
				const found = yield* findGuestByPrincipal(notice.recipientId);
				if (!found) return;
				yield* fleet
					.call(
						found.host.name,
						"credential.lease.revoke",
						{ custodianHostId: identity.hostId, notice },
						20_000,
					)
					.pipe(Effect.ignore);
			});

		const custodian = yield* makeCredentialCustodian({
			db: store.sqlExecutor,
			verifyRecipientPlacement: ({ hostId: reqHostId, recipientId, profileId, threads }) =>
				Effect.gen(function* () {
					if (reqHostId !== identity.hostId)
						return {
							kind: "denied" as const,
							code: "unauthorized" as const,
							message: `Unexpected authority host ${reqHostId}`,
						};
					const found = yield* findGuestByPrincipal(recipientId);
					if (!found)
						return {
							kind: "denied" as const,
							code: "unauthorized" as const,
							message: `Recipient ${recipientId} holds no current guest enrolment on this host`,
						};
					const threadId = threads[0];
					if (threadId !== undefined)
						pendingTokenContext.set(profileId, {
							threadId,
							placementEpoch: found.enrolment.epoch,
						});
					return {
						kind: "admitted" as const,
						publicKey: found.kxPublicJwk,
						revision: `${found.row.container_host_id}:${found.enrolment.epoch}:${found.enrolment.issuedAtMs}`,
						membershipSeq: found.enrolment.epoch,
						placementEpoch: found.enrolment.epoch,
					};
				}),
			credentialSource: {
				getAccessToken: ({ profileId, minValidityMs, rejectedTokenId }) =>
					Effect.gen(function* () {
						const ctx = pendingTokenContext.get(profileId);
						if (!ctx)
							return yield* new LeaseError({
								code: "unauthorized",
								message: `Missing thread context for lease on ${profileId}`,
							});
						return yield* inference.lendToken({
							profileId,
							minValidityMs,
							threadId: ctx.threadId,
							placementEpoch: ctx.placementEpoch,
							...(rejectedTokenId !== undefined ? { rejectedTokenId } : {}),
						});
					}),
			},
			isProfileAllowed: (profileId) =>
				inference.fenced(profileId).pipe(Effect.map((isFenced) => !isFenced)),
			onRevocationNotice: deliverRevocation,
		}).pipe(
			Effect.mapError(
				(error) => new HostStoreError({ code: "io", message: error.message, cause: error }),
			),
		);

		const liveLeasesFor = (
			leases: readonly CommittedLeaseRecord[],
			recipientId: string,
			epoch: number,
		) => {
			const latest = new Map<string, CommittedLeaseRecord>();
			for (const lease of leases)
				if (
					lease.hostId === identity.hostId &&
					lease.revokedAtMs === null &&
					lease.recipientId === recipientId &&
					lease.placementEpoch === epoch
				)
					latest.set(lease.profileId, lease);
			return latest;
		};

		const lendProfile = (
			host: FleetHost,
			profileId: typeof InferenceProfileId.Type,
			threadId: typeof ThreadId.Type,
		) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const enrolment = host.facts.enrolment as GuestEnrolmentFacts | undefined;
				if (
					!enrolment ||
					enrolment.expiresAtMs <= nowMs ||
					!isP256PublicJwk(host.facts.kxPublicJwk)
				)
					return yield* new HostCallError({
						code: "not_authorised",
						message: `${host.name} holds no current enrolment with a key-exchange key`,
					});
				const recipientId = Schema.decodeUnknownSync(PrincipalId)(enrolment.principalId);
				yield* fleet.call(
					host.name,
					"inference.profile.borrow",
					{
						profileId,
						authorityHostId: identity.hostId,
						...(inference.loopbackEndpoint !== undefined
							? { endpoint: inference.loopbackEndpoint }
							: {}),
					},
					20_000,
				);
				const leases = yield* custodian.listLeases().pipe(Effect.mapError(leaseErrorToHostError));
				const existing = liveLeasesFor(leases, recipientId, enrolment.epoch).get(profileId);
				if (existing && existing.expiresAtMs - nowMs > LEASE_RENEW_BEFORE_MS)
					return {
						leaseId: existing.leaseId,
						profileId,
						generation: existing.generation,
					};
				const leaseId =
					existing?.leaseId ??
					Schema.decodeUnknownSync(CredentialLeaseId)(`cl_${generateDaemonUlid(nowMs)}`);
				const grant = yield* custodian
					.issueGrant({
						leaseId,
						hostId: identity.hostId,
						recipientId,
						profileId,
						threads: [threadId],
						minValidityMs: LEASE_GRANT_MIN_VALIDITY_MS,
						requestedTtlMs: LEASE_GRANT_TTL_MS,
					})
					.pipe(Effect.mapError(leaseErrorToHostError));
				yield* fleet.call(
					host.name,
					"credential.lease.install",
					{ custodianHostId: identity.hostId, grant },
					20_000,
				);
				return { leaseId, profileId, generation: grant.generation };
			});

		const acquireLease = (input: {
			readonly lease: typeof CredentialLeaseId.Type;
			readonly profileId: typeof InferenceProfileId.Type;
			readonly reason: "start" | "expiring" | "unauthorized";
			readonly rejectedTokenId?: string;
			readonly minValidityS?: number;
			readonly threads: readonly (typeof ThreadId.Type)[];
		}) =>
			Effect.gen(function* () {
				const found = yield* custodian.getLease(input.lease).pipe(Effect.result);
				if (found._tag === "Failure")
					return {
						type: "denied" as const,
						lease: input.lease,
						code: found.failure.code,
					};
				const existing = found.success;
				if (!existing)
					return {
						type: "denied" as const,
						lease: input.lease,
						code: "unauthorized",
					};
				if (existing.revokedAtMs !== null)
					return {
						type: "denied" as const,
						lease: input.lease,
						code: "revoked",
					};
				const issued = yield* custodian
					.issueGrant({
						leaseId: input.lease,
						hostId: identity.hostId,
						recipientId: existing.recipientId,
						profileId: input.profileId,
						threads: input.threads,
						minValidityMs:
							input.minValidityS !== undefined
								? input.minValidityS * 1_000
								: LEASE_GRANT_MIN_VALIDITY_MS,
						...(input.rejectedTokenId !== undefined
							? { rejectedTokenId: input.rejectedTokenId }
							: {}),
						requestedTtlMs: LEASE_GRANT_TTL_MS,
					})
					.pipe(Effect.result);
				if (issued._tag === "Failure")
					return {
						type: "denied" as const,
						lease: input.lease,
						code: issued.failure.code,
					};
				const grant = issued.success;
				return {
					type: "grant" as const,
					lease: grant.leaseId,
					generation: grant.generation,
					enc: grant.enc,
					sealed: grant.sealed,
					aad: {
						lessee: grant.aad.recipientId,
						lease: grant.aad.leaseId,
						profileId: grant.aad.profileId,
						generation: grant.aad.generation,
						expiresInS: grant.aad.expiresInS,
					},
				};
			});

		const revokeProfile = (
			profileId: typeof InferenceProfileId.Type,
			reason: "signout" | "reauth_required" | "unknown",
		) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				yield* custodian.revokeProfile(profileId, reason).pipe(
					Effect.retry({ times: 2 }),
					Effect.catch((error) =>
						Effect.logWarning(
							`Credential lease fence for ${profileId} was not persisted: ${error.message}`,
						),
					),
				);
				const targets = new Set<string>();
				const rows = yield* containers
					.list()
					.pipe(Effect.orElseSucceed(() => [] as ContainerRow[]));
				for (const row of rows) {
					if (row.observed_state !== "running") continue;
					const name = guestName(row);
					const found = yield* fleet.resolve(name).pipe(Effect.option);
					if (found._tag === "Some" && found.value.state === "ready" && found.value.facts.enrolment)
						targets.add(name);
				}
				const profileNotice: LeaseRevocationNotice = {
					type: "revoked",
					scope: "profile",
					profileId,
					reason,
					revokedAtMs: nowMs,
				};
				for (const hostName of targets) {
					yield* fleet
						.call(
							hostName,
							"credential.lease.revoke",
							{ custodianHostId: identity.hostId, notice: profileNotice },
							20_000,
						)
						.pipe(Effect.ignore);
				}
			});

		const revokeGuest = (row: ContainerRow) =>
			Effect.gen(function* () {
				const found = yield* fleet.resolve(guestName(row)).pipe(Effect.option);
				const enrolment =
					found._tag === "Some"
						? (found.value.facts.enrolment as GuestEnrolmentFacts | undefined)
						: undefined;
				if (enrolment?.principalId) {
					const parsed = Schema.decodeUnknownOption(PrincipalId)(enrolment.principalId);
					if (parsed._tag === "Some")
						yield* custodian.revokePrincipal(parsed.value, enrolment.epoch);
				}
			});

		inference.onSignOut((profileId) => revokeProfile(profileId, "signout"));

		const admit = (row: ContainerRow) => (host: FleetHost, guest: Record<string, unknown>) =>
			Effect.gen(function* () {
				const principal = guest.principalId;
				if (typeof principal !== "string")
					return yield* new HostCallError({
						code: "incompatible",
						message: `${host.name} answered host.identity without a principal`,
					});
				const nowMs = yield* Clock.currentTimeMillis;
				const grant = signContainerEnrollment({
					accountId: readUplinkConfig(layout)?.accountId ?? identity.principalId,
					parentHostId: identity.hostId,
					containerHostId: row.container_host_id,
					guestPrincipal: principal,
					epoch: row.epoch,
					nowMs,
					ttlMs: GUEST_ENROLMENT_TTL_MS,
					parentPrivateKeyPem: identity.ed25519PrivateKeyPem,
				});
				const reply = yield* fleet.call(host.name, "host.enrol", { enrolment: grant }, 20_000).pipe(
					Effect.map((result) => ({ accepted: true as const, result })),
					Effect.catch((error) =>
						error.code === "not_authorised" ||
						error.code === "invalid" ||
						error.code === "unsupported"
							? Effect.succeed({ accepted: false as const, message: error.message })
							: Effect.fail(error),
					),
				);
				if (!reply.accepted)
					return {
						containerHostId: row.container_host_id,
						enrolment: null,
						enrolmentProblem: reply.message,
					};
				const enrolment: GuestEnrolmentFacts = {
					epoch: grant.epoch,
					issuedAtMs: grant.issuedAtMs,
					expiresAtMs: grant.expiresAtMs,
					principalId: principal,
				};
				return {
					containerHostId: row.container_host_id,
					enrolment,
					enrolmentProblem: null,
					guestLink: reply.result.parentLink ?? null,
					signingPublicJwk: guest.signingPublicJwk ?? null,
					kxPublicJwk: guest.kxPublicJwk ?? null,
				};
			});

		const runLink = (row: ContainerRow) =>
			Effect.scoped(
				Effect.gen(function* () {
					const engine = yield* containers.engine(row.engine);
					const argv = yield* engine.attach(row.container_host_id, row.engine_object_id, [
						"hudson",
						"guest-link",
					]);
					const proc = yield* Effect.acquireRelease(
						Effect.sync(() =>
							Bun.spawn([...argv], { stdin: "pipe", stdout: "pipe", stderr: "ignore" }),
						),
						(child) => Effect.sync(() => child.kill()),
					);
					yield* relayMissionLink({
						readable: proc.stdout,
						write: (line) => {
							proc.stdin.write(line);
							void proc.stdin.flush();
						},
						listen: linkSocket(row.container_host_id),
						forward: missionSocket,
					});
				}),
			);

		const ensureLink = (row: ContainerRow) =>
			Effect.gen(function* () {
				if (links.has(row.container_host_id)) return;
				const fiber = yield* runLink(row).pipe(
					Effect.ignore,
					Effect.repeat(Schedule.spaced(1_000)),
					Effect.forkIn(deps.scope),
				);
				links.set(row.container_host_id, fiber);
			});

		const dropLink = (containerHostId: string) =>
			Effect.gen(function* () {
				const fiber = links.get(containerHostId);
				if (!fiber) return;
				links.delete(containerHostId);
				yield* Fiber.interrupt(fiber);
			});

		const networks = () =>
			store
				.read((tx) =>
					tx.all<{ readonly key: string; readonly value_json: string }>(
						"SELECT key, value_json FROM kv WHERE key >= ? AND key < ?",
						...kvPrefixBounds("mission_network:"),
					),
				)
				.pipe(
					Effect.mapError(mapStoreErr),
					Effect.map((rows) =>
						rows.map((row) => ({
							key: row.key,
							raw: row.value_json,
							config: JSON.parse(row.value_json) as NetworkConfig,
						})),
					),
				);

		const rewritePeers = (
			key: string,
			raw: string,
			config: NetworkConfig,
			peers: readonly NetworkPeer[],
		) =>
			canonicalJson(peers) === canonicalJson(config.peers)
				? Effect.void
				: store
						.write((tx, nowMs) => {
							tx.run(
								"UPDATE kv SET value_json = ?, revision = revision + 1, updated_ms = ? WHERE key = ? AND value_json = ?",
								canonicalJson({ ...config, peers }),
								nowMs,
								key,
								raw,
							);
						})
						.pipe(Effect.mapError(mapStoreErr));

		const share = (row: ContainerRow, host: FleetHost) =>
			Effect.gen(function* () {
				const guestLink = host.facts.guestLink;
				if (host.hostId === null || typeof guestLink !== "string" || !host.facts.signingPublicJwk)
					return;
				const guestHostId = host.hostId;
				const known = (host.facts.networks ?? {}) as Record<string, unknown>;
				const shared: Record<string, string> = {};
				for (const { key, raw, config } of yield* networks()) {
					if (config.homeHostId !== identity.hostId) continue;
					const peers = [
						...config.peers.filter((peer) => peer.hostId !== guestHostId),
						{
							hostId: guestHostId,
							publicKey: host.facts.signingPublicJwk,
							socketPath: linkSocket(row.container_host_id),
						},
					];
					if (peers.length > 32) continue;
					yield* rewritePeers(key, raw, config, peers);
					const guestConfig = {
						projectId: config.projectId,
						profileId: config.profileId,
						homeHostId: config.homeHostId,
						...(config.homeEpoch !== undefined ? { homeEpoch: config.homeEpoch } : {}),
						...(config.ops !== undefined ? { ops: config.ops } : {}),
						peers: [
							{
								hostId: identity.hostId,
								publicKey: identity.signingPublicJwk,
								socketPath: guestLink,
							},
						],
					};
					const digest = sha256Hex(canonicalJson(guestConfig));
					if (known[config.projectId] !== digest)
						yield* fleet.call(host.name, "mission.network.configure", guestConfig, 20_000);
					shared[config.projectId] = digest;
				}
				if (Object.keys(shared).length > 0) yield* fleet.setFacts(host.name, { networks: shared });
			});

		const unshare = (guestHostId: string) =>
			Effect.gen(function* () {
				for (const { key, raw, config } of yield* networks())
					yield* rewritePeers(
						key,
						raw,
						config,
						config.peers.filter((peer) => peer.hostId !== guestHostId),
					);
			});

		const readExports = (containerHostId: string) =>
			store.getKv(exportsKey(containerHostId)).pipe(
				Effect.mapError(mapStoreErr),
				Effect.map((value) => (value ?? null) as ContainerExportRecord | null),
			);

		const resumeQuiesced = (row: ContainerRow, host: FleetHost) =>
			Effect.gen(function* () {
				const record = yield* readExports(row.container_host_id);
				if (!record?.quiesced) return;
				yield* fleet.call(host.name, "host.resume", {}, 20_000);
				yield* store
					.setKv(exportsKey(row.container_host_id), { ...record, quiesced: false })
					.pipe(Effect.mapError(mapStoreErr));
			});

		const attach = (row: ContainerRow, host: FleetHost) =>
			Effect.gen(function* () {
				if (host.facts.enrolment === undefined) return;
				yield* ensureLink(row);
				yield* resumeQuiesced(row, host);
				yield* share(row, host);
			});

		const renew = Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const leases = yield* custodian.listLeases().pipe(Effect.mapError(leaseErrorToHostError));
			for (const row of yield* containers.list().pipe(Effect.mapError(mapStoreErr))) {
				if (row.observed_state !== "running") continue;
				const name = guestName(row);
				const found = yield* fleet.resolve(name).pipe(Effect.option);
				if (found._tag === "None" || found.value.state !== "ready") continue;
				let host = found.value;
				const enrolment = host.facts.enrolment as GuestEnrolmentFacts | undefined;
				if (
					enrolment === undefined ||
					enrolment.epoch !== row.epoch ||
					enrolment.expiresAtMs - nowMs < GUEST_ENROLMENT_TTL_MS / 2
				) {
					const guest = yield* fleet.call(name, "host.identity", {}, 20_000);
					host = yield* fleet.setFacts(name, yield* admit(row)(host, guest));
				}
				yield* attach(row, host).pipe(Effect.ignore);
				const enrolled = host.facts.enrolment as GuestEnrolmentFacts | undefined;
				if (enrolled === undefined) continue;
				const live = liveLeasesFor(leases, enrolled.principalId, enrolled.epoch);
				if (live.size === 0) continue;
				const held = yield* fleet.call(name, "credential.lease.list", {}, 20_000).pipe(
					Effect.map((result) => guestLeaseRemaining(result.leases)),
					Effect.orElseSucceed(() => undefined),
				);
				for (const lease of live.values()) {
					const guestRemainingMs = held?.get(lease.leaseId);
					const guestNeedsGrant =
						held !== undefined &&
						(guestRemainingMs === undefined || guestRemainingMs <= LEASE_RENEW_BEFORE_MS);
					if (!guestNeedsGrant && lease.expiresAtMs - nowMs > LEASE_RENEW_BEFORE_MS) continue;
					const granted = yield* custodian
						.issueGrant({
							leaseId: lease.leaseId,
							hostId: identity.hostId,
							recipientId: lease.recipientId,
							profileId: lease.profileId,
							threads: lease.threads,
							minValidityMs: LEASE_GRANT_MIN_VALIDITY_MS,
							requestedTtlMs: LEASE_GRANT_TTL_MS,
						})
						.pipe(Effect.option);
					if (granted._tag !== "Some") continue;
					const improves =
						held === undefined
							? granted.value.aad.expiresAtMs > lease.expiresAtMs
							: granted.value.aad.expiresInS * 1_000 >
								(guestRemainingMs ?? 0) + 2 * LEASE_RENEW_TICK_MS;
					if (!improves) continue;
					yield* fleet
						.call(
							name,
							"credential.lease.install",
							{ custodianHostId: identity.hostId, grant: granted.value },
							20_000,
						)
						.pipe(Effect.ignore);
				}
			}
		});

		const listThreads = (name: string) =>
			fleet
				.call(name, "thread.list", { limit: 500 }, 30_000)
				.pipe(Effect.map((result) => guestThreads(result.threads)));

		const settle = (name: string, liveCommands: "wait" | "stop") =>
			Effect.gen(function* () {
				const deadline = (yield* Clock.currentTimeMillis) + QUIESCE_LIMIT_MS;
				let interrupted = false;
				for (;;) {
					const running = (yield* listThreads(name)).filter((thread) => thread.running);
					if (running.length === 0) return true;
					if (liveCommands === "stop" && !interrupted) {
						interrupted = true;
						yield* Effect.forEach(
							running,
							(thread) =>
								fleet
									.call(
										name,
										"thread.interrupt",
										{ thread: thread.threadId, queue: "keep" },
										20_000,
									)
									.pipe(Effect.ignore),
							{ discard: true },
						);
					}
					if ((yield* Clock.currentTimeMillis) >= deadline) return false;
					yield* Effect.sleep(500);
				}
			});

		const quiesce = (row: ContainerRow, liveCommands: "wait" | "stop") =>
			Effect.gen(function* () {
				const name = guestName(row);
				const atMs = yield* Clock.currentTimeMillis;
				const found = yield* fleet.resolve(name).pipe(Effect.option);
				const record = (problem: string): ContainerExportRecord => ({
					containerHostId: row.container_host_id,
					epoch: row.epoch,
					quiesced: false,
					atMs,
					liveCommands,
					threads: [],
					problem,
				});
				if (
					found._tag === "None" ||
					found.value.state !== "ready" ||
					found.value.facts.enrolment === undefined ||
					!row.engine_object_id
				) {
					const previous = yield* readExports(row.container_host_id);
					const missing = {
						...record(
							found._tag === "Some" && found.value.state === "ready"
								? "The guest is not enrolled, so its threads were not exported"
								: "The guest was not reachable, so its threads were not exported",
						),
						...(previous ? { threads: previous.threads } : {}),
					};
					yield* store
						.setKv(exportsKey(row.container_host_id), missing)
						.pipe(Effect.mapError(mapStoreErr));
					return missing;
				}
				yield* fleet.call(name, "host.drain", { reason: "container.stop" }, 20_000);
				const settled = yield* settle(name, liveCommands);
				if (!settled) {
					yield* fleet.call(name, "host.resume", {}, 20_000).pipe(Effect.ignore);
					return yield* new HostCallError({
						code: "busy",
						message: `Container host ${row.container_host_id} still has running work after ${QUIESCE_LIMIT_MS / 1000} s; stop it with liveCommands "stop"`,
						details: { containerHostId: row.container_host_id },
					});
				}
				const engine = yield* containers
					.engine(row.engine)
					.pipe(
						Effect.mapError(
							(error) => new HostCallError({ code: "unavailable", message: error.message }),
						),
					);
				const objectId = row.engine_object_id;
				const directory = join(layout.exportsDir, "containers", row.container_host_id);
				ensurePrivateDirectorySync(directory, { recursive: true, stopAt: layout.home });
				const threads: ContainerExportedThread[] = [];
				for (const thread of yield* listThreads(name)) {
					if (thread.placementState !== "here") continue;
					const exported = yield* fleet.call(
						name,
						"thread.export",
						{ threadId: thread.threadId, stage: yield* mintUuidv7, format: "jsonl" },
						60_000,
					);
					const receipt = (exported.receipt ?? {}) as Record<string, unknown>;
					if (typeof receipt.path !== "string" || typeof receipt.manifestSha256 !== "string")
						return yield* new HostCallError({
							code: "incompatible",
							message: `The guest exported ${thread.threadId} without a receipt`,
						});
					const out = yield* engine
						.exec(objectId, ["cat", receipt.path])
						.pipe(
							Effect.mapError(
								(error) => new HostCallError({ code: "unavailable", message: error.message }),
							),
						);
					if (out.exitCode !== 0 || sha256Hex(out.stdout) !== receipt.manifestSha256)
						return yield* new HostCallError({
							code: "unavailable",
							message: `The export of ${thread.threadId} did not arrive intact from the guest`,
						});
					const path = join(directory, `${thread.threadId}.jsonl`);
					atomicPublishSync(path, out.stdout, layout.home);
					threads.push({
						threadId: thread.threadId,
						title: thread.title,
						path,
						bytes: Buffer.byteLength(out.stdout),
						sha256: receipt.manifestSha256,
					});
				}
				const done: ContainerExportRecord = {
					containerHostId: row.container_host_id,
					epoch: row.epoch,
					quiesced: true,
					atMs,
					liveCommands,
					threads,
				};
				yield* store
					.setKv(exportsKey(row.container_host_id), done)
					.pipe(Effect.mapError(mapStoreErr));
				yield* revokeGuest(row).pipe(Effect.ignore);
				return done;
			});

		const evacuate = (row: ContainerRow, liveCommands: "wait" | "stop") =>
			Effect.gen(function* () {
				const name = guestName(row);
				const host = yield* fleet.resolve(name);
				if (host.state !== "ready")
					return yield* new HostCallError({
						code: "unavailable",
						message: `Start container host ${row.container_host_id} before evacuating its threads`,
					});
				const threads = (yield* listThreads(name)).filter(
					(thread) => thread.placementState === "here",
				);
				const shared = (host.facts.networks ?? {}) as Record<string, unknown>;
				const stranded = threads.filter(
					(thread) => thread.projectId === null || shared[thread.projectId] === undefined,
				);
				if (stranded.length > 0)
					return yield* new HostCallError({
						code: "conflict",
						message: `These threads belong to no project this host is Home of, so they cannot move here: ${stranded.map((t) => t.threadId).join(", ")}. Export them, or pass threads: "discard"`,
						details: { threads: stranded.map((t) => t.threadId) },
					});
				const moved: EvacuatedThread[] = [];
				for (const thread of threads) {
					const migrationId = yield* mintUuidv7;
					yield* fleet.call(
						name,
						"thread.move",
						{ threadId: thread.threadId, toHostId: identity.hostId, migrationId, liveCommands },
						180_000,
					);
					const deadline = (yield* Clock.currentTimeMillis) + 180_000;
					for (;;) {
						const status = yield* fleet
							.call(name, "move.status", { migrationId }, 20_000)
							.pipe(Effect.option);
						const phase =
							status._tag === "Some"
								? (
										(status.value.migrations as { phase?: unknown }[] | undefined)?.[0] ?? {
											phase: status.value.phase,
										}
									).phase
								: undefined;
						if (phase === "complete") break;
						if (phase === "aborted" || phase === "failed")
							return yield* new HostCallError({
								code: "aborted",
								message: `Moving ${thread.threadId} out of ${row.container_host_id} ${phase}; the container was kept`,
								details: { threadId: thread.threadId, migrationId, moved },
							});
						if ((yield* Clock.currentTimeMillis) >= deadline)
							return yield* new HostCallError({
								code: "unavailable",
								message: `Moving ${thread.threadId} out of ${row.container_host_id} did not finish; the container was kept`,
								details: { threadId: thread.threadId, migrationId, moved },
							});
						yield* Effect.sleep(500);
					}
					moved.push({ threadId: thread.threadId, migrationId, toHostId: identity.hostId });
				}
				return moved;
			});

		const release = (row: ContainerRow) =>
			Effect.gen(function* () {
				yield* revokeGuest(row).pipe(Effect.ignore);
				yield* dropLink(row.container_host_id);
				const found = yield* fleet.resolve(guestName(row)).pipe(Effect.option);
				if (found._tag === "Some" && found.value.hostId !== null)
					yield* unshare(found.value.hostId);
			});

		return {
			admit,
			attach,
			renew,
			quiesce,
			evacuate,
			release,
			dropLink,
			exports: readExports,
			lendProfile,
			acquireLease,
			revokeProfile,
		};
	});

export type GuestParent = Effect.Success<ReturnType<typeof makeGuestParent>>;
