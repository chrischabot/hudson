import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBrokerRuntime } from "@hudson/broker";
import * as Effect from "effect/Effect";
import { type startHost, until } from "../executive/driver/host.ts";
import { toolJourney } from "../runner/tool-journey.ts";
import { callTool, toolSearch, toolSession } from "../runner/tool-session.ts";
import { openRoom } from "../settings/room.ts";

toolJourney(
	"the owner finds a server announced during startup and searches every subsequent page over one connection",
	async (session) => {
		const { outputs } = await session(
			[
				toolSearch("select:journal__find", 1),
				callTool("journal__find", { title: "東京 🔎" }),
				toolSearch("books__find", 1),
				callTool("books__find", { title: "Moby-Dick" }),
				toolSearch("select:books__private,journal__private"),
				callTool("server_auth", { server: "journal" }),
				callTool("server_add", { service: "journal" }),
				callTool("server_remove", { server: "journal" }),
			],
			{
				async setup(host) {
					const command = join(host.home, "profile.ts");
					await writeFile(
						command,
						`#!${process.execPath}\n${await readFile(join(import.meta.dir, "fixtures", "profile-app-server.ts"), "utf8")}`,
						{ mode: 0o700 },
					);
					for (const server of ["books", "journal"]) {
						await host.call("capability.server.save", {
							name: server,
							entry: {
								transport: { type: "codex", server, command },
								tools: { approval: { "*": "approve", private: "deny" } },
							},
							gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString(
								"base64url",
							),
						});
					}
					const { items } = await host.call("capability.list", { type: "mcp_server" });
					expect(items).toEqual(
						expect.arrayContaining(
							["books", "journal"].map((name) =>
								expect.objectContaining({
									name,
									availableHere: true,
									server: expect.objectContaining({
										auth: expect.objectContaining({ mode: "codex", state: "signed_in" }),
									}),
								}),
							),
						),
					);
					const { tools } = await host.call("capability.tools", { server: "journal" });
					expect(tools).toContainEqual(
						expect.objectContaining({
							name: "find",
							readOnly: true,
							visibility: ["model"],
							policy: "approve",
						}),
					);
					expect(tools).toContainEqual(
						expect.objectContaining({ name: "private", visibility: [], policy: "deny" }),
					);
				},
				async inspect(_, host) {
					expect(await readFile(join(host.home, "connections"), "utf8")).toBe("start\n");
					expect(await readFile(join(host.home, "calls"), "utf8")).toBe("journal\nbooks\n");
				},
			},
		);
		expect(JSON.parse(outputs[0] ?? "")).toMatchObject({
			tools: [{ name: "journal__find", parameters: { required: ["title"] } }],
		});
		expect(JSON.parse(outputs[1] ?? "")).toEqual({ found: "東京 🔎", via: "journal" });
		expect(JSON.parse(outputs[2] ?? "")).toMatchObject({ tools: [{ name: "books__find" }] });
		expect(JSON.parse(outputs[3] ?? "")).toEqual({ found: "Moby-Dick", via: "books" });
		expect(JSON.parse(outputs[4] ?? "").tools).toEqual([]);
		expect(JSON.parse(outputs[5] ?? "")).toEqual({ state: "signed_in" });
		expect(JSON.parse(outputs[6] ?? "")).toMatchObject({
			state: "ready",
			server: "journal",
			tools: ["find"],
		});
		expect(outputs[7]).toContain("owned by another principal");
	},
	60_000,
);

async function prepareQuestions(host: Awaited<ReturnType<typeof startHost>>) {
	const init = Bun.spawnSync(
		[
			process.execPath,
			join(import.meta.dir, "../../apps/cli/src/main.ts"),
			"init",
			"--no-login",
			"--name",
			"Ada",
		],
		{
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: host.home },
		},
	);
	expect(init.exitCode).toBe(0);
	await connectJournal(host);
}

