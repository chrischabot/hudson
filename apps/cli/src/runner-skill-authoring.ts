import type { RegisteredTool } from "@hudson/agent/types";
import { BpSkillsDraftResult, BpSkillsSubmitResult } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { runnerBroker } from "./runner-ports/broker.ts";
import type { RunnerPortContext } from "./runner-ports/context.ts";

const skillName = {
	type: "string",
	pattern: "^[a-z0-9][a-z0-9-]{0,63}$",
	maxLength: 64,
	description: "Skill name matching its directory.",
};
const text = (description: string) => ({ type: "string", minLength: 1, description });
const op = (name: string, properties: Record<string, unknown>, required: readonly string[]) => ({
	type: "object",
	properties: { op: { type: "string", const: name }, ...properties },
	required: ["op", ...required],
	additionalProperties: false,
});

const DRAFT_PARAMETERS = {
	type: "object",
	properties: {
		skill: skillName,
		scope: { type: "string", enum: ["thread", "role", "project", "owner"] },
		ops: {
			type: "array",
			minItems: 1,
			items: {
				anyOf: [
					op(
						"create",
						{
							description: text("Plain-English purpose and triggers."),
							body: text("SKILL.md body."),
						},
						["description", "body"],
					),
					op("patch", { patch: text("Unified diff against baseRev.") }, ["patch"]),
					op("write_file", { path: text("Relative file path."), text: { type: "string" } }, [
						"path",
						"text",
					]),
					op("remove_file", { path: text("Relative file path.") }, ["path"]),
					op("retire", {}, []),
				],
			},
		},
		baseRev: text("Current revision; required to update or retire an existing skill."),
	},
	required: ["skill", "scope", "ops"],
	additionalProperties: false,
};

const SUBMIT_PARAMETERS = {
	type: "object",
	properties: {
		skill: skillName,
		draftRev: text("draftRev returned by skills_draft."),
		summary: text("One-line change summary shown to the owner."),
	},
	required: ["skill", "draftRev", "summary"],
	additionalProperties: false,
};

const reply = (value: Record<string, unknown>) => ({
	content: [{ type: "text" as const, text: JSON.stringify(value) }],
	structured: value,
});

export const makeSkillAuthoringTools = (context: RunnerPortContext): readonly RegisteredTool[] => {
	const unavailable = (toolName: string) =>
		new context.ToolExecutionError({
			code: "unavailable",
			toolName,
			message: "Broker unavailable. Core tools still work.",
		});
	const malformed = (toolName: string) =>
		new context.ToolExecutionError({
			code: "failed",
			toolName,
			message: "The broker returned a malformed skill reply.",
		});
	return [
		{
			name: "skills_draft",
			description:
				"Stage a skill create/update/retire as a draft (ops + optional baseRev); returns draftRev for skills_submit.",
			parameters: DRAFT_PARAMETERS,
			policy: {
				namespace: "skills",
				replay: "idempotent",
				readOnly: false,
				untrusted: false,
				deferred: true,
				tags: ["skills", "author", "draft", "create", "update", "retire"],
				signature:
					"skills_draft(args: { skill: string; scope: 'thread' | 'role' | 'project' | 'owner'; ops: SkillDraftOp[]; baseRev?: string }): Promise<{ draftRev: string; appliedInThread: boolean }>;",
			},
			execute: (args, ctx) =>
				Effect.gen(function* () {
					const broker = runnerBroker(context);
					if (!broker) return yield* unavailable("skills_draft");
					const result = yield* broker
						.call("skills_draft", "skills.draft", {
							threadId: broker.threadId,
							callId: broker.callId(ctx),
							skill: args.skill,
							scope: args.scope,
							ops: args.ops,
							...(typeof args.baseRev === "string" ? { baseRev: args.baseRev } : {}),
						})
						.pipe(
							Effect.flatMap((response) =>
								Schema.decodeUnknownEffect(BpSkillsDraftResult)(response.result).pipe(
									Effect.mapError(() => malformed("skills_draft")),
								),
							),
						);
					return reply({ ...result });
				}),
		},
		{
			name: "skills_submit",
			description: "Publish a verified skills_draft revision; returns the new skill revision.",
			parameters: SUBMIT_PARAMETERS,
			policy: {
				namespace: "skills",
				replay: "idempotent",
				readOnly: false,
				untrusted: false,
				deferred: true,
				tags: ["skills", "author", "publish", "submit"],
				signature:
					"skills_submit(args: { skill: string; draftRev: string; summary: string }): Promise<{ rev: string; recordId: string }>;",
			},
			execute: (args, ctx) =>
				Effect.gen(function* () {
					const broker = runnerBroker(context);
					if (!broker) return yield* unavailable("skills_submit");
					const result = yield* broker
						.call("skills_submit", "skills.submit", {
							threadId: broker.threadId,
							callId: broker.callId(ctx),
							skill: args.skill,
							draftRev: args.draftRev,
							summary: args.summary,
						})
						.pipe(
							Effect.flatMap((response) =>
								Schema.decodeUnknownEffect(BpSkillsSubmitResult)(response.result).pipe(
									Effect.mapError(() => malformed("skills_submit")),
								),
							),
						);
					return reply({ ...result });
				}),
		},
	];
};
