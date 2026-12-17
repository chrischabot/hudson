import type { AgentKind } from "../packages/agent/src/types.ts";

interface RoleSpec {
	readonly id: string;
	readonly kind: AgentKind;
	readonly model: string;
	readonly family?: "utility" | "vision";
	readonly helperShape?: "reviewer";
	readonly noTools?: boolean;
	readonly overlayVariant?: boolean;
}

export const ROLES: readonly RoleSpec[] = [
	{ id: "thread", kind: "thread", model: "gpt-5" },
	{ id: "thread-reasoning", kind: "thread", model: "gpt-5.2", overlayVariant: true },
	{
		id: "thread-utility",
		kind: "thread",
		model: "gpt-5-mini",
		family: "utility",
		overlayVariant: true,
	},
	{ id: "thread-vision", kind: "thread", model: "gpt-5", family: "vision", overlayVariant: true },
	{ id: "helper", kind: "helper", model: "gpt-5" },
	{
		id: "helper-reviewer",
		kind: "helper",
		model: "gpt-5",
		helperShape: "reviewer",
		noTools: true,
	},
	{ id: "ops", kind: "ops", model: "gpt-5" },
	{ id: "mission", kind: "mission", model: "gpt-5" },
	{ id: "chief", kind: "chief", model: "gpt-5" },
	{ id: "manager", kind: "manager", model: "gpt-5" },
	{ id: "staff", kind: "staff", model: "gpt-5" },
	{ id: "errand", kind: "errand", model: "gpt-5" },
];
