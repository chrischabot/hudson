import { join } from "node:path";
import { startHost, until } from "./host.ts";
import { recordTrace } from "./trace.ts";

export const projectId = "proj_01J9MANT000000000000000020";
export const frontThreadId = "thr_01J9MANT000000000000000098";
export async function installFront(
	home: Awaited<ReturnType<typeof startHost>>,
	scope: string = projectId,
	thread = frontThreadId,
	expectedGeneration?: number,
) {
	const account = scope.startsWith("acct_");
	const existing = await home.call("thread.get", { threadId: thread }).catch(() => null);
	if (existing && !expectedGeneration) {
		const bound = await home
			.call("project.op", {
				projectId: scope,
				op: "room_bind",
				args: {
					thread,
					host: home.hostId,
					epoch: (existing.thread as { placement_epoch: number }).placement_epoch,
				},
			})
			.catch(() => null);
		if (bound?.status === "applied") return thread;
	}
	if (!existing)
		await home.call("thread.create", {
			threadId: thread,
			...(account
				? { accountId: scope, kind: "chief", role: "chief" }
				: { projectId: scope, kind: "project", role: "project-manager" }),
			inferenceProfileId: profileId,
		});
	const seat = await home.call("project.op", {
		projectId: scope,
		op: "executive_principal_set",
		args: {
			role: account ? "chief" : "manager",
			threadId: thread,
			...(expectedGeneration ? { expectedGeneration } : {}),
			audience: ["owner", account ? "chief" : "manager"],
			placement: { hostId: home.hostId, epoch: 1 },
		},
	});
	if (seat.status !== "applied") throw new Error(`Could not bind frontstage room: ${seat.code}`);
	return thread;
}
export const opsThreadId = "thr_01J9MANT000000000000000020";
export const profileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
export async function startMissionProject(
	clean: AsyncDisposableStack,
	endpoint: string,
	count: number,
	route?: (sourceIndex: number, targetIndex: number, socket: string) => string,
	scope = projectId,
	edge?: Parameters<typeof startHost>[2],
	settings?: Record<string, unknown>,
	manageRooms = false,
) {
	const hosts: Awaited<ReturnType<typeof startHost>>[] = [];
	for (let i = 0; i < count; i++) {
		const host = await startHost(endpoint, "unqualified", edge, manageRooms);
		clean.defer(host.stop);
		hosts.push(host);
	}
	const home = hosts[0];
	if (!home) throw new Error("A project requires a Home");
	const peers = await Promise.all(
		hosts.map(async (peer) => ({
			hostId: peer.hostId,
			publicKey: (await peer.call("host.identity")).signingPublicJwk,
			socketPath: join(peer.home, "mission.sock"),
		})),
	);
	const configure = async (host: typeof home, homeHostId: string) => {
		await host.call("mission.network.configure", {
			projectId: scope,
			profileId,
			homeHostId,
			ops: { threadId: opsThreadId, hostId: home.hostId, epoch: 1 },
			peers: peers
				.filter((peer) => peer.hostId !== host.hostId)
				.map((peer) => ({
					...peer,
					socketPath:
						route?.(hosts.indexOf(host), peers.indexOf(peer), peer.socketPath) ?? peer.socketPath,
				})),
		});
	};
	for (const host of hosts) await configure(host, home.hostId);
	let front = frontThreadId;
	if (scope.startsWith("acct_")) {
		const enrolled = edge?.account === scope;
		const setup = await home.call("account.op", {
			op: "setup",
			args: {
				accountId: scope,
				profileId,
				...(enrolled ? {} : { chiefThreadId: frontThreadId }),
				ownerName: "Owner",
				timezone: "UTC",
			},
		});
		front = String((setup.result as { chiefThreadId: string }).chiefThreadId);
	} else
		await home.call("project.op", {
			projectId: scope,
			op: "project_init",
			args: {
				name: "Mission coordination",
				goal: "Receive a verified briefing",
				...(settings ? { settings } : {}),
			},
		});
	await home.call("thread.create", {
		threadId: opsThreadId,
		role: "ops",
		...(scope.startsWith("acct_") ? { accountId: scope } : { projectId: scope }),
		inferenceProfileId: profileId,
	});
	const dispatch = async (
		missionId: string,
		threadId: string,
		brief: string,
		targetHostId = home.hostId,
	) => {
		const receipt = await home.call("project.op", {
			projectId: scope,
			op: "mission_dispatch",
			args: {
				missionId,
				missionThreadId: threadId,
				opsThreadId,
				causeKey: threadId,
				brief,
				targetHostId,
				audience: ["owner"],
			},
		});
		if (receipt.status !== "applied")
			throw new Error(`Dispatch refused: ${JSON.stringify(receipt)}`);
	};
	const events = () => home.call("project.read", { projectId: scope, view: "events" });
	const briefing = (text: string, timeout?: number) =>
		until(async () => {
			const r = await events();
			return JSON.stringify(r).includes(text) ? r : undefined;
		}, timeout);
	const mission = async (id: string) => {
		const r = await home.call("project.read", { projectId: scope, view: "missions" });
		const rows = r.rows as { id: string; generation: number; revision: number; state: string }[];
		return rows.find((row) => row.id === id);
	};
	return { hosts, home, front, configure, dispatch, briefing, events, mission };
}

export const projectCli = async (
	host: Awaited<ReturnType<typeof startHost>>,
	...args: string[]
) => {
	const proc = Bun.spawn(
		[
			process.execPath,
			new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname,
			"project",
			...args,
			"--json",
		],
		{ env: { PATH: process.env.PATH, HUDSON_HOME: host.home }, stdout: "pipe", stderr: "pipe" },
	);
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	if (code) throw new Error(stderr);
	const result = JSON.parse(stdout);
	if (args[0] === "open" && typeof result.url === "string")
		recordTrace("cli.response", {
			op: "room.open",
			digest: new Bun.CryptoHasher("sha256").update(stdout).digest("hex"),
		});
	return result;
};

type MemberOutcome = {
	childThreadId: string;
	outcome: string;
	summary: string;
	artifact_refs: { name: string; digest: string }[];
};
export function settledMembers(input: unknown): MemberOutcome[] {
	if (!Array.isArray(input)) return [];
	const terminal = new Map<string, MemberOutcome>();
	for (const item of input) {
		const raw =
			item.output ??
			(Array.isArray(item.content)
				? item.content.map((part: { text?: string }) => part.text).join("")
				: item.content);
		if (typeof raw !== "string" || !raw.includes('"outcomes"')) continue;
		let body: unknown;
		try {
			body = JSON.parse(raw);
		} catch {
			continue;
		}
		if (!body || typeof body !== "object" || !("outcomes" in body) || !Array.isArray(body.outcomes))
			continue;
		for (const member of body.outcomes)
			if (typeof member?.outcome === "string" && typeof member.childThreadId === "string")
				terminal.set(member.childThreadId, member);
	}
	return [...terminal.values()];
}
