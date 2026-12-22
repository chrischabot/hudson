import type { BrokerMethod } from "@hudson/protocol/bp";
import {
	BROWSER_OPERATOR_METHODS,
	BROWSER_OPERATOR_PAGE_TOOLS,
} from "@hudson/protocol/browser-operator";
import { type BrokerFault, brokerPreEffectFault } from "./errors.ts";

export type BrokerPrincipal =
	| "runner"
	| "browser_operator"
	| "remote_device"
	| "host"
	| "external_team";

const PRINCIPALS: readonly string[] = [
	"runner",
	"browser_operator",
	"remote_device",
	"host",
	"external_team",
] satisfies readonly BrokerPrincipal[];

const EXTERNAL_TEAM_ALLOWED_METHODS: readonly BrokerMethod[] = [];

export const isBrokerPrincipal = (value: string): value is BrokerPrincipal =>
	PRINCIPALS.includes(value);

const pageTool = (params: unknown) =>
	typeof params === "object" &&
	params !== null &&
	"tool" in params &&
	typeof params.tool === "string" &&
	BROWSER_OPERATOR_PAGE_TOOLS.includes(params.tool);

export function refusePrincipal(
	principal: BrokerPrincipal | undefined,
	method: Exclude<BrokerMethod, "hello">,
	params: unknown,
): BrokerFault | undefined {
	// invariant(mission-control-10): a browser operator holds page operations only, so payments, sign-ins, secrets, scripts, uploads and connections stay with the thread that asked.
	if (
		principal === "browser_operator" &&
		(!BROWSER_OPERATOR_METHODS.includes(method) || (method === "browser.call" && !pageTool(params)))
	)
		return brokerPreEffectFault(
			"denied",
			{ reason: "page_operations_only" },
			"A browser helper can only read and operate pages. Report what is needed to whoever asked.",
		);
	// invariant(07 §3.3): external_team turns are strictly confined to local workspace tools and denied all broker capabilities by default.
	if (principal === "external_team" && !EXTERNAL_TEAM_ALLOWED_METHODS.includes(method))
		return brokerPreEffectFault(
			"denied",
			{ reason: "external_team_allowlist_only" },
			"External team sessions cannot invoke broker capabilities.",
		);
	// invariant(03-host-broker §178): runners MUST NEVER call secrets.resolveForRemoteFill
	if (
		method === "secrets.resolveForRemoteFill" &&
		principal !== "remote_device" &&
		principal !== "host"
	)
		return brokerPreEffectFault(
			"denied",
			{ reason: "remote_device_call_only" },
			"secrets.resolveForRemoteFill is only permitted for authenticated remote device calls",
		);
	// invariant(03-host-broker §178): runners MUST NEVER call secrets.resolveForCommand
	if (method === "secrets.resolveForCommand" && principal !== "host")
		return brokerPreEffectFault(
			"denied",
			{ reason: "host_call_only" },
			"secrets.resolveForCommand is only permitted for authenticated host calls",
		);
	return undefined;
}
