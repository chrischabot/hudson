import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import type { BpCallOutcome, BpWebFetchParams } from "@hudson/protocol/bp";
import { sliceUtf8Head } from "@hudson/shared/output";
import type * as Schema from "effect/Schema";
import { DomUtils, parseDocument } from "htmlparser2";
import { WebTransportError } from "./errors.ts";

type PageNode = ReturnType<typeof parseDocument>["children"][number];
type Tag = Extract<PageNode, { name: string; attribs: Record<string, string> }>;
type Page = {
	finalUrl: string;
	body: string;
	headers: Readonly<Record<string, string>>;
	status: number;
};

const charset = (value: string) => /;\s*charset\s*=\s*["']?([^";'\s]+)/iu.exec(value)?.[1];

function pageEncoding(bytes: Uint8Array, type: string) {
	if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
	if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
	if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
	const declared = charset(type);
	if (declared) return declared;
	if (!type || /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/iu.test(type)) {
		const prefix = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
		if (/<meta\b/iu.test(prefix)) {
			const tags = DomUtils.getElementsByTagName("meta", parseDocument(prefix).children);
			for (const { attribs } of tags) {
				if (attribs.charset?.trim()) return attribs.charset.trim();
				if (attribs["http-equiv"]?.toLowerCase() === "content-type") {
					const encoding = charset(attribs.content ?? "");
					if (encoding) return encoding;
				}
			}
		}
	}
	return "utf-8";
}

type Decompress = (body: Uint8Array, options: { maxOutputLength: number }) => Uint8Array;
const decompressors = new Map<string, Decompress>([
	["gzip", gunzipSync],
	["x-gzip", gunzipSync],
	["deflate", inflateSync],
	["br", brotliDecompressSync],
	["zstd", zstdDecompressSync],
]);

function unpack(body: Uint8Array, encoding: string, limit: number) {
	let bytes = body;
	for (const token of encoding.toLowerCase().split(",").reverse()) {
		const coding = token.trim();
		if (!coding || coding === "identity") continue;
		const decompress = decompressors.get(coding);
		if (!decompress)
			throw new WebTransportError({
				code: "http_error",
				message: "The web response uses an unsupported content encoding.",
			});
		try {
			bytes = decompress(bytes, { maxOutputLength: limit });
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE")
				throw new WebTransportError({
					code: "too_large",
					message: `Response body exceeds ${limit} bytes`,
				});
			throw new WebTransportError({
				code: "http_error",
				message: "The compressed web response could not be decoded.",
			});
		}
	}
	return bytes;
}

export function decodePage(body: Uint8Array, response: Response, limit: number) {
	if (response.status >= 300 && response.status < 400 && response.headers.has("location"))
		return "";
	const bytes = unpack(body, response.headers.get("content-encoding") ?? "", limit);
	const encoding = pageEncoding(bytes, response.headers.get("content-type") ?? "");
	let decoder: TextDecoder;
	try {
		decoder = new TextDecoder(encoding, { fatal: true });
	} catch {
		throw new WebTransportError({
			code: "http_error",
			message: "The web response declares an unsupported character set.",
		});
	}
	try {
		return decoder.decode(bytes);
	} catch {
		throw new WebTransportError({
			code: "http_error",
			message: `The web response is not valid ${decoder.encoding} text.`,
		});
	}
}

const blockTags = new Set([
	"address",
	"article",
	"aside",
	"details",
	"div",
	"dl",
	"dt",
	"dd",
	"figcaption",
	"figure",
	"footer",
	"header",
	"hgroup",
	"main",
	"nav",
	"p",
	"section",
	"summary",
	"tr",
]);
const ignored = new Set([
	"head",
	"script",
	"style",
	"noscript",
	"template",
	"svg",
	"canvas",
	"iframe",
]);
const isTag = (node: PageNode): node is Tag => "attribs" in node;
const hidden = (tag: Tag) =>
	"hidden" in tag.attribs ||
	tag.attribs["aria-hidden"] === "true" ||
	/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important)?\s*(?:;|$)/iu.test(
		tag.attribs.style ?? "",
	);
const link = (href: string | undefined, base: string) => {
	if (!href) return;
	const url = URL.parse(href, base);
	if (!url || !["http:", "https:", "mailto:"].includes(url.protocol)) return;
	return url.href.replaceAll("(", "%28").replaceAll(")", "%29");
};

function rawText(nodes: readonly PageNode[]) {
	const parts: string[] = [];
	const stack = [...nodes].reverse();
	while (stack.length) {
		const node = stack.pop();
		if (!node) break;
		if (node.type === "text") parts.push(node.data);
		else if (isTag(node) && !ignored.has(node.name) && !hidden(node)) {
			if (node.name === "br") parts.push("\n");
			for (let i = node.children.length - 1; i >= 0; i--) {
				const child = node.children[i];
				if (child) stack.push(child);
			}
		}
	}
	return parts.join("");
}

