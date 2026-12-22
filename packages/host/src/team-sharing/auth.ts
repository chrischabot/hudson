import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	isExternalTeamToolAllowed,
	type SandboxedCheckoutEntry,
	SandboxedCheckoutsSchema,
	TEAM_EXTERNAL_REQUEST_MAX_BYTES,
	TEAM_GIT_DRAIN_TIMEOUT_MS,
	TEAM_MAX_PEERS,
	TEAM_READ_MAX_ANCESTRY,
	TEAM_WIRE_OPAQUE_ERROR,
	type TeamAccessMode,
	type TeamPeerRecord,
	type TeamShareAccessDecision,
	type TeamShareRecord,
	type TeamWireError,
	utf8ByteLength,
} from "@hudson/protocol/team-sharing";
import { atomicPublishSync, ensurePrivateDirectorySync } from "@hudson/store/fs";
import {
	openSqliteDatabase,
	type SqliteConnection,
	type SqliteReadSyncTx,
	type SqliteSyncTx,
} from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { HostCallError } from "../errors.ts";
import { isContainedPath } from "../executive-git.ts";

interface TeamThreadMeta {
	readonly threadId: string;
	readonly projectId: string | null;
	readonly parentThreadId: string | null;
	readonly delegate?: boolean;
	readonly blocked?: boolean;
	readonly deleted?: boolean;
}

export type ThreadMetaResolver = (threadId: string) => TeamThreadMeta | undefined;

interface EvaluateShareAccessInput {
	readonly peerId: string;
	readonly shareId: string;
	readonly mode: TeamAccessMode;
	readonly targetThreadId?: string;
	readonly resolveThreadMeta?: ThreadMetaResolver;
}

interface AuthorizeExternalTurnInput extends EvaluateShareAccessInput {
	readonly toolName?: string;
	readonly requestText?: string;
}

interface FenceCheckoutInput {
	readonly checkoutPath: string;
	readonly threadId?: string;
	readonly drainGitInspections?: Effect.Effect<void, HostCallError>;
}

type VerifiedReadResult<A> =
	| { readonly ok: true; readonly value: A }
	| { readonly ok: false; readonly wireError: TeamWireError };

export interface TeamShareAuthService {
	readonly rootDir: string;
	readonly hostId: string;
	readonly db: SqliteConnection;
	readonly activePeerEndpoints: Ref.Ref<ReadonlySet<string>>;
	readonly refreshPeerEndpoints: Effect.Effect<ReadonlySet<string>, HostCallError>;
	readonly syncSidecars: Effect.Effect<void, HostCallError>;
	readonly isEndpointActiveFast: (endpointId: string) => Effect.Effect<boolean>;
	readonly evaluateShareAccess: (
		input: EvaluateShareAccessInput,
	) => Effect.Effect<TeamShareAccessDecision, HostCallError>;
	readonly evaluateShareAccessSync: (
		tx: SqliteReadSyncTx,
		input: EvaluateShareAccessInput,
		nowMs: number,
	) => TeamShareAccessDecision;
	readonly runVerifiedRead: <A, E>(
		input: EvaluateShareAccessInput,
		readSnapshot: (
			decision: Extract<TeamShareAccessDecision, { readonly allowed: true }>,
		) => Effect.Effect<A, E>,
	) => Effect.Effect<VerifiedReadResult<A>, HostCallError | E>;
	readonly authorizeExternalTeamTurn: (
		input: AuthorizeExternalTurnInput,
	) => Effect.Effect<TeamShareAccessDecision, HostCallError>;
	readonly isReplyAuthorized: (
		peerId: string,
		shareId: string,
		threadId: string,
	) => Effect.Effect<boolean, HostCallError>;
	readonly verifyOnHello: (endpointId: string) => Effect.Effect<boolean, HostCallError>;
	readonly verifyPostInsert: (
		peerId: string,
		endpointId: string,
	) => Effect.Effect<boolean, HostCallError>;
	readonly verifyPreDispatch: (
		input: EvaluateShareAccessInput,
	) => Effect.Effect<TeamShareAccessDecision, HostCallError>;
	readonly verifyInsideWorker: (
		input: EvaluateShareAccessInput,
	) => Effect.Effect<TeamShareAccessDecision, HostCallError>;
	readonly fenceUnsandboxedGitAndDrain: (
		input: FenceCheckoutInput,
	) => Effect.Effect<
		{ readonly checkoutPath: string; readonly gitCommonDir: string },
		HostCallError
	>;
	readonly isCheckoutSandboxed: (candidatePath: string) => boolean;
	readonly listSandboxedCheckouts: () => readonly SandboxedCheckoutEntry[];
}

