import { canonicalJson } from "@hudson/protocol/canonical";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { usageText } from "../usage.ts";
import { withOwnerCall } from "./audit.ts";
import {
	emitOutput,
	readFlagValue,
	stripFlags,
	type VerbHandler,
	type VerbHandlers,
	writeErrLine,
} from "./support.ts";

const USAGE = usageText("events");

const VALUE_FLAGS = new Set(["--account", "--project", "--config", "--rule"]);
const BOOL_FLAGS = new Set(["--json"]);

type Request = { readonly method: string; readonly params: Record<string, unknown> };

const json = (raw: string | undefined) =>
	raw === undefined ? undefined : (JSON.parse(raw) as unknown);

const eventsRequest = (
	positionals: readonly string[],
	args: readonly string[],
	homeAccount: string | undefined,
): Request | undefined => {
	const project = readFlagValue(args, "--project");
	const account =
		readFlagValue(args, "--account") ?? (project === undefined ? homeAccount : undefined);
	if ((account === undefined) === (project === undefined)) return undefined;
	const target = account ? { kind: "account", id: account } : { kind: "project", id: project };
	const [op, a, b, c, d, ...extra] = positionals;
	if (extra.length > 0) return undefined;
	const call = (method: string, params: Record<string, unknown> = {}) => ({
		method,
		params: { target, ...params },
	});
	switch (op) {
		case "sources":
			return a ? undefined : call("events.sources.list");
		case "add":
			return a && !b
				? call("events.source.create", {
						provider: a,
						config: json(readFlagValue(args, "--config")) ?? {},
						consent: true,
					})
				: undefined;
		case "pause":
		case "resume":
			return a && !b
				? call("events.source.update", { sourceId: a, state: op === "pause" ? "paused" : "active" })
				: undefined;
		case "rotate":
			return a && !b ? call("events.source.rotate", { sourceId: a }) : undefined;
		case "remove":
			return a && !b ? call("events.source.remove", { sourceId: a }) : undefined;
		case "rules":
			return a ? undefined : call("events.rules.list");
		case "rule": {
			if (!a || !b || !c || !d || !/^-?\d+$/u.test(b)) return undefined;
			const ruleId = readFlagValue(args, "--rule");
			return call("events.rule.put", {
				rule: {
					kind: a,
					priority: Number(b),
					match: json(c),
					action: json(d),
					...(ruleId ? { ruleId } : {}),
				},
			});
		}
		case "unrule":
			return a && !b ? call("events.rule.remove", { ruleId: a }) : undefined;
		case "groups":
			return a ? undefined : call("events.groups.list");
		case "ack":
			return a && b && !c ? call("events.group.ack", { groupIds: [a], outcome: b }) : undefined;
		default:
			return undefined;
	}
};

const humanLine = (op: string, result: Record<string, unknown>): string => {
	if (op === "sources") {
		const sources = (result.sources ?? []) as readonly Record<string, unknown>[];
		return sources.length === 0
			? "No event sources."
			: sources
					.map((s) => {
						const health = s.health as { coverage?: string; received24h?: number };
						return `${s.sourceId}  ${s.provider}  ${s.state}  ${health.coverage}  ${health.received24h ?? 0} today`;
					})
					.join("\n");
	}
	if (op === "add" || op === "rotate") {
		const setup = result.setup as { hookUrl?: string; secret?: string; steps?: readonly string[] };
		return [
			...(result.sourceId ? [`Created ${String(result.sourceId)}.`] : []),
			`Hook URL: ${setup.hookUrl}`,
			`Signing secret: ${setup.secret}`,
			...(setup.steps ?? []).map((step) => `  ${step}`),
		].join("\n");
	}
	if (op === "rules") {
		const rules = (result.rules ?? []) as readonly Record<string, unknown>[];
		return rules.length === 0
			? "No event rules."
			: rules
					.map((r) => `${r.ruleId}  ${r.kind}  p${r.priority}  ${canonicalJson(r.match)}`)
					.join("\n");
	}
	if (op === "groups") {
		const groups = (result.groups ?? []) as readonly Record<string, unknown>[];
		return groups.length === 0
			? "No event groups."
			: groups
					.map(
						(g) => `${g.groupId}  s${g.severity}  ${g.urgency}  ${g.state}  ${g.count}  ${g.title}`,
					)
					.join("\n");
	}
	return canonicalJson(result);
};

const eventsVerb: VerbHandler = withOwnerCall(async (call, { args, io, json: asJson }) => {
	const positionals = stripFlags(args, VALUE_FLAGS, BOOL_FLAGS);
	const homeAccount =
		positionals.length > 0 &&
		readFlagValue(args, "--account") === undefined &&
		readFlagValue(args, "--project") === undefined
			? (
					(await call("account.read", { view: "overview", limit: 1 })).rows as
						| readonly { readonly id?: unknown }[]
						| undefined
				)?.[0]?.id
			: undefined;
	let request: Request | undefined;
	try {
		request = eventsRequest(
			positionals,
			args,
			typeof homeAccount === "string" ? homeAccount : undefined,
		);
	} catch {
		request = undefined;
	}
	if (!request) {
		writeErrLine(io, USAGE);
		return processExitCodes.usage;
	}
	const result = await call(request.method, request.params);
	emitOutput(io, asJson, result, humanLine(positionals[0] ?? "", result));
	return processExitCodes.clean;
}, 60000);

export const eventsVerbs = { events: eventsVerb } satisfies VerbHandlers;
