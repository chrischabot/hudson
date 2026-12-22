import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import * as Effect from "effect/Effect";
import type { Emit } from "../inbox/rows.ts";
import { detectBriefFormat, detectMarkdownRecoveryConflict, splitBriefBody } from "./html-sync.ts";
import { type BriefView, briefHref } from "./model.ts";

const BRIEF_STATE_FALLBACK_CONCURRENCY = 8;
const BRIEF_DOWNLOAD_MAX_SLUG_BYTES = 80;
const BRIEF_DOWNLOAD_MAX_PURIFY_PASSES = 4;

interface BriefReadArchiveState {
	readonly read: boolean;
	readonly archived: boolean;
	readonly updatedAtMs: number;
}

interface BriefStateStorageLike {
	readonly getItem: (key: string) => string | null;
	readonly setItem: (key: string, value: string) => void;
}

export function createOptimisticBriefStateStore(options: {
	readonly mutate: (
		method: string,
		params: Record<string, unknown>,
		requestId?: string,
	) => Promise<unknown>;
	readonly storage?: BriefStateStorageLike | undefined;
	readonly now?: (() => number) | undefined;
	readonly mint?: (() => string) | undefined;
	readonly fallbackConcurrency?: number | undefined;
}) {
	const pending = new Map<string, Partial<BriefReadArchiveState>>();
	const writeQueues = new Map<string, Promise<void>>();
	const authoritative = new Map<string, BriefReadArchiveState>();
	const nowFn = options.now ?? (() => Date.now());
	const keyOf = (hostId: string, briefId: string) => `${hostId}\0${briefId}`;

	const readLegacyState = (hostId: string, briefId: string): Partial<BriefReadArchiveState> => {
		if (!options.storage) return {};
		try {
			const raw = options.storage.getItem(`hudson-brief-state:${hostId}`);
			if (!raw) return {};
			const parsed = JSON.parse(raw) as Record<string, Partial<BriefReadArchiveState>>;
			return parsed[briefId] ?? {};
		} catch {
			return {};
		}
	};

	const clearLegacyEntry = (hostId: string, briefId: string) => {
		if (!options.storage) return;
		try {
			const key = `hudson-brief-state:${hostId}`;
			const raw = options.storage.getItem(key);
			if (!raw) return;
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			if (briefId in parsed) {
				delete parsed[briefId];
				options.storage.setItem(key, JSON.stringify(parsed));
			}
		} catch {}
	};

	const setAuthoritative = (hostId: string, briefId: string, state: BriefReadArchiveState) => {
		authoritative.set(keyOf(hostId, briefId), state);
	};

	const resolve = (hostId: string, briefId: string): BriefReadArchiveState => {
		const k = keyOf(hostId, briefId);
		const auth = authoritative.get(k) ?? { read: false, archived: false, updatedAtMs: 0 };
		const legacy = readLegacyState(hostId, briefId);
		const pend = pending.get(k);
		return {
			read: pend?.read ?? legacy.read ?? auth.read,
			archived: pend?.archived ?? legacy.archived ?? auth.archived,
			updatedAtMs: pend?.updatedAtMs ?? legacy.updatedAtMs ?? auth.updatedAtMs,
		};
	};

	const enqueueWrite = (k: string, work: () => Promise<void>): Promise<void> => {
		const prev = writeQueues.get(k) ?? Promise.resolve();
		const next = prev.then(work, work).finally(() => {
			if (writeQueues.get(k) === next) writeQueues.delete(k);
		});
		writeQueues.set(k, next);
		return next;
	};

	const setState = async (
		hostId: string,
		briefId: string,
		patch: { readonly read?: boolean | undefined; readonly archived?: boolean | undefined },
	): Promise<BriefReadArchiveState> => {
		const k = keyOf(hostId, briefId);
		const current = resolve(hostId, briefId);
		const optimistic: BriefReadArchiveState = {
			read: patch.read ?? current.read,
			archived: patch.archived ?? current.archived,
			updatedAtMs: nowFn(),
		};
		pending.set(k, optimistic);
		await enqueueWrite(k, async () => {
			try {
				await options.mutate("brief.setState", { hostId, briefId, ...patch }, options.mint?.());
				setAuthoritative(hostId, briefId, optimistic);
				clearLegacyEntry(hostId, briefId);
			} finally {
				if (pending.get(k) === optimistic) pending.delete(k);
			}
		});
		return resolve(hostId, briefId);
	};

	const setStates = async (
		hostId: string,
		updates: readonly {
			readonly briefId: string;
			readonly read?: boolean | undefined;
			readonly archived?: boolean | undefined;
		}[],
	): Promise<void> => {
		if (updates.length === 0) return;
		const ts = nowFn();
		for (const u of updates) {
			const prev = resolve(hostId, u.briefId);
			pending.set(keyOf(hostId, u.briefId), {
				read: u.read ?? prev.read,
				archived: u.archived ?? prev.archived,
				updatedAtMs: ts,
			});
		}
		try {
			await options.mutate("brief.setStates", { hostId, updates }, options.mint?.());
			for (const u of updates) {
				const prev = resolve(hostId, u.briefId);
				setAuthoritative(hostId, u.briefId, prev);
				clearLegacyEntry(hostId, u.briefId);
			}
		} catch {
			const concurrency = Math.max(
				1,
				options.fallbackConcurrency ?? BRIEF_STATE_FALLBACK_CONCURRENCY,
			);
			const queue = [...updates];
			const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
				while (queue.length > 0) {
					const item = queue.shift();
					if (!item) break;
					await options.mutate(
						"brief.setState",
						{
							hostId,
							briefId: item.briefId,
							...(item.read !== undefined ? { read: item.read } : {}),
							...(item.archived !== undefined ? { archived: item.archived } : {}),
						},
						options.mint?.(),
					);
					clearLegacyEntry(hostId, item.briefId);
				}
			});
			await Promise.all(workers);
		} finally {
			for (const u of updates) {
				pending.delete(keyOf(hostId, u.briefId));
			}
		}
	};

	return { resolve, setAuthoritative, setState, setStates };
}

