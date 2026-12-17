import { realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AgentConnection, AgentHold, AgentRef } from "@hudson/protocol/agents";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	defaultModelSlugForHarness,
	defaultModelsForHarness,
	EXTERNAL_HARNESS_DESCRIPTORS,
	EXTERNAL_HARNESS_KINDS,
	type ExternalHarnessKind,
	ExternalHarnessKindSchema,
	type ModelDescriptor,
} from "@hudson/protocol/harness-models";
import type { HostId } from "@hudson/protocol/ids";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { discoverExternalHarnesses, type ExternalHarnessDiscoveryOptions } from "./environments.ts";
import { HostCallError } from "./errors.ts";
import { type ProbedHarness, probeProfile, profileEnv } from "./harness-auth.ts";
import { readHostSettings } from "./ssp/settings.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "./store.ts";

const PREFIX = "agent_profile:";
const DEFAULT = "default";
const DEFAULT_AT_ONCE = 4;
const PROBE_FRESH_MS = 30_000;

const Profile = Schema.Struct({
	harness: ExternalHarnessKindSchema,
	profileId: Schema.NonEmptyString,
	label: Schema.NonEmptyString,
	directory: Schema.NullOr(Schema.NonEmptyString),
	imported: Schema.Boolean,
	generation: Schema.Int,
	account: Schema.NullOr(Schema.String),
	atOnce: Schema.Int,
});
type AgentProfile = typeof Profile.Type;
const StoredProfile = Schema.fromJsonString(Profile);

const keyOf = ({ harness, profileId }: Pick<AgentProfile, "harness" | "profileId">) =>
	`${PREFIX}${harness}:${profileId}`;

const productName = (harness: ExternalHarnessKind) =>
	EXTERNAL_HARNESS_DESCRIPTORS[harness].displayName.replace(/^OpenAI | CLI$/gu, "");

const readProfiles = (tx: SqliteReadSyncTx): readonly AgentProfile[] =>
	tx
		.all<{ value_json: string }>(
			"SELECT value_json FROM kv WHERE key>=? AND key<? ORDER BY key",
			...kvPrefixBounds(PREFIX),
		)
		.map((row) => Schema.decodeUnknownSync(StoredProfile)(row.value_json));

const writeProfile = (tx: SqliteSyncTx, profile: AgentProfile, now: number) =>
	tx.run(
		"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
		keyOf(profile),
		canonicalJson(profile),
		now,
	);

const invalid = (message: string) => new HostCallError({ code: "invalid", message });

const existingDirectory = (path: string) =>
	Effect.try({
		try: () => {
			if (!isAbsolute(path)) throw new Error("relative");
			const real = realpathSync(path);
			if (!statSync(real).isDirectory()) throw new Error("not a directory");
			return real;
		},
		catch: () => invalid("Choose a folder that exists on this computer."),
	});

// invariant(mission-control-11): Antigravity chooses effort through the model it offers and has no separate setting, so only the effort built into that model is on offer.
const effortsOf = (harness: ExternalHarnessKind, model: ModelDescriptor) =>
	harness === "antigravity" ? [model.defaultThinkingLevel] : [...model.thinkingLevels];

interface LaunchableAgent {
	readonly binary: string;
	readonly directory: string | null;
	readonly imported: boolean;
}
type Admission =
	| { readonly agent: LaunchableAgent; readonly hold?: undefined }
	| { readonly hold: AgentHold; readonly agent?: undefined };

