import { existsSync } from "node:fs";
import { join } from "node:path";
import { openSqliteDatabase } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "./call-support.ts";
import type { DeliveryLedgerService } from "./deliveries.ts";
import { HostCallError } from "./errors.ts";
import type { ChannelPublisherService } from "./session.ts";
import type { HostStoreWorkerService } from "./store.ts";
import type { RawTeamJournalEntry, RawTeamTranscriptItem } from "./team-sharing/projection.ts";

interface CachedThreadMeta {
	readonly threadId: string;
	readonly projectId: string | null;
	readonly parentThreadId: string | null;
	readonly delegate?: boolean;
	readonly blocked?: boolean;
	readonly deleted?: boolean;
}

export interface HostTeamDispatchContext {
	readonly resolveThreadMeta: (threadId: string) => CachedThreadMeta | undefined;
	readonly refreshMeta: () => Effect.Effect<void>;
	readonly readSnapshot: (threadId: string) => Effect.Effect<
		{
			readonly title: string;
			readonly items: readonly RawTeamTranscriptItem[];
			readonly journal: readonly RawTeamJournalEntry[];
		},
		HostCallError
	>;
	readonly checkoutPath: string;
	readonly admitDelivery: (payload: {
		readonly requestId: string;
		readonly peerId: string;
		readonly shareId: string;
		readonly threadId: string;
		readonly framedPrompt: string;
		readonly deliveryMode: "queue";
		readonly turnShape: "external_team";
		readonly principal: "external_team";
		readonly allowedTools: readonly string[];
		readonly sandboxedCheckout: { readonly checkoutPath: string; readonly gitCommonDir: string };
	}) => Effect.Effect<void, HostCallError>;
	readonly onPersistReply: (reply: {
		readonly requestId: string;
		readonly peerId: string;
		readonly shareId: string;
		readonly threadId: string;
		readonly replyText: string;
		readonly settledAtMs: number;
	}) => Effect.Effect<void, HostCallError>;
}

const extractEntryText = (payload: Record<string, unknown>): string => {
	if (typeof payload.text === "string") return payload.text;
	if (typeof payload.markdown === "string") return payload.markdown;
	if (Array.isArray(payload.content)) {
		const parts: string[] = [];
		for (const item of payload.content) {
			const rec = asRecord(item);
			if (typeof rec.text === "string") parts.push(rec.text);
		}
		return parts.join("\n");
	}
	return "";
};

