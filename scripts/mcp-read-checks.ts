import { checkResources } from "../e2e/broker/resource-session.ts";
import { callTool, toolSession } from "../e2e/runner/tool-session.ts";
import type { ServerCheck } from "./mcp-sweep.ts";
import {
	array,
	asRow,
	fail,
	type Row,
	receiptDiagnostic,
	verificationEntries,
	verificationOwner,
} from "./verification-owner.ts";

type Probe = {
	server: string;
	tool: string;
	args?: Row;
	viaSearch?: boolean;
	matches: (value: string) => boolean;
};

const json = (value: string) => asRow(JSON.parse(value));
const docs = [
	{ server: "1password", uri: "1password://docs/getting-started", contains: /1Password/iu },
	{
		server: "writing-partner",
		uri: "skill://writing-partner/setup/SKILL.md",
		contains: /writing.partner/iu,
	},
];
const arithmetic = { code: "nodeRepl.write(311*17)" };
const probes: readonly Probe[] = [
	{
		server: "cloudflare-api",
		tool: "whoami",
		matches: (s) => typeof json(s).id === "string" && typeof json(s).email === "string",
	},
	{
		server: "computer-history",
		tool: "computer_history_status",
		matches: (s) => typeof json(s).state === "string",
	},
	{
		server: "ferrite",
		tool: "list_packages",
		args: { query: "hmac" },
		matches: (s) =>
			array(json(s).packages).some((row) => JSON.stringify(row).toLowerCase().includes("hmac")),
	},
	{
		server: "ferrite-admin",
		tool: "describe_catalog",
		matches: (s) => json(s).ok === true && json(s).data !== undefined,
	},
	{ server: "ferrite-who", tool: "inbox_status", matches: (s) => Array.isArray(json(s).mailboxes) },
	{
		server: "github",
		tool: "get_me",
		matches: (s) => typeof json(s).login === "string" && Boolean(json(s).id),
	},
	{
		server: "github",
		tool: "search_repositories",
		args: { query: "repo:octocat/Hello-World", perPage: 1, minimal_output: true },
		matches: (s) => {
			const result = json(s);
			return (
				result.incomplete_results === false &&
				result.total_count === 1 &&
				array(result.items)[0]?.full_name === "octocat/Hello-World"
			);
		},
	},
	{
		server: "github",
		tool: "get_file_contents",
		args: { owner: "octocat", repo: "Hello-World", path: "README" },
		matches: (s) => /Hello World!/iu.test(s) && /README/u.test(s),
	},
	{ server: "codex_apps", tool: "github.get_user_login", matches: (s) => /login/iu.test(s) },
	{ server: "google-workspace", tool: "list_gmail_labels", matches: (s) => /\binbox\b/iu.test(s) },
	{ server: "hartlib", tool: "brief", matches: (s) => /\b(library|hartlib)\b/iu.test(s) },
	{
		server: "openai-api-credit-promo",
		tool: "discover_api_orgs",
		matches: (s) => {
			const { destinations } = json(s);
			return (
				Array.isArray(destinations) &&
				destinations.every((item) => {
					const destination = asRow(item);
					return (
						typeof destination.destination_type === "string" &&
						typeof destination.destination_account_id === "string"
					);
				})
			);
		},
	},
	{
		server: "openaiDeveloperDocs",
		tool: "search_openai_docs",
		args: { query: "Responses API", limit: 1 },
		matches: (s) =>
			array(json(s).hits).some((hit) =>
				String(hit.url).startsWith("https://developers.openai.com/"),
			),
	},
	{
		server: "openaiDeveloperDocs",
		tool: "search_openai_docs",
		viaSearch: true,
		args: { query: "Responses API", max_results: 1 },
		matches: (s) => {
			const results = array(JSON.parse(s));
			const hit = results[0];
			return (
				results.length === 1 &&
				typeof hit?.url === "string" &&
				hit.url.startsWith("https://developers.openai.com/") &&
				typeof hit.title === "string" &&
				hit.title !== hit.url &&
				hit.title.trim().length > 0
			);
		},
	},
	{
		server: "openaiDeveloperDocs",
		tool: "fetch_openai_doc",
		matches: (s) => /responses/iu.test(s) && /(?:^|\n)#{1,6} \S/u.test(s),
	},
	{
		server: "pomerado",
		tool: "search_pomerado_api",
		args: { query: "search" },
		matches: (s) => array(json(s).operations).length > 0,
	},
	{
		server: "wardrobe",
		tool: "wardrobe_start",
		args: { task: "chat", canMakeImages: false },
		matches: (s) => /\bwardrobe\b/iu.test(s),
	},
	{ server: "node_repl", tool: "js", args: arithmetic, matches: (s) => s.trim() === "5287" },
	{
		server: "cua_repl",
		tool: "js",
		args: { ...arithmetic, title: "Checking arithmetic output" },
		matches: (s) => /\b5287\b/u.test(s),
	},
	{
		server: "chrome-devtools",
		tool: "list_pages",
		matches: (s) => /^\s*\d+:/mu.test(s) || s === "The MCP server returned no content.",
	},
];
const elapsed = (ms: number) => Number(ms.toFixed(2));

