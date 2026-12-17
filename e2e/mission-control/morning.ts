import type { InboxAction } from "@hudson/protocol/ssp/inbox";
import { homeOps } from "../executive/driver/executive.ts";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

export const ACCOUNT = `acct_${"c".repeat(26)}`;
export const PROFILE = `prof_${"a".repeat(26)}`;
const ulid = (tail: string) => tail.padStart(26, "0");
export const CHIEF = `thr_${ulid("C")}`;
export const PROJECTS = {
	fieldnotes: {
		id: `proj_${ulid("F1")}`,
		name: "Fieldnotes",
		manager: `thr_${ulid("F2")}`,
		ops: `thr_${ulid("F3")}`,
	},
	finance: {
		id: `proj_${ulid("N1")}`,
		name: "Finance move",
		manager: `thr_${ulid("N2")}`,
		ops: `thr_${ulid("N3")}`,
	},
} as const;
export const PERSONAL = `thr_${ulid("P1")}`;

export const asksForDay = (body: Record<string, unknown>) => {
	const input = (body.input ?? []) as { call_id?: string; output?: unknown }[];
	return input.some((item) => item.call_id === "ask-1" && item.output !== undefined)
		? "Thanks, going with that."
		: [
				{
					name: "request_user_input",
					id: "ask-1",
					args: {
						questions: [
							{
								id: "date",
								header: "Date",
								question: "Which day should the preview name?",
								options: [{ label: "Thursday" }, { label: "Friday" }],
							},
						],
					},
				},
			];
};

export type Morning = Awaited<ReturnType<typeof startMorning>>;

export async function startMorning(
	clean: AsyncDisposableStack,
	script?: Parameters<typeof startResponses>[0],
	runtime?: Parameters<typeof startHost>[4],
	names: Partial<Record<keyof typeof PROJECTS, string>> = {},
	edge?: Parameters<typeof startHost>[2],
) {
	const model = startResponses(script);
	clean.defer(() => model.endpoint.stop(true));
	const host = await startHost(model.endpoint.url.origin, undefined, edge, undefined, runtime);
	clean.defer(() => host.stop());
	return { host, model, ...(await furnish(host, names, edge !== undefined)) };
}

export async function furnish(
	host: Pick<Awaited<ReturnType<typeof startHost>>, "call" | "hostId">,
	names: Partial<Record<keyof typeof PROJECTS, string>> = {},
	enrolled = false,
) {
	if (!enrolled) {
		await host.call("mission.network.configure", {
			projectId: ACCOUNT,
			profileId: PROFILE,
			homeHostId: host.hostId,
			peers: [],
		});
		await host.call("account.op", {
			op: "setup",
			args: {
				accountId: ACCOUNT,
				profileId: PROFILE,
				chiefThreadId: CHIEF,
				ownerName: "Robin",
				timezone: "Europe/London",
			},
		});
	}
	const homes = {} as Record<keyof typeof PROJECTS, ReturnType<typeof homeOps>>;
	for (const [key, project] of Object.entries(PROJECTS)) {
		await host.call("mission.network.configure", {
			projectId: project.id,
			profileId: PROFILE,
			homeHostId: host.hostId,
			ops: { threadId: project.ops, hostId: host.hostId, epoch: 1 },
			peers: [],
		});
		const ops = homeOps(host, project.id);
		const name = names[key as keyof typeof PROJECTS] ?? project.name;
		await ops.op("project_init", {
			name,
			goal: `Run ${name}`,
			accountId: ACCOUNT,
		});
		await host.call("thread.create", {
			threadId: project.ops,
			projectId: project.id,
			role: "ops",
			inferenceProfileId: PROFILE,
		});
		await host.call("thread.create", {
			threadId: project.manager,
			projectId: project.id,
			kind: "project",
			role: "project-manager",
			inferenceProfileId: PROFILE,
		});
		const seat = await ops.op("executive_principal_set", {
			role: "manager",
			threadId: project.manager,
			audience: ["owner", "manager"],
			placement: { hostId: host.hostId, epoch: 1 },
		});
		if (seat.status !== "applied") throw new Error(`${name} has no product manager.`);
		homes[key as keyof typeof PROJECTS] = ops;
	}
	const ask = (
		project: keyof typeof PROJECTS,
		decisionId: string,
		question: string,
		options: readonly string[],
		extra: Record<string, unknown> = {},
	) =>
		homes[project].op("decision_open", {
			decisionId,
			foldKey: decisionId,
			question,
			options,
			authority: "owner",
			...extra,
		});
	const decide = async (itemId: string, option: string, requestId: string = Bun.randomUUIDv7()) => {
		const { action } = (await host.call("inbox.get", { itemId })) as unknown as {
			action: InboxAction | null;
		};
		if (action?.kind !== "decision") throw new Error(`${itemId} cannot be decided.`);
		return host.call(
			"room.answer",
			{
				scope: action.scope,
				seat: action.seat,
				thread: action.seat.thread,
				reply: {
					text: option,
					displayed: [{ id: action.card.id, version: action.card.version, digest: action.digest }],
					selectedId: action.card.id,
					optionIndex: action.card.options.indexOf(option),
				},
			},
			requestId,
		);
	};
	return { homes, ask, decide };
}
