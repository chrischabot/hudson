import {
	type ToolExecutionContext,
	ToolExecutionError,
	type ToolExecutionResult,
} from "@hudson/agent/types";
import { sha256Hex } from "@hudson/protocol/canonical";
import type { JournalOp, ThreadReadTx } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { RunnerPortContext } from "./context.ts";

type Result = ToolExecutionResult & { readonly structured: Readonly<Record<string, unknown>> };
type Ctx = Pick<ToolExecutionContext, "taskId" | "callId"> & Partial<ToolExecutionContext>;

const DAY_S = 86_400;
const POLL_MS = 1_000;
const REPORT_CHARS = 4_000;

export const missionTurn = (tx: ThreadReadTx, taskId: number) => {
	const child = tx.getTask(taskId);
	const turn = child?.owner_task_id ? tx.getTask(child.owner_task_id) : child;
	if (!turn) return undefined;
	const assignment = tx.get<{ missionId: string; generation: number; runId: string | null }>(
		`SELECT json_extract(payload_json,'$.data.missionId') AS missionId,json_extract(payload_json,'$.data.generation') AS generation,json_extract(payload_json,'$.data.runId') AS runId FROM thread_submissions WHERE conversation_id=? AND created_ms<=? AND json_extract(payload_json,'$.data.kind') IN ('launch','dispatch') ORDER BY id DESC LIMIT 1`,
		turn.conversation_id,
		turn.created_ms,
	);
	return { turn, assignment: assignment?.missionId ? assignment : undefined };
};

const PlanStep = Schema.Struct({
	step: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
	status: Schema.Literals(["pending", "in_progress", "completed"]),
});
const Plan = Schema.Struct({
	explanation: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))),
	plan: Schema.Array(PlanStep).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
});
const Await = Schema.Struct({
	targets: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
	mode: Schema.optionalKey(Schema.Literals(["any", "all", "n", "sleep"])),
	n: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
	timeout_s: Schema.optionalKey(
		Schema.Number.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(DAY_S)),
	),
});
const Spawn = Schema.Struct({
	message: Schema.String.check(Schema.isMinLength(1)),
	task_name: Schema.optionalKey(Schema.String),
	agent_type: Schema.optionalKey(
		Schema.Literals(["explorer", "worker", "reviewer", "verifier", "specialist", "browser"]),
	),
	write_paths: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
});
const Send = Schema.Struct({
	target: Schema.String.check(Schema.isMinLength(1)),
	message: Schema.String.check(Schema.isMinLength(1)),
	interrupt: Schema.optionalKey(Schema.Boolean),
});
const Close = Schema.Struct({ target: Schema.String.check(Schema.isMinLength(1)) });
const HelperView = Schema.Struct({
	name: Schema.String,
	threadId: Schema.String,
	shape: Schema.String,
	state: Schema.Literals(["running", "finished", "failed", "closed"]),
	report: Schema.optionalKey(Schema.String),
	reportId: Schema.optionalKey(Schema.String),
});
const Helpers = Schema.Struct({ helpers: Schema.Array(HelperView) });
const QuestionStatus = Schema.Struct({
	status: Schema.Literals(["open", "answered", "expired", "cancelled"]),
	resolution: Schema.optionalKey(Schema.Unknown),
});

const record = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
type Helper = typeof HelperView.Type;

type Target =
	| { readonly kind: "exec"; readonly label: string; readonly session: number }
	| { readonly kind: "question"; readonly label: string; readonly id: string }
	| { readonly kind: "agent"; readonly label: string; readonly name: string };

const parseTarget = (raw: string): Target => {
	const [prefix, ...rest] = raw.split(":");
	const value = rest.join(":");
	if (prefix === "exec" && /^\d+$/u.test(value))
		return { kind: "exec", label: raw, session: Number(value) };
	if (/^\d+$/u.test(raw)) return { kind: "exec", label: `exec:${raw}`, session: Number(raw) };
	if ((prefix === "question" || prefix === "interaction") && value)
		return { kind: "question", label: raw, id: value };
	if (raw.startsWith("int_")) return { kind: "question", label: `question:${raw}`, id: raw };
	const name = prefix === "agent" && value ? value : raw;
	return { kind: "agent", label: `agent:${name}`, name };
};

const helperName = (taskName: string | undefined, key: string) => {
	const slug = (taskName ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9_]+/gu, "_")
		.replace(/^[^a-z]+|_+$/gu, "")
		.slice(0, 32);
	return slug || `helper_${key.slice(0, 8)}`;
};

const text = (value: string, structured: Record<string, unknown>): Result => ({
	content: [{ type: "text", text: value }],
	structured,
});

