import {
	beginChannelMirror,
	ChannelError,
	type ChannelMirrorOrigin,
	type ChannelPlatform,
	channelProfile,
} from "@hudson/channels";
import type { ThreadId } from "@hudson/protocol/ids";
import type { DaemonSessionService } from "@hudson/runner/rp";
import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";

interface ChannelReplyRow {
	readonly id: number;
	readonly created_ms: number;
	readonly entry_id: number;
	readonly text: string | null;
	readonly data: string | null;
	readonly thread_id: string;
}

const PLATFORMS: readonly string[] = [
	"telegram",
	"slack",
	"discord",
	"whatsapp",
	"imessage",
	"github",
];

function originOf(data: Record<string, unknown>): ChannelMirrorOrigin | undefined {
	const { bindingId, conversationId, platform } = data;
	if (typeof bindingId !== "string" || typeof conversationId !== "string") return undefined;
	if (typeof platform !== "string" || !PLATFORMS.includes(platform)) return undefined;
	const profile = channelProfile(platform as ChannelPlatform);
	const carried = (data.channelProfile ?? {}) as Partial<typeof profile>;
	return {
		kind: "channel",
		bindingId,
		conversationId,
		platform: platform as ChannelPlatform,
		profile: {
			supportsEdit: carried.supportsEdit ?? profile.supportsEdit,
			nativeStream: carried.nativeStream ?? profile.nativeStream,
			maxLength: carried.maxLength ?? profile.maxLength,
		},
		...(Array.isArray(data.replyIds) ? { platformMessageIds: data.replyIds.map(String) } : {}),
		...(typeof data.senderId === "string" ? { senderId: data.senderId } : {}),
	};
}

// invariant(AD-32 outbound): a settled channel turn mirrors its answer once; deterministic outbound IDs make a replay after a crash land on the same carrier message
export function publishChannelReplies(
	journal: ThreadJournalService,
	session: DaemonSessionService,
	record: (requestId: string, digest: string) => Effect.Effect<void, unknown>,
) {
	return Effect.gen(function* () {
		const rows = yield* journal.read((tx) =>
			tx.all<ChannelReplyRow>(
				`SELECT s.id, s.created_ms, a.id AS entry_id, json_extract(a.payload_json,'$.text') AS text,
				        json_extract(s.payload_json,'$.data') AS data, meta.thread_id
				   FROM thread_submissions s
				   JOIN thread_entries a ON a.id = s.settled_answer_entry_id
				   JOIN thread_meta meta
				  WHERE s.status = 'settled'
				    AND json_extract(s.payload_json,'$.sender.kind') = 'channel'
				    AND NOT EXISTS(SELECT 1 FROM thread_requests q WHERE q.request_id = 'channel-mirror:' || s.id)
				  ORDER BY s.id`,
			),
		);
		if (rows.length === 0) return;
		const reply = yield* session.call("channel.mirror.origin", {});
		const appOrigin = ((reply.header.result ?? {}) as { origin?: string | null }).origin ?? null;
		for (const row of rows) {
			const origin = originOf(JSON.parse(row.data ?? "{}") as Record<string, unknown>);
			if (origin && row.text !== null) {
				yield* Effect.scoped(
					Effect.gen(function* () {
						const mirror = yield* beginChannelMirror({
							ports: {
								runId: `${row.thread_id}:${row.entry_id}`,
								threadId: row.thread_id as ThreadId,
								appOrigin,
								send: (bindingId, frame) =>
									Effect.gen(function* () {
										const requestId = yield* deriveUuidv7ForCause(
											row.created_ms,
											"hudson/channel-mirror",
											row.thread_id,
											frame.outboundId,
											frame.t,
										);
										yield* session.call("channel.output", { bindingId, frame, requestId });
									}).pipe(
										Effect.mapError(
											(error) =>
												new ChannelError({
													code: "carrier_transport",
													message: error instanceof Error ? error.message : String(error),
												}),
										),
									),
							},
							origins: [origin],
						});
						yield* mirror.finish({ markdown: row.text ?? "", entryId: row.entry_id });
					}),
				);
			}
			yield* record(`channel-mirror:${row.id}`, String(row.entry_id));
		}
	});
}
