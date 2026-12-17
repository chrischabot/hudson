import {
	BP_BUILTIN_SOURCE_ID,
	type BpCapabilityCard,
	type BpCatalogCardParams,
	type BpCatalogCardResult,
	type BpCatalogChangesParams,
	type BpCatalogChangesResult,
	type BpCatalogSearchParams,
	type BpCatalogSearchResult,
	type BpCatalogSummaryParams,
	type BpCatalogSummaryResult,
	type BpCatalogViewParams,
	type BpCatalogViewResult,
	type BpOwnerSkillInstallResult,
	type BpOwnerSkillListParams,
	type BpOwnerSkillListResult,
	type BpSkillsDraftParams,
	type BpSkillsDraftResult,
	type BpSkillsEnsureParams,
	type BpSkillsEnsureResult,
	type BpSkillsFindParams,
	type BpSkillsFindResult,
	type BpSkillsInstallParams,
	type BpSkillsInstallResult,
	type BpSkillsReadParams,
	type BpSkillsReadResult,
	type BpSkillsResolveParams,
	type BpSkillsResolveResult,
	type BpSkillsSubmitParams,
	type BpSkillsSubmitResult,
	type BpViewSpec,
} from "@hudson/protocol/bp";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { constantTimeEqual, hexEncode, hmacSha256 } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { makeCatalogueSearch } from "./catalogue-search.ts";
import { catalogueSources } from "./catalogue-sources.ts";
import { type BrokerFault, brokerPreEffectFault, makeRecordId } from "./errors.ts";
import type { BrokerLedgerService } from "./ledger.ts";
import { makeSkillsUnpin, pinSkill, repinSkill } from "./skill-pins.ts";

interface SkillManifest {
	readonly name: string;
	readonly description: string;
	readonly body: string;
	readonly files: Readonly<Record<string, string>>;
	readonly tags?: readonly string[];
	readonly roles?: readonly string[];
	readonly source?: string;
	readonly server?: string;
	readonly tools?: readonly {
		readonly name: string;
		readonly description: string;
		readonly parameters: Readonly<Record<string, unknown>>;
		readonly script: string;
		readonly engine?: string;
		readonly output_schema?: Readonly<Record<string, unknown>>;
	}[];
}

interface RemoteSkillCatalogItem {
	readonly name: string;
	readonly source: string;
	readonly description: string;
	readonly installs?: number;
	readonly manifest: SkillManifest;
}

interface StoredView {
	readonly viewId: string;
	readonly spec: BpViewSpec;
	readonly ownerThreadId?: string;
	readonly createdAt: number;
}

interface RevisionSnapshot {
	readonly rev: string;
	readonly cardIds: ReadonlySet<string>;
	readonly availableIds: ReadonlySet<string>;
	readonly sourceByCardId: ReadonlyMap<string, string>;
}

export interface CatalogueServicePort {
	readonly currentRevision: () => Effect.Effect<string>;
	readonly replaceSource: (
		sourceId: string,
		kind: BpCapabilityCard["source"]["kind"],
		cards: readonly BpCapabilityCard[],
		options?: { readonly scope?: string; readonly ownerThreadId?: string },
	) => Effect.Effect<{ readonly catalogueRev: string; readonly count: number }, BrokerFault>;
	readonly removeSource: (
		sourceId: string,
	) => Effect.Effect<{ readonly catalogueRev: string; readonly removed: boolean }, BrokerFault>;
	readonly createView: (
		params: typeof BpCatalogViewParams.Type,
		callerThreadId?: string,
	) => Effect.Effect<typeof BpCatalogViewResult.Type>;
	readonly search: (
		params: typeof BpCatalogSearchParams.Type,
		callerThreadId?: string,
	) => Effect.Effect<typeof BpCatalogSearchResult.Type, BrokerFault>;
	readonly cards: (
		params: typeof BpCatalogCardParams.Type,
		callerThreadId?: string,
	) => Effect.Effect<typeof BpCatalogCardResult.Type, BrokerFault>;
	readonly summary: (
		params: typeof BpCatalogSummaryParams.Type,
		callerThreadId?: string,
	) => Effect.Effect<typeof BpCatalogSummaryResult.Type, BrokerFault>;
	readonly changes: (
		params: typeof BpCatalogChangesParams.Type,
		callerThreadId?: string,
	) => Effect.Effect<typeof BpCatalogChangesResult.Type, BrokerFault>;
	readonly evaluateViewAccess: (input: {
		readonly viewId?: string;
		readonly threadId?: string;
		readonly cardId: string;
		readonly name: string;
		readonly namespace?: string;
		readonly sourceId: string;
		readonly toolName?: string;
	}) => Effect.Effect<
		{ readonly setting: "ownerOff" | "rolePolicy.deny"; readonly pattern: string } | undefined,
		BrokerFault
	>;
	readonly skillsResolve: (
		params: typeof BpSkillsResolveParams.Type,
	) => Effect.Effect<typeof BpSkillsResolveResult.Type>;
	readonly skillsRead: (
		params: typeof BpSkillsReadParams.Type,
		callerThreadId?: string,
	) => Effect.Effect<typeof BpSkillsReadResult.Type, BrokerFault>;
	readonly skillsEnsure: (
		params: typeof BpSkillsEnsureParams.Type,
		callerThreadId?: string,
	) => Effect.Effect<typeof BpSkillsEnsureResult.Type>;
	readonly skillsDraft: (
		params: typeof BpSkillsDraftParams.Type,
		callerThreadId?: string,
	) => Effect.Effect<typeof BpSkillsDraftResult.Type, BrokerFault>;
	readonly skillsSubmit: (
		params: typeof BpSkillsSubmitParams.Type,
	) => Effect.Effect<typeof BpSkillsSubmitResult.Type, BrokerFault>;
	readonly skillsFind: (
		params: typeof BpSkillsFindParams.Type,
	) => Effect.Effect<typeof BpSkillsFindResult.Type>;
	readonly skillsInstall: (
		params: typeof BpSkillsInstallParams.Type,
	) => Effect.Effect<typeof BpSkillsInstallResult.Type, BrokerFault>;
	readonly registerRemoteSkill: (item: RemoteSkillCatalogItem) => Effect.Effect<void>;
	readonly ownerSkillInstall: (
		source: string,
	) => Effect.Effect<typeof BpOwnerSkillInstallResult.Type, BrokerFault>;
	readonly ownerSkillBind: (name: string, rev: string | null) => Effect.Effect<void, BrokerFault>;
	readonly ownerSkillList: (
		params: typeof BpOwnerSkillListParams.Type,
	) => Effect.Effect<typeof BpOwnerSkillListResult.Type>;
	readonly seedBundledSkills: (
		manifests: readonly SkillManifest[],
	) => Effect.Effect<{ readonly changed: number }, BrokerFault>;
	readonly getAllCards: () => Effect.Effect<readonly BpCapabilityCard[]>;
	readonly skillsUnpin: ReturnType<typeof makeSkillsUnpin>;
}

