import { basename, join } from "node:path";
import {
	type PageReplyParams,
	type PageReplyResult,
	pagesContracts,
} from "@hudson/protocol/ssp/pages";
import { openPageStorage } from "@hudson/store/page-storage";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { contracted, type SspDeps, type SspHandlers } from "./context.ts";

function neutralizeAtMentions(text: string): string {
	return text.replace(/(^|[^\w])@([A-Za-z0-9_.-]+)/gu, "$1@\u200b$2");
}

function escapePageReplyBody(text: string): string {
	const escapedTags = text
		.replace(/<\s*\/\s*untrusted-page-reply\s*>/giu, "&lt;/untrusted-page-reply&gt;")
		.replace(/<\s*untrusted-page-reply\b/giu, "&lt;untrusted-page-reply");
	return neutralizeAtMentions(escapedTags);
}

function formatPageReplyText(input: {
	readonly pagePath: string;
	readonly pageSha256: string;
	readonly text: string;
}): string {
	const name = basename(input.pagePath) || "page.html";
	const shortHash = input.pageSha256.slice(0, 12);
	const body = escapePageReplyBody(input.text);
	return [
		`From ${name} (unreviewed page output, sha256:${shortHash}):`,
		`<untrusted-page-reply file=${JSON.stringify(name)} sha256=${JSON.stringify(input.pageSha256)}>`,
		body,
		"</untrusted-page-reply>",
	].join("\n");
}

export const makePagesHandlers = (deps: SspDeps): SspHandlers => ({
	"page.reply": contracted(
		(call) =>
			Effect.gen(function* () {
				const params = call.params as PageReplyParams;
				const row = yield* deps.store
					.read((tx) =>
						tx.get<{
							readonly thread_id: string;
							readonly directory_path: string;
							readonly lifecycle: string;
							readonly placement_state: string;
							readonly placement_epoch: number;
						}>(
							"SELECT thread_id, directory_path, lifecycle, placement_state, placement_epoch FROM threads WHERE thread_id = ?",
							params.threadId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (!row || row.lifecycle === "deleted") {
					return yield* new HostCallError({
						code: "unknown_thread",
						message: `Thread ${params.threadId} not found`,
					});
				}
				if (row.placement_state !== "here") {
					return yield* new HostCallError({
						code: "fenced",
						message: `Thread ${params.threadId} is not placed on this host`,
					});
				}

				const framedText = formatPageReplyText({
					pagePath: params.pagePath,
					pageSha256: params.pageSha256,
					text: params.text,
				});
				const requestId = call.reqId || `page_${params.nonce}`;
				const rawPrincipal = (call.req as { readonly principalId?: unknown }).principalId;
				const senderId =
					typeof rawPrincipal === "string" && rawPrincipal.length > 0
						? rawPrincipal
						: deps.identity.principalId;

				const admitted = yield* deps.deliveries
					.admit({
						threadId: params.threadId,
						requestId,
						kind: "input",
						sender: {
							type: "device",
							id: senderId,
							...(call.req.isOwnerSocket ? { localOwner: true } : {}),
						},
						payload: {
							content: [{ type: "text", text: framedText }],
							data: {
								untrustedPageOutput: true,
								excludeFromMemoryCapture: true,
								expandMentions: false,
								pagePath: params.pagePath,
								pageSha256: params.pageSha256,
								nonce: params.nonce,
								...(params.data ?? {}),
							},
							uploads: [],
							whenBusy: "followUp",
						},
						placementEpoch: row.placement_epoch,
						interactive: true,
					})
					.pipe(
						Effect.mapError((err) =>
							err instanceof HostCallError
								? err
								: new HostCallError({ code: "unavailable", message: err.message }),
						),
					);

				deps.triggerDeliveryWake();
				yield* Effect.scoped(
					openPageStorage(join(deps.layout.home, "page-storage.sqlite")).pipe(
						Effect.flatMap((pageStorage) =>
							Effect.gen(function* () {
								const pageScope = {
									hostId: deps.identity.hostId,
									threadId: params.threadId,
									documentPath: params.pagePath,
									allowedRoot: row.directory_path,
								};
								const prev = yield* pageStorage.getState(pageScope);
								yield* pageStorage.setState(pageScope, {
									...prev,
									lastReplyNonce: params.nonce,
									lastReplySha256: params.pageSha256,
									lastDeliveryId: admitted.delivery.delivery_id,
									updatedAtMs: String(call.nowMs),
								});
							}),
						),
					),
				).pipe(Effect.ignore);
				const result: PageReplyResult = {
					ok: true,
					deliveryId: admitted.delivery.delivery_id,
					requestId,
					pageSha256: params.pageSha256,
					framedText,
				};
				return result;
			}),
		deps.store,
		pagesContracts["page.reply"],
	),
});
