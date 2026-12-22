import type { RunRecord } from "@hudson/protocol/model-roles";
import { isRunEnd } from "@hudson/shared/run-end";
import { runEndEntryFields } from "./notice-text.ts";
import { normalizeToolPresentationDetails } from "./presentation-projector.ts";

const EFFORTS: Readonly<Record<string, string>> = { xhigh: "extra high" };
const NOTES: Readonly<Record<NonNullable<RunRecord["note"]>, string>> = {
	fast_unavailable: "Fast isn’t available here, so this ran at the usual speed.",
	fast_limit: "Today’s fast replies are used up, so this ran at the usual speed.",
	fast_unverified: "Hudson couldn’t check your fast limit, so this ran at the usual speed.",
};

const modelName = (slug: string) =>
	slug
		.replace(/^gpt-/u, "GPT-")
		.replace(/-([a-z])/gu, (_, letter: string) => ` ${letter.toUpperCase()}`);

function howItRan(payload: Readonly<Record<string, unknown>>): string | undefined {
	const run = payload.run as Partial<RunRecord> | undefined;
	if (typeof payload.modelId !== "string" || typeof run?.effort !== "string") return undefined;
	const fast = run.speed === "fast";
	const exception = run.note
		? NOTES[run.note]
		: fast && run.served === "standard"
			? "Fast was asked for. It ran at the usual speed."
			: fast && run.served === "unconfirmed"
				? "Fast was asked for. The speed wasn’t confirmed."
				: "";
	return [
		[
			modelName(payload.modelId),
			`${EFFORTS[run.effort] ?? run.effort} effort`,
			...(run.served === "fast" ? ["fast"] : []),
		].join(" · "),
		exception,
	]
		.filter(Boolean)
		.join("\n");
}

type WireRow = Readonly<Record<string, unknown>>;

const wireRow = (value: unknown): WireRow =>
	typeof value === "object" && value !== null ? (value as WireRow) : {};

const wireText = (value: unknown): string => (typeof value === "string" ? value : "");

const MISSION_OUTCOMES: Readonly<Record<string, string>> = {
	succeeded: "Mission completed",
	partial: "Mission partly completed",
	failed: "Mission failed",
	cancelled: "Mission cancelled",
};

function missionDeliveryNotice(payload: WireRow, text: string, reportsApart: boolean) {
	const sender = wireRow(payload.sender);
	const data = wireRow(payload.data);
	if (sender.kind !== "service" || typeof data.missionId !== "string") return undefined;
	let packet: WireRow = {};
	try {
		packet = wireRow(wireRow(JSON.parse(text)).packet);
	} catch {}
	const summary = wireText(packet.outcome_summary);
	return {
		title:
			data.kind === "briefing"
				? (MISSION_OUTCOMES[wireText(packet.outcome)] ?? "Mission report")
				: "Mission update",
		body:
			reportsApart && data.kind === "briefing"
				? "The report is under Mission briefings."
				: summary || "Hudson passed a mission update to the project manager.",
	};
}

const PASSAGE = /\n\n(?:Plan passage pas_|Instruction ins_)[0-9a-f]{12,16}\. .*$/u;
const ENVELOPE = /^<hudson_message\b[^>]*>\n([\s\S]*)\n<\/hudson_message>$/u;

function helperReportNotice(payload: WireRow, text: string) {
	const report = wireRow(wireRow(payload.data).helperReport);
	if (typeof report.name !== "string") return undefined;
	const stopped = report.state === "failed";
	return {
		title: `Helper ${report.name} ${stopped ? "stopped" : "finished"}`,
		body: text.replace(/^Helper \S+ \([^)]*\) (?:finished|stopped):\s*/u, "").trim(),
	};
}

