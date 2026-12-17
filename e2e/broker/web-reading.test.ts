import { expect } from "bun:test";
import { toolJourney } from "../runner/tool-journey.ts";
import { callTool, toolSearch } from "../runner/tool-session.ts";

const article = `<!doctype html><html><head>
<title>Polar library</title>
<base href="/shelf/">
<meta property="og:title" content="Snow &amp; Ice">
<link rel="alternate" type="application/rss+xml" href="books.xml">
<script type="application/ld+json">{"@type":"ProductGroup","hasVariant":[{"@type":"Product","sku":"Map-東京"}]}</script>
</head><body>
<h1>Ice &amp; snow</h1>
<p>Read <strong>north</strong> 🧭 in <a href="maps">the atlas</a>.</p>
<p>Read<a href="/next"> the sequel </a>now. Use <code>&#96;title&#96;</code> or <code>  label  </code>.</p>
<pre><code class="language-js"><span aria-hidden="true">lineNumber</span>x &lt; 5</code></pre>
<table><caption>Winter routes</caption><thead><tr><th>Place</th><th>Distance</th></tr></thead>
<tbody hidden><tr><td>Retired route</td><td>100 km</td></tr></tbody>
<tbody><tr><td>Oslo</td><td>8 km</td></tr></tbody></table>
<ol reversed><li>North</li><li value="7">West</li><li>South</li></ol>
<script>pagePrivate()</script><footer>Last row.</footer>
</body></html>`;

toolJourney(
	"the model discovers and reads Markdown, plain text, raw HTML, JSON-LD and structured metadata through the host and broker",
	async (session) => {
		const visited: string[] = [];
		using web = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				visited.push(path);
				if (path === "/start")
					return new Response(null, { status: 302, headers: { location: "/book" } });
				if (path === "/gone") return new Response("Book not found", { status: 404 });
				return new Response(article, { headers: { "content-type": "text/html;charset=utf-8" } });
			},
		});
		const root = web.url.origin;
		const url = `${root}/start`;
		const { outputs } = await session(
			[
				toolSearch("select:web_fetch,web_structured"),
				callTool("web_fetch", { url }),
				callTool("web_fetch", { url, format: "text" }),
				callTool("web_fetch", { url, format: "raw" }),
				callTool("web_fetch", { url, format: "jsonld" }),
				callTool("web_structured", { url }),
				callTool("web_fetch", { url: `${root}/gone` }),
			],
			{ localWeb: true },
		);
		expect(JSON.parse(outputs[0] ?? "").tools.map((t: { name: string }) => t.name)).toEqual([
			"web_fetch",
			"web_structured",
		]);
		expect(outputs[1]).toContain("# Ice & snow");
		expect(outputs[1]).toContain(`Read [the sequel](${root}/next) now.`);
		expect(outputs[1]).toContain("Use `` `title` `` or `   label   `.");
		expect(outputs[2]).toContain("Read the sequel now. Use `title` or   label  .");
		expect(outputs[1]).toContain(`**north** 🧭 in [the atlas](${root}/shelf/maps)`);
		expect(outputs[1]).toContain("x < 5");
		expect(outputs[1]).toContain("| Oslo | 8 km |");
		for (const content of outputs.slice(1, 3)) {
			expect(content).toContain("Winter routes");
			expect(content).toContain("3. North\n7. West\n6. South");
			expect(content).not.toMatch(/Retired route|lineNumber|pagePrivate/u);
		}
		expect(outputs[1]).toEndWith("Last row.");
		expect(outputs[2]).toContain("Read north 🧭 in the atlas.");
		expect(outputs[3]).toBe(article);
		const jsonld = JSON.parse(outputs[4] ?? "");
		expect(jsonld).toEqual([
			{ "@type": "ProductGroup", hasVariant: [{ "@type": "Product", sku: "Map-東京" }] },
		]);
		expect(JSON.parse(outputs[5] ?? "")).toMatchObject({
			url: `${root}/book`,
			status: 200,
			jsonld,
			meta: { "og:title": "Snow & Ice" },
			feeds: [{ url: `${root}/shelf/books.xml` }],
			variants: [{ sku: "Map-東京" }],
		});
		expect(outputs[6]).toContain("Book not found");
		expect(visited).toEqual([
			...Array.from({ length: 5 }, () => ["/start", "/book"]).flat(),
			"/gone",
		]);
	},
	90_000,
);

toolJourney(
	"web results preserve text through compression, HTTP and HTML character sets and Unicode byte order marks",
	async (session) => {
		using web = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/bom")
					return new Response(Buffer.from("\uFEFF<h1>東京 🗺️</h1>", "utf16le"), {
						headers: { "content-type": "text/html; charset=iso-8859-1" },
					});
				if (path === "/packed")
					return new Response(Bun.gzipSync(Buffer.from("<h1>Résumé 🧭</h1>")), {
						headers: { "content-type": "text/html", "content-encoding": "gzip" },
					});
				const meta = path === "/meta" ? '<meta charset="windows-1252">' : '<meta charset="UTF-8">';
				return new Response(
					Buffer.from(
						`<html><head>${meta}<meta property="og:title" content="Café"></head><body><h1>Café</h1><p>£9</p></body></html>`,
						"latin1",
					),
					{
						headers: {
							"content-type": path === "/meta" ? "text/html" : 'text/html; charset="windows-1252"',
						},
					},
				);
			},
		});
		const url = web.url.origin;
		const { outputs } = await session(
			[
				callTool("web_fetch", { url }),
				callTool("web_fetch", { url: `${url}/meta`, format: "text" }),
				callTool("web_structured", { url: `${url}/meta` }),
				callTool("web_fetch", { url: `${url}/bom` }),
				callTool("web_fetch", { url: `http://localhost:${web.url.port}/packed` }),
			],
			{ localWeb: true },
		);
		expect(outputs[0]).toBe("# Café\n\n£9");
		expect(outputs[1]).toBe("Café\n\n£9");
		expect(JSON.parse(outputs[2] ?? "")).toMatchObject({ meta: { "og:title": "Café" } });
		expect(outputs[3]).toBe("# 東京 🗺️");
		expect(outputs[4]).toBe("# Résumé 🧭");
	},
	90_000,
);