export function formatBriefFilename(title: string, dateMs: number, ext: "html" | "md"): string {
	const d = new Date(dateMs);
	const yyyy = d.getUTCFullYear();
	const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(d.getUTCDate()).padStart(2, "0");
	const rawSlug = title
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^\p{L}\p{N}\s_-]+/gu, "")
		.trim()
		.replace(/[\s_]+/gu, "-");
	const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
	const encoder = new TextEncoder();
	let slug = "";
	let bytes = 0;
	for (const { segment } of segmenter.segment(rawSlug || "brief")) {
		const segBytes = encoder.encode(segment).byteLength;
		if (bytes + segBytes > BRIEF_DOWNLOAD_MAX_SLUG_BYTES) break;
		slug += segment;
		bytes += segBytes;
	}
	const cleanSlug = slug.replace(/^-+|-+$/gu, "") || "brief";
	return `${yyyy}-${mm}-${dd}-${cleanSlug}.${ext}`;
}

const BRIEF_BASE_STYLES = `
:root{color-scheme:light dark;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
body{max-width:860px;margin:32px auto;padding:0 24px;line-height:1.6;color:#18181b;background:#fff}
@media(prefers-color-scheme:dark){body{color:#f4f4f5;background:#111113}}
@media print{body{max-width:none;margin:0;color:#000;background:#fff}}
table{border-collapse:collapse;width:100%;margin:16px 0}
th,td{border:1px solid #d4d4d8;padding:6px 10px;text-align:left}
`.trim();

function expandQuestionsForStaticExport(html: string): string {
	return html.replace(
		/<section\b[^>]*\bdata-hudson-questions\b[^>]*>([\s\S]*?)<\/section>/giu,
		(_full, inner: string) => {
			const headings = [
				...inner.matchAll(/<(?:h[1-6]|legend|p)[^>]*>([\s\S]*?)<\/(?:h[1-6]|legend|p)>/giu),
			]
				.map((m) => (m[1] ?? "").replace(/<[^>]+>/gu, "").trim())
				.filter(Boolean);
			const options = [
				...inner.matchAll(/<(?:button|li|label)[^>]*>([\s\S]*?)<\/(?:button|li|label)>/giu),
			]
				.map((m) => (m[1] ?? "").replace(/<[^>]+>/gu, "").trim())
				.filter(Boolean);
			const title = headings[0] ?? "Questions";
			const list = options.map((opt) => `<li>${escapeAttr(opt)}</li>`).join("");
			return `<div class="hudson-exported-questions"><p><strong>${escapeAttr(title)}</strong></p>${list ? `<ul>${list}</ul>` : ""}</div>`;
		},
	);
}

