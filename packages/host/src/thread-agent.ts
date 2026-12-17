import type { AgentRef } from "@hudson/protocol/agents";
import {
	defaultModelsForHarness,
	ExternalHarnessKindSchema,
	ThinkingLevelSchema,
} from "@hudson/protocol/harness-models";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { AgentConnections } from "./agent-connections.ts";
import { HostCallError } from "./errors.ts";
import { toolIsFixed } from "./native-seats.ts";

const Launch = Schema.fromJsonString(
	Schema.Struct({
		agent: Schema.optionalKey(
			Schema.Struct({
				profileId: Schema.optionalKey(Schema.String),
				model: Schema.String,
				effort: Schema.optionalKey(ThinkingLevelSchema),
			}),
		),
	}),
);

const launchKey = (threadId: string) => `runner_launch:${threadId}`;
const readLaunch = (tx: SqliteReadSyncTx, threadId: string) =>
	tx.get<{ value_json: string }>("SELECT value_json FROM kv WHERE key=?", launchKey(threadId))
		?.value_json ?? "{}";

export function readThreadAgent(tx: SqliteReadSyncTx, threadId: string, hostId: string) {
	const thread = tx.get<{ harness: string; model_id: string | null }>(
		"SELECT harness,model_id FROM threads WHERE thread_id=?",
		threadId,
	);
	const harness = Schema.decodeUnknownOption(ExternalHarnessKindSchema)(thread?.harness);
	const fixed = toolIsFixed(tx, threadId);
	if (!thread || Option.isNone(harness)) return { fixed, agent: null };
	const chosen = Option.getOrUndefined(
		Schema.decodeUnknownOption(Launch)(readLaunch(tx, threadId)),
	)?.agent;
	const models = defaultModelsForHarness(harness.value);
	const slug = chosen?.model ?? thread.model_id;
	const model = models.find((entry) => entry.slug === slug) ?? models[0];
	if (!model) return { fixed, agent: null };
	return {
		fixed,
		agent: {
			hostId,
			harness: harness.value,
			profileId: chosen?.profileId ?? "default",
			model: model.slug,
			effort: chosen?.effort ?? null,
			name: model.displayName,
		},
	};
}

type Admitted = NonNullable<Effect.Success<ReturnType<AgentConnections["admit"]>>["agent"]>;

// invariant(mission-control-12): choosing an agent for a conversation binds its account, folder and model together, and going back to Hudson removes all three.
export function writeThreadAgent(
	tx: SqliteSyncTx,
	threadId: string,
	choice: { readonly ref: AgentRef; readonly admitted: Admitted } | null,
	now: number,
): void {
	const changed = tx.run(
		"UPDATE threads SET model_id=?,harness=?,summary_rev=summary_rev+1,updated_ms=? WHERE thread_id=?",
		choice?.ref.model ?? null,
		choice?.ref.harness ?? "native",
		now,
		threadId,
	).changes;
	if (changed === 0)
		throw new HostCallError({
			code: "unknown_thread",
			message: "That conversation is no longer here.",
		});
	const {
		agent: _agent,
		externalBinary: _binary,
		harnessProfileId: _profile,
		...kept
	} = JSON.parse(readLaunch(tx, threadId)) as Record<string, unknown>;
	tx.run(
		"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=kv.revision+1,updated_ms=excluded.updated_ms",
		launchKey(threadId),
		JSON.stringify({
			...kept,
			...(choice
				? {
						externalBinary: choice.admitted.binary,
						agent: {
							profileId: choice.ref.profileId,
							model: choice.ref.model,
							...(choice.ref.effort ? { effort: choice.ref.effort } : {}),
							directory: choice.admitted.directory,
							imported: choice.admitted.imported,
						},
					}
				: {}),
		}),
		now,
	);
}