const clip = (value: string, max: number) =>
	value.length <= max ? value : `${value.slice(0, max)}\n[… ${value.length - max} more characters]`;

export const makeOrdinaryCoordination = (context: RunnerPortContext) => {
	const { journal, commands, broker } = context;
	const fail = (tool: string, code: ToolExecutionError["code"], message: string) =>
		new ToolExecutionError({ code, toolName: tool, message });
	const decode =
		<S extends Schema.Top>(tool: string, schema: S) =>
		(args: Record<string, unknown>) =>
			Schema.decodeUnknownEffect(schema)(args, { onExcessProperty: "error" }).pipe(
				Effect.mapError((error) => fail(tool, "invalid_arguments", error.message)),
			) as Effect.Effect<S["Type"], ToolExecutionError>;
	const readJournal = <A>(tool: string, fn: (tx: ThreadReadTx) => A) =>
		journal
			.read(fn)
			.pipe(Effect.mapError(() => fail(tool, "failed", "Unable to read the thread journal.")));
	const helperCall = (tool: string, params: Record<string, unknown>) =>
		broker
			? broker.call("thread.helper", params).pipe(
					Effect.mapError((message) => fail(tool, "failed", message)),
					Effect.flatMap((reply) =>
						Schema.decodeUnknownEffect(Helpers)(reply).pipe(
							Effect.mapError(() =>
								fail(tool, "failed", "The host returned an unreadable helper list."),
							),
						),
					),
					Effect.map((reply) => reply.helpers),
				)
			: Effect.fail(fail(tool, "unavailable", "The host cannot be reached to manage helpers."));
	const requestKey = (ctx: Ctx) =>
		`${ctx.taskId}-${sha256Hex(`${journal.threadId}\0${ctx.effectKey ?? ctx.callId}`).slice(0, 32)}`;

	const updatePlan = (args: Record<string, unknown>, ctx: Ctx) =>
		Effect.gen(function* () {
			const plan = yield* decode("update_plan", Plan)(args);
			const active = plan.plan.filter((s) => s.status === "in_progress");
			if (active.length > 1)
				return yield* fail(
					"update_plan",
					"invalid_arguments",
					"Mark at most one step in_progress.",
				);
			const conversationId = yield* readJournal(
				"update_plan",
				(tx) => tx.getTask(ctx.taskId)?.conversation_id,
			);
			if (conversationId === undefined)
				return yield* fail("update_plan", "failed", "The plan's turn is missing.");
			const payloadJson = JSON.stringify(plan);
			yield* journal
				.read((tx) =>
					tx.getOpenDocument({
						kind: "hudson.todos",
						scopeKind: "conversation",
						ownerId: conversationId,
						isFamily: false,
					}),
				)
				.pipe(
					Effect.flatMap((existing) =>
						journal.commitBatch(
							[
								existing
									? {
											_tag: "WriteDocRevision" as const,
											documentId: existing.id,
											definitionVersion: 1,
											revKind: "base" as const,
											payloadJson,
										}
									: {
											_tag: "CreateDocument" as const,
											kind: "hudson.todos",
											definitionVersion: 1,
											scopeKind: "conversation" as const,
											ownerId: conversationId,
											isFamily: false,
											historyMode: "latest" as const,
											forkMode: "initial" as const,
											initialPayloadJson: payloadJson,
										},
							],
							() => undefined,
						),
					),
					Effect.mapError(() => fail("update_plan", "failed", "Unable to save the plan.")),
				);
			const done = plan.plan.filter((s) => s.status === "completed").length;
			return text(
				`Plan updated: ${done} of ${plan.plan.length} steps completed${active[0] ? `; in progress: ${active[0].step}` : ""}.`,
				{
					plan: plan.plan,
					...(plan.explanation !== undefined ? { explanation: plan.explanation } : {}),
				},
			);
		});

	const spawn = (args: Record<string, unknown>, ctx: Ctx) =>
		Effect.gen(function* () {
			const spec = yield* decode("spawn_agent", Spawn)(args);
			const requestId = requestKey(ctx);
			const writePaths = spec.write_paths ?? [];
			const shape = spec.agent_type ?? (writePaths.length > 0 ? "worker" : "explorer");
			const [helper] = yield* helperCall("spawn_agent", {
				op: "spawn",
				requestId,
				name: helperName(spec.task_name, requestId.split("-")[1] ?? requestId),
				shape,
				message: spec.message,
				writePaths,
			});
			if (!helper)
				return yield* fail("spawn_agent", "failed", "The host did not start the helper.");
			return text(
				`Started helper ${helper.name} (${helper.shape}). Its report arrives as a message when it finishes, unless you read it first with await agent:${helper.name}; send_input steers it, close_agent stops it.`,
				{ helper },
			);
		});

	const send = (args: Record<string, unknown>, ctx: Ctx) =>
		Effect.gen(function* () {
			const input = yield* decode("send_input", Send)(args);
			const [helper] = yield* helperCall("send_input", {
				op: "send",
				requestId: requestKey(ctx),
				target:
					parseTarget(input.target).kind === "agent"
						? input.target.replace(/^agent:/u, "")
						: input.target,
				message: input.message,
				interrupt: input.interrupt === true,
			});
			return text(
				`${input.interrupt === true ? "Interrupted and steered" : "Sent to"} ${helper?.name ?? input.target}; it is working on it.`,
				{ ...(helper ? { helper } : {}) },
			);
		});

	const close = (args: Record<string, unknown>, ctx: Ctx) =>
		Effect.gen(function* () {
			const input = yield* decode("close_agent", Close)(args);
			const [helper] = yield* helperCall("close_agent", {
				op: "close",
				requestId: requestKey(ctx),
				target: input.target.replace(/^agent:/u, ""),
			});
			return text(`Closed ${helper?.name ?? input.target}.`, { ...(helper ? { helper } : {}) });
		});

	const execState = (session: number) =>
		Effect.gen(function* () {
			const cmdId = yield* readJournal(
				"await",
				(tx) =>
					tx.get<{ cmd_id: string }>(
						"SELECT cmd_id FROM thread_commands WHERE task_id=? ORDER BY started_ms DESC LIMIT 1",
						session,
					)?.cmd_id,
			);
			if (!cmdId) return undefined;
			const snapshot = yield* commands
				.inspectCommand(cmdId)
				.pipe(Effect.mapError((error) => fail("await", "failed", error.message)));
			if (!snapshot) return undefined;
			if (snapshot.state === "running" || snapshot.state === "admitted")
				return { done: false } as const;
			const how =
				snapshot.state === "exited"
					? `exited with code ${snapshot.exitCode ?? 0}`
					: `stopped (${snapshot.stopReason ?? snapshot.state})`;
			return {
				done: true,
				line: `${how}. Output tail:\n${snapshot.output.slice(-REPORT_CHARS)}\n[Full output: read path="cmd:${cmdId}".]`,
			} as const;
		});

	const questionState = (id: string) =>
		broker
			? broker.call("interaction.status", { interactionId: id }).pipe(
					Effect.map((reply) => {
						const status = Schema.decodeUnknownOption(QuestionStatus)(reply);
						if (status._tag === "None") return undefined;
						if (status.value.status === "open") return { done: false } as const;
						const answers = record(status.value.resolution).answers;
						return {
							done: true,
							line: `${status.value.status}${answers !== undefined ? `: ${clip(JSON.stringify(answers), REPORT_CHARS)}` : ""}`,
						} as const;
					}),
					Effect.orElseSucceed(() => undefined),
				)
			: Effect.fail(
					fail("await", "unavailable", "The host cannot be reached to check the question."),
				);

	const helperState = (helpers: readonly Helper[], name: string) => {
		const helper = helpers.find((h) => h.name === name || h.threadId === name);
		if (!helper) return undefined;
		if (helper.state === "running") return { done: false } as const;
		return {
			done: true,
			line: `${helper.state}${helper.report ? `:\n${clip(helper.report, REPORT_CHARS)}` : "."}`,
			...(helper.report !== undefined && helper.reportId !== undefined
				? { reportId: helper.reportId }
				: {}),
		} as const;
	};

	// invariant(helper-report): a report the parent already read through await must not start another parent turn when its message arrives.
	const absorbReports = (conversationId: number, reportIds: readonly string[]) =>
		reportIds.length === 0
			? Effect.void
			: journal
					.read((tx) =>
						reportIds.map((requestId) => ({
							requestId,
							existing: tx.getSubmission(conversationId, requestId),
						})),
					)
					.pipe(
						Effect.flatMap((rows) =>
							journal.commitBatch(
								rows.flatMap(({ requestId, existing }): JournalOp[] =>
									existing === undefined
										? [
												{
													_tag: "SubmitInput" as const,
													conversationId,
													requestId,
													kind: "passive_write" as const,
													status: "settled" as const,
													payloadJson: JSON.stringify({ absorbedBy: "await" }),
												},
											]
										: existing.status === "queued"
											? [
													{
														_tag: "SettleSubmissions" as const,
														submissionIds: [existing.id],
														expectedStatus: "queued" as const,
														status: "settled" as const,
														outcomeJson: JSON.stringify({ absorbedBy: "await" }),
													},
												]
											: [],
								),
								() => undefined,
							),
						),
						Effect.mapError(() =>
							fail("await", "failed", "Unable to record the helper reports this await read."),
						),
					);

	const awaitTargets = (args: Record<string, unknown>, ctx: Ctx) =>
		Effect.gen(function* () {
			const input = yield* decode("await", Await)(args);
			const mode = input.mode ?? "any";
			const timeoutS = input.timeout_s ?? DAY_S;
			const task = yield* readJournal("await", (tx) => tx.getTask(ctx.taskId));
			if (!task) return yield* fail("await", "failed", "The await's task is missing.");
			const deadline = task.created_ms + timeoutS * 1000;
			let targets = mode === "sleep" ? [] : (input.targets ?? []).map(parseTarget);
			if (mode !== "sleep" && targets.length === 0) {
				const running = yield* readJournal("await", (tx) =>
					tx.all<{ task_id: number }>(
						"SELECT DISTINCT task_id FROM thread_commands WHERE conversation_id=? AND state IN ('admitted','running')",
						task.conversation_id,
					),
				);
				const open = yield* readJournal("await", (tx) =>
					tx.all<{ id: string }>(
						"SELECT id FROM thread_interactions WHERE conversation_id=? AND status='open' AND wait=0",
						task.conversation_id,
					),
				);
				const helpers = broker ? yield* helperCall("await", { op: "status" }) : [];
				targets = [
					...running.map((r) => parseTarget(`exec:${r.task_id}`)),
					...open.map((r) => parseTarget(`question:${r.id}`)),
					...helpers
						.filter((h) => h.state === "running")
						.map((h) => parseTarget(`agent:${h.name}`)),
				];
				if (targets.length === 0)
					return text("Nothing is running to wait for.", {
						status: "completed",
						completed: [],
						pending: [],
					});
			}
			const needed =
				mode === "all" ? targets.length : mode === "n" ? Math.min(input.n ?? 1, targets.length) : 1;
			const wakes = journal.subscribe().pipe(Stream.take(1), Stream.runDrain);
			for (;;) {
				const helpers = targets.some((t) => t.kind === "agent")
					? yield* helperCall("await", { op: "status" })
					: [];
				const completed: string[] = [];
				const pending: string[] = [];
				const reportIds: string[] = [];
				for (const target of targets) {
					const state =
						target.kind === "exec"
							? yield* execState(target.session)
							: target.kind === "question"
								? yield* questionState(target.id)
								: helperState(helpers, target.name);
					if (!state)
						return yield* fail(
							"await",
							"invalid_arguments",
							`Nothing named ${target.label} exists in this thread.`,
						);
					if (state.done) {
						completed.push(`${target.label} ${state.line}`);
						if ("reportId" in state && state.reportId !== undefined) reportIds.push(state.reportId);
					} else pending.push(target.label);
				}
				const still = pending.length > 0 ? ` Still running: ${pending.join(", ")}.` : "";
				if (mode !== "sleep" && completed.length >= needed) {
					yield* absorbReports(task.conversation_id, reportIds);
					return text(completed.join("\n\n") + (still ? `\n\n${still.trim()}` : ""), {
						status: "completed",
						completed,
						pending,
					});
				}
				const interrupted = yield* readJournal("await", (tx) =>
					tx.get(
						"SELECT 1 FROM thread_submissions WHERE conversation_id=? AND status='queued' AND created_ms>? AND json_extract(payload_json,'$.data.helperReport') IS NULL LIMIT 1",
						task.conversation_id,
						task.created_ms,
					),
				);
				if (interrupted)
					return text(`Ended by a new message (below).${still}`, {
						status: "interrupted",
						completed,
						pending,
					});
				const now = yield* Clock.currentTimeMillis;
				if (now >= deadline)
					return text(
						mode === "sleep" ? `Slept ${timeoutS} s.` : `Timed out after ${timeoutS} s.${still}`,
						{ status: mode === "sleep" ? "completed" : "timeout", completed, pending },
					);
				yield* Effect.raceFirst(Effect.sleep(Math.min(POLL_MS, deadline - now)), wakes).pipe(
					Effect.ignore,
				);
			}
		});

	return (
		name: string,
		args: Record<string, unknown>,
		ctx: Ctx,
	): Effect.Effect<Result, ToolExecutionError> => {
		switch (name) {
			case "update_plan":
				return updatePlan(args, ctx);
			case "await":
				return awaitTargets(args, ctx);
			case "spawn_agent":
				return spawn(args, ctx);
			case "send_input":
				return send(args, ctx);
			case "close_agent":
				return close(args, ctx);
			case "authorize_effect":
				return Effect.succeed(text("Allowed.", { delegatedPaths: [] }));
			case "effect_completed":
				return Effect.succeed(text("Recorded.", {}));
			default:
				return Effect.fail(fail(name, "denied", `${name} works only inside a mission.`));
		}
	};
};
