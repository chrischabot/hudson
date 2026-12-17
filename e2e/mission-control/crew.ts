import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeUlidAt } from "@hudson/shared/identity";
import type { startResponses } from "../executive/fixtures/responses.ts";
import type { VendorEvent } from "../harness/driver.ts";
import { type Morning, PROJECTS } from "./morning.ts";

type Reply = NonNullable<Parameters<typeof startResponses>[0]>;
type Item = { readonly call_id?: string; readonly output?: string };
type CrewEvent = VendorEvent & {
	readonly name?: string;
	readonly cwd?: string;
	readonly profile?: string | null;
	readonly model?: string;
	readonly args?: readonly string[];
};

const CLIS = { agy: "antigravity", claude: "claude", codex: "codex" } as const;

export async function installAgents(
	clean: AsyncDisposableStack,
	names: readonly (keyof typeof CLIS)[] = ["agy", "claude", "codex"],
) {
	const root = await mkdtemp(join(tmpdir(), "hh-crew-"));
	clean.defer(() => rm(root, { recursive: true, force: true }));
	const bin = join(root, "bin");
	const state = join(root, "state");
	await Promise.all([mkdir(bin), mkdir(state)]);
	const fake = new URL("../harness/fixtures/fake-vendor.ts", import.meta.url).pathname;
	for (const name of names) {
		const path = join(bin, name);
		await writeFile(
			path,
			`#!/bin/sh\nHH_FAKE_STATE='${state}' exec '${process.execPath}' '${fake}' ${CLIS[name]} "$@"\n`,
		);
		await chmod(path, 0o755);
	}
	const mark = (name: string) => writeFile(join(state, name), "");
	return {
		bin,
		root,
		mark,
		unmark: (name: string) => rm(join(state, name), { force: true }),
		go: () => mark("go"),
		events: async (): Promise<CrewEvent[]> =>
			(await readFile(join(state, "vendor.jsonl"), "utf8").catch(() => ""))
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as CrewEvent),
	};
}

