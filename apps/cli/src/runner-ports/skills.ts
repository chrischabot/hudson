import type { SkillScope } from "@hudson/agent/types";
import { BpSkillsReadResult, BpSkillsResolveResult } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { runnerBroker } from "./broker.ts";
import type { RunnerPortMount } from "./context.ts";

const OFFSET_MARKER = /^(.+)#hudson-offset=(\d+)$/u;
const MAX_PAGES = 64;
const SCOPES: readonly SkillScope[] = ["thread", "role", "project", "owner"];

export const mountSkillPorts: RunnerPortMount = (context) => ({
	skills: (toolName, args, ctx) =>
		Effect.gen(function* () {
			const refuse = (code: "unavailable" | "invalid_arguments" | "failed", message: string) =>
				new context.ToolExecutionError({ code, toolName, message });
			const broker = runnerBroker(context);
			if (!broker)
				return yield* refuse("unavailable", "Broker unavailable. Core tools still work.");
			const name = String(args.name ?? "");
			const decodeFailed = () => refuse("failed", "The broker returned a malformed skill reply.");
			const { skills } = yield* broker
				.call(toolName, "skills.resolve", { threadId: broker.threadId, scope: {} })
				.pipe(
					Effect.flatMap((reply) =>
						Schema.decodeUnknownEffect(BpSkillsResolveResult)(reply.result).pipe(
							Effect.mapError(decodeFailed),
						),
					),
				);
			const skill = skills.find((candidate) => candidate.name === name);
			if (!skill)
				return yield* refuse(
					"invalid_arguments",
					`No skill named ${JSON.stringify(name)}. Available skills: ${skills
						.map((candidate) => candidate.name)
						.slice(0, 20)
						.join(", ")}.`,
				);
			const requested = typeof args.file === "string" && args.file !== "" ? args.file : "SKILL.md";
			const marker = OFFSET_MARKER.exec(requested);
			const file = marker?.[1] ?? requested;
			const offset = marker ? Number(marker[2]) : 0;
			let text = "";
			let files: readonly string[] = [];
			for (let page = 0, next: number | undefined = 0; next !== undefined; page++) {
				if (page === MAX_PAGES) return yield* refuse("failed", `${file} is too large to load.`);
				const read: typeof BpSkillsReadResult.Type = yield* broker
					.call(toolName, "skills.read", {
						rev: skill.rev,
						...(file === "SKILL.md" ? {} : { file }),
						...(next > 0 ? { offset: next } : {}),
						load: { name, callId: broker.callId(ctx) },
					})
					.pipe(
						Effect.flatMap((reply) =>
							Schema.decodeUnknownEffect(BpSkillsReadResult)(reply.result).pipe(
								Effect.mapError(decodeFailed),
							),
						),
					);
				if (read.binary)
					return yield* refuse(
						"invalid_arguments",
						`${file} is a binary file. Use its script or asset under $HUDSON_SKILLS/${skill.rev}/.`,
					);
				text += read.text;
				files = read.files ?? files;
				next = read.nextOffset;
			}
			const { renderSkillContentPage } = yield* Effect.promise(
				() => import("@hudson/agent/skills"),
			);
			const page = yield* renderSkillContentPage({
				record: {
					name: skill.name,
					revision: skill.rev,
					scope:
						skill.origin === "bundled"
							? "bundled"
							: (SCOPES.find((scope) => scope === skill.scope) ?? "owner"),
					origin: skill.origin,
					frontmatter: { name: skill.name, description: skill.description },
					body: text,
					files: [...new Set(["SKILL.md", ...files])],
					diagnostics: [],
				},
				file,
				rawContent: text,
				offset,
				...(typeof args.args === "string" ? { argsText: args.args } : {}),
			}).pipe(Effect.mapError((error) => refuse("invalid_arguments", error.message)));
			return {
				content: [{ type: "text", text: page.text }],
				structured: {
					name: page.name,
					revision: page.revision,
					file: page.file,
					offset: page.offset,
					endOffset: page.endOffset,
					truncated: page.truncated,
				},
			};
		}),
});
