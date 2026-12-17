import { encodeUlidAt } from "@hudson/shared/identity";
import { until } from "../executive/driver/host.ts";
import type { startResponses } from "../executive/fixtures/responses.ts";
import { type Morning, PROJECTS } from "./morning.ts";

const PAGE = "move-dashboard.html";

type Reply = NonNullable<Parameters<typeof startResponses>[0]>;

const TEAMS = [
	["Design", "12.4k files", "96%"],
	["Finance", "8.1k files", "88%"],
	["Marketing", "9.6k files", "71%"],
] as const;

interface PageState {
	readonly time: string;
	readonly note: string;
	readonly flags?: Readonly<Record<string, string>>;
	readonly plan?: number;
	readonly without?: string;
	readonly picture?: string;
}
export const FIRST: PageState = { time: "2.5", note: "days, done before Thursday" };

const css = `*{box-sizing:border-box}body{margin:0;background:#e9e8eb;color:#191a1d;font:15px/1.4 system-ui,sans-serif;min-height:100vh}
main{max-width:1060px;margin:0 auto;padding:72px 24px;display:grid;grid-template-columns:200px 1fr;gap:26px}
nav{display:grid;gap:8px;align-content:start}nav b{font-size:24px;font-weight:500}
nav button{font:inherit;text-align:left;border:0;border-radius:13px;padding:13px 16px;background:#f0f0f2}nav button[aria-pressed=true]{background:#fff;box-shadow:0 3px 8px #0001}
.big{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}.card{border-radius:20px;padding:20px;min-height:210px;text-align:center;color:#fff;display:flex;flex-direction:column;justify-content:space-between}
.card strong{font-size:54px;font-weight:400;letter-spacing:2px;display:block}.moved{background:linear-gradient(#f5d6b7,#8ddb5c 45%,#26a542)}.time{background:radial-gradient(circle at 50% 60%,#ff6a1a,#ffb765 80%,#c8d0ec)}
.links{background:linear-gradient(#f4f4f6,#fff);color:#191a1d;text-align:left}h2{font-weight:500;font-size:21px;margin:28px 0 12px}
.team{border-radius:20px;background:linear-gradient(#f2f2f4,#fafafa);padding:16px 20px;box-shadow:0 6px 18px #0001}.team h3{display:flex;justify-content:space-between;font-size:13px;font-weight:400;margin:0;color:#777}
.team p{font-size:32px;margin:10px 0 0}.team em{font-style:normal;font-size:12px;border-radius:9px;padding:2px 8px;background:#dff53c;color:#222}
@media(max-width:760px){main{grid-template-columns:1fr;padding:24px 16px}.big{grid-template-columns:1fr}}`;

export const dashboard = ({
	flags = {},
	note,
	picture,
	plan,
	time,
	without,
}: PageState = FIRST): string =>
	[
		"<!doctype html>",
		'<html lang="en"><head><meta charset="utf-8"><title>Move dashboard</title>',
		`<style>${css}</style></head><body><main>`,
		'<nav aria-label="Folders"><b>Move</b>',
		...["All folders", "Design", "Finance", "Marketing", "Sales"].map(
			(name, i) => `<button type="button" aria-pressed="${i === 0}">${name}</button>`,
		),
		'</nav><div><section class="big" aria-label="Overview">',
		'<article class="card moved" id="moved"><h3>Moved</h3><div><strong>86%</strong>On track</div><span></span></article>',
		'<article class="card time" id="time-left"><h3>Time left</h3>',
		`<div><strong>${time}</strong>${note}</div><span></span></article>`,
		'<article class="card links" id="links"><h3>Links being rewritten</h3><div><strong>7–10</strong>min</div><span>Old links open the copy until then.</span></article>',
		'</section><h2 id="teams">Teams</h2><section class="big" aria-label="Teams">',
		...TEAMS.filter(([name]) => name !== without).map(
			([name, files, share]) =>
				`<article class="team" id="${name.toLowerCase()}"><h3>${name}<span>${files}</span></h3><p>${share}${flags[name] ? ` <em>${flags[name]}</em>` : ""}</p></article>`,
		),
		...(picture ? [`<img alt="The new office" src="${picture}">`] : []),
		...(plan ? [`<!-- office plan ${"0".repeat(plan)} -->`] : []),
		"</section></div></main>",
		"<script>for(const b of document.querySelectorAll('nav button'))b.onclick=()=>{for(const o of document.querySelectorAll('nav button'))o.setAttribute('aria-pressed',o===b)}</script>",
		"</body></html>",
	].join("\n");

type Item = { readonly call_id?: string; readonly output?: string };
export interface Result {
	readonly number: number;
	readonly outcome: "applied" | "skipped" | "blocked" | "failed";
	readonly detail: string;
}

