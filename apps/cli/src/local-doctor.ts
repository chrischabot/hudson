import { existsSync, constants as fsConstants, lstatSync, readFileSync } from "node:fs";
import {
	access,
	lstat,
	mkdir,
	mkdtemp,
	open,
	opendir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type HostLayout, resolveHostLayout } from "@hudson/host/layout";
import { settleDefaultProvidersFromEnv } from "@hudson/inference/provider-settlement";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { ThreadId } from "@hudson/protocol/ids";
import type { OnboardDoctorResult, OnboardDoctorStepRow } from "@hudson/protocol/ssp/onboarding";
import { tryFlock } from "@hudson/store/lock";
import {
	CANONICAL_DOCTOR_CATEGORIES,
	type DoctorCategory,
	type DoctorReport,
	type DoctorRow,
} from "@hudson/telemetry/doctor";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { resolveCliVersion } from "./arguments.ts";
import { pingLocalDaemon } from "./daemon-ping.ts";

const isThreadId = Schema.is(ThreadId);

interface LocalDoctorOptions {
	readonly buildId?: string;
	readonly environment?: NodeJS.ProcessEnv;
	readonly resourcesDir?: string;
	readonly output?: (line: string) => void;
	readonly error?: (line: string) => void;
	readonly checkPidAlive?: (pid: number) => boolean;
	readonly signal?: AbortSignal;
}

interface PackagedToolboxResolution {
	readonly resourcesDir: string;
	readonly ambientPathIgnored: true;
	readonly observedEnvPath: string;
	readonly rgPath: string;
	readonly hudsonBrowsePath: string;
	readonly mv3ManifestPath: string;
	readonly quickjsWasmPath: string;
	readonly photonWasmPath: string;
	readonly askpassPath: string;
}

export function resolveHudsonHomeFromEnv(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.HUDSON_HOME?.trim();
	if (explicit) return resolve(explicit);
	const home = env.HOME?.trim() || homedir();
	return resolve(home, ".hudson");
}

export function resolvePackagedToolboxPaths(options: {
	readonly resourcesDir: string;
	readonly env?: NodeJS.ProcessEnv;
}): PackagedToolboxResolution {
	const resourcesDir = resolve(options.resourcesDir);
	const observedEnvPath = options.env?.PATH ?? "";
	const isDarwin = process.platform === "darwin";
	return {
		resourcesDir,
		ambientPathIgnored: true,
		observedEnvPath,
		rgPath: join(resourcesDir, "bin", "rg"),
		hudsonBrowsePath: join(resourcesDir, "bin", "hudson-browse"),
		mv3ManifestPath: join(resourcesDir, "extensions", "hudson-mv3", "manifest.json"),
		quickjsWasmPath: join(resourcesDir, "wasm", "quickjs.wasm"),
		photonWasmPath: join(resourcesDir, "wasm", "photon.wasm"),
		askpassPath: isDarwin
			? join(resourcesDir, "host", "Hudson Host.app", "Contents", "MacOS", "hudson-askpass")
			: join(resourcesDir, "host", "hudson-askpass"),
	};
}

function defaultIsPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error !== null && typeof error === "object" && "code" in error && error.code === "EPERM";
	}
}

