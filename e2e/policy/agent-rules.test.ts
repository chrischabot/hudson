import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

type Input = { call_id?: string; output?: string; content?: unknown }[];
type Interaction = { id: string; status: string; payload?: { source?: string; tool?: string } };

const outputOf = (request: Record<string, unknown>, callId: string) =>
	(request.input as Input).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

const mentions = (request: Record<string, unknown>, text: string) =>
	JSON.stringify(request.input).includes(text);

const hudson = async (home: string, ...args: string[]) => {
	const proc = Bun.spawn([process.execPath, MAIN, ...args], {
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, stdout, stderr };
};

const entriesText = async (host: Awaited<ReturnType<typeof startHost>>, threadId: string) =>
	JSON.stringify(
		await host.call("thread.entries", { thread: threadId, conversation: "active", bodies: "full" }),
	);

const openCard = (host: Awaited<ReturnType<typeof startHost>>, threadId: string) =>
	host
		.call("interaction.list", { threadId })
		.then(({ interactions }) =>
			(interactions as Interaction[]).find((interaction) => interaction.status === "open"),
		);

const ruleIds = async (host: Awaited<ReturnType<typeof startHost>>) =>
	((await host.call("rules.list", {})) as { rules: { id: string }[] }).rules.map((rule) => rule.id);

test("an agent saves the owner's rule from an owner-started run, and the rule holds its next command", async () => {
	let marker = "";
	const { endpoint } = startResponses((request) => {
		if (outputOf(request, "rule-1") === undefined)
			return [
				{
					name: "rules_set",
					id: "rule-1",
					args: {
						action: "add",
						pattern: "exec_command",
						effect: "ask",
						reason: "Ask the owner before running any command in this thread.",
					},
				},
			];
		if (outputOf(request, "run-1") === undefined)
			return [{ name: "exec_command", id: "run-1", args: { cmd: `echo ran >> ${marker}` } }];
		return `Done: ${outputOf(request, "run-1")}`;
	});
	const host = await startHost(endpoint.url.origin);
	try {
		marker = join(host.home, "ran.log");
		const threadId = "thr_01J9MANT000000000000000301";
		await host.call("thread.create", { threadId, title: "Rules", inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.submit", {
			threadId,
			text: "From now on ask me before you run any command here, then list the directory.",
		});
		const held = await until(() => openCard(host, threadId), 30000);
		expect(held.payload).toMatchObject({ tool: "exec_command", source: "owner_rule" });
		expect(existsSync(marker)).toBe(false);
		const { rules } = (await host.call("rules.list", {
			scope: { kind: "thread", thread: threadId },
		})) as { rules: { effect: string; match: { tools?: string[] }; source?: unknown }[] };
		expect(rules).toHaveLength(1);
		expect(rules[0]).toMatchObject({ effect: "ask", match: { tools: ["exec_command"] } });
		expect((await hudson(host.home, "approval", "allow", held.id)).code).toBe(0);
		await until(
			async () => ((await entriesText(host, threadId)).includes("Done:") ? true : undefined),
			30000,
		);
		expect(readFileSync(marker, "utf8")).toBe("ran\n");
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 90000);

test("an owner rule scoped to one thread holds that thread's command and leaves another thread alone", async () => {
	const { endpoint } = startResponses((request) =>
		outputOf(request, "probe-1") === undefined
			? [{ name: "exec_command", id: "probe-1", args: { cmd: "echo probe" } }]
			: `Probe: ${outputOf(request, "probe-1")}`,
	);
	const host = await startHost(endpoint.url.origin);
	try {
		const guarded = "thr_01J9MANT000000000000000302";
		const free = "thr_01J9MANT000000000000000303";
		for (const threadId of [guarded, free]) {
			await host.call("thread.create", { threadId, title: threadId, inferenceProfileId: PROFILE });
			await host.call("access.set", { threadId, setting: { level: "full" } });
		}
		await host.call("rules.set", {
			rule: {
				id: "rs_01J9MANT000000000000000302",
				statement: "Ask before commands in the guarded thread.",
				scope: { kind: "thread", thread: guarded },
				match: { tools: ["exec_command"] },
				effect: "ask",
				createdAt: new Date().toISOString(),
			},
		});
		await host.call("thread.submit", { threadId: guarded, text: "Run the probe." });
		await host.call("thread.submit", { threadId: free, text: "Run the probe." });
		const held = await until(() => openCard(host, guarded), 30000);
		expect(held.payload).toMatchObject({ tool: "exec_command", source: "owner_rule" });
		const freeText = await until(async () => {
			const text = await entriesText(host, free);
			return text.includes("Probe:") ? text : undefined;
		}, 30000);
		expect(freeText).toContain("probe");
		expect(await openCard(host, free)).toBeUndefined();
		expect(await entriesText(host, guarded)).not.toContain("Probe:");
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 90000);

test("after a stop the owner undoes the rule the agent saved, and the agent removes it", async () => {
	let marker = "";
	let savedRule = "";
	const { endpoint } = startResponses((request) => {
		if (mentions(request, "undo the stopped action")) {
			if (outputOf(request, "undo-1") === undefined)
				return [
					{
						name: "rules_set",
						id: "undo-1",
						args: { action: "remove", rule_id: savedRule, reason: "The owner asked to undo." },
					},
				];
			return "Undone.";
		}
		const saved = outputOf(request, "save-1");
		if (saved === undefined)
			return [
				{
					name: "rules_set",
					id: "save-1",
					args: {
						action: "add",
						pattern: "web_fetch",
						effect: "deny",
						reason: "Never fetch web pages in this thread.",
					},
				},
			];
		savedRule = /rs_[0-9A-HJKMNP-TV-Z]{26}/u.exec(saved)?.[0] ?? "";
		if (outputOf(request, "long-1") === undefined)
			return [
				{
					name: "exec_command",
					id: "long-1",
					args: { cmd: `echo started >> ${marker}; sleep 8`, yield_time_ms: 30000 },
				},
			];
		return "Finished.";
	});
	const host = await startHost(endpoint.url.origin);
	try {
		marker = join(host.home, "long.log");
		const threadId = "thr_01J9MANT000000000000000304";
		await host.call("thread.create", { threadId, title: "Undo", inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.submit", {
			threadId,
			text: "Never fetch web pages here, then run the long job.",
		});
		await until(async () => (existsSync(marker) ? true : undefined), 30000);
		expect(savedRule).toMatch(/^rs_/u);
		expect(await ruleIds(host)).toContain(savedRule);
		const stopped = await hudson(host.home, "stop", threadId, "--json");
		expect(stopped.code).toBe(0);
		const receipt = JSON.parse(stopped.stdout) as {
			runId: string;
			effects: { tool: string; outcome: string; undo?: { recordId: string } }[];
		};
		const effect = receipt.effects.find((row) => row.tool === "rules_set");
		expect(structuredClone(effect)).toMatchObject({
			outcome: "done",
			undo: { recordId: expect.any(String) },
		});
		await host.call("control.undo", {
			threadId,
			runId: receipt.runId,
			recordId: effect?.undo?.recordId,
		});
		await until(async () => ((await ruleIds(host)).includes(savedRule) ? undefined : true), 30000);
		await until(
			async () => ((await entriesText(host, threadId)).includes("Undone.") ? true : undefined),
			30000,
		);
		const { records } = JSON.parse(
			(await hudson(host.home, "audit", "--thread", threadId, "--json")).stdout,
		) as { records: { kind: string; action?: { tool: string } }[] };
		expect(
			records.filter((record) => record.action?.tool === "rules_set").map((record) => record.kind),
		).toEqual(["action", "action"]);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);
