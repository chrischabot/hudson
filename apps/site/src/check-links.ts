import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, posix, relative, resolve, sep } from "node:path";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const ACCOUNT_HELP_RE =
	/limit|eligible|usage|sign_in|signin|session|authoriz|forbidden|not_enabled|account|region|token|scope|access_denied/u;
const SKIP_SCHEME_RE = /^(?:mailto:|tel:|data:|javascript:)/iu;
const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^<>]*)?)\s*\/?>/gu;
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gu;

type SiteLinkErrorCode =
	| "missing_site_dir"
	| "no_pages"
	| "broken_links"
	| "io_error"
	| "python_checker_failed";

export class SiteLinkError extends Data.TaggedError("SiteLinkError")<{
	readonly code: SiteLinkErrorCode;
	readonly message: string;
	readonly errors?: readonly string[];
	readonly cause?: unknown;
}> {}

export interface LinkCheckReport {
	readonly siteDir: string;
	readonly pagesChecked: number;
	readonly linksChecked: number;
	readonly errors: readonly string[];
}

interface PythonLinkCheckResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

interface ParsedHtmlPage {
	readonly links: readonly string[];
	readonly ids: ReadonlySet<string>;
	readonly sections: ReadonlyMap<string, ReadonlySet<string>>;
}

function decodeHtmlAttr(raw: string): string {
	return raw
		.replaceAll("&amp;", "&")
		.replaceAll("&quot;", '"')
		.replaceAll("&#39;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">");
}

function parseAttributes(rawAttrs: string): ReadonlyMap<string, string> {
	const attrs = new Map<string, string>();
	for (const match of rawAttrs.matchAll(ATTR_RE)) {
		const name = match[1]?.toLowerCase();
		const value = match[2] ?? match[3] ?? match[4] ?? "";
		if (name) {
			attrs.set(name, decodeHtmlAttr(value));
		}
	}
	return attrs;
}

function parseHtmlPage(html: string): ParsedHtmlPage {
	const links: string[] = [];
	const ids = new Set<string>();
	const sections = new Map<string, Set<string>>();
	let activeSection: string | undefined;

	for (const match of html.matchAll(TAG_RE)) {
		const isClosing = match[1] === "/";
		const tag = (match[2] ?? "").toLowerCase();
		const rawAttrs = match[3] ?? "";
		if (isClosing) {
			if (tag === "section") {
				activeSection = undefined;
			}
			continue;
		}
		const attrs = parseAttributes(rawAttrs);
		const id = attrs.get("id");
		if (id) {
			ids.add(id);
		}
		const name = attrs.get("name");
		if (name) {
			ids.add(name);
		}
		if (tag === "section" && id) {
			activeSection = id;
			if (!sections.has(id)) {
				sections.set(id, new Set());
			}
		}
		if (tag === "a" || tag === "link") {
			const href = attrs.get("href");
			if (href) {
				links.push(href);
				if (tag === "a" && activeSection) {
					sections.get(activeSection)?.add(href);
				}
			}
		} else if (tag === "script" || tag === "img" || tag === "source") {
			const src = attrs.get("src");
			if (src) {
				links.push(src);
			}
		}
	}

	return { links, ids, sections };
}

async function collectHtmlFiles(dir: string, out: string[] = []): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			await collectHtmlFiles(full, out);
		} else if (entry.isFile() && entry.name.endsWith(".html")) {
			out.push(full);
		}
	}
	return out;
}

function toPosixRelative(siteRoot: string, filePath: string): string {
	return `/${relative(siteRoot, filePath).split(sep).join("/")}`;
}

function isWithinRoot(rootDir: string, candidate: string): boolean {
	const rel = relative(rootDir, candidate);
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith(`..${sep}`));
}

