import { type HireNoticeSelection, hireGrantTerms } from "@hudson/policy/held";
import type { CapChange } from "@hudson/policy/spend";
import type { OwnerSettings, PolicyRule, Preauthorisation } from "@hudson/policy/types";
import { canonicalJson } from "@hudson/protocol/canonical";
import { resolutionApproves } from "@hudson/protocol/shapes";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { withoutRunSettings } from "../policy-access.ts";
import type { AccessScope } from "../policy-host.ts";
import { kvPrefixBounds } from "../store.ts";
import { enforceAccountHalt } from "./account-halt.ts";
import { ownerOnly, type SspCall, type SspDeps, type SspHandlers } from "./context.ts";

export const decodeSsp = (call: SspCall) =>
	Schema.decodeUnknownEffect(
		sspMethodTable[call.req.method as keyof typeof sspMethodTable].params as Schema.Codec<unknown>,
	)(call.params).pipe(
		Effect.map((value) => value as Record<string, unknown>),
		Effect.mapError(
			(error) =>
				new HostCallError({ code: "invalid", message: `${call.req.method}: ${error.message}` }),
		),
	);

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const offerTerms = (offer: object) => {
	const {
		id: _id,
		createdAt: _createdAt,
		source: _source,
		expiresAt: _expiresAt,
		...terms
	} = offer as Record<string, unknown>;
	return canonicalJson(terms);
};

const sameScope = (wanted: unknown) => (entry: { readonly scope: unknown }) =>
	wanted === undefined || canonicalJson(entry.scope) === canonicalJson(wanted);

const accessScope = (scope: Record<string, unknown>): AccessScope =>
	scope.kind === "thread"
		? { kind: "thread", thread: String(scope.thread) }
		: scope.kind === "project"
			? { kind: "project", project: String(scope.project) }
			: scope.kind === "role"
				? { kind: "role", project: String(scope.project), role: String(scope.role) }
				: scope.kind === "host"
					? {
							kind: "host",
							host: String(scope.host),
							...(typeof scope.workKind === "string" ? { workKind: scope.workKind } : {}),
						}
					: { kind: "account", workKind: String(scope.workKind) };