export class CatalogueService extends Context.Service<CatalogueService, CatalogueServicePort>()(
	"@hudson/broker/CatalogueService",
) {}

function matchSelectorPattern(pattern: string, candidates: readonly string[]): boolean {
	const trimmed = pattern.trim();
	if (!trimmed) return false;
	if (trimmed === "*") return true;
	if (trimmed.endsWith("*")) {
		const prefix = trimmed.slice(0, -1);
		return candidates.some((c) => c.startsWith(prefix));
	}
	return candidates.includes(trimmed);
}

const SOURCE_OWNER_META_PREFIX = "catalogue_source_owner:";

function evaluateViewRefusalCandidates(
	spec: BpViewSpec,
	candidates: readonly string[],
): { readonly setting: "ownerOff" | "rolePolicy.deny"; readonly pattern: string } | undefined {
	for (const pat of spec.ownerOff) {
		if (matchSelectorPattern(pat, candidates)) {
			return { setting: "ownerOff", pattern: pat };
		}
	}
	for (const pat of spec.rolePolicy?.deny ?? []) {
		if (matchSelectorPattern(pat, candidates)) {
			return { setting: "rolePolicy.deny", pattern: pat };
		}
	}
	return undefined;
}

function evaluateViewRefusal(
	spec: BpViewSpec,
	card: BpCapabilityCard,
): { readonly setting: "ownerOff" | "rolePolicy.deny"; readonly pattern: string } | undefined {
	const candidates = [
		card.id,
		card.name,
		...(card.namespace
			? [`ns:${card.namespace}`, card.namespace, `${card.namespace}:${card.name}`]
			: []),
		`${card.source.id}:${card.name}`,
	];
	return evaluateViewRefusalCandidates(spec, candidates);
}

function computeSkillRevision(manifest: SkillManifest): {
	readonly rev: string;
	readonly contentSha256: string;
} {
	const digest = sha256Hex(
		canonicalJson({
			name: manifest.name,
			description: manifest.description,
			body: manifest.body,
			files: manifest.files,
			tags: manifest.tags ?? [],
			roles: manifest.roles ?? [],
			tools: manifest.tools ?? [],
		}),
	);
	return { rev: `skv_${digest.slice(0, 24)}`, contentSha256: digest };
}

const textEncoder = new TextEncoder();

export interface CatalogueOptions {
	readonly initialMcpServers?: readonly string[];
	readonly initialCards?: readonly BpCapabilityCard[];
	readonly remoteSkills?: readonly RemoteSkillCatalogItem[];
	readonly hostSupports?: readonly ("macos_gui" | "local_browser")[];
	readonly masterKey?: Uint8Array<ArrayBuffer>;
	readonly readOwnerSkill?: (
		path: string,
	) => Effect.Effect<
		{ readonly manifest: SkillManifest; readonly diagnostics: readonly string[] },
		BrokerFault
	>;
	readonly authorizeSkillScope?: (
		scope: "thread" | "role" | "project" | "owner",
		threadId: string,
	) => Effect.Effect<boolean>;
}

function signSkillProvenance(
	key: Uint8Array,
	rev: string,
	skill: string,
	scope: string,
	authorThreadId: string,
	contentSha256: string,
): string {
	const payload = textEncoder.encode(
		`hudson/broker/skill-provenance/v1:${rev}:${skill}:${scope}:${authorThreadId}:${contentSha256}`,
	);
	return hexEncode(hmacSha256(key, payload));
}

