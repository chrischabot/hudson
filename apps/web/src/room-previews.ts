import { sha256Hex } from "@hudson/protocol/canonical";
import { SharedPageMediaType } from "@hudson/protocol/shared-ops";
import type { SspResult } from "@hudson/protocol/ssp";
import { sspMethodTable } from "@hudson/protocol/ssp";
import { previewBridgeSource } from "@hudson/shared/preview-bridge";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

type Call = (
	method: string,
	params: Record<string, unknown>,
	requestId?: string,
) => Promise<Record<string, unknown>>;
type Opened = SspResult<"artifact.open">;

const TICKET_MS = 10 * 60_000;
const TICKETS = 64;
const TEXT_LINES = 5_000;
const ROUTE = /^\/room\/preview\/([a-f0-9]{64})$/u;

const decodeSubject = Schema.decodeUnknownOption(
	Schema.Struct({ source: Schema.String, digest: Schema.String }),
);
const decodeOpened = Schema.decodeUnknownOption(
	sspMethodTable["artifact.open"].result as Schema.Decoder<Opened>,
);
const decodeShared = Schema.decodeUnknownOption(
	sspMethodTable["shared.page"].result as Schema.Decoder<SspResult<"shared.page">>,
);
const SHARED = /^shared:([0-9a-f-]{36})(?::((?:proj|acct)_[0-9A-Za-z]{26}))?$/u;
const SHARED_TICKET_MS = 60_000;

interface Shown {
	readonly artifact: Pick<Opened["artifact"], "kind" | "mediaType" | "title">;
	readonly data: string | null;
}

const ALLOWED_MEDIA_TYPES = new Set<string>(SharedPageMediaType.literals);

// invariant(W3-M1/RoomPreviews): static previews (text/image) serve zero injected script under script-src 'none'; interactive HTML pages run only in an opaque sandbox with origin-bound bridge messaging.
const STRICT_PREVIEW_HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
	"X-DNS-Prefetch-Control": "off",
	"Permissions-Policy":
		"camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), display-capture=(), usb=(), serial=(), payment=(), fullscreen=()",
	"Content-Security-Policy":
		"sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
} as const;

const INTERACTIVE_PAGE_HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
	"X-DNS-Prefetch-Control": "off",
	"Permissions-Policy":
		"camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), display-capture=(), usb=(), serial=(), payment=(), fullscreen=()",
	"Content-Security-Policy":
		"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
} as const;

const safe = (text: string) =>
	text.replace(
		/[&<>"']/gu,
		(char) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
	);

const frame = (title: string, style: string, body: string) =>
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${safe(title)}</title><style>${style}</style></head><body>${body}</body></html>`;

const pageOf = ({ artifact }: Shown, bytes: Buffer): string => {
	if (artifact.kind === "page") return bytes.toString("utf8");
	if (artifact.kind === "image")
		return frame(
			artifact.title,
			"body{margin:0;min-height:100vh;display:grid;place-items:center;background:#e9e8eb}img{max-width:100%;max-height:100vh}",
			`<img id="image" alt="${safe(artifact.title)}" src="data:${safe(artifact.mediaType)};base64,${bytes.toString("base64")}">`,
		);
	const lines = bytes.toString("utf8").split("\n").slice(0, TEXT_LINES);
	return frame(
		artifact.title,
		"body{margin:0;background:#fff;color:#191a1d;font:14px/1.6 ui-monospace,Menlo,monospace}ol{margin:0;padding:24px 24px 24px 72px}li{white-space:pre-wrap;overflow-wrap:anywhere;padding:0 8px}li::marker{color:#8a8b93}",
		`<ol>${lines.map((line, i) => `<li id="line-${i + 1}" aria-label="Line ${i + 1}">${safe(line)}\n</li>`).join("")}</ol>`,
	);
};

const withBridge = (page: string, parentOrigin?: string) => {
	const script = `<script>${previewBridgeSource(parentOrigin)}</script>`;
	const head = /<head(?:\s[^>]*)?>/iu.exec(page);
	return head
		? page.slice(0, head.index + head[0].length) + script + page.slice(head.index + head[0].length)
		: page.replace(/^(\s*<!doctype[^>]*>)?/iu, (doctype) => doctype + script);
};

export function roomPreviews(deps: {
	readonly call: Call;
	readonly json: (value: unknown, status?: number) => Response;
}) {
	const tickets = new Map<
		string,
		{
			readonly page: string;
			readonly until: number;
			readonly sha256: string;
			readonly interactive: boolean;
		}
	>();
	const issue = async (req: Request) => {
		const subject = decodeSubject(await req.json().catch(() => null));
		if (Option.isNone(subject)) return deps.json({}, 400);
		const { digest, source } = subject.value;
		const [, review, scope] = SHARED.exec(source) ?? [];
		const opened: Option.Option<Shown> =
			review === undefined
				? decodeOpened(await deps.call("artifact.open", { source, digest }).catch(() => null))
				: Option.map(
						decodeShared(
							await deps
								.call("shared.page", { review, digest, ...(scope ? { scope } : {}) })
								.catch(() => null),
						),
						({ page }): Shown => ({ artifact: page, data: page.data }),
					);
		if (Option.isNone(opened))
			return deps.json({ error: "This version is no longer available to you." }, 404);
		const { artifact, data } = opened.value;
		if (!ALLOWED_MEDIA_TYPES.has(artifact.mediaType))
			return deps.json({ error: "Unsupported preview media type." }, 415);
		if (data === null) return deps.json({ artifact, url: null });
		for (const [id, { until }] of tickets)
			if (until <= Date.now() || tickets.size >= TICKETS) tickets.delete(id);
		const id = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
		const rawBytes = Buffer.from(data, "base64url");
		const interactive = artifact.kind === "page";
		const originHeader = req.headers.get("origin");
		const parentOrigin =
			originHeader && originHeader !== "null" && /^https?:\/\//u.test(originHeader)
				? originHeader
				: undefined;
		const rendered = pageOf(opened.value, rawBytes);
		tickets.set(id, {
			page: interactive ? withBridge(rendered, parentOrigin) : rendered,
			until: Date.now() + (review === undefined ? TICKET_MS : SHARED_TICKET_MS),
			sha256: sha256Hex(rawBytes),
			interactive,
		});
		return deps.json({ artifact, url: `/room/preview/${id}` });
	};
	const serve = (pathname: string): Response | undefined => {
		const id = ROUTE.exec(pathname)?.[1];
		if (id === undefined) return undefined;
		const ticket = tickets.get(id);
		if (ticket) tickets.delete(id);
		return ticket && ticket.until > Date.now()
			? new Response(ticket.page, {
					headers: {
						...(ticket.interactive ? INTERACTIVE_PAGE_HEADERS : STRICT_PREVIEW_HEADERS),
						"X-Hudson-Content-Sha256": ticket.sha256,
					},
				})
			: new Response("This preview has expired. Open it again from Hudson.", {
					status: 410,
					headers: { ...STRICT_PREVIEW_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
				});
	};
	return { issue, serve, clear: () => tickets.clear() };
}
