import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureHostLayoutSync, type HostLayout } from "@hudson/host/layout";
import {
	activeReleaseSync,
	defaultUnitManager,
	makeServiceStateManager,
	managedBinary,
	releaseManifestSha256Sync,
	type UnitManager,
} from "@hudson/host/service";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { scrubHomePaths } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";
import {
	checkForRelease,
	downloadVerifiedRelease,
	installerReceiptStatus,
	installService,
	readDaemonRecord,
	recoverInterruptedTrial,
	runTrial,
	startDaemon,
	stopDaemon,
	uninstallHudson,
	uninstallService,
	waitForDaemon,
} from "../host-lifecycle.ts";
import { usageText } from "../usage.ts";
import { emitOutput, hasFlag, readFlagValue, type VerbHandlers, writeErrLine } from "./support.ts";

const SERVICE_USAGE = usageText("service");
const UPDATE_USAGE = usageText("update");
const UNINSTALL_USAGE = usageText("uninstall");

const promptLine = async (question: string, signal: AbortSignal) => {
	const { createInterface } = await import("node:readline/promises");
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		return (await rl.question(question, { signal })).trim();
	} catch {
		return "";
	} finally {
		rl.close();
	}
};

const fail = (io: Parameters<VerbHandlers[keyof VerbHandlers] & {}>[0]["io"], error: unknown) => {
	writeErrLine(io, error instanceof Error ? error.message : String(error));
	return processExitCodes.failed;
};

const compiledBinary = (args: readonly string[]) => {
	const explicit = readFlagValue(args, "--binary");
	if (explicit !== undefined) {
		const resolved = existsSync(explicit) ? realpathSync(explicit) : explicit;
		return {
			bytes: new Uint8Array(readFileSync(explicit)),
			ownerRoomsDir: join(dirname(resolved), "owner-rooms"),
		};
	}
	if (!Bun.main.includes("$bunfs"))
		throw new Error("Installing the service needs the compiled hudson binary; pass --binary PATH.");
	const resolved = existsSync(process.execPath) ? realpathSync(process.execPath) : process.execPath;
	return {
		bytes: new Uint8Array(readFileSync(process.execPath)),
		ownerRoomsDir: join(dirname(resolved), "owner-rooms"),
	};
};

const rollbackManifestSha256 = (layout: HostLayout, previousVersion: string): string => {
	const recorded = releaseManifestSha256Sync(layout, previousVersion);
	if (recorded !== undefined) return recorded;
	const binary = managedBinary(layout).release(previousVersion);
	if (!existsSync(binary))
		throw new Error(
			`Hudson ${previousVersion} is no longer installed, so there is nothing to roll back to.`,
		);
	// invariant(specs/tla/release): releases installed before manifest digests were recorded have no verified manifest; the trial journal then records the installed binary's digest so the rollback stays auditable.
	return new Bun.CryptoHasher("sha256").update(readFileSync(binary)).digest("hex");
};

