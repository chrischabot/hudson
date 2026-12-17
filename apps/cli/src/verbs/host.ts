import { readHostIdentity } from "@hudson/host/identity";
import type { HostLayout } from "@hudson/host/layout";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { scrubHomePaths } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { usageText } from "../usage.ts";
import { DaemonUnavailable, OwnerRefusal, ownerCall } from "./audit.ts";
import {
	type CliIo,
	emitOutput,
	listLocalThreadIds,
	readJsonStateFile,
	type VerbHandlers,
	writeErrLine,
} from "./support.ts";

const liveStatus = async (layout: HostLayout) => {
	const call = (method: string) => ownerCall(layout, method, {}, 10_000);
	try {
		const host = (await call("host.status")) as {
			readonly suspensions: readonly { readonly reason?: unknown }[];
		};
		const listed = (await ownerCall(layout, "thread.list", { limit: 500 }, 10_000)) as {
			readonly threads: readonly {
				readonly threadId: string;
				readonly kind: string;
				readonly activity: { readonly kind: string };
			}[];
			readonly nextCursor?: string | null;
		};
		const approvals = (await call("interaction.list")) as {
			readonly interactions: readonly { readonly status: string }[];
		};
		const profiles = (await call("inference.profiles.list")) as {
			readonly profiles: readonly { readonly connection: string; readonly planUsage: string }[];
		};
		const daemon = readJsonStateFile<{ readonly pid?: number } | null>(layout.daemonJson, null);
		const reasons = new Set(host.suspensions.map((suspension) => String(suspension.reason)));
		return {
			pid: daemon?.pid ?? null,
			threads: listed.threads.map((thread) => thread.threadId),
			moreThreads: typeof listed.nextCursor === "string",
			running: listed.threads.filter((thread) => thread.activity.kind !== "idle").length,
			accountReady: listed.threads.some((thread) => thread.kind === "chief"),
			signedIn: profiles.profiles.some(
				(profile) => profile.connection === "connected" && profile.planUsage === "enabled",
			),
			approvals: approvals.interactions.filter((item) => item.status === "open").length,
			paused: ["user", "host_paused", "paused", "halted"].some((reason) => reasons.has(reason)),
			accountHalted: reasons.has("account_halted"),
			diskPressure: reasons.has("disk_pressure"),
		};
	} catch (error) {
		if (error instanceof DaemonUnavailable) return undefined;
		throw error;
	}
};

const refreshTools = async (io: CliIo, json: boolean, layout: HostLayout) => {
	try {
		const refreshed = (await ownerCall(layout, "host.env.refresh", {})) as {
			readonly harnesses: readonly {
				readonly harness: string;
				readonly installed: boolean;
				readonly executablePath: string | null;
				readonly reason?: string;
			}[];
		};
		emitOutput(
			io,
			json,
			{ refreshed: true, harnesses: refreshed.harnesses },
			[
				"Looked for coding tools again:",
				...refreshed.harnesses.map(
					(tool) =>
						`  ${tool.harness.padEnd(12)} ${
							tool.installed && tool.executablePath
								? `found at ${scrubHomePaths(tool.executablePath)}`
								: `not found${tool.reason ? ` (${tool.reason})` : ""}`
						}`,
				),
			].join("\n"),
		);
		return processExitCodes.clean;
	} catch (error) {
		if (!(error instanceof DaemonUnavailable || error instanceof OwnerRefusal)) throw error;
		writeErrLine(io, error.message);
		return error instanceof DaemonUnavailable
			? processExitCodes.serviceUnavailable
			: processExitCodes.failed;
	}
};

