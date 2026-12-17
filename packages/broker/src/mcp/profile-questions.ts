import { brokerFault, brokerPreEffectFault } from "../errors.ts";
import {
	MCP_LEGACY_ELICITATION_ERROR_CODE,
	type McpServerTransportPort,
	type McpTransportCallResult,
} from "./types.ts";

type Row = Record<string, unknown>;
type CallOptions = Parameters<McpServerTransportPort["callTool"]>[2];
type Answer = Parameters<NonNullable<McpServerTransportPort["answerElicitation"]>>[0];
type Elicitation = Extract<McpTransportCallResult, { kind: "legacy_elicitation" }>["elicitation"];
type ActiveCall = {
	readonly owner: symbol;
	readonly server: string;
	readonly options: CallOptions;
	readonly timeoutMs: number;
	readonly controller: AbortController;
	readonly result: Promise<McpTransportCallResult>;
	next: PromiseWithResolvers<McpTransportCallResult>;
	waiting: { readonly id: string | number; readonly state: string } | undefined;
	round: number;
	timer: ReturnType<typeof setTimeout> | undefined;
};
const record = (value: unknown): value is Row =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const question = (params: Row): Elicitation | undefined => {
	if (typeof params.message !== "string") return;
	const message = params.message;
	if (params.mode === "url" && typeof params.url === "string")
		return { mode: "url", message, url: params.url };
	if (
		(params.mode === "form" || params.mode === "openai/form" || params.mode === "openaiForm") &&
		record(params.requestedSchema) &&
		record(params.requestedSchema.properties)
	) {
		const { properties, required } = params.requestedSchema;
		if (
			required !== undefined &&
			(!Array.isArray(required) || !required.every((name) => typeof name === "string"))
		)
			return;
		return { mode: "form", message, fields: properties, ...(required ? { required } : {}) };
	}
	return;
};

export function profileQuestions(send: (message: Row) => void) {
	const active = new Set<ActiveCall>();
	const stage = async (call: ActiveCall, signal: AbortSignal) => {
		const stop = () => call.controller.abort();
		if (signal.aborted) stop();
		signal.addEventListener("abort", stop, { once: true });
		call.timer = setTimeout(stop, call.timeoutMs);
		try {
			return await Promise.race([call.result, call.next.promise]);
		} finally {
			clearTimeout(call.timer);
			signal.removeEventListener("abort", stop);
		}
	};
	const start = (
		owner: symbol,
		server: string,
		options: CallOptions,
		timeoutMs: number,
		signal: AbortSignal,
		invoke: (signal: AbortSignal) => Promise<McpTransportCallResult>,
	) => {
		const controller = new AbortController();
		const result = invoke(controller.signal);
		const call: ActiveCall = {
			owner,
			server,
			options,
			controller,
			timeoutMs,
			result,
			round: 0,
			next: Promise.withResolvers<McpTransportCallResult>(),
			timer: undefined,
			waiting: undefined,
		};
		active.add(call);
		const clear = () => {
			active.delete(call);
			clearTimeout(call.timer);
			if (call.waiting)
				send({ id: call.waiting.id, result: { action: "cancel", content: null, _meta: null } });
		};
		void result.then(clear, clear);
		return stage(call, signal);
	};
	const receive = (id: unknown, params: unknown, thread: string | undefined) => {
		if (typeof id !== "string" && typeof id !== "number") return false;
		if (!thread || !record(params) || thread !== params.threadId) return false;
		const matching = [...active].filter(
			(call) => call.server === params.serverName && !call.waiting,
		);
		const [call] = matching;
		if (!call || matching.length !== 1 || !call.options?.callId || !call.options.threadId)
			return false;
		const elicitation = question(params);
		if (!elicitation) return false;
		const state = crypto.randomUUID();
		call.round++;
		call.waiting = { id, state };
		call.next.resolve({
			kind: "legacy_elicitation",
			code: MCP_LEGACY_ELICITATION_ERROR_CODE,
			requestState: state,
			message: elicitation.message,
			elicitation,
		});
		return true;
	};
	const answer = (owner: symbol, input: Answer, signal: AbortSignal) => {
		const call = [...active].find((c) => c.waiting && c.waiting.state === input.requestState);
		if (!call?.waiting)
			throw brokerPreEffectFault("not_found", {}, "This Codex request is no longer open.");
		if (
			owner !== call.owner ||
			call.options?.callId !== input.callId ||
			call.options?.threadId !== input.threadId ||
			call.round !== input.round
		)
			throw brokerFault(
				"denied",
				{},
				{ message: "The answer belongs to a different MCP request." },
			);
		const { id } = call.waiting;
		call.next = Promise.withResolvers<McpTransportCallResult>();
		call.waiting = undefined;
		send({
			id,
			result: {
				action: input.action,
				content: input.action === "accept" ? (input.content ?? null) : null,
				_meta: null,
			},
		});
		return stage(call, signal);
	};
	const close = (owner: symbol) => {
		for (const call of active) if (call.owner === owner) call.controller.abort();
	};
	return { start, receive, answer, close };
}
