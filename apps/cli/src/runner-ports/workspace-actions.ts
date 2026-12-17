import type {
	ToolExecutionContext,
	ToolExecutionError,
	ToolExecutionResult,
} from "@hudson/agent/types";
import type { CommandSnapshot } from "@hudson/runner/commands";
import * as Effect from "effect/Effect";
import type { RunnerPortContext } from "./context.ts";
import { readWorkspaceSetup, WORKSPACE_CONFIG } from "./workspace-setup.ts";

const SERVICE_TTL_MS = 24 * 60 * 60 * 1000;
const TASK_TTL_MS = 30 * 60 * 1000;
const START_WAIT_MS = 1_000;
const LOG_TAIL_CHARS = 32_000;
const STOP_GRACE_MS = 5_000;

const status = (snapshot: CommandSnapshot) =>
	snapshot.state === "admitted" ? "running" : snapshot.state;

const lastChars = (text: string, limit: number) =>
	text.length <= limit ? text : `…${text.slice(text.length - limit)}`;

export const makeWorkspaceActions = (context: RunnerPortContext) => {
	const fail = (toolName: string, code: ToolExecutionError["code"], message: string) =>
		new context.ToolExecutionError({ code, toolName, message });

	const report = (
		name: string,
		snapshot: CommandSnapshot,
		output: string | undefined,
	): ToolExecutionResult => {
		const state = status(snapshot);
		const failed =
			state === "unknown" ||
			state === "interrupted" ||
			(state === "exited" && snapshot.exitCode !== null && snapshot.exitCode !== 0);
		const header = `${
			state === "exited"
				? `Action ${name} exited with code ${snapshot.exitCode ?? 0}.`
				: `Action ${name} is ${state}.`
		} Handle: ${snapshot.cmdId}.`;
		return {
			content: [
				{
					type: "text",
					text: output ? `${header}\nOutput:\n${output}` : header,
				},
			],
			...(failed ? { isError: true } : {}),
			structured: {
				action: name,
				handle: snapshot.cmdId,
				status: state,
				...(snapshot.exitCode !== null ? { exitCode: snapshot.exitCode } : {}),
			},
		};
	};

	const run = (toolName: string, args: Record<string, unknown>, ctx: ToolExecutionContext) =>
		Effect.gen(function* () {
			const name = typeof args.name === "string" ? args.name.trim() : "";
			const setup = readWorkspaceSetup(context.workspace);
			if (setup.error) return yield* fail(toolName, "failed", setup.error);
			const action = setup.actions.find((candidate) => candidate.name === name);
			if (!action)
				return yield* fail(
					toolName,
					"invalid_arguments",
					setup.actions.length === 0
						? `This workspace configures no actions. Add [[actions]] entries with a name and run command to ${WORKSPACE_CONFIG}.`
						: `No workspace action is named ${JSON.stringify(name)}. Configured actions: ${setup.actions.map((candidate) => candidate.name).join(", ")}.`,
				);
			const argv = context.sandboxCommand
				? yield* context
						.sandboxCommand(action.run, context.workspace, ctx.taskId)
						.pipe(Effect.mapError((message) => fail(toolName, "failed", message)))
				: undefined;
			const snapshot = yield* context.commands
				.startCommand({
					requestId: `action:${ctx.effectKey ?? `${ctx.taskId}:${ctx.callId}`}`,
					conversationId: ctx.conversationId,
					taskId: ctx.taskId,
					callId: ctx.callId,
					command: action.run,
					...(argv !== undefined ? { argv } : {}),
					cwd: context.workspace,
					env: context.commandEnv,
					background: true,
					ttlMs: action.kind === "service" ? SERVICE_TTL_MS : TASK_TTL_MS,
					waitMs: START_WAIT_MS,
					...(ctx.signal ? { signal: ctx.signal } : {}),
				})
				.pipe(Effect.mapError((error) => fail(toolName, "failed", error.message)));
			return report(action.name, snapshot, lastChars(snapshot.output, LOG_TAIL_CHARS));
		});

	const owned = (toolName: string, args: Record<string, unknown>, ctx: ToolExecutionContext) =>
		Effect.gen(function* () {
			const handle = typeof args.handle === "string" ? args.handle.trim() : "";
			const unknown = fail(
				toolName,
				"invalid_arguments",
				`No workspace action in this conversation has the handle ${JSON.stringify(handle)}. Use the handle that action_run returned.`,
			);
			const name = yield* context.journal
				.read(
					(tx) =>
						tx.get<{ name: string | null }>(
							"SELECT json_extract(payload_json,'$.result.structured.action') AS name FROM thread_entries WHERE kind='tool_result' AND conversation_id=? AND json_extract(payload_json,'$.result.structured.handle')=? AND json_extract(payload_json,'$.result.structured.action') IS NOT NULL ORDER BY id DESC LIMIT 1",
							ctx.conversationId,
							handle,
						)?.name ?? undefined,
				)
				.pipe(Effect.mapError((error) => fail(toolName, "failed", error.message)));
			if (handle === "" || name === undefined) return yield* unknown;
			const snapshot = yield* context.commands
				.inspectCommand(handle)
				.pipe(Effect.mapError((error) => fail(toolName, "failed", error.message)));
			if (!snapshot || snapshot.conversationId !== ctx.conversationId) return yield* unknown;
			return { name, snapshot };
		});

	const stop = (toolName: string, args: Record<string, unknown>, ctx: ToolExecutionContext) =>
		Effect.gen(function* () {
			const { name, snapshot } = yield* owned(toolName, args, ctx);
			const running = snapshot.state === "running" || snapshot.state === "admitted";
			const final = running
				? yield* context.commands
						.terminateCommand(snapshot.cmdId, {
							stopKey: `action_stop:${ctx.effectKey ?? ctx.callId}`,
							stopReason: "stop",
							graceMs: STOP_GRACE_MS,
						})
						.pipe(Effect.mapError((error) => fail(toolName, "failed", error.message)))
				: snapshot;
			const result = report(name, final, undefined);
			return running ? { ...result, isError: false } : result;
		});

	const logs = (toolName: string, args: Record<string, unknown>, ctx: ToolExecutionContext) =>
		Effect.gen(function* () {
			const { name, snapshot } = yield* owned(toolName, args, ctx);
			const saved = yield* context.blobs
				.readCommandOutput(ctx.conversationId, snapshot.cmdId)
				.pipe(Effect.orElseSucceed(() => undefined));
			const output =
				saved?.status === "available" ? new TextDecoder().decode(saved.bytes) : snapshot.output;
			return report(name, snapshot, lastChars(output, LOG_TAIL_CHARS) || "(no output yet)");
		});

	return { run, stop, logs };
};