export const hostVerbs = {
	env: async ({ args, io, json, layout }) => {
		const sub = args.find((a) => !a.startsWith("-"));
		if (sub !== undefined && sub !== "refresh") {
			writeErrLine(io, usageText("env"));
			return processExitCodes.usage;
		}
		if (sub === "refresh") return refreshTools(io, json, layout);
		const payload = {
			refreshed: false,
			home: layout.home,
			hostDb: layout.hostDb,
			daemonSock: layout.daemonSock,
			ownerSock: layout.ownerSock,
			threadsDir: layout.threadsDir,
			releaseChannel: io.env.HUDSON_RELEASE_CHANNEL ?? "stable",
			serviceManager: io.env.HUDSON_SERVICE_MANAGER ?? "auto",
		};
		emitOutput(
			io,
			json,
			payload,
			`HUDSON_HOME=${scrubHomePaths(layout.home)}\nDAEMON_SOCK=${scrubHomePaths(layout.daemonSock)}`,
		);
		return processExitCodes.clean;
	},
	status: async ({ io, version, json, layout }) => {
		const identity = readJsonStateFile<{ readonly hostId?: string } | null>(
			layout.identityJson,
			null,
		);
		const live = await liveStatus(layout);
		const threads = live?.threads ?? listLocalThreadIds(layout.threadsDir);
		const payload = {
			version,
			home: layout.home,
			hostId: identity?.hostId ?? null,
			daemonRunning: live !== undefined,
			daemonPid: live?.pid ?? null,
			threadCount: threads.length,
			threads,
			...(live !== undefined
				? {
						accountReady: live.accountReady,
						signedIn: live.signedIn,
						runningThreads: live.running,
						pendingApprovals: live.approvals,
						paused: live.paused,
						accountHalted: live.accountHalted,
						diskPressure: live.diskPressure,
					}
				: {}),
		};
		const row = (label: string, value: string) => `${label.padEnd(10)} ${value}`;
		emitOutput(
			io,
			json,
			payload,
			[
				`Hudson ${version}`,
				live === undefined
					? row("Daemon", "not running; start it with hudson daemon run")
					: row("Daemon", `running (pid ${live.pid})`),
				...(live === undefined
					? []
					: [
							row(
								"Account",
								live.accountReady ? "set up with its Chief" : "not set up; run hudson init",
							),
							row(
								"Sign-in",
								live.signedIn
									? "ChatGPT subscription signed in"
									: "no ChatGPT subscription; run hudson inference login",
							),
							row(
								"Threads",
								`${threads.length}${live.moreThreads ? "+" : ""}${live.running > 0 ? ` (${live.running} working)` : ""}`,
							),
							row(
								"Approvals",
								live.approvals === 0
									? "none waiting"
									: `${live.approvals} waiting; run hudson approval list`,
							),
							...(live.paused
								? [row("Paused", "all agent work on this host; run hudson resume")]
								: []),
							...(live.accountHalted
								? [row("Halted", "all agent work is stopped for your whole account")]
								: []),
							...(live.diskPressure
								? [row("Disk", "nearly full; Hudson starts no new work until space is freed")]
								: []),
						]),
			].join("\n"),
		);
		return processExitCodes.clean;
	},
	identity: async ({ args, io, json, layout }) => {
		const sub = args.find((a) => !a.startsWith("-")) ?? "show";
		if (sub !== "show" && sub !== "verify") {
			writeErrLine(io, usageText("identity"));
			return processExitCodes.usage;
		}
		const read = await Effect.runPromise(Effect.result(readHostIdentity(layout)));
		if (Result.isFailure(read)) {
			writeErrLine(io, `${read.failure.message}. Hudson cannot verify this host.`);
			return processExitCodes.failed;
		}
		const record = read.success;
		if (record === undefined) {
			const missing =
				"This host has no identity yet; Hudson creates one the first time the daemon starts (hudson daemon run).";
			if (sub === "verify") {
				writeErrLine(io, missing);
				return processExitCodes.failed;
			}
			emitOutput(io, json, { action: sub, exists: false, verified: false }, missing);
			return processExitCodes.clean;
		}
		const payload = {
			action: sub,
			exists: true,
			verified: true,
			hostId: record.hostId,
			principalId: record.principalId,
			keyFingerprint: record.signingKeyThumbprint.slice(0, 16),
		};
		emitOutput(
			io,
			json,
			payload,
			sub === "verify"
				? `Verified: host ${record.hostId} holds the keys its identity names (fingerprint ${payload.keyFingerprint}).`
				: `Host ${record.hostId} (principal ${record.principalId}, fingerprint ${payload.keyFingerprint})`,
		);
		return processExitCodes.clean;
	},
} satisfies VerbHandlers;

const pumpStdin = async (stdin: CliIo["stdin"], sink: Bun.FileSink) => {
	if (stdin instanceof ReadableStream) {
		for await (const chunk of stdin) {
			sink.write(chunk);
			await sink.flush();
		}
	} else if (stdin.length > 0) sink.write(stdin);
	await sink.end();
};

export async function proxyToHost(
	io: CliIo,
	signal: AbortSignal,
	layout: HostLayout,
	host: string,
	tcpPort?: string,
): Promise<number> {
	let route: readonly string[];
	try {
		const answer = await ownerCall(layout, "host.route", { host });
		route = Array.isArray(answer.route) ? answer.route.filter((a) => typeof a === "string") : [];
	} catch (error) {
		if (error instanceof DaemonUnavailable) {
			writeErrLine(io, error.message);
			return processExitCodes.serviceUnavailable;
		}
		if (error instanceof OwnerRefusal) {
			writeErrLine(io, `This host has no exec route to ${host}: ${error.message}`);
			return processExitCodes.incompatible;
		}
		throw error;
	}
	if (route.length === 0) {
		writeErrLine(io, `This host has no exec route to ${host}.`);
		return processExitCodes.incompatible;
	}
	const child = Bun.spawn([...route, ...(tcpPort !== undefined ? ["--tcp", tcpPort] : [])], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: io.env,
		signal,
	});
	const pumping = pumpStdin(io.stdin, child.stdin).catch(() => undefined);
	const forward = async (stream: ReadableStream<Uint8Array>, write: (c: Uint8Array) => void) => {
		for await (const chunk of stream) write(chunk);
	};
	await Promise.all([
		forward(child.stdout, (c) => io.stdout(c)),
		forward(child.stderr, (c) => io.stderr(c)),
	]);
	const code = await child.exited;
	void pumping;
	if (signal.aborted) return processExitCodes.failed;
	return code === 0 ? processExitCodes.clean : processExitCodes.serviceUnavailable;
}
