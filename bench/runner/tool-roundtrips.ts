import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { callTool, toolSearch, toolSession } from "../../e2e/runner/tool-session.ts";

const budgetMs = { firstP95: 500, warmP95: 150 };
const sessions = 10;
const repeats = 3;
const path = "index.txt";
const marker = "Polaris-東京 🧭";
const transport = {
	type: "stdio",
	command: process.execPath,
	args: [join(import.meta.dir, "../../e2e/broker/fixtures/paged-mcp-server.ts")],
};

function workload(url: string) {
	return [
		{ call: toolSearch("select:library__lookup,web_fetch", 2), expected: "library__lookup" },
		{ call: callTool("library__lookup", { term: "東京" }), expected: "résumé 東京" },
		{ call: callTool("web_search", { query: "Map", max_results: 2 }), expected: "Page 2 🧭" },
		{ call: callTool("web_fetch", { url }), expected: `# ${marker}` },
		{ call: callTool("web_structured", { url }), expected: "og:title" },
		{ call: { name: "read", args: { path } }, expected: marker },
		{ call: callTool("list_files"), expected: path },
		{ call: { name: "grep", args: { pattern: "Polaris", path } }, expected: marker },
		{ call: callTool("history_search", { query: "Meridian" }), expected: "Meridian" },
		{ call: callTool("workspace_diff", { scope: "working", paths: [path] }), expected: marker },
	];
}

function metrics(observations: number[]) {
	const sorted = observations.toSorted((a, b) => a - b);
	const percentile = (p: number) => Number(sorted[Math.ceil(p * sorted.length) - 1]?.toFixed(2));
	return { n: sorted.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

async function measure() {
	using web = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () =>
			new Response(`<meta property="og:title" content="Atlas"><h1>${marker}</h1>`, {
				headers: { "content-type": "text/html;charset=utf-8" },
			}),
	});
	const round = workload(web.url.href);
	const steps = Array.from({ length: repeats }, () => round).flat();
	const samples = new Map<string, { first: number[]; warm: number[] }>();
	for (let run = 0; run < sessions; run++) {
		const { outputs, timings } = await toolSession(
			steps.map(({ call }) => call),
			{
				localWeb: true,
				prior: "The atlas is filed under Meridian.",
				text: "Consult the reference in our atlas.",
				async setup(host) {
					await host.call("capability.server.save", {
						name: "library",
						entry: {
							transport,
							webSearch: { tool: "destinations", queryParameter: "term", limitParameter: "count" },
						},
						gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
					});
				},
				async prepare(directory) {
					await writeFile(join(directory, path), "Atlas\n");
					await Bun.$`git init -q && git add -- ${path}`.cwd(directory).quiet();
					await writeFile(join(directory, path), `Atlas\n${marker}\n`);
				},
			},
		);
		for (const [index, { call, expected }] of steps.entries()) {
			const name =
				call.name === "call_tool" && "name" in call.args ? String(call.args.name) : call.name;
			const duration = timings[index];
			if (
				!outputs[index]?.includes(expected) ||
				duration === undefined ||
				!Number.isFinite(duration)
			)
				throw new Error(
					`${name} did not return its expected result in session ${run + 1}, step ${index + 1}: ${outputs[index]?.slice(0, 190)}`,
				);
			const stats = samples.get(name) ?? { first: [], warm: [] };
			(index < round.length ? stats.first : stats.warm).push(duration);
			samples.set(name, stats);
		}
	}
	const tools = Array.from(samples, ([name, { first, warm }]) => ({
		name,
		firstMs: metrics(first),
		warmMs: metrics(warm),
	}));
	const failures = tools
		.filter(
			(t) =>
				t.firstMs.p95 > budgetMs.firstP95 ||
				t.warmMs.p95 > budgetMs.warmP95 ||
				t.firstMs.n !== sessions ||
				t.warmMs.n !== sessions * (repeats - 1),
		)
		.map((t) => t.name);
	if (tools.length !== round.length)
		throw new Error("Each timed operation must have a unique name.");
	console.log(JSON.stringify({ sessions, repeats, budgetMs, tools, failures }, null, 2));
	if (failures.length) process.exitCode = 1;
}

await measure();
