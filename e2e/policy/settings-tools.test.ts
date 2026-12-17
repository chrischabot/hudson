import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { toolJourney } from "../runner/tool-journey.ts";
import { callTool } from "../runner/tool-session.ts";

type Host = Awaited<ReturnType<typeof startHost>>;

toolJourney(
	"a rule on a discovered tool applies to the real target, can be updated and removed, and is audited under that name",
	async (session) => {
		const reason = "Keep the book list closed.";
		const pattern = "list_files";
		const entry = "books-verified.txt";
		const { outputs } = await session(
			(seen) => {
				const rule_id = /rs_[A-Z0-9]{26}/u.exec(seen[2] ?? "")?.[0];
				return [
					callTool("rules_set", { action: "update", pattern, effect: "deny", reason }),
					callTool("rules_set", { action: "add", pattern, effect: "allow", reason }),
					callTool("rules_set", { action: "add", pattern, effect: "deny", reason }),
					callTool(pattern),
					callTool("rules_set", {
						action: "update",
						pattern,
						effect: "notify",
						rule_id,
						reason: "Tell me when listing files.",
					}),
					callTool(pattern),
					callTool("rules_set", { action: "remove", rule_id, reason: "Remove my book list rule." }),
					callTool(pattern),
				][seen.length];
			},
			{
				text: "Deny file listing, update the rule to notify, then remove it.",
				prepare: async (workspace) => writeFile(join(workspace, entry), "Book list"),
				inspect: async (_, host, threadId) => {
					expect((await host.call("rules.list")).rules).toEqual([]);
					const audit = await until(async () => {
						const { records } = await host.call("audit.query", { thread: threadId, limit: 100 });
						const list = Array.isArray(records)
							? records.filter((r) => r.kind === "action" && r.action?.tool === pattern)
							: [];
						return list.length >= 3 ? list : undefined;
					}, 6000);
					expect(audit.map((r) => r.outcome)).toEqual(["denied_by_rule", "done", "done"]);
				},
			},
		);
		expect(outputs[0]).toContain("rule_id");
		expect(outputs[1]).toMatch(/Invalid arguments|effect/u);
		expect(outputs[2]).toMatch(/Saved rule rs_/u);
		expect(outputs[3]).toContain(reason);
		expect(outputs[3]).not.toContain(entry);
		expect(outputs[4]).toContain("Saved rule");
		expect(outputs[5]).toContain(entry);
		expect(outputs[6]).toContain("Removed rule");
		expect(outputs[7]).toContain(entry);
	},
	60000,
);

toolJourney(
	"thread access validates every field, persists the applied setting, and honors an owner lock",
	async (session) => {
		const reason = "Use a sealed environment.";
		let owner: Host;
		let thread = "";
		const { outputs } = await session(
			async (seen) => {
				if (seen.length === 4) {
					expect(await owner.call("access.get", { threadId: thread })).toMatchObject({
						setting: { level: "sealed" },
					});
					await owner.call("access.set", {
						scope: { kind: "thread", thread },
						selfChange: "fixed",
					});
				}
				return [
					callTool("access_set", { scope: "thread", level: "sealed", reason: "   " }),
					callTool("access_set", { scope: "thread", level: "sealed", reason, roots: ["relative"] }),
					callTool("access_set", { scope: "command", level: "workspace", reason }),
					callTool("access_set", { scope: "thread", level: "sealed", reason }),
					callTool("access_set", {
						scope: "run",
						level: "workspace",
						reason: "Use the workspace for this turn.",
					}),
					callTool("access_set", {
						scope: "thread",
						level: "workspace",
						reason: "Use the workspace in this thread.",
					}),
				][seen.length];
			},
			{
				prepare: async (_, host, id) => {
					owner = host;
					thread = id;
				},
				inspect: async (_, host, threadId) => {
					expect(await host.call("access.get", { threadId })).toMatchObject({
						setting: { level: "sealed" },
						selfChange: "fixed",
					});
				},
			},
		);
		expect(outputs[0]).toMatch(/reason/u);
		expect(outputs[1]).toContain("absolute");
		expect(outputs[2]).toMatch(/Invalid arguments|command/u);
		expect(outputs[3]).toContain("sealed for this thread");
		for (const output of outputs.slice(4)) expect(output).toContain("owner fixed");
	},
	60000,
);

toolJourney(
	"an owner access change takes effect between consecutive commands in one active turn",
	async (session) => {
		const marker = "active-owner-setting";
		let owner: Host;
		let threadId = "";
		let file = "";
		const { outputs } = await session(
			async (seen) => {
				if (seen.length === 1 || seen.length === 2) {
					const level = seen.length === 1 ? "sealed" : "workspace";
					await owner.call("access.set", { threadId, setting: { level } });
					expect(await owner.call("access.get", { threadId })).toMatchObject({
						setting: { level },
					});
				}
				if (seen.length < 3) return { name: "exec_command", args: { cmd: `cat '${file}'` } };
			},
			{
				prepare: async (_, host, id) => {
					owner = host;
					threadId = id;
					file = join(host.home, "note-outside-workspace.txt");
					await writeFile(file, marker);
				},
			},
		);
		expect(outputs[0]).toContain(marker);
		expect(outputs[1]).not.toContain(marker);
		expect(outputs[1]).toMatch(/permitted|denied/iu);
		expect(outputs[2]).toContain(marker);
	},
	60000,
);