export function makeCatalogueService(
	ledger: BrokerLedgerService,
	options?: CatalogueOptions,
): Effect.Effect<CatalogueServicePort, BrokerFault> {
	return Effect.gen(function* () {
		const signingKey = options?.masterKey ?? textEncoder.encode("hudson-skill-provenance-default");
		const initialRevNum = yield* ledger.withTx((db) => {
			const row = db
				.query<{ value: string }, []>(
					"SELECT value FROM broker_meta WHERE key = 'catalogue_rev_num'",
				)
				.get();
			const parsed = row ? Number(row.value) : Number.NaN;
			if (Number.isSafeInteger(parsed) && parsed >= 1) {
				return parsed;
			}
			db.query(
				"INSERT INTO broker_meta (key, value) VALUES ('catalogue_rev_num', '1') ON CONFLICT(key) DO NOTHING",
			).run();
			const reread = db
				.query<{ value: string }, []>(
					"SELECT value FROM broker_meta WHERE key = 'catalogue_rev_num'",
				)
				.get();
			const finalNum = reread ? Number(reread.value) : 1;
			return Number.isSafeInteger(finalNum) && finalNum >= 1 ? finalNum : 1;
		});
		const initialSourceOwners = new Map<string, string>();
		const ownerMetaRows = ledger.db
			.query<{ key: string; value: string }, [string]>(
				"SELECT key, value FROM broker_meta WHERE key LIKE ?",
			)
			.all(`${SOURCE_OWNER_META_PREFIX}%`);
		for (const row of ownerMetaRows) {
			const sourceId = row.key.slice(SOURCE_OWNER_META_PREFIX.length);
			if (sourceId.length > 0 && row.value.length > 0) {
				initialSourceOwners.set(sourceId, row.value);
			}
		}
		const revNumRef = yield* Ref.make(initialRevNum);
		const viewsRef = yield* Ref.make(new Map<string, StoredView>());
		const latestViewByThreadRef = yield* Ref.make(new Map<string, string>());
		const sourceOwnersRef = yield* Ref.make(initialSourceOwners);
		const historyRef = yield* Ref.make(new Map<string, RevisionSnapshot>());
		const remoteSkillsRef = yield* Ref.make(
			new Map<string, RemoteSkillCatalogItem>(
				(options?.remoteSkills ?? []).map((item) => [item.source, item]),
			),
		);

		const sources = catalogueSources(ledger, options?.initialMcpServers);
		const catalogueSearch = makeCatalogueSearch();
		const loadAllCardsSync = sources.cards;
		const isSourceVisibleToThread = (
			sourceId: string,
			sourceOwners: ReadonlyMap<string, string>,
			callerThreadId: string | undefined,
		): boolean => {
			const owner = sourceOwners.get(sourceId);
			if (owner === undefined) return true;
			return callerThreadId !== undefined && owner === callerThreadId;
		};

		const snapshotCurrentRevision = (rev: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				sources.clear();
				catalogueSearch.clear();
				const all = loadAllCardsSync();
				const cardIds = new Set<string>(all.map((c) => c.id));
				const availableIds = new Set<string>(
					all.filter((c) => c.availability === "available").map((c) => c.id),
				);
				const sourceByCardId = new Map<string, string>(all.map((c) => [c.id, c.source.id]));
				yield* Ref.update(historyRef, (m) => {
					const next = new Map(m);
					next.set(rev, { rev, cardIds, availableIds, sourceByCardId });
					return next;
				});
			});

		const bumpRevision = (): Effect.Effect<string, BrokerFault> =>
			Effect.gen(function* () {
				const nextNum = yield* ledger.withTx((db) => {
					const row = db
						.query<{ value: string }, []>(
							"SELECT value FROM broker_meta WHERE key = 'catalogue_rev_num'",
						)
						.get();
					const current = row ? Number(row.value) : 1;
					const next = (Number.isSafeInteger(current) && current >= 1 ? current : 1) + 1;
					db.query(
						`INSERT INTO broker_meta (key, value) VALUES ('catalogue_rev_num', ?)
						ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
					).run(String(next));
					return next;
				});
				yield* Ref.set(revNumRef, nextNum);
				const rev = `rev_${nextNum}`;
				yield* snapshotCurrentRevision(rev);
				return rev;
			});

		const initialRev = `rev_${initialRevNum}`;
		if (options?.initialCards && options.initialCards.length > 0) {
			const ts = yield* Clock.currentTimeMillis;
			yield* ledger.withTx((db) => {
				db.query(
					`INSERT INTO broker_catalogue_source (source_id, kind, revision, cards_json, updated_at)
					VALUES (?, 'builtin', ?, ?, ?)
					ON CONFLICT(source_id) DO UPDATE SET cards_json = excluded.cards_json, updated_at = excluded.updated_at`,
				).run(BP_BUILTIN_SOURCE_ID, initialRev, JSON.stringify(options.initialCards), ts);
			});
		}
		yield* snapshotCurrentRevision(initialRev);

		const currentRevision: CatalogueServicePort["currentRevision"] = () =>
			Ref.get(revNumRef).pipe(Effect.map((n) => `rev_${n}`));

		const replaceSource: CatalogueServicePort["replaceSource"] = (
			sourceId,
			kind,
			cards,
			sourceOptions,
		) =>
			Effect.gen(function* () {
				const ts = yield* Clock.currentTimeMillis;
				const threadOwner =
					sourceOptions?.scope === "thread" && sourceOptions.ownerThreadId !== undefined
						? sourceOptions.ownerThreadId
						: undefined;
				// invariant(03-host-broker §158): replace only the qualified catalogue source row, leaving all other sources untouched
				const { nextRevNum, nextRev, count } = yield* ledger.withTx((db) => {
					const row = db
						.query<{ value: string }, []>(
							"SELECT value FROM broker_meta WHERE key = 'catalogue_rev_num'",
						)
						.get();
					const current = row ? Number(row.value) : 1;
					const nextNum = (Number.isSafeInteger(current) && current >= 1 ? current : 1) + 1;
					const rev = `rev_${nextNum}`;
					const normalized = cards.map((card) => ({
						...card,
						source: { kind, id: sourceId, revision: rev },
						definitionDigest:
							card.definitionDigest ??
							(card.definition ? sha256Hex(canonicalJson(card.definition)) : undefined),
					}));
					db.query(
						`INSERT INTO broker_meta (key, value) VALUES ('catalogue_rev_num', ?)
						ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
					).run(String(nextNum));
					if (threadOwner !== undefined) {
						db.query(
							`INSERT INTO broker_meta (key, value) VALUES (?, ?)
							ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
						).run(`${SOURCE_OWNER_META_PREFIX}${sourceId}`, threadOwner);
					} else {
						db.query("DELETE FROM broker_meta WHERE key = ?").run(
							`${SOURCE_OWNER_META_PREFIX}${sourceId}`,
						);
					}
					db.query(
						`INSERT INTO broker_catalogue_source (source_id, kind, revision, cards_json, updated_at)
						VALUES (?, ?, ?, ?, ?)
						ON CONFLICT(source_id) DO UPDATE SET
							kind = excluded.kind,
							revision = excluded.revision,
							cards_json = excluded.cards_json,
							updated_at = excluded.updated_at`,
					).run(sourceId, kind, rev, JSON.stringify(normalized), ts);
					return { nextRevNum: nextNum, nextRev: rev, count: normalized.length };
				});
				yield* Ref.update(sourceOwnersRef, (m) => {
					const next = new Map(m);
					if (threadOwner !== undefined) {
						next.set(sourceId, threadOwner);
					} else {
						next.delete(sourceId);
					}
					return next;
				});
				sources.connected(sourceId);
				yield* Ref.set(revNumRef, nextRevNum);
				yield* snapshotCurrentRevision(nextRev);
				return { catalogueRev: nextRev, count };
			});

		const removeSource: CatalogueServicePort["removeSource"] = (sourceId) =>
			Effect.gen(function* () {
				const removed = yield* ledger.withTx((db) => {
					db.query("DELETE FROM broker_meta WHERE key = ?").run(
						`${SOURCE_OWNER_META_PREFIX}${sourceId}`,
					);
					const res = db
						.query("DELETE FROM broker_catalogue_source WHERE source_id = ?")
						.run(sourceId);
					return res.changes > 0;
				});
				yield* Ref.update(sourceOwnersRef, (m) => {
					if (!m.has(sourceId)) return m;
					const next = new Map(m);
					next.delete(sourceId);
					return next;
				});
				const catalogueRev =
					sources.removed(sourceId) || removed ? yield* bumpRevision() : yield* currentRevision();
				return { catalogueRev, removed };
			});

		const createView: CatalogueServicePort["createView"] = (params, callerThreadId) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const viewId = makeRecordId(
					"view",
					callerThreadId ?? "global",
					canonicalJson(params.spec),
					String(now),
				);
				yield* Ref.update(viewsRef, (m) => {
					const next = new Map(m);
					next.set(viewId, {
						viewId,
						spec: params.spec,
						...(callerThreadId !== undefined ? { ownerThreadId: callerThreadId } : {}),
						createdAt: now,
					});
					return next;
				});
				if (callerThreadId !== undefined) {
					yield* Ref.update(latestViewByThreadRef, (m) => {
						const next = new Map(m);
						next.set(callerThreadId, viewId);
						return next;
					});
				}
				return {
					viewId,
					catalogueRev: yield* currentRevision(),
				};
			});

		const requireView = (
			viewId: string,
			callerThreadId?: string,
		): Effect.Effect<StoredView, BrokerFault> =>
			Effect.gen(function* () {
				const view = (yield* Ref.get(viewsRef)).get(viewId);
				if (!view) {
					return yield* Effect.fail(brokerPreEffectFault("not_found", { viewId }));
				}
				if (
					view.ownerThreadId !== undefined &&
					callerThreadId !== undefined &&
					view.ownerThreadId !== callerThreadId
				) {
					return yield* Effect.fail(
						brokerPreEffectFault("denied", {
							viewId,
							reason: "view_owned_by_another_thread",
						}),
					);
				}
				return view;
			});

		const evaluateViewAccess: CatalogueServicePort["evaluateViewAccess"] = (input) =>
			Effect.gen(function* () {
				let view: StoredView | undefined;
				if (input.viewId !== undefined) {
					view = yield* requireView(input.viewId, input.threadId);
				} else if (input.threadId !== undefined) {
					const latestId = (yield* Ref.get(latestViewByThreadRef)).get(input.threadId);
					if (latestId !== undefined) {
						view = (yield* Ref.get(viewsRef)).get(latestId);
					}
				}
				if (!view) return undefined;
				const candidates = [
					input.cardId,
					input.name,
					`${input.sourceId}:${input.name}`,
					...(input.toolName !== undefined
						? [input.toolName, `${input.sourceId}:${input.toolName}`]
						: []),
					...(input.namespace !== undefined
						? [
								`ns:${input.namespace}`,
								input.namespace,
								`${input.namespace}:${input.name}`,
								...(input.toolName !== undefined
									? [
											`mcp:${input.namespace}/${input.toolName}`,
											`${input.namespace}/${input.toolName}`,
											`${input.namespace}:${input.toolName}`,
										]
									: []),
							]
						: []),
				];
				return evaluateViewRefusalCandidates(view.spec, candidates);
			});

		const search: CatalogueServicePort["search"] = (params, callerThreadId) =>
			Effect.gen(function* () {
				const view = yield* requireView(params.viewId, callerThreadId);
				const effectiveThreadId = callerThreadId ?? view.ownerThreadId;
				const sourceOwners = yield* Ref.get(sourceOwnersRef);
				const visible = (card: BpCapabilityCard) =>
					card.exposure !== "hidden" &&
					(!params.mcpOnly || card.source.kind === "mcp") &&
					isSourceVisibleToThread(card.source.id, sourceOwners, effectiveThreadId) &&
					!evaluateViewRefusal(view.spec, card);
				const catalogueRev = yield* currentRevision();
				const page = catalogueSearch.page(loadAllCardsSync(), params, catalogueRev, visible, view);
				const pending = sources.pending(
					(candidates) => !evaluateViewRefusalCandidates(view.spec, candidates),
				);
				return pending.length
					? { ...page, pending: [...new Set([...page.pending, ...pending])] }
					: page;
			});

		const cards: CatalogueServicePort["cards"] = (params, callerThreadId) =>
			Effect.gen(function* () {
				const view = yield* requireView(params.viewId, callerThreadId);
				const effectiveThreadId = callerThreadId ?? view.ownerThreadId;
				const sourceOwners = yield* Ref.get(sourceOwnersRef);
				const lookup = catalogueSearch.lookup(loadAllCardsSync(), (card) =>
					isSourceVisibleToThread(card.source.id, sourceOwners, effectiveThreadId),
				);
				const found: BpCapabilityCard[] = [];
				const missing: string[] = [];
				const reasons: Record<
					string,
					{ readonly setting: "ownerOff" | "rolePolicy.deny"; readonly pattern: string }
				> = {};

				const inspectTarget = (key: string, card: BpCapabilityCard | undefined) => {
					if (!card) {
						missing.push(key);
						return;
					}
					const refusal = evaluateViewRefusal(view.spec, card);
					if (refusal) {
						missing.push(key);
						reasons[key] = refusal;
						return;
					}
					found.push(card);
				};

				for (const id of params.ids ?? []) inspectTarget(id, lookup.id(id));
				for (const name of params.names ?? []) inspectTarget(name, lookup.name(name));

				return {
					cards: found,
					missing,
					...(Object.keys(reasons).length > 0 ? { reasons } : {}),
				};
			});

		const summary: CatalogueServicePort["summary"] = (params, callerThreadId) =>
			Effect.gen(function* () {
				const view = yield* requireView(params.viewId, callerThreadId);
				const effectiveThreadId = callerThreadId ?? view.ownerThreadId;
				const sourceOwners = yield* Ref.get(sourceOwnersRef);
				const all = loadAllCardsSync();
				const byNs = new Map<
					string,
					{
						kind: "builtin" | "mcp";
						summary: string;
						tools: string[];
						state: BpCapabilityCard["availability"];
					}
				>();
				const descriptionDigests: Record<string, string> = {};

				for (const card of all) {
					if (card.exposure === "hidden") continue;
					if (!isSourceVisibleToThread(card.source.id, sourceOwners, effectiveThreadId)) continue;
					if (evaluateViewRefusal(view.spec, card)) continue;
					if (card.description) {
						descriptionDigests[card.id] = sha256Hex(card.description);
					}
					const ns = card.namespace ?? card.source.id;
					const kind: "builtin" | "mcp" = card.source.kind === "mcp" ? "mcp" : "builtin";
					const existing = byNs.get(ns) ?? {
						kind,
						summary: card.summary,
						tools: [],
						state: card.availability,
					};
					existing.tools.push(card.name);
					byNs.set(ns, existing);
				}

				return {
					...(options?.hostSupports ? { hostSupports: [...options.hostSupports] } : {}),
					catalogueRev: yield* currentRevision(),
					descriptionDigests,
					namespaces: Array.from(byNs.entries()).map(([name, info]) => ({
						name,
						kind: info.kind,
						summary: info.summary,
						tools: info.tools,
						state: info.state,
					})),
					team: Boolean(view.spec.project),
				};
			});

		const changes: CatalogueServicePort["changes"] = (params, callerThreadId) =>
			Effect.gen(function* () {
				const view = yield* requireView(params.viewId, callerThreadId);
				const effectiveThreadId = callerThreadId ?? view.ownerThreadId;
				const sourceOwners = yield* Ref.get(sourceOwnersRef);
				const curRev = yield* currentRevision();
				const history = yield* Ref.get(historyRef);
				const prev = history.get(params.since);
				const cur = history.get(curRev);
				const visibleIn = (snap: RevisionSnapshot, cardId: string): boolean => {
					const src = snap.sourceByCardId.get(cardId);
					if (src === undefined) return true;
					return isSourceVisibleToThread(src, sourceOwners, effectiveThreadId);
				};
				if (!prev || !cur) {
					return {
						catalogueRev: curRev,
						added: cur ? [...cur.cardIds].filter((id) => visibleIn(cur, id)) : [],
						signedIn: [],
						removed: [],
					};
				}
				const added: string[] = [];
				const signedIn: string[] = [];
				const removed: string[] = [];
				for (const id of cur.cardIds) {
					if (!visibleIn(cur, id)) continue;
					if (!prev.cardIds.has(id)) added.push(id);
					else if (cur.availableIds.has(id) && !prev.availableIds.has(id)) signedIn.push(id);
				}
				for (const id of prev.cardIds) {
					if (!visibleIn(prev, id)) continue;
					if (!cur.cardIds.has(id)) removed.push(id);
				}
				return { catalogueRev: curRev, added, signedIn, removed };
			});

		const scopeRefFor = (
			scope: "thread" | "role" | "project" | "owner",
			threadId: string,
			extra?: { readonly project?: string; readonly role?: string },
		): string => {
			if (scope === "thread") return threadId;
			if (scope === "project") return extra?.project ?? "default";
			if (scope === "role") return extra?.role ?? "default";
			return "owner";
		};

		const skillsResolve: CatalogueServicePort["skillsResolve"] = (params) =>
			Effect.sync(() => {
				const bindings = ledger.db
					.query<
						{
							scope: string;
							scope_ref: string;
							name: string;
							rev: string;
						},
						[]
					>("SELECT scope, scope_ref, name, rev FROM broker_skill_binding")
					.all();

				const scopePriority: Record<string, number> = {
					thread: 4,
					role: 3,
					project: 2,
					owner: 1,
				};
				const chosen = new Map<string, { scope: string; rev: string; priority: number }>();
				for (const b of bindings) {
					const matches =
						(b.scope === "thread" && b.scope_ref === params.threadId) ||
						(b.scope === "project" && b.scope_ref === (params.scope.project ?? "default")) ||
						(b.scope === "role" && b.scope_ref === (params.scope.role ?? "default")) ||
						b.scope === "owner";
					if (!matches) continue;
					const prio = scopePriority[b.scope] ?? 0;
					const cur = chosen.get(b.name);
					if (!cur || prio > cur.priority) {
						chosen.set(b.name, { scope: b.scope, rev: b.rev, priority: prio });
					}
				}

				const pins = ledger.db
					.query<{ name: string; rev: string }, [string]>(
						"SELECT name, rev FROM broker_skill_pin WHERE thread_id = ?",
					)
					.all(params.threadId);
				for (const pin of pins)
					chosen.set(pin.name, {
						scope: chosen.get(pin.name)?.scope ?? "thread",
						rev: pin.rev,
						priority: Number.MAX_SAFE_INTEGER,
					});

				const skills: (typeof BpSkillsResolveResult.Type)["skills"][number][] = [];
				for (const [name, entry] of chosen) {
					const revRow = ledger.db
						.query<
							{
								rev: string;
								scope: string;
								origin: string;
								description: string;
								files_json: string;
								manifest_json: string;
								retired: number;
							},
							[string]
						>(
							"SELECT rev, scope, origin, description, files_json, manifest_json, retired FROM broker_skill_revision WHERE rev = ?",
						)
						.get(entry.rev);
					if (!revRow || revRow.retired === 1) continue;
					const files = JSON.parse(revRow.files_json) as Record<string, string>;
					const manifest = JSON.parse(revRow.manifest_json) as SkillManifest;
					skills.push({
						name,
						rev: revRow.rev,
						scope: entry.scope,
						origin: revRow.origin,
						description: revRow.description,
						files: Object.keys(files).length,
						...(manifest.source !== undefined ? { source: manifest.source } : {}),
						...(manifest.server !== undefined ? { server: manifest.server } : {}),
						...(manifest.tags !== undefined ? { tags: [...manifest.tags] } : {}),
						...(manifest.roles !== undefined ? { roles: [...manifest.roles] } : {}),
						...(manifest.tools !== undefined
							? {
									tools: manifest.tools.map((t) => ({
										name: t.name,
										description: t.description,
										parameters: t.parameters as Record<string, unknown>,
										script: t.script,
										...(t.engine !== undefined ? { engine: t.engine } : {}),
										...(t.output_schema !== undefined
											? { output_schema: t.output_schema as Record<string, unknown> }
											: {}),
									})),
								}
							: {}),
					});
				}
				return { skills };
			});

		const isRestrictedSkillDraft = (
			rev: string,
			row: {
				readonly scope: string;
				readonly origin: string;
				readonly author_thread_id: string | null;
			},
		): boolean => {
			if (row.scope === "thread") return true;
			if (row.origin === "agent" && row.author_thread_id !== null) {
				const publishedBinding = ledger.db
					.query<{ rev: string }, [string]>(
						"SELECT rev FROM broker_skill_binding WHERE rev = ? AND scope != 'thread' LIMIT 1",
					)
					.get(rev);
				return publishedBinding === null;
			}
			return false;
		};

		const skillsRead: CatalogueServicePort["skillsRead"] = (params, callerThreadId) =>
			Effect.gen(function* () {
				const row = ledger.db
					.query<
						{
							scope: string;
							origin: string;
							author_thread_id: string | null;
							files_json: string;
							manifest_json: string;
						},
						[string]
					>(
						"SELECT scope, origin, author_thread_id, files_json, manifest_json FROM broker_skill_revision WHERE rev = ?",
					)
					.get(params.rev);
				if (!row) {
					return yield* Effect.fail(brokerPreEffectFault("not_found", { rev: params.rev }));
				}
				if (isRestrictedSkillDraft(params.rev, row)) {
					if (callerThreadId === undefined || row.author_thread_id !== callerThreadId) {
						return yield* Effect.fail(
							brokerPreEffectFault(
								"denied",
								{ rev: params.rev, reason: "skill_draft_owned_by_another_thread" },
								"Skill draft is restricted to its authoring thread",
							),
						);
					}
				}
				const files = JSON.parse(row.files_json) as Record<string, string>;
				const manifest = JSON.parse(row.manifest_json) as SkillManifest;
				const content =
					params.file !== undefined ? files[params.file] : (files["SKILL.md"] ?? manifest.body);
				if (content === undefined) {
					return yield* Effect.fail(
						brokerPreEffectFault("not_found", { rev: params.rev, file: params.file }),
					);
				}
				if (params.load !== undefined && callerThreadId !== undefined) {
					const now = yield* Clock.currentTimeMillis;
					pinSkill(ledger.db, {
						threadId: callerThreadId,
						name: params.load.name,
						rev: params.rev,
						callId: params.load.callId,
						now,
					});
				}
				const offset = params.offset ?? 0;
				const chunk = content.slice(offset, offset + 32_768);
				const nextOffset =
					offset + chunk.length < content.length ? offset + chunk.length : undefined;
				return {
					text: chunk,
					...(nextOffset !== undefined ? { nextOffset } : {}),
					files: Object.keys(files).sort(),
				};
			});

		const skillsEnsure: CatalogueServicePort["skillsEnsure"] = (params, callerThreadId) =>
			Effect.sync(() => {
				const present: string[] = [];
				const missing: string[] = [];
				for (const rev of params.revs) {
					const row = ledger.db
						.query<
							{
								rev: string;
								scope: string;
								origin: string;
								author_thread_id: string | null;
							},
							[string]
						>(
							"SELECT rev, scope, origin, author_thread_id FROM broker_skill_revision WHERE rev = ?",
						)
						.get(rev);
					if (
						row &&
						(!isRestrictedSkillDraft(rev, row) ||
							(callerThreadId !== undefined && row.author_thread_id === callerThreadId))
					) {
						present.push(rev);
					} else {
						missing.push(rev);
					}
				}
				return { present, fetching: [], missing };
			});

		const skillsDraft: CatalogueServicePort["skillsDraft"] = (params, callerThreadId) =>
			Effect.gen(function* () {
				const effectiveThreadId = callerThreadId ?? params.threadId;
				let manifest: SkillManifest = {
					name: params.skill,
					description: "",
					body: "",
					files: {},
				};
				let retired = false;

				if (params.baseRev) {
					const baseRow = ledger.db
						.query<
							{
								manifest_json: string;
								files_json: string;
								scope: string;
								origin: string;
								author_thread_id: string | null;
							},
							[string]
						>(
							"SELECT manifest_json, files_json, scope, origin, author_thread_id FROM broker_skill_revision WHERE rev = ?",
						)
						.get(params.baseRev);
					if (!baseRow) {
						return yield* Effect.fail(
							brokerPreEffectFault("not_found", { baseRev: params.baseRev }),
						);
					}
					if (isRestrictedSkillDraft(params.baseRev, baseRow)) {
						if (baseRow.author_thread_id !== effectiveThreadId) {
							return yield* Effect.fail(
								brokerPreEffectFault(
									"denied",
									{
										baseRev: params.baseRev,
										reason: "draft_owned_by_another_thread",
									},
									"Skill draft is restricted to its authoring thread",
								),
							);
						}
					}
					const baseManifest = JSON.parse(baseRow.manifest_json) as SkillManifest;
					const baseFiles = JSON.parse(baseRow.files_json) as Record<string, string>;
					manifest = { ...baseManifest, files: { ...baseFiles } };
				}

				const files: Record<string, string> = { ...manifest.files };
				let description = manifest.description;
				let body = manifest.body;

				for (const op of params.ops) {
					if (op.op === "create") {
						description = op.description;
						body = op.body;
						files["SKILL.md"] = op.body;
					} else if (op.op === "patch") {
						body = `${body}\n${op.patch}`.trim();
						files["SKILL.md"] = body;
					} else if (op.op === "write_file") {
						files[op.path] = op.text;
					} else if (op.op === "remove_file") {
						delete files[op.path];
					} else if (op.op === "retire") {
						retired = true;
					}
				}

				const nextManifest: SkillManifest = {
					...manifest,
					name: params.skill,
					description,
					body,
					files,
				};
				const { rev, contentSha256 } = computeSkillRevision(nextManifest);
				const provenanceSig = signSkillProvenance(
					signingKey,
					rev,
					params.skill,
					params.scope,
					params.threadId,
					contentSha256,
				);
				const now = yield* Clock.currentTimeMillis;

				yield* ledger.withTx((db) => {
					db.query(
						`INSERT INTO broker_skill_revision (
							rev, name, scope, origin, author_thread_id, provenance_sig, description, content_sha256, files_json, manifest_json, retired, created_at
						) VALUES (?, ?, ?, 'agent', ?, ?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT(rev) DO NOTHING`,
					).run(
						rev,
						params.skill,
						params.scope,
						params.threadId,
						provenanceSig,
						description,
						contentSha256,
						JSON.stringify(files),
						JSON.stringify(nextManifest),
						retired ? 1 : 0,
						now,
					);

					if (params.scope === "thread") {
						const recordId = makeRecordId("skrec", params.threadId, params.callId, rev);
						db.query(
							`INSERT INTO broker_skill_binding (scope, scope_ref, name, rev, record_id, updated_at)
							VALUES ('thread', ?, ?, ?, ?, ?)
							ON CONFLICT(scope, scope_ref, name) DO UPDATE SET
								previous_rev = broker_skill_binding.rev,
								rev = excluded.rev,
								record_id = excluded.record_id,
								updated_at = excluded.updated_at`,
						).run(params.threadId, params.skill, rev, recordId, now);
						repinSkill(db, { ...params, name: params.skill, rev, now });
					}
				});

				return {
					draftRev: rev,
					appliedInThread: params.scope === "thread",
				};
			});

		const skillsSubmit: CatalogueServicePort["skillsSubmit"] = (params) =>
			Effect.gen(function* () {
				const row = ledger.db
					.query<
						{
							scope: string;
							name: string;
							author_thread_id: string | null;
							provenance_sig: string | null;
							content_sha256: string;
						},
						[string]
					>(
						"SELECT scope, name, author_thread_id, provenance_sig, content_sha256 FROM broker_skill_revision WHERE rev = ?",
					)
					.get(params.draftRev);
				if (!row || row.name !== params.skill) {
					return yield* Effect.fail(
						brokerPreEffectFault("not_found", { draftRev: params.draftRev, skill: params.skill }),
					);
				}
				// invariant(03-host-broker §158): only the drafting thread may submit a skill draft with valid signed provenance
				if (!row.author_thread_id || row.author_thread_id !== params.threadId) {
					return yield* Effect.fail(
						brokerPreEffectFault("denied", {
							draftRev: params.draftRev,
							reason: "draft_owned_by_another_thread",
						}),
					);
				}
				const expectedSig = signSkillProvenance(
					signingKey,
					params.draftRev,
					row.name,
					row.scope,
					row.author_thread_id,
					row.content_sha256,
				);
				if (
					!row.provenance_sig ||
					!constantTimeEqual(
						textEncoder.encode(expectedSig),
						textEncoder.encode(row.provenance_sig),
					)
				) {
					return yield* Effect.fail(
						brokerPreEffectFault("denied", {
							draftRev: params.draftRev,
							reason: "invalid_provenance",
						}),
					);
				}
				const scope = row.scope as "thread" | "role" | "project" | "owner";
				if (
					options?.authorizeSkillScope &&
					!(yield* options.authorizeSkillScope(scope, params.threadId))
				) {
					return yield* Effect.fail(
						brokerPreEffectFault("denied", {
							scope,
							reason: "scope_not_authorized",
						}),
					);
				}
				const now = yield* Clock.currentTimeMillis;
				const scopeRef = scopeRefFor(scope, params.threadId);
				const recordId = makeRecordId("skrec", params.threadId, params.callId, params.draftRev);

				yield* ledger.withTx((db) => {
					db.query(
						`INSERT INTO broker_skill_binding (scope, scope_ref, name, rev, record_id, updated_at)
						VALUES (?, ?, ?, ?, ?, ?)
						ON CONFLICT(scope, scope_ref, name) DO UPDATE SET
							previous_rev = broker_skill_binding.rev,
							rev = excluded.rev,
							record_id = excluded.record_id,
							updated_at = excluded.updated_at`,
					).run(scope, scopeRef, params.skill, params.draftRev, recordId, now);
					if (scope === "thread")
						repinSkill(db, { ...params, name: params.skill, rev: params.draftRev, now });
				});
				yield* bumpRevision();

				return {
					rev: params.draftRev,
					recordId,
					...(scope !== "thread"
						? { undoScope: scope, undoScopeRef: scopeRef, undoSource: params.skill }
						: {}),
				};
			});

		const skillsFind: CatalogueServicePort["skillsFind"] = (params) =>
			Ref.get(remoteSkillsRef).pipe(
				Effect.map((catalog) => {
					const q = params.query.trim().toLowerCase();
					const limit = params.limit ?? 10;
					const rows = Array.from(catalog.values())
						.filter(
							(item) =>
								!q ||
								item.name.toLowerCase().includes(q) ||
								item.description.toLowerCase().includes(q) ||
								item.source.toLowerCase().includes(q),
						)
						.slice(0, limit)
						.map((item) => ({
							name: item.name,
							source: item.source,
							description: item.description,
							...(item.installs !== undefined ? { installs: item.installs } : {}),
						}));
					return { rows };
				}),
			);

		const skillsInstall: CatalogueServicePort["skillsInstall"] = (params) =>
			Effect.gen(function* () {
				const remote = (yield* Ref.get(remoteSkillsRef)).get(params.source);
				if (!remote) {
					return yield* Effect.fail(brokerPreEffectFault("not_found", { source: params.source }));
				}
				const installedName = params.name ?? remote.name;
				const manifest: SkillManifest = {
					...remote.manifest,
					name: installedName,
					source: params.source,
				};
				const { rev, contentSha256 } = computeSkillRevision(manifest);
				const now = yield* Clock.currentTimeMillis;
				const scopeRef = scopeRefFor(params.scope, params.threadId);
				const recordId = makeRecordId("skinst", params.threadId, params.callId, rev);

				const replaced = yield* ledger.withTx((db) => {
					db.query(
						`INSERT INTO broker_skill_revision (
							rev, name, scope, origin, description, content_sha256, files_json, manifest_json, retired, created_at
						) VALUES (?, ?, ?, 'catalog', ?, ?, ?, ?, 0, ?)
						ON CONFLICT(rev) DO NOTHING`,
					).run(
						rev,
						installedName,
						params.scope,
						manifest.description,
						contentSha256,
						JSON.stringify(manifest.files),
						JSON.stringify(manifest),
						now,
					);

					const prev = db
						.query<{ rev: string }, [string, string, string]>(
							"SELECT rev FROM broker_skill_binding WHERE scope = ? AND scope_ref = ? AND name = ?",
						)
						.get(params.scope, scopeRef, installedName);

					db.query(
						`INSERT INTO broker_skill_binding (scope, scope_ref, name, rev, record_id, previous_rev, updated_at)
						VALUES (?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT(scope, scope_ref, name) DO UPDATE SET
							previous_rev = broker_skill_binding.rev,
							rev = excluded.rev,
							record_id = excluded.record_id,
							updated_at = excluded.updated_at`,
					).run(params.scope, scopeRef, installedName, rev, recordId, prev?.rev ?? null, now);

					return prev?.rev;
				});

				yield* bumpRevision();
				return {
					name: installedName,
					rev,
					recordId,
					...(replaced !== undefined ? { replaced } : {}),
					...(params.scope !== "thread"
						? { undoScope: params.scope, undoScopeRef: scopeRef, undoSource: params.source }
						: {}),
				};
			});

		const registerRemoteSkill: CatalogueServicePort["registerRemoteSkill"] = (item) =>
			Ref.update(remoteSkillsRef, (m) => {
				const next = new Map(m);
				next.set(item.source, item);
				return next;
			});

		const ownerSkillInstall: CatalogueServicePort["ownerSkillInstall"] = (source) =>
			Effect.gen(function* () {
				const remote = (yield* Ref.get(remoteSkillsRef)).get(source);
				if (!remote && !source.startsWith("/"))
					return yield* Effect.fail(
						brokerPreEffectFault(
							"not_found",
							{ source },
							`No skill catalogue lists '${source}', and it is not an absolute directory path.`,
						),
					);
				const { manifest, diagnostics } = yield* remote
					? Effect.succeed({ manifest: { ...remote.manifest, source }, diagnostics: [] })
					: options?.readOwnerSkill
						? options.readOwnerSkill(source)
						: Effect.fail(
								brokerPreEffectFault(
									"unavailable",
									{ reason: "skill_reader_missing" },
									"This broker cannot read skill directories.",
								),
							);
				const { rev, contentSha256 } = computeSkillRevision(manifest);
				const now = yield* Clock.currentTimeMillis;
				yield* ledger.withTx((db) => {
					db.query(
						`INSERT INTO broker_skill_revision (
							rev, name, scope, origin, description, content_sha256, files_json, manifest_json, retired, created_at
						) VALUES (?, ?, 'owner', 'owner', ?, ?, ?, ?, 0, ?)
						ON CONFLICT(rev) DO NOTHING`,
					).run(
						rev,
						manifest.name,
						manifest.description,
						contentSha256,
						JSON.stringify(manifest.files),
						JSON.stringify(manifest),
						now,
					);
				});
				return {
					name: manifest.name,
					rev,
					description: manifest.description,
					diagnostics: [...diagnostics],
				};
			});

		const ownerSkillBind: CatalogueServicePort["ownerSkillBind"] = (name, rev) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const known = yield* ledger.withTx((db) => {
					if (rev === null) {
						db.query(
							"DELETE FROM broker_skill_binding WHERE scope = 'owner' AND scope_ref = 'owner' AND name = ?",
						).run(name);
						return true;
					}
					if (
						!db
							.query<{ rev: string }, [string, string]>(
								"SELECT rev FROM broker_skill_revision WHERE rev = ? AND name = ?",
							)
							.get(rev, name)
					)
						return false;
					db.query(
						`INSERT INTO broker_skill_binding (scope, scope_ref, name, rev, record_id, previous_rev, updated_at)
						VALUES ('owner', 'owner', ?, ?, ?, NULL, ?)
						ON CONFLICT(scope, scope_ref, name) DO UPDATE SET
							previous_rev = broker_skill_binding.rev,
							rev = excluded.rev,
							record_id = excluded.record_id,
							updated_at = excluded.updated_at`,
					).run(name, rev, `owner:${rev}`, now);
					return true;
				});
				if (!known)
					return yield* Effect.fail(
						brokerPreEffectFault(
							"not_found",
							{ name, rev },
							`The broker holds no revision ${rev} of skill '${name}'.`,
						),
					);
				yield* bumpRevision();
			});

		const ownerSkillList: CatalogueServicePort["ownerSkillList"] = (params) =>
			Effect.map(Ref.get(remoteSkillsRef), (remote) => ({
				catalog: [...remote.values()]
					.filter((item) => {
						const q = params.query?.trim().toLowerCase() ?? "";
						return (
							!q ||
							item.name.toLowerCase().includes(q) ||
							item.description.toLowerCase().includes(q) ||
							item.source.toLowerCase().includes(q)
						);
					})
					.slice(0, params.limit ?? 20)
					.map((item) => ({
						name: item.name,
						source: item.source,
						description: item.description,
						...(item.installs !== undefined ? { installs: item.installs } : {}),
					})),
				skills: ledger.db
					.query<
						{
							name: string;
							rev: string;
							origin: string;
							description: string;
							manifest_json: string;
						},
						[]
					>(
						`SELECT b.name AS name, b.rev AS rev, r.origin AS origin, r.description AS description, r.manifest_json AS manifest_json
						FROM broker_skill_binding b JOIN broker_skill_revision r ON r.rev = b.rev
						WHERE b.scope = 'owner' AND b.scope_ref = 'owner' AND r.retired = 0 ORDER BY b.name`,
					)
					.all()
					.map((row) => {
						const source = (JSON.parse(row.manifest_json) as { source?: unknown }).source;
						return {
							name: row.name,
							rev: row.rev,
							origin: row.origin,
							description: row.description,
							...(typeof source === "string" ? { source } : {}),
						};
					}),
			}));

		const seedBundledSkills: CatalogueServicePort["seedBundledSkills"] = (manifests) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const changed = yield* ledger.withTx((db) => {
					let count = 0;
					for (const manifest of manifests) {
						const { rev, contentSha256 } = computeSkillRevision(manifest);
						db.query(
							`INSERT INTO broker_skill_revision (
								rev, name, scope, origin, description, content_sha256, files_json, manifest_json, retired, created_at
							) VALUES (?, ?, 'owner', 'bundled', ?, ?, ?, ?, 0, ?)
							ON CONFLICT(rev) DO NOTHING`,
						).run(
							rev,
							manifest.name,
							manifest.description,
							contentSha256,
							JSON.stringify(manifest.files),
							JSON.stringify(manifest),
							now,
						);
						const bound = db
							.query<{ rev: string; origin: string | null }, [string]>(
								`SELECT b.rev AS rev, r.origin AS origin FROM broker_skill_binding b
								LEFT JOIN broker_skill_revision r ON r.rev = b.rev
								WHERE b.scope = 'owner' AND b.scope_ref = 'owner' AND b.name = ?`,
							)
							.get(manifest.name);
						if (bound && (bound.rev === rev || bound.origin !== "bundled")) continue;
						db.query(
							`INSERT INTO broker_skill_binding (scope, scope_ref, name, rev, record_id, previous_rev, updated_at)
							VALUES ('owner', 'owner', ?, ?, ?, ?, ?)
							ON CONFLICT(scope, scope_ref, name) DO UPDATE SET
								previous_rev = broker_skill_binding.rev,
								rev = excluded.rev,
								record_id = excluded.record_id,
								updated_at = excluded.updated_at`,
						).run(manifest.name, rev, `bundled:${rev}`, bound?.rev ?? null, now);
						count++;
					}
					return count;
				});
				if (changed > 0) yield* bumpRevision();
				return { changed };
			});

		const getAllCards: CatalogueServicePort["getAllCards"] = () =>
			Effect.sync(() => loadAllCardsSync());

		return {
			currentRevision,
			replaceSource,
			removeSource,
			createView,
			search,
			cards,
			summary,
			changes,
			evaluateViewAccess,
			skillsResolve,
			skillsRead,
			skillsEnsure,
			skillsDraft,
			skillsSubmit,
			skillsFind,
			skillsInstall,
			skillsUnpin: makeSkillsUnpin(ledger),
			registerRemoteSkill,
			ownerSkillInstall,
			ownerSkillBind,
			ownerSkillList,
			seedBundledSkills,
			getAllCards,
		} satisfies CatalogueServicePort;
	});
}
