import { resolve } from "node:path";
import { readUplinkConfig } from "@hudson/host/enrollment";
import { resolveHostLayout } from "@hudson/host/layout";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import type { TrialJournalEntry } from "@hudson/protocol/release";
import { readProcessIdentitySync } from "@hudson/store/fs";
import { scrubHomePaths } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";
import { pingLocalDaemon } from "../daemon-ping.ts";
import { usageText } from "../usage.ts";
import { DaemonUnavailable, OwnerRefusal, ownerCall } from "./audit.ts";
import {
	emitOutput,
	readFlagValue,
	readJsonStateFile,
	type VerbHandlers,
	writeErrLine,
} from "./support.ts";

const liveDaemonPid = (daemonJson: string): boolean => {
	const discovery = readJsonStateFile<{
		readonly pid?: number;
		readonly bootId?: string;
		readonly processStart?: string;
	} | null>(daemonJson, null);
	const pid = discovery?.pid;
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) {
		return false;
	}
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	if (typeof discovery?.bootId !== "string" && typeof discovery?.processStart !== "string") {
		return true;
	}
	try {
		const observed = readProcessIdentitySync(pid);
		if (typeof discovery?.bootId === "string" && observed.bootId !== discovery.bootId) {
			return false;
		}
		if (
			typeof discovery?.processStart === "string" &&
			observed.processStart !== discovery.processStart
		) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
};
export const daemonVerbs = {
	daemon: async ({ args, io, signal, version, json, home }) => {
		const sub = args.find((a) => !a.startsWith("-")) ?? "status";
		const explicitHome = readFlagValue(args, "--home");
		const targetHome = explicitHome !== undefined ? resolve(explicitHome) : home;
		const targetLayout = resolveHostLayout(targetHome);
		if (sub === "status") {
			const discovery = readJsonStateFile<{
				readonly pid?: number;
				readonly version?: string;
				readonly ownerSock?: string;
				readonly ownerToken?: string;
			} | null>(targetLayout.daemonJson, null);
			const running =
				typeof discovery?.ownerSock === "string" &&
				typeof discovery.ownerToken === "string" &&
				(await pingLocalDaemon(discovery.ownerSock, discovery.ownerToken));
			emitOutput(
				io,
				json,
				{
					running,
					home: targetLayout.home,
					...(running ? { pid: discovery?.pid ?? null, version: discovery?.version ?? null } : {}),
					...(discovery !== null && !running ? { stale: true } : {}),
				},
				running
					? `Daemon running (pid=${discovery?.pid ?? "unknown"}, version=${discovery?.version ?? version}).`
					: discovery !== null
						? "Daemon is not running (its discovery record is stale)."
						: "Daemon is not running.",
			);
			return running ? processExitCodes.clean : processExitCodes.serviceUnavailable;
		}
		if (sub === "drain") {
			const reason = readFlagValue(args, "--reason") ?? "cli_drain";
			const toHost = readFlagValue(args, "--to-host");
			try {
				const result = (await ownerCall(
					targetLayout,
					"host.drain",
					{ reason, ...(toHost !== undefined ? { toHost } : {}) },
					20_000,
				)) as Record<string, unknown>;
				emitOutput(
					io,
					json,
					result,
					`Daemon draining (reason=${String(result.reason ?? reason)}, activeRunners=${String(result.activeRunners ?? 0)}).`,
				);
				return processExitCodes.clean;
			} catch (error) {
				if (error instanceof DaemonUnavailable || error instanceof OwnerRefusal) {
					writeErrLine(io, error.message);
					return error instanceof DaemonUnavailable
						? processExitCodes.serviceUnavailable
						: processExitCodes.failed;
				}
				throw error;
			}
		}
		if (sub === "run") {
			const existing = readJsonStateFile<{
				readonly pid?: number;
				readonly ownerSock?: string;
				readonly ownerToken?: string;
			} | null>(targetLayout.daemonJson, null);
			if (
				typeof existing?.ownerSock === "string" &&
				typeof existing.ownerToken === "string" &&
				(await pingLocalDaemon(existing.ownerSock, existing.ownerToken))
			) {
				writeErrLine(
					io,
					`A Hudson daemon is already running for ${scrubHomePaths(targetLayout.home)} (pid ${existing.pid ?? "unknown"}). Check it with hudson status.`,
				);
				return processExitCodes.failed;
			}
			const { startDaemonRuntime } = await import("@hudson/host/daemon");
			const uplink = readUplinkConfig(targetLayout);
			const { releaseSource } = await import("@hudson/host/releases");
			const service = () =>
				readJsonStateFile<{
					readonly channel?: string;
					readonly pending?: TrialJournalEntry | null;
					readonly activeCommit?: TrialJournalEntry | null;
				}>(targetLayout.serviceJson, {});
			const pending = service().pending;
			if (
				pending &&
				(pending.phase === "trial" || pending.phase === "prepared") &&
				pending.toVersion !== version &&
				pending.fromVersion === version &&
				!liveDaemonPid(targetLayout.daemonJson)
			) {
				const { makeServiceStateManager } = await import("@hudson/host/service");
				// invariant(specs/tla/release bootRecovers): the from-release must restore the still-clean pretrial snapshot before it accepts work a later rollback would erase.
				await Effect.runPromise(
					makeServiceStateManager(targetLayout, { activeVersion: version }).rollbackTrial({
						trialId: pending.trialId,
						status: "launcher_interrupted",
						reason: `Hudson ${version} booted while trial ${pending.trialId} was unresolved.`,
						stderrTail: "",
					}),
				);
			}
			const launcher = service();
			const release = releaseSource({
				origin: process.env.HUDSON_UPDATE_ORIGIN,
				keysJson: process.env.HUDSON_UPDATE_PUBLIC_KEYS,
				channel: launcher.channel,
			});
			const trial =
				(launcher.pending?.phase === "trial" || launcher.pending?.phase === "prepared") &&
				launcher.pending.toVersion === version
					? launcher.pending
					: undefined;
			try {
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const lanBind = process.env.HUDSON_LAN_LISTEN?.trim();
							const reviewRelay = process.env.HUDSON_SHARED_REVIEW_RELAY?.trim();
							const rawIceServers = process.env.HUDSON_RTC_ICE_SERVERS;
							const rtcIceServers =
								rawIceServers === undefined
									? undefined
									: rawIceServers.trim() === ""
										? []
										: rawIceServers
												.split(",")
												.map((entry) => entry.trim())
												.filter((entry) => entry.length > 0)
												.map((urls) => ({ urls }));
							const refreshMs = Number(process.env.HUDSON_CONNECTOR_REFRESH_MS);
							const sweepMs = Number(process.env.HUDSON_CHANNEL_SWEEP_MS);
							const executiveConnectors = yield* (yield* Effect.promise(
								() => import("../host-coverage.ts"),
							)).startExecutiveConnectors(
								targetHome,
								uplink?.accountId,
								...(Number.isSafeInteger(refreshMs) && refreshMs > 0 ? [refreshMs] : []),
							);
							const runtime = yield* startDaemonRuntime({
								homePath: targetHome,
								rooms: (yield* Effect.promise(
									() => import("@hudson/web/room-supervisor"),
								)).roomSupervisor(targetHome),
								evaluationContract: async (role, model) =>
									(await import("@hudson/agent/evaluation")).executiveEvaluationContract(
										role,
										model,
									),
								version,
								...(release !== undefined ? { release } : {}),
								...(trial !== undefined ? { trial } : {}),
								executiveConnectors,
								brokerCall: (yield* Effect.promise(() => import("../broker-call.ts")))
									.hostBrokerCall,
								...(reviewRelay
									? {
											sharedReview: {
												relay: reviewRelay,
												invites: process.env.HUDSON_SHARED_REVIEW_INVITES !== "0",
											},
										}
									: {}),
								...(lanBind !== undefined && lanBind.length > 0 ? { lanBind } : {}),
								...(rtcIceServers !== undefined ? { rtcIceServers } : {}),
								channels: {
									...(process.env.HUDSON_APP_ORIGIN
										? { appOrigin: process.env.HUDSON_APP_ORIGIN }
										: {}),
									...(Number.isSafeInteger(sweepMs) && sweepMs > 0
										? { sweepIntervalMs: sweepMs }
										: {}),
								},
								...(uplink !== undefined
									? {
											edgeUplink: {
												controlOrigin: uplink.controlOrigin,
												accountId: uplink.accountId,
												hostPrincipalId: uplink.hostPrincipalId,
												...(uplink.jurisdiction !== undefined
													? { jurisdiction: uplink.jurisdiction }
													: {}),
											},
										}
									: {}),
							});
							emitOutput(
								io,
								json,
								{
									started: true,
									pid: process.pid,
									home: runtime.layout.home,
									version,
									account: uplink?.accountId ?? null,
								},
								`Daemon listening at ${scrubHomePaths(runtime.layout.daemonSock)}.`,
							);
							if (trial !== undefined)
								process.on("SIGUSR1", () => {
									const commit = service().activeCommit;
									if (commit?.trialId === trial.trialId && commit.phase === "committed")
										void Effect.runPromise(
											Effect.ignore(runtime.control.commitTrial(trial.trialId)),
										);
								});
							process.once("SIGUSR2", () => {
								void Effect.runPromise(runtime.shutdown("swap")).finally(() => process.exit(0));
							});
							yield* Effect.callback<void>((resume) => {
								if (signal.aborted) {
									resume(Effect.void);
									return;
								}
								const onAbort = () => resume(Effect.void);
								signal.addEventListener("abort", onAbort, { once: true });
								return Effect.sync(() => signal.removeEventListener("abort", onAbort));
							});
							yield* runtime.shutdown("stop").pipe(Effect.ignore);
						}),
					),
				);
			} catch (error) {
				if (!signal.aborted) throw error;
			}
			return processExitCodes.clean;
		}
		writeErrLine(io, usageText("daemon"));
		return processExitCodes.usage;
	},
} satisfies VerbHandlers;
