import * as Schema from "effect/Schema";
import type { MountedHudsonApp } from "./shell.ts";

export const McpForm = Schema.Struct({
	mode: Schema.String,
	message: Schema.String,
	fields: Schema.optionalKey(Schema.Unknown),
	required: Schema.optionalKey(Schema.Array(Schema.String)),
	url: Schema.optionalKey(Schema.String),
});

const OpenQuestions = Schema.Struct({
	interactions: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			status: Schema.String,
			revision: Schema.optionalKey(Schema.Number),
			payload: Schema.optionalKey(
				Schema.Struct({
					kind: Schema.optionalKey(Schema.String),
					title: Schema.optionalKey(Schema.String),
					tool: Schema.optionalKey(Schema.String),
					server: Schema.optionalKey(Schema.String),
					elicitation: Schema.optionalKey(McpForm),
					body: Schema.optionalKey(Schema.String),
					planRevision: Schema.optionalKey(Schema.Int),
					preview: Schema.optionalKey(
						Schema.Struct({
							title: Schema.optionalKey(Schema.String),
							payload: Schema.optionalKey(
								Schema.Struct({ body: Schema.optionalKey(Schema.String) }),
							),
						}),
					),
					questions: Schema.optionalKey(
						Schema.Array(
							Schema.Struct({
								id: Schema.String,
								header: Schema.optionalKey(Schema.String),
								question: Schema.String,
								multi_select: Schema.optionalKey(Schema.Boolean),
								options: Schema.optionalKey(
									Schema.Array(
										Schema.Struct({
											label: Schema.String,
											description: Schema.optionalKey(Schema.String),
										}),
									),
								),
							}),
						),
					),
				}),
			),
		}),
	),
});

type Question = NonNullable<
	NonNullable<(typeof OpenQuestions.Type)["interactions"][number]["payload"]>["questions"]
>[number];

const toQuestion = (q: Question) => ({
	id: q.id,
	title: q.question,
	kind: q.options?.length
		? q.multi_select
			? ("multi" as const)
			: ("single" as const)
		: ("text" as const),
	required: true,
	...(q.options?.length
		? {
				options: q.options.map((o) => ({
					value: o.label,
					label: o.label,
					...(o.description ? { description: o.description } : {}),
				})),
			}
		: {}),
});

export function followRoomQuestions(
	controller: MountedHudsonApp["controller"],
	threadId: string,
	post: (path: string, body: unknown) => Promise<Response>,
) {
	let seen = "";
	let generation = 0;
	const refresh = async (current: number) => {
		const response = await post("/room/query", {
			method: "interaction.list",
			params: { threadId },
		}).catch(() => undefined);
		if (!response?.ok || current !== generation) return;
		const decoded = Schema.decodeUnknownOption(OpenQuestions)(
			((await response.json()) as { result?: unknown }).result,
		);
		if (decoded._tag === "None" || current !== generation) return;
		const open = decoded.value.interactions.find(
			(i) =>
				i.status === "open" &&
				((i.payload?.kind === "mcp.elicitation" && i.payload.elicitation !== undefined) ||
					(i.payload?.kind === "plan_review" && i.payload.planRevision !== undefined) ||
					((i.payload?.kind === "question" || i.payload?.kind === "decision") &&
						(i.payload.questions?.length ?? 0) > 0)),
		);
		const form = open?.payload?.kind === "mcp.elicitation" ? open.payload.elicitation : undefined;
		const mcp = form
			? (await import("./mcp-questions.ts")).mcpQuestions(
					form,
					open?.payload?.server ?? "MCP",
					open?.payload?.tool,
				)
			: undefined;
		if (current !== generation) return;
		const approval = decoded.value.interactions.find(
			(i) =>
				i.status === "open" &&
				(i.payload?.kind === "approval" || i.payload?.kind === "policy.confirm"),
		);
		controller.updateWorkspace((prev) => {
			const thread = prev.threads[threadId];
			if (!thread || thread.approval?.interactionId === approval?.id) return prev;
			const { approval: _settled, ...rest } = thread;
			return {
				...prev,
				threads: {
					...prev.threads,
					[threadId]:
						approval === undefined
							? rest
							: {
									...rest,
									approval: {
										interactionId: approval.id,
										revision: approval.revision ?? 1,
										tool: approval.payload?.tool ?? "",
										title:
											approval.payload?.preview?.title ?? approval.payload?.title ?? "This action",
										detail: approval.payload?.preview?.payload?.body,
									},
								},
				},
			};
		});
		controller.updateWorkspace((prev) => {
			const thread = prev.threads[threadId];
			if (!thread) return prev;
			if (open === undefined) {
				if (thread.questionnaire === undefined) return prev;
				const { questionnaire: _answered, ...rest } = thread;
				return { ...prev, threads: { ...prev.threads, [threadId]: rest } };
			}
			if (thread.questionnaire?.interactionId === open.id) return prev;
			return {
				...prev,
				threads: {
					...prev.threads,
					[threadId]: {
						...thread,
						questionnaire: {
							interactionId: open.id,
							revision: open.revision ?? 1,
							...(mcp ??
								(open.payload?.kind === "plan_review"
									? {
											planRevision: open.payload.planRevision,
											questions: [
												{
													id: "plan_decision",
													kind: "single" as const,
													title: open.payload.title ?? "Review plan",
													description: open.payload.body,
													required: true,
													options: [
														{ value: "approve", label: "Approve plan" },
														{ value: "request_changes", label: "Request changes" },
														{ value: "reject", label: "Reject plan" },
													],
												},
												{
													id: "plan_feedback",
													kind: "text" as const,
													title: "Feedback (optional)",
													required: false,
												},
											],
										}
									: { questions: (open.payload?.questions ?? []).map(toQuestion) })),
							stepIndex: 0,
							answers: {},
						},
					},
				},
			};
		});
	};
	return controller.subscribe(() => {
		const { workspace } = controller.getState();
		const thread = workspace.threads[threadId];
		if (!thread) return;
		const waiting = workspace.directory.threads.get(threadId)?.attention.nextInteractionId ?? "";
		const key = `${waiting}:${thread.rows.length}:${thread.running}:${thread.questionnaire?.receiptStatus ?? ""}:${thread.approval?.submitting ?? ""}`;
		if (key === seen) return;
		seen = key;
		void refresh(++generation);
	});
}
