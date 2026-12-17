import { expect } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { until } from "../executive/driver/host.ts";
import { requireHudsonBrowse } from "../executive/fixtures/hudson-browse.ts";
import { toolJourney } from "../runner/tool-journey.ts";
import { callTool, toolSearch } from "../runner/tool-session.ts";

const page = `<!doctype html><html><head><meta charset="utf-8"><title>Guest test</title></head>
<body style="min-height:2200px"><h1>Books 🧭</h1><a href="/more">More</a>
<label>Edition <input id="edition"></label><label>Kind<select id="kind"><option>Book</option><option>Journal</option></select></label>
<button id="next" onclick="console.log('Ready');fetch('/notes').then(r=>r.json()).then(()=>document.getElementById('response').textContent='Done!')">Continue</button>
<output id="response">Waiting...</output><input type="file" id="file">
<div id="start" style="width:100px;height:70px;background:green"></div><div id="end" style="width:100px;height:50px;background:blue"></div></body></html>`;

function serveBooks(html = page) {
	requireHudsonBrowse();
	return Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req) =>
			new URL(req.url).pathname === "/notes"
				? Response.json({ title: "Excerpts" })
				: new Response(html, { headers: { "Content-Type": "text/html;charset=UTF-8" } }),
	});
}

const browser = (action: string, args: Record<string, unknown> = {}) =>
	callTool(`browser_${action}`, { target: "isolated", ...args });
const json = (value: string | undefined, ms?: number) => {
	try {
		return JSON.parse(value ?? "");
	} catch {
		throw new Error(
			`Expected a structured browser reply${ms !== undefined ? ` after ${Math.round(ms)}ms` : ""}. Received ${value}`,
		);
	}
};

toolJourney(
	"a model uses the advertised browser tab, read, extraction and close actions with an isolated Chromium session",
	async (session) => {
		using server = serveBooks();
		const url = server.url.href;
		const { outputs } = await session((previous) => {
			const tab = previous.length > 1 ? json(previous[1]).tabId : undefined;
			return [
				browser("status"),
				browser("tabs", { action: "open", url }),
				browser("tabs", { action: "list" }),
				browser("snapshot", { tab, interactive: true }),
				callTool("browser_extract", { session: tab, mode: "links" }),
				callTool("browser_extract", { session: tab, mode: "selector", selector: "h1" }),
				callTool("browser_extract", { session: tab, mode: "text" }),
				callTool("browser_extract", { session: tab, mode: "summary" }),
				browser("execute", { tab, code: "return 7*8;" }),
				callTool("browser", { session: tab, commands: ["snapshot --interactive"] }),
				callTool("browser_sessions", {}),
				browser("settings", { set: { idleCloseMinutes: 10 } }),
				browser("settings"),
				browser("tabs", { action: "close", tab }),
				callTool("browser_sessions", {}),
			][previous.length];
		});
		expect(json(outputs[0]).connected).toBe(true);
		const tab = json(outputs[1]).tabId;
		expect(tab).toMatch(/^\d+$/u);
		expect(json(outputs[2]).tabs).toMatchObject([{ tabId: tab, route: "isolated" }]);
		expect(outputs[3]).toContain('button "Continue"');
		expect(outputs[4]).toContain(`${url}more`);
		expect(outputs[4]).not.toContain("Edition");
		expect(outputs[5]).toContain("Books 🧭");
		expect(outputs[5]).not.toContain("More");
		expect(outputs[6]).toContain("Waiting...");
		expect(outputs[7]).toContain("Guest test");
		expect(outputs[8]).toContain("56");
		expect(outputs[9]).toContain("Continue");
		expect(json(outputs[10]).sessions).toMatchObject([{ session: tab }]);
		expect(json(outputs[11]).idleCloseMinutes).toBe(10);
		expect(json(outputs[12]).idleCloseMinutes).toBe(10);
		expect(outputs[13]).toContain(tab);
		expect(json(outputs[14]).sessions).toEqual([]);
	},
	120000,
);

