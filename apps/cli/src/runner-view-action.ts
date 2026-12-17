import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { rpMethodTable } from "@hudson/protocol/rp";
import type { AppCallRequest } from "@hudson/protocol/shapes";
import type { RpFaultError, RpReply } from "@hudson/runner/rp";
import type { ThreadEngineService } from "@hudson/runner/types";
import type { JournalOp, ThreadJournalService } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { runnerBroker } from "./runner-ports/broker.ts";
import type { RunnerPortContext } from "./runner-ports/context.ts";

const MAX_APP_ACTION_BYTES = 10 * 1024 * 1024;
const MAX_APP_CONTEXT_CODEPOINTS = 4_000;
const APP_ACTION_DOC_KIND = "hudson.app-action";
const APP_CONTEXT_DOC_KIND = "hudson.app-context";

type ViewActionParams = {
	readonly requestId: string;
	readonly owner: string;
	readonly request: typeof AppCallRequest.Type;
};

interface RecordedAppBinding {
	readonly appInstanceId: string;
	readonly sourceId: string;
	readonly sourceRevision?: string;
	readonly brokerCallId: string;
	readonly server: string;
	readonly resourceUri: string;
}

interface StoredActionReceipt {
	readonly digest: string;
	readonly conversationId: number;
	readonly result: unknown;
}

