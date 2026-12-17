import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { role?: string; call_id?: string; output?: unknown };

const GREET = 'export function greet(name: string) {\n\treturn "hello " + name;\n}\n';
const MAIN = 'import { greet } from "./greeting";\nconsole.log(greet("hawk"));\n';

const steps: [string, Record<string, unknown>][] = [
	["definition", { operation: "definition", path: "src/main.ts", line: 2, column: 15 }],
	["references", { operation: "references", path: "src/greeting.ts", line: 1, column: 17 }],
	["symbols", { operation: "symbols", path: "src/greeting.ts" }],
	[
		"rename",
		{ operation: "rename", path: "src/greeting.ts", line: 1, column: 17, new_name: "welcome" },
	],
	["no-server", { operation: "symbols", path: "README.md" }],
	["off-the-end", { operation: "definition", path: "src/main.ts", line: 40, column: 1 }],
];

const checkCodeIntel = async (kind: "direct" | "errand") => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((request) => {
		const input = (request.input ?? []) as Item[];
		const done = (id: string) =>
			input.some((item) => item.call_id === id && item.output !== undefined);
		const next = steps.find(([id]) => !done(id));
		return next
			? [{ id: next[0], name: "call_tool", args: { name: "code_intel", arguments: next[1] } }]
			: "Code explored.";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const threadId = "thr_01J9MANT000000000000000073";
	await host.call("thread.create", { threadId, kind, title: "Code", inferenceProfileId: PROFILE });
	await host.call("access.set", { threadId, setting: { level: "full" } });
	const info = await host.call("thread.get", { threadId });
	const workspace = join((info.thread as { directory_path: string }).directory_path, "workspace");
	await mkdir(join(workspace, "src"), { recursive: true });
	await mkdir(join(workspace, ".hudson"), { recursive: true });
	await writeFile(join(workspace, "src", "greeting.ts"), GREET);
	await writeFile(join(workspace, "src", "main.ts"), MAIN);
	await writeFile(join(workspace, "README.md"), "Greeter\n");
	await writeFile(
		join(workspace, ".hudson", "workspace.toml"),
		[
			"[[lsp]]",
			'name = "fake-ts"',
			`command = [${JSON.stringify(process.execPath)}, ${JSON.stringify(join(import.meta.dir, "fake-language-server.ts"))}]`,
			'extensions = ["ts"]',
			"",
		].join("\n"),
	);
	await Bun.$`git init -q ${workspace}`;

	await host.call("thread.submit", { threadId, text: "Explore the greeter." });
	const results = await until(async () => {
		const page = (await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		})) as { entries: { kind: string; payload: { text?: string } }[] };
		return page.entries.some(
			(entry) => entry.kind === "assistant" && entry.payload.text === "Code explored.",
		)
			? page.entries
					.filter((entry) => entry.kind === "tool_result")
					.map((entry) => JSON.stringify(entry.payload))
			: undefined;
	}, 60_000);
	const [definition, references, symbols, rename, noServer, offTheEnd] = results;
	expect(definition).toContain("fake-ts found 1 definition:\\nsrc/greeting.ts:1:17");
	expect(references).toContain("fake-ts found 3 references");
	for (const location of ["src/greeting.ts:1:17", "src/main.ts:1:10", "src/main.ts:2:13"])
		expect(references).toContain(location);
	expect(symbols).toContain("function greet:1:17");
	expect(rename).toContain("proposes 3 edits to rename the symbol to welcome (preview only");
	expect(rename).toContain('src/main.ts:2:13 → \\"welcome\\"');
	expect(noServer).toContain("No language server is configured for .md files");
	expect(offTheEnd).toContain("Line 40 is outside src/main.ts, which has 3 lines.");
	expect(await readFile(join(workspace, "src", "greeting.ts"), "utf8")).toBe(GREET);
	expect(await readFile(join(workspace, "src", "main.ts"), "utf8")).toBe(MAIN);
};
test.each(["direct", "errand"] as const)(
	"[%s] code_intel asks the workspace's language server for definitions, references, symbols and a rename preview, and explains a missing server",
	checkCodeIntel,
	150_000,
);
