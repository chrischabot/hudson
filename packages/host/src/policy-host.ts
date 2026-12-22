import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { applyAccessChange } from "@hudson/policy/access";
import {
	collectStoppedEffects,
	type HaltChange,
	type HaltCommand,
	type HaltPlan,
	type HaltPrincipal,
	type HaltTarget,
	makeHaltDeliverer,
	type StopAuditRecord,
} from "@hudson/policy/halt";
import {
	compileAccessContractProfile,
	defaultProtectedRoots,
	PROTECTED_HOME_RELATIVE_PATHS,
} from "@hudson/policy/profiles";
import { makePolicyService, type PolicyServiceApi } from "@hudson/policy/service";
import type {
	AccessContract,
	AccessLevel,
	AccessSetting,
	ActionRecord,
	CompiledProfile,
} from "@hudson/policy/types";
import { getAuthoredRole } from "@hudson/project/roles";
import { canonicalJson } from "@hudson/protocol/canonical";
import { ThreadId } from "@hudson/protocol/ids";
import type { AuditDraft, AuditGuardAnswer } from "@hudson/telemetry/audit";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { RunAdmissionService } from "./admission.ts";
import { asRecord, mapStoreErr } from "./call-support.ts";
import { HostCallError } from "./errors.ts";
import type { HostIdentityRecord } from "./identity.ts";
import { type HostLayout, helperSocketPath } from "./layout.ts";
import {
	ACCESS_KEY,
	type AccessScope,
	accessContract,
	EMPTY_ACCESS,
	type RunBinding,
	type StoredAccess,
	type StoredAccessEntry,
	scopeSlot,
	type ThreadFacts,
	threadSetting,
} from "./policy-access.ts";
import type { RpConnectionContext, RunnerSupervisorService } from "./runners.ts";
import type { ChannelPublisherService } from "./session.ts";
import { hostStillHalted } from "./ssp/account-halt.ts";
import type { HostStoreWorkerService } from "./store.ts";
import type { HostTelemetry } from "./telemetry.ts";

export { StandingMemoryCache } from "@hudson/project/memory";
export type { AccessScope } from "./policy-access.ts";

interface HostPolicyDeps {
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly store: HostStoreWorkerService;
	readonly admission: RunAdmissionService;
	readonly runners: RunnerSupervisorService;
	readonly publisher: ChannelPublisherService;
	readonly connection: (thread: string) => RpConnectionContext | undefined;
	readonly triggerDeliveryWake: () => void;
	readonly telemetry: Pick<HostTelemetry, "auditQueue">;
}

const PASSED_CODES = new Set(["invalid", "busy", "aborted", "not_authorised"] as const);
const policyFailure = (error: { readonly message: string; readonly code?: string }) =>
	new HostCallError({
		code:
			error.code === "owner_only"
				? "forbidden"
				: PASSED_CODES.has(error.code as never)
					? (error.code as "invalid")
					: "unavailable",
		message: error.message,
	});

interface HireNoticeRef {
	readonly projectId: string;
	readonly staffId: string;
	readonly noticeId: string;
}

const hireNoticeKey = (ref: HireNoticeRef) =>
	`policy.hire_notice:${ref.projectId}:${ref.staffId}:${ref.noticeId}`;

export const recordHireNotice = (
	store: HostStoreWorkerService,
	hire: HireNoticeRef & { readonly roleId: string },
) => {
	const requests = (getAuthoredRole(hire.roleId)?.preauth ?? []).map(({ why, ...terms }) => ({
		...terms,
		statement: why,
	}));
	return requests.length === 0
		? Effect.void
		: store
				.setKv(hireNoticeKey(hire), {
					source: {
						kind: "hire_notice",
						projectId: hire.projectId,
						staffId: hire.staffId,
						noticeId: hire.noticeId,
					},
					scope: { kind: "role", project: hire.projectId, role: hire.roleId },
					requests,
				})
				.pipe(Effect.mapError(mapStoreErr));
};

