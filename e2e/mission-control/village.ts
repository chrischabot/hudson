import { encodeUlidAt } from "@hudson/shared/identity";
import { until } from "../executive/driver/host.ts";
import { desk, park, type Turn, tool } from "./asks.ts";
import { type Morning, PROJECTS } from "./morning.ts";

export const RUNS = Array.from({ length: 10 }, (_, run) => ({
	run: run + 1,
	before: run < 5,
	now: run < 8,
	knewCottage: run === 2 || run === 6,
}));
const reached = (build: "before" | "now") => RUNS.filter((run) => run[build]).length;
const recognized = RUNS.filter((run) => run.knewCottage).length;

const STYLE =
	"html,body{margin:0;height:100%;overflow:hidden;background:#c9d6d2;font:15px/1.4 system-ui;color:#20262a}svg{display:block;width:100vw;height:100vh}form{position:fixed;inset:auto 24px 24px;display:flex;gap:14px;align-items:center;padding:10px 16px;border-radius:22px;background:#fffd}input{flex:1}output{min-width:15ch}";
const HILLS =
	'<rect width="1440" height="900" fill="#cddad6"/><path d="M0 430q260-120 520-50t460-40q240-90 460 10v550H0z" fill="#a9bcae"/><path d="M0 560q360-90 720-20t720-30v390H0z" fill="#86a083"/><path id="path" d="M650 900q30-150 60-190t20-70h50q-10 60 30 120t120 140z" fill="#c8b48d"/>';
const BLOCKY =
	'<g id="cottage" aria-label="The cottage" role="img"><path d="M600 460h260v200H600z" fill="#b9a98f"/><path d="M580 460 730 350l150 110z" fill="#7c5a48"/><path id="door" d="M710 570h50v90h-50z" fill="#4b3a2e"/><path id="window" d="M630 510h50v45h-50z" fill="#5d6f78"/></g>';
const LIVED =
	'<g id="cottage" aria-label="The cottage" role="img"><path d="M598 468q130-8 264 2l-4 190H602z" fill="#c4b190"/><path id="roof" aria-label="Uneven roof" d="M572 470q40-60 84-84t70-40q46 14 78 46t84 80q-80-18-158-12t-158 10z" fill="#6d6a58"/><g id="slates" aria-label="New slates" fill="#a3a9a6"><path d="M690 402h26v14h-26zM748 418h26v14h-26zM662 432h24v13h-24z"/></g><path id="moss" aria-label="Moss on the wall" d="M600 628q50-26 104-6v38H602zM764 626q50-20 96 4l-2 30h-94z" fill="#5f7d4c"/><path id="door" aria-label="Door" d="M710 566q25-12 50 0v94h-50z" fill="#4b3a2e"/><g id="window" aria-label="Lit window"><path d="M626 506h60v52h-60z" fill="#f6c560"/><path d="M632 540h30v18h-30zM668 530h12v28h-12z" fill="#7a4b2c"/></g><g id="planks" aria-label="Planks by the porch" fill="#a98256"><path d="m786 660 34-92 8 3-32 90zM802 660l34-88 8 3-32 86z"/></g></g>';

const page = (title: string, body: string, script = "") =>
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>${STYLE}</style></head><body>${body}${script ? `<script>${script}</script>` : ""}</body></html>`;
const scene = (title: string, cottage: string) =>
	page(
		title,
		`<svg viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice">${HILLS}${cottage}</svg>`,
	);
const walk = page(
	"The walk from the gate",
	`<svg viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice"><g id="world">${HILLS}${LIVED}</g></svg><form><label for="t">Moment</label><input id="t" type="range" min="0" max="30" step="0.5" value="0"><output id="far"></output></form>`,
	"const t=document.getElementById('t'),w=document.getElementById('world'),o=document.getElementById('far');const show=()=>{const s=Number(t.value),k=.35+s*.03;w.setAttribute('transform','translate('+(720-730*k)+' '+(520-560*k)+') scale('+k+')');o.value=s+' s, '+Math.round(62-s*2)+' m away'};const seek=()=>{const at=/t=([0-9.]+)/.exec(location.hash);if(at){t.value=at[1];show()}};t.oninput=show;t.onchange=()=>{location.hash='t='+t.value};addEventListener('hashchange',seek);show();seek()",
);

