import { encodeUlidAt } from "@hudson/shared/identity";
import { until } from "../executive/driver/host.ts";
import { type Turn, tool } from "./asks.ts";
import { type Morning, PROJECTS } from "./morning.ts";

const ROWS = [
	["Ada Finch", "ada@old.example", "ada@new.example"],
	["Bo Lind", "bo@example.org"],
	["Cy Marsh", "cy@example.org"],
	["Di Okoro", "di@old.example", "di@new.example"],
	["Eli Park", "eli@example.org"],
	["Fay Quist", "fay@example.org"],
	["Gus Reyes", "gus@example.org"],
	["Hal Stone", "hal@example.org"],
	["Ivy Toms", "ivy@example.org"],
	["Jo Ueda", "jo@example.org"],
] as const;
const CONFLICTS = ROWS.filter((row) => row.length === 3).length;
export const VALID = ROWS.length - CONFLICTS;

type Policy = "both" | "stop" | "hold";
const TITLES: Readonly<Record<Policy, string>> = {
	both: "Keep both",
	stop: "Stop the import",
	hold: "Hold the conflicts",
};

const importPage = (policy: Policy, hidden = false): string =>
	[
		"<!doctype html>",
		`<html lang="en"><head><meta charset="utf-8"><title>${TITLES[policy]}</title>`,
		"<style>body{font:16px/1.5 system-ui;margin:0;padding:40px;color:#1b1c20;background:#f7f7f8}main{max-width:720px;margin:auto}h1{font-weight:550}",
		"table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px}td,th{padding:9px 14px;text-align:left;border-bottom:1px solid #e6e6ea}button{font:inherit;padding:9px 18px;border:0;border-radius:18px;background:#1b1c20;color:#fff}output{display:block;margin:18px 0;font-size:20px}label{display:block;margin:14px 0}</style></head>",
		`<body><main><h1>${TITLES[policy]}</h1><p>Ten people. Two of them already exist with a different address.</p>`,
		'<label>List name <input id="name" value="Customers"></label><button id="go" type="button">Import</button><output id="result" aria-live="polite">Nothing imported yet</output><table id="rows" aria-label="Rows"><tbody></tbody></table></main>',
		`<script>const rows=${JSON.stringify(ROWS)};const policy=${JSON.stringify(policy)};const mask=${hidden};`,
		"const show=(text)=>mask?text.replace(/^[^@]+/,'•••'):text;",
		"document.getElementById('go').onclick=()=>{const body=document.querySelector('tbody');body.textContent='';let imported=0,held=0;const clash=rows.filter(r=>r.length===3);",
		"if(policy==='stop'&&clash.length){document.getElementById('result').value='Stopped. 0 imported, '+clash.length+' to fix';return}",
		"for(const [name,old,next] of rows){const add=(state,value)=>{const tr=document.createElement('tr');for(const cell of [name,show(value),state]){const td=document.createElement('td');td.textContent=cell;tr.append(td)}body.append(tr)};",
		"if(!next){add('Imported',old);imported++}else if(policy==='both'){add('Kept',old);add('Imported',next);imported++}else{add('Held',old);add('Held',next);held++}}",
		"document.getElementById('result').value=policy==='both'?imported+' imported, '+clash.length+' people twice':imported+' imported, '+held+' held, 0 overwritten'}</script></body></html>",
	].join("\n");

const BRIEF = "Build the versions of the import";
const TASK = "Write the import pages.";
const FILES = [
	["keep-both.html", "both"],
	["stop-import.html", "stop"],
	["hold-conflicts.html", "hold"],
	["hold-hidden.html", "hold", true],
] as const;

const add = (path: string, body: string) =>
	`*** Add File: ${path}\n${body
		.split("\n")
		.map((line) => `+${line}`)
		.join("\n")}`;

const published = (text: string) => [
	...new Set(
		[...text.matchAll(/\{\\+"digest\\+":\\+"([0-9a-f]{64})\\+",\\+"name/gu)].map(
			(hit) => hit[1] ?? "",
		),
	),
];

export const publishPages = {
	missions: {
		[BRIEF]: ({ output, text }: Turn) => {
			if (output("builder") === undefined)
				return tool("spawn_agent", "builder", {
					message: TASK,
					write_paths: FILES.map(([path]) => path),
				});
			if (output("collect") === undefined) return tool("await", "collect", { mode: "all" });
			if (output("settle") === undefined)
				return tool("mission_settle", "settle", {
					outcome: "succeeded",
					outcome_summary: "The versions are ready to try.",
					metrics_delta: [],
					goal_progress: [],
					risks_and_stalls: [],
					decisions_needed: [],
					strategic_fact_candidates: [],
					artifact_refs: published(text),
				});
			return "Ready.";
		},
	},
	workers: {
		[TASK]: ({ output }: Turn) => {
			if (output("write") === undefined)
				return tool("apply_patch", "write", {
					input: `*** Begin Patch\n${FILES.map(([path, policy, hidden]) => add(path, importPage(policy, hidden))).join("\n")}\n*** End Patch`,
				});
			for (const [path] of FILES)
				if (output(path) === undefined) return tool("mission_artifact_publish", path, { path });
			return "The pages are ready.";
		},
	},
	run: async ({ homes, host }: Morning, project: keyof typeof PROJECTS) => {
		const { id: scope, ops } = PROJECTS[project];
		const missionId = encodeUlidAt(Date.now());
		await homes[project].op("mission_dispatch", {
			missionId,
			missionThreadId: `thr_${missionId}`,
			opsThreadId: ops,
			causeKey: missionId,
			brief: BRIEF,
			targetHostId: host.hostId,
			audience: ["owner"],
		});
		return until(async () => {
			const { artifacts, item } = (await host.call("inbox.get", {
				itemId: `mission:${scope}/${missionId}`,
			})) as {
				readonly artifacts: readonly { readonly digest: string; readonly name: string }[];
				readonly item: { readonly tab: string } | null;
			};
			return item?.tab === "closed"
				? FILES.map(([path]) => artifacts.find(({ name }) => name === path)?.digest ?? "")
				: undefined;
		}, 60_000);
	},
};
