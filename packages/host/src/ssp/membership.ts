import { canonicalJson } from "@hudson/protocol/canonical";
import {
	accountIdFromGenesis,
	jwkThumbprint,
	membershipEntryHash,
	type SignedMembershipEntry,
	type VerifiedMembershipState,
	verifyMembershipChain,
} from "@hudson/protocol/trust";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { verifyHostAdmission } from "../enrollment.ts";
import { HostCallError } from "../errors.ts";
import type { HostIdentityRecord } from "../identity.ts";
import { ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";
import { decodeSspParams } from "./settings.ts";

const LOCAL_MEMBERSHIP_KEY = "local_membership:state";
const LOCAL_PLACEMENT_FREEZE_KEY = "local_placement:freeze";
const LOCAL_PLACEMENT_COMMIT_KEY = "local_placement:commit";

interface LocalMembershipState {
	readonly account: string;
	readonly genesisHash: string;
	readonly head: { readonly seq: number; readonly hash: string };
	readonly entries: readonly SignedMembershipEntry[];
	readonly controlOrigin?: string;
	readonly jurisdiction?: "eu";
	readonly initializedAtMs: number;
}

type FrozenPlacementRow =
	| {
			readonly resourceId: string;
			readonly epoch: number;
			readonly state: "settled";
			readonly hostId: string;
	  }
	| {
			readonly resourceId: string;
			readonly epoch: number;
			readonly state: "migrating";
			readonly hostId: string;
			readonly migration:
				| {
						readonly id: string;
						readonly targetHostId: string | null;
						readonly deadline: number;
						readonly phase: "intent";
				  }
				| {
						readonly id: string;
						readonly targetHostId: string;
						readonly deadline: number;
						readonly phase: "verified";
						readonly manifestSha256: string;
				  };
	  }
	| {
			readonly resourceId: string;
			readonly epoch: number;
			readonly state: "stored";
			readonly holder: { readonly kind: "custodian"; readonly hostId: string };
	  };

interface PlacementFreezeState {
	readonly id: string;
	readonly account: string;
	readonly head: { readonly seq: number; readonly hash: string };
	readonly rows: readonly FrozenPlacementRow[];
	readonly frozenAtMs: number;
}

interface PlacementCommitState {
	readonly id: string;
	readonly head: { readonly seq: number; readonly hash: string };
	readonly locator: {
		readonly origin: string;
		readonly account: string;
		readonly jurisdiction?: "eu";
		readonly owner?: { readonly kind: "account"; readonly id: string };
	};
	readonly rows: number;
	readonly committedAtMs: number;
}

const hubRefusal: Readonly<Record<number, HostCallError["code"]>> = {
	400: "invalid",
	401: "not_authorised",
	403: "forbidden",
	404: "not_found",
	409: "conflict",
};

const refusedBy = (response: Response) =>
	Effect.promise(() =>
		response
			.json()
			.then((body: { readonly message?: unknown }) =>
				typeof body.message === "string" ? body.message.slice(0, 200) : "",
			)
			.catch(() => ""),
	).pipe(
		Effect.flatMap((detail) =>
			Effect.fail(
				new HostCallError({
					code: hubRefusal[response.status] ?? "unavailable",
					message: `The control plane refused the membership log request (HTTP ${response.status}${detail ? `: ${detail}` : ""}).`,
				}),
			),
		),
	);

const replyBody = (response: Response) =>
	Effect.tryPromise({
		try: () => response.json() as Promise<Record<string, unknown>>,
		catch: () =>
			new HostCallError({
				code: "unavailable",
				message: "The control plane sent a malformed reply.",
			}),
	});

function verifyLocalMembershipChain(
	identity: HostIdentityRecord,
	account: string,
	expectedOrigin: string | undefined,
	entries: readonly SignedMembershipEntry[],
	nowSeconds: number,
): Effect.Effect<
	{ readonly genesisHash: string; readonly state: VerifiedMembershipState },
	HostCallError
> {
	return Effect.gen(function* () {
		const verified = yield* Effect.try({
			try: () => {
				if (entries.length === 0) throw new Error("Membership log is empty");
				if (accountIdFromGenesis(entries[0]) !== account) {
					throw new Error("The signed log names a different account");
				}
				const genesisHash = membershipEntryHash(entries[0]);
				const state = verifyMembershipChain(genesisHash, entries, { now: nowSeconds });
				return { genesisHash, state };
			},
			catch: (error) =>
				new HostCallError({
					code: "invalid",
					message: `Membership log failed verification: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
		if (
			expectedOrigin !== undefined &&
			verified.state.origin !== null &&
			verified.state.origin !== expectedOrigin
		) {
			return yield* new HostCallError({
				code: "invalid",
				message: "The control plane origin differs from the signed membership log.",
			});
		}
		const principal = verified.state.principals.get(identity.principalId);
		if (
			!principal ||
			principal.revoked ||
			principal.record.kind !== "host" ||
			principal.record.hostId !== identity.hostId ||
			jwkThumbprint(principal.record.sig) !== jwkThumbprint(identity.signingPublicJwk)
		) {
			return yield* new HostCallError({
				code: "not_authorised",
				message: "The signed membership log does not admit this host.",
			});
		}
		return verified;
	});
}

function mergeEntries(
	existing: LocalMembershipState | undefined,
	incoming: readonly SignedMembershipEntry[],
): Effect.Effect<readonly SignedMembershipEntry[], HostCallError> {
	const first = incoming[0];
	if (!first) {
		return Effect.fail(
			new HostCallError({ code: "invalid", message: "Membership entries must not be empty." }),
		);
	}
	if (first.seq === 0) return Effect.succeed(incoming);
	if (!existing || first.seq > existing.entries.length) {
		return Effect.fail(
			new HostCallError({
				code: "conflict",
				message: "Membership entries do not connect to this host's verified log.",
			}),
		);
	}
	return Effect.succeed([...existing.entries.slice(0, first.seq), ...incoming]);
}

function upsertKvSync(
	tx: { readonly run: (sql: string, ...bindings: readonly (string | number | null)[]) => unknown },
	key: string,
	value: unknown,
	nowMs: number,
): void {
	tx.run(
		`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
		 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
		key,
		canonicalJson(value),
		nowMs,
	);
}

function readKvSync<T>(
	tx: {
		readonly get: <R extends object>(
			sql: string,
			...bindings: readonly (string | number | null)[]
		) => R | undefined;
	},
	key: string,
): T | undefined {
	const row = tx.get<{ readonly value_json: string }>(
		"SELECT value_json FROM kv WHERE key = ?",
		key,
	);
	return row ? (JSON.parse(row.value_json) as T) : undefined;
}

export const makeMembershipHandlers = (deps: SspDeps): SspHandlers => {
	const { identity, options, store } = deps;
	return {
		"log.entries": ({ params }) =>
			Effect.gen(function* () {
				const { after } = (yield* decodeSspParams("log.entries", params)) as { after: number };
				if (deps.edgeUplink && options.edgeUplink) {
					const { accountId, controlOrigin } = options.edgeUplink;
					const response = yield* deps.edgeUplink.authorizedFetch({
						method: "GET",
						path: `/v1/accounts/${encodeURIComponent(accountId)}/log`,
					});
					if (!response.ok) return yield* refusedBy(response);
					const body = yield* replyBody(response);
					const entries = Array.isArray(body.entries) ? body.entries : [];
					const state = yield* verifyHostAdmission(
						identity,
						accountId,
						controlOrigin,
						entries,
						Math.floor((yield* Clock.currentTimeMillis) / 1000),
					);
					return {
						head: state.head,
						entries: entries.filter((entry) => (entry as { seq: number }).seq > after),
					};
				}
				const local = (yield* store
					.getKv(LOCAL_MEMBERSHIP_KEY)
					.pipe(Effect.mapError(mapStoreErr))) as LocalMembershipState | undefined;
				if (!local) {
					return yield* new HostCallError({
						code: "unavailable",
						message:
							"This host is not enrolled with a control plane, which keeps the account's membership log.",
					});
				}
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const verified = yield* verifyLocalMembershipChain(
					identity,
					local.account,
					local.controlOrigin,
					local.entries,
					nowSeconds,
				);
				return {
					head: verified.state.head,
					entries: local.entries.filter((entry) => entry.seq > after),
				};
			}),
		"host.membership.initialize": ownerOnly(({ params, nowMs }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("host.membership.initialize", params)) as {
					readonly account: string;
					readonly genesis_hash: string;
					readonly log: readonly [SignedMembershipEntry, SignedMembershipEntry];
				};
				if (options.edgeUplink && options.edgeUplink.accountId !== decoded.account) {
					return yield* new HostCallError({
						code: "conflict",
						message: "This host is already enrolled in another account.",
					});
				}
				const nowSeconds = Math.floor(nowMs / 1000);
				const verified = yield* verifyLocalMembershipChain(
					identity,
					decoded.account,
					undefined,
					decoded.log,
					nowSeconds,
				);
				if (verified.genesisHash !== decoded.genesis_hash) {
					return yield* new HostCallError({
						code: "invalid",
						message: "The genesis hash does not match the provided membership log.",
					});
				}
				const head = { seq: verified.state.head.seq, hash: verified.state.head.hash };
				return yield* store
					.write((tx, txNowMs) => {
						const existing = readKvSync<LocalMembershipState>(tx, LOCAL_MEMBERSHIP_KEY);
						if (existing) {
							if (
								existing.account === decoded.account &&
								existing.genesisHash === decoded.genesis_hash &&
								canonicalJson(existing.entries.slice(0, decoded.log.length)) ===
									canonicalJson(decoded.log)
							) {
								return { head: existing.head };
							}
							throw new HostCallError({
								code: "conflict",
								message: "Local membership is already initialized with a different account or log.",
							});
						}
						const nextState: LocalMembershipState = {
							account: decoded.account,
							genesisHash: decoded.genesis_hash,
							head,
							entries: [...decoded.log],
							initializedAtMs: txNowMs,
						};
						upsertKvSync(tx, LOCAL_MEMBERSHIP_KEY, nextState, txNowMs);
						return { head };
					})
					.pipe(Effect.mapError(mapStoreErr));
			}),
		),
		"host.placement.freeze": ownerOnly(({ params, nowMs }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("host.placement.freeze", params)) as {
					readonly id: string;
					readonly head: { readonly seq: number; readonly hash: string };
					readonly entries: readonly SignedMembershipEntry[];
					readonly account: string;
				};
				if (options.edgeUplink && options.edgeUplink.accountId !== decoded.account) {
					return yield* new HostCallError({
						code: "conflict",
						message: "This host belongs to a different account.",
					});
				}
				const existingMembership = (yield* store
					.getKv(LOCAL_MEMBERSHIP_KEY)
					.pipe(Effect.mapError(mapStoreErr))) as LocalMembershipState | undefined;
				if (existingMembership && existingMembership.account !== decoded.account) {
					return yield* new HostCallError({
						code: "conflict",
						message: "This host's membership belongs to a different account.",
					});
				}
				const merged = yield* mergeEntries(existingMembership, decoded.entries);
				const verified = yield* verifyLocalMembershipChain(
					identity,
					decoded.account,
					undefined,
					merged,
					Math.floor(nowMs / 1000),
				);
				if (
					verified.state.head.seq !== decoded.head.seq ||
					verified.state.head.hash !== decoded.head.hash
				) {
					return yield* new HostCallError({
						code: "conflict",
						message: "The membership head does not match the verified log.",
					});
				}
				if (existingMembership && existingMembership.genesisHash !== verified.genesisHash) {
					return yield* new HostCallError({
						code: "conflict",
						message: "The membership log genesis does not match this host's account.",
					});
				}
				return yield* store
					.write((tx, txNowMs) => {
						const committed = readKvSync<PlacementCommitState>(tx, LOCAL_PLACEMENT_COMMIT_KEY);
						if (committed && committed.id !== decoded.id) {
							throw new HostCallError({
								code: "conflict",
								message: "Local placement has already been committed under another operation.",
							});
						}
						const frozen = readKvSync<PlacementFreezeState>(tx, LOCAL_PLACEMENT_FREEZE_KEY);
						if (frozen) {
							if (
								frozen.id === decoded.id &&
								frozen.account === decoded.account &&
								frozen.head.seq === decoded.head.seq &&
								frozen.head.hash === decoded.head.hash
							) {
								return { rows: frozen.rows };
							}
							throw new HostCallError({
								code: "busy",
								message: "Another placement freeze is already active on this host.",
							});
						}
						const placementRows = tx.all<{
							readonly thread_id: string;
							readonly host_id: string;
							readonly placement_epoch: number;
							readonly state: string;
							readonly migration_id: string | null;
							readonly peer_host_id: string | null;
							readonly snapshot_digest: string | null;
							readonly deadline_ms: number | null;
						}>(
							`SELECT thread_id, host_id, placement_epoch, state, migration_id, peer_host_id, snapshot_digest, deadline_ms
							 FROM placements
							 WHERE (account_id IS NULL OR account_id = ?) AND state IN ('settled', 'migrating', 'stored')
							 ORDER BY thread_id ASC`,
							decoded.account,
						);
						const seen = new Set<string>();
						const rows: FrozenPlacementRow[] = [];
						for (const row of placementRows) {
							seen.add(row.thread_id);
							if (row.state === "settled") {
								rows.push({
									resourceId: row.thread_id,
									epoch: row.placement_epoch,
									state: "settled",
									hostId: row.host_id,
								});
							} else if (row.state === "migrating" && row.migration_id) {
								if (row.snapshot_digest && row.peer_host_id) {
									rows.push({
										resourceId: row.thread_id,
										epoch: row.placement_epoch,
										state: "migrating",
										hostId: row.host_id,
										migration: {
											id: row.migration_id,
											targetHostId: row.peer_host_id,
											deadline: row.deadline_ms ?? txNowMs,
											phase: "verified",
											manifestSha256: row.snapshot_digest,
										},
									});
								} else {
									rows.push({
										resourceId: row.thread_id,
										epoch: row.placement_epoch,
										state: "migrating",
										hostId: row.host_id,
										migration: {
											id: row.migration_id,
											targetHostId: row.peer_host_id,
											deadline: row.deadline_ms ?? txNowMs,
											phase: "intent",
										},
									});
								}
							} else if (row.state === "stored") {
								rows.push({
									resourceId: row.thread_id,
									epoch: row.placement_epoch,
									state: "stored",
									holder: { kind: "custodian", hostId: row.host_id },
								});
							}
						}
						const unplacedThreads = tx.all<{
							readonly thread_id: string;
							readonly host_id: string;
							readonly placement_epoch: number;
						}>(
							`SELECT thread_id, host_id, placement_epoch
							 FROM threads
							 WHERE (account_id IS NULL OR account_id = ?)
							   AND placement_state = 'here'
							   AND lifecycle != 'deleted'
							 ORDER BY thread_id ASC`,
							decoded.account,
						);
						for (const thread of unplacedThreads) {
							if (seen.has(thread.thread_id)) continue;
							rows.push({
								resourceId: thread.thread_id,
								epoch: thread.placement_epoch,
								state: "settled",
								hostId: thread.host_id,
							});
						}
						const nextMembership: LocalMembershipState = {
							account: decoded.account,
							genesisHash: verified.genesisHash,
							head: { seq: verified.state.head.seq, hash: verified.state.head.hash },
							entries: [...merged],
							...(existingMembership?.controlOrigin !== undefined
								? { controlOrigin: existingMembership.controlOrigin }
								: {}),
							...(existingMembership?.jurisdiction !== undefined
								? { jurisdiction: existingMembership.jurisdiction }
								: {}),
							initializedAtMs: existingMembership?.initializedAtMs ?? txNowMs,
						};
						if (!existingMembership || nextMembership.head.seq >= existingMembership.head.seq) {
							upsertKvSync(tx, LOCAL_MEMBERSHIP_KEY, nextMembership, txNowMs);
						}
						const nextFreeze: PlacementFreezeState = {
							id: decoded.id,
							account: decoded.account,
							head: nextMembership.head,
							rows,
							frozenAtMs: txNowMs,
						};
						upsertKvSync(tx, LOCAL_PLACEMENT_FREEZE_KEY, nextFreeze, txNowMs);
						return { rows };
					})
					.pipe(Effect.mapError(mapStoreErr));
			}),
		),
		"host.placement.commit": ownerOnly(({ params, nowMs }) =>
			Effect.gen(function* () {
				const decoded = (yield* decodeSspParams("host.placement.commit", params)) as {
					readonly id: string;
					readonly head: { readonly seq: number; readonly hash: string };
					readonly entries: readonly SignedMembershipEntry[];
					readonly locator: {
						readonly origin: string;
						readonly account: string;
						readonly jurisdiction?: "eu";
						readonly owner?: { readonly kind: "account"; readonly id: string };
					};
					readonly rows: number;
				};
				if (options.edgeUplink && options.edgeUplink.accountId !== decoded.locator.account) {
					return yield* new HostCallError({
						code: "conflict",
						message: "This host belongs to a different account.",
					});
				}
				const existingMembership = (yield* store
					.getKv(LOCAL_MEMBERSHIP_KEY)
					.pipe(Effect.mapError(mapStoreErr))) as LocalMembershipState | undefined;
				if (existingMembership && existingMembership.account !== decoded.locator.account) {
					return yield* new HostCallError({
						code: "conflict",
						message: "This host's membership belongs to a different account.",
					});
				}
				const merged = yield* mergeEntries(existingMembership, decoded.entries);
				const verified = yield* verifyLocalMembershipChain(
					identity,
					decoded.locator.account,
					decoded.locator.origin,
					merged,
					Math.floor(nowMs / 1000),
				);
				if (
					verified.state.head.seq !== decoded.head.seq ||
					verified.state.head.hash !== decoded.head.hash
				) {
					return yield* new HostCallError({
						code: "conflict",
						message: "The membership head does not match the verified log.",
					});
				}
				if (existingMembership && existingMembership.genesisHash !== verified.genesisHash) {
					return yield* new HostCallError({
						code: "conflict",
						message: "The membership log genesis does not match this host's account.",
					});
				}
				return yield* store
					.write((tx, txNowMs) => {
						const committed = readKvSync<PlacementCommitState>(tx, LOCAL_PLACEMENT_COMMIT_KEY);
						if (committed) {
							if (
								committed.id === decoded.id &&
								committed.head.seq === decoded.head.seq &&
								committed.head.hash === decoded.head.hash &&
								committed.rows === decoded.rows &&
								canonicalJson(committed.locator) === canonicalJson(decoded.locator)
							) {
								return {};
							}
							throw new HostCallError({
								code: "conflict",
								message: "Local placement is already committed with different terms.",
							});
						}
						const frozen = readKvSync<PlacementFreezeState>(tx, LOCAL_PLACEMENT_FREEZE_KEY);
						if (!frozen || frozen.id !== decoded.id || frozen.account !== decoded.locator.account) {
							throw new HostCallError({
								code: "conflict",
								message: "Placement commit requires a matching active placement freeze.",
							});
						}
						if (frozen.rows.length !== decoded.rows) {
							throw new HostCallError({
								code: "conflict",
								message: `Placement commit row count (${decoded.rows}) does not match frozen placement count (${frozen.rows.length}).`,
							});
						}
						tx.run(
							"UPDATE placements SET account_id = ?, updated_ms = ? WHERE account_id IS NULL",
							decoded.locator.account,
							txNowMs,
						);
						tx.run(
							"UPDATE threads SET account_id = ?, updated_ms = ? WHERE account_id IS NULL",
							decoded.locator.account,
							txNowMs,
						);
						const nextMembership: LocalMembershipState = {
							account: decoded.locator.account,
							genesisHash: verified.genesisHash,
							head: { seq: verified.state.head.seq, hash: verified.state.head.hash },
							entries: [...merged],
							controlOrigin: decoded.locator.origin,
							...(decoded.locator.jurisdiction !== undefined
								? { jurisdiction: decoded.locator.jurisdiction }
								: {}),
							initializedAtMs: existingMembership?.initializedAtMs ?? txNowMs,
						};
						upsertKvSync(tx, LOCAL_MEMBERSHIP_KEY, nextMembership, txNowMs);
						tx.run("DELETE FROM kv WHERE key = ?", LOCAL_PLACEMENT_FREEZE_KEY);
						const nextCommit: PlacementCommitState = {
							id: decoded.id,
							head: nextMembership.head,
							locator: decoded.locator,
							rows: decoded.rows,
							committedAtMs: txNowMs,
						};
						upsertKvSync(tx, LOCAL_PLACEMENT_COMMIT_KEY, nextCommit, txNowMs);
						return {};
					})
					.pipe(Effect.mapError(mapStoreErr));
			}),
		),
	};
};
