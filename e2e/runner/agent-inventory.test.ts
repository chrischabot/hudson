import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FIXED_TOOL_CATALOGUE } from "@hudson/agent/tools";
import { runtimeTools } from "./agent-contract.ts";
import { callTool, toolSearch, toolSession } from "./tool-session.ts";

const base = ["exec_command", "write_stdin", "read", "grep", "tool_search", "await", "call_tool"];
const editing = ["apply_patch", "load_skill"];
const planning = ["update_plan", "request_user_input", "spawn_agent", "send_input", "close_agent"];
const helperSearch = ["list_files", "workspace_status", "workspace_diff", "code_intel"];
const repository = [
	...helperSearch.slice(1),
	"action_logs",
	"action_run",
	"action_stop",
	"workspace_handoff",
	"workspace_sync",
	"change_request_read",
	"change_request_comment",
	"change_request_update",
	"change_request_merge",
	"watch_change_request",
];
const filesAndHistory = [
	"list_files",
	"compare_paths",
	"view_image",
	"history_read",
	"history_search",
	"context_checkpoint",
	"submit_plan",
];
const settings = [
	"access_set",
	"preauth_set",
	"rules_set",
	"server_add",
	"server_auth",
	"server_remove",
	"secrets_list",
	"secrets_request",
];
const web = [
	"web_fetch",
	"web_search",
	"web_structured",
	"website_build",
	"website_publish",
	"website_run",
	"website_jobs",
	"website_cancel",
	"website_reconcile",
	"website_search",
];
const browser = [
	"browser",
	"browser_pay",
	"browser_login",
	"browser_code",
	"browser_sessions",
	"browser_close",
	"browser_execute",
	"browser_navigate",
	"browser_snapshot",
	"browser_click",
	"browser_fill",
	"browser_type",
	"browser_press",
	"browser_select",
	"browser_hover",
	"browser_drag",
	"browser_scroll",
	"browser_wait_for",
	"browser_dialog",
	"browser_upload",
	"browser_eval",
	"browser_screenshot",
	"browser_screenshot_diff",
	"browser_pdf",
	"browser_network",
	"browser_console",
	"browser_recording",
	"browser_emulate",
	"browser_webmcp",
	"browser_tabs",
	"browser_status",
	"browser_settings",
	"browser_demonstrate",
	"browser_handoff",
	"browser_extract",
];
const presentation = ["ui_render", "html_render", "suggest_replies"];
const deferred = [...filesAndHistory, ...settings, ...web, ...browser];
const fixed = new Map(
	Object.values(FIXED_TOOL_CATALOGUE).map((tool) => [String(tool.name), tool.parameters]),
);
const sorted = (names: readonly string[]) => [...names].sort();

type Listed = { name: string; parameters?: unknown; type?: string };
type Page = { tools: Listed[]; next_offset?: number; invoke?: string; nearest?: string[] };

const verifyDeclaration = ({ name, type, parameters }: Listed) => {
	if (name === "apply_patch") {
		expect(type).toBe("custom");
		return;
	}
	expect(parameters).toMatchObject({ type: "object" });
	if (name === "spawn_agent") {
		expect(parameters).toEqual({
			type: "object",
			required: ["message"],
			additionalProperties: false,
			properties: {
				message: { type: "string" },
				task_name: { type: "string" },
				agent_type: {
					type: "string",
					enum: ["explorer", "worker", "reviewer", "verifier", "specialist", "browser"],
				},
				write_paths: { type: "array", items: { type: "string" } },
			},
		});
	} else if (fixed.has(name)) expect(parameters).toEqual(fixed.get(name));
};

test("every fixed declaration belongs to a verified tool surface", () => {
	expect(sorted([...fixed.keys()])).toEqual(
		sorted([
			...base,
			...editing,
			...planning,
			...deferred,
			...repository,
			"publish",
			...presentation,
			"fixture_echo",
			"fixture_revision",
		]),
	);
});

