import type { JobOutcome, JobRow } from "@hudson/project/reviews";
import { sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlDecode } from "@hudson/protocol/crypto";
import type { Artifact } from "@hudson/protocol/ssp/review";
import { isRunEnd } from "@hudson/shared/run-end";
import * as Effect from "effect/Effect";
import { asRecord } from "../call-support.ts";
import type { SspDeps } from "../ssp/context.ts";
import { callThreadRunner } from "../ssp/runner-call.ts";

const HASH = /^[0-9a-f]{64}$/u;
const RECENT_ENTRIES = 200;

export interface ThreadPage {
	readonly digest: string;
	readonly title: string;
	readonly bytes: number;
	readonly at: number;
	readonly html?: string;
}

const pageIn = (entry: Readonly<Record<string, unknown>>): ThreadPage | undefined => {
	const at = entry.createdMs;
	const result = asRecord(asRecord(entry.payload).result);
	const details = { ...asRecord(result.details), ...asRecord(result.structured) };
	const external = asRecord(details.htmlRender);
	const native = asRecord(details.htmlRef);
	const inline =
		details.presentation === "html_render" && typeof details.html === "string"
			? details.html
			: undefined;
	const digest =
		inline !== undefined
			? sha256Hex(inline)
			: typeof external.html === "string"
				? external.html.replace(/^blob:/u, "")
				: native.hash;
	const title = external.title ?? details.title;
	const bytes = external.bytes ?? native.bytes;
	return typeof at === "number" && typeof digest === "string" && HASH.test(digest)
		? {
				digest,
				title: typeof title === "string" && title.trim() ? title.trim() : "Page",
				bytes:
					inline !== undefined ? Buffer.byteLength(inline) : typeof bytes === "number" ? bytes : 0,
				at,
				...(inline === undefined ? {} : { html: inline }),
			}
		: undefined;
};

export interface ThreadHistory {
	readonly pages: readonly ThreadPage[];
	readonly finished: (requestId: string, sentMs: number) => boolean;
}

const historyOf = (entries: readonly Record<string, unknown>[]): ThreadHistory => ({
	pages: entries.flatMap((entry) => pageIn(entry) ?? []),
	finished: (requestId, sentMs) => {
		const asked = entries.findIndex(({ payload }) => asRecord(payload).requestId === requestId);
		if (asked < 0)
			return typeof entries[0]?.createdMs === "number" && entries[0].createdMs > sentMs;
		return entries.slice(asked).some(({ payload }) => isRunEnd(asRecord(payload).kind));
	},
});

export const threadHistory = (deps: SspDeps, threadId: string) =>
	callThreadRunner(deps, threadId, "thread.entries", {
		thread: threadId,
		conversation: "active",
		bodies: "full",
		limit: RECENT_ENTRIES,
	}).pipe(
		Effect.map((raw) => {
			const { entries } = asRecord(raw);
			return historyOf(Array.isArray(entries) ? entries.map(asRecord) : []);
		}),
	);

export const pageArtifact = (source: string, page: ThreadPage): Artifact => ({
	source: source as Artifact["source"],
	digest: page.digest,
	name: `${page.title}.html`,
	title: page.title,
	kind: "page",
	mediaType: "text/html",
	bytes: page.bytes,
	readyAt: page.at,
});

export const readThreadPage = (deps: SspDeps, threadId: string, page: ThreadPage) =>
	page.html !== undefined
		? Effect.succeed(new TextEncoder().encode(page.html))
		: callThreadRunner(deps, threadId, "blob.read", { threadId, hash: page.digest }).pipe(
				Effect.map((raw) => {
					const { dataBase64Url } = asRecord(raw);
					return base64UrlDecode(typeof dataBase64Url === "string" ? dataBase64Url : "");
				}),
			);

// invariant(mission-control-04): a conversation reports no per-change results, so a newer version counts as returned and each change stays unreported until a person checks it.
export const threadOutcome = (
	row: JobRow,
	facts: { readonly history: ThreadHistory; readonly delivered: boolean },
): JobOutcome => {
	const revised = facts.history.pages.findLast(
		(page) => page.at >= row.sent_ms && page.title === row.title && page.digest !== row.base_digest,
	);
	const done = facts.delivered && facts.history.finished(row.job_id, row.sent_ms);
	return {
		state: done ? "returned" : facts.delivered ? "working" : "waiting",
		settledAt: done ? (revised?.at ?? null) : null,
		threadId: row.source,
		output: done ? (revised?.digest ?? null) : null,
		summary: "",
		results: [],
		checks: [],
	};
};
