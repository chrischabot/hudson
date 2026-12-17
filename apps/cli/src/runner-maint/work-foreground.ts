import type { ReplySpeed } from "@hudson/protocol/model-roles";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const UserEntry = Schema.fromJsonString(
	Schema.Struct({
		sender: Schema.optionalKey(
			Schema.Struct({
				humanVerified: Schema.optionalKey(Schema.Boolean),
			}),
		),
		data: Schema.optionalKey(Schema.Struct({ speed: Schema.optionalKey(Schema.Unknown) })),
	}),
);

export interface TurnAudience {
	readonly foreground: boolean;
	readonly speed?: ReplySpeed;
}

export const turnAudience = (journal: ThreadJournalService): Effect.Effect<TurnAudience> =>
	journal
		.read((tx) =>
			tx.get<{ readonly payload_json: string }>(
				`SELECT payload_json FROM thread_entries
				 WHERE conversation_id = (SELECT active_conversation_id FROM thread_meta LIMIT 1) AND kind = 'user'
				 ORDER BY id DESC LIMIT 1`,
			),
		)
		.pipe(
			Effect.flatMap((row) => Schema.decodeUnknownEffect(UserEntry)(row?.payload_json)),
			Effect.map(({ data, sender }): TurnAudience => {
				const foreground = sender?.humanVerified === true;
				const speed = data?.speed;
				return foreground && (speed === "fast" || speed === "standard")
					? { foreground, speed }
					: { foreground };
			}),
			Effect.orElseSucceed(() => ({ foreground: false })),
		);