function documentUrl(result: string) {
	try {
		const url = URL.parse(String(array(json(result).hits)[0]?.url));
		if (url?.origin !== "https://developers.openai.com" || url.username || url.password) return;
		url.hash = "";
		return url.href;
	} catch {
		return;
	}
}

export async function readChecks(
	servers: readonly ServerCheck[],
	visible: ReadonlySet<string>,
	command: string,
) {
	const selected = probes.flatMap((probe) => {
		const registration = servers.find((s) => s.server === probe.server);
		if (!registration) return [];
		const name = `${registration.name}__${probe.tool}`;
		if (!visible.has(name) || !registration.tools.some((t) => t.name === probe.tool && t.visible))
			return [];
		if (
			probe.tool === "fetch_openai_doc" &&
			!visible.has(`${registration.name}__search_openai_docs`)
		)
			return [];
		return [{ ...probe, name: probe.viaSearch ? "web_search" : name, registration }];
	});
	const receipts = new Map<string, ReturnType<typeof receiptDiagnostic>>();
	const documentation = selected.find(
		(p) => p.server === "openaiDeveloperDocs" && p.tool === "search_openai_docs" && !p.viaSearch,
	);
	const github = selected.find((p) => p.server === "github" && p.tool === "get_me");
	const pending = [...selected];
	const submitted = new Map<Probe, number>();
	const resultFor = (probe: Probe | undefined, seen: readonly string[]) =>
		probe ? (seen[submitted.get(probe) ?? -1] ?? "") : "";
	const { outputs, timings } = selected.length
		? await toolSession(
				(seen) => {
					for (;;) {
						const probe = pending.shift();
						if (!probe) return;
						let args = probe.args;
						if (probe.tool === "fetch_openai_doc") {
							const url = documentUrl(resultFor(documentation, seen));
							if (!url) continue;
							args = { url };
						}
						submitted.set(probe, seen.length);
						return callTool(probe.name, args);
					}
				},
				{
					async setup(host) {
						const { call } = await verificationOwner(host.home);
						for (const { name, server, policy, timeouts } of new Set(
							selected.map((p) => p.registration),
						)) {
							const search = selected.find((p) => p.server === server && p.viaSearch);
							await call("capability.server.save", {
								name,
								entry: {
									transport: { type: "codex", server, command },
									tools: policy,
									timeouts,
									...(search ? { webSearch: { tool: search.tool, limitParameter: "limit" } } : {}),
								},
								gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString(
									"base64url",
								),
							});
						}
						await call("capability.list", { type: "mcp_server" });
					},
					async inspect(_, host, threadId) {
						const events = await verificationEntries(host.call, threadId);
						for (const event of events) {
							if (event.kind !== "tool_result") continue;
							const result = asRow(event.payload);
							if (typeof result.callId !== "string" || receipts.has(result.callId))
								fail("Missing or duplicate service receipt.");
							if (result.toolName !== "call_tool") fail("Unexpected service tool receipt.");
							receipts.set(result.callId, receiptDiagnostic(result));
						}
					},
				},
			)
		: { outputs: [], timings: [] };
	const tools = selected.map((p) => {
		const index = submitted.get(p);
		if (index === undefined) return { name: p.name, ok: false, failure: "prerequisite_failed" };
		const value = outputs[index] ?? "";
		const diagnostic = receipts.get(`step_${index}`);
		const receipt = diagnostic?.status ?? "missing_receipt";
		let ok = false;
		try {
			ok = receipt === "ok" && p.matches(value);
			if (ok && p.server === "codex_apps" && github) {
				const login = json(resultFor(github, outputs)).login;
				ok =
					typeof login === "string" &&
					login.length > 0 &&
					value.toLowerCase().includes(login.toLowerCase());
			}
		} catch {
			ok = false;
		}
		return {
			name: p.name,
			ok,
			...(value === "The MCP server returned no content." ? { empty: true } : {}),
			...(ok ? {} : { failure: receipt === "ok" ? "unexpected_content" : receipt }),
			...(diagnostic?.status === "tool_error" ? { category: diagnostic.category } : {}),
			ms: elapsed(timings[index] ?? 0),
			bytes: Buffer.byteLength(value),
		};
	});
	const resources = await checkResources(
		docs.filter((doc) => servers.some((s) => s.server === doc.server)),
		command,
	);
	const unchecked = servers
		.map((s) => s.server)
		.filter((s) => !selected.some((p) => p.server === s) && !resources.some((r) => r.server === s));
	if (!tools.length && !resources.length)
		fail("No available services match the approved read checks.");
	return { tools, resources, unchecked };
}