export function checkSiteLinks(siteDir: string): Effect.Effect<LinkCheckReport, SiteLinkError> {
	return Effect.gen(function* () {
		const siteRoot = resolve(siteDir);
		const rootStat = yield* Effect.tryPromise({
			try: () => stat(siteRoot),
			catch: (cause) =>
				new SiteLinkError({
					code: "missing_site_dir",
					message: `Site directory does not exist: ${siteRoot}`,
					cause,
				}),
		});
		if (!rootStat.isDirectory()) {
			return yield* Effect.fail(
				new SiteLinkError({
					code: "missing_site_dir",
					message: `Site path is not a directory: ${siteRoot}`,
				}),
			);
		}

		const htmlFiles = yield* Effect.tryPromise({
			try: () => collectHtmlFiles(siteRoot),
			catch: (cause) =>
				new SiteLinkError({
					code: "io_error",
					message: `Failed to scan HTML files in ${siteRoot}`,
					cause,
				}),
		});
		if (htmlFiles.length === 0) {
			return yield* Effect.fail(
				new SiteLinkError({
					code: "no_pages",
					message: `No built HTML pages found in ${siteRoot}`,
				}),
			);
		}

		const pages = new Map<string, ParsedHtmlPage>();
		for (const file of htmlFiles) {
			const html = yield* Effect.tryPromise({
				try: () => readFile(file, "utf8"),
				catch: (cause) =>
					new SiteLinkError({
						code: "io_error",
						message: `Failed to read HTML file ${file}`,
						cause,
					}),
			});
			pages.set(file, parseHtmlPage(html));
		}

		const errors = new Set<string>();
		let linksChecked = 0;

		for (const [file, page] of pages) {
			const current = toPosixRelative(siteRoot, file);
			if (current === "/inference/errors/index.html") {
				for (const [code, sectionLinks] of page.sections) {
					if (ACCOUNT_HELP_RE.test(code) && !sectionLinks.has("https://help.openai.com/")) {
						errors.add(`${current}#${code}: missing OpenAI Help Center link`);
					}
				}
			}

			for (const link of page.links) {
				if (SKIP_SCHEME_RE.test(link)) {
					continue;
				}
				linksChecked += 1;
				let resolvedUrl: URL;
				try {
					resolvedUrl = new URL(link, `https://site.local${current}`);
				} catch {
					errors.add(`${current}: invalid URL ${link}`);
					continue;
				}
				if (resolvedUrl.origin !== "https://site.local") {
					continue;
				}

				let decodedPath: string;
				let decodedFragment: string;
				try {
					decodedPath = decodeURIComponent(resolvedUrl.pathname);
					decodedFragment = resolvedUrl.hash ? decodeURIComponent(resolvedUrl.hash.slice(1)) : "";
				} catch {
					errors.add(`${current}: malformed percent encoding ${link}`);
					continue;
				}

				const normalizedPath = posix.normalize(decodedPath);
				const candidate = resolve(siteRoot, normalizedPath.replace(/^\/+/u, ""));
				if (!isWithinRoot(siteRoot, candidate)) {
					errors.add(`${current}: escapes site root ${link}`);
					continue;
				}

				const target = yield* Effect.tryPromise({
					try: async () => {
						try {
							const info = await stat(candidate);
							if (info.isDirectory()) {
								const indexPath = join(candidate, "index.html");
								const indexInfo = await stat(indexPath);
								return indexInfo.isFile() ? indexPath : undefined;
							}
							return info.isFile() ? candidate : undefined;
						} catch {
							return undefined;
						}
					},
					catch: (cause) =>
						new SiteLinkError({
							code: "io_error",
							message: `Failed to inspect link target ${candidate}`,
							cause,
						}),
				});

				if (!target) {
					errors.add(`${current}: missing ${link}`);
					continue;
				}
				if (decodedFragment.length > 0) {
					const targetPage = pages.get(target);
					if (targetPage && !targetPage.ids.has(decodedFragment)) {
						errors.add(`${current}: missing anchor ${link}`);
					}
				}
			}
		}

		const sortedErrors = [...errors].sort((left, right) =>
			left < right ? -1 : left > right ? 1 : 0,
		);
		if (sortedErrors.length > 0) {
			return yield* Effect.fail(
				new SiteLinkError({
					code: "broken_links",
					message: `Documentation contains ${sortedErrors.length} broken link(s): ${sortedErrors.join("; ")}`,
					errors: sortedErrors,
				}),
			);
		}

		return {
			siteDir: siteRoot,
			pagesChecked: pages.size,
			linksChecked,
			errors: [],
		};
	});
}

export function runPythonLinkChecker(
	siteDir: string,
	options?: {
		readonly scriptPath?: string;
		readonly pythonBin?: string;
		readonly timeoutMs?: number;
	},
): Effect.Effect<PythonLinkCheckResult, SiteLinkError> {
	const scriptPath = options?.scriptPath ?? resolve(import.meta.dirname, "../check-links.py");
	const pythonBin = options?.pythonBin ?? "python3";
	const timeoutMs = options?.timeoutMs ?? 30_000;
	const resolvedSiteDir = resolve(siteDir);

	const runChild = Effect.callback<PythonLinkCheckResult, SiteLinkError>((resume) => {
		const child = spawn(pythonBin, [scriptPath, resolvedSiteDir], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let settled = false;

		child.stdout.on("data", (chunk: Buffer) => {
			stdoutChunks.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderrChunks.push(chunk);
		});
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			resume(
				Effect.fail(
					new SiteLinkError({
						code: "python_checker_failed",
						message: `Failed to spawn ${pythonBin}: ${error.message}`,
						cause: error,
					}),
				),
			);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			const stdout = Buffer.concat(stdoutChunks).toString("utf8");
			const stderr = Buffer.concat(stderrChunks).toString("utf8");
			const exitCode = code ?? 1;
			if (exitCode !== 0) {
				const lines = stderr
					.split(/\r?\n/u)
					.map((line) => line.trim())
					.filter((line) => line.length > 0);
				resume(
					Effect.fail(
						new SiteLinkError({
							code: "broken_links",
							message:
								lines.length > 0 ? lines.join("; ") : `check-links.py exited with ${exitCode}`,
							errors: lines,
						}),
					),
				);
				return;
			}
			resume(Effect.succeed({ stdout, stderr, exitCode }));
		});

		return Effect.sync(() => {
			if (!settled) {
				settled = true;
				child.kill("SIGTERM");
			}
		});
	});

	const timeoutEffect = Effect.sleep(Duration.millis(timeoutMs)).pipe(
		Effect.flatMap(() =>
			Effect.fail(
				new SiteLinkError({
					code: "python_checker_failed",
					message: `Python link checker timed out after ${timeoutMs}ms`,
				}),
			),
		),
	);

	return Effect.raceFirst(runChild, timeoutEffect);
}