export function makeHostTeamDispatchContext(deps: {
	readonly store: HostStoreWorkerService;
	readonly deliveries?: DeliveryLedgerService | undefined;
	readonly publisher: ChannelPublisherService;
	readonly triggerDeliveryWake: () => void;
	readonly checkoutRoot: string;
}): HostTeamDispatchContext {
	const metaCache = new Map<string, CachedThreadMeta>();

	const refreshMeta = (): Effect.Effect<void> =>
		deps.store
			.read((tx) =>
				tx.all<{
					readonly thread_id: string;
					readonly project_id: string | null;
					readonly kind: string;
					readonly lifecycle: string;
					readonly summary_json: string;
				}>(
					"SELECT thread_id, project_id, kind, lifecycle, summary_json FROM threads WHERE placement_state = 'here'",
				),
			)
			.pipe(
				Effect.tap((rows) =>
					Effect.sync(() => {
						metaCache.clear();
						for (const row of rows) {
							const summary = asRecord(
								(() => {
									try {
										return JSON.parse(row.summary_json);
									} catch {
										return {};
									}
								})(),
							);
							const parentThreadId =
								typeof summary.parentThreadId === "string" ? summary.parentThreadId : null;
							metaCache.set(row.thread_id, {
								threadId: row.thread_id,
								projectId: row.project_id,
								parentThreadId,
								delegate: row.kind === "chief" || summary.delegate === true,
								blocked: row.lifecycle === "parked",
								deleted: row.lifecycle === "deleted" || row.lifecycle === "erasing",
							});
						}
					}),
				),
				Effect.asVoid,
				Effect.ignore,
			);

	const readSnapshot: HostTeamDispatchContext["readSnapshot"] = (threadId) =>
		Effect.gen(function* () {
			const row = yield* deps.store
				.read((tx) =>
					tx.get<{
						readonly title: string;
						readonly directory_path: string;
						readonly lifecycle: string;
					}>(
						"SELECT title, directory_path, lifecycle FROM threads WHERE thread_id = ? AND placement_state = 'here'",
						threadId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			if (!row || row.lifecycle === "deleted") {
				return yield* new HostCallError({
					code: "not_found",
					message: `Thread ${threadId} unavailable.`,
				});
			}
			const dbPath = join(row.directory_path, "thread.sqlite");
			if (!existsSync(dbPath)) {
				return { title: row.title, items: [], journal: [] };
			}
			const entryRows = yield* Effect.scoped(
				openSqliteDatabase(dbPath, "safe", { create: false }).pipe(
					Effect.flatMap((conn) =>
						conn
							.readQueryOnly((tx) =>
								tx.all<{
									readonly id: number;
									readonly kind: string;
									readonly created_ms: number;
									readonly payload_json: string;
								}>(
									"SELECT id, kind, created_ms, payload_json FROM thread_entries ORDER BY id DESC LIMIT 200",
								),
							)
							.pipe(Effect.tap(() => conn.close)),
					),
				),
			).pipe(Effect.orElseSucceed(() => []));
			const items: RawTeamTranscriptItem[] = [];
			const journal: RawTeamJournalEntry[] = [];
			for (const entry of [...entryRows].reverse()) {
				let payload: Record<string, unknown> = {};
				try {
					payload = asRecord(JSON.parse(entry.payload_json));
				} catch {}
				const text = extractEntryText(payload);
				if (entry.kind === "user" || entry.kind === "assistant") {
					items.push({
						kind: entry.kind,
						id: `entry_${entry.id}`,
						at: entry.created_ms,
						text,
					});
				} else if (
					entry.kind === "milestone" ||
					entry.kind === "plan" ||
					entry.kind === "brief" ||
					entry.kind === "request_settled"
				) {
					journal.push({
						kind: entry.kind,
						id: `entry_${entry.id}`,
						at: entry.created_ms,
						text,
					});
				}
			}
			return { title: row.title, items, journal };
		});

	const admitDelivery: HostTeamDispatchContext["admitDelivery"] = (payload) =>
		Effect.gen(function* () {
			if (!deps.deliveries) {
				return yield* new HostCallError({
					code: "unavailable",
					message: "Delivery ledger is unavailable.",
				});
			}
			const row = yield* deps.store
				.read((tx) =>
					tx.get<{ readonly placement_epoch: number; readonly placement_state: string }>(
						"SELECT placement_epoch, placement_state FROM threads WHERE thread_id = ? AND lifecycle <> 'deleted'",
						payload.threadId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			if (row?.placement_state !== "here") {
				return yield* new HostCallError({
					code: "fenced",
					message: `Thread ${payload.threadId} is not placed on this host.`,
				});
			}
			yield* deps.deliveries
				.admit({
					threadId: payload.threadId,
					requestId: payload.requestId,
					kind: "input",
					sender: { type: "peer", id: payload.peerId, shareId: payload.shareId },
					payload: {
						content: [{ type: "text", text: payload.framedPrompt }],
						data: {
							shareId: payload.shareId,
							turnShape: payload.turnShape,
							principal: payload.principal,
							allowedTools: payload.allowedTools,
							sandboxedCheckout: payload.sandboxedCheckout,
						},
					},
					placementEpoch: row.placement_epoch,
					interactive: false,
				})
				.pipe(Effect.mapError(mapStoreErr));
			deps.triggerDeliveryWake();
		});

	const onPersistReply: HostTeamDispatchContext["onPersistReply"] = (reply) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			yield* deps.store
				.setKv(`team_reply:${reply.requestId}`, reply)
				.pipe(Effect.mapError(mapStoreErr));
			deps.publisher.publish(
				`thread:${reply.threadId}`,
				{ kind: "teamSharing.reply", reply },
				{ nowMs },
			);
		});

	return {
		resolveThreadMeta: (threadId) => metaCache.get(threadId),
		refreshMeta,
		readSnapshot,
		checkoutPath: deps.checkoutRoot,
		admitDelivery,
		onPersistReply,
	};
}