for (const scenario of [
	{ kind: "direct", git: false },
	{ kind: "direct", git: true },
	{ kind: "errand", git: true },
	{ kind: "helper", git: true },
] as const) {
	const { kind, git } = scenario;
	test(`the ${kind} model receives exactly the tools it can use ${git ? "in a repository" : "without a repository"} across every discovery page`, async () => {
		const expectedResident =
			kind === "helper"
				? base
				: [
						...base,
						...editing,
						"exec",
						...(kind === "direct" ? planning : []),
						...(git ? ["publish"] : []),
					];
		const expectedDeferred =
			kind === "helper"
				? helperSearch
				: [
						...deferred,
						...runtimeTools,
						...(git ? repository : []),
						...(kind === "errand" ? planning : []),
					];
		const discovered: Listed[] = [];
		const hints = new Set<string | undefined>();
		const seen = new Set<number>();
		let actionsStarted = false;
		const { resident, outputs } = await toolSession(
			(previous) => {
				if (actionsStarted) return;
				const last = previous.at(-1);
				let offset = 0;
				if (last !== undefined) {
					const page: Page = JSON.parse(last);
					hints.add(page.invoke);
					discovered.push(...page.tools);
					if (page.next_offset === undefined) {
						actionsStarted = true;
						return callTool("list_files");
					}
					offset = page.next_offset;
					expect(offset).toBe(discovered.length);
				}
				expect(seen.has(offset)).toBe(false);
				seen.add(offset);
				return { name: "tool_search", args: { query: "", offset, limit: 6 } };
			},
			{
				kind,
				async prepare(directory) {
					await writeFile(join(directory, "report.md"), "End of report 🧭");
					if (git) await Bun.$`git init -q && git add -- report.md`.cwd(directory).quiet();
				},
			},
		);
		expect(sorted(resident.map((tool) => tool.name))).toEqual(sorted(expectedResident));
		expect(sorted(discovered.map((tool) => tool.name))).toEqual(sorted(expectedDeferred));
		for (const tool of [...resident, ...discovered]) verifyDeclaration(tool);
		expect([...hints]).toEqual(["Call a listed tool with call_tool({ name, arguments })."]);
		expect(outputs.at(-1)).toContain("report.md");
	}, 90000);
}

test("a helper can follow local discovery without a broker and cannot request another role’s tools", async () => {
	const hidden = [
		"timer_create",
		"memory_write",
		"browser",
		"web_fetch",
		"space_create",
		"server_add",
		"submit_plan",
		"change_request_merge",
	];
	const { outputs } = await toolSession(
		[
			toolSearch(`select:${hidden.join(",")}`),
			toolSearch("select:list_files"),
			callTool("list_files"),
			callTool("timer_list"),
		],
		{
			kind: "helper",
			async prepare(dir) {
				await writeFile(join(dir, "proof.txt"), "hello");
			},
		},
	);
	const denied: Page = JSON.parse(outputs[0] ?? "");
	expect(denied.tools).toEqual([]);
	for (const name of denied.nearest ?? []) expect(name).toBe("list_files");
	expect(JSON.parse(outputs[1] ?? "")).toMatchObject({
		tools: [{ name: "list_files" }],
		invoke: "Call a listed tool with call_tool({ name, arguments }).",
	});
	expect(outputs[2]).toContain("proof.txt");
	expect(outputs[3]).toContain("not available to this thread");
}, 60000);

for (const kind of ["direct", "errand"] as const) {
	test(`each ${kind} conversation rejects mission-only helper settings before starting work`, async () => {
		const args = { message: "Read the task.", target_host: "another-host" };
		const { outputs } = await toolSession(
			[kind === "direct" ? { name: "spawn_agent", args } : callTool("spawn_agent", args)],
			{ kind },
		);
		expect(outputs).toHaveLength(1);
		expect(outputs[0]).toContain("target_host");
		expect(outputs[0]).not.toContain("await agent:");
	}, 80_000);
}
