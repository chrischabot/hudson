import * as Schema from "effect/Schema";

type Call = (
	method: string,
	params: Record<string, unknown>,
	requestId?: string,
) => Promise<Record<string, unknown>>;

const THREAD_ID = /^thr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const Exported = Schema.Struct({
	hash: Schema.String,
	name: Schema.String,
	mediaType: Schema.String,
});
const Blob = Schema.Struct({ dataBase64Url: Schema.String });

export function roomExport(deps: {
	readonly call: Call;
	readonly hostId: string;
	readonly accountId: string;
	readonly json: (value: unknown, status?: number) => Response;
}) {
	return async (req: Request) => {
		if (req.headers.get("x-hudson-room-public") === "1")
			return deps.json({ error: "Export is only available on the host computer." }, 403);
		const body = (await req.json().catch(() => null)) as { threadId?: unknown } | null;
		const threadId = typeof body?.threadId === "string" ? body.threadId : "";
		if (!THREAD_ID.test(threadId)) return deps.json({}, 400);
		const thread = (await deps.call("thread.get", { threadId }).catch(() => null))?.thread as
			| { host_id?: unknown; account_id?: unknown; title?: unknown }
			| undefined;
		if (
			thread?.host_id !== deps.hostId ||
			((thread.account_id as string | null) ?? deps.accountId) !== deps.accountId
		)
			return deps.json({ error: "This thread is not available here." }, 404);
		try {
			const exported = Schema.decodeUnknownSync(Exported)(
				await deps.call("thread.export.file", { threadId, format: "archive" }, crypto.randomUUID()),
			);
			const blob = Schema.decodeUnknownSync(Blob)(
				await deps.call("blob.get", { hash: exported.hash }),
			);
			const title =
				typeof thread.title === "string" && thread.title.trim() && !thread.title.startsWith("thr_")
					? thread.title.trim()
					: "thread";
			const name = `${
				title
					.replace(/[^\p{L}\p{N} ._-]+/gu, "")
					.slice(0, 80)
					.trim() || "thread"
			}.hudson-archive`;
			return new Response(Buffer.from(blob.dataBase64Url, "base64url"), {
				headers: {
					"Content-Type": exported.mediaType,
					"Content-Disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]|"/gu, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
				},
			});
		} catch {
			return deps.json({ error: "Hudson could not export this thread." }, 502);
		}
	};
}
