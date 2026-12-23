import { channel } from "node:diagnostics_channel";
import { existsSync, constants as fsConstants } from "node:fs";
import { mkdir, open, realpath, stat } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import type * as ExecutiveTools from "@hudson/agent/executive-tools";
import type { ToolExecutionError } from "@hudson/agent/types";
import type { InferenceProviderService } from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { ARTIFACT_PART_BYTES, ARTIFACT_PARTS } from "@hudson/protocol/executive";
import type { ThreadId } from "@hudson/protocol/ids";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { missionTurn } from "../runner-ports/ordinary-coordination.ts";
import {
	ConnectorRecords,
	Strings,
	type WorkAllowedFn,
	type WorkErrorHelpers,
	type WorkRuntimeState,
} from "./types.ts";

const INLINE_BYTES = 16 * 1024;
const ORDINARY_RERUN = new Set(["spawn_agent", "await", "send_input", "close_agent"]);
// invariant(02-keyed-effect-recovery): the daemon records these calls under an id derived from the task and call, so a repeat after a lost reply returns the first result; besides them only a plain read may be repeated.
const RECORDED_CALLS = new Set([
	...ORDINARY_RERUN,
	"candidate_filter",
	"mission_artifact_publish",
	"mission_artifact_read",
	"mission_settle",
]);

const READ_CALLS = new Set([
	"account_snapshot",
	"candidate_inbox",
	"effect_receipts",
	"inspect_backstage",
	"memory_read",
	"project_snapshot",
	"work_find",
]);

async function readPublishableFile(workspace: string, requested: unknown) {
	if (typeof requested !== "string") throw new Error();
	const root = await realpath(workspace);
	const path = resolve(root, requested);
	if (!path.startsWith(root + sep) || path !== (await realpath(path))) throw new Error();
	const file = await open(
		path,
		fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
	);
	try {
		const [info, current] = await Promise.all([file.stat(), stat(path)]);
		if (
			!info.isFile() ||
			info.nlink !== 1 ||
			info.size > ARTIFACT_PART_BYTES * ARTIFACT_PARTS ||
			info.ino !== current.ino ||
			info.dev !== current.dev ||
			path !== (await realpath(path))
		)
			throw new Error();
		const buffer = Buffer.alloc(info.size + 1);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
		if (bytesRead !== info.size) throw new Error();
		return { name: basename(path), bytes: buffer.subarray(0, info.size) };
	} finally {
		await file.close();
	}
}

// invariant(mission-control-11): a saved artifact can only create a new file inside the assignment's own write paths, never replace work that is already there.
async function saveArtifact(
	workspace: string,
	writePaths: readonly string[],
	requested: string,
	bytes: Buffer,
) {
	const root = await realpath(workspace);
	const path = resolve(root, requested);
	const within = relative(root, path).normalize("NFC");
	const assigned = within.toLowerCase();
	if (
		!path.startsWith(root + sep) ||
		!writePaths.some((own) => own === "" || assigned === own || assigned.startsWith(`${own}/`))
	)
		throw new Error();
	let parent = dirname(path);
	while (!existsSync(parent)) parent = dirname(parent);
	if ((await realpath(parent)) !== parent) throw new Error();
	await mkdir(dirname(path), { recursive: true });
	const file = await open(
		path,
		fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
		0o644,
	);
	try {
		await file.writeFile(bytes);
	} finally {
		await file.close();
	}
	return within;
}

type CoordinationCaller = ReturnType<typeof makeCoordinationCaller>;