const fenceFor = (source: string, min: number) => {
	let n = min;
	for (const run of source.matchAll(/`+/gu)) n = Math.max(n, run[0].length + 1);
	return "`".repeat(n);
};

function render(nodes: readonly PageNode[], base: string, markdown: boolean) {
	const codeBlocks: string[] = [];
	const token = crypto.randomUUID();
	const visit = (children: readonly PageNode[], depth: number): string =>
		children
			.map((child): string => {
				if (child.type === "text") return child.data.replace(/\s+/gu, " ");
				if (!isTag(child) || ignored.has(child.name) || hidden(child)) return "";
				const { name, attribs, children: nested } = child;
				if (depth > 256) throw new RangeError("The HTML nesting depth exceeds 256 elements.");
				const descendants = () => visit(nested, depth + 1);
				if (name === "br") return "\n";
				if (name === "hr") return markdown ? "\n\n---\n\n" : "\n";
				if (name === "pre" || name === "code") {
					const raw = rawText(nested);
					if (name === "code") {
						if (!markdown || !raw) return raw;
						const marker = fenceFor(raw, 1);
						const pad =
							raw.startsWith("`") ||
							raw.endsWith("`") ||
							(raw.startsWith(" ") && raw.endsWith(" ") && /[^ ]/u.test(raw));
						return marker + (pad ? ` ${raw} ` : raw) + marker;
					}
					const code = nested.find(isTag);
					const language =
						/(?:^|\s)language-([\w#+-]+)/u.exec(code?.attribs.class ?? "")?.[1] ?? "";
					const marker = fenceFor(raw, 3);
					codeBlocks.push(
						markdown
							? `${marker}${language}\n${raw}${raw.endsWith("\n") ? "" : "\n"}${marker}`
							: raw,
					);
					return `\n\n${token}:${codeBlocks.length - 1}:\n\n`;
				}
				if (name === "img") {
					const alt = attribs.alt ?? "";
					const url = link(attribs.src, base);
					return url && markdown ? `![${alt}](${url})` : alt;
				}
				if (name === "ul" || name === "ol") {
					const visible = nested.filter(isTag).filter((e) => e.name === "li" && !hidden(e));
					const step = "reversed" in attribs ? -1 : 1;
					let count = Number.parseInt(attribs.start ?? "", 10);
					if (!Number.isSafeInteger(count)) count = step === -1 ? visible.length : 1;
					const items = visible.map((e) => {
						const explicit = Number.parseInt(e.attribs.value ?? "", 10);
						if (Number.isSafeInteger(explicit)) count = explicit;
						const prefix = name === "ol" ? `${count}. ` : "- ";
						count += step;
						return (
							prefix +
							visit(e.children, depth + 1)
								.trim()
								.replace(/\n+/gu, "\n  ")
						);
					});
					return `\n\n${items.join("\n")}\n\n`;
				}
				if (name === "table") {
					const parts = nested.filter(isTag).filter((el) => !hidden(el));
					const rows = parts
						.flatMap((el) =>
							["tbody", "thead", "tfoot"].includes(el.name) ? el.children.filter(isTag) : [el],
						)
						.filter((e) => e.name === "tr" && !hidden(e))
						.map((tr) =>
							tr.children
								.filter(isTag)
								.filter((c) => ["th", "td"].includes(c.name) && !hidden(c))
								.map((c) =>
									visit(c.children, depth + 2)
										.trim()
										.replace(/\s+/gu, " "),
								),
						)
						.filter((row) => row.length > 0);
					if (rows.length) {
						const caption = parts
							.filter((el) => el.name === "caption")
							.map((el) => visit(el.children, depth + 1).trim())
							.join("\n");
						let table: string;
						if (markdown) {
							const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
							const cells = rows.map((row) => row.map((cell) => cell.replaceAll("|", "\\|")));
							const header = cells[0];
							if (header) while (header.length < width) header.push("");
							cells.splice(
								1,
								0,
								Array.from({ length: width }, () => "---"),
							);
							table = cells.map((r) => `| ${r.join(" | ")} |`).join("\n");
						} else table = rows.map((r) => r.join("\t")).join("\n");
						return `\n\n${[caption, table].filter(Boolean).join("\n\n")}\n\n`;
					}
				}
				const body = descendants();
				const clean = body.trim();
				if (name === "a") {
					const url = link(attribs.href, base);
					if (!markdown || !url) return body;
					const anchor = `[${clean || url}](${url})`;
					return clean ? body.replace(clean, () => anchor) : anchor;
				}
				if (/^h[1-6]$/u.test(name))
					return `\n\n${markdown ? `${"#".repeat(Number(name[1]))} ` : ""}${clean}\n\n`;
				if (name === "blockquote")
					return `\n\n${markdown ? clean.replace(/^/gmu, "> ") : clean}\n\n`;
				if (blockTags.has(name)) return `\n\n${clean}\n\n`;
				if (markdown && clean && /^(?:strong|b|em|i|s|del)$/u.test(name)) {
					const wrapper =
						name === "strong" || name === "b" ? "**" : name === "del" || name === "s" ? "~~" : "*";
					return body.replace(clean, () => wrapper + clean + wrapper);
				}
				return body;
			})
			.join("");
	const text = visit(nodes, 0)
		.replace(/ +\n/gu, "\n")
		.replace(/\n{3,}/gu, "\n\n")
		.trim();
	return text.replace(new RegExp(`${token}:(\\d+):`, "gu"), (_, n) => codeBlocks[Number(n)] ?? "");
}

function parsePage(page: Page) {
	const nodes = parseDocument(page.body).children;
	const elements: Tag[] = [];
	const stack = [...nodes].reverse();
	while (stack.length) {
		const el = stack.pop();
		if (!el || !isTag(el)) continue;
		elements.push(el);
		for (let i = el.children.length - 1; i >= 0; i--) {
			const child = el.children[i];
			if (child) stack.push(child);
		}
	}
	const base =
		link(
			elements.find((el) => el.name === "base" && el.attribs.href)?.attribs.href,
			page.finalUrl,
		) ?? page.finalUrl;
	return { base, nodes, elements };
}

function metadata({ base, elements }: ReturnType<typeof parsePage>) {
	const jsonld: Schema.Json[] = [];
	const variants: Schema.Json[] = [];
	const meta: Record<string, string> = Object.create(null);
	const feeds: { title: string; url: string; type: string }[] = [];
	let invalidJsonLd = 0;
	for (const { name, attribs, children } of elements) {
		const type = attribs.type?.split(";")[0]?.trim().toLowerCase();
		if (name === "script" && type === "application/ld+json") {
			try {
				jsonld.push(JSON.parse(rawText(children).trim()));
			} catch {
				invalidJsonLd++;
			}
		}
		if (name === "meta") {
			const key = attribs.property ?? attribs.name;
			if (key && attribs.content !== undefined) meta[key] = attribs.content;
		}
		if (
			name === "link" &&
			type &&
			["application/rss+xml", "application/atom+xml", "application/feed+json"].includes(type)
		) {
			const url = link(attribs.href, base);
			if (url) feeds.push({ title: attribs.title ?? "", url, type });
		}
	}
	const values = [...jsonld].reverse();
	while (values.length) {
		const value = values.pop();
		if (!value || typeof value !== "object") continue;
		if (Array.isArray(value)) {
			for (const item of value) values.push(item);
		} else {
			if ("hasVariant" in value && value.hasVariant) {
				if (Array.isArray(value.hasVariant))
					for (const item of value.hasVariant) variants.push(item);
				else variants.push(value.hasVariant);
			}
			for (const item of Object.values(value)) values.push(item);
		}
	}
	return { jsonld, meta, feeds, variants, ...(invalidJsonLd ? { invalidJsonLd } : {}) };
}

export function pageResult(page: Page, params?: typeof BpWebFetchParams.Type): BpCallOutcome {
	const { finalUrl: url, status, body } = page;
	const base = { state: "completed", isError: status >= 400, untrusted: true } as const;
	try {
		if (!params) {
			const structured = { url, status, ...metadata(parsePage(page)) };
			return { ...base, content: [{ type: "text", text: JSON.stringify(structured) }], structured };
		}
		const { format, offset = 0 } = params;
		let text = body;
		const mime = page.headers["content-type"]?.split(";")[0]?.toLowerCase().trim();
		if (format === "jsonld") text = JSON.stringify(metadata(parsePage(page)).jsonld);
		else if (
			format !== "raw" &&
			(mime === "text/html" ||
				mime === "application/xhtml+xml" ||
				(!mime && /^\s*<(?:!doctype|[a-z])/iu.test(body)))
		) {
			const parsed = parsePage(page);
			text = render(parsed.nodes, parsed.base, format === "markdown");
		}
		if (
			offset > text.length ||
			(text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff)
		)
			return {
				state: "failed",
				errorClass: "invalid_arguments",
				message: "The page offset must point to a character boundary within the document.",
			};
		const slice = sliceUtf8Head(text.slice(offset), 12_000);
		const next = offset + slice.text.length;
		return {
			...base,
			content: [{ type: "text", text: slice.text }],
			structured: {
				url,
				status,
				format,
				offset,
				length: text.length,
				...(next < text.length ? { nextOffset: next } : {}),
			},
		};
	} catch {
		return {
			state: "failed",
			errorClass: "invalid_arguments",
			message:
				"The document could not be converted. Use web_fetch with format raw to read its source.",
		};
	}
}