function escapeAttr(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function fallbackStripHtml(raw: string): string {
	return raw
		.replace(/<script\b[\s\S]*?<\/script\s*>/giu, "")
		.replace(/<script\b[^>]*\/?>/giu, "")
		.replace(/<noscript\b[\s\S]*?<\/noscript\s*>/giu, "")
		.replace(
			/<(?:iframe|frame|frameset|object|embed|base|meta)\b[\s\S]*?(?:<\/(?:iframe|frame|frameset|object|embed|base|meta)\s*>|\/>|>)/giu,
			"",
		)
		.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "")
		.replace(
			/\b(?:href|src)\s*=\s*(?:"\s*(?:javascript|vbscript):[^"]*"|'\s*(?:javascript|vbscript):[^']*')/giu,
			' href="#"',
		);
}

function assertCleanStaticBriefDocument(finalHtml: string, docCtor?: typeof DOMParser): void {
	if (docCtor) {
		const parsed = new docCtor().parseFromString(finalHtml, "text/html");
		if (parsed.querySelectorAll("script,iframe,object,embed,base,noscript").length > 0) {
			throw new Error(
				"Offline brief export failed safety verification: forbidden element survived.",
			);
		}
		const metas = parsed.querySelectorAll("meta");
		for (const meta of metas) {
			const equiv = meta.getAttribute("http-equiv")?.toLowerCase();
			if (equiv && equiv !== "content-security-policy") {
				throw new Error(
					`Offline brief export failed safety verification: unexpected meta ${equiv}.`,
				);
			}
		}
		for (const el of parsed.querySelectorAll("*")) {
			for (const attr of el.getAttributeNames()) {
				if (attr.toLowerCase().startsWith("on")) {
					throw new Error(
						`Offline brief export failed safety verification: event handler ${attr} survived.`,
					);
				}
			}
		}
		return;
	}
	if (/<script\b/iu.test(finalHtml) || /\bon[a-z]+\s*=/iu.test(finalHtml)) {
		throw new Error(
			"Offline brief export failed safety verification: script or event handler survived.",
		);
	}
}

export async function buildOfflineBriefHtml(
	rawHtml: string,
	title: string,
	options?: {
		readonly domParserCtor?: typeof DOMParser | undefined;
		readonly purify?: ((dirty: string) => string) | undefined;
	},
): Promise<string> {
	const expanded = expandQuestionsForStaticExport(rawHtml);
	let purifyFn = options?.purify;
	if (!purifyFn) {
		try {
			const mod = await import("@hudson/elements/markdown-media");
			const loaded = await mod.loadDomPurify();
			if (loaded && globalThis.window?.document) {
				purifyFn = (dirty: string) =>
					loaded.sanitize(dirty, {
						FORBID_TAGS: ["script", "iframe", "object", "embed", "base", "meta", "noscript"],
						FORBID_ATTR: ["srcdoc", "ping"],
					});
			}
		} catch {}
	}

	let cleaned = expanded;
	for (let pass = 0; pass < BRIEF_DOWNLOAD_MAX_PURIFY_PASSES; pass += 1) {
		const next = purifyFn ? purifyFn(cleaned) : fallbackStripHtml(cleaned);
		if (next === cleaned) break;
		cleaned = next;
	}
	cleaned = fallbackStripHtml(cleaned);

	const docHtml = [
		"<!doctype html>",
		`<html lang="en">`,
		"<head>",
		'<meta charset="utf-8">',
		`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">`,
		`<title>${escapeAttr(title)}</title>`,
		`<style>${BRIEF_BASE_STYLES}</style>`,
		"</head>",
		`<body>${cleaned}</body>`,
		"</html>",
	].join("\n");

	assertCleanStaticBriefDocument(
		docHtml,
		options?.domParserCtor ?? (typeof DOMParser !== "undefined" ? DOMParser : undefined),
	);
	return `\uFEFF${docHtml}`;
}

interface WarpNodeLike {
	readonly id: string;
	readonly parentId?: string | null | undefined;
	readonly reportsTo?: string | null | undefined;
	readonly retired?: boolean | undefined;
	readonly helper?: boolean | undefined;
	readonly delegate?: boolean | undefined;
	readonly persistent?: boolean | undefined;
	readonly directReports?: number | undefined;
	readonly childCount?: number | undefined;
}

