import { canonicalJson } from "@hudson/protocol/canonical";
import { threadSummaryFromHostRow } from "@hudson/shared/thread-summary";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { kvPrefixBounds } from "../store.ts";
import type { SspCall, SspDeps, SspHandler } from "./context.ts";
import { decodeSspParams } from "./settings.ts";

type MemberAclCapability =
	| "thread.read"
	| "workspace.read"
	| "blob.get"
	| "thread.submit"
	| "log.entries";

interface ThreadMemberAcl {
	readonly threadId: string;
	readonly grants: Readonly<Record<string, readonly MemberAclCapability[]>>;
	readonly updatedAtMs: number;
}

interface WorkspaceMemberAcl {
	readonly workspaceKey: string;
	readonly grants: Readonly<Record<string, readonly MemberAclCapability[]>>;
	readonly updatedAtMs: number;
}

interface MemberBlobGrant {
	readonly hash: string;
	readonly threadId: string;
	readonly workspaceKey?: string;
	readonly grantedAtMs: number;
}

interface ThreadAclRow {
	readonly thread_id: string;
	readonly project_id: string | null;
	readonly lifecycle: string;
}

interface LocalMembershipEntry {
	readonly op?: unknown;
	readonly body?: unknown;
}

interface LocalMembershipSnapshot {
	readonly entries?: readonly LocalMembershipEntry[];
}

const SHA256_RE = /^[a-f0-9]{64}$/u;
const THREAD_ACL_PREFIX = "member_acl:thread:";
const WORKSPACE_ACL_PREFIX = "member_acl:workspace:";
const BLOB_ACL_PREFIX = "member_acl:blob:";
const LOCAL_MEMBERSHIP_KEY = "local_membership:state";

const DIRECT_THREAD_DEFAULT_CAPABILITIES: readonly MemberAclCapability[] = [
	"thread.read",
	"workspace.read",
	"blob.get",
	"thread.submit",
];

const threadAclKey = (threadId: string) => `${THREAD_ACL_PREFIX}${threadId}`;
const workspaceAclKey = (workspaceKey: string) => `${WORKSPACE_ACL_PREFIX}${workspaceKey}`;
const blobAclKey = (hash: string) => `${BLOB_ACL_PREFIX}${hash}`;

