import * as Html from "@effect/ui/html/Html";
import * as UiSchema from "@effect/ui/UiSchema";
import type { Step, ToolStep } from "@hudson/shared/conversation";
import { Badge, type BadgeVariant, Button, type IconName, renderIcon } from "@hudson/ui";
import * as Schema from "effect/Schema";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function formatDurationMs(durationMs: number | undefined): string {
	if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return "";
	if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
	if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
	const minutes = Math.floor(durationMs / 60_000);
	const seconds = Math.round((durationMs % 60_000) / 1000);
	return `${minutes}m ${seconds}s`;
}

function resultDetail(step: ToolStep, key: string): unknown {
	if (isRecord(step.result?.details) && step.result.details[key] !== undefined)
		return step.result.details[key];
	return isRecord(step.live?.details) ? step.live.details[key] : undefined;
}

function extractExitCode(step: ToolStep): number | undefined {
	const code = resultDetail(step, "exitCode");
	return typeof code === "number" ? code : undefined;
}

function extractStderr(step: ToolStep): string | undefined {
	return isRecord(step.result?.details) && typeof step.result.details.stderr === "string"
		? step.result.details.stderr
		: undefined;
}

function extractInlineDiff(step: ToolStep): string | undefined {
	return isRecord(step.result?.details) && typeof step.result.details.diff === "string"
		? step.result.details.diff
		: undefined;
}

function diffLineKind(line: string): string {
	if (line.startsWith("+++") || line.startsWith("---")) return "file";
	if (line.startsWith("@@")) return "hunk";
	if (line.startsWith("+")) return "add";
	if (line.startsWith("-")) return "remove";
	return "context";
}

const ToolOutputActions = UiSchema.TaggedEnum({ Toggle: {}, InspectDiff: {}, OpenLog: {} });

const ToolOutput = Html.component({
	name: "HudsonToolOutput",
	props: Schema.Struct({
		command: Schema.String,
		stdout: Schema.String,
		stderr: Schema.String,
		diff: Schema.String,
		limit: Schema.Number,
		expanded: Schema.optional(Schema.Boolean),
		initiallyExpanded: Schema.Boolean,
		canInspect: Schema.Boolean,
		canOpenLog: Schema.optional(Schema.Boolean),
	}),
	model: Schema.Boolean,
	message: ToolOutputActions,
	events: ToolOutputActions,
}).make({
	init: ({ props }) => props.initiallyExpanded,
	update: {
		Toggle: ($) => ($.props.expanded === undefined ? !$.model : $.emit(ToolOutputActions.Toggle())),
		InspectDiff: ($) => $.emit(ToolOutputActions.InspectDiff()),
		OpenLog: ($) => $.emit(ToolOutputActions.OpenLog()),
	},
	view: (h, localExpanded) => {
		const { command, stdout, stderr, diff, limit, canInspect } = h.props;
		const expanded = h.props.expanded ?? localExpanded;
		const preview = (text: string) =>
			expanded || text.length <= limit ? text : `${text.slice(0, limit)}\n…`;
		const canToggle = Math.max(stdout.length, stderr.length, diff.length) > limit;
		const openLog = h.props.canOpenLog === true && (stdout.length > 0 || stderr.length > 0);
		return h.div.attr("data-slot", "tool-step-output").children(
			command
				? h.div.attr("data-slot", "tool-step-full-command").children(h.pre.children(`$ ${command}`))
				: null,
			stdout
				? h.div.attr("data-slot", "tool-step-stdout").children(h.pre.children(preview(stdout)))
				: null,
			stderr
				? h.div
						.attrs({ "data-slot": "tool-step-stderr", role: "status" })
						.children(h.pre.children(preview(stderr)))
				: null,
			diff
				? h.div.attr("data-slot", "tool-step-inline-diff").children(
						h.pre.children(
							preview(diff)
								.split("\n")
								.map((line) => h.span.attr("data-diff-line", diffLineKind(line)).children(line)),
						),
					)
				: null,
			canToggle || (diff && canInspect) || openLog
				? h.div.attr("data-slot", "tool-step-actions").children(
						canToggle
							? Button(h, {
									variant: "ghost",
									size: "sm",
									onPress: ToolOutputActions.Toggle(),
									children: expanded ? "Show less" : "Show more",
								}).attr("aria-expanded", expanded ? "true" : "false")
							: null,
						diff && canInspect
							? Button(h, {
									variant: "ghost",
									size: "sm",
									onPress: ToolOutputActions.InspectDiff(),
									children: "Inspect diff",
								})
							: null,
						openLog
							? Button(h, {
									variant: "ghost",
									size: "sm",
									onPress: ToolOutputActions.OpenLog(),
									children: "Open log",
								})
							: null,
					)
				: null,
		);
	},
});