export const makeHostPolicy = (deps: HostPolicyDeps) =>
	Effect.gen(function* () {
		const { identity, layout, store } = deps;
		const watched = new Set<string>();
		let memberHosts: readonly string[] = [];
		const fail = Effect.mapError(policyFailure);

		const threadFacts = (thread: string) =>
			store
				.read((tx) =>
					tx.get<ThreadFacts>(
						"SELECT thread_id, project_id, staff_id, role, directory_path FROM threads WHERE thread_id = ?",
						thread,
					),
				)
				.pipe(
					Effect.mapError(mapStoreErr),
					Effect.flatMap((row) =>
						row
							? Effect.succeed(row)
							: Effect.fail(
									new HostCallError({ code: "unknown_thread", message: "Unknown thread." }),
								),
					),
				);

		const readAccess = store.getKv(ACCESS_KEY).pipe(
			Effect.mapError(mapStoreErr),
			Effect.map((value): StoredAccess => ({ ...EMPTY_ACCESS, ...asRecord(value) })),
		);

		const compileProfile = (facts: ThreadFacts, contract: AccessContract) =>
			Effect.gen(function* () {
				const revisions = yield* store
					.read((tx) =>
						tx.all<{ readonly config_json: string }>(
							"SELECT config_json FROM capability_records WHERE type = 'skill' AND enabled = 1",
						),
					)
					.pipe(
						Effect.map((rows) => {
							const out: string[] = [];
							for (const row of rows) {
								try {
									const p = asRecord(JSON.parse(row.config_json));
									const c = p.revision ?? p.rev ?? p.sha256 ?? p.pinnedRevision;
									if (typeof c === "string" && /^[0-9a-f]{64}$/u.test(c)) out.push(c);
								} catch {}
							}
							return [...new Set(out)].sort();
						}),
						Effect.orElseSucceed((): readonly string[] => []),
					);
				return yield* Effect.tryPromise({
					try: async (signal): Promise<CompiledProfile | null> => {
						const workspace = join(facts.directory_path, "workspace");
						const temporary = join(facts.directory_path, "tmp");
						await Promise.all(
							[workspace, temporary, layout.skillsDir].map((d) =>
								mkdir(d, { recursive: true, mode: 0o700 }),
							),
						);
						const home = homedir();
						const [actualCanon, expectedCanon] = await Promise.all(
							[facts.directory_path, join(layout.threadsDir, facts.thread_id)].map((d) =>
								realpath(resolve(d)).catch(() => resolve(d)),
							),
						);
						const pick = (keys: string) =>
							keys.split(",").map((k) => layout[k as keyof HostLayout]);
						const writeClosed =
							Schema.is(ThreadId)(facts.thread_id) && actualCanon === expectedCanon
								? {
										channelHomes: [layout.home],
										activeHome: layout.home,
										threadId: facts.thread_id,
										servicePaths: pick(
											"hostDb,daemonLock,daemonJson,blobsDir,quarantineDir,trashDir,movesDir,configDir,releasesDir,serviceJson,identityJson,logsDir,skillsDir,exportsDir",
										),
										socketDirectories: [
											...pick("daemonSock,ownerSock,runnerSock,brokerSock"),
											helperSocketPath(layout.runnerSock, facts.thread_id),
										],
									}
								: undefined;
						return compileAccessContractProfile(
							contract,
							{
								workspace,
								temporary,
								caches: [],
								credentialPaths: PROTECTED_HOME_RELATIVE_PATHS.map((path) => join(home, path)),
								protectedWritePaths: defaultProtectedRoots(home, [workspace]),
								...(writeClosed ? { writeClosed } : {}),
								skills: { directory: layout.skillsDir, revisions },
							},
							signal,
						);
					},
					catch: (error) =>
						new HostCallError({
							code: "unavailable",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
			});

		const snapshotFor = (thread: string, run?: RunBinding) =>
			Effect.gen(function* () {
				watched.add(thread);
				const facts = yield* threadFacts(thread);
				const access = yield* readAccess;
				const contract = accessContract(identity.hostId, facts, access, run);
				const sandbox = yield* compileProfile(facts, contract);
				const host = service.preflight.currentSync();
				return {
					hasRunOverrides: Object.keys(access.threads[facts.thread_id]?.runs ?? {}).length > 0,
					rev: host.rev + access.rev,
					agent: {
						id: facts.staff_id ?? thread,
						kind: facts.staff_id ? ("staff" as const) : ("thread" as const),
						thread: facts.thread_id,
						...(facts.project_id ? { project: facts.project_id } : {}),
						role: facts.role,
					},
					rules: host.rules,
					preauths: host.preauths,
					guard: {
						thresholds: host.guard.thresholds,
						lexicon: host.guard.lexicon,
						ownerAddresses: host.guard.ownerAddresses,
						localGroups: host.guard.localGroups,
					},
					access: {
						setting: contract.setting,
						selfChange: contract.selfChange,
						absent: contract.absent,
					},
					sandbox,
					attached: false,
					...(host.accountHalt ? { accountHalt: host.accountHalt } : {}),
					...(host.organisationLimits ? { organisationLimits: host.organisationLimits } : {}),
				};
			});

		const notifyChanged = (threads: Iterable<string>, rev: number) =>
			Effect.forEach(
				[...threads],
				(thread) =>
					Effect.suspend(() => {
						const conn = deps.connection(thread);
						return conn ? conn.notify("policy.snapshot.changed", { rev }) : Effect.void;
					}).pipe(Effect.ignore),
				{ discard: true },
			);

		const writeSuspension = (
			scope: string,
			target: string,
			reason: string,
			set: boolean,
			requestId: string,
		) =>
			store
				.write((tx, nowMs) => {
					if (set)
						tx.run(
							`INSERT INTO suspensions(scope, target, reason, detail_json, revision, created_ms, updated_ms)
							 VALUES(?, ?, ?, ?, 1, ?, ?)
							 ON CONFLICT(scope, target, reason) DO UPDATE SET
							   detail_json = excluded.detail_json, revision = suspensions.revision + 1, updated_ms = excluded.updated_ms`,
							scope,
							target,
							reason,
							canonicalJson({ requestId }),
							nowMs,
							nowMs,
						);
					else
						tx.run(
							"DELETE FROM suspensions WHERE scope = ? AND target = ? AND reason IN ('user', 'host_paused')",
							scope,
							target,
						);
				})
				.pipe(Effect.mapError(mapStoreErr));

		const live = (thread: string) =>
			deps.connection(thread)
				? Effect.succeed(true)
				: store
						.read((tx) =>
							tx.get(
								"SELECT 1 FROM runners WHERE thread_id = ? AND state IN ('spawning', 'connected', 'detached')",
								thread,
							),
						)
						.pipe(
							Effect.map((row) => row !== undefined && row !== null),
							Effect.orElseSucceed(() => false),
						);

		const latestRun = (thread: string) =>
			Effect.suspend(() => service.listActivity(thread)).pipe(
				Effect.map((records) =>
					records.reduce<string | undefined>(
						(latest, record) =>
							record.run !== undefined &&
							(latest === undefined || Number(record.run) > Number(latest))
								? record.run
								: latest,
						undefined,
					),
				),
				Effect.orElseSucceed(() => undefined),
			);

		const descendants = (thread: string) =>
			store
				.read((tx) =>
					tx.all<{ readonly thread_id: string }>(
						`WITH RECURSIVE tree(id) AS (
						   SELECT thread_id FROM host_spawn_reservations WHERE json_extract(request_json, '$.parentThreadId') = ?
						   UNION SELECT r.thread_id FROM host_spawn_reservations r JOIN tree ON json_extract(r.request_json, '$.parentThreadId') = tree.id
						 ) SELECT id AS thread_id FROM tree`,
						thread,
					),
				)
				.pipe(Effect.map((rows) => rows.map((row) => row.thread_id)));

		const plan = (target: HaltTarget): Effect.Effect<HaltPlan, never> =>
			Effect.gen(function* () {
				if (target.scope === "host") return { members: [] };
				const roots =
					target.scope === "thread"
						? [target.target]
						: yield* store
								.read((tx) =>
									tx.all<{ readonly thread_id: string }>(
										"SELECT thread_id FROM threads WHERE staff_id = ?",
										target.target,
									),
								)
								.pipe(Effect.map((rows) => rows.map((row) => row.thread_id)));
				const runOf = (thread: string) =>
					live(thread).pipe(
						Effect.flatMap((running) =>
							running
								? latestRun(thread).pipe(Effect.map((run) => run ?? "current"))
								: Effect.succeed(undefined),
						),
					);
				const members = [];
				for (const root of roots) {
					for (const child of yield* descendants(root)) {
						const runId = yield* runOf(child);
						members.push({
							scope: "thread" as const,
							target: child,
							...(runId !== undefined ? { runId } : {}),
						});
					}
					if (target.scope === "agent") {
						const runId = yield* runOf(root);
						members.push({
							scope: "thread" as const,
							target: root,
							...(runId !== undefined ? { runId } : {}),
						});
					}
				}
				const runId = target.scope === "thread" ? yield* runOf(target.target) : undefined;
				return { ...(runId !== undefined ? { runId } : {}), members };
			}).pipe(Effect.orElseSucceed(() => ({ members: [] })));

		const abortRun = (change: HaltChange) =>
			Effect.gen(function* () {
				if (change.scope !== "thread" || !(yield* live(change.target))) return Option.none();
				const sender = { type: "device", id: change.actor.id };
				return Option.some({
					task: change.runId ?? "current",
					parked: [],
					commands: [],
					abortTask: () =>
						Effect.suspend(() => {
							const conn = deps.connection(change.target);
							return conn
								? conn.call("thread.deliver", {
										deliveries: [
											{
												requestId: `stop:${change.target}:${change.runId ?? "current"}`,
												sender,
												kind: "abort",
												payload: { by: sender, queue: "keep" },
											},
										],
									})
								: Effect.fail(
										new HostCallError({
											code: "unavailable",
											message: "The runner is reconnecting.",
										}),
									);
						}),
				});
			});

		const service: PolicyServiceApi = yield* Effect.acquireRelease(
			makePolicyService({
				dbPath: join(layout.home, "policy.sqlite"),
				localHost: identity.hostId,
				enrolledHosts: () => memberHosts,
				haltConfig: {
					plan,
					deliver: makeHaltDeliverer({
						run: abortRun,
						suspension: (scope, target, reason, set, requestId) =>
							Effect.gen(function* () {
								if (scope === "host" && set) deps.admission.setDraining(true);
								yield* writeSuspension(
									scope === "parked" ? "thread" : scope,
									scope === "host" ? "*" : target,
									reason,
									set,
									requestId,
								);
								if (scope === "host" && !set) {
									const held = yield* hostStillHalted(store);
									deps.admission.setDraining(held);
									if (!held) yield* deps.runners.readmitAfterHalt();
								}
								if (!set) deps.triggerDeliveryWake();
							}),
						haltHost: () => deps.runners.stopAllForShutdown(),
					}),
				},
			}),
			(policy) => policy.dispose,
		).pipe(fail);

		yield* Stream.fromPubSub(service.revisionPubSub).pipe(
			Stream.runForEach((event) => notifyChanged(watched, event.rev)),
			Effect.forkScoped,
		);
		yield* service.halt
			.recoverDeliveries()
			.pipe(Effect.ignore, Effect.repeat(Schedule.spaced("2 seconds")), Effect.forkScoped);

		const changeAccess = (
			scope: AccessScope,
			edit: (entry: StoredAccessEntry) => StoredAccessEntry,
		) =>
			Effect.gen(function* () {
				const access = yield* readAccess;
				const [key, id] = scopeSlot(scope);
				const next: StoredAccess = {
					...access,
					rev: access.rev + 1,
					[key]: { ...access[key], [id]: edit(access[key][id] ?? {}) },
				};
				yield* store.setKv(ACCESS_KEY, next).pipe(Effect.mapError(mapStoreErr));
				const host = service.preflight.currentSync();
				yield* notifyChanged(
					scope.kind === "thread" ? [scope.thread].filter((t) => watched.has(t)) : watched,
					host.rev + next.rev,
				);
				return next;
			});

		const accessView = (scope: AccessScope) =>
			Effect.gen(function* () {
				const access = yield* readAccess;
				if (scope.kind === "thread") {
					const contract = accessContract(
						identity.hostId,
						yield* threadFacts(scope.thread),
						access,
					);
					return {
						setting: contract.setting,
						...(contract.absent.length > 0 ? { absent: contract.absent } : {}),
						selfChange: contract.selfChange,
					};
				}
				const [key, id] = scopeSlot(scope);
				const entry = access[key][id];
				const level: AccessLevel = entry?.setting?.level ?? "workspace";
				return {
					setting: entry?.setting ?? { level },
					selfChange: entry?.selfChange ?? "allow",
					default: level,
				};
			});

		const agentAccess = (params: {
			readonly thread: string;
			readonly scope: "thread" | "run" | "command";
			readonly setting?: AccessSetting;
			readonly proposal?: {
				readonly level?: AccessLevel;
				readonly profile?: string;
				readonly add?: AccessSetting["add"];
			};
			readonly conversationId?: number;
			readonly runStart?: number;
			readonly commandDigest?: string;
			readonly commandRevision?: number;
		}) =>
			Effect.gen(function* () {
				const facts = yield* threadFacts(params.thread);
				const access = yield* readAccess;
				const outcome = applyAccessChange(
					accessContract(
						identity.hostId,
						facts,
						access,
						params.scope === "thread" ? undefined : params,
					),
					{
						scope: params.scope,
						caller: "agent",
						setting: params.setting,
						proposal: params.proposal,
						conversationId: params.conversationId,
						runStart: params.runStart,
						commandDigest: params.commandDigest,
						commandRevision: params.commandRevision,
						available: [],
					},
				);
				if (!outcome.applied) return outcome;
				const sandbox = yield* compileProfile(facts, outcome.contract);
				if (
					params.scope === "run" &&
					(params.conversationId === undefined || params.runStart === undefined)
				)
					return yield* new HostCallError({
						code: "invalid",
						message: "A run access change requires the active run.",
					});
				if (params.scope !== "command")
					yield* changeAccess({ kind: "thread", thread: params.thread }, (entry) =>
						threadSetting(
							entry,
							outcome.contract.setting,
							params.scope === "run" ? params : undefined,
						),
					);
				return { ...outcome, sandbox };
			});

		const toAuditRecord = (record: ActionRecord, seq: number, thread: string): StopAuditRecord => ({
			seq,
			thread,
			...(record.conversation !== undefined ? { conversation: record.conversation } : {}),
			...(record.run !== undefined ? { run: record.run } : {}),
			entry: record.entry,
			kind: "action",
			outcome: record.outcome,
			...(record.effectKey !== undefined ? { effectKey: record.effectKey } : {}),
			action: {
				...(record.class !== undefined ? { class: record.class } : {}),
				...(record.descriptor !== undefined ? { reversible: record.descriptor.reversible } : {}),
				tool: record.tool,
				preview: record.preview.title,
			},
		});

		const stoppedEffects = (thread: string, run: string) =>
			Effect.gen(function* () {
				const records = yield* service.listActivity(thread).pipe(fail);
				return yield* collectStoppedEffects({
					thread,
					run,
					records: records.map((record, index) => toAuditRecord(record, index + 1, thread)),
					resolveSettlement: (owner, effectKey) =>
						service.spend.readSettlement(owner, effectKey).pipe(
							Effect.map(
								Option.map((receipt) => ({
									state: receipt.state === "abandoned" ? ("unknown" as const) : receipt.state,
								})),
							),
							Effect.orElseSucceed(() => Option.none()),
						),
					lookupUndo: (row) =>
						Effect.succeed(
							row.effectKey !== undefined &&
								row.entry !== undefined &&
								row.action?.reversible !== undefined &&
								row.action.reversible !== "no"
								? Option.some({ label: `Undo ${row.action.tool}`, recordId: row.entry })
								: Option.none(),
						),
				}).pipe(fail);
			});

		const audit = (requestId: string, record: Omit<AuditDraft, "at">) =>
			Clock.currentTimeMillis.pipe(
				Effect.flatMap((nowMs) => {
					deps.telemetry.auditQueue.offer([
						{ requestId, record: { ...record, at: new Date(nowMs).toISOString() } },
					]);
					return deps.telemetry.auditQueue.flush();
				}),
				Effect.ignore,
			);

		const auditActions = (thread: string, records: readonly ActionRecord[]) =>
			Effect.forEach(
				records,
				(record) =>
					audit(`policy.action:${thread}:${record.argsDigest}`, {
						kind: "action",
						thread,
						...(record.conversation !== undefined ? { conversation: record.conversation } : {}),
						...(record.run !== undefined ? { run: record.run } : {}),
						entry: record.entry,
						...(record.effectKey !== undefined ? { effectKey: record.effectKey } : {}),
						outcome: record.outcome as never,
						...(record.matches?.[0] !== undefined ? { guard: { pattern: record.matches[0] } } : {}),
						action: {
							tool: record.tool,
							...(record.class !== undefined ? { class: record.class } : {}),
							...(record.descriptor !== undefined
								? { reversible: record.descriptor.reversible }
								: {}),
							argsDigest: record.argsDigest,
							preview: record.preview.title,
						},
					}),
				{ discard: true },
			);

		const confirmCard = (interaction: unknown) => {
			const card = asRecord(interaction);
			const payload = asRecord(card.payload);
			return payload.kind === "policy.confirm" && typeof card.id === "string"
				? { id: card.id, payload }
				: undefined;
		};

		const auditHold = (thread: string, interaction: unknown) => {
			const card = confirmCard(interaction);
			if (card === undefined) return Effect.void;
			const patterns = Array.isArray(card.payload.patterns) ? card.payload.patterns : [];
			return audit(`policy.hold:${card.id}`, {
				kind: "guard",
				thread,
				entry: card.id,
				outcome: "asked",
				reason: String(card.payload.reason ?? ""),
				guard: { pattern: String(patterns[0] ?? card.payload.tool), path: "confirm" },
				action: {
					tool: String(card.payload.tool),
					argsDigest: card.id,
					preview: String(card.payload.title ?? card.payload.tool),
				},
			});
		};

		const auditAnswer = (
			thread: string,
			interaction: unknown,
			approved: boolean,
			by: string,
			nowMs: number,
		) => {
			const card = confirmCard(interaction);
			if (card === undefined) return Effect.void;
			const source = card.payload.source as AuditGuardAnswer["source"] | undefined;
			return audit(`policy.answer:${card.id}`, {
				kind: "approval",
				thread,
				entry: card.id,
				outcome: approved ? "approved" : "declined",
				by: { kind: "owner_device", id: by },
				guardAnswer: {
					interaction: card.id,
					answer: approved ? "allow" : "deny",
					source: source ?? "unjudged",
					by,
					via: "device",
					at: nowMs,
				},
			});
		};

		const applyControl = (command: HaltCommand, requestId: string, principal: HaltPrincipal) =>
			service.applyHalt(command, requestId, principal).pipe(
				fail,
				Effect.tap((receipt) =>
					receipt.applied
						? audit(`policy.halt:${requestId}`, {
								kind: command.kind === "resume" ? "resume" : "halt",
								...(command.kind === "stop"
									? { thread: command.thread }
									: command.target.scope === "thread"
										? { thread: command.target.target }
										: {}),
								reason:
									command.kind === "stop"
										? "stop"
										: `${command.kind} ${command.target.scope} ${command.target.target}`,
								by: {
									kind: principal.kind === "manager" ? "agent" : principal.kind,
									id: principal.id,
								},
								outcome: "done",
							})
						: Effect.void,
				),
			);

		const stop = (thread: string, requestId: string, principal: HaltPrincipal) =>
			Effect.gen(function* () {
				yield* threadFacts(thread);
				const runId = (yield* plan({ scope: "thread", target: thread })).runId;
				const receipt = yield* applyControl({ kind: "stop", thread }, requestId, principal);
				const effects = runId !== undefined ? yield* stoppedEffects(thread, runId) : [];
				return {
					applied: receipt.applied,
					rev: receipt.rev,
					...(runId !== undefined ? { runId } : {}),
					effects,
				};
			});

		const undo = (
			params: { readonly threadId: string; readonly runId: string; readonly recordId: string },
			requestId: string,
			principal: HaltPrincipal,
			admitUndo: (
				binding: { readonly entry: string; readonly effectKey: string },
				dispatchId: string,
			) => Effect.Effect<void, unknown>,
		) =>
			Effect.gen(function* () {
				const effects = yield* stoppedEffects(params.threadId, params.runId);
				return yield* service.halt
					.undoStoppedEffect({
						...params,
						requestId,
						principal,
						effects,
						dispatch: admitUndo,
					})
					.pipe(fail);
			});

		const hireNotice = (ref: HireNoticeRef) =>
			store.getKv(hireNoticeKey(ref)).pipe(Effect.mapError(mapStoreErr));

		const setMemberHosts = (hostIds: readonly string[]) =>
			Effect.sync(() => {
				memberHosts = hostIds;
			});

		return {
			service,
			setMemberHosts,
			hireNotice,
			snapshotFor,
			readAccess,
			changeAccess,
			accessView,
			agentAccess,
			applyControl,
			auditActions,
			auditHold,
			auditAnswer,
			stop,
			undo,
			threadFacts,
			fail,
		};
	});

export type HostPolicy = Effect.Success<ReturnType<typeof makeHostPolicy>>;