export class TeamShareAuth extends Context.Service<TeamShareAuth, TeamShareAuthService>()(
	"@hudson/host/TeamShareAuth",
) {}

const TEAM_SHARING_DDL: readonly string[] = Object.freeze([
	`CREATE TABLE IF NOT EXISTS team_peers(
		peer_id TEXT PRIMARY KEY,
		endpoint_id TEXT NOT NULL UNIQUE,
		display_name TEXT NOT NULL,
		signing_public_jwk TEXT NOT NULL,
		noise_public_key TEXT NOT NULL,
		transport_hint TEXT NOT NULL CHECK(transport_hint IN ('lan','webrtc','relay')),
		lan_url TEXT,
		relay_url TEXT,
		state TEXT NOT NULL CHECK(state IN ('active','revoked')),
		added_ms INTEGER NOT NULL,
		revoked_ms INTEGER,
		host_id TEXT NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS team_shares(
		share_id TEXT PRIMARY KEY,
		target_kind TEXT NOT NULL CHECK(target_kind IN ('thread','project','warp')),
		target_id TEXT NOT NULL,
		delegate INTEGER NOT NULL DEFAULT 0 CHECK(delegate IN (0,1)),
		created_by TEXT NOT NULL,
		expires_ms INTEGER,
		revoked_ms INTEGER,
		created_ms INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS team_share_acl(
		share_id TEXT NOT NULL REFERENCES team_shares(share_id) ON DELETE CASCADE,
		peer_id TEXT NOT NULL REFERENCES team_peers(peer_id) ON DELETE CASCADE,
		mode TEXT NOT NULL CHECK(mode IN ('read','write')),
		granted_ms INTEGER NOT NULL,
		PRIMARY KEY(share_id, peer_id)
	) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS team_share_revocations(
		revocation_id TEXT PRIMARY KEY,
		target_kind TEXT NOT NULL CHECK(target_kind IN ('peer','share','acl')),
		target_id TEXT NOT NULL,
		reason TEXT NOT NULL,
		revoked_ms INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS remote_routes(
		route_id TEXT PRIMARY KEY,
		peer_id TEXT NOT NULL,
		share_id TEXT NOT NULL,
		remote_thread_id TEXT NOT NULL,
		local_thread_id TEXT,
		updated_ms INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS remote_request_routes(
		request_id TEXT PRIMARY KEY,
		peer_id TEXT NOT NULL,
		share_id TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		state TEXT NOT NULL CHECK(state IN ('pending','delivered','failed','revoked')),
		reply_json TEXT,
		created_ms INTEGER NOT NULL,
		updated_ms INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS team_reply_outbox(
		outbox_id TEXT PRIMARY KEY,
		peer_id TEXT NOT NULL,
		share_id TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		request_id TEXT NOT NULL,
		reply_json TEXT NOT NULL,
		state TEXT NOT NULL CHECK(state IN ('pending','sending','delivered','revoked','failed')),
		attempts INTEGER NOT NULL DEFAULT 0,
		next_at_ms INTEGER NOT NULL,
		created_ms INTEGER NOT NULL,
		updated_ms INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_team_reply_outbox_due ON team_reply_outbox(peer_id, state, next_at_ms ASC)`,
	`CREATE TABLE IF NOT EXISTS team_pairing_offers(
		offer_id TEXT PRIMARY KEY,
		code_sha256 TEXT NOT NULL,
		endpoint_id TEXT NOT NULL,
		noise_public_key TEXT NOT NULL,
		relay_url TEXT,
		state TEXT NOT NULL CHECK(state IN ('open','awaiting_confirmation','consumed','burned','expired')),
		candidate_peer_id TEXT,
		candidate_endpoint TEXT,
		candidate_name TEXT,
		candidate_sig_jwk TEXT,
		candidate_nx TEXT,
		failed_attempts INTEGER NOT NULL DEFAULT 0,
		expires_ms INTEGER NOT NULL,
		created_ms INTEGER NOT NULL,
		updated_ms INTEGER NOT NULL
	) STRICT, WITHOUT ROWID`,
]);

