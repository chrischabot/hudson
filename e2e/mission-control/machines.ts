import { join } from "node:path";
import type { InboxAction, InboxCoverage, InboxItem } from "@hudson/protocol/ssp/inbox";
import { homeOps } from "../executive/driver/executive.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { installFront } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { onDisk } from "./disk.ts";
import { ACCOUNT, PROFILE, PROJECTS } from "./morning.ts";

export type Machine = Awaited<ReturnType<typeof startHost>>;
const { fieldnotes } = PROJECTS;

export const peerOf = async (host: Machine) => ({
	hostId: host.hostId,
	publicKey: (await host.call("host.identity")).signingPublicJwk,
	socketPath: join(host.home, "mission.sock"),
});

export async function startMachines(
	clean: AsyncDisposableStack,
	script?: Parameters<typeof startResponses>[0],
	runtime?: Parameters<typeof startHost>[4],
	studioDisk?: string,
) {
	const model = startResponses(script);
	clean.defer(() => model.endpoint.stop(true));
	const machine = async (name: string) => {
		const host = await startHost(model.endpoint.url.origin, undefined, undefined, false, runtime);
		clean.defer(() => host.stop());
		await host.call("host.settings.set", { settings: { name } });
		return host;
	};
	const laptop = await machine("Laptop");
	const studio = studioDisk
		? await onDisk(studioDisk, () => machine("Studio Mac"))
		: await machine("Studio Mac");
	const connect = async (projectId: string, home: Machine, ops?: string) => {
		for (const [host, other] of [
			[laptop, studio],
			[studio, laptop],
		] as const)
			await host.call("mission.network.configure", {
				projectId,
				profileId: PROFILE,
				homeHostId: home.hostId,
				...(ops ? { ops: { threadId: ops, hostId: home.hostId, epoch: 1 } } : {}),
				peers: [await peerOf(other)],
			});
	};
	await connect(ACCOUNT, laptop);
	await laptop.call("account.op", {
		op: "setup",
		args: {
			accountId: ACCOUNT,
			profileId: PROFILE,
			chiefThreadId: `thr_${"C".padStart(26, "0")}`,
			ownerName: "Robin",
			timezone: "Europe/London",
		},
	});
	await connect(fieldnotes.id, studio, fieldnotes.ops);
	const home = homeOps(studio, fieldnotes.id);
	await home.op("project_init", {
		name: fieldnotes.name,
		goal: "Run Fieldnotes",
		accountId: ACCOUNT,
	});
	await studio.call("thread.create", {
		threadId: fieldnotes.ops,
		projectId: fieldnotes.id,
		role: "ops",
		inferenceProfileId: PROFILE,
	});
	await installFront(studio, fieldnotes.id, fieldnotes.manager);
	const inbox = async (host: Machine, tab = "needs_you") =>
		(await host.call("inbox.list", { tab })) as unknown as {
			readonly items: readonly InboxItem[];
			readonly coverage: InboxCoverage;
		};
	const shows = (host: Machine, itemId: string, tab?: string) =>
		until(async () => (await inbox(host, tab)).items.find((item) => item.itemId === itemId));
	const open = (project: ReturnType<typeof homeOps>) => (id: string, question: string) =>
		project.op("decision_open", {
			decisionId: id,
			foldKey: id,
			question,
			options: ["Yes", "No"],
			authority: "owner",
		});
	const decide = async (host: Machine, itemId: string, option: string) => {
		const { action } = (await host.call("inbox.get", { itemId })) as unknown as {
			readonly action: InboxAction | null;
		};
		if (action?.kind !== "decision") throw new Error(`${itemId} cannot be decided.`);
		return host.call("room.answer", {
			scope: action.scope,
			seat: action.seat,
			thread: action.seat.thread,
			reply: {
				text: option,
				displayed: [{ id: action.card.id, version: action.card.version, digest: action.digest }],
				selectedId: action.card.id,
				optionIndex: action.card.options.indexOf(option),
			},
		});
	};
	return {
		laptop,
		studio,
		model,
		homes: { fieldnotes: home },
		askFieldnotes: open(home),
		askChief: open(homeOps(laptop, ACCOUNT)),
		inbox,
		shows,
		decide,
	};
}