async function isExecutableFile(path: string): Promise<boolean> {
	try {
		const info = await stat(path);
		if (!info.isFile()) return false;
		await access(path, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function sameDaemonSocket(discovered: string, expected: string) {
	try {
		const [actual, local] = await Promise.all([
			lstat(discovered, { bigint: true }),
			lstat(expected, { bigint: true }),
		]);
		return (
			actual.isSocket() && local.isSocket() && actual.dev === local.dev && actual.ino === local.ino
		);
	} catch {
		return false;
	}
}

async function doctorDaemonChecks(
	layout: HostLayout,
	buildId: string,
	checkPidAlive: (pid: number) => boolean,
	signal: AbortSignal,
): Promise<readonly DoctorRow[]> {
	signal.throwIfAborted();
	const rows: DoctorRow[] = [];

	rows.push({
		code: "daemon.build",
		status: "ok",
		detail: `Hudson CLI build ${buildId} inspected.`,
	});

	if (!existsSync(layout.home)) {
		rows.push({
			code: "daemon.reachable",
			status: "warn",
			detail: `Hudson home ${layout.home} does not exist yet.`,
			command: "hudson daemon run",
		});
		return rows;
	}

	if (!existsSync(layout.daemonJson)) {
		rows.push({
			code: "daemon.reachable",
			status: "warn",
			detail: "No active daemon discovery file (daemon.json) was found.",
			command: "hudson daemon status",
		});
		return rows;
	}

	try {
		const raw = JSON.parse(readFileSync(layout.daemonJson, "utf8")) as {
			readonly pid?: unknown;
			readonly version?: unknown;
			readonly daemonSock?: unknown;
			readonly token?: unknown;
		};
		const pid = typeof raw.pid === "number" ? raw.pid : -1;
		const alive = checkPidAlive(pid);
		if (
			alive &&
			typeof raw.daemonSock === "string" &&
			(await sameDaemonSocket(raw.daemonSock, layout.daemonSock)) &&
			typeof raw.token === "string" &&
			(await pingLocalDaemon(layout.daemonSock, raw.token))
		) {
			const toolsSock = join(layout.home, "tools.sock");
			if (existsSync(toolsSock)) {
				const homeMode = (await lstat(layout.home)).mode & 0o7777;
				const sockMode = (await lstat(toolsSock)).mode & 0o7777;
				if (homeMode !== 0o700 || sockMode !== 0o600) {
					rows.push({
						code: "daemon.reachable",
						status: "fail",
						detail: `Daemon tools socket permissions are unsafe (home 0${homeMode.toString(8)}, tools.sock 0${sockMode.toString(8)}; expected 0700 and 0600).`,
						command: "hudson service restart",
					});
					return rows;
				}
			}
			rows.push({
				code: "daemon.reachable",
				status: "ok",
				detail: `Daemon process PID ${pid} answered an authenticated SSP ping (version ${typeof raw.version === "string" ? raw.version : "unknown"}).`,
			});
		} else {
			rows.push({
				code: "daemon.reachable",
				status: "warn",
				detail: `Discovery file records PID ${pid} which did not answer an authenticated SSP ping.`,
				command: "hudson service status",
			});
		}
	} catch {
		rows.push({
			code: "daemon.reachable",
			status: "fail",
			detail: "Daemon discovery file daemon.json is unreadable or malformed JSON.",
			command: "hudson service status",
		});
	}

	return rows;
}

async function doctorLocksChecks(
	layout: HostLayout,
	checkPidAlive: (pid: number) => boolean,
	signal: AbortSignal,
): Promise<readonly DoctorRow[]> {
	signal.throwIfAborted();
	const rows: DoctorRow[] = [];
	let checked = 0;
	let stale = 0;
	let unreadable = 0;

	if (existsSync(layout.daemonLock)) {
		try {
			const handle = await open(layout.daemonLock, fsConstants.O_RDONLY);
			try {
				const acquired = tryFlock(handle.fd, "exclusive", layout.daemonLock);
				if (!acquired) {
					checked += 1;
					const hasDiscovery = existsSync(layout.daemonJson);
					if (!hasDiscovery) {
						stale += 1;
						rows.push({
							code: "locks.daemon",
							status: "warn",
							detail: "The daemon lock is held without a matching daemon.json discovery record.",
							command: "hudson service status",
						});
					}
				}
			} finally {
				await handle.close();
			}
		} catch {
			unreadable += 1;
		}
	}

	if (existsSync(layout.threadsDir)) {
		try {
			const dir = await opendir(layout.threadsDir);
			for await (const entry of dir) {
				signal.throwIfAborted();
				if (!entry.isDirectory() || !isThreadId(entry.name)) continue;
				const lockPath = join(layout.threadsDir, entry.name, "thread.lock");
				if (!existsSync(lockPath)) continue;
				try {
					const handle = await open(lockPath, fsConstants.O_RDONLY);
					try {
						const acquired = tryFlock(handle.fd, "exclusive", lockPath);
						if (acquired) continue;
						checked += 1;
						const buf = Buffer.alloc(8192);
						const read = await handle.read(buf, 0, buf.length, 0);
						const text = buf.toString("utf8", 0, read.bytesRead).trim();
						if (text.length === 0) {
							unreadable += 1;
							continue;
						}
						const parsed = JSON.parse(text) as { readonly pid?: unknown };
						const pid = typeof parsed.pid === "number" ? parsed.pid : -1;
						if (!checkPidAlive(pid)) {
							stale += 1;
							rows.push({
								code: "locks.thread",
								status: "warn",
								detail: `Thread lock for ${entry.name} is held by non-live PID ${pid}.`,
							});
						}
					} finally {
						await handle.close();
					}
				} catch {
					unreadable += 1;
				}
			}
		} catch {
			unreadable += 1;
		}
	}

	rows.push({
		code: "locks.owner",
		status: stale > 0 ? "warn" : unreadable > 0 ? "unknown" : "ok",
		detail: `${checked} held locks inspected, ${stale} stale, ${unreadable} unreadable.`,
	});

	return rows;
}

function serviceEnabledRow(manager: unknown, unitPath: unknown): DoctorRow {
	if (manager === "container")
		return {
			code: "service.enabled",
			status: "ok",
			detail: "The container supervisor restarts Hudson.",
		};
	if ((manager !== "launchd" && manager !== "systemd") || typeof unitPath !== "string")
		return {
			code: "service.enabled",
			status: "warn",
			detail:
				typeof manager === "string"
					? `Hudson runs as a ${manager} daemon, so nothing starts it again after a restart or log-out.`
					: "No service manager supervises Hudson, so nothing starts it again after a restart or log-out.",
			command: "hudson service install",
		};
	if (!existsSync(unitPath))
		return {
			code: "service.enabled",
			status: "fail",
			detail: `The ${manager} unit ${unitPath} recorded at install is missing.`,
			command: "hudson service install",
		};
	const enabled =
		manager === "launchd"
			? /<key>RunAtLoad<\/key>\s*<true\/>/u.test(readFileSync(unitPath, "utf8"))
			: existsSync(join(dirname(unitPath), "default.target.wants", basename(unitPath)));
	return enabled
		? {
				code: "service.enabled",
				status: "ok",
				detail: `${manager} starts Hudson at ${manager === "launchd" ? "log-in" : "user session start"} from ${unitPath}.`,
			}
		: {
				code: "service.enabled",
				status: "warn",
				detail: `The ${manager} unit ${unitPath} is installed but disabled, so Hudson will not start after a restart.`,
				command: "hudson service install",
			};
}

function doctorServiceRows(layout: HostLayout): readonly DoctorRow[] {
	if (!existsSync(layout.serviceJson)) {
		return [
			{
				code: "service.installed",
				status: "unknown",
				detail: "Hudson is not installed as a supervised service on this machine.",
				command: "hudson service install",
			},
			serviceEnabledRow(undefined, undefined),
			{
				code: "service.platform",
				status: "unknown",
				detail: "No service manager is recorded because Hudson is not installed as a service.",
				command: "hudson service install",
			},
		];
	}
	try {
		const svc = JSON.parse(readFileSync(layout.serviceJson, "utf8")) as {
			readonly activeVersion?: unknown;
			readonly channel?: unknown;
			readonly serviceManager?: unknown;
			readonly unitPath?: unknown;
		};
		return [
			{
				code: "service.installed",
				status: "ok",
				detail: `Service state present (version ${typeof svc.activeVersion === "string" ? svc.activeVersion : "unknown"}, channel ${typeof svc.channel === "string" ? svc.channel : "stable"}).`,
			},
			serviceEnabledRow(svc.serviceManager, svc.unitPath),
			...(typeof svc.serviceManager === "string"
				? [
						{
							code: "service.platform",
							status: "ok" as const,
							detail: `Supervised by ${svc.serviceManager}.`,
						},
					]
				: []),
		];
	} catch {
		return [
			{ code: "service.installed", status: "warn", detail: "service.json could not be parsed." },
		];
	}
}

async function doctorToolboxChecks(
	resourcesDir: string | undefined,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<readonly DoctorRow[]> {
	signal.throwIfAborted();
	const rows: DoctorRow[] = [];

	if (resourcesDir !== undefined && resourcesDir.trim().length > 0) {
		const resolved = resolvePackagedToolboxPaths({ resourcesDir, env });

		const execChecks: readonly [string, string, string][] = [
			["toolbox.rg", "Vendored ripgrep (rg)", resolved.rgPath],
			["toolbox.hudson_browse", "Vendored hudson-browse", resolved.hudsonBrowsePath],
			["toolbox.askpass", "Vendored hudson-askpass", resolved.askpassPath],
		];

		for (const [code, label, filePath] of execChecks) {
			const ok = await isExecutableFile(filePath);
			rows.push({
				code,
				status: ok ? "ok" : "fail",
				detail: ok
					? `${label} verified at ${filePath} (ambient PATH ignored).`
					: `${label} missing or not executable at ${filePath}.`,
			});
		}

		const assetChecks: readonly [string, string, string][] = [
			["toolbox.mv3_manifest", "MV3 extension manifest", resolved.mv3ManifestPath],
			["toolbox.quickjs_wasi", "QuickJS WASI module", resolved.quickjsWasmPath],
			["toolbox.photon", "Photon image module", resolved.photonWasmPath],
		];

		for (const [code, label, filePath] of assetChecks) {
			let ok = false;
			try {
				if (filePath.endsWith(".wasm")) {
					const bytes = Uint8Array.from(await readFile(filePath));
					ok =
						WebAssembly.validate(bytes) &&
						WebAssembly.Module.exports(await WebAssembly.compile(bytes)).some(
							(entry) => entry.kind === "function",
						);
				} else {
					ok =
						(JSON.parse(await readFile(filePath, "utf8")) as { manifest_version?: number })
							.manifest_version === 3;
				}
			} catch {}
			rows.push({
				code,
				status: ok ? "ok" : "fail",
				detail: ok
					? `${label} verified at ${filePath}.`
					: `${label} missing or invalid at ${filePath}.`,
			});
		}
	} else {
		rows.push({
			code: "toolbox.bundled_resources",
			status: "ok",
			detail: "Running from source checkout; packaged resourcesDir not configured.",
		});
	}

	return rows;
}

async function daemonFindings(
	layout: HostLayout,
	signal: AbortSignal,
): Promise<readonly unknown[]> {
	const { DaemonUnavailable, ownerCall } = await import("./verbs/audit.ts");
	signal.throwIfAborted();
	try {
		const result = await ownerCall(layout, "diagnostics.doctor.run", {});
		if (!Array.isArray(result.findings)) throw new Error("The daemon returned no doctor findings");
		return result.findings;
	} catch (error) {
		if (error instanceof DaemonUnavailable) return [];
		throw error;
	}
}

function doctorGroup(value: string | undefined): DoctorCategory | "all" | undefined {
	if (value === undefined || value === "all") return "all";
	const name = value === "host" ? "native" : value;
	return (CANONICAL_DOCTOR_CATEGORIES as readonly string[]).includes(name)
		? (name as DoctorCategory)
		: undefined;
}

export async function collectLocalDoctorReport(
	group: DoctorCategory | "all" | undefined,
	options: LocalDoctorOptions = {},
): Promise<DoctorReport> {
	const env = options.environment ?? process.env;
	const buildId = options.buildId ?? resolveCliVersion();
	const layout = resolveHostLayout(resolveHudsonHomeFromEnv(env));
	const checkPidAlive = options.checkPidAlive ?? defaultIsPidAlive;
	const [{ makeLocalDoctor, registerDaemonDoctorRows }, { hostDoctorOptions }, redact] =
		await Promise.all([
			import("@hudson/telemetry/doctor"),
			import("@hudson/host/host-doctor"),
			import("@hudson/telemetry/redact"),
		]);
	const native = (signal: AbortSignal): Effect.Effect<readonly DoctorRow[], unknown> =>
		Effect.tryPromise({
			try: async () => [
				...(await doctorDaemonChecks(layout, buildId, checkPidAlive, signal)),
				...(await doctorLocksChecks(layout, checkPidAlive, signal)),
				...doctorServiceRows(layout),
				...(await doctorToolboxChecks(
					options.resourcesDir ?? env.HUDSON_RESOURCES_DIR,
					env,
					signal,
				)),
			],
			catch: (error) => error,
		});
	const program = Effect.gen(function* () {
		const doctor = yield* makeLocalDoctor({
			...hostDoctorOptions(layout, buildId),
			nativeProbe: native,
		});
		yield* registerDaemonDoctorRows(
			doctor,
			(signal) =>
				Effect.tryPromise({
					try: () => daemonFindings(layout, signal),
					catch: (error) => error,
				}) as Effect.Effect<readonly DoctorRow[], unknown>,
		);
		return yield* doctor.report(group === undefined || group === "all" ? undefined : group);
	}).pipe(Effect.provideService(redact.Redactor, redact.createRedactor()));
	return Effect.runPromise(program, options.signal ? { signal: options.signal } : undefined);
}

export async function runLocalDoctor(
	args: readonly string[],
	options: LocalDoctorOptions = {},
): Promise<number> {
	const output = options.output ?? ((line: string) => process.stdout.write(`${line}\n`));
	const errorOut = options.error ?? ((line: string) => process.stderr.write(`${line}\n`));
	const usage = `Usage: hudson doctor [${CANONICAL_DOCTOR_CATEGORIES.join("|")}|all] [--json]`;

	let json = false;
	let groupArg: string | undefined;
	for (const arg of args) {
		if (arg === "--help" || arg === "-h") {
			output(usage);
			return processExitCodes.clean;
		}
		if (arg === "--json" && !json) {
			json = true;
			continue;
		}
		if (groupArg === undefined && /^[a-z0-9][a-z0-9._-]*$/u.test(arg)) {
			groupArg = arg;
			continue;
		}
		errorOut(usage);
		return processExitCodes.usage;
	}
	const group = doctorGroup(groupArg);
	if (group === undefined) {
		errorOut(
			`Unknown doctor group '${groupArg}'. Valid groups: ${CANONICAL_DOCTOR_CATEGORIES.join(", ")}, all.`,
		);
		return processExitCodes.usage;
	}

	const report = await collectLocalDoctorReport(group, options);

	if (json) {
		output(JSON.stringify(report));
	} else {
		for (const row of report.rows) {
			const suffix = row.command !== undefined ? `  ${row.command}` : "";
			output(`${row.status.toUpperCase()}  ${row.code}  ${row.detail}${suffix}`);
		}
		if (report.rows.length > 0 && report.rows.every((r) => r.status === "ok")) {
			output("The household is in order.");
		}
	}

	return report.exitCode;
}

interface OfflineEmptyPathSmokeResult {
	readonly passed: boolean;
	readonly resourcesDir: string;
	readonly homeDir: string;
	readonly observedEnvPath: string;
	readonly resolved: PackagedToolboxResolution;
	readonly doctorReport: DoctorReport;
	readonly daemonContinuityVerified: boolean;
	readonly helperChecks: Readonly<Record<string, boolean>>;
}

export async function verifyOfflineEmptyPathPackagedSmoke(options: {
	readonly resourcesDir: string;
	readonly homeDir: string;
	readonly buildId?: string;
}): Promise<OfflineEmptyPathSmokeResult> {
	const env: NodeJS.ProcessEnv = {
		PATH: "",
		HUDSON_HOME: options.homeDir,
		HUDSON_RESOURCES_DIR: options.resourcesDir,
	};
	const resolved = resolvePackagedToolboxPaths({
		resourcesDir: options.resourcesDir,
		env,
	});
	await mkdir(options.homeDir, { recursive: true, mode: 0o700 });
	const report = await collectLocalDoctorReport("all", {
		environment: env,
		resourcesDir: options.resourcesDir,
		...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
	});

	const toolboxRows = report.rows.filter((r) => r.code.startsWith("toolbox."));
	const toolboxAllOk = toolboxRows.length >= 6 && toolboxRows.every((r) => r.status === "ok");
	const noFailures = report.rows.every((r) => r.status !== "fail");
	const daemonRow = report.rows.find((r) => r.code === "daemon.reachable");
	const before =
		daemonRow?.status === "ok"
			? JSON.parse(await readFile(resolveHostLayout(options.homeDir).daemonJson, "utf8"))
			: null;
	const work = await mkdtemp(join(tmpdir(), "hudson-toolbox-"));
	const challenge = crypto.randomUUID();
	const helperChecks = { search: false, browse: false, askpass: false };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			new Response(`<title>${challenge}</title>`, { headers: { "content-type": "text/html" } }),
	});
	try {
		await writeFile(join(work, "match.txt"), `first line\n${challenge}\n`);
		await writeFile(join(work, "other.txt"), "different content");
		const invoke = async (path: string, args: string[]) => {
			const proc = Bun.spawn([path, ...args], {
				cwd: work,
				env: { ...env, HUDSON_ASKPASS_TOKEN: challenge },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
				timeout: 15_000,
				killSignal: "SIGKILL",
			});
			const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
			return { out: out.trimEnd(), code };
		};
		const rg = await invoke(resolved.rgPath, [
			"--no-heading",
			"--with-filename",
			"--line-number",
			"--color=never",
			challenge,
			".",
		]);
		const browse = await invoke(resolved.hudsonBrowsePath, [server.url.href]);
		const ask = await invoke(resolved.askpassPath, ["Password for Hudson:"]);
		const empty = await invoke(resolved.askpassPath, [""]);
		const invalid = await invoke(resolved.askpassPath, ["unrecognized prompt"]);
		const page = browse.code === 0 ? JSON.parse(browse.out) : null;
		helperChecks.search =
			rg.code === 0 && rg.out.replace(/^\.\//u, "") === `match.txt:2:${challenge}`;
		helperChecks.browse = page?.status === 200 && page?.title === challenge;
		helperChecks.askpass =
			ask.code === 0 &&
			ask.out === challenge &&
			empty.code !== 0 &&
			invalid.code !== 0 &&
			!empty.out &&
			!invalid.out;
	} finally {
		await server.stop(true);
		await rm(work, { recursive: true, force: true });
	}
	const after = before
		? JSON.parse(await readFile(resolveHostLayout(options.homeDir).daemonJson, "utf8"))
		: null;
	const daemonContinuityVerified =
		before !== null &&
		before.pid !== process.pid &&
		before.pid === after.pid &&
		before.daemonInstanceId === after.daemonInstanceId &&
		(await pingLocalDaemon(before.daemonSock, before.token));

	return {
		passed:
			toolboxAllOk &&
			noFailures &&
			Object.values(helperChecks).every(Boolean) &&
			daemonContinuityVerified &&
			resolved.observedEnvPath === "",
		resourcesDir: options.resourcesDir,
		homeDir: options.homeDir,
		observedEnvPath: resolved.observedEnvPath,
		resolved,
		doctorReport: report,
		helperChecks,
		daemonContinuityVerified,
	};
}

const onboardRow = (
	step: OnboardDoctorStepRow["step"],
	status: OnboardDoctorStepRow["status"],
	detail: string,
	command?: string,
): OnboardDoctorStepRow => ({
	step,
	status,
	optional: step === "github",
	detail,
	...(command ? { command } : {}),
});

async function probeOnboardGh(workspacePath: string | undefined): Promise<OnboardDoctorStepRow> {
	const ghPath = Bun.which("gh");
	if (ghPath === null)
		return onboardRow("github", "warn", "GitHub CLI not installed.", "gh auth login");
	if (
		workspacePath &&
		lstatSync(ghPath, { throwIfNoEntry: false })?.isSymbolicLink() &&
		ghPath.startsWith(resolve(workspacePath))
	) {
		return onboardRow("github", "fail", "Refusing symlinked gh inside workspace.");
	}
	try {
		const proc = Bun.spawn([ghPath, "repo", "view", "cli/cli", "--json", "nameWithOwner"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 10_000,
		});
		return (await proc.exited) === 0
			? onboardRow("github", "ok", "GitHub CLI authenticated.")
			: onboardRow("github", "warn", "GitHub CLI not authenticated.", "gh auth login");
	} catch {
		return onboardRow("github", "warn", "GitHub CLI probe failed.", "gh auth login");
	}
}

export async function collectOnboardDoctorReport(
	options: { readonly environment?: NodeJS.ProcessEnv; readonly workspace?: string } = {},
): Promise<OnboardDoctorResult> {
	const env = options.environment ?? process.env;
	const layout = resolveHostLayout(resolveHudsonHomeFromEnv(env));
	const settled = settleDefaultProvidersFromEnv({ env });
	const wp = options.workspace ?? env.HUDSON_WORKSPACE;
	const providerNames = settled.settled.map((s) => s.preset.label).join(", ");
	const modelProvider = settled.hasUsableProvider
		? onboardRow("modelProvider", "ok", `Detected ${providerNames}.`)
		: onboardRow(
				"modelProvider",
				"fail",
				"No model provider configured.",
				"hudson onboard provider openai --key-env OPENAI_API_KEY",
			);
	const github = await probeOnboardGh(wp);
	const workspace =
		wp !== undefined && existsSync(wp)
			? onboardRow("workspace", "ok", `Workspace ${wp} ready.`)
			: onboardRow("workspace", "fail", "Workspace missing.", "hudson onboard workspace .");
	const firstSession = existsSync(layout.threadsDir)
		? onboardRow("firstSession", "ok", "Thread directory initialized.")
		: onboardRow(
				"firstSession",
				"warn",
				"No session created yet.",
				'hudson thread new --title "First session"',
			);
	const rows = [modelProvider, github, workspace, firstSession];
	const ready =
		modelProvider.status === "ok" && workspace.status === "ok" && firstSession.status === "ok";
	return {
		ready,
		steps: { modelProvider, github, workspace, firstSession },
		rows,
		commands: rows.flatMap((r) => (r.command ? [r.command] : [])),
	};
}

export async function runOnboardDoctor(
	args: readonly string[],
	options: LocalDoctorOptions = {},
): Promise<number> {
	const output = options.output ?? ((line: string) => process.stdout.write(`${line}\n`));
	const envOpt = options.environment ? { environment: options.environment } : {};
	const report = await collectOnboardDoctorReport(envOpt);
	const json = args.includes("--json");
	if (json) output(JSON.stringify(report));
	else {
		for (const r of report.rows) {
			const cmd = r.command ? `  ${r.command}` : "";
			output(`${r.status.toUpperCase()}  ${r.step}  ${r.detail}${cmd}`);
		}
	}
	return (json && !args.includes("--strict")) || report.ready
		? processExitCodes.clean
		: processExitCodes.failed;
}