toolJourney(
	"the browser applies form input, drag, upload, wait and emulation and returns the page, console and network evidence",
	async (session) => {
		using server = serveBooks();
		let path = "";
		const { outputs, timings } = await session(
			(previous) => {
				const tab = previous.length ? String(json(previous[0]).tab) : undefined;
				const b = (action: string, args: Record<string, unknown> = {}) =>
					browser(action, { ...args, tab });
				return [
					browser("navigate", { url: server.url.href }),
					b("console", { action: "start" }),
					b("network", { action: "start", urlFilter: "/notes" }),
					b("fill", { selector: "#edition", value: "Book " }),
					b("type", { selector: "#edition", text: "sixty" }),
					b("press", { selector: "#edition", key: "Backspace" }),
					b("select", { selector: "#kind", values: ["Journal"] }),
					b("hover", { selector: "#next" }),
					b("click", { selector: "#next" }),
					b("wait_for", { text: "Done!", timeout: 5000 }),
					b("dialog", { action: "status" }),
					b("drag", { from: { selector: "#start" }, to: { selector: "#end" }, steps: 5 }),
					b("upload", { selector: "#file", files: [join(path, "journal.txt")] }),
					b("eval", {
						expression:
							"[document.title, document.querySelector('#kind').value, document.getElementById('edition').value,document.querySelector('#file').files[0]?.name]",
					}),
					b("network", { action: "status" }),
					b("network", { action: "stop" }),
					b("console", { action: "read" }),
					b("console", { action: "stop" }),
					b("scroll", { deltaY: 220 }),
					b("snapshot", { interactive: true }),
					b("emulate", { viewport: { width: 700, height: 600 } }),
					b("webmcp", { action: "list" }),
					b("network", { action: "start" }),
					b("network", { action: "cancel" }),
					callTool("browser_close", { session: tab }),
					callTool("browser_sessions", {}),
				][previous.length];
			},
			{
				async prepare(dir) {
					path = dir;
					await writeFile(join(dir, "journal.txt"), "Synthetic page content");
				},
			},
		);
		expect(json(outputs[0])).toMatchObject({ title: "Guest test", status: 200 });
		expect(json(outputs[1]).capturing).toBe(true);
		expect(json(outputs[2]).active).toBe(true);
		for (const [index, word] of [
			"filled",
			"typed",
			"Backspace",
			"Journal",
			"hovered",
			"clicked",
		].entries())
			expect(outputs[index + 3]).toContain(word);
		expect(json(outputs[9]).ok).toBe(true);
		expect(json(outputs[10]).dialog).toBeNull();
		expect(json(outputs[11], timings[11]).to).toContain("#end");
		expect(json(outputs[12], timings[12]).files).toEqual(["journal.txt"]);
		expect(json(outputs[13])).toEqual(["Guest test", "Journal", "Book sixt", "journal.txt"]);
		expect(json(outputs[14]).active).toBe(true);
		expect(outputs[15]).toContain("/notes");
		expect(outputs[15]).toContain("Excerpts");
		expect(outputs[16]).toContain("Ready");
		expect(json(outputs[17]).capturing).toBe(false);
		expect(json(outputs[18]).scrollY).toBeGreaterThan(0);
		expect(outputs[19]).toContain("Journal");
		expect(json(outputs[20]).applied.viewport).toMatchObject({ width: 700, height: 600 });
		expect(json(outputs[21]).tools).toEqual([]);
		expect(json(outputs[22]).active).toBe(true);
		expect(outputs[23]).toMatch(/cancel|discard/iu);
		expect(json(outputs[24])).toEqual({});
		expect(json(outputs[25]).sessions).toEqual([]);
	},
	120000,
);