export function makeCoordinationCaller(input: {
	readonly executiveSeat: boolean;
	readonly journal: ThreadJournalService;
	readonly state: WorkRuntimeState;
	readonly deny: WorkErrorHelpers["deny"];
	readonly ToolExecutionErrorClass: typeof ToolExecutionError;
	readonly getPrincipalGeneration: (taskGeneration: number) => number | undefined;
	readonly invalidateAllMount: Effect.Effect<void>;
	readonly invalidateAssignedMount: Effect.Effect<void>;
}) {
	return (tool: string, args: Record<string, unknown>, ctx: { taskId: number; callId: string }) =>
		Effect.gen(function* () {
			const binding = yield* input.journal
				.read((tx) => missionTurn(tx, ctx.taskId))
				.pipe(
					Effect.mapError(() => input.deny(tool, "Unable to read assignment binding", "failed")),
				);
			if (!input.executiveSeat && binding && !binding.assignment && ORDINARY_RERUN.has(tool))
				return { content: [], structured: { unsent: true } as Record<string, unknown> };
			if (!input.state.session)
				return yield* new input.ToolExecutionErrorClass({
					code: "unavailable",
					toolName: tool,
					message: "Mission host is offline",
				});
			const task = binding && {
				taskId: binding.turn.id,
				taskCreatedMs: binding.turn.created_ms,
				missionId: binding.assignment?.missionId ?? "",
				generation: binding.assignment?.generation ?? 1,
				...(binding.assignment?.runId ? { runId: binding.assignment.runId } : {}),
			};
			if (!task) return yield* input.deny(tool, "Missing mission turn");
			const call =
				RECORDED_CALLS.has(tool) || READ_CALLS.has(tool)
					? input.state.session.retryDisconnectedCall
					: input.state.session.call;
			const reply = yield* call("mission.tool", {
				tool,
				args,
				callId: ctx.callId,
				...task,
				principalGeneration: input.getPrincipalGeneration(task.generation),
			}).pipe(
				Effect.tapError(() => input.invalidateAllMount),
				Effect.ensuring(input.invalidateAssignedMount),
				Effect.mapError((e) => input.deny(tool, e.message, "failed")),
			);
			channel("hudson.mission.phase").publish({
				stage: "after:tool-receipt",
				requestId: ctx.callId,
			});
			const result = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
				reply.header.result,
			);
			return {
				content: [{ type: "text" as const, text: JSON.stringify(result) }],
				structured: {
					...result,
					missionId: result.missionId ?? task.missionId,
					generation: result.generation ?? task.generation,
				} as Record<string, unknown>,
			};
		});
}