export interface BriefViewExtras {
	readonly stepping?:
		| {
				readonly index: number;
				readonly total: number;
				readonly onBack?: (() => void) | undefined;
				readonly onPrev?: (() => void) | undefined;
				readonly onNext?: (() => void) | undefined;
		  }
		| undefined;
	readonly warp?:
		| {
				readonly label: string;
				readonly color?: string | undefined;
				readonly nodes: readonly WarpNodeLike[];
				readonly targetNodeId?: string | null | undefined;
				readonly onJumpCaptain?: ((captainId: string) => void) | undefined;
		  }
		| undefined;
	readonly rawBody?:
		| {
				readonly content: string;
				readonly storedHtml?: string | undefined;
				readonly storedFallbackMarkdown?: string | undefined;
				readonly title?: string | undefined;
				readonly dateMs?: number | undefined;
				readonly hostId?: string | undefined;
				readonly briefId?: string | undefined;
				readonly onRestoreHtml?: ((html: string) => void) | undefined;
				readonly onKeepMarkdown?: (() => void) | undefined;
		  }
		| undefined;
	readonly stateStore?: ReturnType<typeof createOptimisticBriefStateStore> | undefined;
}

function findWarpCaptain(
	nodes: readonly WarpNodeLike[],
	targetId?: string | null,
): WarpNodeLike | undefined {
	if (nodes.length === 0) return undefined;
	const byId = new Map(nodes.map((node) => [node.id, node] as const));
	if (targetId) {
		const seen = new Set<string>();
		let cursor = byId.get(targetId);
		while (cursor) {
			if (seen.has(cursor.id)) break;
			seen.add(cursor.id);
			const nextId = cursor.reportsTo ?? cursor.parentId;
			if (!nextId) return !cursor.retired && !cursor.helper ? cursor : undefined;
			const next = byId.get(nextId);
			if (!next) break;
			cursor = next;
		}
	}
	const roots = nodes.filter(
		(node) => !node.retired && !node.helper && !node.reportsTo && !node.parentId,
	);
	const candidates =
		roots.length > 0 ? roots : nodes.filter((node) => !node.retired && !node.helper);
	if (candidates.length === 0) return undefined;
	const score = (node: WarpNodeLike) =>
		(node.directReports ?? node.childCount ?? 0) * 4 +
		(node.delegate ? 2 : 0) +
		(node.persistent ? 1 : 0);
	const ranked = [...candidates].sort((a, b) => score(b) - score(a));
	const top = ranked[0];
	if (!top) return undefined;
	if (ranked[1] && score(ranked[1]) === score(top)) return undefined;
	return top;
}

const STEP_BLOCKED_SELECTOR =
	'input, textarea, select, [contenteditable], dialog, [role="dialog"], [role="menu"], .cm-editor';

let briefStepKeyMount: ReturnType<typeof makeBriefStepKeyMount> | undefined;

function makeBriefStepKeyMount() {
	return Mount.make("HudsonBriefStepKeys", { args: {} }, (node: HTMLElement) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const doc = node.ownerDocument;
				const onKeyDown = (event: KeyboardEvent) => {
					if (event.metaKey || event.ctrlKey || event.altKey) return;
					if (event.key !== "[" && event.key !== "]") return;
					const target = event.target as HTMLElement | null;
					if (target?.closest(STEP_BLOCKED_SELECTOR)) return;
					if (doc.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return;
					const slot = event.key === "[" ? "brief-prev" : "brief-next";
					const button = node.querySelector<HTMLButtonElement>(`[data-slot="${slot}"]`);
					if (button && !button.disabled) {
						event.preventDefault();
						button.click();
					}
				};
				doc.addEventListener("keydown", onKeyDown);
				return () => doc.removeEventListener("keydown", onKeyDown);
			}),
			(cleanup) => Effect.sync(cleanup),
		).pipe(Effect.as(Component.noop)),
	);
}

function triggerBriefExport(rawContent: string, title: string, dateMs: number) {
	const format = detectBriefFormat(rawContent);
	const body = format === "html" ? splitBriefBody(rawContent).html : rawContent;
	const filename = formatBriefFilename(title, dateMs, format === "html" ? "html" : "md");
	void (format === "html" ? buildOfflineBriefHtml(body, title) : Promise.resolve(body)).then(
		(content) => {
			const mime = format === "html" ? "text/html;charset=utf-8" : "text/markdown;charset=utf-8";
			const blob = new Blob([content], { type: mime });
			const url = URL.createObjectURL(blob);
			const linkEl = globalThis.document?.createElement("a");
			if (linkEl) {
				linkEl.href = url;
				linkEl.download = filename;
				linkEl.click();
			}
			URL.revokeObjectURL(url);
		},
	);
}