export const makePolicyHandlers = (deps: SspDeps): SspHandlers => {
	const { policy, identity } = deps;
	const { service, fail } = policy;
	const owner = { kind: "owner_device" as const, id: identity.principalId };
	const settings = service.getSettings.pipe(fail);

	return {
		"policy.settings.get": () => settings.pipe(Effect.map((current) => ({ settings: current }))),
		"policy.settings.put": ownerOnly((call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const before = yield* settings;
				const result = yield* service
					.putSettings(params.settings as OwnerSettings, call.reqId)
					.pipe(fail);
				const after = yield* settings;
				const halted = after.accountHalt?.set ?? false;
				if (halted !== (before.accountHalt?.set ?? false))
					yield* enforceAccountHalt(deps, halted, {
						account: after.account,
						requestId: call.reqId,
					});
				return { rev: result.rev };
			}),
		),
		"rules.list": (call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const current = yield* settings;
				return { rules: current.rules.filter(sameScope(params.scope)), rev: current.rev };
			}),
		"rules.set": ownerOnly((call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const result = yield* service
					.setRule({
						rule: params.rule as PolicyRule,
						requestId: call.reqId,
						actor: identity.principalId,
						ownerStarted: true,
					})
					.pipe(fail);
				return { rev: result.rev };
			}),
		),
		"rules.remove": ownerOnly((call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const result = yield* service
					.removeRule({
						id: params.id as PolicyRule["id"],
						requestId: call.reqId,
						actor: identity.principalId,
						ownerStarted: true,
					})
					.pipe(fail);
				return { rev: result.rev };
			}),
		),
		"preauth.list": (call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const current = yield* settings;
				return { preauths: current.preauths.filter(sameScope(params.scope)), rev: current.rev };
			}),
		"preauth.hireNotices": () =>
			Effect.gen(function* () {
				const rows = yield* deps.store
					.read((tx) =>
						tx.all<{ readonly value_json: string }>(
							"SELECT value_json FROM kv WHERE key >= ? AND key < ? ORDER BY updated_ms, key",
							...kvPrefixBounds("policy.hire_notice:"),
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				const current = yield* settings;
				const granted = new Set(
					current.preauths.flatMap((entry) =>
						entry.source.kind === "hire_notice" ? [canonicalJson(entry.source)] : [],
					),
				);
				return {
					notices: rows.map((row) => {
						const record = JSON.parse(row.value_json) as {
							readonly source: {
								readonly kind: "hire_notice";
								readonly projectId: string;
								readonly staffId: string;
								readonly noticeId: string;
							};
							readonly scope: { readonly role: string };
							readonly requests: readonly { readonly kind: string; readonly statement: string }[];
						};
						return {
							projectId: record.source.projectId,
							staffId: record.source.staffId,
							noticeId: record.source.noticeId,
							roleId: record.scope.role,
							requests: record.requests.map(({ kind, statement }) => ({ kind, statement })),
							authorised: granted.has(canonicalJson(record.source)),
						};
					}),
				};
			}),
		"preauth.set": ownerOnly((call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				if (params.hireNotice !== undefined) {
					const selection = params.hireNotice as HireNoticeSelection;
					const terms = hireGrantTerms(selection, yield* policy.hireNotice(selection));
					if (terms === undefined)
						return yield* new HostCallError({
							code: "invalid",
							message: "No hire notice on this host matches that project, staff member and notice.",
						});
					const granted = yield* service
						.authoriseHireNotice({ terms, requestId: call.reqId })
						.pipe(fail);
					return { rev: granted.rev };
				}
				const result = yield* service
					.setPreauth({ preauth: params.preauth as Preauthorisation, requestId: call.reqId })
					.pipe(fail);
				return { rev: result.rev };
			}),
		),
		"preauth.remove": ownerOnly((call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const result = yield* service
					.removePreauth({ id: params.id as Preauthorisation["id"], requestId: call.reqId })
					.pipe(fail);
				return { rev: result.rev };
			}),
		),
		"caps.list": (call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const current = yield* settings;
				return { caps: current.caps.filter(sameScope(params.scope)), rev: current.rev };
			}),
		"caps.set": ownerOnly((call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const id =
					typeof params.id === "string" ? params.id : `cap_${generateDaemonUlid(call.nowMs)}`;
				const result = yield* service
					.setCap({
						change: { ...params, id } as CapChange,
						requestId: call.reqId,
						ownerStarted: true,
						actor: owner,
					})
					.pipe(fail);
				return { rev: result.rev, id };
			}),
		),
		"access.get": (call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				return yield* policy.accessView(
					typeof params.threadId === "string"
						? { kind: "thread", thread: params.threadId }
						: accessScope(asRecord(params.scope)),
				);
			}),
		"access.set": ownerOnly((call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const scope: AccessScope =
					typeof params.threadId === "string"
						? { kind: "thread", thread: params.threadId }
						: accessScope(asRecord(params.scope));
				if (scope.kind === "thread") yield* policy.threadFacts(scope.thread);
				yield* policy.changeAccess(scope, (current) => {
					const entry = withoutRunSettings(current);
					return params.selfChange !== undefined
						? { ...entry, selfChange: params.selfChange as "allow" | "fixed" }
						: params.default !== undefined
							? { ...entry, setting: { ...entry.setting, level: params.default as never } }
							: { ...entry, setting: params.setting as never };
				});
				return yield* policy.accessView(scope);
			}),
		),
		"guard.stats": (call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const to = typeof params.to === "string" ? Date.parse(params.to) : call.nowMs + 1;
				const from = typeof params.from === "string" ? Date.parse(params.from) : to - WEEK_MS;
				const scope = asRecord(params.scope);
				const threads = yield* deps.store
					.read((tx) =>
						tx.all<{
							readonly thread_id: string;
							readonly project_id: string | null;
							readonly role: string;
						}>("SELECT thread_id, project_id, role FROM threads"),
					)
					.pipe(Effect.mapError(mapStoreErr));
				const inScope = threads.filter(
					(thread) =>
						scope.kind === undefined ||
						scope.kind === "account" ||
						(scope.kind === "thread" && thread.thread_id === scope.thread) ||
						(scope.kind === "project" && thread.project_id === scope.project) ||
						(scope.kind === "role" &&
							thread.project_id === scope.project &&
							thread.role === scope.role),
				);
				const bump = (map: Record<string, number>, key: string | undefined) => {
					if (key !== undefined) map[key] = (map[key] ?? 0) + 1;
				};
				const counters = {
					toolCalls: 0,
					matched: {} as Record<string, number>,
					judged: {} as Record<string, number>,
					confirmations: {} as Record<string, number>,
					answers: {} as Record<string, number>,
				};
				const confirmations: Record<string, unknown>[] = [];
				const refusals: Record<string, unknown>[] = [];
				const offers = new Map<string, { count: number; preauth: Record<string, unknown> }>();
				const inRange = (at: number) => at >= from && at < to;
				for (const { thread_id: threadId } of inScope) {
					for (const record of yield* service.listActivity(threadId).pipe(fail)) {
						if (!inRange(record.recordedMs)) continue;
						counters.toolCalls += 1;
						for (const pattern of record.matches ?? []) bump(counters.matched, pattern);
						bump(counters.judged, record.guard?.path);
						if (record.outcome === "never")
							refusals.push({
								id: record.entry,
								threadId,
								at: record.recordedMs,
								title: record.preview.title,
								reason: record.preview.fields[0]?.value ?? record.tool,
								pattern: record.guard?.pattern ?? record.matches?.[0] ?? record.tool,
								source: "never",
							});
					}
					const cards = asRecord(
						yield* deps.store.getKv(`interactions:${threadId}`).pipe(Effect.mapError(mapStoreErr)),
					);
					for (const value of Object.values(cards)) {
						const card = asRecord(value);
						const payload = asRecord(card.payload);
						const at = Number(card.updatedAtMs ?? 0);
						if (payload.kind !== "policy.confirm" || typeof card.id !== "string" || !inRange(at))
							continue;
						const source = String(payload.source ?? "unjudged");
						const resolution = asRecord(card.resolution);
						const outcome =
							card.status === "answered"
								? resolutionApproves(resolution)
									? "allow"
									: "deny"
								: undefined;
						bump(counters.confirmations, source);
						bump(counters.answers, outcome);
						confirmations.push({
							id: card.id,
							threadId,
							at,
							title: String(payload.title ?? payload.tool),
							reason: String(payload.reason ?? ""),
							source,
							status: String(card.status ?? "open"),
							...(outcome !== undefined ? { outcome } : {}),
							...(typeof card.resolvedAtMs === "number" ? { answeredAt: card.resolvedAtMs } : {}),
							...(typeof card.resolvedBy === "string" ? { answeredBy: card.resolvedBy } : {}),
							...(outcome !== undefined ? { surface: "device" } : {}),
						});
						if (outcome !== "allow") continue;
						const offer = asRecord(payload.offer);
						if (typeof offer.id !== "string") continue;
						if (typeof offer.expiresAt === "string" && Date.parse(offer.expiresAt) <= call.nowMs)
							continue;
						const key = canonicalJson([source, offerTerms(offer)]);
						const group = offers.get(key) ?? { count: 0, preauth: offer };
						offers.set(key, { count: group.count + 1, preauth: offer });
					}
				}
				const currentPreauths = (yield* settings).preauths;
				const installedIds = new Set<string>(currentPreauths.map((grant) => grant.id));
				const installed = new Set(
					currentPreauths
						.filter(
							(grant) => grant.expiresAt === undefined || Date.parse(grant.expiresAt) > call.nowMs,
						)
						.map((grant) => offerTerms(grant)),
				);
				const newest = (a: Record<string, unknown>, b: Record<string, unknown>) =>
					Number(b.at) - Number(a.at) || String(a.id).localeCompare(String(b.id));
				return {
					historyVersion: 1,
					counters,
					confirmations: confirmations.sort(newest),
					refusals: refusals.sort(newest),
					suggestions: [...offers.values()]
						.filter(
							(group) =>
								group.count > 1 &&
								!installedIds.has(String(group.preauth.id)) &&
								!installed.has(offerTerms(group.preauth)),
						)
						.sort(
							(a, b) =>
								b.count - a.count || String(a.preauth.id).localeCompare(String(b.preauth.id)),
						),
				};
			}),
	};
};
