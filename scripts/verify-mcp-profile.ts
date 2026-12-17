import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { type ServerCheck, sweep } from "./mcp-sweep.ts";

import {
	array,
	asRow,
	CheckFailed,
	fail,
	isRow,
	type Row,
	verificationOwner,
} from "./verification-owner.ts";

type Tool = {
	name: string;
	description: string;
	digest: string;
	visible: boolean;
	readOnly: boolean;
};
type Server = { name: string; tools: Tool[]; signedIn: boolean };
type Target = { source: string; tool: Tool; name: string; visible: boolean };
const list = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const digest = (schema: unknown) => sha256Hex(canonicalJson(schema));

async function sourceProfile(command: string): Promise<Server[]> {
	const child = spawn(command, ["app-server", "--stdio"], {
		cwd: homedir(),
		stdio: ["pipe", "pipe", "ignore"],
	});
	const lines = createInterface({ input: child.stdout });
	const announced = new Set<string>();
	const ended = Promise.withResolvers<void>();
	const closed = () => {
		lines.close();
		ended.resolve();
	};
	child.once("error", closed);
	child.once("exit", closed);
	child.stdin.once("error", closed);
	const stream = lines[Symbol.asyncIterator]();
	const send = (message: Row) => child.stdin.write(`${JSON.stringify(message)}\n`);
	let serial = 0;
	async function call(method: string, params: Row) {
		const id = ++serial;
		const timeout = setTimeout(() => {
			child.kill("SIGTERM");
			lines.close();
		}, 90000);
		try {
			send({ id, method, params });
			while (true) {
				const line = await stream.next();
				if (line.done) fail(`Codex stopped during ${method}.`);
				const response = asRow(JSON.parse(line.value));
				if (response.method) {
					if (response.method === "mcpServer/startupStatus/updated") {
						const info = asRow(response.params);
						if (typeof info.name === "string") {
							if (info.status === "ready") announced.add(info.name);
							else announced.delete(info.name);
						}
					}
					if (response.id !== undefined)
						send({
							id: response.id,
							error: { code: -32601, message: "No interactive requests during verification." },
						});
					continue;
				}
				if (response.id !== id || !isRow(response.result)) fail(`Codex rejected ${method}.`);
				return response.result;
			}
		} finally {
			clearTimeout(timeout);
		}
	}
	try {
		await call("initialize", {
			clientInfo: { name: "hudson", title: "Hudson", version: "1.0.0" },
			capabilities: { experimentalApi: true },
		});
		send({ method: "initialized", params: {} });
		const { thread } = await call("thread/start", { ephemeral: true, cwd: homedir() });
		if (!isRow(thread) || thread.ephemeral !== true || typeof thread.id !== "string")
			fail("Expected an ephemeral Codex connection.");
		const snapshot = async () => {
			const servers = new Map<string, Server>();
			const cursors = new Set<string>();
			let cursor: string | null = null;
			do {
				const page = await call("mcpServerStatus/list", {
					threadId: thread.id,
					detail: "full",
					limit: 64,
					cursor,
				});
				if (!Array.isArray(page.data)) fail("Invalid MCP catalogue page.");
				for (const item of page.data) {
					if (
						!isRow(item) ||
						typeof item.name !== "string" ||
						servers.has(item.name) ||
						!isRow(item.tools)
					)
						fail("Missing or repeated MCP server.");
					if (item.runtimeStatus === "disabled") continue;
					if (
						item.toolsError ||
						item.runtimeStatus !== "connected" ||
						item.authStatus === "notLoggedIn"
					)
						fail(`Codex server ${item.name} is not ready for a complete inventory.`);
					const tools = Object.values(item.tools).map((tool): Tool => {
						if (!isRow(tool) || typeof tool.name !== "string" || !isRow(tool.inputSchema))
							fail("Invalid tool declaration from Codex.");
						const meta = asRow(tool._meta);
						const ui = asRow(meta.ui);
						const visible =
							meta.appOnly !== true &&
							ui.appOnly !== true &&
							(!Array.isArray(ui.visibility) || ui.visibility.includes("model"));
						return {
							name: tool.name,
							description: typeof tool.description === "string" ? tool.description : "",
							digest: digest(tool.inputSchema),
							visible,
							readOnly: asRow(tool.annotations).readOnlyHint === true,
						};
					});
					servers.set(item.name, {
						name: item.name,
						tools,
						signedIn: item.authStatus === "oAuth" || item.authStatus === "bearerToken",
					});
				}
				if (page.nextCursor != null) {
					if (
						typeof page.nextCursor !== "string" ||
						!page.nextCursor ||
						cursors.has(page.nextCursor)
					)
						fail("Invalid or repeated server cursor.");
					cursor = page.nextCursor;
					cursors.add(cursor);
				} else cursor = null;
			} while (cursor !== null);
			return servers;
		};
		let servers = await snapshot();
		if ([...announced].some((name) => !servers.has(name))) servers = await snapshot();
		for (const name of announced)
			if (!servers.has(name)) fail(`Codex announced ${name} but omitted it from the inventory.`);
		if (!servers.size) fail("Codex returned no enabled servers.");
		return [...servers.values()];
	} finally {
		child.stdin.end();
		const kill = setTimeout(() => child.kill("SIGKILL"), 4000);
		try {
			await ended.promise;
		} finally {
			clearTimeout(kill);
			lines.close();
		}
	}
}