export function makeExecutiveReadTool(input: {
	readonly workspace: string;
	readonly writePaths: readonly string[];
	readonly provider: InferenceProviderService;
	readonly model: string;
	readonly threadId: ThreadId;
	readonly scopedRole: string;
	readonly deny: WorkErrorHelpers["deny"];
	readonly applyCoordination: CoordinationCaller;
	readonly executive: typeof ExecutiveTools;
}): Parameters<typeof ExecutiveTools.executiveReadTools>[0] {
	return (name, args, ctx) =>
		Effect.gen(function* () {
			if (name === "mission_artifact_publish") {
				const file = yield* Effect.tryPromise({
					try: () => readPublishableFile(input.workspace, args.path),
					catch: () => input.deny(name, "Publish a regular workspace file of up to 1 MiB."),
				});
				const count = Math.ceil(file.bytes.length / ARTIFACT_PART_BYTES);
				const chunk = (index: number) =>
					file.bytes
						.subarray(index * ARTIFACT_PART_BYTES, (index + 1) * ARTIFACT_PART_BYTES)
						.toString("base64");
				if (count <= 1)
					return yield* input.applyCoordination(name, { name: file.name, bytes: chunk(0) }, ctx);
				const digest = sha256Hex(file.bytes);
				for (let index = 0; index < count - 1; index++)
					yield* input.applyCoordination(
						name,
						{ name: file.name, bytes: chunk(index), part: { digest, index, count } },
						{ ...ctx, callId: `${ctx.callId}/part-${index}` },
					);
				return yield* input.applyCoordination(
					name,
					{ name: file.name, bytes: chunk(count - 1), part: { digest, index: count - 1, count } },
					ctx,
				);
			}
			if (name === "mission_artifact_read" && typeof args.path === "string") {
				const { path } = args;
				const { structured } = yield* input.applyCoordination(name, { digest: args.digest }, ctx);
				const { bytes, parts, ...artifact } = structured;
				const chunks = [Buffer.from(String(bytes), "base64")];
				for (let part = 1; part < Number(parts); part++) {
					const next = yield* input.applyCoordination(
						name,
						{ digest: args.digest, part },
						{ ...ctx, callId: `${ctx.callId}/part-${part}` },
					);
					chunks.push(Buffer.from(String(next.structured.bytes), "base64"));
				}
				const whole = Buffer.concat(chunks);
				if (sha256Hex(whole) !== args.digest)
					return yield* input.deny(name, "The file did not arrive intact. Read it again.");
				const saved = yield* Effect.tryPromise({
					try: () => saveArtifact(input.workspace, input.writePaths, path, whole),
					catch: () =>
						input.deny(name, "Save to a new file inside the paths this assignment may write."),
				});
				const kept = { ...artifact, path: saved };
				return {
					content: [{ type: "text" as const, text: canonicalJson(kept) }],
					structured: kept,
				};
			}
			const raw = yield* input.applyCoordination(name, args, ctx);
			if (name === "mission_artifact_read" && Number(raw.structured.size) > INLINE_BYTES)
				return yield* input.deny(name, "This file is large. Give a path and read it from there.");
			if (name === "connector_read" && raw.structured.state === "ready") {
				const findings = yield* input.executive.classifyConnector(
					input.provider,
					input.model,
					raw.structured.records,
					ctx,
				);
				const fresh = yield* input.applyCoordination(
					name,
					{ ...args, validateOnly: true },
					{ ...ctx, callId: `${ctx.callId}/validate` },
				);
				const read = Schema.decodeUnknownSync(Strings)(raw.structured.audience);
				const current =
					fresh.structured.state === "authorized"
						? Schema.decodeUnknownSync(Strings)(fresh.structured.audience)
						: [];
				const audience = read.includes("*")
					? current
					: read.filter((a) => current.includes("*") || current.includes(a));
				if (!audience.length) return yield* input.deny(name, "The source or assignment changed.");
				const records = Schema.decodeUnknownSync(ConnectorRecords)(raw.structured.records);
				return {
					content: [
						{
							type: "text" as const,
							text: canonicalJson(findings.map((f) => ({ ...f, sourceThread: input.threadId }))),
						},
					],
					structured: {
						findings,
						historyReceipt: {
							audience,
							text: records.map((r) => String(r.attributes.excerpt ?? r.title)).join("\n"),
						},
					},
				};
			}
			const field = name === "candidate_inbox" ? "candidates" : "hits";
			const classify =
				name === "candidate_inbox"
					? input.executive.classifyCandidates
					: input.scopedRole === "dream" && name === "memory_read"
						? input.executive.classifyDreamMemory
						: name.startsWith("history_")
							? input.executive.readInQuarantine
							: undefined;
			if (!classify) return raw;
			const findings = yield* classify(input.provider, input.model, raw.structured[field], ctx);
			const first = findings[0];
			const recheckArgs =
				name === "history_search" && first && "beforeEntryId" in first
					? { ...args, beforeEntryId: first.beforeEntryId + 1 }
					: args;
			const rechecked = yield* input.applyCoordination(name, recheckArgs, ctx);
			const pinned = (structured: Record<string, unknown>) =>
				canonicalJson(field === "hits" ? structured.hits : structured);
			if (pinned(rechecked.structured) !== pinned(raw.structured))
				return yield* input.deny(name, "Source authorization changed.");
			return {
				content: [{ type: "text" as const, text: canonicalJson(findings) }],
				structured: field === "hits" ? { findings } : { candidates: findings },
			};
		});
}

export function makeDreamContextAttestor(allowed: WorkAllowedFn) {
	return (
		task: unknown,
		readEpoch: unknown,
		spans: readonly unknown[],
		assignment: unknown,
	): Effect.Effect<boolean> =>
		Effect.gen(function* () {
			const token = crypto.randomUUID();
			const steps = [
				{ phase: "begin", spans: [] as typeof spans },
				...Arr.chunksOf(spans, 32).map((part) => ({
					phase: "append",
					spans: part,
				})),
				{ phase: "seal", spans: [] as typeof spans },
			];
			for (const step of steps) {
				const ok = yield* allowed("mission.tool", {
					tool: "dream_context",
					...(assignment ? { assignment } : {}),
					task,
					readEpoch,
					token,
					...step,
				});
				if (!ok) return false;
			}
			return true;
		});
}
