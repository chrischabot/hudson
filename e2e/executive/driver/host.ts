import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import {
	killProcessGroup,
	terminateProcessGroup,
	trackProcessGroup,
	untrackProcessGroup,
} from "../../process-group.ts";
import { collectPendingReceipts, recordToolReceipts } from "./tool-coverage.ts";
import { recordTrace, submittedRoomThreads } from "./trace.ts";

export async function until<T>(probe: () => Promise<T | undefined>, timeout = 15000): Promise<T> {
	const deadline = performance.now() + timeout;
	while (performance.now() < deadline) {
		const value = await probe();
		if (value !== undefined) return value;
		await Bun.sleep(40);
	}
	throw new Error("Timed out waiting for Hudson process state");
}

async function recordRoomOutcomes(home: string) {
	if (!process.env.HUDSON_EXECUTIVE_TRACE_DIR) return;
	const directory = join(home, "threads");
	for (const thread of submittedRoomThreads) {
		const path = join(directory, thread, "thread.sqlite");
		if (!existsSync(path)) continue;
		const db = new Database(path, { readwrite: true, create: false });
		try {
			db.exec("PRAGMA query_only = ON");
			const rows = db
				.query<
					{
						requestId: string;
						entry: number;
						answer: number;
						payload: string;
						answerPayload: string;
						outcome: string;
					},
					[]
				>(
					`SELECT json_extract(s.payload_json,'$.data.roomRequest') AS requestId,s.placed_entry_id AS entry,a.id AS answer,s.payload_json AS payload,a.payload_json AS answerPayload,json_extract(n.payload_json,'$.outcome') AS outcome
    FROM thread_submissions s JOIN thread_entries a ON a.id=s.settled_answer_entry_id AND a.conversation_id=s.conversation_id
    JOIN thread_entries n ON n.by_task_id=a.by_task_id AND n.conversation_id=a.conversation_id AND n.kind='notice' AND json_extract(n.payload_json,'$.kind')='run_end' AND json_extract(n.payload_json,'$.answerEntryId')=a.id
    WHERE s.status='settled' AND json_extract(s.payload_json,'$.sender.humanVerified')=1 AND json_type(s.payload_json,'$.data.roomRequest')='text'`,
				)
				.all();
			for (const row of rows)
				recordTrace("room.settled", {
					thread,
					subject: `${thread}/${row.entry}`,
					requestId: row.requestId,
					answer: row.answer,
					outcome: row.outcome,
					submissionDigest: new Bun.CryptoHasher("sha256").update(row.payload).digest("hex"),
					digest: new Bun.CryptoHasher("sha256").update(row.answerPayload).digest("hex"),
				});
		} finally {
			db.close();
		}
	}
}

