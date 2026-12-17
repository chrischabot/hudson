import { canonicalJson } from "@hudson/protocol/canonical";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { usageText } from "../usage.ts";
import { withOwnerCall } from "./audit.ts";
import {
	emitOutput,
	hasFlag,
	readFlagValue,
	readStdinBytes,
	stripFlags,
	type VerbHandler,
	type VerbHandlers,
	writeErrLine,
} from "./support.ts";

const USAGE = usageText("channel");

const VALUE_FLAGS = new Set(["--runtime", "--listener-host", "--stranger", "--limit", "--cursor"]);
const BOOL_FLAGS = new Set(["--json", "--send", "--secrets-stdin", "--steer", "--ambient"]);
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/u;

type Request = { readonly method: string; readonly params: Record<string, unknown> };

const optional = (key: string, value: string | undefined) =>
	value === undefined ? {} : { [key]: value };

const channelRequest = async (
	positionals: readonly string[],
	args: readonly string[],
	stdin: Parameters<typeof readStdinBytes>[0],
): Promise<Request | undefined> => {
	const [op = "list", a, b, c, d, e, ...extra] = positionals;
	if (extra.length > 0) return undefined;
	const binding = a;
	switch (op) {
		case "list":
			return a ? undefined : { method: "channel.bindings.list", params: {} };
		case "status":
			return binding && !b
				? { method: "channel.bindings.list", params: { status: { bindingId: binding } } }
				: undefined;
		case "connect": {
			if (!a || !b || c) return undefined;
			const secrets = hasFlag(args, "--secrets-stdin")
				? (JSON.parse(new TextDecoder().decode(await readStdinBytes(stdin))) as unknown)
				: {};
			if (typeof secrets !== "object" || secrets === null || Array.isArray(secrets))
				return undefined;
			return {
				method: "channel.binding.create",
				params: {
					platform: a,
					label: b,
					runtime: readFlagValue(args, "--runtime") ?? "local",
					secrets,
					...optional("listenerHost", readFlagValue(args, "--listener-host")),
					...optional("strangerPolicy", readFlagValue(args, "--stranger")),
				},
			};
		}
		case "check":
			return binding && !b
				? {
						method: "channel.binding.check",
						params: { bindingId: binding, ...(hasFlag(args, "--send") ? { send: true } : {}) },
					}
				: undefined;
		case "link":
			return binding && !b
				? { method: "channel.link.begin", params: { bindingId: binding } }
				: undefined;
		case "pause":
		case "resume":
			return binding && !b
				? {
						method: "channel.binding.update",
						params: { bindingId: binding, status: op === "pause" ? "paused" : "active" },
					}
				: undefined;
		case "remove":
			return binding && !b
				? { method: "channel.binding.remove", params: { bindingId: binding } }
				: undefined;
		case "identities":
			return binding && !b
				? { method: "channel.identities.list", params: { bindingId: binding } }
				: undefined;
		case "approve":
			return binding && b && !d
				? {
						method: "channel.identity.approve",
						params: {
							bindingId: binding,
							platformUserId: b,
							principalKind: "known_contact",
							...optional("display", c),
						},
					}
				: undefined;
		case "forget":
			return binding && b && !c
				? { method: "channel.identity.remove", params: { bindingId: binding, platformUserId: b } }
				: undefined;
		case "routes":
			return b
				? undefined
				: { method: "channel.routes.list", params: optional("bindingId", binding) };
		case "route":
			return binding && b && c && d
				? {
						method: "channel.route.put",
						params: {
							route: {
								bindingId: binding,
								matchKind: b,
								matchValue: c,
								targetKind: d,
								...optional("targetId", e),
								observeAmbient: hasFlag(args, "--ambient"),
								busyMode: hasFlag(args, "--steer") ? "steer" : "followUp",
							},
						},
					}
				: undefined;
		case "unroute":
			return binding && b && c && !d
				? {
						method: "channel.route.remove",
						params: { bindingId: binding, matchKind: b, matchValue: c },
					}
				: undefined;
		case "notices": {
			if (a) return undefined;
			const limit = readFlagValue(args, "--limit");
			if (limit !== undefined && !/^\d+$/u.test(limit)) return undefined;
			return {
				method: "channel.notices.list",
				params: {
					...(limit !== undefined ? { limit: Number(limit) } : {}),
					...optional("cursor", readFlagValue(args, "--cursor")),
				},
			};
		}
		case "quiet":
			if (a === "off" && !b)
				return { method: "channel.notify.preferences", params: { quietHours: null } };
			return a && b && HH_MM.test(a) && HH_MM.test(b) && !d
				? {
						method: "channel.notify.preferences",
						params: { quietHours: { start: a, end: b }, ...optional("timezone", c) },
					}
				: undefined;
		case "briefing":
			return a
				? undefined
				: { method: "chief.briefing", params: hasFlag(args, "--send") ? { dispatch: true } : {} };
		default:
			return undefined;
	}
};

const humanLine = (op: string, result: Record<string, unknown>): string => {
	if (op === "list" || op === "status") {
		const bindings = (result.bindings ?? []) as readonly Record<string, unknown>[];
		return bindings.length === 0
			? "No channels are connected."
			: bindings
					.map((b) => `${b.bindingId}  ${b.platform}  ${b.status}  ${b.label ?? ""}`.trimEnd())
					.join("\n");
	}
	if (op === "connect") {
		const binding = result.binding as Record<string, unknown>;
		const steps = ((result.setup as { steps?: readonly string[] } | undefined)?.steps ?? []).map(
			(step) => `  ${step}`,
		);
		return [`Connected ${binding.platform} as ${binding.bindingId}.`, ...steps].join("\n");
	}
	if (op === "link") return `${result.instructions} (code ${result.code})`;
	if (op === "notices") {
		const notices = (result.notices ?? []) as readonly Record<string, unknown>[];
		return notices.length === 0
			? "No notices."
			: notices
					.map((n) => `${n.noticeId}  ${n.urgency}  ${n.disposition}  ${n.markdown}`)
					.join("\n");
	}
	if (op === "briefing") {
		const briefing = result.briefing as { body?: string } | undefined;
		return briefing?.body ?? canonicalJson(result);
	}
	return canonicalJson(result);
};

const channelVerb: VerbHandler = withOwnerCall(async (call, { args, io, json }) => {
	const positionals = stripFlags(args, VALUE_FLAGS, BOOL_FLAGS);
	let request: Request | undefined;
	try {
		request = await channelRequest(positionals, args, io.stdin);
	} catch {
		request = undefined;
	}
	if (!request) {
		writeErrLine(io, USAGE);
		return processExitCodes.usage;
	}
	const result = await call(request.method, request.params);
	emitOutput(io, json, result, humanLine(positionals[0] ?? "list", result));
	return processExitCodes.clean;
}, 60000);

export const channelVerbs = { channel: channelVerb } satisfies VerbHandlers;
