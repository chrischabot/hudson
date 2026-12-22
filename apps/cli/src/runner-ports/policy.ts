import type { ToolPortHandler } from "@hudson/agent/tools";
import { ToolExecutionError } from "@hudson/agent/types";
import { makePolicyEffectService, type PolicyEffectService } from "@hudson/policy/effect";
import type { GuardJudgeService } from "@hudson/policy/guard";
import type { SandboxRuntimeSessionService } from "@hudson/policy/sandbox-apply";
import type { PolicySnapshot } from "@hudson/policy/snapshot";
import type {
	ActionDescriptor,
	GuardPattern,
	PolicySnapshotData,
	ShellEnvironment,
} from "@hudson/policy/types";
import { canonicalJson } from "@hudson/protocol/canonical";
import { resolutionApproves } from "@hudson/protocol/shapes";
import type { CommandJournalServiceContract } from "@hudson/runner/commands";
import type { RpReply } from "@hudson/runner/rp";
import type {
	HookAfterToolInput,
	HookBeforeToolInput,
	HookBeforeToolVerdict,
	RunnerHooks,
} from "@hudson/runner/types";
import type { ThreadJournalService, ThreadReadTx, ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { makeGuardContext, parsed, record } from "./guard-context.ts";
import { interactionIdFor, sha256 } from "./policy-ids.ts";
import {
	citedEntry,
	makeSettingsPort,
	ownerDirective,
	preauthProposal,
	type SettingsCall,
	settingsCall,
	settingTarget,
} from "./policy-settings.ts";
import { toolShellCommand } from "./workspace-setup.ts";

interface RunnerPolicyInput {
	readonly threadId: string;
	readonly workspace: string;
	readonly home: string;
	readonly hudsonHome: string;
	readonly temp?: string;
	readonly caches?: readonly string[];
	readonly sandboxSession?: SandboxRuntimeSessionService;
	readonly connected: () => boolean;
	readonly ask: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<Option.Option<unknown>>;
	readonly notify: (method: string, params: Record<string, unknown>) => Effect.Effect<void>;
	readonly runOf: (taskId: number) => Effect.Effect<number | undefined>;
	readonly journal: ThreadJournalService;
}

const OS_PROBE_CACHE_MS = 30_000;

interface PolicyNote {
	readonly outcome: "done" | "never" | "held" | "denied_by_rule";
	readonly patterns: readonly string[];
	readonly preview: string;
	readonly interaction?: string;
}

const SETTINGS_DESCRIPTORS: Readonly<
	Record<
		string,
		Pick<ActionDescriptor, "class" | "audience" | "reversible" | "principal" | "route">
	>
> = {
	rules_set: { class: "F", audience: "self", reversible: "yes", principal: "owner", route: null },
	access_set: { class: "B", audience: "self", reversible: "yes", principal: "owner", route: null },
};

const turnOf = (tx: ThreadReadTx, task: ThreadTaskRow) => {
	let current = task;
	while (current.owner_task_id !== null) {
		const parent = tx.getTask(current.owner_task_id);
		if (parent === undefined || parent.conversation_id !== task.conversation_id) return undefined;
		current = parent;
	}
	return current;
};

const runStartOf = (tx: ThreadReadTx, task: ThreadTaskRow) => {
	const turn = turnOf(tx, task);
	if (turn === undefined) return undefined;
	return tx.get<{ readonly id: number }>(
		"SELECT id FROM thread_entries WHERE conversation_id = ? AND kind = 'user' AND created_ms <= ? ORDER BY id DESC LIMIT 1",
		task.conversation_id,
		turn.created_ms,
	)?.id;
};

const ownerEntry = (tx: ThreadReadTx, conversation: number, id: number) => {
	const entry = tx.getEntry(id);
	if (entry === undefined || entry.conversation_id !== conversation || entry.kind !== "user")
		return undefined;
	const payload = parsed(entry.payload_json);
	const sender = record(payload.sender);
	return {
		owner:
			(sender.kind === "owner_device" || sender.kind === "channel") &&
			sender.humanVerified === true,
		at: entry.created_ms,
		words: typeof payload.text === "string" ? payload.text : "",
	};
};

export const makeRunnerPolicy = (input: RunnerPolicyInput) => {
	let snapshot:
		| {
				readonly start: number | undefined;
				readonly policy: PolicySnapshot;
				readonly hasRunOverrides: boolean;
		  }
		| undefined;
	let generation = 0;
	const invalidate = () => {
		generation++;
		snapshot = undefined;
	};
	let judge: GuardJudgeService | undefined;
	const notes = new Map<string, PolicyNote>();
	const effectKeys = new Map<string, string>();
	const guardContext = makeGuardContext(input.journal);
	let effects: PolicyEffectService | undefined;
	const effectService = Effect.suspend(() =>
		effects !== undefined
			? Effect.succeed(effects)
			: makePolicyEffectService({ db: input.journal.connection.rawDatabase }).pipe(
					Effect.tap((service) =>
						Effect.sync(() => {
							effects = service;
						}),
					),
				),
	);
	const modules = Effect.promise(() =>
		Promise.all([
			import("@hudson/policy/snapshot"),
			import("@hudson/policy/guard"),
			import("@hudson/policy/sandbox-apply"),
		]),
	).pipe(Effect.cached, Effect.runSync);

	const current = (taskId?: number) =>
		Effect.gen(function* () {
			if (snapshot && !snapshot.hasRunOverrides) return Option.some(snapshot.policy);
			const binding =
				taskId === undefined
					? undefined
					: yield* input.journal
							.read((tx) => {
								const task = tx.getTask(taskId);
								if (!task) return;
								const start = runStartOf(tx, task);
								return start === undefined
									? undefined
									: { conversationId: task.conversation_id, runStart: start };
							})
							.pipe(Effect.orElseSucceed(() => null));
			if (binding === null) return Option.none<PolicySnapshot>();
			if (snapshot !== undefined && snapshot.start === binding?.runStart)
				return Option.some(snapshot.policy);
			while (true) {
				const version = generation;
				const reply = yield* input.ask("policy.snapshot.get", {
					threadId: input.threadId,
					...binding,
				});
				if (Option.isNone(reply)) return Option.none<PolicySnapshot>();
				const [{ compilePolicySnapshot }] = yield* modules;
				if (generation !== version) continue;
				const policy = compilePolicySnapshot(reply.value as PolicySnapshotData);
				snapshot = {
					start: binding?.runStart,
					policy,
					hasRunOverrides: record(reply.value).hasRunOverrides !== false,
				};
				return Option.some(policy);
			}
		});

	const guard = Effect.gen(function* () {
		if (judge !== undefined) return judge;
		const [, { makeGuardJudge }] = yield* modules;
		judge = yield* makeGuardJudge({
			decide: (request) =>
				input.ask("inference.decide", { request }).pipe(
					Effect.flatMap((reply) => {
						const result = Option.map(reply, (value) => (value as { result?: unknown }).result);
						return Option.isSome(result) && result.value !== undefined
							? Effect.succeed(result.value as never)
							: Effect.fail("inference.decide is unavailable");
					}),
				),
		});
		return judge;
	});

	let cachedOsProbe:
		| {
				readonly atMs: number;
				readonly mounts: readonly string[];
				readonly devices: readonly string[];
		  }
		| undefined;

	const environment = (level: string, command = ""): Effect.Effect<ShellEnvironment> =>
		Effect.gen(function* () {
			const tempDir = input.temp ?? input.workspace;
			const nowMs = yield* Clock.currentTimeMillis;
			const [[, , { probeOsMountsAndDevices, probeCommandRealPaths }], startedProcesses] =
				yield* Effect.all([
					modules,
					input.journal
						.read((tx) => {
							const pids = new Set<string>();
							for (const row of tx.all<{ readonly detail_json: string }>(
								"SELECT e.detail_json FROM thread_events e JOIN thread_commands c ON json_extract(e.detail_json, '$.cmdId') = c.cmd_id WHERE e.kind = 'command_running' AND c.state IN ('admitted', 'running')",
							)) {
								try {
									const p = (JSON.parse(row.detail_json) as { readonly pid?: unknown }).pid;
									if (typeof p === "number" && Number.isSafeInteger(p)) pids.add(String(p));
								} catch {}
							}
							return pids;
						})
						.pipe(Effect.orElseSucceed((): ReadonlySet<string> => new Set())),
				]);
			if (!cachedOsProbe || nowMs - cachedOsProbe.atMs >= OS_PROBE_CACHE_MS) {
				cachedOsProbe = { atMs: nowMs, ...probeOsMountsAndDevices() };
			}
			const { realPaths, directories } = probeCommandRealPaths(
				[input.workspace, tempDir, input.home, input.hudsonHome],
				input.workspace,
				input.home,
				command,
			);
			return {
				cwd: input.workspace,
				workspace: input.workspace,
				home: input.home,
				hudsonHome: input.hudsonHome,
				temp: tempDir,
				caches: input.caches ?? [],
				mounts: cachedOsProbe.mounts,
				systemDevices: cachedOsProbe.devices,
				host: "owner" as const,
				access: level as ShellEnvironment["access"],
				startedProcesses,
				directories,
				realPaths,
				platform: process.platform,
			};
		});

	const park = (
		hook: HookBeforeToolInput,
		title: string,
		reason: string,
		patterns: readonly string[],
		body: string,
		source: "judge" | "unjudged" | "owner_rule",
	) =>
		Effect.gen(function* () {
			const interactionId = interactionIdFor(input.threadId, hook.callId);
			const nowMs = yield* Clock.currentTimeMillis;
			const pattern = patterns[0];
			const payload = {
				kind: "policy.confirm",
				tool: hook.toolName,
				title,
				reason,
				patterns,
				source,
				preview: { title, fields: [], payload: { kind: "command", body, truncated: false } },
				...(source !== "owner_rule" && pattern !== undefined
					? {
							offer: {
								id: `pa_${interactionId.slice(4)}`,
								kind: "action",
								pattern,
								scope: { kind: "thread", thread: input.threadId },
								statement: `Run ${pattern} actions in this thread without asking.`,
								source: { kind: "card", interaction: interactionId },
								createdAt: new Date(nowMs).toISOString(),
							},
						}
					: {}),
			};
			const requested = yield* input.ask("interaction.request", {
				interaction: { id: interactionId, threadId: input.threadId, status: "open", payload },
			});
			if (Option.isNone(requested))
				return {
					action: "deny",
					reason: "This action needs the owner's approval, and the host cannot be reached to ask.",
				} satisfies HookBeforeToolVerdict;
			notes.set(hook.callId, {
				outcome: "held",
				patterns,
				preview: title,
				interaction: interactionId,
			});
			return { action: "park", interactionId, payload } satisfies HookBeforeToolVerdict;
		});

	const beforeTool = (invocation: HookBeforeToolInput): Effect.Effect<HookBeforeToolVerdict> =>
		Effect.gen(function* () {
			const hook = { ...invocation, ...settingTarget(invocation.toolName, invocation.args) };
			const loaded = yield* current(hook.taskId);
			if (Option.isNone(loaded))
				return { action: "deny", reason: "The access policy could not be loaded from the host." };
			const snap = loaded.value;
			if (snap.accountHalt?.set === true)
				return { action: "deny", reason: "The account is halted." };
			const [{ evaluatePreflightFast }] = yield* modules;
			const command = toolShellCommand(input.workspace, hook);
			const shellEnv =
				command !== undefined ? yield* environment(snap.access.setting.level, command) : undefined;
			const target = evaluatePreflightFast(snap, {
				tool: hook.toolName,
				args: hook.args,
				...(command !== undefined && shellEnv !== undefined
					? {
							source: { kind: "shell" as const },
							shell: { source: command, environment: shellEnv },
						}
					: { source: { kind: "tool" as const } }),
			});
			const wrapper =
				hook.toolName !== invocation.toolName && snap.hasRules
					? evaluatePreflightFast(snap, {
							tool: invocation.toolName,
							args: invocation.args,
							source: { kind: "tool" },
						})
					: undefined;
			const result =
				wrapper &&
				wrapper.verdict.kind !== "allow" &&
				target.verdict.kind !== "deny" &&
				target.verdict.kind !== "unavailable"
					? wrapper
					: target;
			const title = command ?? hook.toolName;
			const verdict = result.verdict;
			switch (verdict.kind) {
				case "allow":
					notes.set(hook.callId, { outcome: "done", patterns: result.patterns, preview: title });
					return { action: "run" };
				case "deny":
					notes.set(hook.callId, {
						outcome: verdict.code === "guard_never" ? "never" : "denied_by_rule",
						patterns: result.patterns,
						preview: title,
					});
					return { action: "deny", reason: verdict.reason };
				case "unavailable":
					return { action: "deny", reason: verdict.reason };
				case "ask":
					return yield* park(hook, title, verdict.reason, result.patterns, title, "owner_rule");
				case "judge": {
					const service = yield* guard;
					const [first, ...rest] = verdict.patterns as readonly [GuardPattern, ...GuardPattern[]];
					const context = yield* guardContext(hook.taskId);
					const decision = yield* service
						.judgeAction({
							digest: result.actionDigest ?? `${hook.toolName}:${hook.callId}`,
							input: {
								standing: { rules: snap.rules, preauths: snap.preauths },
								entries: context.entries,
								task: context.task,
								environment: {
									host: "owner",
									access: snap.access.setting.level,
									workKind: context.workKind,
									workspace: input.workspace,
									checkpoint: result.checkpoint,
								},
								action: {
									tool: hook.toolName,
									args: hook.args,
									preview: { title, fields: [] },
									pattern: first,
									...(rest.length > 0 ? { additionalPatterns: rest } : {}),
								},
							},
							thresholds: snap.guard.thresholds,
						})
						.pipe(
							Effect.orElseSucceed(() => ({
								kind: "confirm" as const,
								why: "unchecked" as const,
								reason: "could not be checked automatically" as const,
							})),
						);
					if (decision.kind === "confirm")
						return yield* park(
							hook,
							title,
							decision.reason,
							verdict.patterns,
							title,
							decision.why === "unchecked" ? "unjudged" : "judge",
						);
					notes.set(hook.callId, { outcome: "done", patterns: verdict.patterns, preview: title });
					return { action: "run" };
				}
			}
		});

	const afterTool = (invocation: HookAfterToolInput) =>
		Effect.gen(function* () {
			const hook =
				invocation.toolName !== "call_tool"
					? invocation
					: yield* input.journal
							.read((tx) => {
								const task = tx.getTask(invocation.taskId);
								const checkpoint = parsed(task?.checkpoint_json ?? null);
								const { toolName } = settingTarget(
									invocation.toolName,
									record(checkpoint.finalArgs),
								);
								return { ...invocation, toolName };
							})
							.pipe(Effect.orElseSucceed(() => invocation));
			const card = notes.has(hook.callId)
				? undefined
				: yield* answeredCard(interactionIdFor(input.threadId, hook.callId));
			const patterns = card?.payload.patterns;
			const note: PolicyNote | undefined =
				notes.get(hook.callId) ??
				(card && {
					outcome: "held",
					patterns: Array.isArray(patterns) ? patterns.map(String) : [],
					preview: String(card.payload.title ?? hook.toolName),
				});
			notes.delete(hook.callId);
			const effectKey = effectKeys.get(hook.callId);
			effectKeys.delete(hook.callId);
			const descriptor = hook.result.isError ? undefined : SETTINGS_DESCRIPTORS[hook.toolName];
			if (!input.connected()) return hook.result;
			const structured = (hook.result.structured ?? {}) as Record<string, unknown>;
			const run = yield* input.runOf(hook.taskId);
			const outcome =
				note?.outcome === "never" || note?.outcome === "denied_by_rule"
					? note.outcome
					: structured.code === "denied"
						? "declined"
						: hook.result.isError
							? "failed"
							: note?.outcome === "held"
								? "approved"
								: "done";
			yield* input.notify("policy.record", {
				threadId: input.threadId,
				records: [
					{
						entry: String(hook.taskId),
						conversation: String(hook.conversationId),
						...(run !== undefined ? { run: String(run) } : {}),
						tool: hook.toolName,
						...(effectKey !== undefined ? { effectKey } : {}),
						...(descriptor !== undefined
							? { class: descriptor.class, descriptor }
							: hook.toolName === "exec_command"
								? { class: "B" }
								: {}),
						...(note !== undefined && note.patterns.length > 0 ? { matches: note.patterns } : {}),
						argsDigest: hook.callId,
						preview: { title: note?.preview ?? hook.toolName, fields: [] },
						outcome,
					},
				],
			});
			return hook.result;
		});

	const sandboxCommand = (command: string, cwd: string, taskId?: number) =>
		Effect.gen(function* () {
			const loaded = yield* current(taskId);
			if (Option.isNone(loaded))
				return yield* Effect.fail("The access policy could not be loaded from the host.");
			const profile = loaded.value.sandbox;
			if (profile === null) return undefined;
			if (input.sandboxSession !== undefined) {
				return yield* input.sandboxSession
					.wrapCommand(profile, command, cwd)
					.pipe(Effect.mapError((error) => error.message));
			}
			const [, , { sandboxCommandArgv }] = yield* modules;
			return yield* sandboxCommandArgv(profile, command, cwd).pipe(
				Effect.mapError((error) => error.message),
			);
		});

	const stopCommands = (
		journal: ThreadJournalService,
		commands: Pick<CommandJournalServiceContract, "terminateCommand">,
	) =>
		journal
			.read((tx) =>
				tx.all<{ readonly cmd_id: string }>(
					"SELECT cmd_id FROM thread_commands WHERE state IN ('admitted', 'running')",
				),
			)
			.pipe(
				Effect.flatMap((rows) =>
					Effect.forEach(
						rows,
						(row) =>
							commands
								.terminateCommand(row.cmd_id, { stopKey: `stop:${row.cmd_id}`, stopReason: "stop" })
								.pipe(Effect.ignore),
						{ discard: true, concurrency: "unbounded" },
					),
				),
				Effect.ignore,
			);

	const failWith = (toolName: string, code: ToolExecutionError["code"], message: string) =>
		new ToolExecutionError({ code, toolName, message });

	const withEffect =
		(handler: ToolPortHandler): ToolPortHandler =>
		(name, args, ctx) =>
			Effect.gen(function* () {
				const { FIXED_TOOL_CATALOGUE } = yield* Effect.promise(() => import("@hudson/agent/tools"));
				const replay = FIXED_TOOL_CATALOGUE[name]?.replay;
				const key = ctx.effectKey;
				if (
					key === undefined ||
					replay === undefined ||
					replay === "read" ||
					replay === "reattachable"
				)
					return yield* handler(name, args, ctx);
				effectKeys.set(ctx.callId, key);
				const service = yield* effectService;
				let failure: ToolExecutionError | undefined;
				const outcome = yield* service
					.withEffect({
						key,
						replay,
						threadId: input.threadId,
						conversationId: ctx.conversationId,
						taskId: ctx.taskId,
						payloadDigest: sha256(canonicalJson(args)),
						operation: {
							execute: () =>
								handler(name, args, ctx).pipe(
									Effect.match({
										onSuccess: (result) =>
											result.structured?.settlement === "unknown"
												? { kind: "unknown" as const, reason: String(result.structured.reason) }
												: {
														kind: "done" as const,
														receipt: JSON.parse(JSON.stringify(result)) as never,
													},
										onFailure: (error) => {
											failure = error;
											return { kind: "failed" as const, reason: error.message };
										},
									}),
								),
						},
					})
					.pipe(Effect.mapError((error) => failWith(name, "failed", error.message)));
				if (failure !== undefined) return yield* failure;
				const settlement = outcome.settlement;
				if (settlement.kind === "done") return settlement.receipt;
				return yield* failWith(
					name,
					"failed",
					settlement.kind === "unknown"
						? (settlement.reason ??
								"This action may or may not have taken effect before the runner stopped.")
						: settlement.reason,
				);
			});

	const settings = makeSettingsPort({
		threadId: input.threadId,
		ask: input.ask,
		current,
		runStart: (taskId) =>
			input.journal
				.read((tx) => {
					const task = tx.getTask(taskId);
					return task === undefined ? undefined : runStartOf(tx, task);
				})
				.pipe(Effect.orElseSucceed(() => undefined)),
		invalidate,
	});

	const settingsEvidence = (call: SettingsCall, tool: "rules_set" | "preauth_set") =>
		input.journal
			.read((tx) => {
				const task = tx.getTask(call.taskId);
				if (
					task === undefined ||
					task.conversation_id !== call.conversationId ||
					task.kind !== "hudson.tool" ||
					task.status !== "running" ||
					parsed(task.memo_json).__hudsonEffectKey !== call.effectKey
				)
					return undefined;
				const checkpoint = parsed(task.checkpoint_json);
				const action = settingTarget(String(checkpoint.toolName), record(checkpoint.finalArgs));
				if (action.toolName !== tool || runStartOf(tx, task) !== call.runStart) return undefined;
				const start = ownerEntry(tx, task.conversation_id, call.runStart);
				if (start === undefined) return undefined;
				const citedId = call.sourceEntry ?? call.runStart;
				const cited =
					citedId === call.runStart
						? start
						: citedId > call.runStart
							? ownerEntry(tx, task.conversation_id, citedId)
							: undefined;
				return {
					ownerStarted: start.owner,
					at: cited?.at ?? start.at,
					args: action.args,
					...(cited?.owner === true ? { sourceEntry: citedId, words: cited.words } : {}),
				};
			})
			.pipe(Effect.orElseSucceed(() => undefined));

	const answeredCard = (confirmation: unknown) =>
		input.journal
			.read((tx) =>
				typeof confirmation === "string" ? tx.getInteraction(confirmation) : undefined,
			)
			.pipe(
				Effect.map((row) =>
					row !== undefined &&
					row.status === "answered" &&
					resolutionApproves(parsed(row.resolution_json))
						? { row, payload: parsed(row.payload_json) }
						: undefined,
				),
				Effect.orElseSucceed(() => undefined),
			);

	const requests: Readonly<Record<string, (params: unknown) => Effect.Effect<RpReply>>> = {
		"policy.rules.evidence": (params) =>
			Effect.gen(function* () {
				const call = settingsCall(params);
				const proof = call === undefined ? undefined : yield* settingsEvidence(call, "rules_set");
				if (proof === undefined) return { result: { active: false } };
				return {
					result: {
						active: true,
						ownerStarted: proof.ownerStarted,
						at: proof.at,
						argumentsDigest: `sha256:${sha256(canonicalJson(proof.args))}`,
						...(proof.sourceEntry !== undefined ? { sourceEntry: proof.sourceEntry } : {}),
					},
				};
			}),
		"policy.preauth.evidence": (params) =>
			Effect.gen(function* () {
				const call = settingsCall(params);
				const denied = { result: { explicit: false } };
				if (call === undefined || record(params).threadId !== input.threadId) return denied;
				const proof = yield* settingsEvidence(call, "preauth_set");
				if (
					proof === undefined ||
					!proof.ownerStarted ||
					proof.sourceEntry === undefined ||
					proof.sourceEntry !== call.sourceEntry ||
					!proof.words
				)
					return denied;
				if (citedEntry(proof.args.entry_id, call.runStart) !== proof.sourceEntry) return denied;
				const proposal = preauthProposal(
					input.threadId,
					proof.args,
					proof.sourceEntry,
					yield* Clock.currentTimeMillis,
				);
				if (proposal === undefined || !ownerDirective(proposal, proof.words)) return denied;
				return {
					result: {
						explicit: true,
						proposal,
						statement: proof.words,
						at: proof.at,
					},
				};
			}),
		"policy.spend.evidence": (params) =>
			answeredCard(record(params).confirmation).pipe(
				Effect.map((card) =>
					card === undefined
						? { result: { approved: false } }
						: { result: { approved: true, terms: record(card.payload.terms) } },
				),
			),
		"policy.preauth.card.evidence": (params) =>
			answeredCard(record(params).confirmation).pipe(
				Effect.map((card) => {
					const offer = card === undefined ? undefined : record(card.payload.offer);
					return card === undefined || offer === undefined || typeof offer.id !== "string"
						? { result: { approved: false } }
						: {
								result: {
									approved: true,
									preauth: offer,
									by: card.row.resolved_by ?? "owner",
									via: card.row.resolved_via ?? "device",
									at: card.row.resolved_ms ?? card.row.created_ms,
									answerId: card.row.answer_id ?? card.row.id,
									revision: card.row.revision,
								},
							};
				}),
			),
		"policy.guard.history": (params) =>
			input.journal
				.read((tx) =>
					tx.all<{
						readonly id: string;
						readonly status: string;
						readonly payload_json: string;
						readonly created_ms: number;
						readonly resolution_json: string | null;
						readonly resolved_ms: number | null;
						readonly resolved_by: string | null;
						readonly resolved_via: string | null;
					}>(
						"SELECT id, status, payload_json, created_ms, resolution_json, resolved_ms, resolved_by, resolved_via FROM thread_interactions WHERE created_ms >= ? AND created_ms < ? ORDER BY created_ms, id",
						Number(record(params).from ?? 0),
						Number(record(params).to ?? Number.MAX_SAFE_INTEGER),
					),
				)
				.pipe(
					Effect.map((rows) => ({
						result: {
							threadId: input.threadId,
							confirmations: rows.flatMap((row) => {
								const payload = parsed(row.payload_json);
								if (payload.kind !== "policy.confirm") return [];
								const approved =
									row.resolution_json === null
										? undefined
										: resolutionApproves(parsed(row.resolution_json));
								return [
									{
										id: row.id,
										at: row.created_ms,
										title: String(payload.title ?? payload.tool),
										reason: String(payload.reason ?? ""),
										source: String(payload.source ?? "unjudged"),
										status: row.status,
										...(approved !== undefined ? { outcome: approved ? "allow" : "deny" } : {}),
										...(row.resolved_ms !== null ? { answeredAt: row.resolved_ms } : {}),
										...(row.resolved_by !== null ? { answeredBy: row.resolved_by } : {}),
										...(row.resolved_via !== null ? { surface: row.resolved_via } : {}),
										...(payload.offer !== undefined ? { offer: payload.offer } : {}),
									},
								];
							}),
						},
					})),
					Effect.orElseSucceed(() => ({ result: { threadId: input.threadId, confirmations: [] } })),
				),
	};

	const hooks: RunnerHooks = { beforeTool, afterTool };

	return {
		hooks,
		settings,
		withEffect,
		requests,
		sandboxCommand,
		stopCommands,
		invalidate,
	};
};

export type RunnerPolicy = ReturnType<typeof makeRunnerPolicy>;