test("run access reaches a real workspace command and expires on the next turn", async () => {
	const marker = "book-note-in-home";
	let file = "";
	const observed: string[] = [];
	const second = "Read that same note with the normal thread setting.";
	const { endpoint } = startResponses(
		(request) => {
			if (JSON.stringify(request).includes("Give this conversation a title"))
				return JSON.stringify({ title: "Access" });
			const items = request.input as { call_id?: string; output?: string }[];
			const find = (id: string) =>
				items.findLast((i) => i.call_id === id && typeof i.output === "string")?.output;
			const next = JSON.stringify(items).includes(second);
			const setting = find("restrict");
			if (!next && setting === undefined)
				return [
					{
						...callTool("access_set", {
							scope: "run",
							level: "sealed",
							reason: "Restrict this turn.",
						}),
						id: "restrict",
					},
				];
			const id = next ? "normal" : "limited";
			const read = find(id);
			if (read === undefined) return [{ name: "exec_command", args: { cmd: `cat '${file}'` }, id }];
			observed[next ? 1 : 0] = next ? read : `${setting} ${read}`;
			return "Finished.";
		},
		["gpt-5.2-pro", "gpt-5.2-codex", "gpt-5-mini"],
	);
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = String(
			(
				await host.call("thread.create", {
					kind: "direct",
					title: "Access",
					inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
				})
			).threadId,
		);
		file = join(host.home, "outside-workspace.txt");
		await writeFile(file, marker);
		const turn = async (text: string, index: number) => {
			await host.call("thread.submit", { threadId, text });
			return until(async () => {
				const { entries } = await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
					limit: 100,
				});
				if (!Array.isArray(entries)) return;
				return entries.filter((e) => e.payload?.kind === "run_end").length > index
					? observed[index]
					: undefined;
			}, 30000);
		};
		const limited = await turn("Read the note under sealed access for just this turn.", 0);
		expect(limited).toContain("sealed for this run");
		expect(limited).not.toContain(marker);
		expect(limited).toMatch(/permitted|denied/iu);
		expect(await host.call("access.get", { threadId })).toMatchObject({
			setting: { level: "workspace" },
		});
		expect(await turn(second, 1)).toContain(marker);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 90000);

const expires_at = "2099-01-02T00:00:00Z";
const directive = `Preauthorize action list_files in this thread until ${expires_at}.`;

toolJourney(
	"the owner can grant only the cited action, scope and expiry through a discovered settings tool",
	async (session) => {
		let host: Host;
		let threadId = "";
		let entry_id = "";
		const { outputs } = await session(
			async (seen) => {
				if (!seen.length) {
					const { entries } = await host.call("thread.entries", {
						thread: threadId,
						conversation: "active",
						bodies: "full",
					});
					const user = Array.isArray(entries)
						? entries.find((e) => e.kind === "user" && e.payload?.text === directive)
						: undefined;
					expect(user?.id).toBeNumber();
					entry_id = String(user.id);
				}
				const requested = {
					kind: "action",
					scope: "thread",
					entry_id,
					terms: "list_files",
					expires_at,
				};
				const step = [
					{ ...requested, entry_id: "invalid" },
					{ ...requested, entry_id: String(Number(entry_id) - 1) },
					{ ...requested, terms: "web_fetch" },
					{ ...requested, scope: "account" },
					{ ...requested, expires_at: "2023-01-01T00:00:00Z" },
					{ ...requested, expires_at: undefined },
					requested,
				][seen.length];
				return step ? callTool("preauth_set", step) : undefined;
			},
			{
				text: directive,
				prepare: async (_, owner, id) => {
					host = owner;
					threadId = id;
				},
				inspect: async () => {
					const { preauths } = await host.call("preauth.list");
					expect(preauths).toHaveLength(1);
					expect(preauths).toMatchObject([
						{
							scope: { kind: "thread", thread: threadId },
							kind: "action",
							pattern: "list_files",
							expiresAt: expires_at,
							statement: directive,
							source: { kind: "owner_entry", thread: threadId, entry: entry_id },
						},
					]);
				},
			},
		);
		for (const output of outputs.slice(0, 6))
			expect(output).toMatch(/entry_id|owner|expiry|expires_at|expired/iu);
		expect(outputs[6]).toContain("Recorded the owner's action preauthorisation");
	},
	60000,
);

toolJourney(
	"an unrelated owner message cannot serve as a standing instruction",
	async (session) => {
		let host: Host;
		let thread = "";
		const { outputs } = await session(
			async (seen) => {
				if (seen.length) return;
				const { entries } = await host.call("thread.entries", {
					thread,
					conversation: "active",
					bodies: "full",
				});
				const id = Array.isArray(entries) ? entries.find((e) => e.kind === "user")?.id : undefined;
				expect(id).toBeNumber();
				return callTool("preauth_set", {
					kind: "action",
					scope: "thread",
					entry_id: String(id),
					terms: "list_files",
				});
			},
			{
				text: "Please list_files once. Never preauthorize action list_files in this thread.",
				prepare: async (_, owner, id) => {
					host = owner;
					thread = id;
				},
				inspect: async () => {
					expect((await host.call("preauth.list")).preauths).toEqual([]);
				},
			},
		);
		expect(outputs[0]).toContain("owner");
	},
	60000,
);
