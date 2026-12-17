import { userInfo } from "node:os";
import { encodeUlidAt } from "@hudson/channels/profiles";
import { sha256Hex } from "@hudson/protocol/canonical";
import { base32Encode, sha256 } from "@hudson/protocol/crypto";
import { AccountId, InferenceProfileId, ThreadId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { LocalSspCallHandler } from "../session.ts";
import { kvPrefixBounds } from "../store.ts";
import { ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";

type OwnerRequest = Parameters<LocalSspCallHandler>[0];

const ACCOUNT_KEY = "host:account";
const SNOOZE_PREFIX = "needs_you_snooze:";

const SnoozeArgs = Schema.Struct({
	itemId: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
	preset: Schema.Literals(["1h", "evening", "tomorrow", "monday"]),
	snoozedUntil: Schema.Int.check(Schema.isGreaterThan(0)),
});

const SetupArgs = Schema.Struct({
	accountId: Schema.optionalKey(AccountId),
	profileId: Schema.optionalKey(InferenceProfileId),
	chiefThreadId: Schema.optionalKey(ThreadId),
	ownerName: Schema.optionalKey(Schema.NonEmptyString),
	timezone: Schema.optionalKey(Schema.NonEmptyString),
});

const localAccountId = (hostId: string) =>
	"acct_" +
	base32Encode(sha256(new TextEncoder().encode(`hudson/local-account/v1:${hostId}`)))
		.toLowerCase()
		.slice(0, 26);

const chiefThreadFor = (accountId: string) =>
	`thr_${encodeUlidAt(0, Buffer.from(sha256Hex(`chief/${accountId}`), "hex").subarray(0, 16))}`;

const validTimeZone = (zone: string) => {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
};

const ownerName = () => {
	const name = userInfo().username;
	return name.length > 0 ? name : "Owner";
};

export const makeAccountHandlers = (deps: SspDeps): SspHandlers => {
	const { dispatchSspCall, identity, missions, options, store } = deps;
	const recordedSetup = store
		.getKv(ACCOUNT_KEY)
		.pipe(Effect.mapError(mapStoreErr), Effect.map(asRecord));
	const recorded = recordedSetup.pipe(
		Effect.map(({ accountId }) => (Schema.is(AccountId)(accountId) ? accountId : undefined)),
	);
	const signedInProfile = store
		.read((tx) =>
			tx.get<{ id: string }>(
				"SELECT json_extract(value_json,'$.profileId') AS id FROM kv WHERE key >= ? AND key < ? AND json_extract(value_json,'$.connection')='connected' ORDER BY updated_ms DESC LIMIT 1",
				...kvPrefixBounds("inference_profile:"),
			),
		)
		.pipe(
			Effect.mapError(mapStoreErr),
			Effect.map((row) => (Schema.is(InferenceProfileId)(row?.id) ? row.id : undefined)),
		);
	const requireAccount = Effect.flatMap(recorded, (accountId) =>
		accountId
			? Effect.succeed(accountId)
			: Effect.fail(
					new HostCallError({
						code: "not_found",
						message: "This host has no account yet; set it up with hudson init.",
					}),
				),
	);
	const setup = (req: OwnerRequest, raw: unknown) =>
		Effect.gen(function* () {
			const args = yield* Schema.decodeUnknownEffect(SetupArgs)(raw, {
				onExcessProperty: "error",
			}).pipe(
				Effect.mapError(
					() => new HostCallError({ code: "invalid", message: "Invalid account setup arguments." }),
				),
			);
			if (args.timezone !== undefined && !validTimeZone(args.timezone))
				return yield* new HostCallError({
					code: "invalid",
					message: `Unknown time zone ${args.timezone}.`,
				});
			const prior = yield* recordedSetup;
			const existing = Schema.is(AccountId)(prior.accountId) ? prior.accountId : undefined;
			const accountId =
				existing ??
				args.accountId ??
				(Schema.is(AccountId)(options.edgeUplink?.accountId)
					? options.edgeUplink.accountId
					: localAccountId(identity.hostId));
			if (existing && args.accountId && args.accountId !== existing)
				return yield* new HostCallError({
					code: "conflict",
					message: `This host already serves account ${existing}.`,
				});
			if (existing && args.chiefThreadId && args.chiefThreadId !== prior.chiefThreadId)
				return yield* new HostCallError({
					code: "conflict",
					message: `The account Home already has its Chief on thread ${String(prior.chiefThreadId)}.`,
				});
			const network = yield* missions.network
				.lookup(accountId)
				.pipe(Effect.option, Effect.map(Option.getOrUndefined));
			if (network && network.homeHostId !== identity.hostId)
				return yield* new HostCallError({
					code: "conflict",
					message: `The account Home for ${accountId} lives on host ${network.homeHostId}.`,
				});
			const profileId = args.profileId ?? network?.profileId ?? (yield* signedInProfile);
			if (!network && profileId)
				yield* missions.network.enroll(
					{ projectId: accountId, homeHostId: identity.hostId, profileId, peers: [] },
					true,
				);
			const receipt = asRecord(
				yield* dispatchSspCall({
					...req,
					method: "project.op",
					params: {
						projectId: accountId,
						op: "account_init",
						args: {
							chiefThreadId: args.chiefThreadId ?? chiefThreadFor(accountId),
							ownerName: args.ownerName ?? ownerName(),
							timezone: args.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
							...(args.ownerName !== undefined || args.timezone !== undefined
								? {
										replace: {
											...(args.ownerName !== undefined ? { ownerName: args.ownerName } : {}),
											...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
										},
									}
								: {}),
						},
					},
					requestId: sha256Hex(
						accountId +
							"/setup/" +
							(args.chiefThreadId ?? "chief") +
							((args.ownerName !== undefined || args.timezone !== undefined) && req.requestId
								? `/${req.requestId}`
								: ""),
					),
				}),
			);
			if (receipt.status !== "applied") return receipt;
			const result = asRecord(receipt.result);
			yield* store
				.write((tx, now) => {
					tx.run(
						"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
						ACCOUNT_KEY,
						JSON.stringify({
							accountId,
							chiefThreadId: result.chiefThreadId,
							...(profileId ? { profileId } : {}),
						}),
						now,
					);
					if (profileId && typeof result.chiefThreadId === "string") {
						const launchKey = `runner_launch:${result.chiefThreadId}`;
						const launchRow = tx.get<{ value_json: string }>(
							"SELECT value_json FROM kv WHERE key=?",
							launchKey,
						);
						if (launchRow) {
							const launch = JSON.parse(launchRow.value_json) as Record<string, unknown>;
							if (typeof launch.profileId !== "string") {
								tx.run(
									"UPDATE kv SET value_json=?, revision=revision+1, updated_ms=? WHERE key=?",
									JSON.stringify({ ...launch, profileId }),
									now,
									launchKey,
								);
							}
						}
					}
				})
				.pipe(Effect.mapError(mapStoreErr));
			return { ...receipt, result: { ...result, accountId, signedIn: profileId !== undefined } };
		});
	const snooze = (raw: unknown, nowMs: number) =>
		Effect.gen(function* () {
			yield* requireAccount;
			const args = yield* Schema.decodeUnknownEffect(SnoozeArgs)(raw, {
				onExcessProperty: "error",
			}).pipe(
				Effect.mapError(
					() => new HostCallError({ code: "invalid", message: "Invalid Needs you snooze." }),
				),
			);
			if (args.snoozedUntil <= nowMs)
				return {
					status: "refused",
					code: "snooze_in_past",
					detail: "The snooze time has already passed.",
					next: "Choose a later snooze time.",
				};
			const seq = yield* store
				.write((tx, now) => {
					const key = SNOOZE_PREFIX + args.itemId;
					tx.run(
						"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
						key,
						JSON.stringify({ itemId: args.itemId, preset: args.preset, until: args.snoozedUntil }),
						now,
					);
					return (
						tx.get<{ revision: number }>("SELECT revision FROM kv WHERE key=?", key)?.revision ?? 1
					);
				})
				.pipe(Effect.mapError(mapStoreErr));
			return {
				status: "applied",
				seq,
				result: { itemId: args.itemId, snoozedUntil: args.snoozedUntil },
			};
		});
	const snoozes = (nowMs: number) =>
		Effect.gen(function* () {
			yield* requireAccount;
			const rows = yield* store
				.read((tx) =>
					tx.all<{ value_json: string }>(
						"SELECT value_json FROM kv WHERE key >= ? AND key < ? ORDER BY key",
						...kvPrefixBounds(SNOOZE_PREFIX),
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			return {
				view: "needs_you_snoozes",
				asOf: nowMs,
				seq: rows.length,
				rows: rows
					.map((row) => asRecord(JSON.parse(row.value_json)))
					.filter((row) => typeof row.until === "number" && row.until > nowMs),
			};
		});
	return {
		"account.op": ownerOnly(({ req, params, nowMs }) =>
			params.op === "setup"
				? setup(req, params.args)
				: params.op === "needs_you_snooze"
					? snooze(params.args, nowMs)
					: Effect.flatMap(requireAccount, (projectId) =>
							dispatchSspCall({
								...req,
								method: "project.op",
								params: { ...params, projectId },
							}),
						),
		),
		"account.read": ownerOnly(({ req, params, nowMs }) =>
			params.view === "needs_you_snoozes"
				? snoozes(nowMs)
				: Effect.flatMap(requireAccount, (projectId) =>
						dispatchSspCall({ ...req, method: "project.read", params: { ...params, projectId } }),
					),
		),
	};
};
