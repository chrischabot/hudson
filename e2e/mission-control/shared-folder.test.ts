import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { PERSONAL, PROFILE } from "./morning.ts";

type Item = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };
type Call = { readonly name: string; readonly id: string; readonly args: Record<string, unknown> };

const git = (cwd: string, ...args: string[]) => {
	const done = Bun.spawnSync(["git", "-C", cwd, ...args], { stderr: "pipe" });
	if (done.exitCode !== 0) throw new Error(done.stderr.toString());
	return done.stdout.toString();
};
const tool = (id: string, name: string, args: Record<string, unknown> = {}): Call => ({
	id,
	name: "call_tool",
	args: { name, arguments: args },
});
const patch = (id: string, ...lines: string[]): Call => ({
	id,
	name: "apply_patch",
	args: { input: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") },
});

const HELPERS = {
	dates: [
		"*** Add File: dates.md",
		"+Friday 9 October",
		"*** Update File: plan.md",
		"@@",
		"-Move on Thursday, after lunch",
		"+Move on Friday, after lunch",
	],
	rooms: ["*** Add File: rooms.md", "+Design takes the second floor"],
} as const;
type Helper = keyof typeof HELPERS;
const NAMES = Object.keys(HELPERS) as Helper[];

test("MC24 J60 a team in a folder with a person’s unsaved work keeps every byte of it, tells its own files from it and reports the clash", async () => {
	await using clean = new AsyncDisposableStack();
	const edited = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<void>();
	const { endpoint } = startResponses(async (request) => {
		const input = (request.input ?? []) as Item[];
		const said = JSON.stringify(input.findLast((item) => item.role === "user")?.content ?? "");
		const done = new Map(
			input.flatMap((item) =>
				item.call_id && item.output !== undefined
					? [[item.call_id, JSON.stringify(item.output)] as const]
					: [],
			),
		);
		const next = (...steps: readonly (readonly Call[])[]) =>
			steps
				.find((calls) => calls.some(({ id }) => !done.has(id)))
				?.filter(({ id }) => !done.has(id));
		for (const name of NAMES) {
			if (said.includes(`Assignment for helper ${name}`))
				return next([tool("own", "workspace_handoff")]) ?? "I have my own copy.";
			if (said.includes(`[${name}] go ahead`)) {
				return next([patch("work", ...HELPERS[name])]) ?? `Part ${name} is ready.`;
			}
		}
		if (said.includes("What did the team change?"))
			return (
				next([tool("changed", "workspace_diff", { scope: "last_run" })]) ??
				`Changed: ${done.get("changed")}`
			);
		if (!said.includes("Plan the move")) return "Noted.";
		const waiting = (id: string): Call => ({
			id,
			name: "await",
			args: { targets: NAMES.map((name) => `agent:${name}`), mode: "all", timeout_s: 90 },
		});
		const before = next(
			NAMES.map((name) => ({
				id: `start-${name}`,
				name: "spawn_agent",
				args: {
					task_name: name,
					agent_type: "worker",
					message: "Take your own copy first.",
					write_paths: name === "dates" ? ["dates.md", "plan.md"] : ["rooms.md"],
				},
			})),
			[waiting("copied")],
			NAMES.map((name) => ({
				id: `go-${name}`,
				name: "send_input",
				args: { target: name, message: `[${name}] go ahead` },
			})),
			[waiting("built")],
		);
		if (before) return before;
		ready.resolve();
		await edited.promise;
		return (
			next(
				[patch("add", "*** Add File: dates.md", "+Friday 9 October", ...HELPERS.rooms)],
				[patch("clash", ...HELPERS.dates.slice(2))],
			) ?? `The plan is ready. ${done.get("add")} The clash: ${done.get("clash")}`
		);
	});
	clean.defer(() => endpoint.stop(true));
	clean.defer(() => edited.resolve());
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);
	await host.call("thread.create", {
		threadId: PERSONAL,
		title: "Office move",
		inferenceProfileId: PROFILE,
	});
	await host.call("access.set", { threadId: PERSONAL, setting: { level: "full" } });
	const { thread } = await host.call("thread.get", { threadId: PERSONAL });
	const folder = join((thread as { directory_path: string }).directory_path, "workspace");
	await Bun.$`git init -q --initial-branch=main ${folder}`;
	git(folder, "config", "user.name", "Robin");
	git(folder, "config", "user.email", "robin@example.test");
	const write = (name: string, text: string) => writeFile(join(folder, name), text);
	await write("plan.md", "Move on Thursday\n");
	await write("teams.md", "Everybody\n");
	git(folder, "add", "-A");
	git(folder, "commit", "-q", "-m", "First plan");
	await write("teams.md", "Design first\n");
	git(folder, "add", "teams.md");
	await write("teams.md", "Design first, then Finance\n");
	await write("plan.md", "Move on Thursday, after lunch\n");
	await write("list.md", "Zoë’s list\r\n\tkeep  this");
	const index = () => [git(folder, "rev-parse", "HEAD"), git(folder, "ls-files", "--stage")];
	const staged = index();

	const says = (text: string) =>
		until(async () => {
			const { entries } = (await host.call("thread.entries", {
				thread: PERSONAL,
				conversation: "active",
				bodies: "full",
			})) as { entries: { kind: string; payload: { text?: string } }[] };
			return entries.find(
				({ kind, payload }) => kind === "assistant" && payload.text?.startsWith(text),
			)?.payload.text;
		}, 120_000);
	await host.call("thread.submit", { threadId: PERSONAL, text: "Plan the move with two helpers." });
	await ready.promise;
	for (const made of ["dates.md", "rooms.md"]) expect(existsSync(join(folder, made))).toBe(false);
	await write("plan.md", "Move on Thursday, before ten\n");
	edited.resolve();
	const answer = await says("The plan is ready.");
	expect(answer).toContain("Applied patch (2 file operations).");
	expect(answer).toContain("The clash: ");
	expect(answer).toContain("did not match the file. Nothing was changed.");
	expect(answer).toContain("Move on Thursday, before ten");

	const read = (name: string) => readFile(join(folder, name), "utf8");
	expect(await read("plan.md")).toBe("Move on Thursday, before ten\n");
	expect(await read("teams.md")).toBe("Design first, then Finance\n");
	expect(await read("list.md")).toBe("Zoë’s list\r\n\tkeep  this");
	expect(index()).toEqual(staged);
	expect(await read("dates.md")).toBe("Friday 9 October\n");
	expect(await read("rooms.md")).toBe("Design takes the second floor\n");

	await host.call("thread.submit", { threadId: PERSONAL, text: "What did the team change?" });
	const changed = await says("Changed:");
	for (const made of ["dates.md", "rooms.md"]) expect(changed).toContain(`+++ b/${made}`);
	for (const kept of ["teams.md", "list.md"]) expect(changed).not.toContain(kept);
}, 240_000);