async function connectJournal(host: Awaited<ReturnType<typeof startHost>>) {
	const command = join(host.home, "profile.ts");
	await writeFile(
		command,
		`#!${process.execPath}\n${await readFile(join(import.meta.dir, "fixtures", "profile-app-server.ts"), "utf8")}`,
		{ mode: 0o700 },
	);
	await host.call("capability.server.save", {
		name: "journal",
		entry: { transport: { type: "codex", server: "journal", command } },
		gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
	});
}

toolJourney(
	"a dynamic server announced after the first empty listing is usable on the first turn",
	async (session) => {
		const { outputs } = await session(
			[toolSearch("select:journal__find"), callTool("journal__find", { title: "New release" })],
			{
				async setup(host) {
					await writeFile(join(host.home, "late-journal"), "");
					await connectJournal(host);
					const { items } = await host.call("capability.list", { type: "mcp_server" });
					expect(items).toContainEqual(
						expect.objectContaining({ name: "journal", availableHere: true }),
					);
				},
				async inspect(_, host) {
					expect(await readFile(join(host.home, "calls"), "utf8")).toBe("journal\n");
				},
			},
		);
		expect(JSON.parse(outputs[0] ?? "")).toMatchObject({ tools: [{ name: "journal__find" }] });
		expect(JSON.parse(outputs[1] ?? "")).toEqual({ via: "journal", found: "New release" });
	},
	60000,
);

toolJourney(
	"profile calls pause for the owner's answers and continue through two rounds without disclosing unrelated input",
	async (session) => {
		const { outputs } = await session(
			[toolSearch("select:journal__find"), callTool("journal__find", { title: "Review edition" })],
			{
				setup: prepareQuestions,
				async during(host, threadId, seen) {
					await using clean = new AsyncDisposableStack();
					const { page } = await openRoom(clean, { home: host.home, threadId });
					const card = page.locator('[data-slot="thread-questionnaire-host"]');
					for (const [index, title] of ["Which edition?", "Include cover?"].entries()) {
						const asked = await until(async () => {
							if (seen.length > 1)
								throw new Error("The call completed without waiting for the owner");
							const { interactions } = await host.call("interaction.list", { threadId });
							return Array.isArray(interactions)
								? interactions.find((i) => i.status === "open" && i.payload?.title === title)
								: undefined;
						}, 15000);
						expect(asked.payload).toMatchObject({
							kind: "mcp.elicitation",
							round: index + 1,
							server: "journal",
							tool: "find",
							elicitation: { mode: "form", fields: { value: { type: "string" } } },
						});
						await card.getByText(title, { exact: true }).waitFor({ timeout: 12000 });
						expect(await card.textContent()).toContain("journal");
						if (index === 0) {
							await expect(
								host.call("interaction.answer", {
									threadId,
									interactionId: asked.id,
									revision: 2,
									resolution: {
										kind: "elicitation",
										action: "accept",
										content: { value: "wrong" },
									},
								}),
							).rejects.toThrow(/revision/iu);
							await expect(
								host.call("interaction.answer", {
									threadId,
									interactionId: asked.id,
									revision: 1,
									resolution: { kind: "approval", decision: "allow_once" },
								}),
							).rejects.toThrow(/does not fit/iu);
							await card.getByText("Answer", { exact: true }).click();
							await card.getByRole("button", { name: "Next" }).click();
							await card.getByRole("textbox", { name: "Edition" }).fill("2025");
						} else {
							expect(await card.getByRole("textbox").count()).toBe(0);
							await card.getByText("Decline", { exact: true }).click();
						}
						await card.getByRole("button", { name: "Submit" }).click();
					}
					await card.waitFor({ state: "detached", timeout: 15000 });
				},
			},
		);
		expect(outputs[1]).toContain("edition 2025, cover decline");
	},
	60_000,
);