const published = (text: string) => [
	...new Set(
		[...text.matchAll(/\{\\+"digest\\+":\\+"([0-9a-f]{64})\\+",\\+"name/gu)].map(
			(hit) => hit[1] ?? "",
		),
	),
];
const patch = (kind: "Add" | "Update", body: string) =>
	`*** Begin Patch\n*** ${kind} File: ${PAGE}\n${body}\n*** End Patch`;
const added = (text: string) =>
	text
		.split("\n")
		.map((line) => `+${line}`)
		.join("\n");
const changed = (before: string, after: string) => {
	const next = after.split("\n");
	return before
		.split("\n")
		.map((line, i) =>
			next[i] === line ? ` ${line}` : `-${line}${next[i] === undefined ? "" : `\n+${next[i]}`}`,
		)
		.join("\n");
};

export function studio(options: {
	readonly revised: PageState;
	readonly results: readonly Result[];
	readonly outcome?: "succeeded" | "partial";
	readonly before?: PageState;
	readonly onBuild?: () => Promise<void>;
	readonly onPublish?: (attempt: number) => void;
	readonly onChange?: () => Promise<void>;
	readonly otherwise?: Reply;
}): { readonly reply: Reply; readonly briefs: string[] } {
	const briefs: string[] = [];
	const reply: Reply = async (request) => {
		const input = (Array.isArray(request.input) ? request.input : []) as readonly Item[];
		const text = JSON.stringify(input);
		const role = String(request.instructions);
		const done = (id: string) => input.some((item) => item.call_id === id && item.output);
		const revising = /Make \d+ changes? to/u.test(text);
		const settle = (changes?: readonly Result[]) => [
			{
				name: "mission_settle",
				id: "settle",
				args: {
					outcome: options.outcome ?? "succeeded",
					outcome_summary: changes ? "The new version is ready." : "The dashboard is built.",
					metrics_delta: [],
					goal_progress: [],
					risks_and_stalls: [],
					decisions_needed: [],
					strategic_fact_candidates: [],
					artifact_refs: published(text),
					...(changes ? { changes } : {}),
				},
			},
		];
		const mine = revising || text.includes("Build the move dashboard");
		if (mine && role.includes("Execute the assigned mission")) {
			const base = /\(([0-9a-f]{64})\)/u.exec(text)?.[1] ?? "";
			if (!done("builder")) {
				if (revising) briefs.push(text);
				return [
					{
						name: "spawn_agent",
						id: "builder",
						args: {
							message: revising ? `Revise ${base}` : "Build the move dashboard.",
							write_paths: [PAGE],
						},
					},
				];
			}
			if (!done("collect")) return [{ name: "await", id: "collect", args: { mode: "all" } }];
			if (!done("settle")) return settle(revising ? options.results : undefined);
			return "Ready.";
		}
		if (text.includes("Build the move dashboard.") && !role.includes("Coordinate missions")) {
			if (!done("write"))
				return [
					{
						name: "apply_patch",
						id: "write",
						args: { input: patch("Add", added(dashboard(options.before))) },
					},
				];
			await options.onBuild?.();
			for (let again = 0; again < 40 && published(text).length === 0; again += 1) {
				const id = again === 0 ? "publish" : `publish-${again}`;
				if (done(id)) continue;
				if (again > 0) await Bun.sleep(1_000);
				options.onPublish?.(again);
				return [{ name: "mission_artifact_publish", id, args: { path: PAGE } }];
			}
			return "The dashboard is ready.";
		}
		const base = /Revise ([0-9a-f]{64})/u.exec(text)?.[1];
		if (base && !role.includes("Coordinate missions")) {
			if (!done("base"))
				return [{ name: "mission_artifact_read", id: "base", args: { digest: base, path: PAGE } }];
			await options.onChange?.();
			if (!done("write"))
				return [
					{
						name: "apply_patch",
						id: "write",
						args: {
							input: patch(
								"Update",
								`@@\n${changed(dashboard(options.before), dashboard(options.revised))}`,
							),
						},
					},
				];
			if (!done("publish"))
				return [{ name: "mission_artifact_publish", id: "publish", args: { path: PAGE } }];
			return "The changes are in.";
		}
		return (await options.otherwise?.(request)) ?? "NO_REPLY";
	};
	return { reply, briefs };
}

export async function buildDashboard(
	{
		host,
		homes,
	}: Pick<Morning, "host"> & {
		readonly homes: Partial<Morning["homes"]>;
	},
	project: keyof typeof PROJECTS = "fieldnotes",
	target = host.hostId,
) {
	const scope = PROJECTS[project].id;
	const missionId = encodeUlidAt(Date.now());
	const home = homes[project];
	if (!home) throw new Error(`${project} has no Home here.`);
	const sent = await home.op("mission_dispatch", {
		missionId,
		missionThreadId: `thr_${missionId}`,
		opsThreadId: PROJECTS[project].ops,
		causeKey: missionId,
		brief: "Build the move dashboard for the team.",
		targetHostId: target,
		audience: ["owner"],
	});
	if (sent.status !== "applied") throw new Error(`Dispatch refused: ${JSON.stringify(sent)}`);
	const digest = await until(async () => {
		const { artifacts, item } = (await host.call("inbox.get", {
			itemId: `mission:${scope}/${missionId}`,
		})) as {
			artifacts: readonly { digest: string }[];
			item: { tab: string } | null;
		};
		return item?.tab === "closed" ? artifacts[0]?.digest : undefined;
	}, 150_000);
	return { source: scope, digest, missionId };
}