const upsertKvEffect = (
	deps: SspDeps,
	key: string,
	value: unknown,
): Effect.Effect<void, HostCallError> =>
	deps.store
		.write((tx, txNowMs) => {
			tx.run(
				`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
				key,
				canonicalJson(value),
				txNowMs,
			);
		})
		.pipe(Effect.asVoid, Effect.mapError(mapStoreErr));

const getAclRecord = <T>(deps: SspDeps, key: string): Effect.Effect<T | undefined, HostCallError> =>
	deps.store.getKv(key).pipe(
		Effect.map((raw) => (raw && typeof raw === "object" ? (raw as T) : undefined)),
		Effect.mapError(mapStoreErr),
	);

const hasCapability = (
	grants: Readonly<Record<string, readonly MemberAclCapability[]>> | undefined,
	principalId: string | undefined,
	capability: MemberAclCapability,
): boolean => {
	if (!grants) return false;
	const check = (list: readonly MemberAclCapability[] | undefined) => {
		if (!Array.isArray(list)) return false;
		if (list.includes(capability)) return true;
		if (capability === "blob.get") return list.includes("workspace.read");
		if (capability === "thread.read") {
			return (
				list.includes("workspace.read") ||
				list.includes("thread.submit") ||
				list.includes("blob.get")
			);
		}
		return false;
	};
	if (principalId !== undefined) return check(grants[principalId]) || check(grants["*"]);
	return check(grants["*"]) || check(grants["local-member"]);
};

const extractPrincipalId = (call: SspCall): string | undefined => {
	if (!("principalId" in call.req)) return undefined;
	const raw = (call.req as { readonly principalId?: unknown }).principalId;
	return typeof raw === "string" && raw.length > 0 ? raw : undefined;
};

const inspectMembershipPrincipalSync = (
	tx: SqliteReadSyncTx,
	principalId: string,
	nowSeconds: number,
): "active" | "revoked" | "unknown" => {
	const row = tx.get<{ readonly value_json: string }>(
		"SELECT value_json FROM kv WHERE key = ?",
		LOCAL_MEMBERSHIP_KEY,
	);
	if (!row) return "unknown";
	let state: LocalMembershipSnapshot;
	try {
		state = JSON.parse(row.value_json) as LocalMembershipSnapshot;
	} catch {
		return "unknown";
	}
	if (!Array.isArray(state.entries)) return "unknown";
	let status: "active" | "revoked" | "unknown" = "unknown";
	for (const entry of state.entries) {
		const body = asRecord(entry.body);
		if (body.principalId !== principalId) continue;
		if (entry.op === "add_principal") {
			const notAfter = typeof body.notAfter === "number" ? body.notAfter : null;
			status = notAfter !== null && nowSeconds >= notAfter ? "revoked" : "active";
		} else if (entry.op === "revoke_principal") {
			status = "revoked";
		}
	}
	return status;
};

const isPrincipalRevoked = (
	deps: SspDeps,
	principalId: string,
): Effect.Effect<boolean, HostCallError> =>
	Effect.gen(function* () {
		const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
		const status = yield* deps.store
			.read((tx) => inspectMembershipPrincipalSync(tx, principalId, nowSeconds))
			.pipe(Effect.mapError(mapStoreErr));
		return status === "revoked";
	});

const checkThreadAuthorization = (
	deps: SspDeps,
	threadId: string,
	principalId: string | undefined,
	capability: MemberAclCapability,
): Effect.Effect<void, HostCallError> =>
	Effect.gen(function* () {
		if (principalId !== undefined && (yield* isPrincipalRevoked(deps, principalId))) {
			return yield* new HostCallError({
				code: "forbidden",
				message: `Member ${principalId} is revoked or expired.`,
			});
		}
		const row = yield* deps.store
			.read((tx) =>
				tx.get<ThreadAclRow>(
					"SELECT thread_id, project_id, lifecycle FROM threads WHERE thread_id = ?",
					threadId,
				),
			)
			.pipe(Effect.mapError(mapStoreErr));
		if (!row || row.lifecycle === "deleted") {
			return yield* new HostCallError({
				code: "forbidden",
				message: "Thread access is forbidden.",
			});
		}
		const threadAcl = yield* getAclRecord<ThreadMemberAcl>(deps, threadAclKey(threadId));
		const workspaceAcl = row.project_id
			? yield* getAclRecord<WorkspaceMemberAcl>(deps, workspaceAclKey(row.project_id))
			: undefined;

		if (
			!hasCapability(threadAcl?.grants, principalId, capability) &&
			!hasCapability(workspaceAcl?.grants, principalId, capability)
		) {
			return yield* new HostCallError({
				code: "forbidden",
				message:
					principalId !== undefined
						? `Member ${principalId} lacks ${capability} permission on thread ${threadId}.`
						: `Member ACL grant is required for ${capability} on thread ${threadId}.`,
			});
		}
	});

const listAuthorizedThreadIds = (
	deps: SspDeps,
	principalId: string | undefined,
	capability: MemberAclCapability,
): Effect.Effect<ReadonlySet<string>, HostCallError> =>
	Effect.gen(function* () {
		if (principalId !== undefined && (yield* isPrincipalRevoked(deps, principalId))) {
			return new Set<string>();
		}
		return yield* deps.store
			.read((tx) => {
				const threadRows = tx.all<ThreadAclRow>(
					"SELECT thread_id, project_id, lifecycle FROM threads WHERE lifecycle != 'deleted'",
				);
				const [tStart, tEnd] = kvPrefixBounds(THREAD_ACL_PREFIX);
				const threadAcls = new Map<string, ThreadMemberAcl>();
				for (const row of tx.all<{ readonly key: string; readonly value_json: string }>(
					"SELECT key, value_json FROM kv WHERE key >= ? AND key < ?",
					tStart,
					tEnd,
				)) {
					try {
						const parsed = JSON.parse(row.value_json) as ThreadMemberAcl;
						threadAcls.set(row.key.slice(THREAD_ACL_PREFIX.length), parsed);
					} catch {}
				}
				const [wStart, wEnd] = kvPrefixBounds(WORKSPACE_ACL_PREFIX);
				const workspaceAcls = new Map<string, WorkspaceMemberAcl>();
				for (const row of tx.all<{ readonly key: string; readonly value_json: string }>(
					"SELECT key, value_json FROM kv WHERE key >= ? AND key < ?",
					wStart,
					wEnd,
				)) {
					try {
						const parsed = JSON.parse(row.value_json) as WorkspaceMemberAcl;
						workspaceAcls.set(row.key.slice(WORKSPACE_ACL_PREFIX.length), parsed);
					} catch {}
				}
				const authorized = new Set<string>();
				for (const row of threadRows) {
					const threadAcl = threadAcls.get(row.thread_id);
					const workspaceAcl = row.project_id ? workspaceAcls.get(row.project_id) : undefined;
					if (
						hasCapability(threadAcl?.grants, principalId, capability) ||
						hasCapability(workspaceAcl?.grants, principalId, capability)
					) {
						authorized.add(row.thread_id);
					}
				}
				return authorized;
			})
			.pipe(Effect.mapError(mapStoreErr));
	});

const recordMemberReadableBlob = (
	deps: SspDeps,
	hash: string,
	threadId: string,
	workspaceKey?: string,
): Effect.Effect<void, HostCallError> =>
	Effect.gen(function* () {
		if (!SHA256_RE.test(hash) || !threadId) return;
		const grantedAtMs = yield* Clock.currentTimeMillis;
		const grant: MemberBlobGrant = {
			hash,
			threadId,
			...(workspaceKey ? { workspaceKey } : {}),
			grantedAtMs,
		};
		yield* upsertKvEffect(deps, blobAclKey(hash), grant);
	});

export const seedDirectThreadMemberAcl = (
	deps: SspDeps,
	result: unknown,
	req: SspCall["req"],
): Effect.Effect<unknown, HostCallError> => {
	if (!result || typeof result !== "object" || Array.isArray(result)) return Effect.succeed(result);
	const record = result as { readonly threadId?: unknown; readonly thread?: unknown };
	const thread =
		record.thread && typeof record.thread === "object" && !Array.isArray(record.thread)
			? (record.thread as Record<string, unknown>)
			: undefined;
	if (
		typeof record.threadId !== "string" ||
		!thread ||
		(req.isOwnerSocket &&
			(thread.kind !== "direct" || thread.project_id !== null || thread.staff_id !== null))
	) {
		return Effect.succeed(result);
	}
	const principalId =
		"principalId" in req &&
		typeof (req as { readonly principalId?: unknown }).principalId === "string"
			? ((req as { readonly principalId?: string }).principalId ?? "").trim()
			: "";
	const grantee = !req.isOwnerSocket && principalId.length > 0 ? principalId : "local-member";
	const threadId = record.threadId;
	return Effect.gen(function* () {
		const updatedAtMs = yield* Clock.currentTimeMillis;
		const acl: ThreadMemberAcl = {
			threadId,
			grants: { [grantee]: DIRECT_THREAD_DEFAULT_CAPABILITIES },
			updatedAtMs,
		};
		yield* upsertKvEffect(deps, threadAclKey(threadId), acl);
		return result;
	});
};

export const authorizeMemberSspCall = (
	deps: SspDeps,
	call: SspCall,
	capability: MemberAclCapability,
): Effect.Effect<void, HostCallError> =>
	Effect.gen(function* () {
		if (call.req.isOwnerSocket) return;
		const principalId = extractPrincipalId(call);
		if (capability === "log.entries") {
			if (call.params.threadId !== undefined) {
				if (typeof call.params.threadId !== "string" || call.params.threadId.length === 0) {
					return yield* new HostCallError({
						code: "forbidden",
						message: "Invalid threadId for member authorization.",
					});
				}
				yield* checkThreadAuthorization(deps, call.params.threadId, principalId, "thread.read");
				return;
			}
			const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
			const allowed = yield* deps.store
				.read((tx) => {
					if (principalId !== undefined) {
						return inspectMembershipPrincipalSync(tx, principalId, nowSeconds) === "active";
					}
					if (deps.options.edgeUplink !== undefined) return true;
					if (tx.get("SELECT 1 FROM kv WHERE key = ?", LOCAL_MEMBERSHIP_KEY) !== undefined) {
						return true;
					}
					const [tStart, tEnd] = kvPrefixBounds(THREAD_ACL_PREFIX);
					for (const row of tx.all<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
						tStart,
						tEnd,
					)) {
						try {
							const parsed = JSON.parse(row.value_json) as ThreadMemberAcl;
							if (hasCapability(parsed.grants, undefined, "thread.read")) return true;
						} catch {}
					}
					return false;
				})
				.pipe(Effect.mapError(mapStoreErr));
			if (!allowed) {
				return yield* new HostCallError({
					code: "forbidden",
					message: "Member ACL grant is required for log.entries.",
				});
			}
			return;
		}
		if (capability === "blob.get") {
			if (
				call.params.threadId !== undefined ||
				call.params.cmdId !== undefined ||
				call.params.conversationId !== undefined
			) {
				return yield* new HostCallError({
					code: "forbidden",
					message: "Member callers cannot resolve arbitrary thread or command blobs.",
				});
			}
			const rawHash = call.params.hash ?? call.params.digest ?? call.params.sha256;
			if (typeof rawHash !== "string" || !SHA256_RE.test(rawHash)) {
				return yield* new HostCallError({
					code: "invalid",
					message: "A sha256 hash is required.",
				});
			}
			const grant = yield* getAclRecord<MemberBlobGrant>(deps, blobAclKey(rawHash));
			if (!grant?.threadId) {
				return yield* new HostCallError({
					code: "forbidden",
					message: "Member blob access is not authorized.",
				});
			}
			yield* checkThreadAuthorization(deps, grant.threadId, principalId, "blob.get");
			return;
		}
		const threadId = call.params.threadId;
		if (typeof threadId !== "string" || threadId.length === 0) {
			return yield* new HostCallError({
				code: "forbidden",
				message: "A target threadId is required for member authorization.",
			});
		}
		yield* checkThreadAuthorization(deps, threadId, principalId, capability);
	});

export const wrapMemberSspHandler = (
	deps: SspDeps,
	capability: MemberAclCapability,
	handler: SspHandler,
): SspHandler => {
	if (capability === "workspace.read") {
		return (call) =>
			Effect.gen(function* () {
				yield* authorizeMemberSspCall(deps, call, "workspace.read");
				const result = yield* handler(call);
				if (
					result &&
					typeof result === "object" &&
					"blob" in result &&
					typeof call.params.threadId === "string"
				) {
					const blob = (result as { readonly blob?: unknown }).blob;
					if (blob && typeof blob === "object" && "hash" in blob) {
						const hash = (blob as { readonly hash?: unknown }).hash;
						if (typeof hash === "string") {
							yield* recordMemberReadableBlob(deps, hash, call.params.threadId);
						}
					}
				}
				return result;
			});
	}
	return (call) =>
		authorizeMemberSspCall(deps, call, capability).pipe(Effect.andThen(handler(call)));
};

const summarizeAuthorizedThreads = (
	deps: SspDeps,
	authorizedIds: ReadonlySet<string>,
	where: string,
	order: string,
	limit: number,
	...binds: readonly (string | number | null)[]
) =>
	deps.store
		.read((tx) => {
			const rows = tx.all<Record<string, unknown>>(
				`SELECT *, updated_ms / 60000 AS sort_minute FROM threads WHERE lifecycle != 'deleted' AND thread_id IN (SELECT value FROM json_each(?)) AND ${where} ORDER BY ${order} LIMIT ?`,
				JSON.stringify([...authorizedIds]),
				...binds,
				limit + 1,
			);
			const page = rows.slice(0, limit);
			const interactions =
				page.length > 0
					? tx.all<{ readonly key: string; readonly value_json: string }>(
							"SELECT key, value_json FROM kv WHERE key IN (SELECT 'interactions:' || value FROM json_each(?))",
							JSON.stringify(page.map((row) => String(row.thread_id))),
						)
					: [];
			return { rows, page, interactions };
		})
		.pipe(
			Effect.mapError(mapStoreErr),
			Effect.map(({ rows, page, interactions }) => {
				const open = new Map<string, unknown[]>();
				for (const { key, value_json } of interactions)
					open.set(
						key.slice("interactions:".length),
						Object.values(asRecord(JSON.parse(value_json))).filter(
							(record) => asRecord(record).status === "open",
						),
					);
				return {
					more: rows.length > limit,
					last: page.at(-1),
					threads: page.flatMap(
						(row) =>
							threadSummaryFromHostRow(
								row,
								deps.identity.hostId,
								open.get(String(row.thread_id)),
							) ?? [],
					),
				};
			}),
		);

export const wrapMemberThreadListHandler =
	(deps: SspDeps, handler: SspHandler): SspHandler =>
	(call) =>
		call.req.isOwnerSocket
			? handler(call)
			: Effect.gen(function* () {
					const {
						limit = 100,
						lifecycle,
						projectId,
					} = (yield* decodeSspParams("thread.list", call.params)) as {
						limit?: number;
						lifecycle?: string;
						projectId?: string;
					};
					const authorizedIds = yield* listAuthorizedThreadIds(
						deps,
						extractPrincipalId(call),
						"thread.read",
					);
					if (authorizedIds.size === 0) return { threads: [], nextCursor: null };
					const { threads } = yield* summarizeAuthorizedThreads(
						deps,
						authorizedIds,
						"(? IS NULL OR project_id = ?) AND (? IS NULL OR lifecycle = ?)",
						"pinned DESC, updated_ms DESC",
						Math.min(500, limit),
						projectId ?? null,
						projectId ?? null,
						lifecycle ?? null,
						lifecycle ?? null,
					);
					return { threads, nextCursor: null };
				});

export const wrapMemberDirectoryPageHandler =
	(deps: SspDeps, handler: SspHandler): SspHandler =>
	(call) =>
		call.req.isOwnerSocket
			? handler(call)
			: Effect.gen(function* () {
					const { limit = 50, before } = (yield* decodeSspParams(
						"directory.page",
						call.params,
					)) as {
						limit?: number;
						before?: { sortMinute: number; threadId: string };
					};
					const authorizedIds = yield* listAuthorizedThreadIds(
						deps,
						extractPrincipalId(call),
						"thread.read",
					);
					if (authorizedIds.size === 0) return { threads: [], remaining: 0 };
					const page = yield* summarizeAuthorizedThreads(
						deps,
						authorizedIds,
						"(? IS NULL OR updated_ms / 60000 < ? OR (updated_ms / 60000 = ? AND thread_id < ?))",
						"sort_minute DESC, thread_id DESC",
						limit,
						before?.sortMinute ?? null,
						before?.sortMinute ?? null,
						before?.sortMinute ?? null,
						before?.threadId ?? null,
					);
					const remaining = page.more
						? yield* deps.store
								.read(
									(tx) =>
										tx.get<{ readonly n: number }>(
											"SELECT COUNT(*) AS n FROM threads WHERE lifecycle != 'deleted' AND thread_id IN (SELECT value FROM json_each(?)) AND (updated_ms / 60000 < ? OR (updated_ms / 60000 = ? AND thread_id < ?))",
											JSON.stringify([...authorizedIds]),
											Number(page.last?.sort_minute),
											Number(page.last?.sort_minute),
											String(page.last?.thread_id),
										)?.n ?? 0,
								)
								.pipe(Effect.mapError(mapStoreErr))
						: 0;
					return {
						threads: page.threads,
						remaining,
						...(page.more && page.last
							? {
									before: {
										sortMinute: Number(page.last.sort_minute),
										threadId: String(page.last.thread_id),
									},
								}
							: {}),
					};
				});

export const wrapMemberThreadSearchHandler =
	(deps: SspDeps, handler: SspHandler): SspHandler =>
	(call) =>
		call.req.isOwnerSocket
			? handler(call)
			: typeof call.params.threadId === "string"
				? authorizeMemberSspCall(deps, call, "thread.read").pipe(Effect.andThen(handler(call)))
				: call.params.threadId !== undefined
					? Effect.fail(
							new HostCallError({
								code: "forbidden",
								message: "Invalid threadId for member authorization.",
							}),
						)
					: Effect.gen(function* () {
							const authorizedIds = yield* listAuthorizedThreadIds(
								deps,
								extractPrincipalId(call),
								"thread.read",
							);
							if (authorizedIds.size === 0) return { hits: [], hasMore: false };
							const query = String(call.params.query ?? "").toLowerCase();
							const limit = typeof call.params.limit === "number" ? call.params.limit : 20;
							const rows = yield* deps.store
								.read((tx) =>
									tx.all<{ readonly thread_id: string; readonly title: string }>(
										"SELECT thread_id, title FROM threads WHERE lifecycle != 'deleted' AND thread_id IN (SELECT value FROM json_each(?)) ORDER BY updated_ms DESC",
										JSON.stringify([...authorizedIds]),
									),
								)
								.pipe(Effect.mapError(mapStoreErr));
							const matched = rows.filter((row) => row.title.toLowerCase().includes(query));
							return {
								hits: matched.slice(0, limit).map((row) => ({
									threadId: row.thread_id,
									entryId: 0,
									conversationId: "active",
									kind: "title",
									snippet: row.title,
								})),
								hasMore: matched.length > limit,
							};
						});

export const wrapMemberInteractionListHandler =
	(deps: SspDeps, handler: SspHandler): SspHandler =>
	(call) => {
		if (call.req.isOwnerSocket) return handler(call);
		if (typeof call.params.threadId === "string" && call.params.threadId.length > 0) {
			return authorizeMemberSspCall(deps, call, "thread.read").pipe(Effect.andThen(handler(call)));
		}
		if (call.params.threadId !== undefined && call.params.threadId !== "") {
			return Effect.fail(
				new HostCallError({
					code: "forbidden",
					message: "Invalid threadId for member authorization.",
				}),
			);
		}
		return Effect.gen(function* () {
			const authorizedIds = yield* listAuthorizedThreadIds(
				deps,
				extractPrincipalId(call),
				"thread.read",
			);
			if (authorizedIds.size === 0) return { interactions: [] };
			const rows = yield* deps.store
				.read((tx) =>
					tx.all<{ readonly value_json: string }>(
						"SELECT value_json FROM kv WHERE key IN (SELECT 'interactions:' || value FROM json_each(?))",
						JSON.stringify([...authorizedIds]),
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			const all: unknown[] = [];
			for (const row of rows) {
				try {
					for (const value of Object.values(asRecord(JSON.parse(row.value_json)))) {
						const record = asRecord(value);
						all.push({
							...record,
							revision: typeof record.revision === "number" ? record.revision : 1,
						});
					}
				} catch {}
			}
			return { interactions: all };
		});
	};