const add = (path: string, body: string) =>
	`*** Add File: ${path}\n${body
		.split("\n")
		.map((line) => `+${line}`)
		.join("\n")}`;

export const FILES = {
	"cottage-before.html": scene("The cottage in September", BLOCKY),
	"cottage-now.html": scene("The cottage from the road", LIVED),
	"walk.html": walk,
	"runs.json": JSON.stringify(RUNS),
} as const;
type File = keyof typeof FILES;

const TEAMS = {
	"Shape the village houses": {
		keepsGoing: true,
		tasks: {
			"Design the healer’s cottage": ["cottage-before.html", "cottage-now.html"],
			"Weather the roofs": [],
			"Light the windows": [],
			"Place the porches": [],
		},
	},
	"Walk the village": {
		keepsGoing: false,
		tasks: {
			"Walk to the square, runs 1 to 10": ["walk.html", "runs.json"],
			"Walk at night": [],
			"Walk in the rain": [],
			"Walk without markers": [],
		},
	},
	"Fit the terrain budget": {
		keepsGoing: true,
		tasks: {
			"Measure the hills": [],
			"Thin the grass": [],
			"Check the far view": [],
			"Count the trees": [],
		},
	},
	"Write the village": {
		keepsGoing: false,
		tasks: {
			"Give each household a habit": [],
			"Name the lanes": [],
			"Write the market day": [],
			"Read every line aloud": [],
		},
	},
} as const satisfies Record<
	string,
	{ readonly keepsGoing: boolean; readonly tasks: Readonly<Record<string, readonly File[]>> }
>;
type Team = keyof typeof TEAMS;