export function briefBarExtras<Msg>(
	h: Html.H<Msg>,
	brief: BriefView,
	emit: Emit<Msg>,
	extras: BriefViewExtras,
) {
	const { stepping, warp, rawBody, stateStore } = extras;
	const captain = warp ? findWarpCaptain(warp.nodes, warp.targetNodeId) : undefined;
	const conflict = rawBody
		? detectMarkdownRecoveryConflict({
				storedHtml: rawBody.storedHtml,
				storedFallbackMarkdown: rawBody.storedFallbackMarkdown,
				currentMarkdown: rawBody.content,
			})
		: { hasConflict: false };
	const optimistic =
		rawBody?.hostId && rawBody?.briefId && stateStore
			? stateStore.resolve(rawBody.hostId, rawBody.briefId)
			: null;
	const stepMount = briefStepKeyMount ?? makeBriefStepKeyMount();
	briefStepKeyMount = stepMount;
	return h.div
		.attrs({ "data-slot": "brief-bar-toolbar" })
		.onMount(stepMount({}))
		.children(
			stepping
				? h.div.attr("data-slot", "brief-stepping-bar").children(
						h.button
							.attrs({ type: "button", "data-slot": "brief-back" })
							.on("click", () => {
								stepping.onBack?.();
								return emit({ kind: "brief", id: "list" });
							})
							.children("Back to briefs"),
						h.button
							.attrs({
								type: "button",
								"data-slot": "brief-prev",
								"aria-keyshortcuts": "[",
								disabled: stepping.index <= 0 ? "true" : undefined,
							})
							.on("click", () => {
								stepping.onPrev?.();
								return emit({ kind: "brief", id: "prev" });
							})
							.children("Previous brief"),
						h.span
							.attrs({ "data-slot": "brief-step-counter", "aria-live": "polite" })
							.children(`${stepping.index + 1} / ${Math.max(1, stepping.total)}`),
						h.button
							.attrs({
								type: "button",
								"data-slot": "brief-next",
								"aria-keyshortcuts": "]",
								disabled: stepping.index >= stepping.total - 1 ? "true" : undefined,
							})
							.on("click", () => {
								stepping.onNext?.();
								return emit({ kind: "brief", id: "next" });
							})
							.children("Next brief"),
					)
				: null,
			warp && captain
				? h.button
						.attrs({
							type: "button",
							class: "warp-tag",
							"data-slot": "brief-warp-tag",
						})
						.style(warp.color ? { borderColor: warp.color } : {})
						.on("click", () => {
							warp.onJumpCaptain?.(captain.id);
							return emit({
								kind: "brief",
								id: "go",
								value: briefHref({ ...brief.address, focus: captain.id }),
							});
						})
						.children(warp.label)
				: null,
			rawBody
				? h.button
						.attrs({ type: "button", "data-slot": "brief-download" })
						.on("click", () => {
							triggerBriefExport(
								rawBody.content,
								rawBody.title ?? (brief.label || "brief"),
								rawBody.dateMs ?? brief.untilMs,
							);
							return emit({ kind: "brief", id: "download" });
						})
						.children("Download")
				: null,
			optimistic && rawBody?.hostId && rawBody?.briefId && stateStore
				? h.button
						.attrs({ type: "button", "data-slot": "brief-archive-toggle" })
						.on("click", () => {
							void stateStore.setState(rawBody.hostId ?? "", rawBody.briefId ?? "", {
								archived: !optimistic.archived,
							});
							return emit({ kind: "brief", id: optimistic.archived ? "unarchive" : "archive" });
						})
						.children(optimistic.archived ? "Unarchive" : "Archive")
				: null,
			conflict.hasConflict && conflict.recoveredHtml
				? h.div.attrs({ "data-slot": "brief-recovery-conflict", role: "status" }).children(
						h.span.children("Markdown fallback differs from stored HTML brief."),
						h.button
							.attrs({ type: "button", "data-slot": "brief-restore-html" })
							.on("click", () => {
								rawBody?.onRestoreHtml?.(conflict.recoveredHtml ?? "");
								return emit({ kind: "brief", id: "restore-html" });
							})
							.children("Restore HTML"),
						h.button
							.attrs({ type: "button", "data-slot": "brief-keep-markdown" })
							.on("click", () => {
								rawBody?.onKeepMarkdown?.();
								return emit({ kind: "brief", id: "keep-markdown" });
							})
							.children("Keep Markdown"),
					)
				: null,
		);
}
