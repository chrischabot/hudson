import { executiveMount, resolveExecutiveAllowedNames } from "@hudson/agent/executive-tools";
import { FIXED_TOOL_CATALOGUE } from "@hudson/agent/tools";
export const runtimeTools = [
	"timer_create",
	"timer_cancel",
	"timer_list",
	"notify",
	"report_problem",
	"send_files",
	"skills_draft",
	"skills_submit",
	"space_list",
	"space_get",
	"space_create",
	"space_update",
	"space_query",
	"space_mutate",
	"space_delete",
];

const roles = [
	"chief",
	"manager",
	"ops",
	"dream",
	"mission",
	"assigned_staff",
	"reviewer",
	"leaf",
	"helper",
	"helper:explorer",
	"helper:worker",
	"helper:verifier",
	"helper:reviewer",
	"helper:specialist",
];
const fixed = Object.values(FIXED_TOOL_CATALOGUE).filter((tool) => tool.namespace !== "fixtures");
const ordinary = [
	...fixed.filter((tool) => tool.namespace !== "presentation").map((tool) => tool.name),
	...runtimeTools,
	"exec",
].sort();
export const requiredByRole: Readonly<Record<string, readonly string[]>> = {
	direct: ordinary,
	errand: ordinary,
	...Object.fromEntries(
		roles.map((role) => {
			const names =
				role === "helper"
					? resolveExecutiveAllowedNames("helper", "helper:explorer")
					: executiveMount(role);
			if (!names) throw new Error(`Missing tool configuration for ${role}.`);
			return [role, [...new Set(names)].sort()];
		}),
	),
};
export const requiredToolResults = [
	...new Set([...fixed.map((tool) => tool.name), ...Object.values(requiredByRole).flat()]),
].sort();

type Outcomes = Partial<Record<"failed" | "bounded" | "saved", Readonly<Record<string, number>>>>;

export const expectedAgentOutcomes: Readonly<Record<string, Outcomes>> = {
	"broker/web-reading.test.ts": { failed: { web_fetch: 2 }, saved: { web_structured: 2 } },
	"broker/browser-tools.test.ts": {
		failed: { browser_pdf: 2, browser_demonstrate: 2, browser_handoff: 2, browser_fill: 2 },
	},
	"broker/workspace-journeys.test.ts": { failed: { publish: 2 } },
	"broker/codex-profile.test.ts": { failed: { server_remove: 2, journal__find: 2 } },
	"broker/paged-mcp.test.ts": {
		failed: {
			tool_search: 2,
			web_fetch: 2,
			library__lookup: 2,
			server_add: 8,
			laboratory__echo: 2,
		},
		saved: { library__destinations: 2, annotated__destinations: 2 },
	},
	"broker/browser-pay.test.ts": { failed: { browser_pay: 5, browser_handoff: 1 } },
	"broker/forge-tools.test.ts": { failed: { change_request_merge: 2 } },
	"broker/gitlab-forge.test.ts": {
		failed: {
			change_request_read: 7,
			change_request_comment: 2,
			change_request_update: 2,
			change_request_merge: 5,
		},
	},
	"broker/workspace-review.test.ts": { failed: { publish: 1 } },
	"moves/thread-move.test.ts": { saved: { exec_command: 1 } },
	"runner/commands.test.ts": { saved: { exec_command: 1 } },
	"runner/workspace-tools.test.ts": {
		failed: { read: 2, compare_paths: 2, exec_command: 8, view_image: 2, write_stdin: 2 },
		bounded: { grep: 4, list_files: 2, write_stdin: 2 },
		saved: { read: 2, exec: 4, exec_command: 2 },
	},
	"runner/workspace-actions.test.ts": { failed: { action_run: 2, action_stop: 2, action_logs: 2 } },
	"runner/owner-tools.test.ts": {
		failed: {
			send_files: 2,
			browser_network: 2,
			browser_settings: 2,
			website_build: 2,
			website_run: 2,
		},
	},
	"runner/workspace-handoff.test.ts": { failed: { workspace_handoff: 1 } },
	"runner/workspace-sync.test.ts": { failed: { workspace_sync: 4 } },
	"runner/code-intel.test.ts": { failed: { code_intel: 4 } },
	"runner/agent-inventory.test.ts": { failed: { timer_list: 1, spawn_agent: 2 } },
	"inference/live-qualification.test.ts": {
		failed: { openaiDeveloperDocs__search_openai_docs: 1 },
		saved: { exec: 1 },
	},
	"journeys/UJ-24-day-without-prompts.test.ts": { failed: { exec_command: 1 } },
	"policy/agent-rules.test.ts": { failed: { exec_command: 1 } },
	"policy/settings-tools.test.ts": {
		failed: { rules_set: 4, list_files: 2, access_set: 10, preauth_set: 14 },
	},
	"executive/p4/editorial.test.ts": { failed: { memory_write: 6 } },
	"executive/p4/investigator.test.ts": { failed: { history_search: 1 } },
	"executive/p3/routing.test.ts": {
		failed: { work_close: 1, mission_dispatch: 2, requested_briefing: 2, owner_status_update: 2 },
	},
	"executive/p2/independent-review.test.ts": { failed: { work_close: 1 } },
	"executive/p2/history-window.test.ts": { failed: { history_search: 2 } },
	"executive/p2/assigned-mount-cache.test.ts": {
		failed: { list_files: 1, apply_patch: 2, spawn_agent: 1 },
	},
	"executive/p2/segregation.test.ts": {
		failed: {
			read: 1,
			exec: 1,
			call_tool: 1,
			tool_search: 1,
			spawn_agent: 1,
			history_search: 1,
			report_problem: 1,
		},
	},
	"executive/p2/role-tools.test.ts": {
		failed: { web_fetch: 2, send_input: 1, close_agent: 1, mission_dispatch: 1 },
	},
};
