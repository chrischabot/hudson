import { expect, test } from "bun:test";
import { startResponses } from "../executive/fixtures/responses.ts";
import { accountId, createChief, profileId, startChannelHost, until } from "./driver.ts";

const projectId = "proj_01J9CHAN0000000000000000D1";

test("the Chief's morning briefing lists a project from its own Home and shows it paused once the project is paused", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses(() => "Noted.");
	clean.defer(() => model.endpoint.stop(true));
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await createChief(host);
	await host.call("mission.network.configure", {
		projectId,
		profileId,
		homeHostId: host.hostId,
		ops: { threadId: "thr_01J9CHAN0000000000000000D2", hostId: host.hostId, epoch: 1 },
		peers: [],
	});
	const op = async (name: string, args: Record<string, unknown>) =>
		expect(await host.call("project.op", { projectId, op: name, args })).toMatchObject({
			status: "applied",
		});
	const account = async () =>
		(
			(await host.call("project.read", { projectId: accountId, view: "overview" })) as {
				rows: { projects: number; seq: number }[];
			}
		).rows[0] ?? { projects: 0, seq: 0 };
	const briefing = async () =>
		((await host.call("chief.briefing", {})).briefing as { body: string }).body;

	await op("project_init", { name: "Ledger", goal: "Reconcile the quarterly ledger", accountId });
	await until(async () => ((await account()).projects === 1 ? true : undefined), 20_000);
	expect(await briefing()).toContain("- Ledger: active: Reconcile the quarterly ledger");

	const before = (await account()).seq;
	await op("project_pause", {});
	await until(async () => ((await account()).seq > before ? true : undefined), 20_000);
	await host.advance(86_400_000);
	const paused = await briefing();
	expect(paused).toContain("- Ledger: paused: Reconcile the quarterly ledger");
	expect(paused).not.toContain("- Ledger: active:");
}, 90_000);

test("the Chief's morning briefing lists an approval waiting on the owner in one of the account's threads", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses((request) =>
		(request.input as { call_id?: string; output?: string }[]).some(
			(item) => item.call_id === "push-1" && typeof item.output === "string",
		)
			? "Pushed."
			: [{ name: "exec_command", id: "push-1", args: { cmd: "git push --force origin main" } }],
	);
	clean.defer(() => model.endpoint.stop(true));
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await createChief(host);
	const threadId = "thr_01J9CHAN0000000000000000D3";
	await host.call("thread.create", {
		threadId,
		accountId,
		title: "Push",
		inferenceProfileId: profileId,
	});
	await host.call("access.set", { threadId, setting: { level: "full" } });
	await host.call("thread.submit", { threadId, text: "Force push main." });
	const held = await until(async () => {
		const { interactions } = (await host.call("interaction.list", { threadId })) as {
			interactions: { status: string; payload: { kind: string; title: string } }[];
		};
		return interactions.find((i) => i.status === "open" && i.payload.kind === "policy.confirm");
	}, 45_000);

	const body = ((await host.call("chief.briefing", {})).briefing as { body: string }).body;
	expect(body).toContain(`Waiting on you:\n- Approve: ${held.payload.title}`);
}, 90_000);