toolJourney(
	"browser_fill applies only the last field's form and refuses a disabled submit button",
	async (session) => {
		using server = serveBooks(`<!doctype html><title>Book filters</title>
			<form id="other"><input id="find"><button id="search">Search</button></form>
			<form id="filters"><select id="sort"><option>Title</option><option>Year</option></select><button id="apply">Apply</button></form>
			<output id="record"></output>
			<script>
			document.addEventListener("submit", event => {
				event.preventDefault()
				document.querySelector("#record").textContent += [event.target.id, event.submitter?.id, document.querySelector("#sort").value].join("/")
				document.querySelector("#apply").disabled = true
			})
			</script>`);
		const { outputs } = await session((previous) => {
			const tab = previous.length ? String(json(previous[0]).tab) : undefined;
			const record = browser("eval", {
				tab,
				expression:
					"[document.querySelector('#record').textContent, document.querySelector('#find').value]",
			});
			return [
				browser("navigate", { url: server.url.href }),
				toolSearch("select:browser_fill"),
				browser("fill", {
					tab,
					fields: [
						{ selector: "#find", value: "Atlas" },
						{ selector: "#sort", value: "Year" },
					],
					submit: true,
				}),
				record,
				browser("fill", { tab, selector: "#sort", value: "Title", submit: true }),
				record,
				callTool("browser_close", { session: tab }),
			][previous.length];
		});
		expect(json(outputs[1]).tools).toMatchObject([
			{
				name: "browser_fill",
				parameters: { properties: { fields: { type: "array" }, submit: { type: "boolean" } } },
			},
		]);
		expect(json(outputs[2]).submitted).toBe(true);
		expect(json(outputs[3])).toEqual(["filters/apply/Year", "Atlas"]);
		expect(outputs[4]).toContain("submit button");
		expect(json(outputs[5])).toEqual(["filters/apply/Year", "Atlas"]);
		expect(json(outputs[6])).toEqual({});
	},
	90_000,
);

toolJourney(
	"real browser captures have durable files and matching dimensions, with no silent success when PDF export is off",
	async (session) => {
		using server = serveBooks();
		let path = "";
		const { outputs } = await session(
			(previous) => {
				const tab = previous.length ? String(json(previous[0]).tab) : undefined;
				const b = (action: string, args: Record<string, unknown> = {}) =>
					browser(action, { ...args, tab });
				return [
					browser("navigate", { url: server.url.href }),
					b("screenshot", { format: "png", path: join(path, "screen.png") }),
					b("screenshot_diff", { baseline: join(path, "screen.png") }),
					b("pdf", { path: join(path, "print.pdf") }),
					b("recording", { action: "status" }),
					b("recording", { action: "start", path: join(path, "record.webm") }),
					b("scroll", { deltaY: 250 }),
					b("wait_for", { text: "Books" }),
					b("recording", { action: "stop" }),
					callTool("browser_close", { session: tab }),
				][previous.length];
			},
			{
				async prepare(dir) {
					path = dir;
				},
				async inspect(dir) {
					const image = await readFile(join(dir, "screen.png"));
					expect(image.subarray(1, 4).toString()).toEqual("PNG");
					const recording = await readFile(join(dir, "record.webm"));
					expect(recording.subarray(0, 4).toString("hex")).toBe("1a45dfa3");
				},
			},
		);
		const { width, height } = json(outputs[1]);
		expect(width).toBeGreaterThan(50);
		expect(json(outputs[2])).toMatchObject({ width, height, matches: true, changedPixels: 0 });
		expect(outputs[3]).toContain("Save pages as PDF");
		expect(json(outputs[4]).recording).toBe(false);
		expect(json(outputs[5]).recording).toBe(true);
		expect(json(outputs[8]).frameCount).toBeGreaterThan(0);
	},
	120000,
);

async function ownerHandoff(
	home: string,
	url: string,
	seen: readonly string[],
	act: (owner: Page) => Promise<void>,
) {
	await until(async () => (seen.length ? true : undefined), 30000);
	expect(json(seen[0]).tabId).toBeDefined();
	const dirs = (await readdir(home)).filter((d) => d.startsWith("hudson-chrome-"));
	expect(dirs).toHaveLength(1);
	const port = Number(
		(await readFile(join(home, dirs[0] ?? "", "DevToolsActivePort"), "utf8")).split("\n")[0],
	);
	expect(port).toBeGreaterThan(0);
	const client = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
		timeout: 10000,
	});
	try {
		const owner = client
			.contexts()
			.flatMap((c) => c.pages())
			.find((p) => p.url() === url);
		if (!owner) throw Error("The local owner has no isolated tab");
		const card = owner.locator("browse-handoff");
		await card.waitFor({ timeout: 10000 });
		await act(owner);
		const rect = await card.boundingBox();
		if (!rect) throw Error("The browser owner cannot see the handoff card");
		await card.click({ position: { x: rect.width - 58, y: rect.height - 31 }, delay: 650 });
		await card.waitFor({ state: "detached", timeout: 5000 });
	} finally {
		await client.close();
	}
}

