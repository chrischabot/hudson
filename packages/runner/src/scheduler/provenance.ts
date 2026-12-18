import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { type PromptSourceMask, SourceSpan } from "@hudson/protocol/executive";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import type { ThreadEntryRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type { investigatorAssignment } from "../investigator.ts";
import { RunnerError } from "../types.ts";
import { isRecord, parseJsonObject } from "./parsing.ts";
import {
	type PromptProvenance,
	Provenance,
	type ReadPromptSources,
	type TurnSchedulerDependencies,
} from "./types.ts";

const HOME_RETURN_MS = 120_000;
const HOME_RETRY_MS = 250;
const PERMIT_REFUSALS = 8;

export function publishWithPermit<A, E>(
	deps: TurnSchedulerDependencies,
	readEpoch: number,
	activatedMs: number,
	body: Effect.Effect<A, E>,
	partial = false,
): Effect.Effect<Option.Option<A>, E> {
	const permit = deps.promptPublication;
	if (!permit) return Effect.map(body, Option.some);
	const token = mintUuidv7Sync();
	return Effect.acquireUseRelease(
		permit({ token, readEpoch, activatedMs, release: false, partial }),
		(allowed) => (allowed ? Effect.map(body, Option.some) : Effect.succeed(Option.none<A>())),
		() =>
			permit({ token, readEpoch, activatedMs, release: true }).pipe(
				Effect.filterOrFail((released) => released),
				Effect.retry({ times: 2, schedule: Schedule.exponential("50 millis") }),
				Effect.ignore,
			),
	);
}

function entrySources(
	row: ThreadEntryRow & { humanSource?: number },
	scope: string,
	thread: string,
): (typeof SourceSpan.Type)[] {
	const origins = new Map<string, typeof SourceSpan.Type>();
	const add = (value: unknown) => {
		const source = Schema.decodeUnknownOption(SourceSpan)(value);
		if (source._tag === "Some") origins.set(canonicalJson(source.value), source.value);
	};
	const payload = parseJsonObject(row.payload_json);
	if (row.kind === "user" && row.humanSource && row.search_text)
		add({
			sourceHome: scope,
			threadId: thread,
			entryId: row.id,
			entryDigest: sha256Hex(row.search_text),
			start: 0,
			end: Buffer.byteLength(row.search_text),
		});
	const proof = Schema.decodeUnknownOption(Provenance)(payload.promptProvenance);
	if (proof._tag === "Some") for (const span of proof.value.spans) add(span);
	if (
		row.kind === "tool_result" &&
		isRecord(payload.result) &&
		isRecord(payload.result.structured)
	) {
		const data = payload.result.structured;
		for (const list of [data.hits, data.findings])
			if (Array.isArray(list))
				for (const hit of list) {
					if (!isRecord(hit)) continue;
					add(hit.span);
					if (Array.isArray(hit.source_spans)) for (const span of hit.source_spans) add(span);
				}
	}
	return [...origins.values()];
}

function maskedSources(
	read: ReadPromptSources,
	spans: readonly (typeof SourceSpan.Type)[],
	epoch: number,
): Effect.Effect<Set<string>, RunnerError> {
	return Effect.gen(function* () {
		const blocked = new Set<string>();
		for (let offset = 0; offset < spans.length; offset += 64) {
			const batch = spans.slice(offset, offset + 64);
			const mask = yield* read(batch);
			if (mask.epoch !== epoch || mask.epoch === Number.MAX_SAFE_INTEGER)
				return yield* new RunnerError({
					code: "invalid_phase",
					message: "The Home read epoch changed.",
				});
			for (const i of mask.blocked) if (batch[i]) blocked.add(canonicalJson(batch[i]));
		}
		return blocked;
	});
}

type FenceRunner = <A, E>(
	body: Effect.Effect<A, E>,
	partial?: boolean,
) => Effect.Effect<Option.Option<A>, E | RunnerError>;

export function resolvePromptProvenanceAndFence(input: {
	readonly deps: TurnSchedulerDependencies;
	readonly taskId: number;
	readonly entries: readonly (ThreadEntryRow & { humanSource: number })[];
	readonly scope: string;
	readonly checkpointSources: readonly (typeof SourceSpan.Type)[] | undefined;
	readonly privacy: typeof PromptSourceMask.Type | undefined;
	readonly investigation: ReturnType<typeof investigatorAssignment> | undefined;
	readonly onInterrupt: Effect.Effect<void, RunnerError>;
}): Effect.Effect<
	| { readonly interrupted: true }
	| {
			readonly interrupted: false;
			readonly origins: Map<number, readonly (typeof SourceSpan.Type)[]>;
			readonly visibleEntries: readonly (ThreadEntryRow & { humanSource: number })[];
			readonly promptProvenance: PromptProvenance | undefined;
			readonly sourcesCurrent: Effect.Effect<boolean, RunnerError>;
			readonly fenced: FenceRunner;
	  },
	RunnerError
> {
	return Effect.gen(function* () {
		const { deps, taskId, entries, scope, checkpointSources, privacy, investigation, onInterrupt } =
			input;
		const origins = new Map<number, readonly (typeof SourceSpan.Type)[]>();
		const unique = new Map<string, typeof SourceSpan.Type>();
		if (privacy)
			for (const row of entries) {
				const refs = entrySources(row, scope, deps.threadId);
				origins.set(row.id, refs);
				for (const ref of refs) unique.set(canonicalJson(ref), ref);
			}
		const blocked =
			privacy && deps.promptSources
				? yield* maskedSources(deps.promptSources, [...unique.values()], privacy.epoch)
				: new Set<string>();
		const visibleEntries = entries.filter((row) => {
			if (investigation && row.id <= investigation.entry) return false;
			if (!privacy) return true;
			const refs = origins.get(row.id) ?? [];
			if (refs.some((ref) => blocked.has(canonicalJson(ref)))) return false;
			if (deps.attestDreamContext && !refs.length) {
				if (
					!investigation ||
					row.by_task_id === null ||
					!investigation.tasks.has(row.by_task_id) ||
					blocked.size
				)
					return false;
				const payload = parseJsonObject(row.payload_json);
				if (row.kind === "assistant") {
					const proof = Schema.decodeUnknownOption(Provenance)(payload.promptProvenance);
					return (
						proof._tag === "Some" &&
						proof.value.epoch === privacy.epoch &&
						!proof.value.spans.length
					);
				}
				return (
					row.kind === "tool_result" &&
					["history_search", "history_read", "memory_read", "memory_write"].includes(
						String(payload.toolName),
					)
				);
			}
			if (
				privacy.epoch &&
				!refs.length &&
				row.kind !== "user" &&
				!Schema.is(Provenance)(parseJsonObject(row.payload_json).promptProvenance)
			)
				return false;
			return true;
		});
		const used = new Map<string, typeof SourceSpan.Type>();
		for (const row of visibleEntries)
			for (const span of origins.get(row.id) ?? []) used.set(canonicalJson(span), span);
		for (const span of checkpointSources ?? []) used.set(canonicalJson(span), span);
		const promptProvenance = privacy
			? { spans: [...used.values()], epoch: privacy.epoch }
			: undefined;
		let checkedEpoch = privacy?.epoch ?? 0;
		const sourcesCurrent: Effect.Effect<boolean, RunnerError> = Effect.gen(function* () {
			if (!privacy || !deps.promptSources || !used.size) return true;
			const giveUp = (yield* Clock.currentTimeMillis) + HOME_RETURN_MS;
			let state = yield* deps.promptSources([]);
			while (state.epoch === Number.MAX_SAFE_INTEGER) {
				if ((yield* Clock.currentTimeMillis) >= giveUp) return false;
				yield* Effect.sleep(HOME_RETRY_MS);
				state = yield* deps.promptSources([]);
			}
			if (state.epoch === checkedEpoch && state.activatedMs === privacy.activatedMs) return true;
			if (
				state.activatedMs !== privacy.activatedMs ||
				(yield* maskedSources(deps.promptSources, [...used.values()], state.epoch)).size
			)
				return false;
			checkedEpoch = state.epoch;
			return true;
		});
		const fenced: FenceRunner = <A, E>(body: Effect.Effect<A, E>, partial = false) =>
			Effect.gen(function* () {
				if (!privacy || !used.size) return Option.some(yield* body);
				let refusals = 0;
				for (;;) {
					const attempted = checkedEpoch;
					const published = deps.promptPublication
						? yield* publishWithPermit(deps, attempted, privacy.activatedMs, body, partial)
						: (yield* sourcesCurrent)
							? Option.some(yield* body)
							: Option.none();
					if (Option.isSome(published)) return published;
					const current = yield* sourcesCurrent;
					if (current && checkedEpoch !== attempted) continue;
					refusals += 1;
					if (!current || refusals >= PERMIT_REFUSALS) {
						yield* onInterrupt;
						return Option.none<A>();
					}
					yield* Effect.sleep(HOME_RETRY_MS);
				}
			});
		if (
			deps.attestDreamContext &&
			(!privacy ||
				!(yield* deps.attestDreamContext(
					taskId,
					checkedEpoch,
					[...used.values()],
					investigation?.assignment,
				)))
		) {
			yield* onInterrupt;
			return { interrupted: true as const };
		}
		return {
			interrupted: false as const,
			origins,
			visibleEntries,
			promptProvenance,
			sourcesCurrent,
			fenced,
		};
	});
}