function isToolRunning(step: ToolStep): boolean {
	return (
		step.state === "running" ||
		step.state === "input-streaming" ||
		step.state === "queued" ||
		step.state === "waiting" ||
		(step.state === "input-available" && step.family !== "ask")
	);
}

function toolStateBadge(step: ToolStep): { label: string; variant: BadgeVariant } | undefined {
	switch (step.state) {
		case "input-streaming":
		case "input-available":
		case "queued":
		case "running":
			return step.family === "ask"
				? { label: "Waiting for you", variant: "warning" }
				: { label: "Running", variant: "warning" };
		case "waiting":
			return { label: "Waiting", variant: "warning" };
		case "input-requested":
			return { label: "Waiting for you", variant: "warning" };
		case "held":
			return { label: "Waiting for approval", variant: "warning" };
		case "output-error":
			return { label: "Failed", variant: "destructive" };
		case "interrupted":
			return { label: "Stopped", variant: "secondary" };
		case "cancelled":
			return { label: "Cancelled", variant: "secondary" };
		case "outcome-unknown":
			return { label: "Result unknown", variant: "warning" };
		case "output-available":
			if (step.result?.isError === true) return { label: "Failed", variant: "destructive" };
			return resultDetail(step, "state") === "running"
				? { label: "Still running", variant: "warning" }
				: undefined;
	}
}

const FAMILY_ICONS: Readonly<Partial<Record<ToolStep["family"], IconName>>> = {
	shell: "terminal",
	script: "code",
	edit: "file",
	read: "file",
	search: "search",
	discover: "search",
	fetch: "globe",
	browser: "globe",
	plan: "check-circle",
	ask: "info",
	wait: "clock",
	helper: "activity",
	agent: "activity",
	skill: "bookmark",
	memory: "bookmark",
	channel: "send",
	mcp: "radio",
};

function renderToolStep<Msg>(
	h: Html.H<Msg>,
	step: ToolStep,
	props: ToolStepGroupViewProps<Msg>,
	maxChars: number,
) {
	const exitCode = extractExitCode(step);
	const stderr = extractStderr(step);
	const inlineDiff = extractInlineDiff(step);
	const stdoutRaw = step.result?.text ?? step.live?.output ?? "";
	const expanded = props.expandedOutputKeys?.has(step.key) === true;
	const label = step.title ?? step.name;
	const badge = toolStateBadge(step);
	const command =
		step.family === "shell" && typeof step.input?.cmd === "string" ? step.input.cmd.trim() : "";
	const fullCommand = command.length > 0 && command !== label ? command : "";
	const canOpenLog =
		props.onOpenLog !== undefined && (step.family === "shell" || stdoutRaw.length > maxChars);
	return h.div
		.key(step.key)
		.attrs({
			"data-slot": "tool-step",
			"data-tool-name": step.name,
			"data-tool-family": step.family,
			"data-tool-state": step.state,
			"data-result-error": step.result?.isError === true ? "true" : "false",
			"data-running": isToolRunning(step) ? "true" : "false",
		})
		.children(
			h.div
				.attr("data-slot", "tool-step-summary")
				.children(
					renderIcon(h, FAMILY_ICONS[step.family] ?? "code", { size: 14 }),
					step.family === "shell" && command.length > 0
						? h.code.attrs({ "data-slot": "tool-step-title", title: command }).children(label)
						: h.span.attrs({ "data-slot": "tool-step-title", title: label }).children(label),
					badge ? Badge(h, { variant: badge.variant, children: badge.label }) : null,
					exitCode !== undefined && exitCode !== 0
						? h.span
								.attr("data-slot", "tool-step-exit")
								.children(Badge(h, { variant: "destructive", children: `Exit code ${exitCode}` }))
						: null,
					step.durationMs !== undefined
						? h.span
								.attr("data-slot", "tool-step-duration")
								.children(formatDurationMs(step.durationMs))
						: null,
				),
			stdoutRaw || stderr || inlineDiff || fullCommand
				? ToolOutput(h, {
						key: step.key,
						props: {
							command: fullCommand,
							stdout: stdoutRaw,
							stderr: stderr ?? "",
							diff: inlineDiff ?? "",
							limit: maxChars,
							expanded: props.onToggleOutputExpand ? expanded : undefined,
							initiallyExpanded: expanded,
							canInspect: props.onOpenDiff !== undefined,
							canOpenLog,
						},
						onEmit: {
							Toggle: () => props.onToggleOutputExpand?.(step.key),
							InspectDiff: () =>
								inlineDiff !== undefined
									? props.onOpenDiff?.(step.key, inlineDiff, label)
									: undefined,
							OpenLog: () =>
								props.onOpenLog?.(
									step.key,
									[stdoutRaw, stderr ?? ""].filter((part) => part.length > 0).join("\n"),
									label,
								),
						},
					})
				: null,
		);
}