interface PeerSqlRow {
	readonly peer_id: string;
	readonly endpoint_id: string;
	readonly display_name: string;
	readonly signing_public_jwk: string;
	readonly noise_public_key: string;
	readonly transport_hint: "lan" | "webrtc" | "relay";
	readonly lan_url: string | null;
	readonly relay_url: string | null;
	readonly state: "active" | "revoked";
	readonly added_ms: number;
	readonly revoked_ms: number | null;
	readonly host_id: string;
}

interface ShareSqlRow {
	readonly share_id: string;
	readonly target_kind: "thread" | "project" | "warp";
	readonly target_id: string;
	readonly delegate: number;
	readonly created_by: string;
	readonly expires_ms: number | null;
	readonly revoked_ms: number | null;
	readonly created_ms: number;
}

function toPeerRecord(row: PeerSqlRow): TeamPeerRecord {
	return {
		peerId: row.peer_id,
		endpointId: row.endpoint_id,
		displayName: row.display_name,
		signingPublicJwk: row.signing_public_jwk,
		noisePublicKey: row.noise_public_key,
		transportHint: row.transport_hint,
		lanUrl: row.lan_url,
		relayUrl: row.relay_url,
		state: row.state,
		addedMs: row.added_ms,
		revokedMs: row.revoked_ms,
		hostId: row.host_id,
	};
}

function toShareRecord(row: ShareSqlRow): TeamShareRecord {
	return {
		shareId: row.share_id,
		targetKind: row.target_kind,
		targetId: row.target_id,
		delegate: row.delegate === 1,
		createdBy: row.created_by,
		expiresMs: row.expires_ms,
		revokedMs: row.revoked_ms,
		createdMs: row.created_ms,
	};
}

const mapAuthDbError = (error: unknown) =>
	error instanceof HostCallError
		? error
		: new HostCallError({
				code: "unavailable",
				message: error instanceof Error ? error.message : String(error),
			});

function shareCoversThreadWithAncestry(
	share: ShareSqlRow,
	targetThreadId: string,
	resolveThreadMeta?: ThreadMetaResolver,
): { readonly covered: boolean; readonly meta: TeamThreadMeta | undefined } {
	const meta = resolveThreadMeta?.(targetThreadId);
	if (share.target_kind === "thread" || share.target_kind === "warp") {
		if (share.target_id === targetThreadId) {
			return { covered: true, meta };
		}
	}
	if (share.target_kind === "project") {
		if (meta?.projectId === share.target_id) {
			return { covered: true, meta };
		}
	}
	if (!resolveThreadMeta || !meta) {
		return { covered: false, meta };
	}
	const visited = new Set<string>([targetThreadId]);
	let cursor: string | null = meta.parentThreadId;
	for (let depth = 0; depth < TEAM_READ_MAX_ANCESTRY && cursor !== null; depth += 1) {
		if (visited.has(cursor)) return { covered: false, meta };
		visited.add(cursor);
		const ancestor = resolveThreadMeta(cursor);
		if (!ancestor || ancestor.deleted || ancestor.blocked) {
			return { covered: false, meta };
		}
		if (
			(share.target_kind === "thread" || share.target_kind === "warp") &&
			share.target_id === ancestor.threadId
		) {
			return { covered: true, meta };
		}
		if (share.target_kind === "project" && ancestor.projectId === share.target_id) {
			return { covered: true, meta };
		}
		cursor = ancestor.parentThreadId;
	}
	return { covered: false, meta };
}

