import type { StageKind } from "@hudson/protocol/agents";
import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import * as Schema from "effect/Schema";
import type { InboxDetail } from "../inbox/model.ts";
import { resolveWorkspaceRoute } from "../workspace-views/routes.ts";
import { choiceKey, HUDSON } from "./choices.ts";
import { attachAgentPicker } from "./session.ts";

const decodeThread = Schema.decodeUnknownSync(
	sspMethodTable["agents.thread"].result as Schema.Decoder<SspResult<"agents.thread">>,
);

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

const stageOf = ({ plan }: InboxDetail, kind: StageKind) => {
	const stage = plan?.stages.find((entry) => entry.stage === kind);
	if (!plan || !stage) return undefined;
	return {
		count: stage.count,
		name: stage.name,
		hold: stage.hold,
		current: stage.connection
			? choiceKey(stage.connection)
			: stage.harness === "native"
				? HUDSON
				: null,
		effort: stage.connection?.effort ?? "",
		revision: plan.revision,
		missionId: plan.missionId,
	};
};

// invariant(mission-control-12): opening the picker says what a change reaches. Work that has started keeps its agent.
const reach = ({ team }: InboxDetail, kind: StageKind, count: number) => {
	const role = kind === "review" ? "reviewer" : "builder";
	const started = new Set(
		team
			.filter((member) => member.role === role && member.state !== "waiting")
			.map((member) => member.slot ?? member.threadId),
	).size;
	const left = Math.max(0, count - started);
	if (started === 0) return "";
	return left === 0
		? plural(count, "This one has started and carries on.", "They’ve all started and carry on.")
		: `Changes the ${left} that ${plural(left, "hasn’t", "haven’t")} started.`;
};

export function attachAgents(
	host: Omit<Parameters<typeof attachAgentPicker>[0], "changed"> & {
		readonly changed: () => Promise<void>;
		readonly detail: () => InboxDetail | null;
	},
) {
	const { controller, query, signal } = host;
	let shown: string | null = null;

	const loadThread = async (threadId: string) => {
		const { agent, fixed } = decodeThread(await query("agents.thread", { threadId }));
		if (signal.aborted || shown !== threadId) return;
		controller.updateWorkspace((prev) => ({
			...prev,
			threadAgent: {
				threadId,
				fixed,
				key: agent ? choiceKey(agent) : HUDSON,
				harness: agent?.harness ?? "native",
				name: agent?.name ?? "Hudson",
				effort: agent?.effort ?? "",
			},
		}));
	};
	const picker = attachAgentPicker({
		...host,
		changed: async () => {
			await host.changed();
			if (shown !== null) await loadThread(shown);
		},
	});

	const openStage = (detail: InboxDetail, kind: string) => {
		const stage: StageKind | undefined = kind === "build" || kind === "review" ? kind : undefined;
		const now = stage && stageOf(detail, stage);
		const scope = /^mission:([^/]+)\//u.exec(detail.itemId)?.[1] ?? detail.item?.projectId;
		if (!stage || !now || !scope) return;
		const latest = () => {
			const next = host.detail();
			const plan = (next && stageOf(next, stage)) ?? now;
			return {
				target: {
					kind: "stage" as const,
					scope,
					missionId: plan.missionId,
					stage,
					revision: plan.revision,
				},
				current: plan.current,
				effort: plan.effort,
			};
		};
		return picker.open({
			latest,
			title: stage === "build" ? "Build with" : "Review with",
			note: reach(detail, stage, now.count),
			query: now.hold === "choose" ? now.name : "",
			carriesOver: false,
			anchor: `team-${stage}`,
		});
	};
	const openThread = () => {
		const { threadAgent, threads } = controller.getState().workspace;
		if (threadAgent === null || threadAgent.fixed) return;
		const { effort, key, threadId } = threadAgent;
		return picker.open({
			latest: () => ({ target: { kind: "thread", threadId }, current: key, effort }),
			title: "Talk with",
			note: "",
			query: "",
			carriesOver: (threads[threadId]?.rows.length ?? 0) > 0,
			anchor: "thread",
		});
	};

	const follow = () => {
		const route = resolveWorkspaceRoute(controller.getState().history.current.parsed);
		const threadId = route.kind === "thread" && route.threadId !== "_new_" ? route.threadId : null;
		if (threadId === shown) return;
		shown = threadId;
		picker.close();
		if (threadId !== null) void loadThread(threadId).catch(() => undefined);
	};
	signal.addEventListener("abort", controller.subscribe(follow), { once: true });
	follow();

	return {
		openStage,
		handle: (event: { readonly name: string; readonly value?: string }) =>
			event.name === "thread" ? openThread() : picker.handle(event),
	};
}
