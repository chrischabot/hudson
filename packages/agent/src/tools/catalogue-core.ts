import { MODEL_CLASS_INPUTS, MODEL_FAMILIES } from "@hudson/protocol/harness-models";
import {
	hudsonUiCatalogSummary,
	hudsonUiSpecParameterDescription,
} from "@hudson/shared/ui-catalog";
import type { FixedToolName, ToolReplayClass } from "../types.ts";
import {
	APPLY_PATCH_LARK_GRAMMAR,
	BOOL,
	closedObject,
	EMPTY_OBJ,
	HELPER_PARAMETERS,
	INT,
	NON_NEG_INT,
	POS_INT,
	REASONING_EFFORT_PARAM,
	resolveWriteStdinReplay,
	STR,
	STR_ARRAY,
	TEAM_PARAMETERS,
} from "./catalogue-helpers.ts";
import type { FixedToolSpec } from "./types.ts";

export function buildCoreAndWorkspaceToolSpecs(
	resolveCallToolReplay: (args: Record<string, unknown>) => ToolReplayClass,
) {
	const neighborCount = { type: "integer", minimum: 0, maximum: 100 };
	const searchLimit = { type: "integer", minimum: 1, maximum: 20 };
	return {
		exec_command: {
			name: "exec_command",
			namespace: "command",
			replay: "reattachable",
			deferred: false,
			description:
				"Run a shell command. Returns an output preview (full saved) or session_id. Exit notifies. Use await, avoid polling.",
			parameters: closedObject(
				{
					cmd: STR,
					workdir: STR,
					yield_time_ms: { type: "integer", minimum: 250, maximum: 300_000 },
					timeout_s: { type: "integer", minimum: 1, maximum: 86_400 },
					max_output_tokens: POS_INT,
					env: {
						type: "object",
						additionalProperties: false,
						patternProperties: { "^[A-Za-z_][A-Za-z0-9_]*$": STR },
					},
				},
				["cmd"],
			),
			signature:
				"exec_command(args: { cmd: string; workdir?: string; yield_time_ms?: number; timeout_s?: number; max_output_tokens?: number; env?: Record<string, string> }): Promise<CommandResult>;",
			tags: ["shell", "command", "terminal", "exec"],
		},
		write_stdin: {
			name: "write_stdin",
			namespace: "command",
			replay: "read",
			resolveReplay: resolveWriteStdinReplay,
			deferred: false,
			description: "Send stdin and read output. Empty chars waits. terminate stops.",
			parameters: closedObject(
				{
					session_id: POS_INT,
					chars: STR,
					yield_time_ms: { type: "integer", minimum: 0, maximum: 300_000 },
					max_output_tokens: POS_INT,
					terminate: BOOL,
				},
				["session_id"],
			),
			signature:
				"write_stdin(args: { session_id: number; chars?: string; yield_time_ms?: number; max_output_tokens?: number; terminate?: boolean }): Promise<CommandResult>;",
			tags: ["shell", "stdin", "session", "terminal"],
		},
		apply_patch: {
			name: "apply_patch",
			namespace: "files",
			replay: "idempotent",
			deferred: false,
			kind: "custom",
			grammar: APPLY_PATCH_LARK_GRAMMAR,
			description:
				"Atomic V4A edits (*** Begin/End Patch, Add|Update|Delete File, @@, -/+). Keeps BOM/EOL.",
			parameters: closedObject({ input: STR }, ["input"]),
			signature: "apply_patch(args: { input: string }): Promise<PatchResult>;",
			tags: ["files", "edit", "patch", "diff"],
		},
		read: {
			name: "read",
			namespace: "files",
			replay: "read",
			readOnly: true,
			deferred: false,
			description:
				"Read files, dirs, images or PDF info. 1-based offset (negative from end) and Unicode column.",
			parameters: closedObject({
				path: STR,
				offset: INT,
				column: POS_INT,
				limit: { type: "integer", minimum: 1, maximum: 2_000 },
				ranges: {
					type: "array",
					minItems: 1,
					maxItems: 12,
					items: closedObject(
						{
							path: STR,
							offset: INT,
							limit: { type: "integer", minimum: 1, maximum: 2_000 },
						},
						["path"],
					),
				},
			}),
			signature:
				"read(args: { path?: string; offset?: number; column?: number; limit?: number; ranges?: Array<{ path: string; offset?: number; limit?: number }> }): Promise<ReadResult>;",
			tags: ["files", "read", "directory", "image", "pdf"],
		},
		grep: {
			name: "grep",
			namespace: "files",
			replay: "read",
			readOnly: true,
			deferred: false,
			description: "Ripgrep up to 8 patterns respecting .gitignore. Returns path:line:text.",
			parameters: closedObject({
				pattern: STR,
				patterns: { type: "array", items: STR, minItems: 1, maxItems: 8 },
				path: STR,
				offset: NON_NEG_INT,
				glob: STR,
				fixed_strings: BOOL,
				ignore_case: BOOL,
				context: { type: "integer", minimum: 0, maximum: 10 },
				files_with_matches: BOOL,
				max_count: POS_INT,
				hidden: BOOL,
			}),
			signature:
				"grep(args: { pattern?: string; patterns?: string[]; path?: string; glob?: string; fixed_strings?: boolean; ignore_case?: boolean; context?: number; max_count?: number; offset?: number; files_with_matches?: boolean; hidden?: boolean }): Promise<GrepResult>;",
			tags: ["files", "search", "grep", "ripgrep"],
		},
		tool_search: {
			name: "tool_search",
			namespace: "discovery",
			replay: "idempotent",
			readOnly: true,
			deferred: false,
			description: 'Find tools by keyword, "+required" or "select:a,b". Continue with next_offset.',
			parameters: closedObject({ query: STR, offset: NON_NEG_INT, limit: searchLimit, part: STR }, [
				"query",
			]),
			signature:
				"tool_search(args: { query: string; limit?: number; offset?: number; part?: string }): Promise<ToolSearchResult>;",
			tags: ["discovery", "search", "tools", "skills"],
		},
		load_skill: {
			name: "load_skill",
			namespace: "skills",
			replay: "read",
			readOnly: true,
			deferred: false,
			description: "Load skill instructions or relative file by exact name.",
			parameters: closedObject(
				{
					name: STR,
					file: STR,
					args: STR,
				},
				["name"],
			),
			signature:
				"load_skill(args: { name: string; file?: string; args?: string }): Promise<SkillLoadResult>;",
			tags: ["skills", "instructions", "load"],
		},
		update_plan: {
			name: "update_plan",
			namespace: "coordination",
			replay: "idempotent",
			deferred: false,
			description: "Replace full 3+ step task plan (<=1 in_progress).",
			parameters: closedObject(
				{
					explanation: STR,
					plan: {
						type: "array",
						maxItems: 50,
						items: closedObject(
							{
								step: STR,
								status: { type: "string", enum: ["pending", "in_progress", "completed"] },
							},
							["step", "status"],
						),
					},
				},
				["plan"],
			),
			signature:
				"update_plan(args: { explanation?: string; plan: Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }> }): Promise<PlanResult>;",
			tags: ["coordination", "plan", "checklist"],
		},
		request_user_input: {
			name: "request_user_input",
			namespace: "coordination",
			replay: "keyed",
			deferred: false,
			description: "Ask 1-4 owner questions; wait:false continues non-blocking.",
			parameters: closedObject(
				{
					context: STR,
					wait: BOOL,
					urgency: { type: "string", enum: ["blocking", "soon", "whenever"] },
					questions: {
						type: "array",
						minItems: 1,
						maxItems: 4,
						items: closedObject(
							{
								id: STR,
								header: STR,
								question: STR,
								multi_select: BOOL,
								allow_freeform: BOOL,
								placeholder: STR,
								options: {
									type: "array",
									items: closedObject({ label: STR, description: STR }, ["label"]),
								},
							},
							["id", "header", "question"],
						),
					},
				},
				["questions"],
			),
			signature:
				"request_user_input(args: { questions: Question[]; context?: string; wait?: boolean; urgency?: string }): Promise<QuestionResult>;",
			tags: ["coordination", "question", "owner", "input"],
		},
		await: {
			name: "await",
			namespace: "coordination",
			replay: "keyed",
			deferred: false,
			description:
				"Sleep until targets (exec sessions, helpers, wait:false questions) finish, timeout (default 24h; aborts unfinished Mission targets), or message arrives. Re-await remainder after any/n.",
			parameters: closedObject({
				targets: STR_ARRAY,
				mode: { type: "string", enum: ["any", "all", "n", "sleep"] },
				n: { type: "integer", minimum: 1 },
				timeout_s: { type: "number", minimum: 0, maximum: 86_400 },
			}),
			signature:
				"await(args: { targets?: string[]; mode?: 'any' | 'all' | 'n' | 'sleep'; n?: number; timeout_s?: number }): Promise<AwaitResult>;",
			tags: ["coordination", "await", "wait", "sleep"],
		},
		spawn_agent: {
			name: "spawn_agent",
			namespace: "threads",
			replay: "keyed",
			deferred: false,
			description: "Start helper for one bounded parallel/wide-read task.",
			parameters: closedObject(
				{
					...HELPER_PARAMETERS,
					read_domains: STR_ARRAY,
					write_paths: STR_ARRAY,
					fork_context: BOOL,
					remaining_depth: { type: "integer", minimum: 0, maximum: 1 },
					standing_seat: closedObject(
						{
							id: STR,
							generation: { type: "integer", minimum: 1 },
							threadId: STR,
							hostId: STR,
							epoch: { type: "integer", minimum: 1 },
						},
						["id", "generation", "threadId", "hostId", "epoch"],
					),
					target_host: STR,
					...TEAM_PARAMETERS,
					model_family: { type: "string", enum: MODEL_FAMILIES },
					model_class: { type: "string", enum: MODEL_CLASS_INPUTS },
					allow_fallback: BOOL,
					reasoning_effort: REASONING_EFFORT_PARAM,
				},
				["message"],
			),
			signature:
				"spawn_agent(args: WorkerAssignment & { message: string; stage?: string; slot?: number; inputs?: string[]; target_host?: string; model_family?: string; model_class?: string; allow_fallback?: boolean; reasoning_effort?: string; contract_timeout_s?: number }): Promise<HelperHandle>;",
			tags: ["threads", "helper", "spawn", "delegate"],
		},
		send_input: {
			name: "send_input",
			namespace: "threads",
			replay: "keyed",
			deferred: false,
			description: "Message a helper to steer/continue (interrupt:true preempts).",
			parameters: closedObject(
				{
					target: STR,
					message: STR,
					interrupt: BOOL,
				},
				["target", "message"],
			),
			signature:
				"send_input(args: { target: string; message: string; interrupt?: boolean }): Promise<HelperStatus>;",
			tags: ["threads", "helper", "steer", "input"],
		},
		close_agent: {
			name: "close_agent",
			namespace: "threads",
			replay: "idempotent",
			deferred: false,
			description: "Stop and close a helper.",
			parameters: closedObject({ target: STR }, ["target"]),
			signature: "close_agent(args: { target: string }): Promise<HelperCloseResult>;",
			tags: ["threads", "helper", "close", "stop"],
		},
		view_image: {
			name: "view_image",
			namespace: "files",
			replay: "read",
			readOnly: true,
			deferred: true,
			description: "Inspect a local image file visually.",
			parameters: closedObject(
				{
					path: STR,
					detail: { type: "string", enum: ["high", "original"] },
				},
				["path"],
			),
			signature:
				"view_image(args: { path: string; detail?: 'high' | 'original' }): Promise<ImageResult>;",
			tags: ["files", "image", "view", "visual"],
		},
		submit_plan: {
			name: "submit_plan",
			namespace: "coordination",
			replay: "keyed",
			deferred: true,
			description:
				"Ask the owner to review a Markdown proposal and 1–50 steps. Wait for approval, changes or rejection. Review grants no tool permissions.",
			parameters: closedObject(
				{
					title: STR,
					markdown: STR,
					summary: STR,
					assumptions: STR_ARRAY,
					steps: STR_ARRAY,
				},
				["title", "markdown", "steps"],
			),
			signature:
				"submit_plan(args: { title: string; markdown: string; summary?: string; assumptions?: string[]; steps: string[] }): Promise<PlanReviewResult>;",
			tags: ["coordination", "plan", "proposal", "review"],
		},
		access_set: {
			name: "access_set",
			namespace: "settings",
			replay: "idempotent",
			deferred: true,
			description:
				"Change access for this run or thread. Roots must be absolute. Owner locks take precedence.",
			parameters: closedObject(
				{
					scope: { type: "string", enum: ["run", "thread"] },
					level: { type: "string", enum: ["sealed", "workspace", "desktop", "full"] },
					roots: STR_ARRAY,
					reason: STR,
				},
				["reason"],
			),
			signature:
				"access_set(args: { scope?: 'run' | 'thread'; level?: 'sealed' | 'workspace' | 'desktop' | 'full'; roots?: string[]; reason: string }): Promise<AccessResult>;",
			tags: ["settings", "access", "permissions"],
		},
		preauth_set: {
			name: "preauth_set",
			namespace: "settings",
			replay: "keyed",
			deferred: true,
			description:
				"Record only an explicit owner directive. Use entry_id 'current' or the cited owner entry number. Form: Preauthorize action <pattern> in this thread [until <ISO timestamp>]. For send use a channel. For spend use merchant:<id> up to <max_minor> <currency> minor units. Account scope requires 'for this account'.",
			parameters: closedObject(
				{
					kind: { type: "string", enum: ["action", "spend", "send"] },
					scope: { type: "string", enum: ["thread", "account"] },
					entry_id: STR,
					terms: STR,
					max_minor: NON_NEG_INT,
					currency: STR,
					expires_at: STR,
				},
				["kind", "entry_id", "terms"],
			),
			signature:
				"preauth_set(args: { kind: 'action' | 'send' | 'spend'; scope?: 'thread' | 'account'; entry_id: string; terms: string; max_minor?: number; currency?: string; expires_at?: string }): Promise<PreauthResult>;",
			tags: ["settings", "preauth", "authorisation"],
		},
		rules_set: {
			name: "rules_set",
			namespace: "settings",
			replay: "idempotent",
			deferred: true,
			description: "Add, update, or remove a policy rule on owner request.",
			parameters: closedObject(
				{
					action: { type: "string", enum: ["add", "update", "remove"] },
					rule_id: STR,
					pattern: STR,
					effect: { type: "string", enum: ["notify", "ask", "deny"] },
					reason: STR,
				},
				["action", "reason"],
			),
			signature:
				"rules_set(args: { action: 'add' | 'update' | 'remove'; rule_id?: string; pattern?: string; effect?: 'notify' | 'ask' | 'deny'; reason: string }): Promise<RuleResult>;",
			tags: ["settings", "rules", "policy"],
		},
		action_run: {
			name: "action_run",
			namespace: "source_control",
			replay: "idempotent",
			deferred: true,
			description:
				"Starts a configured workspace task or service. Use it to run a named action from the workspace configuration. Returns a durable handle for its status and logs; an unknown action name fails.",
			parameters: closedObject({ name: STR }, ["name"]),
			signature: "action_run(args: { name: string }): Promise<ActionHandle>;",
			tags: ["source_control", "workspace", "action", "service"],
		},
		action_stop: {
			name: "action_stop",
			namespace: "source_control",
			replay: "idempotent",
			deferred: true,
			description:
				"Stops the process group of a workspace action by its handle. Use it when a running action is no longer needed. Returns its final state; an unknown handle fails.",
			parameters: closedObject({ handle: STR }, ["handle"]),
			signature: "action_stop(args: { handle: string }): Promise<ActionStatus>;",
			tags: ["source_control", "workspace", "action", "stop"],
		},
		action_logs: {
			name: "action_logs",
			namespace: "source_control",
			replay: "read",
			readOnly: true,
			untrusted: true,
			deferred: true,
			description:
				"Reads the current state and recent output of a workspace action. Use it after action_run to follow a task or service. Returns the state and output; an unknown handle fails.",
			parameters: closedObject({ handle: STR }, ["handle"]),
			signature: "action_logs(args: { handle: string }): Promise<ActionLogs>;",
			tags: ["source_control", "workspace", "action", "logs"],
		},
		code_intel: {
			name: "code_intel",
			namespace: "source_control",
			replay: "read",
			readOnly: true,
			untrusted: true,
			deferred: true,
			description:
				"Queries the configured language server for definitions, references, document symbols, or a rename edit across the checkout. Positions use one-based lines and columns. Returns the locations, symbols or edit; a missing language server or invalid position fails.",
			parameters: closedObject(
				{
					operation: { type: "string", enum: ["definition", "references", "symbols", "rename"] },
					path: STR,
					line: POS_INT,
					column: POS_INT,
					new_name: STR,
				},
				["operation", "path"],
			),
			signature:
				"code_intel(args: { operation: 'definition' | 'references' | 'symbols' | 'rename'; path: string; line?: number; column?: number; new_name?: string }): Promise<CodeIntelResult>;",
			tags: ["source_control", "lsp", "definition", "references", "symbols"],
		},
		workspace_handoff: {
			name: "workspace_handoff",
			namespace: "source_control",
			replay: "keyed",
			untrusted: true,
			deferred: true,
			description:
				"Moves this thread and its current edits from a shared checkout to a private worktree. Use it last in your turn so the next turn opens the new checkout. Returns the new checkout; a thread without a shared checkout fails.",
			parameters: EMPTY_OBJ,
			signature: "workspace_handoff(args: {}): Promise<WorkspaceHandoffResult>;",
			tags: ["source_control", "workspace", "worktree", "handoff"],
		},
		workspace_status: {
			name: "workspace_status",
			namespace: "source_control",
			replay: "read",
			readOnly: true,
			deferred: false,
			description: "Read git branch, files, reviews, setup, services.",
			parameters: closedObject({ binding: STR }),
			signature: "workspace_status(args: { binding?: string }): Promise<WorkspaceStatus>;",
			tags: ["source_control", "git", "status", "workspace"],
		},
		workspace_diff: {
			name: "workspace_diff",
			namespace: "source_control",
			replay: "read",
			readOnly: true,
			deferred: false,
			description: "Read patch or diff stats for working/branch/last_run/commit.",
			parameters: closedObject({
				scope: { type: "string", enum: ["working", "branch", "last_run", "commit"] },
				paths: STR_ARRAY,
				stat_only: BOOL,
			}),
			signature:
				"workspace_diff(args: { scope?: 'working' | 'branch' | 'last_run' | 'commit'; paths?: string[]; stat_only?: boolean }): Promise<DiffResult>;",
			tags: ["source_control", "git", "diff", "workspace"],
		},
		publish: {
			name: "publish",
			namespace: "source_control",
			replay: "keyed",
			untrusted: true,
			deferred: false,
			description: "Commit/publish per workspace policy (use instead of git push).",
			parameters: closedObject({
				step: { type: "string", enum: ["all", "commit", "push", "change_request"] },
				message: STR,
				paths: STR_ARRAY,
				title: STR,
				body: STR,
				draft: BOOL,
				review_response: STR,
				skip_checks: BOOL,
			}),
			signature:
				"publish(args: { step?: string; message?: string; paths?: string[]; title?: string; body?: string; draft?: boolean }): Promise<PublishResult>;",
			tags: ["source_control", "git", "publish", "commit", "pull_request"],
		},
		change_request_read: {
			name: "change_request_read",
			namespace: "source_control",
			replay: "read",
			readOnly: true,
			untrusted: true,
			deferred: true,
			description: "Read linked CR, failing checks, and review threads.",
			parameters: closedObject({ url: STR }),
			signature: "change_request_read(args: { url?: string }): Promise<ChangeRequestDetails>;",
			tags: ["source_control", "pr", "pull_request", "review", "checks"],
		},
		change_request_comment: {
			name: "change_request_comment",
			namespace: "source_control",
			replay: "unrepeatable",
			untrusted: true,
			deferred: true,
			description: "Post CR comment, reply, or resolve discussion.",
			parameters: closedObject({
				url: STR,
				body: STR,
				thread: STR,
				reply_to: STR,
				resolve: BOOL,
			}),
			signature:
				"change_request_comment(args: { url?: string; body?: string; thread?: string; reply_to?: string; resolve?: boolean }): Promise<CommentResult>;",
			tags: ["source_control", "pr", "comment", "review"],
		},
		change_request_update: {
			name: "change_request_update",
			namespace: "source_control",
			replay: "unrepeatable",
			untrusted: true,
			deferred: true,
			description: "Update CR title, body, labels, reviewers, or readiness.",
			parameters: closedObject({
				url: STR,
				title: STR,
				body: STR,
				ready: BOOL,
				reviewers: STR_ARRAY,
				labels: STR_ARRAY,
			}),
			signature:
				"change_request_update(args: { url?: string; title?: string; body?: string; ready?: boolean; reviewers?: string[]; labels?: string[] }): Promise<ChangeRequestResult>;",
			tags: ["source_control", "pr", "update", "labels"],
		},
		change_request_merge: {
			name: "change_request_merge",
			namespace: "source_control",
			replay: "unrepeatable",
			untrusted: true,
			deferred: true,
			description: "Merge CR now or enable auto-merge.",
			parameters: closedObject({
				url: STR,
				method: { type: "string", enum: ["squash", "merge", "rebase"] },
				auto: BOOL,
			}),
			signature:
				"change_request_merge(args: { url?: string; method?: 'squash' | 'merge' | 'rebase'; auto?: boolean }): Promise<MergeResult>;",
			tags: ["source_control", "pr", "merge"],
		},
		workspace_sync: {
			name: "workspace_sync",
			namespace: "source_control",
			replay: "unrepeatable",
			untrusted: true,
			deferred: true,
			description:
				"Fetches the configured base branch and rebases or merges it into this checkout. Use it before publishing when the base has moved. Returns the new head and names files with unresolved conflicts; a checkout with no repository binding fails.",
			parameters: closedObject({ strategy: { type: "string", enum: ["rebase", "merge"] } }),
			signature: "workspace_sync(args: { strategy?: 'rebase' | 'merge' }): Promise<SyncResult>;",
			tags: ["source_control", "git", "sync", "rebase"],
		},
		watch_change_request: {
			name: "watch_change_request",
			namespace: "source_control",
			replay: "idempotent",
			deferred: true,
			description: "Toggle one-shot CR watch (wakes on failure, conflict, comment).",
			parameters: closedObject({
				url: STR,
				on: BOOL,
			}),
			signature: "watch_change_request(args: { url?: string; on?: boolean }): Promise<WatchState>;",
			tags: ["source_control", "pr", "watch", "ci"],
		},
		history_search: {
			name: "history_search",
			namespace: "history",
			replay: "read",
			readOnly: true,
			deferred: true,
			description:
				"Search past turns in [sinceMs, untilMs) Unix ms. Empty query lists the time range newest first.",
			parameters: closedObject(
				{
					query: STR,
					sinceMs: NON_NEG_INT,
					untilMs: NON_NEG_INT,
					beforeEntryId: POS_INT,
					limit: { type: "integer", minimum: 1, maximum: 100 },
				},
				["query"],
			),
			signature:
				"history_search(args: { query: string; sinceMs?: number; untilMs?: number; beforeEntryId?: number; limit?: number }): Promise<HistorySearchResult>;",
			tags: ["history", "search", "compaction", "memory"],
		},
		history_read: {
			name: "history_read",
			namespace: "history",
			replay: "read",
			readOnly: true,
			deferred: true,
			description: "Read numbered history entry and neighbours.",
			parameters: closedObject({ entry: POS_INT, before: neighborCount, after: neighborCount }, [
				"entry",
			]),
			signature:
				"history_read(args: { entry: number; before?: number; after?: number }): Promise<HistoryEntryResult>;",
			tags: ["history", "read", "entry"],
		},
		context_checkpoint: {
			name: "context_checkpoint",
			namespace: "history",
			replay: "idempotent",
			deferred: true,
			description: "Hand off conversation to fresh context with summary.",
			parameters: closedObject({ summary: STR }, ["summary"]),
			signature: "context_checkpoint(args: { summary: string }): Promise<CheckpointResult>;",
			tags: ["history", "checkpoint", "compaction", "handoff"],
		},
		list_files: {
			name: "list_files",
			namespace: "files",
			replay: "read",
			readOnly: true,
			untrusted: true,
			deferred: true,
			description:
				"List relative file paths respecting .gitignore. The default page is 500 files. Offset counts files to skip.",
			parameters: closedObject({
				path: STR,
				glob: STR,
				max_depth: POS_INT,
				offset: NON_NEG_INT,
				hidden: BOOL,
				limit: { type: "integer", minimum: 1, maximum: 2_000 },
			}),
			signature:
				"list_files(args: { path?: string; glob?: string; max_depth?: number; hidden?: boolean; offset?: number; limit?: number }): Promise<ListFilesResult>;",
			tags: ["files", "list", "directory", "glob"],
		},
		compare_paths: {
			name: "compare_paths",
			namespace: "files",
			replay: "read",
			readOnly: true,
			untrusted: true,
			deferred: true,
			description: "Return unified diff between two files or directories.",
			parameters: closedObject({ left: STR, right: STR }, ["left", "right"]),
			signature: "compare_paths(args: { left: string; right: string }): Promise<CompareResult>;",
			tags: ["files", "diff", "compare"],
		},
		call_tool: {
			name: "call_tool",
			namespace: "discovery",
			replay: "idempotent",
			resolveReplay: resolveCallToolReplay,
			deferred: true,
			description: "Invoke discovered tool in broker fallback mode.",
			parameters: closedObject(
				{
					name: STR,
					arguments: {
						type: "object",
						additionalProperties: false,
						patternProperties: { "^.*$": {} },
					},
				},
				["name"],
			),
			signature:
				"call_tool(args: { name: string; arguments?: Record<string, unknown> }): Promise<ToolResult>;",
			tags: ["discovery", "broker", "call"],
		},
		html_render: {
			name: "html_render",
			namespace: "presentation",
			replay: "idempotent",
			deferred: true,
			description: "Render self-contained sandboxed HTML visual inline.",
			parameters: closedObject(
				{
					title: STR,
					html: STR,
					height: { type: "integer", minimum: 80, maximum: 2_000 },
				},
				["title", "html"],
			),
			signature:
				"html_render(args: { title: string; html: string; height?: number }): Promise<HtmlRenderResult>;",
			tags: ["presentation", "html", "chart", "diagram"],
		},
		ui_render: {
			name: "ui_render",
			namespace: "presentation",
			replay: "idempotent",
			deferred: true,
			description: `Render native inline UI.\n${hudsonUiCatalogSummary()}`,
			parameters: closedObject(
				{
					title: STR,
					summary: STR,
					spec: { type: "string", description: hudsonUiSpecParameterDescription() },
				},
				["title", "summary", "spec"],
			),
			signature:
				"ui_render(args: { title: string; summary: string; spec: string }): Promise<UiRenderResult>;",
			tags: ["presentation", "ui", "components", "table", "chart"],
		},
		suggest_replies: {
			name: "suggest_replies",
			namespace: "presentation",
			replay: "idempotent",
			deferred: true,
			description: "Show 1-3 tap-to-reply option chips.",
			parameters: closedObject(
				{
					options: { type: "array", items: STR, minItems: 1, maxItems: 3 },
					prompt: STR,
				},
				["options"],
			),
			signature:
				"suggest_replies(args: { options: string[]; prompt?: string }): Promise<SuggestRepliesResult>;",
			tags: ["presentation", "replies", "chips", "suggestions"],
		},
	} satisfies Partial<Record<FixedToolName, FixedToolSpec>>;
}