const verifyProfile = async (home: string, ...args: string[]) => {
	const child = Bun.spawn(
		[process.execPath, join(import.meta.dir, "../../scripts/verify-mcp-profile.ts"), ...args],
		{
			env: {
				HUDSON_HOME: home,
				HOME: home,
				LANG: "en_US.UTF-8",
				PATH: `${home}:/usr/bin:/bin`,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, code };
};

test("live MCP reads are opt-in, avoid other tools and reject misleading error content without printing account data", async () => {
	await toolSession([toolSearch("select:github__get_me", 1)], {
		async setup(host) {
			const command = join(host.home, "codex");
			await writeFile(
				command,
				`#!${process.execPath}\n${await readFile(join(import.meta.dir, "fixtures", "route-profile.ts"), "utf8")}`,
				{ mode: 0o700 },
			);
			const profile = join(host.home, "replica.json");
			const calls = join(host.home, "deliveries.jsonl");
			const login = "synthetic-private-login";
			const fixture = (isError: boolean, hasId = true, searchFails = false) =>
				writeFile(
					profile,
					JSON.stringify([
						{
							name: "computer-history",
							tools: [
								{
									name: "computer_history_status",
									visible: true,
									response: isError
										? {
												isError: true,
												content: [{ type: "text", text: `Status timed out for ${login}` }],
											}
										: { content: [], structuredContent: { state: "ready", path: login } },
								},
							],
						},
						{
							name: "github",
							tools: [
								{
									name: "get_me",
									visible: true,
									response: {
										isError,
										content: [],
										structuredContent: { login, ...(hasId ? { id: 123 } : {}) },
									},
								},
								{
									name: "search_repositories",
									visible: true,
									expected: { query: "repo:octocat/Hello-World", perPage: 1 },
									response: {
										content: [],
										structuredContent: {
											incomplete_results: false,
											total_count: 1,
											items: [{ full_name: "octocat/Hello-World" }],
										},
									},
								},
								{
									name: "get_file_contents",
									visible: true,
									expected: { owner: "octocat", repo: "Hello-World", path: "README" },
									response: { content: [{ type: "text", text: "README\nHello World!" }] },
								},
								{ name: "create_issue", visible: true },
							],
						},
						{
							name: "1password",
							tools: [{ name: "authenticate", visible: true }],
							resources: [
								{
									uri: "1password://docs/getting-started",
									name: "getting-started",
									text: `Welcome to 1Password Environments. ${login}`,
								},
							],
						},
						{
							name: "openai-api-credit-promo",
							tools: [
								{
									name: "discover_api_orgs",
									visible: true,
									response: {
										content: [],
										structuredContent: {
											destinations: [
												{ destination_type: "organization", destination_account_id: login },
											],
										},
									},
								},
								{ name: "link_account", visible: true },
							],
						},
						{
							name: "openaiDeveloperDocs",
							tools: [
								{
									name: "search_openai_docs",
									visible: true,
									expected: { query: "Responses API", limit: 1 },
									response: searchFails
										? { isError: true, content: [{ type: "text", text: `Timeout for ${login}` }] }
										: {
												content: [],
												structuredContent: {
													hits: [
														{
															url: "https://developers.openai.com/api/docs/guides/example/#section",
															hierarchy: { lvl0: "Guides", lvl1: "Responses guide" },
														},
													],
												},
											},
								},
								{
									name: "fetch_openai_doc",
									visible: true,
									expected: { url: "https://developers.openai.com/api/docs/guides/example/" },
									response: { content: [{ type: "text", text: "# Responses guide\nIntro" }] },
								},
							],
						},
						{ name: "other", tools: [{ name: "get_me", visible: true }] },
					]),
				);
			await fixture(false);
			for (const server of [
				"computer-history",
				"github",
				"1password",
				"openai-api-credit-promo",
				"openaiDeveloperDocs",
				"other",
			])
				await host.call("capability.server.save", {
					name: server,
					entry: { transport: { type: "codex", server, command } },
					gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
				});
			const disabled = await verifyProfile(host.home, "--reads");
			expect(disabled.code).toBe(1);
			expect(disabled.stderr).toContain("--live");
			const discovery = await verifyProfile(host.home, "--live");
			expect(discovery.code, discovery.stderr).toBe(0);
			expect(await Bun.file(calls).exists()).toBe(false);
			const complete = await verifyProfile(host.home, "--live", "--reads");
			expect(complete.code, complete.stderr).toBe(0);
			expect(complete.stdout + complete.stderr).not.toContain(login);
			expect(JSON.parse(complete.stdout).reads).toMatchObject({
				tools: [
					{ name: "computer-history__computer_history_status", ok: true },
					{ name: "github__get_me", ok: true },
					{ name: "github__search_repositories", ok: true },
					{ name: "github__get_file_contents", ok: true },
					{ name: "openai-api-credit-promo__discover_api_orgs", ok: true },
					{ name: "openaiDeveloperDocs__search_openai_docs", ok: true },
					{ name: "web_search", ok: true },
					{ name: "openaiDeveloperDocs__fetch_openai_doc", ok: true },
				],
				resources: [{ server: "1password", ok: true }],
				unchecked: ["other"],
			});
			expect((await readFile(calls, "utf8")).trim().split("\n").sort()).toEqual([
				'["1password","1password://docs/getting-started"]',
				'["computer-history","computer_history_status"]',
				'["github","get_file_contents"]',
				'["github","get_me"]',
				'["github","search_repositories"]',
				'["openai-api-credit-promo","discover_api_orgs"]',
				'["openaiDeveloperDocs","fetch_openai_doc"]',
				'["openaiDeveloperDocs","search_openai_docs"]',
				'["openaiDeveloperDocs","search_openai_docs"]',
			]);
			await fixture(true);
			const failed = await verifyProfile(host.home, "--live", "--reads");
			expect(failed.code).toBe(1);
			expect(failed.stderr).toContain("computer-history__computer_history_status");
			expect(failed.stderr).toContain("github__get_me");
			const rejected = JSON.parse(failed.stdout).reads.tools;
			expect(rejected[0]).toMatchObject({
				name: "computer-history__computer_history_status",
				ok: false,
				failure: "tool_error",
				category: "timeout",
			});
			expect(rejected[1]).toMatchObject({
				name: "github__get_me",
				ok: false,
				failure: "tool_error",
				category: "tool error",
			});
			expect(failed.stdout + failed.stderr).not.toContain(login);
			await fixture(false, false);
			const incomplete = await verifyProfile(host.home, "--live", "--reads");
			expect(incomplete.code).toBe(1);
			const recovered = JSON.parse(incomplete.stdout).reads.tools;
			expect(recovered[0]).toMatchObject({
				name: "computer-history__computer_history_status",
				ok: true,
			});
			expect(recovered[1]).toMatchObject({
				name: "github__get_me",
				ok: false,
				failure: "unexpected_content",
			});
			expect(incomplete.stdout + incomplete.stderr).not.toContain(login);
			await fixture(false, true, true);
			const report = join(host.home, "read-failures.json");
			const before = await readFile(calls, "utf8");
			const error = await verifyProfile(host.home, "--live", "--reads", "--mcp-report", report);
			expect(error.code).toBe(1);
			expect(error.stderr).toContain("openaiDeveloperDocs__search_openai_docs");
			expect(error.stderr).toContain("openaiDeveloperDocs__fetch_openai_doc");
			const raw = await readFile(report, "utf8");
			expect(error.stdout + error.stderr + raw).not.toContain(login);
			const failedReads = JSON.parse(raw);
			expect(failedReads.routes).toHaveLength(failedReads.verified);
			expect(failedReads.reads.tools[5]).toMatchObject({ ok: false, category: "timeout" });
			expect(failedReads.reads.tools[7]).toMatchObject({
				ok: false,
				failure: "prerequisite_failed",
			});
			expect(failedReads.reads.resources).toMatchObject([{ server: "1password", ok: true }]);
			expect((await readFile(calls, "utf8")).slice(before.length)).not.toContain(
				"fetch_openai_doc",
			);
		},
	});
}, 120000);

test("the profile verifier compares every page and dispatches each name only to an isolated replica", async () => {
	await toolSession([toolSearch("select:journal__find", 1)], {
		async setup(host) {
			const command = join(host.home, "codex");
			const report = join(host.home, "routes.json");
			await writeFile(join(host.home, "large-description"), "journal");
			await writeFile(
				command,
				`#!${process.execPath}\n${await readFile(join(import.meta.dir, "fixtures", "profile-app-server.ts"), "utf8")}`,
				{ mode: 0o700 },
			);
			for (const server of ["books", "journal"]) {
				await host.call("capability.server.save", {
					name: server,
					entry: {
						transport: { type: "codex", server, command },
						...(server === "books" ? { tools: { approval: { find: "deny" } } } : {}),
					},
					gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
				});
				if (server === "books") {
					const missing = await verifyProfile(host.home, "--live", "--mcp-report", report);
					expect(missing.code).toBe(1);
					expect(missing.stderr).toContain("journal");
					expect(await Bun.file(report).exists()).toBe(false);
				}
			}
			const complete = await verifyProfile(host.home, "--live", "--mcp-report", report);
			expect(complete.stderr).toBe("");
			expect(complete.code).toBe(0);
			expect(JSON.parse(complete.stdout)).toMatchObject({
				tools: 4,
				visible: 1,
				hidden: 3,
				verified: 4,
				continuations: 1,
				replica: { delivered: 1, refused: 3 },
				servers: [
					{ name: "books", count: 2, visible: 0 },
					{ name: "journal", count: 2, visible: 1 },
				],
			});
			const raw = await readFile(report, "utf8");
			expect((await stat(report)).mode & 0o077).toBe(0);
			expect(raw).not.toContain("Search the index");
			expect(raw).not.toContain("résumé");
			const timings = { discoveryMs: expect.any(Number), replicaMs: expect.any(Number) };
			const refused = { discovery: "hidden", replica: "refused", pages: 1, ...timings };
			expect(JSON.parse(raw)).toEqual({
				...JSON.parse(complete.stdout),
				routes: [
					{ server: "books", name: "books__find", ...refused },
					{ server: "books", name: "books__private", ...refused },
					{
						server: "journal",
						name: "journal__find",
						discovery: "matched",
						replica: "delivered",
						pages: 2,
						...timings,
					},
					{ server: "journal", name: "journal__private", ...refused },
				],
			});
			const repeated = await verifyProfile(host.home, "--live", "--mcp-report", report);
			expect(repeated.code).toBe(1);
			expect(repeated.stderr).toContain("new path");
			expect(await readFile(report, "utf8")).toBe(raw);
			await writeFile(join(host.home, "changed-declaration"), "journal");
			const mismatch = await verifyProfile(host.home, "--live");
			expect(mismatch.code).toBe(1);
			expect(mismatch.stderr).toContain("journal__find (description, readOnly, visibility)");
			expect(mismatch.stdout + mismatch.stderr).not.toContain("Synthetic private description");
			expect(await Bun.file(join(host.home, "calls")).exists()).toBe(false);
			await writeFile(command, `#!${process.execPath}\nconsole.log("private malformed reply");\n`);
			const malformed = await verifyProfile(host.home, "--live");
			expect(malformed.code).toBe(1);
			expect(malformed.stderr).toContain("reading the Codex catalogue");
			expect(malformed.stdout + malformed.stderr).not.toContain("private malformed reply");
		},
	});
}, 120_000);

toolJourney(
	"the MCP room preserves typed answers, separates private fields, and confirms only supported links",
	async (session) => {
		let answers: unknown;
		const { outputs } = await session(
			[toolSearch("select:journal__find"), callTool("journal__find", { title: "Choose options" })],
			{
				setup: prepareQuestions,
				async inspect(_, host) {
					answers = JSON.parse(await readFile(join(host.home, "answers"), "utf8"));
				},
				async during(host, threadId, seen) {
					await using clean = new AsyncDisposableStack();
					const { page } = await openRoom(clean, { home: host.home, threadId });
					const card = page.locator('[data-slot="thread-questionnaire-host"]');
					const step = async (title: string, round: number) => {
						await card.getByText(title, { exact: true }).waitFor({ timeout: 15000 });
						const { interactions } = await host.call("interaction.list", { threadId });
						const current = Array.isArray(interactions)
							? interactions.find((i) => i.status === "open" && i.payload?.title === title)
							: undefined;
						expect(current?.payload).toMatchObject({
							round,
							server: "journal",
							tool: "find",
							kind: "mcp.elicitation",
						});
						expect(seen).toHaveLength(1);
						return current.id;
					};
					const choose = async (label: string) =>
						card.getByText(label, { exact: true }).click({ timeout: 5000 });
					const button = async (name: string) =>
						card.getByRole("button", { name, exact: true }).click({ timeout: 5000 });
					const id = await step("Index options", 1);
					for (const content of [
						{ quantity: 2 },
						{ cover: false, edition: "paper", parts: ["Authors"], quantity: 0 },
						{ cover: false, edition: "unknown", parts: ["Dates"], quantity: 1 },
					]) {
						await expect(
							host.call("interaction.answer", {
								threadId,
								interactionId: id,
								revision: 1,
								resolution: { kind: "elicitation", action: "accept", content },
							}),
						).rejects.toThrow(/answer|Copies|Edition format|Sections|Cover/iu);
					}
					await choose("Answer");
					await button("Next");
					await choose("No");
					await button("Next");
					await choose("Paper edition");
					await button("Next");
					await choose("Authors");
					await choose("Dates");
					await button("Next");
					const copies = card.getByRole("textbox", { name: "Copies" });
					await copies.fill("8");
					await button("Submit");
					await card
						.getByText("Check the answer for Copies.", { exact: true })
						.waitFor({ timeout: 5000 });
					await copies.fill("3");
					await button("Submit");
					await step("Private input", 2);
					expect(await card.textContent()).toContain("private field");
					expect(await card.getByRole("textbox").count()).toBe(0);
					expect(await card.getByText("Answer", { exact: true }).count()).toBe(0);
					await choose("Decline");
					await button("Submit");
					await step("Confirm a visit", 3);
					expect(await card.textContent()).toContain("https://example.org/complete");
					await choose("I’ve finished");
					await button("Submit");
					await step("Unsupported page", 4);
					expect(await card.textContent()).not.toContain("http://example.org/blocked");
					expect(await card.getByText("I’ve finished", { exact: true }).count()).toBe(0);
					await choose("Cancel request");
					await button("Submit");
					await card.waitFor({ state: "detached", timeout: 15000 });
				},
			},
		);
		expect(outputs[1]).toContain("cancelled");
		expect(answers).toEqual([
			{
				action: "accept",
				content: { cover: false, edition: "paper", parts: ["Authors", "Dates"], quantity: 3 },
			},
			{ action: "decline", content: null },
			{ action: "accept", content: null },
			{ action: "cancel", content: null },
		]);
	},
	90000,
);

test("a slow resource provider cannot block profile tools or health checks, and requested resources include all content", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hh-profile-"));
	await using stack = new AsyncDisposableStack();
	stack.defer(() => rm(dataDir, { recursive: true, force: true }));
	const command = join(dataDir, "profile.ts");
	await writeFile(
		command,
		`#!${process.execPath}\n${await readFile(join(import.meta.dir, "fixtures", "profile-app-server.ts"), "utf8")}`,
		{ mode: 0o700 },
	);
	await writeFile(join(dataDir, "separate-resources"), "");
	const servers = new Map(
		["books", "journal"].map((server) => [
			server,
			{ entry: { transport: { type: "codex" as const, server, command } } },
		]),
	);
	const threadId = "thr_01J9MANT000000000000000153";
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const { mcp } = yield* makeBrokerRuntime({
					dataDir,
					masterKey: crypto.getRandomValues(new Uint8Array(32)),
					mcp: { ownerServers: () => ({ servers }) },
				});
				const status = yield* mcp.syncOwnerServers();
				expect(status.servers.map((s) => s.state)).toEqual(["ready", "ready"]);
				const found = yield* mcp.resourcesList({ threadId, viewId: "profile", server: "journal" });
				expect(found.resources).toEqual([
					{ server: "journal", uri: "journal://index", name: "Index 🧭", mimeType: "text/plain" },
				]);
				const item = yield* mcp.resourcesRead({
					threadId,
					callId: "read-journal",
					server: "journal",
					uri: "journal://index",
				});
				expect(item).toMatchObject({
					state: "completed",
					isError: false,
					content: [{ type: "text", text: "An entry in 東京.\nEnd of index 🧭" }],
				});
				yield* mcp.checkOwnerServersHealth();
				const info = yield* mcp.ownerServerTools("journal");
				expect(info.tools).toContainEqual(
					expect.objectContaining({ name: "find", title: "Updated index" }),
				);
				expect((yield* mcp.syncOwnerServers()).servers.map((s) => s.state)).toEqual([
					"ready",
					"ready",
				]);
			}),
		),
	);
	const requests = (await readFile(join(dataDir, "requests"), "utf8")).trim().split("\n");
	expect(requests.filter((request) => request.startsWith("full"))).toEqual(["full journal"]);
	expect(requests).toContain("toolsAndAuthOnly books");
	expect(
		requests.filter((request) => request === "toolsAndAuthOnly journal").length,
	).toBeGreaterThanOrEqual(2);
	expect(requests).not.toContain("toolsAndAuthOnly all");
}, 30000);