const published = (text: string) => [
	...new Set(
		[...text.matchAll(/\{\\+"digest\\+":\\+"([0-9a-f]{64})\\+",\\+"name/gu)].map(
			(hit) => hit[1] ?? "",
		),
	),
];

const lead =
	({ keepsGoing, tasks }: (typeof TEAMS)[Team]) =>
	({ output, text }: Turn) => {
		const all = Object.entries(tasks);
		const next = all.findIndex((_, index) => output(`hire-${index}`) === undefined);
		if (next >= 0)
			return tool("spawn_agent", `hire-${next}`, {
				message: all[next]?.[0],
				write_paths: all[next]?.[1].length
					? [...(all[next]?.[1] ?? [])]
					: [`${all[next]?.[0].toLowerCase().replace(/[^a-z]+/gu, "-")}.md`],
			});
		if (output("collect") === undefined) return tool("await", "collect", { mode: "all" });
		if (keepsGoing) return output("park") === undefined ? park("park") : "Carrying on.";
		if (output("settle") === undefined)
			return tool("mission_settle", "settle", {
				outcome: "succeeded",
				outcome_summary: "This round is done.",
				metrics_delta: [],
				goal_progress: [],
				risks_and_stalls: [],
				decisions_needed: [],
				strategic_fact_candidates: [],
				artifact_refs: published(text),
			});
		return "Done.";
	};
const work =
	(files: readonly File[]) =>
	({ output }: Turn) => {
		if (files.length > 0 && output("write") === undefined)
			return tool("apply_patch", "write", {
				input: `*** Begin Patch\n${files.map((file) => add(file, FILES[file])).join("\n")}\n*** End Patch`,
			});
		for (const file of files)
			if (output(file) === undefined) return tool("mission_artifact_publish", file, { path: file });
		return "Finished this part.";
	};

type Heard = (turn: Turn) => ReturnType<typeof tool> | string | undefined;

export const studio = ({
	orchestrators = {},
	...parts
}: Omit<Parameters<typeof desk>[0], "missions" | "workers"> & {
	readonly orchestrators?: Partial<Record<Team, Heard>>;
}) =>
	desk({
		...parts,
		missions: Object.fromEntries(
			Object.entries(TEAMS).map(([brief, team]) => {
				const steps = lead(team);
				const heard = orchestrators[brief as Team];
				return [
					brief,
					(turn: Turn) =>
						(turn.output("collect") === undefined ? undefined : heard?.(turn)) ?? steps(turn),
				];
			}),
		),
		workers: Object.fromEntries(
			Object.values(TEAMS).flatMap(({ tasks }) =>
				Object.entries(tasks).map(([task, files]) => [task, work(files)] as const),
			),
		),
	});

export const STUDIO_NAMES = { fieldnotes: "Beyond" } as const;
export const studioScope = PROJECTS.fieldnotes.id;

interface Member {
	readonly threadId: string;
	readonly task: string;
	readonly state: string;
}

export async function openStudio({ homes, host }: Pick<Morning, "homes" | "host">) {
	const { ops } = PROJECTS.fieldnotes;
	const missions = {} as Record<Team, string>;
	for (const brief of Object.keys(TEAMS) as Team[]) {
		const missionId = encodeUlidAt(Date.now());
		missions[brief] = missionId;
		const sent = await homes.fieldnotes.op("mission_dispatch", {
			missionId,
			missionThreadId: `thr_${missionId}`,
			opsThreadId: ops,
			causeKey: missionId,
			brief,
			targetHostId: host.hostId,
			audience: ["owner"],
		});
		if (sent.status !== "applied") throw new Error(`Not started: ${JSON.stringify(sent)}`);
	}
	const files = {} as Record<File, string>;
	const people = new Map<string, string>();
	await until(async () => {
		for (const missionId of Object.values(missions)) {
			const { artifacts, team } = (await host.call("inbox.get", {
				itemId: `mission:${studioScope}/${missionId}`,
			})) as unknown as {
				readonly artifacts: readonly { readonly digest: string; readonly name: File }[];
				readonly team: readonly Member[];
			};
			for (const { digest, name } of artifacts) files[name] = digest;
			for (const { state, task, threadId } of team)
				if (task && state === "finished") people.set(task, threadId);
		}
		return people.size === 16 && Object.keys(files).length === Object.keys(FILES).length
			? true
			: undefined;
	}, 120_000);
	return { missions, files, people };
}

export const COTTAGE = "Buildings / The healer’s cottage";
export const GOAL = "Someone walking past can tell who lives here before they reach the door.";
export function firstBrief({ files, missions, people }: Awaited<ReturnType<typeof openStudio>>) {
	return {
		cottage: {
			place: COTTAGE,
			detail: {
				goal: GOAL,
				limits: ["300 KB for each house", "Nothing smaller than a hand shows from the road"],
				setAside: [
					{ what: "A sign over the door", why: "It tells people instead of letting them notice." },
				],
				mission: missions["Shape the village houses"],
				by: { name: "Mira", thread: people.get("Design the healer’s cottage") },
				pictures: [
					{ digest: files["cottage-now.html"], label: "From the road", kind: "build" },
					{ digest: files["cottage-before.html"], label: "In September", kind: "frame" },
					{ digest: files["walk.html"], label: "The walk from the gate", kind: "walk", at: 12 },
				],
				news: [
					{
						kind: "learned",
						text: "The cottage still looks like every other house.",
						detail: "The repairs only show from close by. The roof is what people see first.",
						doubt: "The runs looked for a marker, so they may not have looked at the house.",
						measure: { now: recognized, of: RUNS.length, label: "knew the cottage", who: "agents" },
						show: {
							digest: files["walk.html"],
							label: "The moment they pass it",
							kind: "walk",
							at: 12,
						},
						sources: [files["runs.json"], `mission:${missions["Walk the village"]}`],
					},
					{
						kind: "idea",
						text: "Let each household’s habits show in how the house was repaired.",
						by: { name: "Oren, the storyteller" },
						doubt: "It could look untidy instead of lived in.",
						sources: [`mission:${missions["Write the village"]}`],
					},
				],
			},
		},
		village: {
			detail: {
				news: [
					{
						kind: "progress",
						text: "The village is easier to find your way around.",
						measure: {
							now: reached("now"),
							of: RUNS.length,
							label: "found the square",
							who: "agents",
							before: { now: reached("before"), of: RUNS.length },
						},
						sources: [files["runs.json"], `mission:${missions["Walk the village"]}`],
					},
					{
						kind: "outside",
						text: "The landscape budget changed, and that may change what people see from the road. Art and terrain are checking it.",
						sources: [`mission:${missions["Fit the terrain budget"]}`],
					},
				],
			},
		},
	};
}
