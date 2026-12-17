import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { type?: string; role?: string; call_id?: string; content?: unknown };
type Entry = { id: number; kind: string; payload: { text?: string } };

test("rewinding past a turn previews the files that turn changed and restores them", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((request) => {
		const input = (request.input ?? []) as Item[];
		const said = JSON.stringify(input.findLast((item) => item.role === "user")?.content ?? "");
		const answered = (id: string) =>
			input.some((item) => item.call_id === id && String(item.type).endsWith("_output"));
		if (said.includes("Start the notes"))
			return answered("notes")
				? "Notes started."
				: [
						{
							name: "apply_patch",
							id: "notes",
							args: {
								input: "*** Begin Patch\n*** Add File: notes.md\n+first draft\n*** End Patch",
							},
						},
					];
		return answered("todo")
			? "Todo added."
			: [
					{
						name: "apply_patch",
						id: "todo",
						args: {
							input:
								"*** Begin Patch\n*** Update File: notes.md\n@@\n-first draft\n+second draft\n*** Add File: todo.md\n+ship it\n*** End Patch",
						},
					},
				];
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const threadId = "thr_01J9MANT000000000000000051";
	await host.call("thread.create", { threadId, title: "Notes", inferenceProfileId: PROFILE });
	await host.call("access.set", { threadId, setting: { level: "full" } });
	const info = await host.call("thread.get", { threadId });
	const workspace = join((info.thread as { directory_path: string }).directory_path, "workspace");
	await mkdir(workspace, { recursive: true });
	await Bun.$`git init -q ${workspace}`;
	const entries = async () =>
		(
			(await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as {
				entries: Entry[];
			}
		).entries;
	const said = (text: string) =>
		until(async () => {
			const list = await entries();
			return list.some((entry) => entry.kind === "assistant" && entry.payload.text === text)
				? list
				: undefined;
		}, 60_000);

	await host.call("thread.submit", { threadId, text: "Start the notes." });
	await said("Notes started.");
	await host.call("thread.submit", { threadId, text: "Revise them and add a todo." });
	await said("Todo added.");
	const list = await until(async () => {
		const current = await entries();
		return JSON.stringify(current).split('"kind":"run_end"').length > 2 ? current : undefined;
	}, 30_000);
	expect(await readFile(join(workspace, "notes.md"), "utf8")).toBe("second draft\n");
	expect(existsSync(join(workspace, "todo.md"))).toBe(true);

	const second = list.find((entry) => entry.payload.text === "Revise them and add a todo.");
	if (!second) throw new Error("Expected the second owner message");
	const preview = await host.call("thread.rewind.preview", { threadId, toEntryId: second.id });
	expect(preview.canRestoreFiles).toBe(true);
	expect([...(preview.files as string[])].sort()).toEqual(["notes.md", "todo.md"]);

	await host.call("thread.rewind", { threadId, toEntryId: second.id, restoreFiles: true });
	expect(await readFile(join(workspace, "notes.md"), "utf8")).toBe("first draft\n");
	expect(existsSync(join(workspace, "todo.md"))).toBe(false);
}, 150_000);