export function makeAgentConnections(input: {
	readonly home: string;
	readonly hostId: HostId;
	readonly store: HostStoreWorkerService;
	readonly options: ExternalHarnessDiscoveryOptions | undefined;
	readonly codexBroker: Effect.Effect<boolean>;
}) {
	const { home, hostId, store } = input;
	const env = input.options?.env ?? process.env;
	const unavailable = (error: { readonly message: string }) =>
		new HostCallError({ code: "unavailable", message: error.message });
	const probes = new Map<string, { readonly at: number; readonly probe: ProbedHarness }>();

	const standard = (harness: ExternalHarnessKind): AgentProfile => {
		const configured = harness === "claude" ? env.CLAUDE_CONFIG_DIR : undefined;
		return {
			harness,
			profileId: DEFAULT,
			label: productName(harness),
			directory: configured ?? null,
			imported: configured !== undefined,
			generation: 1,
			account: null,
			atOnce: DEFAULT_AT_ONCE,
		};
	};

	const profiles = store.read(readProfiles).pipe(
		Effect.mapError(unavailable),
		Effect.map((saved) =>
			EXTERNAL_HARNESS_KINDS.flatMap((harness) => {
				const own = saved.filter((profile) => profile.harness === harness);
				return own.some((profile) => profile.profileId === DEFAULT)
					? own
					: [standard(harness), ...own];
			}),
		),
	);

	const hostName = readHostSettings(store).pipe(
		Effect.map(({ settings }) => {
			const name = typeof settings.name === "string" ? settings.name.trim() : "";
			return name || hostname() || hostId;
		}),
	);

	// invariant(mission-control-12): the folder and account that were checked are the ones that will be launched. A different account behind the same folder is a new generation, which ends every earlier approval.
	const inspect = (profile: AgentProfile, now: number, fresh: boolean) =>
		Effect.gen(function* () {
			const key = keyOf(profile);
			const known = probes.get(key);
			if (known && !fresh && now - known.at < PROBE_FRESH_MS)
				return { probe: known.probe, profile };
			const entry = discoverExternalHarnesses(input.options).find(
				(item) => item.harness === profile.harness,
			);
			if (!entry) return yield* invalid("Unknown coding agent.");
			const probe = yield* probeProfile(
				entry,
				env,
				profile.profileId === DEFAULT && (yield* input.codexBroker),
				profileEnv(profile.harness, profile.directory),
			);
			probes.set(key, { at: now, probe });
			const account = probe.accountLabel ? sha256Hex(probe.accountLabel.toLowerCase()) : null;
			if (account === null || account === profile.account) return { probe, profile };
			const next = {
				...profile,
				account,
				generation: profile.account === null ? profile.generation : profile.generation + 1,
			};
			yield* store.write((tx, at) => writeProfile(tx, next, at)).pipe(Effect.mapError(unavailable));
			return { probe, profile: next };
		});

	const describe = (profile: AgentProfile, probe: ProbedHarness, name: string) =>
		({
			hostId,
			hostName: name,
			harness: profile.harness,
			profileId: profile.profileId,
			generation: profile.generation,
			label: profile.label,
			state: !probe.installed
				? "missing"
				: probe.eligible
					? "ready"
					: probe.authStatus === "overage_blocked"
						? "limited"
						: "sign_in",
			isolation:
				EXTERNAL_HARNESS_DESCRIPTORS[profile.harness].sandboxSupport.workspace === "native"
					? "enforced"
					: "advisory",
			defaultModel: defaultModelSlugForHarness(profile.harness),
			models: defaultModelsForHarness(profile.harness)
				.filter((model) => model.agentEligible)
				.map((model) => ({
					slug: model.slug,
					name: model.displayName,
					...(model.family ? { family: model.family } : {}),
					efforts: effortsOf(profile.harness, model),
				})),
		}) satisfies AgentConnection;

	const list = (fresh = false) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const name = yield* hostName;
			return yield* Effect.forEach(
				yield* profiles,
				(profile) =>
					inspect(profile, now, fresh).pipe(
						Effect.map((found) => ({
							connection: describe(found.profile, found.probe, name),
							account: found.probe.accountLabel ?? null,
							atOnce: found.profile.atOnce,
							imported: found.profile.imported,
						})),
					),
				{ concurrency: "unbounded" },
			);
		});

	const find = (harness: ExternalHarnessKind, profileId: string) =>
		profiles.pipe(
			Effect.map((all) =>
				all.find((profile) => profile.harness === harness && profile.profileId === profileId),
			),
		);

	const running = (ref: AgentRef) =>
		store
			.read(
				(tx) =>
					tx.get<{ n: number }>(
						"SELECT count(*) AS n FROM host_mission_assignments a JOIN threads t USING(thread_id) WHERE a.active=1 AND t.placement_state='here' AND json_extract(a.contract_json,'$.agent.harness')=? AND json_extract(a.contract_json,'$.agent.profileId')=? AND NOT EXISTS(SELECT 1 FROM host_mission_terminals e WHERE e.thread_id=a.thread_id AND e.mission_id=a.mission_id AND e.generation=a.generation)",
						ref.harness,
						ref.profileId,
					)?.n ?? 0,
			)
			.pipe(Effect.mapError(unavailable));

	const admit = (ref: AgentRef, inPerson = false) =>
		Effect.gen(function* (): Effect.fn.Return<Admission, HostCallError> {
			const saved = yield* find(ref.harness, ref.profileId);
			if (!saved) return { hold: "missing" };
			const now = yield* Clock.currentTimeMillis;
			const { probe, profile } = yield* inspect(saved, now, false);
			if (!probe.installed || !probe.executablePath) return { hold: "missing" };
			if (!probe.eligible)
				return { hold: probe.authStatus === "overage_blocked" ? "limited" : "sign_in" };
			if (profile.generation !== ref.generation) return { hold: "approve" };
			const model = defaultModelsForHarness(ref.harness).find((entry) => entry.slug === ref.model);
			if (!model) return { hold: "model" };
			if (ref.effort && !effortsOf(ref.harness, model).includes(ref.effort))
				return { hold: "effort" };
			if (!inPerson && (yield* running(ref)) >= profile.atOnce) return { hold: "queued" };
			return {
				agent: {
					binary: probe.executablePath,
					directory: profile.directory,
					imported: profile.imported,
				},
			};
		});

	const save = (change: {
		readonly harness: ExternalHarnessKind;
		readonly profileId: string;
		readonly label?: string | undefined;
		readonly directory?: string | undefined;
		readonly atOnce?: number | undefined;
	}) =>
		Effect.gen(function* () {
			const prior = yield* find(change.harness, change.profileId);
			const imported =
				change.directory === undefined ? undefined : yield* existingDirectory(change.directory);
			const label = change.label?.trim();
			if (!prior && !label) return yield* invalid("Give this account a short name.");
			const others = yield* profiles;
			if (
				others.some(
					(profile) =>
						profile.harness === change.harness &&
						profile.profileId !== change.profileId &&
						(profile.label.toLowerCase() === label?.toLowerCase() ||
							(imported !== undefined && profile.directory === imported)),
				)
			)
				return yield* invalid("Another account already uses that name or folder.");
			const base: AgentProfile = prior ?? {
				...standard(change.harness),
				profileId: change.profileId,
				directory: join(home, "harness-profiles", change.harness, change.profileId),
				imported: false,
			};
			const moved = imported !== undefined && imported !== base.directory;
			const next: AgentProfile = {
				...base,
				...(label ? { label } : {}),
				...(change.atOnce ? { atOnce: change.atOnce } : {}),
				...(imported === undefined ? {} : { directory: imported, imported: true }),
				...(moved && prior ? { account: null, generation: base.generation + 1 } : {}),
			};
			yield* store
				.write((tx, now) => writeProfile(tx, next, now))
				.pipe(Effect.mapError(unavailable));
			probes.delete(keyOf(next));
		});

	// invariant(mission-control-12): removing a connection forgets Hudson's link to it and never touches the folder or the sign-in inside it.
	const remove = (harness: ExternalHarnessKind, profileId: string) =>
		store
			.write((tx) => tx.run("DELETE FROM kv WHERE key=?", keyOf({ harness, profileId })))
			.pipe(
				Effect.mapError(unavailable),
				Effect.tap(() => Effect.sync(() => probes.delete(keyOf({ harness, profileId })))),
				Effect.asVoid,
			);

	const folder = (harness: ExternalHarnessKind, profileId: string) =>
		find(harness, profileId).pipe(Effect.map((profile) => profile?.directory ?? null));

	return { list, admit, save, remove, folder, hostName, forget: () => probes.clear() };
}
export type AgentConnections = ReturnType<typeof makeAgentConnections>;
