import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { hudson, hudsonProcess, waitFor } from "../edge/cli.ts";
import { collectPendingReceipts } from "../executive/driver/tool-coverage.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { startSignInDouble, throughDouble } from "./fixtures/openai-double.ts";

async function signedInHost(resources: AsyncDisposableStack, responses?: string) {
	const double = await startSignInDouble();
	resources.defer(double.stop);
	const home = await realpath(await mkdtemp(join(tmpdir(), "hudson-live-qualification-")));
	resources.defer(() => rm(home, { recursive: true, force: true }));
	const launch = async (endpoint?: string) => {
		const daemon = Bun.spawn(
			[process.execPath, new URL("./fixtures/double-host.ts", import.meta.url).pathname, home],
			{
				env: {
					PATH: process.env.PATH,
					HUDSON_OPENAI_DOUBLE: double.origin,
					HUDSON_TEST_RESPONSES: endpoint,
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		resources.defer(async () => {
			if (daemon.exitCode === null) daemon.kill("SIGTERM");
			await daemon.exited;
		});
		await waitFor(async () => {
			if (daemon.exitCode !== null) throw new Error(await new Response(daemon.stderr).text());
			return (await readFile(join(home, "daemon.json"), "utf8").catch(() => undefined)) !==
				undefined
				? (await hudson(home, ["inference", "status", "--json"])).code === 0 || undefined
				: undefined;
		});
		return daemon;
	};
	const first = await launch();
	const login = hudsonProcess(home, ["inference", "login", "--no-browser", "--json"]);
	const reader = login.stderr.getReader();
	let printed = "";
	const authUrl = await waitFor(async () => {
		const { value, done } = await reader.read();
		if (done)
			throw new Error(
				`Offline login exited with status ${await login.exited} before opening authorization.`,
			);
		printed += new TextDecoder().decode(value);
		return printed.match(/https:\/\/auth\.openai\.com\/\S+/u)?.[0];
	});
	reader.releaseLock();
	const authorize = throughDouble(double.origin, authUrl);
	if (!authorize) throw new Error("Expected a loopback authorization route.");
	const consent = await fetch(authorize, {
		redirect: "manual",
	});
	await fetch(consent.headers.get("location") ?? "");
	expect(await login.exited).toBe(0);
	const { profileId } = JSON.parse(await new Response(login.stdout).text()) as {
		profileId: string;
	};
	if (responses) {
		first.kill("SIGTERM");
		await first.exited;
		await launch(responses);
	}
	return { double, home, profileId };
}

test("hudson doctor inference --live qualifies the subscription through the host, including WebSocket continuation", async () => {
	await using resources = new AsyncDisposableStack();
	const { double, home, profileId } = await signedInHost(resources);
	const admissionsAtLogin = double.admissions.length;

	const unconfirmed = await hudson(home, ["doctor", "inference", "--live"]);
	expect(unconfirmed.code).toBe(64);
	expect(unconfirmed.stderr).toContain("pass --confirm");
	const duplicate = await hudson(home, ["doctor", "inference", "--live", "--live", "--confirm"]);
	expect(duplicate.code).toBe(64);
	expect(duplicate.stderr).toContain("Usage: hudson doctor inference --live");
	expect(double.probes).toEqual([]);
	expect(double.socketFrames).toEqual([]);

	const live = await hudson(home, ["doctor", "inference", "--live", "--confirm", "--json"]);
	expect(live.stderr).toBe("");
	expect(live.code).toBe(0);
	const report = JSON.parse(live.stdout) as {
		profileId: string;
		model: string;
		cache: { reportDigest: string; capabilities: { capability: string; setting: string }[] };
		observations: {
			question: number;
			status: number;
			headerNames: string[];
			terminal?: string;
			code?: string;
			capability?: string;
			state?: string;
		}[];
	};
	expect(report.profileId).toBe(profileId);
	expect(report.model).toEqual(expect.any(String));
	expect(report.cache.reportDigest).toMatch(/^[a-f0-9]{64}$/u);
	expect(
		Object.fromEntries(report.cache.capabilities.map((row) => [row.capability, row.setting])),
	).toEqual({
		promptCacheOptionsTtl: "yes",
		promptCacheOptionsTtl12h: "hold",
		promptCacheNestedTtl: "yes",
		promptCacheNestedTtl12h: "hold",
	});
	expect(double.cacheProbes).toHaveLength(16);
	expect(new Set(double.cacheProbes.map((probe) => probe.key)).size).toBe(4);
	expect(double.cacheProbes.filter((probe) => probe.returned)).toHaveLength(8);
	const answer = (capability: string) =>
		report.observations.find((observation) => observation.capability === capability);
	expect(answer("textVerbosity")).toMatchObject({
		question: 8,
		state: "yes",
		terminal: "completed",
	});
	expect(answer("textFormatStrict")).toMatchObject({ question: 9, status: 200, state: "yes" });
	expect(answer("customGrammarTools")).toMatchObject({
		question: 11,
		status: 400,
		code: "subscription_sharing_unsupported_capability",
		state: "no",
	});
	expect(answer("hostedTools")).toMatchObject({ question: 12, state: "yes" });
	expect(answer("toolChoiceAllowedTools")).toMatchObject({ question: 13, state: "yes" });
	expect(answer("webSocket")).toEqual({
		question: 14,
		status: 200,
		headerNames: [],
		capability: "webSocket",
		terminal: "completed",
		state: "yes",
	});
	expect(double.admissions.length).toBe(admissionsAtLogin + 1);
	expect(double.probes).toEqual([
		"textFormatStrict",
		"customGrammarTools",
		"hostedTools",
		"toolChoiceAllowedTools",
		"serviceTier",
	]);

	const [first, second] = double.socketFrames;
	expect(double.socketFrames).toHaveLength(2);
	expect(first).toMatchObject({ type: "response.create", store: false });
	expect(first).not.toHaveProperty("stream_id");
	expect(second).not.toHaveProperty("stream_id");
	expect(first?.previous_response_id).toBeUndefined();
	expect(second).toMatchObject({
		type: "response.create",
		input: [{ role: "user", content: "Confirm continuation." }],
	});
	expect(second?.previous_response_id).toEqual(expect.stringMatching(/^resp_/u));

	const database = new Database(join(home, "host.sqlite"), { readonly: true });
	const evidence = database
		.query(
			"SELECT capability, state, source FROM inference_capability_obs WHERE profile_id = ? AND source = 'probe' ORDER BY capability",
		)
		.all(profileId);
	database.close();
	expect(evidence).toContainEqual({ capability: "webSocket", state: "yes", source: "probe" });
	expect(evidence).toContainEqual({
		capability: "promptCacheOptionsTtl",
		state: "yes",
		source: "probe",
	});
	expect(evidence).toContainEqual({
		capability: "customGrammarTools",
		state: "no",
		source: "probe",
	});

	const text = await hudson(home, ["doctor", "inference", "--live", "--confirm"]);
	expect(text.code).toBe(0);
	expect(text.stdout).toContain(`Qualified ${profileId} on ${report.model}:`);
	expect(text.stdout).toContain("q5 promptCacheOptionsTtl: yes");
	expect(text.stdout).toContain("q14 webSocket: yes (HTTP 200)");
	expect(text.stdout).toContain(
		"q11 customGrammarTools: no (HTTP 400, subscription_sharing_unsupported_capability)",
	);
}, 120000);

test("live diagnostics qualify the requested main model and never substitute a utility model", async () => {
	await using resources = new AsyncDisposableStack();
	const { double, home } = await signedInHost(resources);
	const diagnose = (model: string) =>
		hudson(home, ["doctor", "inference", "--live", "--confirm", "--model", model, "--json"]);
	const before = double.admissions.length;
	const absent = await diagnose("absent-model");
	expect(absent.code).not.toBe(0);
	expect(double.admissions).toHaveLength(before);
	expect(double.socketFrames).toHaveLength(0);
	const requested = "gpt-5.2-codex";
	const result = await diagnose(requested);
	expect(result.stderr).toBe("");
	expect(result.code).toBe(0);
	expect(JSON.parse(result.stdout).model).toBe(requested);
	expect(double.admissions).toHaveLength(before + 1);
	expect(double.socketFrames).toHaveLength(2);
	for (const frame of double.socketFrames) expect(frame.model).toBe(requested);
}, 120000);

test("the signed-in agent verifier spends no quota without opt-in and requires real tool evidence, matching answers and cleanup", async () => {
	await using stack = new AsyncDisposableStack();
	let wrong = false;
	let oversized = false;
	let cacheHit = true;
	let inspectId = "";
	const prompts = {
		code: "Run just one exec",
		terminal: "test an interactive command",
		git: "workspace_status",
		files: "find list_files via tool_search",
		edit: "Use apply_patch to create result.txt",
		docs: "Only this documentation service",
	};
	let scenario: keyof typeof prompts = "code";
	let gitRoute = "indirect";
	let savedCommand = false;
	let matchingLine = false;
	let readback = "example.txt";
	const docsServer = "openaiDeveloperDocs";
	const docsTool = "search_openai_docs";
	const qualified = `${docsServer}__${docsTool}`;
	const guide = "https://developers.openai.com/api/docs/guides/example/#creating-a-response";
	let answer = guide.split("#")[0] ?? "";
	const { endpoint, requests } = startResponses(
		async (request) => {
			if (!JSON.stringify(request.input).includes(prompts[scenario])) return "Ready.";
			const inputs = request.input as { call_id?: string; output?: string }[];
			const output = (id: string) =>
				inputs.find((item) => item.call_id === id && item.output !== undefined);
			const result = output(inspectId);
			if (scenario === "terminal" && !result) {
				const start = `${inspectId}-start`;
				const write = `${inspectId}-write`;
				const poll = `${inspectId}-poll`;
				const command = output(start);
				if (!command)
					return [
						{
							name: "exec_command",
							id: start,
							args: {
								cmd: 'read -r word && test "$word" = release && cat example.txt',
								yield_time_ms: 250,
							},
						},
					];
				const id = /session ID (\d+)/u.exec(String(command.output))?.[1];
				if (!id) throw new Error("Expected an interactive session.");
				const sent = output(write);
				const status = output(poll);
				if (!sent || !status)
					return [
						{
							name: "write_stdin",
							id: sent ? poll : write,
							args: { session_id: Number(id), chars: sent ? "" : "release\n", yield_time_ms: 5000 },
						},
					];
				const ref = /cmd:[A-Za-z0-9._-]+/u.exec(String(status.output))?.[0];
				if (!ref) throw new Error("Missing saved command.");
				return [
					{ name: "read", id: inspectId, args: { path: savedCommand ? ref : "example.txt" } },
				];
			}
			if (scenario === "docs" && !result) {
				const search = `${inspectId}-search`;
				if (!output(search))
					return [{ name: "tool_search", id: search, args: { query: `select:${qualified}` } }];
				return [
					{
						name: "call_tool",
						id: inspectId,
						args: { name: qualified, arguments: { query: "Responses API", limit: 1 } },
					},
				];
			}
			if (scenario === "edit" && !result) {
				const source = `${inspectId}-source`;
				const patch = `${inspectId}-patch`;
				const original = output(source);
				if (!original) return [{ name: "read", id: source, args: { path: "example.txt" } }];
				if (!output(patch)) {
					const key = /Key: ([a-f0-9-]{12})/u.exec(String(original.output))?.[1];
					if (!key) throw new Error("Missing source key");
					const input = `*** Begin Patch\n*** Add File: result.txt\n+${key}\n*** End Patch`;
					return [{ name: "apply_patch", id: patch, args: { input } }];
				}
				return [{ name: "read", id: inspectId, args: { path: readback } }];
			}
			if (scenario === "files" && !result) {
				const search = `${inspectId}-search`;
				const list = `${inspectId}-list`;
				const grep = `${inspectId}-grep`;
				if (!output(search))
					return [{ name: "tool_search", id: search, args: { query: "select:list_files" } }];
				if (!output(list))
					return [{ name: "call_tool", id: list, args: { name: "list_files", arguments: {} } }];
				if (!output(grep))
					return [{ name: "grep", id: grep, args: { pattern: matchingLine ? "Key:" : "Absent:" } }];
				return [{ name: "read", id: inspectId, args: { path: "example.txt" } }];
			}
			if (scenario === "git" && gitRoute !== "indirect" && !result) {
				const search = `${inspectId}-search`;
				const status = `${inspectId}-status`;
				if (!output(search))
					return [
						{
							name: "tool_search",
							id: search,
							args: { query: "select:workspace_status,workspace_diff" },
						},
					];
				if (!output(status))
					return [
						{ name: "call_tool", id: status, args: { name: "workspace_status", arguments: {} } },
					];
				const args =
					gitRoute === "scoped"
						? { scope: "working", paths: ["example.txt"] }
						: { scope: "working" };
				return [
					{ name: "call_tool", id: inspectId, args: { name: "workspace_diff", arguments: args } },
				];
			}
			if (!result)
				return [
					{
						name: "exec",
						id: inspectId,
						args: {
							source: oversized
								? 'const f=await tools.read({path:"example.txt"}); for(let i=0;i<66;i++) text(i); return f.text;'
								: 'const f=await tools.read({path:"example.txt"}); return f.text;',
						},
					},
				];
			await observe();
			if (scenario === "docs") return answer;
			return wrong ? "I read the file." : String(result.output);
		},
		["gpt-5.2-pro", "gpt-5.2-codex", "gpt-5-mini"],
		() => (cacheHit ? 80 : 0),
	);
	stack.defer(() => endpoint.stop(true));
	const { home } = await signedInHost(stack, endpoint.url.origin);
	async function observe(): Promise<void> {
		if (!process.env.HUDSON_AGENT_OBSERVED) return;
		const record = JSON.parse(await readFile(join(home, "daemon.json"), "utf8"));
		await collectPendingReceipts(endpoint.url.origin, openOwnerSocket(record, 2000));
	}
	const run = async (...args: string[]) => {
		inspectId = `inspect-${Bun.randomUUIDv7()}`;
		const proc = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "../../scripts/verify-live-agent.ts"),
				"--only",
				scenario,
				...args,
			],
			{
				env: { HOME: home, HUDSON_HOME: home, PATH: process.env.PATH },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		return { code, stdout, stderr };
	};
	const before = requests.length;
	const disabled = await run();
	expect(disabled.code).toBe(1);
	expect(disabled.stderr).toContain("Use --live");
	expect(requests.length).toBe(before);
	const complete = await run("--live");
	expect(complete.code, complete.stderr).toBe(0);
	expect(JSON.parse(complete.stdout).notices).toEqual({});
	expect(JSON.parse(complete.stdout)).toMatchObject({
		model: "gpt-5.2-pro",
		name: "code",
		tools: ["exec"],
		turnMs: [expect.any(Number)],
		resultMs: [expect.any(Number)],
		hostedSearches: 0,
	});
	expect(complete.stdout).not.toContain("東京");
	cacheHit = false;
	const warning = await run("--live");
	expect(warning.code).toBe(1);
	expect(warning.stderr).toContain("cache_break");
	expect(JSON.parse(warning.stdout).notices).toEqual({ cache_break: 1 });
	expect(JSON.parse(warning.stdout).cacheBreaks).toEqual([
		{
			reason: "unexplained",
			inputTokens: 100,
			previousInputTokens: 100,
			cachedTokens: 0,
			cacheKeyPresent: true,
		},
	]);
	expect(warning.stdout + warning.stderr).not.toContain("東京");
	cacheHit = true;
	oversized = true;
	const clipped = await run("--live");
	expect(clipped.code, clipped.stderr).toBe(1);
	expect(clipped.stderr).toContain("truncated");
	expect(clipped.stderr).toContain("exec");
	expect(clipped.stderr + clipped.stdout).not.toContain("東京");
	oversized = false;
	wrong = true;
	const missing = await run("--live");
	expect(missing.code, missing.stderr).toBe(1);
	expect(missing.stderr).toContain("did not round-trip");
	scenario = "git";
	wrong = false;
	const indirect = await run("--live");
	expect(indirect.code, indirect.stderr).toBe(1);
	expect(indirect.stderr).toContain("Code Mode");
	expect(indirect.stderr).toContain("direct tool calls");
	expect(indirect.stdout + indirect.stderr).not.toContain("東京");
	gitRoute = "scoped";
	const git = await run("--live");
	expect(git.code, git.stderr).toBe(0);
	expect(JSON.parse(git.stdout).tools).toEqual([
		"tool_search",
		"workspace_status",
		"workspace_diff",
	]);
	gitRoute = "unscoped";
	const broad = await run("--live");
	expect(broad.code, broad.stderr).toBe(1);
	expect(broad.stderr).toContain("working diff of example.txt");
	scenario = "terminal";
	const sourceOnly = await run("--live");
	expect(sourceOnly.code, sourceOnly.stderr).toBe(1);
	expect(sourceOnly.stderr).toContain("saved command output");
	expect(sourceOnly.stdout + sourceOnly.stderr).not.toContain("東京");
	savedCommand = true;
	const terminal = await run("--live");
	expect(terminal.code, terminal.stderr).toBe(0);
	expect(JSON.parse(terminal.stdout).tools).toEqual([
		"exec_command",
		"write_stdin",
		"write_stdin",
		"read",
	]);
	expect(terminal.stdout + terminal.stderr).not.toContain("東京");
	scenario = "files";
	const empty = await run("--live");
	expect(empty.code, empty.stderr).toBe(1);
	expect(empty.stderr).toContain("grep");
	expect(empty.stdout + empty.stderr).not.toContain("東京");
	matchingLine = true;
	const start = requests.length;
	const files = await run("--live");
	expect(files.code, files.stderr).toBe(0);
	expect(JSON.parse(files.stdout).tools).toEqual(["tool_search", "list_files", "grep", "read"]);
	const frames = requests
		.slice(start)
		.filter((body) => body.includes(prompts.files))
		.map((body) => {
			const { input, ...options } = JSON.parse(body) as {
				input: unknown[];
				model: string;
				prompt_cache_key: string;
			};
			return { input, options };
		});
	expect(frames).toHaveLength(5);
	expect(frames[0]?.options.model).toBe("gpt-5.2-pro");
	expect(frames[0]?.options.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/u);
	for (const [index, frame] of frames.entries()) {
		const next = frames[index + 1];
		if (!next) break;
		expect(JSON.stringify(next.options)).toBe(JSON.stringify(frame.options));
		expect(next.input.length).toBeGreaterThan(frame.input.length);
		expect(JSON.stringify(next.input.slice(0, frame.input.length))).toBe(
			JSON.stringify(frame.input),
		);
	}
	scenario = "edit";
	const repeated = await run("--live");
	expect(repeated.code, repeated.stderr).toBe(1);
	expect(repeated.stderr).toContain("result.txt");
	readback = "result.txt";
	const edited = await run("--live");
	expect(edited.code, edited.stderr).toBe(0);
	expect(JSON.parse(edited.stdout).tools).toEqual(["read", "apply_patch", "read"]);
	scenario = "docs";
	const record = JSON.parse(await readFile(join(home, "daemon.json"), "utf8"));
	const owner = openOwnerSocket(record, 2000);
	const sentinel = "private-connector-detail";
	const register = async (offline: boolean) => {
		const directory = join(home, offline ? "offline" : "online");
		await mkdir(directory);
		const command = join(directory, "codex");
		const source = await readFile(
			join(import.meta.dir, "../broker/fixtures/route-profile.ts"),
			"utf8",
		);
		await writeFile(command, `#!${process.execPath}\n${source}`, { mode: 0o700 });
		const response = offline
			? { isError: true, content: [{ type: "text", text: `Search timed out. ${sentinel}` }] }
			: { content: [], structuredContent: { hits: [{ url: guide }] } };
		await writeFile(
			join(directory, "replica.json"),
			JSON.stringify([
				{
					name: docsServer,
					tools: [
						{
							name: docsTool,
							visible: true,
							expected: { query: "Responses API", limit: 1 },
							response,
						},
					],
				},
			]),
		);
		await owner("capability.server.save", {
			name: docsServer,
			entry: { transport: { type: "codex", server: docsServer, command } },
			gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
		});
	};
	await register(true);
	const failed = await run("--live");
	expect(failed.code, failed.stderr).toBe(1);
	expect(failed.stderr).toContain(qualified);
	expect(failed.stderr).toContain("timeout");
	expect(failed.stderr + failed.stdout).not.toContain(sentinel);
	await register(false);
	const partial = await run("--live");
	expect(partial.code, partial.stderr).toBe(1);
	expect(partial.stderr).toContain("URL");
	answer = guide;
	const recovered = await run("--live");
	expect(recovered.code, recovered.stderr).toBe(0);
	expect(JSON.parse(recovered.stdout).tools).toEqual(["tool_search", qualified]);
	const deliveries = async (side: string) =>
		(await readFile(join(home, side, "deliveries.jsonl"), "utf8"))
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
	expect(await deliveries("offline")).toEqual([[docsServer, docsTool]]);
	expect(await deliveries("online")).toEqual([
		[docsServer, docsTool],
		[docsServer, docsTool],
	]);
	const remaining = await hudson(home, ["thread", "list", "--json"]);
	expect(remaining.code, remaining.stderr).toBe(0);
	expect(remaining.stdout).not.toContain("Hudson verification");
}, 120000);