const percentile = (ms: readonly number[], p: number) => {
	const sorted = [...ms].sort((a, b) => a - b);
	return Number((sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0).toFixed(2));
};

const latency = (sample: readonly number[]) => ({
	p50: percentile(sample, 0.5),
	p95: percentile(sample, 0.95),
	max: percentile(sample, 1),
});

let stage = "parsing the verification options";

async function verify() {
	const { values } = parseArgs({
		args: process.argv.slice(2),
		options: {
			live: { type: "boolean" },
			reads: { type: "boolean" },
			"mcp-report": { type: "string" },
		},
	});
	if (!values.live)
		fail(
			"Use --live with Hudson running for discovery and isolated routing. Add --reads to run selected live service checks.",
		);
	const report = values["mcp-report"];
	if (report !== undefined && (!report.trim() || existsSync(report)))
		fail("Choose a new path for --mcp-report.");
	const executable = Bun.which("codex");
	if (!executable) fail("Install the signed-in Codex CLI on PATH first.");
	stage = "listing Hudson connections";
	const binary = await realpath(executable);
	const { call: owner } = await verificationOwner();
	const installed = array((await owner("capability.list", { type: "mcp_server" })).items).filter(
		(item) => asRow(asRow(asRow(item.server).entry).transport).type === "codex",
	);
	if (!installed.length) fail("There are no Codex profile connections in Hudson.");
	stage = "reading the Codex catalogue";
	const source = await sourceProfile(executable);
	const targets: Target[] = [];
	const registrations: ServerCheck[] = [];
	for (const server of source) {
		stage = `comparing the ${server.name} declarations`;
		const matching = installed.filter(
			(item) => asRow(asRow(asRow(item.server).entry).transport).server === server.name,
		);
		const item = matching[0];
		if (!item || matching.length !== 1 || typeof item.name !== "string" || !item.availableHere)
			fail(`Missing, duplicate or unavailable Hudson connection for ${server.name}.`);
		const name = item.name;
		const entry = asRow(asRow(item.server).entry);
		const command = asRow(entry.transport).command;
		if (typeof command !== "string" || (await realpath(command)) !== binary)
			fail(`Hudson and the profile verifier use different Codex executables for ${name}.`);
		const policy = asRow(entry.tools);
		const approval = asRow(policy.approval);
		if (server.signedIn && asRow(asRow(item.server).auth).state !== "signed_in")
			fail(`${name} lost its signed-in status.`);
		const allow = list(policy.allow),
			deny = list(policy.deny);
		const tools = array((await owner("capability.tools", { server: name })).tools);
		if (tools.length !== server.tools.length)
			fail(`${name} expected ${server.tools.length} tools and returned ${tools.length}.`);
		const byName = new Map(tools.map((tool) => [tool.name, tool]));
		if (byName.size !== tools.length) fail(`Duplicate tool names for ${name}.`);
		for (const tool of server.tools) {
			const observed = byName.get(tool.name);
			const decision = Object.hasOwn(approval, tool.name)
				? approval[tool.name]
				: (approval["*"] ?? "default");
			const visible =
				tool.visible &&
				decision !== "deny" &&
				!deny.includes(tool.name) &&
				(!allow.length || allow.includes(tool.name));
			if (!observed) fail(`Missing tool declaration for ${name}__${tool.name}.`);
			const differences: string[] = [];
			if (observed.policy !== decision) differences.push("policy");
			if (observed.summary !== tool.description) differences.push("description");
			if (observed.readOnly !== tool.readOnly) differences.push("readOnly");
			if (list(observed.visibility).includes("model") !== visible) differences.push("visibility");
			if (differences.length)
				fail(`Tool metadata differs for ${name}__${tool.name} (${differences.join(", ")}).`);
			targets.push({ source: server.name, tool, name: `${name}__${tool.name}`, visible });
		}
		registrations.push({
			name,
			server: server.name,
			policy,
			timeouts: entry.timeouts ?? {},
			tools: server.tools,
		});
	}
	if (installed.length !== registrations.length || !targets.length)
		fail("Hudson and Codex have different enabled server sets or no tools.");
	if (new Set(targets.map((t) => t.name)).size !== targets.length)
		fail("Two Codex tools expose the same name to the model.");
	let continuations = 0;
	const pages: number[] = [];
	let partial = "";
	let part: string | undefined;
	const seenParts = new Set<string>();
	let started = 0;
	const ms: number[] = [];
	const current = () => targets[ms.length] ?? fail("Unexpected discovery response.");
	stage = "checking tool discovery";
	await sweep({
		mode: "discovery",
		command: executable,
		servers: registrations,
		finished: () => ms.length === targets.length,
		current: () => current().name,
		next: () => {
			if (!part) started = performance.now();
			return { query: `select:${current().name}`, limit: 1, ...(part ? { part } : {}) };
		},
		check: (output) => {
			const previous = current();
			try {
				const page = asRow(JSON.parse(output));
				if (!Array.isArray(page.tools)) fail("Missing tool list.");
				const piece = page.declaration_part;
				if (piece !== undefined || part !== undefined) {
					if (
						!previous.visible ||
						page.name !== previous.name ||
						page.tools.length ||
						typeof piece !== "string" ||
						!piece ||
						!piece.isWellFormed()
					)
						fail("Invalid declaration fragment.");
					partial += piece;
				}
				if (page.next_part !== undefined) {
					if (!partial || typeof page.next_part !== "string" || seenParts.has(page.next_part))
						fail("Invalid or repeated declaration continuation.");
					seenParts.add(page.next_part);
					part = page.next_part;
					continuations++;
				} else {
					const card = partial ? asRow(JSON.parse(partial)) : array(page.tools)[0];
					if (
						previous.visible
							? !card ||
								card.name !== previous.name ||
								(!partial && page.tools.length !== 1) ||
								card.summary !== (previous.tool.description || previous.tool.name) ||
								digest(card.parameters) !== previous.tool.digest
							: page.tools.length !== 0
					)
						fail("Declaration mismatch.");
					ms.push(performance.now() - started);
					pages.push(seenParts.size + 1);
					part = undefined;
					partial = "";
					seenParts.clear();
				}
				return "ok";
			} catch {
				fail(`Unexpected, truncated or missing model declaration for ${previous.name}.`);
			}
		},
	});
	const routed: number[] = [];
	const expected: [string, string][] = [];
	const nextRoute = () => targets[routed.length] ?? fail("Unexpected routing response.");
	let payload: Row = {};
	stage = "checking isolated tool routing";
	await sweep({
		mode: "replica",
		servers: registrations,
		expected,
		finished: () => routed.length === targets.length,
		current: () => nextRoute().name,
		next: () => {
			started = performance.now();
			payload = {
				stamp: crypto.randomUUID(),
				fields: ["東京 🔍", 0, false, null, { end: "résumé" }],
			};
			return { name: nextRoute().name, arguments: payload };
		},
		check: (output) => {
			const {
				name,
				visible,
				source: server,
				tool: { name: tool },
			} = nextRoute();
			if (visible) {
				if (
					digest(JSON.parse(output)) !==
					digest({ server, tool, received: payload, tail: "完了 🧭" })
				)
					fail(`Wrong replica route or damaged payload for ${name}.`);
				expected.push([server, tool]);
			} else if (!output.includes("No discovered tool named") || !output.includes(name))
				fail(`The replica did not refuse hidden tool ${name}.`);
			routed.push(performance.now() - started);
			return visible ? "ok" : "tool_error";
		},
	});
	const visible = targets.filter((t) => t.visible).length;
	stage = "running live service reads";
	const reads = values.reads
		? await (await import("./mcp-read-checks.ts")).readChecks(
				registrations,
				new Set(targets.filter((t) => t.visible).map((t) => t.name)),
				executable,
			)
		: undefined;
	stage = "preparing the MCP report";
	const servers = source.map((server) => ({
		name: server.name,
		count: server.tools.length,
		visible: targets.filter((t) => t.source === server.name && t.visible).length,
	}));
	const summary = {
		servers,
		tools: targets.length,
		visible,
		hidden: targets.length - visible,
		verified: ms.length,
		continuations,
		discoveryMs: latency(ms),
		reads,
		replica: {
			delivered: expected.length,
			refused: routed.length - expected.length,
			roundTripMs: latency(routed),
		},
	};
	console.log(JSON.stringify(summary, null, 2));
	if (report) {
		const routes = targets.map((t, index) => {
			const discovery = ms[index];
			const replica = routed[index];
			if (discovery === undefined || replica === undefined || !pages[index])
				fail(`Missing verification measurements for ${t.name}.`);
			return {
				server: t.source,
				name: t.name,
				discovery: t.visible ? "matched" : "hidden",
				pages: pages[index],
				discoveryMs: Number(discovery.toFixed(2)),
				replica: t.visible ? "delivered" : "refused",
				replicaMs: Number(replica.toFixed(2)),
			};
		});
		await writeFile(report, `${JSON.stringify({ ...summary, routes }, null, 2)}\n`, {
			flag: "wx",
			mode: 0o600,
		}).catch(() =>
			fail("Could not create the MCP report. Choose a new path in a writable directory."),
		);
	}
	if (reads) {
		const failed = [
			...reads.tools.filter((t) => !t.ok).map((t) => t.name),
			...reads.resources.filter((r) => !r.ok).map((r) => r.server),
		];
		if (failed.length) fail(`Live read checks failed for ${failed.join(", ")}.`);
	}
}
await verify().catch((error: unknown) => {
	console.error(
		error instanceof CheckFailed
			? error.message
			: `MCP verification stopped while ${stage}. Check the running Hudson daemon and Codex connection.`,
	);
	process.exitCode = 1;
});