const published = (text: string) => [
	...new Set(
		[...text.matchAll(/\{\\+"digest\\+":\\+"([0-9a-f]{64})\\+",\\+"name/gu)].map(
			(hit) => hit[1] ?? "",
		),
	),
];

const QUESTION = "Should the plan include weekends?";

interface Plan {
	readonly builders: readonly string[];
	readonly reviewers: readonly string[];
	readonly rounds?: number;
	readonly early?: boolean;
	readonly quits?: boolean;
	readonly asked?: { readonly goal: string; readonly team: readonly string[] };
}

export function crew(plan: Plan): {
	readonly reply: Reply;
	readonly seen: string[];
	readonly settled: string[];
} {
	const seen: string[] = [];
	const settled: string[] = [];
	const reply: Reply = async (request) => {
		const input = (Array.isArray(request.input) ? request.input : []) as readonly Item[];
		const text = JSON.stringify(input);
		const output = (id: string) =>
			input.findLast((item) => item.call_id === id && item.output)?.output;
		const role = String(request.instructions);
		if (role.includes("Classify each supplied source"))
			return JSON.stringify({
				findings: [{ index: 0, status: "relevant", topic: "schedule", reference: null }],
			});
		if (plan.asked && role.includes("You manage this project") && text.includes(plan.asked.goal)) {
			const found = output("find");
			if (found === undefined)
				return [
					{
						name: "history_search",
						id: "find",
						args: { threadId: PROJECTS.fieldnotes.manager, query: plan.asked.goal },
					},
				];
			const [hit] = JSON.parse(found) as { owner_submission_ref?: unknown }[];
			for (const [id, team] of [
				["garbled", ["four Gemini builders"]],
				["dispatch", plan.asked.team],
			] as const)
				if (output(id) === undefined)
					return [
						{
							name: "mission_dispatch",
							id,
							args: {
								owner_submission_ref: hit?.owner_submission_ref,
								terms: { brief: plan.asked.goal, audience: ["owner", "manager"], team },
							},
						},
					];
			seen.push(output("garbled") ?? "");
			return "The team is on it.";
		}
		if (role.includes("Execute the assigned mission")) {
			seen.push(text);
			const spawn = (id: string, args: Record<string, unknown>) => ({
				name: "spawn_agent",
				id,
				args,
			});
			const collect = (id: string) => [{ name: "await", id, args: { mode: "all" } }];
			const settle = (id: string, artifact_refs: readonly string[]) => ({
				name: "mission_settle",
				id,
				args: {
					outcome: "succeeded",
					outcome_summary: "The plan is built and checked.",
					metrics_delta: [],
					goal_progress: [],
					risks_and_stalls: [],
					decisions_needed: [],
					strategic_fact_candidates: [],
					artifact_refs,
				},
			});
			if (output("build-0") === undefined)
				return plan.builders.map((message, index) =>
					spawn(`build-${index}`, { message, stage: "build" }),
				);
			if (output("built") === undefined) return collect("built");
			if (text.includes(QUESTION) && output("answer") === undefined)
				return [
					{
						name: "send_input",
						id: "answer",
						args: {
							target: /Worker (thr_\w+) says:/u.exec(text)?.[1] ?? "",
							message: "[answered] Weekdays only.",
						},
					},
				];
			if (plan.quits) return "That will do.";
			const parts = published(text).slice(0, plan.builders.length);
			if (parts.length < plan.builders.length) return "Waiting for the rest.";
			if (plan.early && output("early") === undefined) return [settle("early", parts.slice(0, 1))];
			for (let round = 0; round < (plan.rounds ?? 1); round += 1) {
				if (output(`join-${round}`) === undefined)
					return [
						spawn(`join-${round}`, {
							message: `Combine the parts, version ${round + 1}.`,
							stage: "integrate",
							inputs: parts,
							write_paths: ["plan.txt"],
						}),
					];
				if (output(`joined-${round}`) === undefined) return collect(`joined-${round}`);
				const version = published(text).filter((digest) => !parts.includes(digest))[round] ?? "";
				if (output(`review-${round}-0`) === undefined)
					return plan.reviewers.map((message, index) =>
						spawn(`review-${round}-${index}`, {
							message,
							agent_type: "reviewer",
							stage: "review",
							inputs: [version],
						}),
					);
				if (output(`reviewed-${round}`) === undefined) return collect(`reviewed-${round}`);
			}
			const last = published(text).filter((digest) => !parts.includes(digest));
			if (output("settle") === undefined) return [settle("settle", last.slice(-1))];
			settled.push(output("early") ?? "", output("settle") ?? "");
			return "Done.";
		}
		const version = /Combine the parts, version (\d+)/u.exec(text)?.[1];
		if (version && !role.includes("Coordinate missions")) {
			if (output("write") === undefined)
				return [
					{
						name: "apply_patch",
						id: "write",
						args: {
							input: `*** Begin Patch\n*** Add File: plan.txt\n+The plan, version ${version}\n*** End Patch`,
						},
					},
				];
			if (output("publish") === undefined)
				return [{ name: "mission_artifact_publish", id: "publish", args: { path: "plan.txt" } }];
			return `Combined version ${version}.`;
		}
		return "NO_REPLY";
	};
	return { reply, seen, settled };
}

export async function dispatchTeam(
	{ host, homes }: Morning,
	stages: readonly Record<string, unknown>[],
	extra: Record<string, unknown> = {},
) {
	const missionId = encodeUlidAt(Date.now());
	const { id: scope, ops } = PROJECTS.fieldnotes;
	const sent = await homes.fieldnotes.op("mission_dispatch", {
		missionId,
		missionThreadId: `thr_${missionId}`,
		opsThreadId: ops,
		causeKey: missionId,
		brief: "Plan the office move.",
		targetHostId: host.hostId,
		audience: ["owner"],
		team: { stages, ...extra },
	});
	if (sent.status !== "applied") throw new Error(`Dispatch refused: ${JSON.stringify(sent)}`);
	return { scope, missionId, itemId: `mission:${scope}/${missionId}` };
}