export async function startHost(
	endpoint: string,
	archiveTier: "unqualified" | "30m" | "12h" | "hosted" | "socket" = "unqualified",
	edge?: { origin: string; account: string; binding?: string },
	manageRooms = false,
	runtime: { localWeb?: boolean; runner?: string; agents?: string; relay?: string } = {},
) {
	const home = await mkdtemp(join(tmpdir(), "hh-exec-"));
	type TicketProbe = {
		allowed: boolean;
		mcpUrl?: string;
		mcpToken?: string;
		helperUrl?: string;
		helperToken?: string;
		sandboxPort?: number;
		sandboxToken?: string;
		ticket?: string;
		pid?: number;
		writer?: number;
		threadId?: string;
		runnerInstanceId?: string;
		placementEpoch?: number;
		result?: unknown;
		code?: string;
		message?: string;
	};
	const replies = new Map<string, (result: TicketProbe) => void>();
	const launchedPids = new Set<number>();
	const launch = () => {
		const spawned = Bun.spawn(
			[
				process.execPath,
				new URL("../fixtures/host-process.ts", import.meta.url).pathname,
				home,
				endpoint,
				archiveTier,
				...(edge ? [JSON.stringify(edge)] : []),
			],
			{
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					LANG: "en_US.UTF-8",
					...(manageRooms ? { HUDSON_EXECUTIVE_MANAGE_ROOMS: "1" } : {}),
					...(runtime.localWeb ? { HUDSON_FIXTURE_LOCAL_WEB: "1" } : {}),
					...(runtime.agents ? { HUDSON_FIXTURE_AGENTS: runtime.agents } : {}),
					...(runtime.runner ? { HUDSON_FIXTURE_RUNNER: runtime.runner } : {}),
					...(runtime.relay ? { HUDSON_FIXTURE_REVIEW_RELAY: runtime.relay } : {}),
					HUDSON_EXECUTIVE_TRACE_DIR: process.env.HUDSON_EXECUTIVE_TRACE_DIR,
					...(process.env.HUDSON_BROKER_HEALTH_INTERVAL_MS
						? { HUDSON_BROKER_HEALTH_INTERVAL_MS: process.env.HUDSON_BROKER_HEALTH_INTERVAL_MS }
						: {}),
					...(process.env.HUDSON_BROKER_PROBE_TIMEOUT_MS
						? { HUDSON_BROKER_PROBE_TIMEOUT_MS: process.env.HUDSON_BROKER_PROBE_TIMEOUT_MS }
						: {}),
					...(process.env.HUDSON_BROKER_SYNC_RETRY_MS
						? { HUDSON_BROKER_SYNC_RETRY_MS: process.env.HUDSON_BROKER_SYNC_RETRY_MS }
						: {}),
					...(process.env.HUDSON_CONNECTOR_REFRESH_MS
						? { HUDSON_CONNECTOR_REFRESH_MS: process.env.HUDSON_CONNECTOR_REFRESH_MS }
						: {}),
					...(process.env.HUDSON_BROKER_CONNECT_TIMEOUT_MS
						? { HUDSON_BROKER_CONNECT_TIMEOUT_MS: process.env.HUDSON_BROKER_CONNECT_TIMEOUT_MS }
						: {}),
					...(process.env.HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS
						? {
								HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS:
									process.env.HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS,
							}
						: {}),
				},
				detached: true,
				ipc: (msg: { id?: string; result?: TicketProbe; childPid?: number }) => {
					if (
						typeof msg.childPid === "number" &&
						Number.isSafeInteger(msg.childPid) &&
						msg.childPid > 0
					) {
						launchedPids.add(msg.childPid);
						trackProcessGroup(msg.childPid);
						return;
					}
					if (msg.id !== undefined && msg.result !== undefined) {
						replies.get(msg.id)?.(msg.result);
					}
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		launchedPids.add(spawned.pid);
		trackProcessGroup(spawned.pid);
		return spawned;
	};
	let runnerSkewMs = 0;
	let proc = launch();
	recordTrace("daemon.start", { pid: proc.pid });
	let stderr = new Response(proc.stderr).text();
	const connect = () =>
		until(async () => {
			if (proc.exitCode !== null) throw new Error(await stderr);
			const text = await readFile(join(home, "daemon.json"), "utf8").catch(() => undefined);
			if (!text) return undefined;
			try {
				const record = JSON.parse(text) as {
					ownerSock: string;
					ownerToken: string;
					hostId: string;
				};
				const call = openOwnerSocket(record);
				const identity = await call("host.identity");
				if (identity.hostId === record.hostId) return { record, call };
			} catch {}
			return undefined;
		});
	try {
		let connected = await connect();
		return {
			home,
			hostId: connected.record.hostId,
			call: async (
				method: string,
				params: Record<string, unknown> = {},
				requestId: string = Bun.randomUUIDv7(),
			) => {
				const response = await connected.call(method, params, requestId);
				if (method === "thread.entries" && params.bodies === "full")
					await recordToolReceipts(
						endpoint,
						response.entries,
						params.thread ?? params.threadId,
						connected.call,
					);
				recordTrace("ssp.response", {
					method,
					requestId,
					host: connected.record.hostId,
					thread: params.thread ?? params.threadId,
					project: params.projectId,
					op: params.op,
					seq: response.seq,
					...(method === "move.status" ? { migrations: response.migrations } : {}),
					digest: new Bun.CryptoHasher("sha256").update(JSON.stringify(response)).digest("hex"),
				});
				return response;
			},
			advance: async (advanceMs: number) => {
				const id = crypto.randomUUID();
				const done = Promise.withResolvers<TicketProbe>();
				replies.set(id, done.resolve);
				const timeout = setTimeout(
					() => done.reject(new Error("Host clock acknowledgement timed out")),
					5000,
				);
				try {
					proc.send({ id, advanceMs });
					await done.promise;
				} finally {
					clearTimeout(timeout);
					replies.delete(id);
				}
			},
			brokerTicket: async (
				thread: string,
				workspace = false,
				fence?: { through: number; ticket: string },
			) => {
				const id = Bun.randomUUIDv7(),
					reply = Promise.withResolvers<TicketProbe>();
				replies.set(id, reply.resolve);
				const timer = setTimeout(
					() => reply.reject(new Error("Broker ticket request timed out")),
					5000,
				);
				try {
					proc.send({ thread, id, workspace, ...(fence ? { fence } : {}) });
					return await reply.promise;
				} finally {
					clearTimeout(timer);
					replies.delete(id);
				}
			},
			runnerCall: async (thread: string, method: string, params: Record<string, unknown> = {}) => {
				const id = Bun.randomUUIDv7(),
					reply = Promise.withResolvers<TicketProbe>();
				replies.set(id, reply.resolve);
				const timer = setTimeout(() => reply.reject(new Error("Runner call timed out")), 15000);
				try {
					proc.send({ id, thread, rp: { method, params } });
					return await reply.promise;
				} finally {
					clearTimeout(timer);
					replies.delete(id);
				}
			},
			advanceRunners: async (advanceMs: number) => {
				runnerSkewMs += advanceMs;
				await writeFile(join(home, "runner-clock"), String(runnerSkewMs));
				await Bun.sleep(60);
			},
			pauseAt: (stage: string) => writeFile(join(home, `pause-${stage}`), "", { flag: "wx" }),
			paused: (stage: string) =>
				until(
					async () =>
						(await readFile(join(home, `paused-${stage}`), "utf8").catch(() => undefined)) ||
						undefined,
					25000,
				),
			resume: (stage: string) => writeFile(join(home, `resume-${stage}`), ""),
			armCut: (stage: string) => writeFile(join(home, `arm-${stage}`), "", { flag: "wx" }),
			cut: async (stage: string) => {
				const marker = join(home, `reached-${stage}`);
				const event = await until(async () => {
					const data = await readFile(marker, "utf8").catch(() => undefined);
					return data
						? (JSON.parse(data) as { pid: number; requestId: string; runnerInstanceId?: string })
						: undefined;
				}, 25000);
				if (!event.requestId || !Number.isSafeInteger(event.pid))
					throw new Error("Invalid crash witness");
				process.kill(event.pid, "SIGKILL");
				await unlink(marker);
				let observed: { pid: number; runnerInstanceId: string; signal: string | null } | undefined;
				if (event.pid === proc.pid) {
					await proc.exited;
					if (proc.signalCode !== "SIGKILL") throw new Error("Daemon did not exit by SIGKILL");
				}
				if (event.pid !== proc.pid) {
					if (!event.runnerInstanceId) throw new Error("Missing runner instance in crash witness");
					observed = await until(async () => {
						const log = await readFile(join(home, "child-exits.jsonl"), "utf8").catch(() => "");
						return log
							.split("\n")
							.filter(Boolean)
							.map((line) => JSON.parse(line))
							.find(
								(exit) =>
									exit.pid === event.pid && exit.runnerInstanceId === event.runnerInstanceId,
							);
					});
					if (observed?.signal !== "SIGKILL")
						throw new Error("Supervisor did not observe runner SIGKILL");
				}
				recordTrace("process.kill", { ...event, stage, signal: "SIGKILL" });
				return { ...event, observed, daemon: event.pid === proc.pid };
			},
			crash: async () => {
				proc.kill("SIGKILL");
				await proc.exited;
				recordTrace("daemon.exit", { pid: proc.pid, signal: proc.signalCode });
			},
			restart: async () => {
				if (proc.exitCode === null && proc.signalCode === null)
					throw new Error("Host still running");
				proc = launch();
				stderr = new Response(proc.stderr).text();
				connected = await connect();
			},
			halt: async () => {
				proc.kill("SIGTERM");
				await proc.exited;
			},
			stop: async () => {
				try {
					if (
						proc.exitCode === null &&
						proc.signalCode === null &&
						process.env.HUDSON_AGENT_OBSERVED
					)
						await collectPendingReceipts(endpoint, openOwnerSocket(connected.record, 2000));
				} finally {
					await terminateProcessGroup(proc, 10_000);
					for (const pid of launchedPids) {
						killProcessGroup(pid, "SIGKILL");
						untrackProcessGroup(pid);
					}
					launchedPids.clear();
					try {
						await recordRoomOutcomes(home);
					} finally {
						await rm(home, { recursive: true, force: true });
						await rm(`${home}-work`, { recursive: true, force: true });
					}
				}
			},
		};
	} catch (err) {
		for (const pid of launchedPids) {
			killProcessGroup(pid, "SIGKILL");
			untrackProcessGroup(pid);
		}
		launchedPids.clear();
		await proc.exited.catch(() => {});
		await rm(home, { recursive: true, force: true });
		await rm(`${home}-work`, { recursive: true, force: true });
		throw err;
	}
}
