import type { ToolPortHandler } from "@hudson/agent/tools";
import { ToolExecutionError, type ToolExecutionResult } from "@hudson/agent/types";
import type { PolicySnapshot } from "@hudson/policy/snapshot";
import { IsoDateTime } from "@hudson/protocol/fields";
import { OwnerRuleIdString } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { record } from "./guard-context.ts";
import { requestIdFor, ulidFrom } from "./policy-ids.ts";

export interface SettingsCall {
	readonly conversationId: number;
	readonly taskId: number;
	readonly runStart: number;
	readonly effectKey: string;
	readonly sourceEntry?: number;
}

export const settingsCall = (params: unknown): SettingsCall | undefined => {
	const p = record(params);
	return typeof p.conversationId === "number" &&
		typeof p.taskId === "number" &&
		typeof p.runStart === "number" &&
		typeof p.effectKey === "string"
		? {
				conversationId: p.conversationId,
				taskId: p.taskId,
				runStart: p.runStart,
				effectKey: p.effectKey,
				...(typeof p.sourceEntry === "number" ? { sourceEntry: p.sourceEntry } : {}),
			}
		: undefined;
};

export const settingTarget = (toolName: string, args: Record<string, unknown>) =>
	toolName === "call_tool" && typeof args.name === "string" && args.name.length > 0
		? { toolName: args.name, args: record(args.arguments) }
		: { toolName, args };

const ruleIdentifier = Schema.is(OwnerRuleIdString);

export const citedEntry = (value: unknown, runStart: number) => {
	if (value === "current") return runStart;
	return typeof value === "string" &&
		/^[1-9]\d*$/u.test(value) &&
		Number.isSafeInteger(Number(value))
		? Number(value)
		: undefined;
};

const timestamp = Schema.is(IsoDateTime);
export const preauthProposal = (
	thread: string,
	args: Record<string, unknown>,
	sourceEntry: number,
	now: number,
) => {
	const terms = typeof args.terms === "string" ? args.terms.trim() : "";
	if (
		!terms ||
		!/^[a-zA-Z0-9_.:@/-]+$/u.test(terms) ||
		terms.length > 200 ||
		(args.scope !== undefined && args.scope !== "thread" && args.scope !== "account")
	)
		return;
	const scope =
		args.scope === "account" ? { kind: "account" as const } : { kind: "thread" as const, thread };
	const expiresAt = args.expires_at;
	if (expiresAt !== undefined && (!timestamp(expiresAt) || !(Date.parse(expiresAt) > now))) return;
	const base = {
		scope,
		sourceEntry: String(sourceEntry),
		...(expiresAt !== undefined ? { expiresAt } : {}),
	};
	if (args.kind === "spend") {
		if (
			!terms.startsWith("merchant:") ||
			terms === "merchant:" ||
			typeof args.max_minor !== "number" ||
			!Number.isSafeInteger(args.max_minor) ||
			args.max_minor < 1 ||
			typeof args.currency !== "string" ||
			!/^[a-zA-Z]{3}$/u.test(args.currency)
		)
			return;
		return {
			...base,
			kind: "spend" as const,
			merchants: [terms],
			perAction: { minor: args.max_minor, currency: args.currency.toUpperCase() },
		};
	}
	if (args.max_minor !== undefined || args.currency !== undefined) return;
	if (args.kind === "send") return { ...base, kind: "send" as const, channel: terms };
	if (args.kind === "action") return { ...base, kind: "action" as const, pattern: terms };
	return;
};

export const ownerDirective = (
	proposal: NonNullable<ReturnType<typeof preauthProposal>>,
	words: string,
) => {
	const limit =
		proposal.kind === "spend"
			? ` ${proposal.merchants[0]} up to ${proposal.perAction.minor} ${proposal.perAction.currency} minor units`
			: proposal.kind === "send"
				? ` ${proposal.channel}`
				: ` ${proposal.pattern}`;
	const scope = proposal.scope.kind === "thread" ? "in this thread" : "for this account";
	const until = proposal.expiresAt === undefined ? "" : ` until ${proposal.expiresAt}`;
	const body = `${proposal.kind}${limit} ${scope}${until}`;
	const statement = words.trim();
	if (!/^(?:please )?preauthori[sz]e /iu.test(statement) || words.length > 400) return false;
	const requested = statement.replace(/^(?:please )?preauthori[sz]e /iu, "");
	return requested === body || requested === `${body}.`;
};