export const serviceVerbs = {
	service: async ({ args, io, version, json, home }) => {
		const sub = args.find((a) => !a.startsWith("-")) ?? "status";
		const manager = (readFlagValue(args, "--manager") ?? defaultUnitManager()) as
			| UnitManager
			| undefined;
		if (
			!["install", "uninstall", "start", "stop", "restart", "status"].includes(sub) ||
			(manager !== "launchd" && manager !== "systemd")
		) {
			writeErrLine(io, SERVICE_USAGE);
			return processExitCodes.usage;
		}
		const { layout } = ensureHostLayoutSync(home);
		const mgr = makeServiceStateManager(layout, { activeVersion: version });
		try {
			if (sub === "install") {
				const { bytes, ownerRoomsDir } = compiledBinary(args);
				const installed = await installService(
					layout,
					version,
					manager,
					readFlagValue(args, "--unit-dir"),
					bytes,
					ownerRoomsDir,
				);
				emitOutput(
					io,
					json,
					{ action: "install", version, ...installed },
					`Installed the ${manager} service for Hudson ${version} (${installed.files.map(scrubHomePaths).join(", ")}).`,
				);
				return processExitCodes.clean;
			}
			if (sub === "uninstall") {
				const removed = await uninstallService(layout, version);
				emitOutput(
					io,
					json,
					{ action: "uninstall", ...removed },
					removed.removed.length > 0
						? `Removed the ${removed.manager} service.`
						: "No Hudson service unit is installed.",
				);
				return processExitCodes.clean;
			}
			const state = await Effect.runPromise(mgr.loadState());
			if (sub === "stop" || sub === "restart") await stopDaemon(layout, "SIGTERM");
			if (sub === "start" || sub === "restart") {
				const expected = activeReleaseSync(layout) ?? version;
				const ready = await waitForDaemon(layout, startDaemon(layout, state), expected, 60_000);
				if (typeof ready === "string") throw new Error(`The daemon did not start: ${ready}.`);
			}
			const daemon = readDaemonRecord(layout);
			emitOutput(
				io,
				json,
				{
					action: sub,
					running: daemon !== undefined,
					pid: daemon?.pid ?? null,
					daemonVersion: daemon?.version ?? null,
					activeVersion: activeReleaseSync(layout) ?? state.activeVersion,
					channel: state.channel,
					serviceManager: state.serviceManager,
					unitPath: state.unitPath,
					installerReceipt: installerReceiptStatus(layout),
				},
				daemon !== undefined
					? `Daemon running (pid ${daemon.pid}, version ${daemon.version}, ${state.serviceManager}).`
					: `Daemon stopped (${state.serviceManager}).`,
			);
			return processExitCodes.clean;
		} catch (error) {
			return fail(io, error);
		}
	},
	update: async ({ args, io, version, json, home }) => {
		const sub = args.find((a) => !a.startsWith("-")) ?? "status";
		const timeout = Number(readFlagValue(args, "--trial-timeout") ?? "60000");
		if (
			!["check", "apply", "rollback", "status"].includes(sub) ||
			!Number.isSafeInteger(timeout) ||
			timeout <= 0
		) {
			writeErrLine(io, UPDATE_USAGE);
			return processExitCodes.usage;
		}
		const { layout } = ensureHostLayoutSync(home);
		const mgr = makeServiceStateManager(layout, { activeVersion: version });
		try {
			const recovered =
				sub === "status" ? undefined : await recoverInterruptedTrial(layout, version, timeout);
			const state = await Effect.runPromise(mgr.loadState());
			const current = activeReleaseSync(layout) ?? state.activeVersion;
			if (sub === "status") {
				emitOutput(
					io,
					json,
					{
						action: "status",
						activeVersion: current,
						previousVersion: state.previousVersion,
						channel: state.channel,
						pending: state.pending,
						lastTrial: state.activeCommit ?? null,
					},
					`Hudson ${current} on ${state.channel}${state.pending ? `; trial ${state.pending.trialId} pending` : ""}.`,
				);
				return processExitCodes.clean;
			}
			if (sub === "rollback") {
				if (state.previousVersion === null)
					throw new Error("There is no previous version to return to.");
				const outcome = await runTrial(
					layout,
					version,
					state.previousVersion,
					rollbackManifestSha256(layout, state.previousVersion),
					timeout,
				);
				emitOutput(
					io,
					json,
					{ action: "rollback", ...outcome },
					`Rollback ${outcome.outcome}: Hudson ${outcome.activeVersion} is active.`,
				);
				return outcome.outcome === "applied" ? processExitCodes.clean : processExitCodes.failed;
			}
			const { RELEASE_TRUST_MISSING, releaseTrust } = await import("@hudson/host/releases");
			const trust = releaseTrust(io.env);
			const origin = readFlagValue(args, "--origin") ?? trust.origin;
			const keysJson = trust.keysJson;
			if (!origin || !keysJson) throw new Error(RELEASE_TRUST_MISSING);
			const channel = readFlagValue(args, "--channel") ?? state.channel;
			const { offered, advisories } = await checkForRelease({
				origin,
				channel,
				keysJson,
				currentVersion: current,
			});
			if (sub === "check" || offered === undefined) {
				emitOutput(
					io,
					json,
					{
						action: sub,
						activeVersion: current,
						channel,
						available: offered?.version ?? null,
						advisories,
						...(recovered ? { recovered } : {}),
					},
					[
						offered
							? `Hudson ${offered.version} is available.`
							: `Hudson ${current} is up to date.`,
						...advisories.map(
							(advisory) =>
								`Advisory: ${advisory.kind} ${advisory.name}${advisory.version ? ` ${advisory.version}` : ""} has a published security advisory.`,
						),
					].join("\n"),
				);
				return processExitCodes.clean;
			}
			const release = await downloadVerifiedRelease(layout, offered, {
				channel,
				keysJson,
				currentVersion: current,
			});
			const outcome = await runTrial(
				layout,
				version,
				release.version,
				release.manifestSha256,
				timeout,
			);
			emitOutput(
				io,
				json,
				{ action: "apply", verifiedKeyId: release.verifiedKeyId, ...outcome },
				outcome.outcome === "applied"
					? `Updated Hudson ${outcome.fromVersion} to ${outcome.toVersion}.`
					: `Hudson ${outcome.toVersion} failed its trial and was rolled back to ${outcome.activeVersion}: ${outcome.reason}`,
			);
			return outcome.outcome === "applied" ? processExitCodes.clean : processExitCodes.failed;
		} catch (error) {
			return fail(io, error);
		}
	},
	uninstall: async ({ args, io, version, json, layout, signal }) => {
		if (args.some((arg) => !["--dry-run", "--purge", "--yes", "--json"].includes(arg))) {
			writeErrLine(io, UNINSTALL_USAGE);
			return processExitCodes.usage;
		}
		const dryRun = hasFlag(args, "--dry-run");
		const purge = hasFlag(args, "--purge");
		const home = scrubHomePaths(layout.home);
		if (!existsSync(layout.home)) {
			emitOutput(
				io,
				json,
				{ action: "uninstall", home: layout.home, removed: false },
				`Nothing to uninstall: ${home} does not exist.`,
			);
			return processExitCodes.clean;
		}
		let confirmed = hasFlag(args, "--yes");
		if (purge && !dryRun && !confirmed) {
			if (!io.isTty || json) {
				writeErrLine(
					io,
					`hudson uninstall --purge deletes ${home} with all your threads, projects and memory. Add --yes to confirm, or preview it with --dry-run.`,
				);
				return processExitCodes.usage;
			}
			const answer = await promptLine(
				`This deletes ${home} with all your threads, projects and memory, and cannot be undone. Type delete to continue: `,
				signal,
			);
			if (answer !== "delete") {
				writeErrLine(io, "Nothing was removed.");
				return processExitCodes.failed;
			}
			confirmed = true;
		}
		try {
			const result = await uninstallHudson(layout, version, {
				dryRun,
				purge,
				confirmLiveThreads: confirmed,
			});
			emitOutput(
				io,
				json,
				{ action: "uninstall", home: layout.home, ...result },
				result.dryRun
					? purge
						? `Uninstall would stop Hudson, remove its service and binaries, and delete ${home} with all your threads.`
						: `Uninstall would stop Hudson and remove its service and binaries; your threads in ${home} would remain.`
					: purge
						? `Uninstalled Hudson and deleted ${home}.`
						: `Uninstalled Hudson; your threads remain in ${home}.`,
			);
			return processExitCodes.clean;
		} catch (error) {
			return fail(io, error);
		}
	},
} satisfies VerbHandlers;
