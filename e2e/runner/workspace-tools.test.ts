import { expect } from "bun:test";
import { linkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { toolJourney } from "./tool-journey.ts";
import { callTool } from "./tool-session.ts";

const read = (path: string, extra: Record<string, number> = {}) => ({
	name: "read",
	args: { path, ...extra },
});
const grep = (
	pattern: string,
	path: string,
	extra: Record<string, number | boolean | string> = {},
) => ({
	name: "grep",
	args: { pattern, path, ...extra },
});
const exec = (cmd: string) => ({ name: "exec_command", args: { cmd } });
const patch = (input: string) => ({
	name: "apply_patch",
	args: { input: `*** Begin Patch\n${input}\n*** End Patch` },
});

toolJourney(
	"native file, patch, search, command and Git tools agree on the thread workspace",
	async (session) => {
		const { outputs } = await session(
			[
				read("example.txt"),
				callTool("list_files"),
				grep("é", "example.txt"),
				patch(
					"*** Update File: example.txt\n@@\n-café\n+café updated\n*** Add File: changes.txt\n+new file",
				),
				exec("cat example.txt && git diff -- example.txt && git status --short"),
				patch("*** Delete File: changes.txt"),
				read("changes.txt"),
			],
			{
				prepare: async (dir) => {
					await writeFile(join(dir, "example.txt"), "café\n", "utf8");
					await Bun.$`git init -q && git add -- example.txt`.cwd(dir).quiet();
				},
				inspect: async (dir) => {
					expect(await readFile(join(dir, "example.txt"), "utf8")).toBe("café updated\n");
				},
			},
		);
		expect(outputs[0]).toContain("café");
		expect(outputs[1]).toContain("example.txt");
		expect(outputs[1]).not.toContain("thread.sqlite");
		expect(outputs[1]).not.toContain("thread.lock");
		expect(outputs[2]).toContain("example.txt:1:café");
		expect(outputs[4]).toContain("+café updated");
		expect(outputs[4]).toContain("?? changes.txt");
		expect(outputs[6]).toContain("no file");
	},
	45000,
);

toolJourney(
	"listing and grep agree on anchored, nested and negated ignore rules from the workspace and a subdirectory",
	async (session) => {
		const { outputs } = await session(
			[
				callTool("list_files"),
				grep("Meridian", ".", { files_with_matches: true }),
				callTool("list_files", { path: "sub" }),
				grep("Meridian", "sub", { files_with_matches: true }),
				callTool("list_files", { hidden: true, glob: "**/*.draft" }),
				grep("Meridian", ".", { files_with_matches: true, glob: "*.draft" }),
				grep("Meridian", ".", { files_with_matches: true, glob: "sub/*.draft" }),
				grep("Meridian", ".", { files_with_matches: true, glob: "**/*.draft", hidden: true }),
			],
			{
				async prepare(dir) {
					await mkdir(join(dir, "sub"));
					await mkdir(join(dir, "cache"));
					await writeFile(
						join(dir, ".gitignore"),
						"*.draft\n!visible.draft\n/anchor.txt\ncache/\nsub/private.*\nfile[0-2].txt\n",
					);
					await writeFile(join(dir, "sub", ".gitignore"), "local.txt\n!review.draft\n");
					for (const path of [
						"visible.draft",
						"internal.draft",
						"anchor.txt",
						"cache/hidden.txt",
						"file1.txt",
						"file3.txt",
						"sub/anchor.txt",
						"sub/internal.draft",
						"sub/local.txt",
						"sub/review.draft",
						"sub/private.txt",
					])
						await writeFile(join(dir, path), "Meridian\n");
				},
			},
		);
		const names = (index: number) =>
			(outputs[index] ?? "")
				.split("\n")
				.filter((line) => !line.startsWith("["))
				.sort();
		const visible = ["file3.txt", "sub/anchor.txt", "sub/review.draft", "visible.draft"];
		expect(names(0)).toEqual(visible);
		expect(names(1)).toEqual(visible);
		expect(names(2)).toEqual(["anchor.txt", "review.draft"]);
		expect(names(3)).toEqual(["sub/anchor.txt", "sub/review.draft"]);
		expect(names(4)).toEqual([
			"internal.draft",
			"sub/internal.draft",
			"sub/review.draft",
			"visible.draft",
		]);
		expect(names(5)).toEqual(["sub/review.draft", "visible.draft"]);
		expect(names(6)).toEqual(["sub/review.draft"]);
		expect(names(7)).toEqual(names(4));
	},
	45000,
);

toolJourney(
	"read resumes a single long Unicode line and the following lines without loss",
	async (session) => {
		const big = `${"あ🧭".repeat(11240)}LAST`;
		const original = ["start", big, "final"];
		const { outputs } = await session(
			(results) => {
				if (!results.length) return read("long.txt");
				const next = /Continue with offset=(\d+)(?: column=(\d+))?/u.exec(results.at(-1) ?? "");
				if (!next) return;
				return read("long.txt", { offset: Number(next[1]), column: Number(next[2] ?? "1") });
			},
			{ prepare: async (dir) => writeFile(join(dir, "long.txt"), original.join("\r\n")) },
		);
		const lines = ["", "", ""];
		for (const page of outputs) {
			expect(page).not.toContain("�");
			expect(page).not.toContain("Full output saved:");
			for (const line of page.split("\n")) {
				const match = /^\s*(\d+)\t(.*)$/u.exec(line);
				if (match) {
					const index = Number(match[1]) - 1;
					lines[index] = (lines[index] ?? "") + (match[2] ?? "");
				}
			}
		}
		expect(outputs.length).toBeGreaterThan(1);
		expect(lines.map((s) => s.length)).toEqual(original.map((s) => s.length));
		expect(lines).toEqual(original);
	},
	45000,
);

toolJourney(
	"grep pages count matches independently from context and preserve multibyte matches",
	async (session) => {
		const { outputs } = await session(
			[
				grep("TARGET", "large.txt"),
				grep("hit", "rows.txt", { context: 1, max_count: 2 }),
				grep("hit", "rows.txt", { context: 1, max_count: 2, offset: 2 }),
				grep("hit", "rows.txt", { context: 1, max_count: 1, offset: 1 }),
			],
			{
				prepare: async (dir) => {
					await writeFile(
						join(dir, "large.txt"),
						`${"あ".repeat(2100)}TARGET🧭${"z".repeat(1100)}\n`,
					);
					await writeFile(
						join(dir, "rows.txt"),
						"before\nhit 1\nafter\nbefore 2\nhit 2\nafter 2\nbefore 3\nhit 3\nafter 3\n",
					);
				},
			},
		);
		expect(outputs[0]).toContain("TARGET🧭");
		expect(outputs[0]).not.toContain("�");
		expect(outputs[1]).toContain("before");
		expect(outputs[1]).toContain("rows.txt:2:hit 1");
		expect(outputs[1]).toContain("rows.txt:5:hit 2");
		expect(outputs[1]).toContain("after 2");
		expect(outputs[1]).not.toContain("before 3");
		expect(outputs[1]).toContain("offset=2");
		expect(outputs[2]).toContain("before 3");
		expect(outputs[2]).toContain("rows.txt:8:hit 3");
		expect(outputs[2]).not.toContain("Continue");
		expect(outputs[3]).toContain("before 2");
		expect(outputs[3]).not.toContain("hit 1");
	},
	45000,
);

toolJourney(
	"Code Mode grep distinguishes a partial count from the final total and counts file results once",
	async (session) => {
		const { outputs } = await session(
			[
				{
					name: "exec",
					args: {
						source: `const pages = [];
					const args = {pattern:"hit", path:"entries", max_count:2};
					for (let offset = 0; pages.length < 4;) {
						const page = await tools.grep({...args, offset});
						pages.push(page);
						if (!page.truncated) break;
						offset = page.nextOffset;
					}
					const files = await tools.grep({...args, files_with_matches:true, max_count:1});
					const tail = await tools.grep({...args, files_with_matches:true, max_count:1, offset:files.nextOffset});
					return {pages, files, tail};`,
					},
				},
			],
			{
				async prepare(dir) {
					await mkdir(join(dir, "entries"));
					await writeFile(join(dir, "entries", "a.txt"), "hit 1\nhit 2\n");
					await writeFile(join(dir, "entries", "b.txt"), "hit 3\nhit 4\nhit 5\nhit 6\n");
				},
			},
		);
		const { pages, files, tail } = JSON.parse(outputs[0] ?? "");
		expect(pages).toHaveLength(3);
		for (const [index, count] of [3, 5].entries()) {
			const page = pages[index];
			expect(page).not.toHaveProperty("totalMatches");
			expect(page.patterns[0]).not.toHaveProperty("totalMatches");
			expect(page).toMatchObject({ matchesAtLeast: count, nextOffset: count - 1, truncated: true });
		}
		expect(pages[0].files).toEqual(["entries/a.txt"]);
		expect(pages[2]).toMatchObject({ totalMatches: 6, files: ["entries/b.txt"], truncated: false });
		expect(files).toMatchObject({
			totalMatches: 2,
			files: ["entries/a.txt"],
			nextOffset: 1,
			truncated: true,
		});
		expect(tail).toMatchObject({ totalMatches: 2, files: ["entries/b.txt"], truncated: false });
	},
	45000,
);

toolJourney(
	"directory pages and comparisons keep files after the first 2000",
	async (session) => {
		const { outputs } = await session(
			[
				read("one", { limit: 2 }),
				read("one", { offset: 2001 }),
				callTool("list_files", { path: "one", limit: 2 }),
				callTool("list_files", { path: "one", offset: 2000, limit: 2 }),
				callTool("compare_paths", { left: "one", right: "two" }),
			],
			{
				prepare: async (dir) => {
					const a = join(dir, "one"),
						b = join(dir, "two");
					await mkdir(a);
					await mkdir(b);
					const src = join(dir, "unchanged.txt");
					writeFileSync(src, "same\n");
					for (let i = 0; i < 2000; i++) {
						const name = String(i).padStart(4, "0");
						linkSync(src, join(a, name));
						linkSync(src, join(b, name));
					}
					await writeFile(join(a, "tail.txt"), "past the limit\n");
				},
			},
		);
		expect(outputs[0]).toContain("offset=3");
		expect(outputs[0]).not.toContain("0002");
		expect(outputs[1]).toContain("tail.txt");
		expect(outputs[2]).toContain("offset=2");
		expect(outputs[3]).toContain("tail.txt");
		expect(outputs[4]).toContain("tail.txt");
		expect(outputs[4]).toContain("past the limit");
	},
	45000,
);

toolJourney(
	"comparison distinguishes byte differences that decode to the same replacement character",
	async (session) => {
		const { outputs } = await session(
			[
				callTool("compare_paths", { left: "data-a.bin", right: "data-b.bin" }),
				callTool("compare_paths", { left: "data-a.bin", right: "data-a.bin" }),
				callTool("compare_paths", { left: "data-a.bin", right: "missing.bin" }),
			],
			{
				prepare: async (dir) => {
					await writeFile(join(dir, "data-a.bin"), new Uint8Array([0, 254, 1]));
					await writeFile(join(dir, "data-b.bin"), new Uint8Array([0, 255, 1]));
				},
			},
		);
		expect(outputs[0]).toContain("Binary files");
		expect(outputs[0]).toContain("differ");
		expect(outputs[1]).toContain("identical");
		expect(outputs[2]).toContain("Cannot read");
	},
	45000,
);

toolJourney(
	"a short command preview leads to complete saved output with stable Unicode pages and search",
	async (session) => {
		const source = `HEAD\n${"🍋あ".repeat(8800)}NEEDLE\nfirst\nhit 1\nnext\nsecond\nhit 2\nlast\nTAIL\n`;
		const { outputs } = await session(
			(results) => {
				if (!results.length)
					return { name: "exec_command", args: { cmd: "cat payload.txt", max_output_tokens: 70 } };
				const path = /cmd:[A-Za-z0-9._-]+/u.exec(results[0] ?? "")?.[0];
				if (!path) throw new Error("No saved command reference");
				if (results.length === 1) return grep("NEEDLE", path);
				if (results.length === 2) return grep("hit", path, { max_count: 1, context: 1, offset: 1 });
				if (results.length === 3) return read(path);
				const next = /Continue with offset=(\d+)(?: column=(\d+))?/u.exec(results.at(-1) ?? "");
				if (next) return read(path, { offset: Number(next[1]), column: Number(next[2] ?? "1") });
			},
			{
				prepare: async (dir) => writeFile(join(dir, "payload.txt"), source),
				async inspect(_, host, threadId) {
					const { entries } = await host.call("thread.entries", {
						thread: threadId,
						conversation: "active",
						bodies: "full",
					});
					if (!Array.isArray(entries)) throw new Error("Missing command receipts.");
					const result = entries.find(
						(e) => e.kind === "tool_result" && e.payload.toolName === "exec_command",
					)?.payload.result;
					expect(result?.structured?.truncated).toBe(true);
					expect(result?.truncated).toBe(true);
					expect(result?.savedRef).toBe(`cmd:${result.structured.commandId}`);
					const retained = result.structured.output.slice(1);
					expect(result.structured.output).toStartWith("…");
					expect(result.structured.omittedBytes).toBe(
						Buffer.byteLength(source) - Buffer.byteLength(retained),
					);
					expect(source).toEndWith(retained);
				},
			},
		);
		expect(outputs[0]).not.toContain("�");
		expect(outputs[0]).toContain("Output is a preview.");
		expect(outputs[1]).toContain("NEEDLE");
		expect(outputs[2]).toContain("second");
		expect(outputs[2]).toContain("hit 2");
		expect(outputs[2]).toContain("last");
		const joined = outputs
			.slice(3)
			.flatMap((page) => page.split("\n"))
			.map((line) => /^\s*\d+\t(.*)$/u.exec(line)?.[1] ?? "")
			.join("");
		expect(joined.length).toBe(source.replaceAll("\n", "").length);
		expect(joined).toBe(source.replaceAll("\n", ""));
	},
	45000,
);

toolJourney(
	"a clipped reply from a running terminal stays marked until the complete command is readable",
	async (session) => {
		const line = "東京🍋".repeat(480);
		const { outputs } = await session(
			(results) => {
				if (results.length === 0)
					return {
						name: "exec_command",
						args: {
							cmd: "read -r line && printf '%s\\n' \"$line\" && read -r done",
							yield_time_ms: 250,
						},
					};
				const id = /session ID (\d+)/u.exec(results[0] ?? "")?.[1];
				if (!id) throw new Error("Expected a running terminal.");
				if (results.length < 3)
					return {
						name: "write_stdin",
						args: {
							session_id: Number(id),
							chars: results.length === 1 ? `${line}\n` : "finish\n",
							yield_time_ms: 5000,
							max_output_tokens: 70,
						},
					};
				if (results.length < 5)
					return {
						name: "write_stdin",
						args: {
							session_id: Number(id),
							chars: results.length === 3 ? "late input\n" : "",
							yield_time_ms: 250,
						},
					};
				if (results.length === 5) {
					const ref = /cmd:[A-Za-z0-9._-]+/u.exec(results[2] ?? "")?.[0];
					if (!ref) throw new Error("Missing terminal output reference.");
					return read(ref);
				}
			},
			{
				async inspect(_, host, threadId) {
					const { entries } = await host.call("thread.entries", {
						thread: threadId,
						conversation: "active",
						bodies: "full",
					});
					if (!Array.isArray(entries)) throw new Error("Missing terminal receipts.");
					const start = entries.find(
						(e) => e.kind === "tool_result" && e.payload.toolName === "exec_command",
					);
					expect(start?.payload.result.structured.wallTimeSeconds).toBeGreaterThan(0.1);
					const replies = entries
						.filter((e) => e.kind === "tool_result" && e.payload.toolName === "write_stdin")
						.map((e) => e.payload.result);
					expect(replies).toHaveLength(4);
					expect(replies[0]).toMatchObject({
						truncated: true,
						structured: { truncated: true, state: "running" },
					});
					expect(replies[0]).not.toHaveProperty("savedRef");
					expect(replies[0].structured.omittedBytes).toBeGreaterThan(0);
					expect(replies[1].structured).toMatchObject({
						state: "exited",
						exitCode: 0,
						truncated: false,
					});
					expect(replies[2]).toMatchObject({
						isError: true,
						structured: { interruptedBeforeWrite: true, state: "exited", exitCode: 0 },
					});
					expect(replies[3].isError).not.toBe(true);
					expect(replies[3].structured).toMatchObject({ state: "exited", exitCode: 0 });
					expect(replies[3].structured).not.toHaveProperty("interruptedBeforeWrite");
				},
			},
		);
		expect(outputs[1]).toContain("…");
		expect(outputs[1]).toContain("Output is a preview.");
		expect(outputs[1]).not.toContain("�");
		expect(outputs[3]).toContain("Input was not sent");
		expect(outputs[4]).not.toContain("Input was not sent");
		expect(outputs[5]).toContain(line);
		expect(outputs[5]).not.toContain("late input");
	},
	45_000,
);

toolJourney(
	"large multiline reads save the full result and the saved copy stays readable and searchable",
	async (session) => {
		const source = Array.from(
			{ length: 980 },
			(_, index) => `entry-${index}-${"å".repeat(40)}`,
		).join("\n");
		const { outputs } = await session(
			(results) => {
				if (!results.length) return read("many.txt");
				const path = /blob:[a-f0-9]{64}/u.exec(results[0] ?? "")?.[0];
				if (!path) throw new Error("No full output reference");
				if (results.length === 1) return grep("entry-551-", path);
				if (results.length === 2) return read(path, { offset: -1 });
				if (results.length === 3) return read(path);
				if (results.length === 4)
					return {
						name: "exec",
						args: {
							source: `const args = {path:${JSON.stringify(path)}, patterns:["entry-", "entry-551-"], max_count:2};
						const first = await tools.grep(args);
						const last = await tools.grep({...args, offset:978});
						return {first, last};`,
						},
					};
			},
			{ prepare: async (dir) => writeFile(join(dir, "many.txt"), source) },
		);
		expect(outputs[1]).toContain("entry-551-");
		expect(outputs[2]).toContain("entry-979-");
		expect(outputs[3]).toContain("entry-0-");
		expect(outputs[3]).toContain("Continue with offset=");
		expect(outputs[3]).not.toContain("Full output saved:");
		const { first, last } = JSON.parse(outputs[4] ?? "");
		expect(first).not.toHaveProperty("totalMatches");
		expect(first).toMatchObject({
			nextOffset: 2,
			matchesAtLeast: 4,
			patterns: [{ matchesAtLeast: 3 }, { totalMatches: 1 }],
		});
		expect(last).toMatchObject({
			truncated: false,
			totalMatches: 981,
			patterns: [{ totalMatches: 980 }, { totalMatches: 1 }],
		});
		expect(last.patterns[0].matches.at(-1).text).toContain("entry-979-");
	},
	45000,
);

toolJourney(
	"shell permission fields that Hudson does not implement are refused before executing the command",
	async (session) => {
		const unsupported = [
			{ prefix_rule: ["touch"] },
			{ sandbox_permissions: "require_escalated" },
			{ needs: { level: "write", roots: ["."] } },
			{ justification: "This command needs access." },
		];
		const { outputs, resident } = await session(
			[
				...unsupported.map((args) => ({
					name: "exec_command",
					args: { cmd: "touch must-not-run", ...args },
				})),
				exec("test ! -e must-not-run && printf clean"),
			],
			{
				async inspect(directory) {
					expect(await Bun.file(join(directory, "must-not-run")).exists()).toBe(false);
				},
			},
		);
		const shell = resident.find((t) => t.name === "exec_command")?.parameters as {
			properties: Record<string, unknown>;
		};
		for (const [index, args] of unsupported.entries()) {
			const field = Object.keys(args)[0] ?? "";
			expect(shell.properties).not.toHaveProperty(field);
			expect(outputs[index]).toContain(field);
			expect(outputs[index]).toContain("Invalid arguments");
		}
		expect(outputs.at(-1)).toContain("clean");
	},
	30000,
);

toolJourney(
	"read and view_image return the exact image to Pro at the requested detail and reject renamed text",
	async (session) => {
		const pixel =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const { outputs } = await session(
			[
				read("pixel.png"),
				callTool("view_image", { path: "pixel.png", detail: "original" }),
				callTool("view_image", { path: "pixel.png", detail: "high" }),
				callTool("view_image", { path: "note.png" }),
				read("note.png"),
			],
			{
				prepare: async (workspace) => {
					await writeFile(join(workspace, "pixel.png"), Buffer.from(pixel, "base64"));
					await writeFile(join(workspace, "note.png"), "This note is plain text.");
				},
			},
		);
		for (const [i, detail] of ["auto", "original", "high"].entries()) {
			const result = JSON.parse(outputs[i] ?? "null");
			expect(result).toEqual([
				{ type: "input_text", text: "Image pixel.png (image/png, 68 bytes)." },
				{ type: "input_image", image_url: `data:image/png;base64,${pixel}`, detail },
			]);
		}
		expect(outputs[3]).toMatch(/image format|supported image|invalid image/iu);
		expect(outputs[4]).toContain("This note is plain text.");
	},
	60000,
);

toolJourney(
	"Code Mode can use the file body while preserving line metadata across nested reads",
	async (session) => {
		const { outputs } = await session(
			[
				{
					name: "exec",
					args: {
						source: `const page = await tools.read({path:"entry.txt", limit:1}); const tail=await tools.read({path:"entry.txt",offset:page.nextOffset});return {first:page.text,last:tail.text,lines:page.totalLines,truncated:tail.truncated};`,
					},
				},
			],
			{ prepare: async (dir) => writeFile(join(dir, "entry.txt"), "Reviewed 🧭\nApproved 東京\n") },
		);
		expect(outputs[0]).toContain("Reviewed 🧭");
		expect(outputs[0]).toContain("Approved 東京");
		expect(JSON.parse(outputs[0] ?? "")).toMatchObject({ lines: 2, truncated: false });
	},
	60_000,
);

toolJourney(
	"Code Mode preserves all printed items, the return value and Unicode beyond both preview limits",
	async (session) => {
		const item = (n: number) => `Receipt ${n} 東京 🧭`;
		const returned = "End of report ✓";
		const rows = Array.from({ length: 2051 }, (_, i) => item(i + 1));
		const long = "a".repeat(255) + "🧭東京".repeat(96);
		const complete = [...rows, returned].join("\n");
		const refs: string[] = [];
		const { outputs } = await session(
			(previous) => {
				const ref = (index: number) => {
					const value = /blob:([a-f0-9]{64})/u.exec(previous[index] ?? "")?.[1];
					if (!value) throw new Error("Missing full Code Mode output reference.");
					refs.push(value);
					return `blob:${value}`;
				};
				switch (previous.length) {
					case 0:
						return {
							name: "exec",
							args: {
								source: `for(let i=1;i<=${rows.length};i++) text("Receipt "+i+" 東京 🧭"); return "${returned}";`,
							},
						};
					case 1:
						return read(ref(0), { offset: rows.length - 1 });
					case 2:
						return {
							name: "exec",
							args: {
								source: `// @exec: {"max_output_tokens":64}\nprint("a".repeat(255)+"🧭東京".repeat(96));`,
							},
						};
					case 3:
						return read(ref(2));
					case 4:
						return {
							name: "exec",
							args: { source: '// @exec: {"yield_time_ms":1}\nreturn "Completed in foreground";' },
						};
				}
			},
			{
				async inspect(_, host, threadId) {
					for (const [index, hash] of refs.entries()) {
						const blob = await host.call("blob.get", { threadId, hash });
						expect(Buffer.from(String(blob.dataBase64Url), "base64url").toString("utf8")).toBe(
							index === 0 ? complete : long,
						);
					}
					const { entries } = await host.call("thread.entries", {
						thread: threadId,
						conversation: "active",
						bodies: "full",
					});
					if (!Array.isArray(entries)) throw new Error("Missing Code Mode receipts.");
					const receipts = entries
						.filter((e) => e.kind === "tool_result" && e.payload.toolName === "exec")
						.map((e) => e.payload.result);
					expect(receipts.map((r) => r.truncated)).toEqual([true, true, false]);
					for (const receipt of receipts) expect(receipt).not.toHaveProperty("fullText");
					expect(receipts.slice(0, 2).map((r) => r.savedRef)).toEqual(
						refs.map((hash) => `blob:${hash}`),
					);
					expect(receipts.at(-1)?.details).toMatchObject({ yield_unsupported: true });
				},
			},
		);
		expect(outputs[0]).toContain(item(64));
		expect(outputs[0]).not.toContain(item(65));
		expect(outputs[0]).toContain(returned);
		expect(outputs[0]).toContain(`${Buffer.byteLength(complete)} bytes`);
		expect(outputs[1]).toContain(item(rows.length));
		expect(outputs[1]).toContain(returned);
		expect(outputs[2]).toContain("a".repeat(255));
		expect(outputs[2]).not.toContain("�");
		expect(outputs[3]).toContain(long);
		expect(outputs[4]).toContain("yield_unsupported");
		expect(outputs[4]).toContain("Completed in foreground");
	},
	45000,
);