export interface ToolStepGroupViewProps<Msg> {
	readonly groupId: string;
	readonly steps: readonly Step[];
	readonly collapsed: boolean;
	readonly orphan?: boolean | undefined;
	readonly maxOutputChars?: number | undefined;
	readonly expandedOutputKeys?: ReadonlySet<string> | undefined;
	readonly onToggleCollapse?: ((groupId: string) => Msg) | undefined;
	readonly onToggleOutputExpand?: ((stepKey: string) => Msg) | undefined;
	readonly onOpenDiff?:
		| ((stepKey: string, diff: string, title: string) => Msg | undefined)
		| undefined;
	readonly onOpenLog?:
		| ((stepKey: string, text: string, title: string) => Msg | undefined)
		| undefined;
	readonly className?: string | undefined;
}

export function ToolStepGroupView<Msg>(h: Html.H<Msg>, props: ToolStepGroupViewProps<Msg>) {
	const maxChars = props.maxOutputChars ?? 400;
	const toolSteps = props.steps.filter((s): s is ToolStep => s.kind === "tool");
	const runningCount = toolSteps.filter(isToolRunning).length;
	const errorCount = toolSteps.filter(
		(s) => s.state === "output-error" || s.result?.isError === true,
	).length;
	const isRunning = runningCount > 0;
	const showGroupBadges = props.collapsed || props.steps.length > 1;
	const showHeader = showGroupBadges || props.orphan === true;

	const stepName = toolSteps.length === props.steps.length ? "tool" : "step";
	const headerSummary = `${stepName === "tool" ? "Used " : ""}${props.steps.length} ${stepName}${props.steps.length === 1 ? "" : "s"}`;

	return h.section
		.class("hudson-tool-step-group", props.className)
		.attrs({
			"data-slot": "tool-step-group",
			"data-group-id": props.groupId,
			"data-collapsed": props.collapsed ? "true" : "false",
			"data-running": isRunning ? "true" : "false",
			...(props.orphan === true ? { "data-orphan": "true" } : {}),
		})
		.children(
			!showHeader
				? null
				: h.div.attr("data-slot", "tool-step-group-header").children(
						Button(h, {
							variant: "ghost",
							size: "sm",
							icon: props.collapsed ? "chevron-right" : "chevron-down",
							ariaLabel: props.collapsed ? "Expand tool steps" : "Collapse tool steps",
							onPress: props.onToggleCollapse?.(props.groupId),
							children: headerSummary,
						}).attr("aria-expanded", props.collapsed ? "false" : "true"),
						isRunning && showGroupBadges
							? Badge(h, { variant: "warning", children: `Running (${runningCount})` })
							: null,
						errorCount > 0 && showGroupBadges
							? Badge(h, { variant: "destructive", children: `${errorCount} failed` })
							: null,
						props.orphan === true
							? Badge(h, { variant: "outline", children: "Orphan tool result" })
							: null,
					),
			props.collapsed
				? null
				: h.div.attr("data-slot", "tool-step-list").children(
						props.steps.map((step) => {
							if (step.kind === "reasoning") {
								return h.div
									.key(step.key)
									.attrs({
										"data-slot": "reasoning-step",
										"data-state": step.state,
									})
									.children(
										h.span
											.attr("data-slot", "reasoning-label")
											.children(step.redacted ? "Reasoning (redacted)" : "Reasoning"),
										step.durationMs !== undefined
											? Badge(h, {
													variant: "secondary",
													children: formatDurationMs(step.durationMs),
												})
											: null,
										step.redacted ? null : h.p.children(step.text),
									);
							}
							return renderToolStep(h, step, props, maxChars);
						}),
					),
		);
}