toolJourney(
	"a slow Codex connection during restart neither blocks ready tools nor exposes the previous process's stale catalogue",
	async (session) => {
		let home = "";
		let listing: Promise<boolean> | undefined;
		const query = "select:books__find,journal__find,list_files";
		const { outputs } = await session(
			async (previous) => {
				if (!previous.length) return toolSearch(query);
				if (previous.length === 1) return callTool("journal__find", { title: "Available first" });
				if (previous.length === 2) {
					await writeFile(join(home, "release-books"), "");
					expect(await listing).toBe(true);
					return toolSearch(query);
				}
				if (previous.length === 3) return callTool("books__find", { title: "Available second" });
				return undefined;
			},
			{
				async setup(host) {
					home = host.home;
					const command = join(home, "profile.ts");
					await writeFile(
						command,
						`#!${process.execPath}\n${await readFile(join(import.meta.dir, "fixtures/profile-app-server.ts"), "utf8")}`,
						{ mode: 0o700 },
					);
					for (const server of ["books", "journal"]) {
						await host.call("capability.server.save", {
							name: server,
							entry: {
								transport: { type: "codex", server, command },
								timeouts: { startupMs: 30000 },
							},
							gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString(
								"base64url",
							),
						});
					}
					const connected = async () => {
						const { items } = await host.call("capability.list", { type: "mcp_server" });
						return (
							Array.isArray(items) &&
							items.length === 2 &&
							items.every((item) => item.availableHere === true)
						);
					};
					expect(await connected()).toBe(true);
					await host.halt();
					await writeFile(join(home, "hold-books"), "");
					await host.restart();
					listing = connected().catch(() => false);
					await until(async () =>
						(await Bun.file(join(home, "waiting")).exists()) ? true : undefined,
					);
				},
			},
		);
		const first = JSON.parse(outputs[0] ?? "");
		expect(first.connecting).toEqual(["books"]);
		expect(first.tools.map((item: { name: string }) => item.name).sort()).toEqual([
			"journal__find",
			"list_files",
		]);
		expect(JSON.parse(outputs[1] ?? "")).toEqual({ via: "journal", found: "Available first" });
		const final = JSON.parse(outputs[2] ?? "");
		expect(final.connecting).toBeUndefined();
		expect(final.tools.map((item: { name: string }) => item.name).sort()).toEqual([
			"books__find",
			"journal__find",
			"list_files",
		]);
		expect(JSON.parse(outputs[3] ?? "")).toEqual({ via: "books", found: "Available second" });
	},
	75000,
);
