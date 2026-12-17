import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import type { BpCallOutcome } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import { makeBrokerRuntime } from "../src/index.ts";

const ref = { threadId: "thr_01J9MANT000000000000000153", callId: "web" };
const page = `<!doctype html><html lang="en"><head><title>Demo &amp; Co</title>
<base href="/catalog/"><meta content="Snow &amp; Ice" property="og:title">
<link type="application/rss+xml" rel="alternate" href="feed.xml" title="News">
<script type="application/ld+json">{"@type":"ProductGroup","hasVariant":[{"@type":"Product","sku":"red-M"}]}</script>
<script type="application/ld+json">{bad-json}</script></head><body>
<!-- internal --><nav hidden>Secret menu</nav>
<h1>Snow &amp; Ice</h1><p>Buy <b>one</b> &lt;two&gt; <i>today</i> <a href="offer?q=1&amp;x=2">See offer</a>.</p>
<ul><li>North</li><li>South 🧭</li></ul><ol start="3"><li>Third</li></ol>
<blockquote><p>Quotation</p></blockquote><pre><code class="language-ts">if (a &lt; b) {
  x = 1;
}</code></pre>
<table><tr><th>Item</th><th>Price</th></tr><tr><td>Tea</td><td>£2</td></tr></table>
<img src="/lake.jpg" alt="Blue Lake"><span aria-hidden="true">Hidden</span>
<style>fake css</style><script>doNotRender()</script></body></html>`;

const localWeb = async (
	task: (origin: string, paths: string[]) => ReturnType<typeof Effect.runPromise>,
) => {
	const paths: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			paths.push(path);
			if (path === "/move")
				return new Response(null, { status: 302, headers: { location: "/item" } });
			if (path === "/plain")
				return new Response("x < y & y > z\n東京\n", { headers: { "content-type": "text/plain" } });
			if (path === "/malformed")
				return new Response(Uint8Array.of(65, 0xc3), {
					headers: { "content-type": "text/plain; charset=utf-8" },
				});
			if (path === "/unsupported")
				return new Response("Text", {
					headers: { "content-type": "text/plain; charset=x-unknown" },
				});
			if (path === "/long")
				return new Response(`${"A".repeat(65535)}🧭${"東京 🏔️ ".repeat(6000)}The final line.`);
			if (path === "/large") return new Response("A".repeat(2097153));
			if (path === "/missing") return new Response("No article", { status: 404 });
			if (path === "/pinned") return new Response(request.headers.get("host"));
			if (path === "/compressed-large")
				return new Response(gzipSync(Buffer.alloc(2097153, 65)), {
					headers: { "content-encoding": "gzip", "content-type": "text/plain" },
				});
			if (path === "/broken-gzip")
				return new Response("invalid", { headers: { "content-encoding": "gzip" } });
			const bytes = Buffer.from("<h1>Résumé 🧭</h1>");
			for (const [coding, compress] of Object.entries({
				gzip: gzipSync,
				br: brotliCompressSync,
				deflate: deflateSync,
				zstd: zstdCompressSync,
				"gzip, br": (data: Buffer) => brotliCompressSync(gzipSync(data)),
			}))
				if (path === `/${encodeURIComponent(coding)}`)
					return new Response(compress(bytes), {
						headers: { "content-encoding": coding, "content-type": "text/html; charset=utf-8" },
					});
			return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8" } });
		},
	});
	try {
		await task(server.url.origin, paths);
	} finally {
		server.stop(true);
	}
};

const execute = async (
	task: (rt: Effect.Success<ReturnType<typeof makeBrokerRuntime>>) => Effect.Effect<void, unknown>,
) => {
	const dir = await mkdtemp(join(tmpdir(), "hudson-web-"));
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const rt = yield* makeBrokerRuntime({
						dataDir: dir,
						masterKey: crypto.getRandomValues(new Uint8Array(32)),
						capabilities: {
							allowLocalWeb: true,
							resolveDns: () => Effect.succeed(["::1", "127.0.0.1"]),
						},
					});
					yield* task(rt);
				}),
			),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
};

