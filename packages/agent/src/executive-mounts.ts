import { BROWSER_OPERATOR_PAGE_TOOLS } from "@hudson/protocol/browser-operator";

export const browserOperatorNames: readonly string[] = [
	"status",
	"tabs",
	"extract",
	...BROWSER_OPERATOR_PAGE_TOOLS,
].map((name) => `browser_${name}`);
export const historyNames = ["history_search", "history_read", "memory_read"];
const askNames = ["work_find", "work_message"];
const frontstage = [
	"candidate_inbox",
	"candidate_promote",
	"project_snapshot",
	...historyNames,
	"inspect_backstage",
	"prd_update",
	"checklist_update",
	"goal_update",
	"memory_write",
	"requested_briefing",
	"owner_status_update",
	"decision_propose",
	"mission_dispatch",
	...askNames,
	"brief_update",
	"plan_page",
	"team_propose",
	"staff_hire",
	"staff_charter_update",
	"schedule_set",
	"tool_search",
	"events_ack",
	"events_snooze",
	"events_mute",
	"events_subscribe",
	"events_unsubscribe",
	"events_policy",
	"events_record",
	"ui_render",
	"html_render",
	"suggest_replies",
	"space_list",
	"space_get",
	"space_create",
	"space_update",
	"space_query",
	"space_mutate",
	"space_delete",
	"timer_create",
	"timer_list",
	"timer_cancel",
	"report_problem",
];
const connectorNames = ["connector_read", "connector_prepare", "connector_reconcile"];
const workspaceReads = ["read", "grep", "list_files", "tool_search"];
const helperExploring = [
	"exec_command",
	"write_stdin",
	...workspaceReads,
	"call_tool",
	"await",
	"workspace_status",
	"workspace_diff",
	"code_intel",
];
const helperMounts: Readonly<Record<string, readonly string[]>> = {
	"helper:explorer": helperExploring,
	"helper:verifier": helperExploring,
	"helper:specialist": helperExploring,
	"helper:worker": [
		...helperExploring,
		"apply_patch",
		"workspace_handoff",
		"workspace_sync",
		"action_run",
		"action_logs",
		"action_stop",
	],
	"helper:browser": browserOperatorNames,
	"helper:companion": [
		"board_read",
		"board_edit",
		"picture_make",
		...workspaceReads,
		"view_image",
		"report_problem",
	],
	"helper:reviewer": ["read", "grep", "exec_command", "await"],
};
export function executiveMount(role: string): readonly string[] | undefined {
	const helper = helperMounts[role];
	if (helper) return helper;
	switch (role) {
		case "manager":
		case "project-manager":
			return frontstage;
		case "chief":
		case "chief-of-staff":
			return frontstage.map((name) => (name === "project_snapshot" ? "account_snapshot" : name));
		case "dream":
			return [...historyNames, "memory_write"];
		case "helper":
			return helperMounts["helper:worker"];
		case "staff":
		case "quarantined_reader":
			return [];
		case "ops":
			return [
				"mission_dispatch",
				"mission_steer",
				"mission_cancel",
				"candidate_inbox",
				"candidate_filter",
				...connectorNames,
				"spawn_agent",
				"fast_path",
				"prepare_commit",
				"fast_path_finish",
				"history_search",
				"history_read",
				"report_problem",
			];
		case "mission":
			return [
				"work_create",
				"work_assign",
				"work_review_assign",
				"work_close",
				"mission_settle",
				"mission_artifact_read",
				...connectorNames,
				"spawn_agent",
				"await",
				"send_input",
				"close_agent",
				"effect_receipts",
				"mission_effect",
				...askNames,
				"history_search",
				"history_read",
				"report_problem",
			];
		case "assigned_staff":
			return [
				"work_evidence",
				"mission_artifact_publish",
				"strategic_candidate",
				"history_search",
				"connector_read",
				"review_artifact",
				"work_review",
				...workspaceReads,
				"view_image",
				"compare_paths",
				"apply_patch",
				"spawn_agent",
				"send_input",
				"await",
				"close_agent",
				"report_problem",
			];
		case "leaf":
		case "reviewer":
			return [
				"mission_artifact_publish",
				...(role === "reviewer" ? ["mission_artifact_read", "work_review"] : []),
				...workspaceReads,
				"compare_paths",
				"send_input",
				"await",
				"view_image",
				"report_problem",
				...(role === "leaf" ? ["apply_patch", "connector_read"] : []),
			];
		default:
			return undefined;
	}
}

// invariant(mission-control-05): a builder may read the file it was asked to change, and Home names this tool only for missions that carry requested changes.
const revisers = new Set(["leaf", "assigned_staff"]);
const OWN_CEILING = ["staff:assigned_staff", "helper:helper:browser"];
export function resolveExecutiveAllowedNames(
	kind: string,
	principalRole?: string,
): readonly string[] | undefined {
	const effectiveKind = OWN_CEILING.includes(`${kind}:${principalRole}`)
		? (principalRole ?? kind)
		: kind;
	const ceilings = [executiveMount(effectiveKind), executiveMount(principalRole ?? kind)].filter(
		(names): names is readonly string[] => names !== undefined,
	);
	const names = ceilings[0]?.filter((name) => ceilings.every((ceiling) => ceiling.includes(name)));
	return names && revisers.has(principalRole ?? kind) ? [...names, "mission_artifact_read"] : names;
}