const contract = rpMethodTable["thread.viewAction"];
const decodeViewActionParams = Schema.decodeUnknownEffect(
	contract?.params as Schema.Codec<unknown>,
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function parseBinding(raw: unknown, appInstanceId: string): RecordedAppBinding | undefined {
	if (!isRecord(raw)) return undefined;
	if (
		raw.appInstanceId !== appInstanceId ||
		typeof raw.sourceId !== "string" ||
		typeof raw.brokerCallId !== "string" ||
		typeof raw.server !== "string" ||
		typeof raw.resourceUri !== "string"
	) {
		return undefined;
	}
	return {
		appInstanceId,
		sourceId: raw.sourceId,
		...(typeof raw.sourceRevision === "string" ? { sourceRevision: raw.sourceRevision } : {}),
		brokerCallId: raw.brokerCallId,
		server: raw.server,
		resourceUri: raw.resourceUri,
	};
}

function extractMessageText(params: unknown): string {
	if (typeof params === "string") return params;
	if (!isRecord(params)) return "";
	if (typeof params.text === "string") return params.text;
	if (typeof params.message === "string") return params.message;
	if (Array.isArray(params.content)) {
		return params.content
			.flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
			.join("\n");
	}
	return "";
}

export const makeViewActionRequests = (ctx: {
	readonly threadId: string;
	readonly journal: ThreadJournalService;
	readonly engine: Pick<ThreadEngineService, "deliver">;
	readonly ports: RunnerPortContext;
	readonly wake: Effect.Effect<void>;
	readonly toRpFault: (error: unknown) => RpFaultError;
	readonly invalidParams: (message: string) => RpFaultError;
	readonly makeRpFault: (
		code: number,
		message: string,
		data: { readonly code: string; readonly detail?: unknown },
	) => RpFaultError;
}): Readonly<Record<string, (params: unknown) => Effect.Effect<RpReply, RpFaultError>>> => {
	const fault = Effect.mapError(ctx.toRpFault);
	const brokerFault = (error: unknown) => {
		const f = error as { code?: unknown; message?: unknown; detail?: unknown };
		return ctx.makeRpFault(
			-32000,
			typeof f.message === "string" ? f.message : "The broker refused the app request.",
			{
				code: typeof f.code === "string" ? f.code : "failed",
				...(f.detail !== undefined ? { detail: f.detail } : {}),
			},
		);
	};

	const findAppBinding = (conversationId: number, appInstanceId: string) =>
		ctx.journal
			.read((tx) => {
				const rows = tx.all<{ readonly payload_json: string }>(
					"SELECT payload_json FROM thread_entries WHERE conversation_id = ? AND kind = 'tool_result' ORDER BY id DESC LIMIT 200",
					conversationId,
				);
				for (const row of rows) {
					let payload: unknown;
					try {
						payload = JSON.parse(row.payload_json);
					} catch {
						continue;
					}
					if (!isRecord(payload)) continue;
					const result = isRecord(payload.result) ? payload.result : undefined;
					const details = isRecord(result?.details)
						? result.details
						: isRecord(payload.details)
							? payload.details
							: undefined;
					const structured = isRecord(result?.structured) ? result.structured : undefined;
					const candidates = [details, details?.appBinding, structured, structured?.appBinding];
					for (const candidate of candidates) {
						const parsed = parseBinding(candidate, appInstanceId);
						if (parsed !== undefined) return parsed;
					}
				}
				return undefined;
			})
			.pipe(fault);

	const upsertDoc = (
		conversationId: number,
		kind: string,
		familyKey: string,
		payload: unknown,
		extraOps: readonly JournalOp[] = [],
	) =>
		Effect.gen(function* () {
			const existing = yield* ctx.journal
				.read((tx) =>
					tx.getDocumentAsOf(
						{ kind, scopeKind: "conversation", ownerId: conversationId, isFamily: true, familyKey },
						Number.MAX_SAFE_INTEGER,
					),
				)
				.pipe(fault);
			const payloadJson = JSON.stringify(payload);
			const docOp: JournalOp = existing
				? {
						_tag: "WriteDocRevision",
						documentId: existing.document.id,
						revKind: "base",
						payloadJson,
					}
				: {
						_tag: "CreateDocument",
						kind,
						scopeKind: "conversation",
						ownerId: conversationId,
						isFamily: true,
						familyKey,
						historyMode: "latest",
						forkMode: "current",
						initialPayloadJson: payloadJson,
					};
			yield* ctx.journal.commitBatch([docOp, ...extraOps], () => undefined).pipe(fault);
		});

	return {
		"thread.viewAction": (rawParams) =>
			Effect.gen(function* () {
				const parsed = (yield* decodeViewActionParams(rawParams).pipe(
					Effect.mapError(() => ctx.invalidParams("Invalid thread.viewAction request")),
				)) as ViewActionParams;
				const { requestId, owner, request } = parsed;
				if (request.threadId !== ctx.threadId) {
					return yield* ctx.makeRpFault(-32000, "The app request names a different thread.", {
						code: "forbidden",
					});
				}
				if (Buffer.byteLength(JSON.stringify(request.params), "utf8") > MAX_APP_ACTION_BYTES) {
					return yield* ctx.makeRpFault(-32000, "The app request exceeded the 10 MB limit.", {
						code: "too_large",
					});
				}
				const conversationId = yield* ctx.journal
					.read((tx) => tx.getMeta().active_conversation_id)
					.pipe(fault);
				const digest = sha256Hex(canonicalJson([owner, request]));

				const priorDoc = yield* ctx.journal
					.read((tx) =>
						tx.getDocumentAsOf(
							{
								kind: APP_ACTION_DOC_KIND,
								scopeKind: "conversation",
								ownerId: conversationId,
								isFamily: true,
								familyKey: requestId,
							},
							Number.MAX_SAFE_INTEGER,
						),
					)
					.pipe(fault);
				if (priorDoc?.baseRevision) {
					const stored = JSON.parse(priorDoc.baseRevision.payload_json) as StoredActionReceipt;
					if (stored.digest !== digest || stored.conversationId !== conversationId) {
						return yield* ctx.makeRpFault(
							-32000,
							"App action requestId already used with a different payload.",
							{ code: "conflict" },
						);
					}
					return { result: { result: stored.result } };
				}

				const nowMs = yield* Clock.currentTimeMillis;

				if (request.method === "ui/message") {
					const text = extractMessageText(request.params).trim();
					if (text.length === 0) {
						return yield* ctx.invalidParams("ui/message requires non-empty text content.");
					}
					const delivered = yield* ctx.engine
						.deliver({
							requestId,
							kind: "input",
							text,
							data: {
								origin: "mcp_app",
								appInstanceId: request.appInstanceId,
								owner,
							},
						})
						.pipe(fault);
					yield* ctx.wake;
					const actionResult = {
						accepted: true,
						appInstanceId: request.appInstanceId,
						submissionId: delivered.submissionId ?? delivered.requestId,
					};
					yield* upsertDoc(conversationId, APP_ACTION_DOC_KIND, requestId, {
						digest,
						conversationId,
						result: actionResult,
					});
					return { result: { result: actionResult } };
				}

				if (request.method === "ui/update-model-context") {
					const text = extractMessageText(request.params);
					if (Array.from(text).length > MAX_APP_CONTEXT_CODEPOINTS) {
						return yield* ctx.makeRpFault(
							-32000,
							"App model context exceeded the 4,000 character limit.",
							{ code: "too_large" },
						);
					}
					const actionResult = {
						ok: true,
						appInstanceId: request.appInstanceId,
						updatedAtMs: nowMs,
					};
					yield* upsertDoc(conversationId, APP_CONTEXT_DOC_KIND, request.appInstanceId, {
						appInstanceId: request.appInstanceId,
						text,
						updatedAtMs: nowMs,
					});
					yield* upsertDoc(conversationId, APP_ACTION_DOC_KIND, requestId, {
						digest,
						conversationId,
						result: actionResult,
					});
					return { result: { result: actionResult } };
				}

				const journalBinding = yield* findAppBinding(conversationId, request.appInstanceId);
				const envelope = isRecord(request.params) ? request.params : {};
				const passedBinding = parseBinding(envelope.binding, request.appInstanceId);
				const binding = journalBinding ?? passedBinding;
				if (!binding) {
					return yield* ctx.makeRpFault(
						-32000,
						`App instance '${request.appInstanceId}' is not active in this conversation.`,
						{ code: "not_in_view" },
					);
				}

				const broker = runnerBroker(ctx.ports);
				if (!broker || broker.threadId !== ctx.threadId) {
					return yield* ctx.makeRpFault(
						-32000,
						"This runner has no broker, so MCP App server calls are unavailable.",
						{ code: "unavailable" },
					);
				}

				const innerRequest = isRecord(envelope.request) ? envelope.request : envelope;
				const bpParams: Record<string, unknown> = {
					threadId: request.threadId,
					appInstanceId: request.appInstanceId,
					method: request.method,
					...(request.callId !== undefined ? { callId: request.callId } : {}),
					params: {
						binding,
						request: innerRequest,
					},
				};
				const brokerReply = yield* broker
					.request(request.callId ?? requestId, "apps.request", bpParams)
					.pipe(Effect.mapError(brokerFault));
				const replyRecord = isRecord(brokerReply.result) ? brokerReply.result : {};
				const innerResult = "result" in replyRecord ? replyRecord.result : brokerReply.result;

				const extraOps: JournalOp[] =
					request.method === "tools/call"
						? [
								{
									_tag: "AppendEntry",
									conversationId,
									kind: "notice",
									createdMs: nowMs,
									payloadJson: JSON.stringify({
										v: 1,
										kind: "hudson.app-call",
										appInstanceId: request.appInstanceId,
										callId: request.callId,
										server: binding.server,
										toolName: typeof innerRequest.name === "string" ? innerRequest.name : "",
										requestId,
									}),
									searchText: `MCP App ${binding.server} called ${typeof innerRequest.name === "string" ? innerRequest.name : "tool"}`,
								},
							]
						: [];

				yield* upsertDoc(
					conversationId,
					APP_ACTION_DOC_KIND,
					requestId,
					{
						digest,
						conversationId,
						result: innerResult,
					},
					extraOps,
				);
				return { result: { result: innerResult } };
			}),
	};
};