function textOf(result: BpCallOutcome) {
	if (result.state !== "completed") throw new Error(JSON.stringify(result));
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

test("fetch follows redirects, renders real Markdown, decodes text and keeps raw, structured and JSON-LD representations distinct", async () => {
	await localWeb((origin) =>
		execute(({ capabilities }) =>
			Effect.gen(function* () {
				const request = { ...ref, url: `${origin}/move` };
				const markdown = textOf(yield* capabilities.webFetch({ ...request, format: "markdown" }));
				for (const expected of [
					"# Snow & Ice",
					"**one**",
					"*today*",
					`[See offer](${origin}/catalog/offer?q=1&x=2)`,
					"- North",
					"- South 🧭",
					"3. Third",
					"> Quotation",
					"\x60\x60\x60ts\nif (a < b) {\n  x = 1;\n}\n\x60\x60\x60",
					"| Item | Price |",
					"| Tea | £2 |",
					`![Blue Lake](${origin}/lake.jpg)`,
				])
					expect(markdown).toContain(expected);
				expect(markdown).not.toMatch(/Secret menu|Hidden|internal|fake css|doNotRender|red-M/u);
				const text = textOf(yield* capabilities.webFetch({ ...request, format: "text" }));
				expect(text).toContain("Buy one <two> today See offer.");
				expect(text).not.toContain("**");
				expect(textOf(yield* capabilities.webFetch({ ...request, format: "raw" }))).toBe(page);
				expect(
					textOf(
						yield* capabilities.webFetch({
							...request,
							url: `${origin}/plain`,
							format: "markdown",
						}),
					),
				).toBe("x < y & y > z\n東京\n");
				const jsonld = JSON.parse(
					textOf(yield* capabilities.webFetch({ ...request, format: "jsonld" })),
				);
				expect(jsonld).toEqual([
					{ "@type": "ProductGroup", hasVariant: [{ "@type": "Product", sku: "red-M" }] },
				]);
				const data = JSON.parse(textOf(yield* capabilities.webStructured(request)));
				expect(data).toMatchObject({
					url: `${origin}/item`,
					status: 200,
					jsonld,
					meta: { "og:title": "Snow & Ice" },
					feeds: [{ url: `${origin}/catalog/feed.xml`, title: "News" }],
					variants: [{ sku: "red-M" }],
				});
			}),
		),
	);
});

test("a slow or unreachable address leaves the other resolved family usable and HTTP errors are returned exactly once", async () => {
	await localWeb((origin, paths) =>
		execute(({ capabilities }) =>
			Effect.gen(function* () {
				const host = `origin.example.test:${new URL(origin).port}`;
				const fetch = (path: string) =>
					capabilities.webFetch({ ...ref, url: `http://${host}/${path}`, format: "text" });
				expect(textOf(yield* fetch("pinned"))).toBe(host);
				const missing = yield* fetch("missing");
				expect(missing).toMatchObject({
					state: "completed",
					isError: true,
					structured: { status: 404 },
				});
				expect(textOf(missing)).toContain("No article");
				expect(yield* fetch("large")).toMatchObject({
					state: "failed",
					message: expect.stringContaining("2097152"),
				});
				expect(paths).toEqual(["/pinned", "/missing", "/large"]);
			}),
		),
	);
});

test("a named website and a direct URL deliver identical Markdown over compressed HTTP within the body limit", async () => {
	await localWeb((origin) =>
		execute(({ capabilities }) =>
			Effect.gen(function* () {
				for (const base of [origin, `http://origin.example.test:${new URL(origin).port}`]) {
					const read = (path: string) =>
						capabilities.webFetch({
							...ref,
							url: `${base}/${encodeURIComponent(path)}`,
							format: "markdown",
						});
					for (const coding of ["gzip", "br", "deflate", "zstd", "gzip, br"]) {
						expect(textOf(yield* read(coding))).toBe("# Résumé 🧭");
					}
					expect(yield* read("compressed-large")).toMatchObject({
						state: "failed",
						message: expect.stringContaining("2097152"),
					});
					expect(yield* read("broken-gzip")).toMatchObject({
						state: "failed",
						message: expect.stringContaining("compressed"),
					});
				}
			}),
		),
	);
});

test("fetch reports an incomplete character or unsupported encoding instead of corrupting the text", async () => {
	await localWeb((origin) =>
		execute(({ capabilities }) =>
			Effect.gen(function* () {
				for (const [path, reason] of [
					["malformed", "valid utf-8"],
					["unsupported", "unsupported character set"],
				] as const) {
					const result = yield* capabilities.webFetch({
						...ref,
						url: `${origin}/${path}`,
						format: "text",
					});
					expect(result).toMatchObject({
						state: "failed",
						message: expect.stringContaining(reason),
					});
				}
			}),
		),
	);
});

test("an oversized raw document can be read to its last character across Unicode-safe pages", async () => {
	await localWeb((origin) =>
		execute(({ capabilities }) =>
			Effect.gen(function* () {
				const expected = `${"A".repeat(65535)}🧭${"東京 🏔️ ".repeat(6000)}The final line.`;
				const request = { ...ref, url: `${origin}/long`, format: "raw" as const };
				let text = "";
				for (let i = 0; i < 70; i++) {
					const result = yield* capabilities.webFetch({ ...request, offset: text.length });
					const content = textOf(result);
					expect(content).not.toMatch(/[\uD800-\uDFFF]/u);
					expect(content.length).toBeGreaterThan(0);
					text += content;
					if (text.length === expected.length) break;
					expect(result).toMatchObject({
						structured: { nextOffset: text.length, length: expected.length },
					});
				}
				expect(text).toBe(expected);
			}),
		),
	);
});