export function roomTranscriptEntries(
	rows: unknown,
	options: { readonly missionReportsApart?: boolean } = {},
): readonly import("./projection.ts").TranscriptEntry[] {
	if (!Array.isArray(rows)) return [];
	let opener = 0;
	return rows.flatMap((raw): import("./projection.ts").TranscriptEntry[] => {
		const row = wireRow(raw);
		const payload = wireRow(row.payload);
		const entryId = row.id;
		const createdAt = row.createdMs;
		if (
			typeof entryId !== "number" ||
			!Number.isSafeInteger(entryId) ||
			typeof createdAt !== "number"
		)
			return [];
		const modelMessages = Array.isArray(row.model)
			? row.model
			: Array.isArray(payload.model)
				? payload.model
				: [];
		const extractContentText = (content: unknown): string => {
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return "";
			return content
				.flatMap((part) => {
					const block = wireRow(part);
					return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
				})
				.join("");
		};
		const said = (role: string) =>
			typeof payload.text === "string"
				? payload.text
				: modelMessages
						.flatMap((message: { role?: string; content?: unknown }) => {
							if (message.role !== role) return [];
							const text = extractContentText(message.content);
							return text.length > 0 ? [text] : [];
						})
						.join("\n");
		switch (row.kind) {
			case "user": {
				opener = entryId;
				const delivery =
					missionDeliveryNotice(payload, said("user"), options.missionReportsApart === true) ??
					helperReportNotice(payload, said("user"));
				if (delivery) return [{ entryId, kind: "wake", createdAt, ...delivery }];
				const attachments = Array.isArray(payload.attachments)
					? payload.attachments.flatMap((rawAtt) => {
							const att = wireRow(rawAtt);
							const id =
								typeof att.sha256 === "string"
									? att.sha256
									: typeof att.hash === "string"
										? att.hash
										: "";
							if (!id) return [];
							const mediaType = wireText(att.mediaType) || "application/octet-stream";
							return [
								{
									id,
									name: wireText(att.name) || "attachment",
									mediaType,
									size:
										typeof att.bytes === "number"
											? att.bytes
											: typeof att.size === "number"
												? att.size
												: 0,
									role: mediaType.startsWith("image/") ? ("image" as const) : ("file" as const),
									state: "done" as const,
								},
							];
						})
					: [];
				return [
					{
						entryId,
						kind: "user",
						createdAt,
						text: said("user").replace(ENVELOPE, "$1").replace(PASSAGE, ""),
						...(attachments.length > 0 ? { attachments } : {}),
					},
				];
			}
			case "assistant": {
				const rawCalls = Array.isArray(payload.toolCalls) ? payload.toolCalls : [];
				const modelCalls = modelMessages.flatMap(
					(message: { role?: string; content?: unknown }) => {
						if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
						return message.content.flatMap((part) => {
							const block = wireRow(part);
							if (
								block.type !== "toolCall" ||
								typeof block.id !== "string" ||
								block.id.length === 0
							)
								return [];
							return [
								{
									callId: block.id,
									toolName: wireText(block.name),
									input: block.arguments,
								},
							];
						});
					},
				);
				const payloadCalls = rawCalls.flatMap((rawCall) => {
					const call = wireRow(rawCall);
					if (typeof call.callId !== "string" || call.callId.length === 0) return [];
					let input: unknown = call.input;
					if (input === undefined && typeof call.argumentsJson === "string") {
						try {
							input = JSON.parse(call.argumentsJson);
						} catch {
							input = call.argumentsJson;
						}
					}
					return [{ callId: call.callId, toolName: wireText(call.name), input }];
				});
				const toolCalls = payloadCalls.length > 0 ? payloadCalls : modelCalls;
				const text = said("assistant");
				const ran = howItRan(payload);
				if (text.length === 0 && toolCalls.length === 1 && toolCalls[0]) {
					return [
						{
							entryId,
							kind: "tool_call",
							createdAt,
							callId: toolCalls[0].callId,
							toolName: toolCalls[0].toolName,
							input: toolCalls[0].input,
						},
					];
				}
				return [
					{
						entryId,
						kind: "assistant",
						createdAt,
						text,
						...(ran ? { ran } : {}),
						...(toolCalls.length > 0 ? { toolCalls } : {}),
					},
				];
			}
			case "tool_result": {
				const modelResult = wireRow(
					modelMessages.find((message: { role?: string }) => message.role === "toolResult"),
				);
				const result =
					Object.keys(wireRow(payload.result)).length > 0 ? wireRow(payload.result) : modelResult;
				const detailsObj = wireRow(result.details);
				const structuredObj = wireRow(result.structured);
				const merged: Record<string, unknown> = { ...detailsObj, ...structuredObj };
				if (typeof merged.diff !== "string" && Array.isArray(merged.files)) {
					const fileDiffs = merged.files
						.map((item) => wireText(wireRow(item).diff))
						.filter((part) => part.length > 0);
					if (fileDiffs.length > 0) merged.diff = fileDiffs.join("\n");
				}
				normalizeToolPresentationDetails(merged);
				const mergedDetails = Object.keys(merged).length > 0 ? merged : undefined;
				const contentText = (Array.isArray(result.content) ? result.content : [])
					.map((part) => wireText(wireRow(part).text))
					.filter((part) => part.length > 0)
					.join("\n");
				const output =
					contentText.length > 0
						? contentText
						: Object.keys(structuredObj).length > 0
							? JSON.stringify(structuredObj)
							: "";
				return [
					{
						entryId,
						kind: "tool_result",
						createdAt,
						callId:
							wireText(payload.callId) ||
							wireText(payload.toolCallId) ||
							wireText(modelResult.toolCallId),
						ok: payload.isError !== true && result.isError !== true,
						summary: wireText(payload.toolName) || wireText(modelResult.toolName),
						output,
						...(mergedDetails !== undefined ? { details: mergedDetails } : {}),
					},
				];
			}
			case "notice":
				if (!isRunEnd(payload.kind)) return [];
				return [
					{
						entryId,
						kind: "hudson.run_end",
						createdAt,
						openerEntryId: opener,
						...runEndEntryFields(payload),
						filesChanged: 0,
					},
				];
			default:
				return [];
		}
	});
}
