import { chmodSync, copyFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { mintUuidv7 } from "@hudson/shared/identity";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { sanitizeSspBoundary } from "../error-router.ts";
import { HostCallError } from "../errors.ts";
import { readThreadArchiveHeaderSync, THREAD_ARCHIVE_FILE } from "../removal.ts";
import { ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";
import { callThreadRunner } from "./runner-call.ts";

const ARCHIVE_MEDIA_TYPE = "application/vnd.hudson.thread-archive";
const JSONL_MEDIA_TYPE = "application/x-ndjson";

const ownerThreadDeleter =
	(deps: SspDeps, nowMs: number, requestId: string, retentionMs?: number) =>
	(threadId: string, placementEpoch: number) =>
		deps.removal.deleteThread({
			requestId,
			threadId,
			expectedPlacementEpoch: placementEpoch,
			...(retentionMs === undefined ? {} : { retentionMs }),
			drainWriter: () =>
				deps.runners
					.fenceThread(threadId, Number.MAX_SAFE_INTEGER)
					.pipe(Effect.mapError(mapStoreErr)),
			publishTombstone: (tid, epoch) =>
				Effect.sync(() => {
					deps.publisher.publish(
						"host:threads",
						{ kind: "thread.deleted", threadId: tid, placementEpoch: epoch },
						{ nowMs },
					);
				}),
		});

export const makeRemovalHandlers = (deps: SspDeps): SspHandlers => {
	const { blobs, publisher, removal } = deps;
	const transcriptJsonl = (threadId: string) =>
		Effect.gen(function* () {
			const pages: unknown[][] = [];
			let before: number | undefined;
			for (;;) {
				const page = asRecord(
					yield* callThreadRunner(deps, threadId, "thread.entries", {
						thread: threadId,
						conversation: "active",
						bodies: "full",
						limit: 200,
						...(before === undefined ? {} : { before }),
					}),
				);
				pages.unshift(Array.isArray(page.entries) ? page.entries : []);
				if (page.more !== true || typeof page.before !== "number") break;
				before = page.before;
			}
			return pages
				.flat()
				.map((entry) => `${JSON.stringify(entry)}\n`)
				.join("");
		});
	const importUploadedArchive = (digest: string, stage: string, title: string) =>
		Effect.gen(function* () {
			const blob = blobs.stat(digest);
			if (blob === undefined)
				return yield* new HostCallError({
					code: "not_found",
					message: "Upload the archive to this host before importing it.",
				});
			const directory = `.hudson-import-${stage.replaceAll(/[^0-9A-Za-z]/gu, "")}`;
			const staged = join(deps.layout.exportsDir, directory);
			return yield* Effect.acquireUseRelease(
				Effect.sync(() => {
					ensurePrivateDirectorySync(staged, { recursive: true, stopAt: deps.layout.home });
					copyFileSync(blob.path, join(staged, THREAD_ARCHIVE_FILE));
					chmodSync(join(staged, THREAD_ARCHIVE_FILE), 0o600);
				}),
				() =>
					Effect.gen(function* () {
						const header = yield* Effect.try({
							try: () => readThreadArchiveHeaderSync(join(staged, THREAD_ARCHIVE_FILE)),
							catch: () =>
								new HostCallError({
									code: "invalid",
									message: "That file is not a thread archive.",
								}),
						});
						return yield* removal.importThread({
							stage,
							directory,
							manifestSha256: header.manifestSha256,
							title,
						});
					}),
				() => Effect.sync(() => rmSync(staged, { recursive: true, force: true })),
			);
		});
	const exportThread = (threadId: string, stage: string, format: unknown) =>
		removal.exportThread({
			threadId,
			stage,
			format: format === "jsonl" ? "jsonl" : "archive",
			entriesJsonl: () => transcriptJsonl(threadId),
		});
	return {
		"thread.export": ownerOnly((call) =>
			sanitizeSspBoundary(
				exportThread(
					String(call.params.threadId ?? ""),
					String(call.params.stage ?? ""),
					call.params.format,
				).pipe(Effect.map((receipt) => ({ directory: receipt.directory, receipt }))),
				"thread.export",
			),
		),
		"thread.export.file": ownerOnly(({ params }) =>
			sanitizeSspBoundary(
				Effect.gen(function* () {
					const threadId = String(params.threadId ?? "");
					const receipt = yield* exportThread(threadId, yield* mintUuidv7, params.format);
					const jsonl = receipt.format === "jsonl";
					const mediaType = jsonl ? JSONL_MEDIA_TYPE : ARCHIVE_MEDIA_TYPE;
					const blob = yield* blobs
						.publish(new Uint8Array(readFileSync(receipt.path)), mediaType)
						.pipe(Effect.mapError(mapStoreErr));
					return {
						hash: blob.sha256,
						bytes: blob.bytes,
						name: `${threadId}.${jsonl ? "jsonl" : "hudson-archive"}`,
						mediaType,
						receipt,
					};
				}),
				"thread.export.file",
			),
		),
		"thread.import": ownerOnly(({ params, nowMs, reqId }) =>
			sanitizeSspBoundary(
				Effect.gen(function* () {
					const receipt =
						typeof params.blob === "string"
							? yield* importUploadedArchive(params.blob, reqId, String(params.title ?? ""))
							: yield* removal.importThread({
									stage: String(params.stage ?? ""),
									directory: String(params.directory ?? ""),
									manifestSha256: String(params.manifestSha256 ?? ""),
									title: String(params.title ?? ""),
								});
					if (!receipt.replayed)
						publisher.publish(
							"host:threads",
							{
								kind: "thread.forked",
								sourceThreadId: receipt.sourceThreadId,
								threadId: receipt.thread,
							},
							{ nowMs },
						);
					return receipt;
				}),
				"thread.import",
			),
		),
		"account.erase": ownerOnly(({ params, nowMs, reqId }) =>
			sanitizeSspBoundary(
				Effect.gen(function* () {
					if (params.confirm !== true)
						return yield* new HostCallError({
							code: "invalid",
							message: "Erasing an account needs explicit confirmation.",
						});
					const accountId = String(params.accountId ?? "");
					return yield* removal.eraseAccount({
						accountId,
						requestId: reqId,
						deleteThread: (threadId, epoch) =>
							ownerThreadDeleter(deps, nowMs, `${reqId}:${threadId}`)(threadId, epoch),
					});
				}),
				"account.erase",
			),
		),
		"host.trash.purge": ownerOnly(() =>
			sanitizeSspBoundary(
				Effect.gen(function* () {
					const purged = yield* removal.purgeExpiredTrash();
					const pending = yield* removal.listTrash();
					return { purged, pending };
				}),
				"host.trash.purge",
			),
		),
	};
};