export const makeSettingsPort = (input: {
	readonly ask: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<Option.Option<unknown>>;
	readonly threadId: string;
	readonly invalidate: () => void;
	readonly runStart: (taskId: number) => Effect.Effect<number | undefined>;
	readonly current: (taskId: number) => Effect.Effect<Option.Option<PolicySnapshot>>;
}): ToolPortHandler => {
	const failWith = (toolName: string, code: ToolExecutionError["code"], message: string) =>
		new ToolExecutionError({ code, toolName, message });
	const settingsCallFor = (name: string, ctx: Parameters<ToolPortHandler>[2]) =>
		Effect.gen(function* () {
			if (ctx.effectKey === undefined)
				return yield* failWith(name, "unavailable", "Settings changes need a durable effect key.");
			const runStart = yield* input.runStart(ctx.taskId);
			if (runStart === undefined)
				return yield* failWith(
					name,
					"unavailable",
					"Settings can only change during an active run.",
				);
			return { effectKey: ctx.effectKey, runStart };
		});

	const askHost = (name: string, method: string, params: Record<string, unknown>) =>
		input.ask(method, params).pipe(
			Effect.flatMap(
				Option.match({
					onNone: () =>
						Effect.fail(
							failWith(name, "unavailable", "The host could not be reached to change settings."),
						),
					onSome: (value) => Effect.succeed(record(value)),
				}),
			),
			Effect.flatMap((reply) =>
				reply.applied === false
					? Effect.fail(
							failWith(
								name,
								"denied",
								reply.code === "access_fixed"
									? "The owner fixed this agent's access. Nothing was changed."
									: "Only the owner can make this change. Nothing was changed.",
							),
						)
					: Effect.succeed(reply),
			),
		);

	const text = (value: string, structured: Record<string, unknown>): ToolExecutionResult => ({
		content: [{ type: "text", text: value }],
		structured,
	});

	return (name, args, ctx) =>
		Effect.gen(function* () {
			const { effectKey, runStart } = yield* settingsCallFor(name, ctx);
			input.invalidate();
			const base = {
				threadId: input.threadId,
				conversationId: ctx.conversationId,
				requestId: requestIdFor(effectKey),
			};
			if (name === "access_set") {
				const scope = args.scope ?? "thread";
				if (scope !== "thread" && scope !== "run")
					return yield* failWith(name, "invalid_arguments", "Use thread or run scope.");
				if (typeof args.reason !== "string" || !args.reason.trim())
					return yield* failWith(
						name,
						"invalid_arguments",
						"Give a nonblank reason for this access change.",
					);
				const roots = [];
				if (args.roots !== undefined) {
					if (!Array.isArray(args.roots))
						return yield* failWith(name, "invalid_arguments", "Give a list of absolute roots.");
					for (const path of args.roots) {
						if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0"))
							return yield* failWith(
								name,
								"invalid_arguments",
								"Every root must be an absolute path.",
							);
						roots.push({ path, access: "write" as const });
					}
				}
				if (typeof args.level !== "string" && roots.length === 0)
					return yield* failWith(name, "invalid_arguments", "Give a level or absolute roots.");
				const reply = yield* askHost(name, "policy.access.set", {
					...base,
					scope,
					reason: String(args.reason ?? ""),
					effectKey,
					...(scope === "run" ? { runStart } : {}),
					proposal: {
						...(typeof args.level === "string" ? { level: args.level } : {}),
						...(roots.length > 0 ? { add: { roots } } : {}),
					},
				});
				input.invalidate();
				return text(`Access set to ${String(record(reply.setting).level)} for this ${scope}.`, {
					applied: true,
					setting: reply.setting,
				});
			}
			if (name === "rules_set") {
				const ruleId = typeof args.rule_id === "string" ? args.rule_id : undefined;
				const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
				if (args.action !== "add" && !ruleIdentifier(ruleId))
					return yield* failWith(
						name,
						"invalid_arguments",
						"Give a valid rule_id to update or remove.",
					);
				if (args.action === "add" && ruleId !== undefined)
					return yield* failWith(
						name,
						"invalid_arguments",
						"Use update to change an existing rule_id.",
					);
				if (typeof args.reason !== "string" || !args.reason.trim() || args.reason.length > 400)
					return yield* failWith(
						name,
						"invalid_arguments",
						"Give a reason from 1 to 400 characters.",
					);
				if (args.action !== "remove" && pattern.length === 0)
					return yield* failWith(name, "invalid_arguments", "Give the tool the rule matches.");
				if (args.action !== "add") {
					const existing = yield* input.current(ctx.taskId);
					if (
						Option.isNone(existing) ||
						!existing.value.rules.some(
							(rule) =>
								rule.id === ruleId &&
								rule.scope.kind === "thread" &&
								rule.scope.thread === input.threadId,
						)
					)
						return yield* failWith(
							name,
							"invalid_arguments",
							"No matching rule_id exists in this thread.",
						);
				}
				const id = args.action === "update" && ruleId ? ruleId : `rs_${ulidFrom(effectKey)}`;
				const reply = yield* askHost(name, "policy.rules.set", {
					...base,
					runStart,
					taskId: ctx.taskId,
					effectKey,
					...(args.action === "remove"
						? { removeId: ruleId }
						: {
								proposal: {
									id,
									statement: args.reason,
									scope: { kind: "thread", thread: input.threadId },
									match: { tools: [pattern] },
									effect:
										args.effect === "deny" ? "deny" : args.effect === "ask" ? "ask" : "notify",
									except: [],
								},
							}),
				});
				input.invalidate();
				return args.action === "remove"
					? text(`Removed rule ${ruleId}.`, { applied: true, rev: reply.rev, removed: ruleId })
					: text(`Saved rule ${id} at revision ${String(reply.rev)}.`, {
							applied: true,
							rev: reply.rev,
							ruleId: id,
						});
			}
			const sourceEntry = citedEntry(args.entry_id, runStart);
			if (sourceEntry === undefined)
				return yield* failWith(
					name,
					"invalid_arguments",
					"Give the owner's entry_id or current for the active owner entry.",
				);
			if (
				preauthProposal(input.threadId, args, sourceEntry, yield* Clock.currentTimeMillis) ===
				undefined
			)
				return yield* failWith(
					name,
					"invalid_arguments",
					"Give exact terms and a future expires_at if set. Spend requires merchant:<id>, max_minor and currency.",
				);
			const reply = yield* askHost(name, "policy.preauth.set", {
				...base,
				taskId: ctx.taskId,
				runStart,
				effectKey,
				sourceEntry,
			});
			return text(`Recorded the owner's ${String(args.kind)} preauthorisation.`, {
				applied: true,
				rev: reply.rev,
			});
		});
};
