import { isFastTierCapable, selectRoleModel } from "@hudson/inference/model-selector";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	findModelDescriptor,
	THINKING_LEVELS,
	type ThinkingLevel,
} from "@hudson/protocol/harness-models";
import { InferenceProfileId } from "@hudson/protocol/ids";
import {
	type ModelPolicy,
	ModelPolicySchema,
	type ModelRole,
	offeredEffort,
	type ReplySpeed,
	ROLE_DEFAULTS,
	type RunRecord,
} from "@hudson/protocol/model-roles";
import type { SspParams, SspResult } from "@hudson/protocol/ssp";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mapStoreErr } from "./call-support.ts";
import { HostCallError } from "./errors.ts";
import { addDays, localDate, startOfDay } from "./inbox/calendar.ts";
import type { HostInference } from "./inference.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "./store.ts";

const PERSONAL = "model_policy:personal";
const ALLOWANCE = "fast_allowance:";
const policyKey = (projectId?: string) =>
	projectId ? `model_policy:project:${projectId}` : PERSONAL;

type Profile = typeof InferenceProfileId.Type;
type Served = NonNullable<RunRecord["served"]> | "unsent";

const Allowance = Schema.Struct({
	resetsAt: Schema.Number,
	requests: Schema.Record(Schema.String, Schema.Literals(["reserved", "used"])),
});

interface Stored {
	readonly revision: number;
	readonly policy: ModelPolicy;
}

const readKv = (tx: SqliteReadSyncTx, key: string) =>
	tx.get<{ readonly value_json: string; readonly revision: number }>(
		"SELECT value_json, revision FROM kv WHERE key = ?",
		key,
	);

const putKv = (tx: SqliteSyncTx, key: string, value: unknown, now: number) =>
	tx.run(
		`INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?)
		 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=kv.revision+1,updated_ms=excluded.updated_ms`,
		key,
		canonicalJson(value),
		now,
	);

const readPolicy = (tx: SqliteReadSyncTx, projectId?: string): Stored => {
	const row = readKv(tx, policyKey(projectId));
	return {
		revision: row?.revision ?? 0,
		policy: row
			? Option.getOrElse(
					Schema.decodeUnknownOption(ModelPolicySchema)(JSON.parse(row.value_json)),
					() => ({}),
				)
			: {},
	};
};

export const readWorkChoice = (store: HostStoreWorkerService, projectId: string) =>
	store
		.read((tx) => {
			const own = readPolicy(tx, projectId).policy.roles?.work;
			const personal = readPolicy(tx).policy.roles?.work;
			return { model: own?.model ?? personal?.model, effort: own?.effort ?? personal?.effort };
		})
		.pipe(Effect.orElseSucceed(() => ({ model: undefined, effort: undefined })));

const readAllowance = (tx: SqliteReadSyncTx, key: string) => {
	const row = readKv(tx, key);
	return row
		? Option.getOrUndefined(Schema.decodeUnknownOption(Allowance)(JSON.parse(row.value_json)))
		: undefined;
};

const seatOf = (tx: SqliteReadSyncTx, threadId: string) => {
	const thread = tx.get<{
		readonly project_id: string | null;
		readonly model_id: string | null;
		readonly harness: string;
	}>("SELECT project_id, model_id, harness FROM threads WHERE thread_id = ?", threadId);
	const row = readKv(tx, `runner_launch:${threadId}`);
	const launch = row ? (JSON.parse(row.value_json) as Record<string, unknown>) : {};
	const effort = THINKING_LEVELS.find((level) => level === launch.thinkingLevel);
	return {
		native: (thread?.harness ?? "native") === "native",
		browser: launch.helperShape === "browser",
		projectId: thread?.project_id ?? undefined,
		model: thread?.model_id ?? (typeof launch.model === "string" ? launch.model : undefined),
		...(effort ? { effort } : {}),
	};
};

const modelName = (slug: string) =>
	slug
		.replace(/^gpt-/u, "GPT-")
		.replace(/-([a-z])/gu, (_, letter: string) => ` ${letter.toUpperCase()}`);