toolJourney(
	"the owner can complete a handoff and the agent resumes on the same isolated tab",
	async (session) => {
		using server = serveBooks();
		const { outputs } = await session(
			(previous) => {
				const tab = previous.length ? json(previous[0]).tabId : undefined;
				return [
					browser("tabs", { action: "open", url: server.url.href }),
					callTool("browser_handoff", {
						session: tab,
						reason: "other",
						instructions: "Choose an edition",
						url: server.url.href,
						timeoutSeconds: 30,
					}),
					browser("execute", {
						tab,
						code: 'return await page.evaluate(() => [document.title, document.querySelector("#edition").value]);',
					}),
					callTool("browser_close", { session: tab }),
				][previous.length];
			},
			{
				async during(host, _, seen) {
					await ownerHandoff(host.home, server.url.href, seen, async (owner) => {
						await owner.getByLabel("Edition").fill("Tokyo edition 🧭");
					});
				},
			},
		);
		expect(json(outputs[1])).toEqual({
			outcome: "continued",
			liveView: `browser/${json(outputs[0]).tabId}`,
		});
		expect(outputs[2]).toBe(`tab: ${json(outputs[0]).tabId}\n\n["Guest test","Tokyo edition 🧭"]`);
		expect(json(outputs[3])).toEqual({});
	},
	90_000,
);

toolJourney(
	"a timed out demonstration and handoff return control without manufacturing steps, a draft or a submission",
	async (session) => {
		using server = serveBooks();
		const { outputs } = await session((previous) => {
			const tab = previous.length ? json(previous[0]).tabId : undefined;
			return [
				browser("tabs", { action: "open", url: server.url.href }),
				browser("demonstrate", { message: "Show how to read a book", timeoutSeconds: 1 }),
				callTool("browser_handoff", {
					session: tab,
					reason: "other",
					instructions: "Review the book",
					url: server.url.href,
					timeoutSeconds: 1,
				}),
				browser("snapshot", { tab, interactive: true }),
				callTool("website_search", { site: server.url.hostname }),
				callTool("website_jobs", {}),
				browser("tabs", { action: "close", tab }),
			][previous.length];
		});
		expect(json(outputs[1])).toMatchObject({ outcome: "timeout", steps: [] });
		expect(json(outputs[1]).demonstration).toBeUndefined();
		expect(json(outputs[2])).toMatchObject({
			outcome: "timeout",
			liveView: `browser/${json(outputs[0]).tabId}`,
		});
		expect(outputs[3]).toContain('button "Continue"');
		expect(json(outputs[4])).toMatchObject({ operations: [] });
		expect(json(outputs[5])).toMatchObject({ jobs: [] });
	},
	90_000,
);

toolJourney(
	"an isolated drag and a local upload both reach their targets and preserve the uploaded bytes",
	async (session) => {
		using server = serveBooks();
		let path = "";
		const content = "Chapter 🧭\r\n\nLast line.";
		const { outputs, timings } = await session(
			(previous) => {
				const tab = previous.length ? json(previous[0]).tabId : undefined;
				return [
					browser("tabs", { action: "open", url: server.url.href }),
					browser("eval", {
						tab,
						expression:
							"(()=>{document.querySelector('#start').addEventListener('mousedown',()=>document.body.dataset.picked='true');document.querySelector('#end').addEventListener('mouseup',()=>document.body.dataset.dropped='true');return 'ready'})()",
					}),
					browser("drag", {
						tab,
						from: { selector: "#start" },
						to: { selector: "#end" },
						steps: 5,
					}),
					browser("upload", { tab, selector: "#file", files: [join(path, "book.txt")] }),
					browser("eval", {
						tab,
						expression:
							"(async()=>[document.body.dataset.picked,document.body.dataset.dropped,await document.querySelector('#file').files[0].text()])()",
					}),
					callTool("browser_close", { session: tab }),
				][previous.length];
			},
			{
				async prepare(dir) {
					path = dir;
					await writeFile(join(dir, "book.txt"), content);
				},
			},
		);
		expect(json(outputs[2], timings[2]).to).toContain("#end");
		expect(json(outputs[3], timings[3]).files).toEqual(["book.txt"]);
		expect(json(outputs[4], timings[4])).toEqual(["true", "true", content]);
	},
	90_000,
);