function escapeTomlString(value: string): string {
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function formatTeamPeersToml(hostId: string, peers: readonly PeerSqlRow[]): string {
	const lines = [`host_id = ${escapeTomlString(hostId)}`, `max_peers = ${TEAM_MAX_PEERS}`, ""];
	for (const peer of peers) {
		lines.push("[[peers]]");
		lines.push(`peer_id = ${escapeTomlString(peer.peer_id)}`);
		lines.push(`endpoint_id = ${escapeTomlString(peer.endpoint_id)}`);
		lines.push(`state = ${escapeTomlString(peer.state)}`);
		lines.push(`transport = ${escapeTomlString(peer.transport_hint)}`);
		lines.push("");
	}
	return lines.join("\n");
}

function formatTeamSharingToml(hostId: string, shares: readonly ShareSqlRow[]): string {
	const lines = [`host_id = ${escapeTomlString(hostId)}`, "enabled = true", ""];
	for (const share of shares) {
		lines.push("[[shares]]");
		lines.push(`share_id = ${escapeTomlString(share.share_id)}`);
		lines.push(`target_kind = ${escapeTomlString(share.target_kind)}`);
		lines.push(`target_id = ${escapeTomlString(share.target_id)}`);
		lines.push(`delegate = ${share.delegate === 1 ? "true" : "false"}`);
		lines.push(`revoked = ${share.revoked_ms !== null ? "true" : "false"}`);
		lines.push("");
	}
	return lines.join("\n");
}

function hasLiveSidecarPermission(
	rootDir: string,
	hostId: string,
	peerId: string,
	endpointId: string,
	shareId: string,
): boolean {
	const peersPath = join(rootDir, "team-peers.toml");
	const sharesPath = join(rootDir, "team-sharing.toml");
	if (existsSync(peersPath)) {
		const rawPeers = readFileSync(peersPath, "utf8");
		if (!rawPeers.includes(`host_id = ${escapeTomlString(hostId)}`)) return false;
		const peerNeedle = `peer_id = ${escapeTomlString(peerId)}`;
		const endpointNeedle = `endpoint_id = ${escapeTomlString(endpointId)}`;
		const idx = rawPeers.indexOf(peerNeedle);
		if (idx < 0) return false;
		const blockEnd = rawPeers.indexOf("[[peers]]", idx + peerNeedle.length);
		const block = rawPeers.slice(idx, blockEnd < 0 ? rawPeers.length : blockEnd);
		if (!block.includes(endpointNeedle) || !block.includes('state = "active"')) return false;
	}
	if (existsSync(sharesPath)) {
		const rawShares = readFileSync(sharesPath, "utf8");
		if (!rawShares.includes(`host_id = ${escapeTomlString(hostId)}`)) return false;
		const shareNeedle = `share_id = ${escapeTomlString(shareId)}`;
		const idx = rawShares.indexOf(shareNeedle);
		if (idx < 0) return false;
		const blockEnd = rawShares.indexOf("[[shares]]", idx + shareNeedle.length);
		const block = rawShares.slice(idx, blockEnd < 0 ? rawShares.length : blockEnd);
		if (block.includes("revoked = true")) return false;
	}
	return true;
}

function resolveGitCommonDirNoSpawn(checkoutReal: string): string {
	const dotGit = join(checkoutReal, ".git");
	const st = lstatSync(dotGit, { throwIfNoEntry: false });
	if (!st) return checkoutReal;
	let gitDirReal: string | undefined;
	if (st.isDirectory()) {
		gitDirReal = realpathSync(dotGit);
	} else if (st.isFile() && st.size <= 16 * 1024) {
		const raw = readFileSync(dotGit, "utf8");
		const match = /^gitdir:\s*(.+)$/mu.exec(raw.trim());
		if (match?.[1] && !raw.includes("\0")) {
			const candidate = resolve(checkoutReal, match[1].trim());
			const targetSt = lstatSync(candidate, { throwIfNoEntry: false });
			if (targetSt?.isDirectory()) {
				gitDirReal = realpathSync(candidate);
			}
		}
	}
	if (!gitDirReal) return checkoutReal;
	const commonFile = join(gitDirReal, "commondir");
	const commonSt = lstatSync(commonFile, { throwIfNoEntry: false });
	if (commonSt?.isFile() && !commonSt.isSymbolicLink() && commonSt.size <= 16 * 1024) {
		const rel = readFileSync(commonFile, "utf8").trim();
		if (rel.length > 0 && !rel.includes("\0")) {
			const commonCandidate = resolve(gitDirReal, rel);
			if (lstatSync(commonCandidate, { throwIfNoEntry: false })?.isDirectory()) {
				return realpathSync(commonCandidate);
			}
		}
	}
	return gitDirReal;
}

export function writeTeamSidecarsSync(rootDir: string, hostId: string, tx: SqliteReadSyncTx): void {
	const peers = tx.all<PeerSqlRow>(
		"SELECT * FROM team_peers WHERE host_id = ? ORDER BY added_ms ASC, peer_id ASC LIMIT ?",
		hostId,
		TEAM_MAX_PEERS,
	);
	const shares = tx.all<ShareSqlRow>(
		"SELECT * FROM team_shares ORDER BY created_ms ASC, share_id ASC",
	);
	atomicPublishSync(join(rootDir, "team-peers.toml"), formatTeamPeersToml(hostId, peers), rootDir);
	atomicPublishSync(
		join(rootDir, "team-sharing.toml"),
		formatTeamSharingToml(hostId, shares),
		rootDir,
	);
}

export function assertPeerCapacitySync(tx: SqliteSyncTx): void {
	const activeCount =
		tx.get<{ readonly n: number }>("SELECT COUNT(*) AS n FROM team_peers WHERE state = 'active'")
			?.n ?? 0;
	if (activeCount >= TEAM_MAX_PEERS) {
		throw new HostCallError({
			code: "overloaded",
			message: `Team peer limit (${TEAM_MAX_PEERS}) reached.`,
		});
	}
}

export function makeTeamShareAuth(options: {
	readonly rootDir: string;
	readonly hostId: string;
}): Effect.Effect<TeamShareAuthService, HostCallError, Scope.Scope> {
	return Effect.gen(function* () {
		const rootDir = realpathSync(
			ensurePrivateDirectorySync(options.rootDir, { recursive: true }).canonicalPath,
		);
		const dbPath = join(rootDir, "team-sharing.sqlite");
		const db = yield* openSqliteDatabase(dbPath, "service", { create: true }).pipe(
			Effect.mapError(mapAuthDbError),
		);
		yield* db
			.writeImmediate((tx) => {
				for (const ddl of TEAM_SHARING_DDL) tx.exec(ddl);
			})
			.pipe(Effect.mapError(mapAuthDbError));

		const activeEndpointsInit = yield* db
			.readQueryOnly((tx) => {
				const rows = tx.all<{ readonly endpoint_id: string }>(
					"SELECT endpoint_id FROM team_peers WHERE state = 'active'",
				);
				return new Set(rows.map((r) => r.endpoint_id));
			})
			.pipe(Effect.mapError(mapAuthDbError));

		const activePeerEndpoints = yield* Ref.make<ReadonlySet<string>>(activeEndpointsInit);

		const refreshPeerEndpoints = db
			.readQueryOnly((tx) => {
				const rows = tx.all<{ readonly endpoint_id: string }>(
					"SELECT endpoint_id FROM team_peers WHERE state = 'active'",
				);
				return new Set(rows.map((r) => r.endpoint_id));
			})
			.pipe(
				Effect.mapError(mapAuthDbError),
				Effect.tap((set) => Ref.set(activePeerEndpoints, set)),
			);

		const syncSidecars = db
			.readQueryOnly((tx) => {
				writeTeamSidecarsSync(rootDir, options.hostId, tx);
			})
			.pipe(Effect.mapError(mapAuthDbError));

		const evaluateShareAccessSync = (
			tx: SqliteReadSyncTx,
			input: EvaluateShareAccessInput,
			nowMs: number,
		): TeamShareAccessDecision => {
			const deny = (): TeamShareAccessDecision => ({
				allowed: false,
				wireError: TEAM_WIRE_OPAQUE_ERROR,
			});

			const peer = tx.get<PeerSqlRow>(
				"SELECT * FROM team_peers WHERE peer_id = ? AND state = 'active'",
				input.peerId,
			);
			if (!peer) return deny();

			const peerRevoked = tx.get<{ readonly revocation_id: string }>(
				"SELECT revocation_id FROM team_share_revocations WHERE target_kind = 'peer' AND target_id = ? LIMIT 1",
				input.peerId,
			);
			if (peerRevoked) return deny();

			const share = tx.get<ShareSqlRow>(
				"SELECT * FROM team_shares WHERE share_id = ? AND revoked_ms IS NULL",
				input.shareId,
			);
			if (!share) return deny();
			if (share.expires_ms !== null && share.expires_ms <= nowMs) return deny();

			const shareRevoked = tx.get<{ readonly revocation_id: string }>(
				"SELECT revocation_id FROM team_share_revocations WHERE target_kind = 'share' AND target_id = ? LIMIT 1",
				input.shareId,
			);
			if (shareRevoked) return deny();

			const acl = tx.get<{ readonly mode: TeamAccessMode }>(
				"SELECT mode FROM team_share_acl WHERE share_id = ? AND peer_id = ?",
				input.shareId,
				input.peerId,
			);
			if (!acl) return deny();

			const aclRevoked = tx.get<{ readonly revocation_id: string }>(
				"SELECT revocation_id FROM team_share_revocations WHERE target_kind = 'acl' AND target_id = ? LIMIT 1",
				`${input.shareId}:${input.peerId}`,
			);
			if (aclRevoked) return deny();

			if (input.mode === "write" && acl.mode !== "write") return deny();

			// invariant(07 §3.3): evaluate coverage before thread existence/eligibility so missing, blocked, and unauthorized targets collapse to one opaque denial.
			const readOnlyExternal = share.delegate === 1 || acl.mode === "read";
			if (input.targetThreadId !== undefined) {
				if (input.mode === "write") {
					if (share.delegate === 1) return deny();
					if (
						(share.target_kind !== "thread" && share.target_kind !== "warp") ||
						share.target_id !== input.targetThreadId
					) {
						return deny();
					}
					if (input.resolveThreadMeta) {
						const meta = input.resolveThreadMeta(input.targetThreadId);
						if (!meta || meta.deleted || meta.blocked || meta.delegate) return deny();
					}
				} else {
					const coverage = shareCoversThreadWithAncestry(
						share,
						input.targetThreadId,
						input.resolveThreadMeta,
					);
					if (!coverage.covered) return deny();
					if (input.resolveThreadMeta) {
						if (!coverage.meta || coverage.meta.deleted || coverage.meta.blocked) return deny();
					}
				}
			}

			return {
				allowed: true,
				mode: input.mode,
				share: toShareRecord(share),
				peer: toPeerRecord(peer),
				readOnlyExternal,
			};
		};

		const evaluateShareAccess: TeamShareAuthService["evaluateShareAccess"] = (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* db
					.readQueryOnly((tx) => evaluateShareAccessSync(tx, input, nowMs))
					.pipe(Effect.mapError(mapAuthDbError));
			});

		const runVerifiedRead: TeamShareAuthService["runVerifiedRead"] = (input, readSnapshot) =>
			Effect.gen(function* () {
				const pre = yield* evaluateShareAccess({ ...input, mode: "read" });
				if (!pre.allowed) {
					return { ok: false, wireError: TEAM_WIRE_OPAQUE_ERROR } as const;
				}
				const snapshotValue = yield* readSnapshot(pre);
				const nowMs = yield* Clock.currentTimeMillis;
				const sidecarOk = hasLiveSidecarPermission(
					rootDir,
					options.hostId,
					pre.peer.peerId,
					pre.peer.endpointId,
					pre.share.shareId,
				);
				if (!sidecarOk) {
					return { ok: false, wireError: TEAM_WIRE_OPAQUE_ERROR } as const;
				}
				const post = yield* db
					.readQueryOnly((tx) => evaluateShareAccessSync(tx, { ...input, mode: "read" }, nowMs))
					.pipe(Effect.mapError(mapAuthDbError));
				if (!post.allowed) {
					return { ok: false, wireError: TEAM_WIRE_OPAQUE_ERROR } as const;
				}
				return { ok: true, value: snapshotValue } as const;
			});

		const authorizeExternalTeamTurn: TeamShareAuthService["authorizeExternalTeamTurn"] = (input) =>
			Effect.gen(function* () {
				if (input.toolName !== undefined && !isExternalTeamToolAllowed(input.toolName)) {
					return { allowed: false, wireError: TEAM_WIRE_OPAQUE_ERROR } as const;
				}
				if (
					input.requestText !== undefined &&
					utf8ByteLength(input.requestText) > TEAM_EXTERNAL_REQUEST_MAX_BYTES
				) {
					return { allowed: false, wireError: TEAM_WIRE_OPAQUE_ERROR } as const;
				}
				return yield* evaluateShareAccess({ ...input, mode: "write" });
			});

		const isReplyAuthorized: TeamShareAuthService["isReplyAuthorized"] = (
			peerId,
			shareId,
			threadId,
		) =>
			evaluateShareAccess({
				peerId,
				shareId,
				mode: "read",
				targetThreadId: threadId,
			}).pipe(Effect.map((decision) => decision.allowed));

		const verifyOnHello: TeamShareAuthService["verifyOnHello"] = (endpointId) =>
			Effect.gen(function* () {
				const fastKnown = (yield* Ref.get(activePeerEndpoints)).has(endpointId);
				if (!fastKnown) return false;
				return yield* db
					.readQueryOnly((tx) => {
						const row = tx.get<{ readonly peer_id: string }>(
							"SELECT peer_id FROM team_peers WHERE endpoint_id = ? AND state = 'active'",
							endpointId,
						);
						if (!row) return false;
						const revoked = tx.get<{ readonly revocation_id: string }>(
							"SELECT revocation_id FROM team_share_revocations WHERE target_kind = 'peer' AND target_id = ? LIMIT 1",
							row.peer_id,
						);
						return revoked === undefined;
					})
					.pipe(Effect.mapError(mapAuthDbError));
			});

		const verifyPostInsert: TeamShareAuthService["verifyPostInsert"] = (peerId, endpointId) =>
			db
				.readQueryOnly((tx) => {
					const row = tx.get<{ readonly endpoint_id: string }>(
						"SELECT endpoint_id FROM team_peers WHERE peer_id = ? AND endpoint_id = ? AND state = 'active'",
						peerId,
						endpointId,
					);
					if (!row) return false;
					const revoked = tx.get<{ readonly revocation_id: string }>(
						"SELECT revocation_id FROM team_share_revocations WHERE target_kind = 'peer' AND target_id = ? LIMIT 1",
						peerId,
					);
					return revoked === undefined;
				})
				.pipe(Effect.mapError(mapAuthDbError));

		const sandboxedFilePath = join(rootDir, "sandboxed-checkouts.json");

		const readSandboxedCheckouts = () => {
			if (!existsSync(sandboxedFilePath)) {
				return { version: 1 as const, checkouts: [] };
			}
			const raw = JSON.parse(readFileSync(sandboxedFilePath, "utf8")) as unknown;
			return Schema.decodeUnknownSync(SandboxedCheckoutsSchema)(raw);
		};

		const fenceUnsandboxedGitAndDrain: TeamShareAuthService["fenceUnsandboxedGitAndDrain"] = (
			input,
		) =>
			Effect.gen(function* () {
				if (input.drainGitInspections) {
					yield* input.drainGitInspections.pipe(
						Effect.timeoutOption(Duration.millis(TEAM_GIT_DRAIN_TIMEOUT_MS)),
						Effect.asVoid,
					);
				}
				const checkoutReal = yield* Effect.try({
					try: () => realpathSync(input.checkoutPath),
					catch: (error) =>
						new HostCallError({
							code: "invalid",
							message: `Invalid checkout path: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
				const gitCommonDir = yield* Effect.try({
					try: () => resolveGitCommonDirNoSpawn(checkoutReal),
					catch: mapAuthDbError,
				});
				const recordedAtMs = yield* Clock.currentTimeMillis;
				yield* Effect.try({
					try: () => {
						const existing = readSandboxedCheckouts();
						const filtered = existing.checkouts.filter(
							(entry) => entry.checkoutPath !== checkoutReal,
						);
						const next = {
							version: 1 as const,
							checkouts: [
								...filtered,
								{
									checkoutPath: checkoutReal,
									gitCommonDir,
									recordedAtMs,
									...(input.threadId ? { threadId: input.threadId } : {}),
								},
							],
						};
						atomicPublishSync(sandboxedFilePath, JSON.stringify(next, null, 2), rootDir);
					},
					catch: mapAuthDbError,
				});
				return { checkoutPath: checkoutReal, gitCommonDir };
			});

		const isCheckoutSandboxed: TeamShareAuthService["isCheckoutSandboxed"] = (candidatePath) => {
			let candidateReal: string;
			try {
				candidateReal = existsSync(candidatePath)
					? realpathSync(candidatePath)
					: realpathSync(dirname(resolve(candidatePath)));
			} catch {
				return true;
			}
			try {
				const doc = readSandboxedCheckouts();
				return doc.checkouts.some(
					(entry) =>
						isContainedPath(entry.checkoutPath, candidateReal) ||
						isContainedPath(entry.gitCommonDir, candidateReal),
				);
			} catch {
				return true;
			}
		};

		return {
			rootDir,
			hostId: options.hostId,
			db,
			activePeerEndpoints,
			refreshPeerEndpoints,
			syncSidecars,
			isEndpointActiveFast: (endpointId) =>
				Ref.get(activePeerEndpoints).pipe(Effect.map((set) => set.has(endpointId))),
			evaluateShareAccess,
			evaluateShareAccessSync,
			runVerifiedRead,
			authorizeExternalTeamTurn,
			isReplyAuthorized,
			verifyOnHello,
			verifyPostInsert,
			verifyPreDispatch: evaluateShareAccess,
			verifyInsideWorker: evaluateShareAccess,
			fenceUnsandboxedGitAndDrain,
			isCheckoutSandboxed,
			listSandboxedCheckouts: () => {
				try {
					return readSandboxedCheckouts().checkouts;
				} catch {
					return [];
				}
			},
		} satisfies TeamShareAuthService;
	});
}

export const TeamShareAuthLive = (options: { readonly rootDir: string; readonly hostId: string }) =>
	Layer.effect(TeamShareAuth, makeTeamShareAuth(options));