export function makeModelPolicy(
	store: HostStoreWorkerService,
	inference: Pick<
		HostInference,
		| "catalogue"
		| "governor"
		| "loopbackEndpoint"
		| "lookupProfile"
		| "readProfiles"
		| "readSettings"
		| "sessionStore"
	>,
) {
	const read = <A>(body: (tx: SqliteReadSyncTx) => A) =>
		store.read(body).pipe(Effect.mapError(mapStoreErr));
	const write = <A>(body: (tx: SqliteSyncTx, now: number) => A) =>
		store
			.write(body)
			.pipe(
				Effect.mapError((error) =>
					error.cause instanceof HostCallError ? error.cause : mapStoreErr(error),
				),
			);

	const account = (profileId: Profile) =>
		Effect.gen(function* () {
			if (inference.loopbackEndpoint !== undefined) return `loopback:${profileId}`;
			const profile = yield* inference.lookupProfile(profileId);
			if (profile?.role !== "authority" || !profile.sessionRef) return undefined;
			return (yield* inference.sessionStore.readRedacted(profile.sessionRef))?.accountSubject;
		}).pipe(
			Effect.map((subject) => (subject ? sha256Hex(subject).slice(0, 32) : undefined)),
			Effect.orElseSucceed(() => undefined),
		);

	const pick = (
		role: ModelRole,
		policies: readonly ModelPolicy[],
		catalogue: {
			readonly status?: string | undefined;
			readonly models: readonly {
				readonly slug: string;
				readonly contextWindow?: number | undefined;
				readonly reasoningLevels?: readonly string[] | undefined;
			}[];
			readonly modelCapabilities?:
				| Readonly<Record<string, { readonly serviceTier?: string | undefined }>>
				| undefined;
		},
	) =>
		selectRoleModel(catalogue, {
			role,
			explicitSlugs: policies.map((policy) => policy.roles?.[role]?.model),
		});

	const catalogueOf = (profileId: Profile, current = false) =>
		Effect.gen(function* () {
			const known = yield* inference.catalogue.context(profileId);
			if (known.status === "live" && !current) return known;
			yield* inference.catalogue.models(profileId);
			return yield* inference.catalogue.context(profileId);
		}).pipe(
			Effect.mapError(
				() => new HostCallError({ code: "unavailable", message: "The model list is unavailable." }),
			),
		);

	const layers = (projectId: string | undefined) =>
		read((tx) => ({
			personal: readPolicy(tx),
			project: projectId ? readPolicy(tx, projectId) : undefined,
		}));

	const reserve = (subject: string, policy: ModelPolicy, requestId: string) =>
		write((tx, now) => {
			const limit = policy.fastPerDay;
			if (limit === undefined) return true;
			const { key, resetsAt } = dayOf(subject, policy.fastZone, now);
			const requests = { ...readAllowance(tx, key)?.requests };
			if (requests[requestId]) return true;
			if (Object.keys(requests).length >= limit) return false;
			const [from, to] = kvPrefixBounds(`${ALLOWANCE}${subject}:`);
			tx.run("DELETE FROM kv WHERE key >= ? AND key < ? AND key != ?", from, to, key);
			putKv(tx, key, { resetsAt, requests: { ...requests, [requestId]: "reserved" } }, now);
			return true;
		});

	const settle = (requestId: string, served: Served) =>
		write((tx, now) => {
			const [from, to] = kvPrefixBounds(ALLOWANCE);
			for (const { key } of tx.all<{ readonly key: string }>(
				"SELECT key FROM kv WHERE key >= ? AND key < ?",
				from,
				to,
			)) {
				const allowance = readAllowance(tx, key);
				if (!allowance?.requests[requestId]) continue;
				const { [requestId]: _, ...rest } = allowance.requests;
				putKv(
					tx,
					key,
					{
						...allowance,
						requests:
							served === "standard" || served === "unsent"
								? rest
								: { ...rest, [requestId]: "used" },
					},
					now,
				);
				return;
			}
		});

	const admit = (input: {
		readonly threadId: string;
		readonly profileId: Profile;
		readonly requestId: string;
		readonly model: string;
		readonly purpose: string;
		readonly foreground: boolean;
		readonly speed?: ReplySpeed;
	}) =>
		Effect.gen(function* () {
			const seat = yield* read((tx) => seatOf(tx, input.threadId));
			if (!seat.native || input.purpose === "compaction") return {};
			const { personal, project } = yield* layers(seat.projectId);
			const policies = [...(project ? [project.policy] : []), personal.policy];
			const role: ModelRole = seat.browser ? "browser" : input.foreground ? "conversation" : "work";
			const context = yield* catalogueOf(input.profileId);
			const model = seat.model ?? pick(role, policies, context) ?? input.model;
			const offered = context.models.find((entry) => entry.slug === model);
			if (!offered && context.status === "live")
				return { denied: "auth_required" as const, detail: "model_unavailable" };
			const levels = offered?.reasoningLevels ?? [];
			if (input.purpose === "utility")
				return { model, effort: offeredEffort(levels, "medium", false) ?? "medium" };
			const explicit =
				seat.effort ?? policies.map((policy) => policy.roles?.[role]?.effort).find(Boolean);
			const wanted: ThinkingLevel = explicit ?? ROLE_DEFAULTS[role].effort;
			const effort = levels.length ? offeredEffort(levels, wanted, explicit !== undefined) : wanted;
			if (!effort) return { denied: "auth_required" as const, detail: "effort_unavailable" };
			const choice = personal.policy.speed ?? "standard";
			const speed: ReplySpeed =
				role === "browser"
					? "standard"
					: (input.speed ??
						(choice === "all" || (choice === "conversation" && input.foreground)
							? "fast"
							: "standard"));
			const run: RunRecord = { role, effort, speed };
			if (speed === "standard") return { model, effort, run };
			if (!isFastTierCapable(context.modelCapabilities, model))
				return { model, effort, run: { ...run, note: "fast_unavailable" as const } };
			if (personal.policy.fastPerDay !== undefined) {
				const subject = yield* account(input.profileId);
				if (!subject) return { model, effort, run: { ...run, note: "fast_unverified" as const } };
				if (!(yield* reserve(subject, personal.policy, input.requestId)))
					return { model, effort, run: { ...run, note: "fast_limit" as const } };
			}
			return { model, effort, run, serviceTier: "fast" as const };
		});

	const activeProfile = Effect.gen(function* () {
		const profiles = yield* inference.readProfiles;
		const settings = yield* inference.readSettings;
		const connected = profiles.filter((profile) => profile.connection === "connected");
		const chosen = connected.find((profile) => settings.get(profile.profileId)?.defaultProfile);
		const profile = chosen ?? connected[0] ?? profiles[0];
		const decoded = Schema.decodeUnknownOption(InferenceProfileId)(
			profile?.profileId ?? [...settings.keys()][0],
		);
		if (decoded._tag === "None") return undefined;
		const profileId = decoded.value;
		const session = profile?.sessionRef
			? yield* inference.sessionStore
					.readRedacted(profile.sessionRef)
					.pipe(Effect.orElseSucceed(() => null))
			: null;
		const { phase, retryAtMs } = yield* inference.governor.profileState(profileId);
		const label = session?.email ?? settings.get(profileId)?.label ?? "ChatGPT";
		if (profile && profile.connection !== "connected") {
			return { _tag: "Reconnect" as const, profileId, label };
		}
		if (profile && profile.admission !== "ok" && profile.admission !== "unchecked") {
			return { _tag: "NotEligible" as const, profileId, label };
		}
		if (phase === "ok") {
			return { _tag: "Ready" as const, profileId, label };
		}
		return {
			_tag: "Limited" as const,
			profileId,
			label,
			...(retryAtMs !== undefined ? { retryAt: retryAtMs } : {}),
		};
	}).pipe(
		Effect.mapError(
			() => new HostCallError({ code: "unavailable", message: "The account is unavailable." }),
		),
	);

	const view = (
		projectId?: string,
	): Effect.Effect<SspResult<"inference.policy.get">, HostCallError> =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const { personal, project } = yield* layers(projectId);
			const own = project ?? personal;
			const policies = [...(project ? [project.policy] : []), personal.policy];
			const profile = yield* activeProfile;
			const context = profile ? yield* catalogueOf(profile.profileId, true) : undefined;
			const listed = context?.models ?? [];
			const named = (slug: string) => {
				const given = listed.find((model) => model.slug === slug)?.displayName;
				return given && given !== slug ? given : modelName(slug);
			};
			const roles = (["conversation", "work", "browser"] as const).flatMap((role) => {
				const slug = pick(role, policies, context ?? { models: listed });
				if (!slug) return [];
				const offered = listed.find((model) => model.slug === slug);
				const efforts = offered?.reasoningLevels ?? findModelDescriptor(slug)?.thinkingLevels ?? [];
				const preferred = ROLE_DEFAULTS[role].effort;
				const autoEffort = offeredEffort(efforts, preferred, false) ?? preferred;
				const override = own.policy.roles?.[role];
				return [
					{
						role,
						model: { slug, name: named(slug) },
						available: offered !== undefined || context?.status !== "live",
						effort:
							policies.map((policy) => policy.roles?.[role]?.effort).find(Boolean) ?? autoEffort,
						autoEffort,
						efforts: [...efforts],
						changed: override?.effort !== undefined || override?.model !== undefined,
					},
				];
			});
			const talking = roles.find((role) => role.role === "conversation")?.model.slug ?? "";
			const subject = profile ? yield* account(profile.profileId) : undefined;
			const zone = personal.policy.fastZone ?? hostZone();
			const day = dayOf(subject ?? "none", zone, now);
			const used = subject
				? yield* read((tx) => Object.keys(readAllowance(tx, day.key)?.requests ?? {}).length)
				: 0;
			return {
				revision: own.revision,
				account: profile ?? null,
				roles,
				models: listed.map((model) => ({
					slug: model.slug,
					name: named(model.slug),
					efforts: [...model.reasoningLevels],
				})),
				speed: {
					choice: personal.policy.speed ?? "standard",
					available: context?.modelCapabilities[talking]?.serviceTier === "yes",
					perDay: personal.policy.fastPerDay ?? null,
					used,
					resetsAt: day.resetsAt,
					zone,
					limitHolds: subject !== undefined,
				},
				titles: personal.policy.titles ?? "local",
			};
		});

	const set = (params: SspParams<"inference.policy.set">) =>
		Effect.gen(function* () {
			const { projectId, revision, role, ...patch } = params;
			if (projectId && Object.keys(patch).length > 0)
				return yield* new HostCallError({
					code: "invalid",
					message: "Speed, limits and titles are personal. A project can only change its models.",
				});
			if (role?.model || role?.effort) {
				const current = yield* view(projectId);
				const slug =
					role.model ?? current.roles.find((entry) => entry.role === role.role)?.model.slug;
				const model = current.models.find((entry) => entry.slug === slug);
				if (role.model && !model)
					return yield* new HostCallError({
						code: "invalid",
						message: "That model is not available on this account.",
					});
				if (role.effort && model && !model.efforts.includes(role.effort))
					return yield* new HostCallError({
						code: "invalid",
						message: `${model.name} does not offer that effort.`,
					});
			}
			yield* write((tx, now) => {
				const before = readPolicy(tx, projectId);
				if (before.revision !== revision)
					throw new HostCallError({
						code: "conflict",
						message: "These settings changed somewhere else. Try again.",
					});
				const next: Record<string, unknown> = { ...before.policy };
				for (const [key, value] of Object.entries(patch))
					if (value === null) delete next[key];
					else next[key] = value;
				if (patch.fastPerDay && !before.policy.fastZone) next.fastZone = hostZone();
				if (role) {
					const override: Record<string, unknown> = { ...before.policy.roles?.[role.role] };
					for (const key of ["model", "effort"] as const)
						if (role[key] === null) delete override[key];
						else if (role[key] !== undefined) override[key] = role[key];
					next.roles = { ...before.policy.roles, [role.role]: override };
				}
				putKv(tx, policyKey(projectId), next, now);
			});
			return yield* view(projectId);
		});

	const titles = read((tx) => readPolicy(tx).policy.titles ?? "local");

	return { admit, set, settle, titles, view };
}

const hostZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// invariant(mission-control-10): the allowance day belongs to the zone stored with the limit, so travelling cannot open a second allowance.
const dayOf = (subject: string, zone: string | undefined, now: number) => {
	const place = zone ?? "UTC";
	const { day, month, year } = localDate(now, place);
	const date = { year, month, day };
	return {
		key: `${ALLOWANCE}${subject}:${[year, month, day].map((part) => String(part).padStart(2, "0")).join("-")}`,
		resetsAt: startOfDay(addDays(date, 1), place),
	};
};