toolJourney(
	"browser_login and browser_code return a missing-item result for an empty test vault on the current tab",
	async (session) => {
		using server = serveBooks();
		const { outputs } = await session((previous) => {
			const tab = previous.length ? json(previous[0]).tabId : undefined;
			const request = {
				target: "isolated",
				tab,
				origin: server.url.origin,
				handle: "sh_01J9MANT000000000000000001",
			};
			return [
				browser("tabs", { action: "open", url: server.url.href }),
				callTool("browser_login", request),
				callTool("browser_code", request),
				browser("snapshot", { tab, interactive: true }),
				browser("tabs", { action: "close", tab }),
			][previous.length];
		});
		for (const answer of outputs.slice(1, 3)) {
			expect(json(answer).status).toBe("no_item");
			expect(json(answer).filled).toBeUndefined();
		}
		expect(outputs[3]).toContain('button "Continue"');
	},
	90_000,
);

toolJourney(
	"a real owner demonstration becomes a discoverable operation and runs once with the model's new input",
	async (session) => {
		requireHudsonBrowse();
		let previews = 0;
		using server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req) {
				if (new URL(req.url).pathname === "/preview") {
					previews++;
					return new Response("OK");
				}
				return new Response(
					`<!doctype html><meta charset="utf-8"><title>Local editions</title>
   <label>Title<input id="title"></label>
   <button type="button" id="preview" onclick="document.getElementById('result').textContent='Preview ready / '+document.getElementById('title').value;fetch('/preview')">Preview</button>
   <output id="result">Ready to preview</output>`,
					{ headers: { "content-type": "text/html;charset=utf-8" } },
				);
			},
		});
		const name = "book-preview";
		const demoInput = "Owner demonstration only";
		const title = "The 🧭";
		const { outputs } = await session(
			(previous) => {
				const tab = previous.length ? json(previous[0]).tabId : undefined;
				const value = json(previous.at(-1) ?? "{}");
				const job_id = previous.length >= 7 ? json(previous[6]).jobId : undefined;
				switch (previous.length) {
					case 0:
						return browser("tabs", { action: "open", url: server.url.href });
					case 1:
						return browser("demonstrate", {
							tab,
							message: "Preview an edition",
							timeoutSeconds: 30,
						});
					case 2:
						expect(value).toMatchObject({
							outcome: "recorded",
							steps: [{ kind: "fill" }, { kind: "click" }],
						});
						expect(previous[1]).not.toContain(demoInput);
						return callTool("website_build", {
							name,
							site: server.url.host,
							goal: "Preview the selected title",
							demonstration: value.demonstration,
							slots: [{ name: "title", step: 0, kind: "string" }],
							confirmation: "Preview ready",
							outputs: ["#result"],
							validate: true,
						});
					case 3:
						expect(value.validation).toMatchObject({ ok: true });
						return callTool("website_publish", { draft_id: value.draft_id, scope: "thread" });
					case 4:
						expect(value).toMatchObject({ name, published: true, version: 1 });
						return callTool("website_search", { query: "selected title", site: server.url.host });
					case 5:
						expect(value.operations).toMatchObject([{ name, version: 1 }]);
						return callTool("browser_close", { session: tab });
					case 6:
						return callTool("website_run", { operation: name, version: "1", input: { title } });
					case 7:
						expect(value).toMatchObject({
							jobState: "succeeded",
							outputs: { "#result": `Preview ready / ${title}` },
						});
						return callTool("website_jobs", { job_id });
					case 8:
						return callTool("website_cancel", { job_id });
					case 9:
						return callTool("website_reconcile", { job_id });
				}
			},
			{
				async during(host, _, seen) {
					await ownerHandoff(host.home, server.url.href, seen, async (owner) => {
						await owner.getByLabel("Title").fill(demoInput);
						await owner.getByRole("button", { name: "Preview" }).click();
						await owner.getByText(`Preview ready / ${demoInput}`).waitFor();
					});
				},
			},
		);
		const job = json(outputs[6]);
		expect(json(outputs[7]).jobs).toMatchObject([{ jobId: job.jobId, jobState: "succeeded" }]);
		for (const result of outputs.slice(8))
			expect(json(result)).toMatchObject({
				jobId: job.jobId,
				jobState: "succeeded",
				outputs: job.outputs,
			});
		expect(outputs).toHaveLength(10);
		expect(previews).toBe(2);
	},
	100000,
);