toolJourney(
	"a model can follow the web continuation notice to the last Unicode character with no gaps or overlaps",
	async (session) => {
		const body = `${"X".repeat(11998)}🧭 ${"東京 🧊\n".repeat(3100)}Last row.\n`;
		let calls = 0;
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				calls++;
				return new Response(body);
			},
		});
		const url = server.url.href;
		const next =
			/\n\[More content\. Call web_fetch with the same URL and format and offset (\d+) of (\d+)\.\]$/u;
		const { outputs } = await session(
			(results) => {
				const last = results.at(-1);
				const match = last?.match(next);
				if (last !== undefined && !match) return;
				return callTool("web_fetch", {
					url,
					format: "raw",
					...(match ? { offset: Number(match[1]) } : {}),
				});
			},
			{ localWeb: true },
		);
		expect(outputs.length).toBeGreaterThan(3);
		let received = "";
		for (const [index, page] of outputs.entries()) {
			received += page.replace(next, "");
			if (index < outputs.length - 1) {
				const step = page.match(next);
				expect(Number(step?.[1])).toBe(received.length);
				expect(Number(step?.[2])).toBe(body.length);
			}
		}
		expect(received.length).toBe(body.length);
		expect(received).toBe(body);
		expect(calls).toBeGreaterThan(0);
	},
	90_000,
);

toolJourney(
	"the owner and model recover a large compressed catalogue and every page of its Markdown appendix",
	async (session) => {
		const titles = Array.from({ length: 2100 }, (_, id) => ({
			id,
			label: `Témoin 東京 🧭 ${id}`,
			series: "Tales of the North",
			edition: id % 4,
		}));
		const catalogue = `<meta name="description" content="Library"><script type="application/ld+json">${JSON.stringify(titles)}</script>`;
		const line = "The public archive in Oslo. 🧭 東京\n";
		const appendix = `${line.repeat(2000)}Last: Å & Ó.`;
		const markdown = ["```", appendix, "```"].join("\n");
		const html = `<pre>${appendix.replaceAll("&", "&amp;")}</pre>`;
		const pages = new Map([
			["/catalogue", Bun.gzipSync(Buffer.from(catalogue))],
			["/appendix", Bun.gzipSync(Buffer.from(html))],
		]);
		using web = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const page = pages.get(new URL(request.url).pathname);
				if (!page) return new Response(null, { status: 404 });
				return new Response(page, {
					headers: { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" },
				});
			},
		});
		const url = `${web.url.origin}/catalogue`;
		let hash = "";
		let saved = "";
		let received = "";
		const next =
			/\n\[More content\. Call web_fetch with the same URL and format and offset (\d+) of (\d+)\.\]$/u;
		const { outputs } = await session(
			(results) => {
				if (!results.length) return callTool("web_structured", { url });
				if (results.length === 1) {
					hash = /blob:([a-f0-9]{64})/u.exec(results[0] ?? "")?.[1] ?? "";
					if (!hash) throw new Error("The catalogue is missing its saved reference.");
					return { name: "grep", args: { path: `blob:${hash}`, pattern: "東京 🧭 2099" } };
				}
				if (results.length > 2) {
					const page = results.at(-1) ?? "";
					received += page.replace(next, "");
					const match = next.exec(page);
					if (!match) return;
					expect(Number(match[1])).toBe(received.length);
					expect(Number(match[2])).toBe(markdown.length);
				}
				return callTool("web_fetch", {
					url: `${web.url.origin}/appendix`,
					format: "markdown",
					offset: received.length,
				});
			},
			{
				localWeb: true,
				async inspect(_, host, threadId) {
					const blob = await host.call("blob.get", { threadId, hash });
					saved = Buffer.from(String(blob.dataBase64Url), "base64url").toString("utf8");
				},
			},
		);
		expect(JSON.parse(saved)).toEqual({
			url,
			status: 200,
			jsonld: [titles],
			meta: { description: "Library" },
			feeds: [],
			variants: [],
		});
		expect(outputs[0]).toContain("Full output saved:");
		expect(outputs[0]).toContain(`${Buffer.byteLength(saved)} bytes`);
		expect(outputs[1]).toContain("東京 🧭 2099");
		expect(outputs.length).toBeGreaterThan(4);
		expect(received).toBe(markdown);
	},
	90_000,
);

toolJourney(
	"Code Mode receives the Markdown body and its metadata together",
	async (session) => {
		using web = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response(article, { headers: { "content-type": "text/html" } }),
		});
		const url = web.url.href;
		const { outputs } = await session(
			[
				{
					name: "exec",
					args: {
						source: `const page = await tools.call_tool({name:"web_fetch",arguments:{url:${JSON.stringify(url)}}});return {url:page.url,format:page.format,text:page.text};`,
					},
				},
			],
			{ localWeb: true },
		);
		expect(outputs[0]).toContain("# Ice & snow");
		expect(outputs[0]).toContain("Last row.");
		expect(JSON.parse(outputs[0] ?? "")).toMatchObject({ url, format: "markdown" });
	},
	90_000,
);
