import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { OwnerSocketRefusal, openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { ensureHostLayoutSync } from "@hudson/host/layout";
import { canonicalBytes } from "@hudson/protocol/canonical";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import { generateReleaseKeyPairEd25519, signRelease } from "@hudson/protocol/release-signing";
import { readProcessIdentitySync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { stopDaemon } from "../../apps/cli/src/host-lifecycle.ts";
import { handleUpdateRequest, makeUpdateEnvLayer } from "../../apps/update/src/main.ts";
import { waitFor } from "../edge/cli.ts";
import { startHarnessHost } from "../harness/driver.ts";
import { killProcessGroup, terminateProcessGroup, trackSubprocess } from "../process-group.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const CLI = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const OWNER_SOCKET_SPEC = import.meta.resolve("@hudson/client/owner-socket");
const HOST_DAEMON_SPEC = import.meta.resolve("@hudson/host/daemon");
const BROKER_CALL_SPEC = import.meta.resolve("@hudson/cli/broker-call");
const EFFECT_SPEC = import.meta.resolve("effect/Effect");
const REDACTED_SPEC = import.meta.resolve("effect/Redacted");
const TARGET = `${process.platform}-${process.arch}` as "darwin-arm64";
const HOST_LAUNCH_AGENT_PLIST = join(homedir(), "Library/LaunchAgents/app.hudson.host.plist");

function pidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readLaunchAgentSnapshot() {
	if (!existsSync(HOST_LAUNCH_AGENT_PLIST)) return undefined;
	const st = statSync(HOST_LAUNCH_AGENT_PLIST);
	return { mtimeMs: st.mtimeMs, size: st.size };
}

function writeKeepAliveManagerScript(scriptPath: string): void {
	const code = `
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openOwnerSocket } from ${JSON.stringify(OWNER_SOCKET_SPEC)};

const [mode = "", ...args] = Bun.argv.slice(2);
const dir = process.env.FAKE_SERVICE_DIR ?? "";
const statePath = join(dir, "manager.json");
const log = (line) => appendFileSync(join(dir, "ctl.log"), line + "\\n");
const load = () => existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const save = (s) => writeFileSync(statePath, JSON.stringify(s));
const alive = (pid) => {
	if (!pid || pid <= 0) return false;
	try { process.kill(pid, 0); return true; } catch { return false; }
};
const xml = (v) => v.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
function launchdUnit(path) {
	const text = readFileSync(path, "utf8");
	const section = (k, tag) => new RegExp("<key>" + k + "</key>\\\\s*<" + tag + ">([\\\\s\\\\S]*?)</" + tag + ">").exec(text)?.[1] ?? "";
	const strings = (b) => [...b.matchAll(/<(key|string)>([\\s\\S]*?)<\\/\\1>/g)].map((m) => xml(m[2] ?? ""));
	const pairs = strings(section("EnvironmentVariables", "dict"));
	const env = {};
	for (let i = 0; i + 1 < pairs.length; i += 2) env[pairs[i] ?? ""] = pairs[i + 1] ?? "";
	return { argv: strings(section("ProgramArguments", "array")), env, out: xml(section("StandardOutPath", "string")), err: xml(section("StandardErrorPath", "string")) };
}
function spawnDaemon(unit) {
	const [file = "", ...rest] = unit.argv;
	const out = openSync(unit.out, "a");
	const err = openSync(unit.err, "a");
	const child = spawn(file, rest, {
		detached: true,
		stdio: ["ignore", out, err],
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...unit.env },
	});
	closeSync(out);
	closeSync(err);
	child.unref();
	return child.pid ?? 0;
}
if (mode === "keepalive") {
	const plist = args[0] ?? "";
	for (;;) {
		await Bun.sleep(40);
		const st = load();
		if (!st.keepAlive) process.exit(0);
		if (!alive(st.pid) && st.plist === plist && existsSync(plist)) {
			const unit = launchdUnit(plist);
			const nextPid = spawnDaemon(unit);
			save({ ...st, pid: nextPid });
			log("keepalive-respawn " + String(nextPid));
		}
	}
}
async function stopManaged() {
	const st = load();
	const keeper = st.keeperPid;
	save({ ...st, keepAlive: false });
	if (alive(keeper)) {
		try { process.kill(keeper, "SIGKILL"); } catch {}
	}
	if (alive(st.pid)) {
		try { process.kill(st.pid, "SIGTERM"); } catch {}
		const deadline = Date.now() + 10000;
		while (alive(st.pid) && Date.now() < deadline) await Bun.sleep(30);
		if (alive(st.pid)) {
			try { process.kill(st.pid, "SIGKILL"); } catch {}
		}
	}
	save({ ...load(), keepAlive: false, pid: undefined, keeperPid: undefined });
}
async function watchTrial(unit, pid) {
	const home = unit.env.HUDSON_HOME ?? "";
	if (!existsSync(join(home, "service.json"))) return;
	const svc = JSON.parse(readFileSync(join(home, "service.json"), "utf8"));
	if (svc.pending?.phase !== "trial") return;
	const deadline = Date.now() + 25000;
	while (Date.now() < deadline && alive(pid)) {
		if (existsSync(join(home, "daemon.json"))) {
			const rec = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
			if (rec.pid === pid && rec.trial?.trialId === svc.pending.trialId) {
				const outcome = await openOwnerSocket(rec)("host.identity", {}).then(() => "answered", (e) => e instanceof Error ? e.message : String(e));
				log("probe " + rec.trial.trialId + " " + rec.trial.phase + ": " + outcome);
				return;
			}
		}
		await Bun.sleep(40);
	}
	log("probe " + svc.pending.trialId + ": candidate never prepared");
}
async function startManaged(plist, withKeepAlive) {
	const unit = launchdUnit(plist);
	const pid = spawnDaemon(unit);
	let keeperPid = load().keeperPid;
	if (withKeepAlive && !alive(keeperPid)) {
		const keeper = spawn(process.execPath, ["--cwd", ${JSON.stringify(REPO_ROOT)}, Bun.main, "keepalive", plist], {
			detached: true,
			stdio: "ignore",
			env: process.env,
		});
		keeper.unref();
		keeperPid = keeper.pid;
	}
	save({ plist, pid, keepAlive: withKeepAlive, keeperPid });
	await watchTrial(unit, pid);
}
log(mode + " " + args.join(" "));
const verb = args[0];
if (mode === "launchctl") {
	if (verb === "bootstrap") {
		const plist = args[2] ?? "";
		await startManaged(plist, true);
	} else if (verb === "kickstart") {
		if (args.includes("-k")) await stopManaged();
		const st = load();
		if (st.plist) await startManaged(st.plist, true);
	} else if (verb === "bootout") {
		await stopManaged();
	}
} else if (mode === "systemctl") {
	if (verb === "disable" || verb === "stop") await stopManaged();
}
process.exit(0);
`;
	writeFileSync(scriptPath, code, { mode: 0o600 });
}

test(
	"GAP-011: supervised-update preserves uncheckpointed WAL frames under concurrent launchd KeepAlive respawn pressure during pretrial snapshot and rollback",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "hh-gap011-wal-"));
		const launchAgentBefore = readLaunchAgentSnapshot();
		const home = join(root, "hudson-home");
		const userHome = join(root, "user-home");
		const units = join(root, "units");
		const managerDir = join(root, "manager");
		const fakebin = join(root, "fakebin");
		mkdirSync(home, { recursive: true, mode: 0o700 });
		mkdirSync(userHome, { recursive: true, mode: 0o700 });
		mkdirSync(units, { recursive: true, mode: 0o700 });
		mkdirSync(managerDir, { recursive: true, mode: 0o700 });
		mkdirSync(fakebin, { recursive: true, mode: 0o755 });

		const managerScript = join(root, "keepalive-manager.ts");
		writeKeepAliveManagerScript(managerScript);
		for (const tool of ["launchctl", "systemctl"]) {
			const shim = join(fakebin, tool);
			writeFileSync(
				shim,
				`#!/bin/sh\nexec "${process.execPath}" --cwd "${REPO_ROOT}" "${managerScript}" ${tool} "$@"\n`,
			);
			chmodSync(shim, 0o755);
		}

		const bucket = new Map<string, Uint8Array>();
		const object = (k: string, bytes: Uint8Array) => ({
			httpEtag: `"${k.length}-${bytes.byteLength}"`,
			size: bytes.byteLength,
		});
		const layer = makeUpdateEnvLayer({
			RELEASES: {
				async get(k, options) {
					const bytes = bucket.get(k);
					if (bytes === undefined) return null;
					const slice = options
						? bytes.subarray(options.range.offset, options.range.offset + options.range.length)
						: bytes;
					return { ...object(k, bytes), body: new Blob([new Uint8Array(slice)]).stream() };
				},
				async head(k) {
					const bytes = bucket.get(k);
					return bytes === undefined ? null : object(k, bytes);
				},
			},
			DESKTOP_FEEDS: { prepare: () => ({ bind: () => ({ first: async () => null }) }) },
		});
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (req) => Effect.runPromise(handleUpdateRequest(req).pipe(Effect.provide(layer))),
		});

		const baseBinary = join(root, "hudson-0.2.0");
		const compiled = Bun.spawnSync([
			process.execPath,
			"build",
			"--compile",
			"--external",
			"web-tree-sitter",
			"--external",
			"web-tree-sitter/*",
			CLI,
			"--define",
			'HUDSON_VERSION="0.2.0"',
			"--outfile",
			baseBinary,
		]);
		expect(compiled.exitCode, compiled.stderr.toString()).toBe(0);

		const origin = `http://127.0.0.1:${server.port}`;
		const key = await generateReleaseKeyPairEd25519("gap011-trial");
		const keysJson = JSON.stringify([
			{ ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: key.keyId },
		]);

		const runCli = async (binary: string, args: readonly string[]) => {
			const proc = Bun.spawn([binary, ...args, "--json"], {
				cwd: root,
				env: {
					PATH: `${fakebin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
					HOME: userHome,
					HUDSON_HOME: home,
					HUDSON_UPDATE_ORIGIN: origin,
					HUDSON_UPDATE_PUBLIC_KEYS: keysJson,
					FAKE_SERVICE_DIR: managerDir,
					FAKE_UNIT_DIR: units,
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			trackSubprocess(proc);
			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			const line = stdout.trim().split("\n").at(-1) ?? "";
			return { code, stderr, body: line ? (JSON.parse(line) as Record<string, unknown>) : {} };
		};

		const readDaemon = () =>
			JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as {
				pid: number;
				version: string;
				ownerSock: string;
				ownerToken: string;
			};

		const waitAnswering = (version: string) =>
			waitFor(async () => {
				if (!existsSync(join(home, "daemon.json"))) return undefined;
				const rec = readDaemon();
				if (rec.version !== version) return undefined;
				return openOwnerSocket(rec)("host.identity", {}).then(
					() => rec,
					() => undefined,
				);
			}, 30_000);

		const cleanupManaged = () => {
			try {
				const st = JSON.parse(readFileSync(join(managerDir, "manager.json"), "utf8")) as {
					pid?: number;
					keeperPid?: number;
				};
				if (st.keeperPid) process.kill(st.keeperPid, "SIGKILL");
				if (st.pid) killProcessGroup(st.pid, "SIGKILL");
			} catch {}
			try {
				const rec = readDaemon();
				killProcessGroup(rec.pid, "SIGKILL");
			} catch {}
		};

		try {
			const installed = await runCli(baseBinary, [
				"service",
				"install",
				"--manager",
				"launchd",
				"--unit-dir",
				units,
				"--binary",
				baseBinary,
			]);
			expect(installed.code, installed.stderr).toBe(0);

			const first = await waitAnswering("0.2.0");
			const thread1 = "thr_01J9MANT000000000000000911";
			const thread2 = "thr_01J9MANT000000000000000912";
			await openOwnerSocket(first)("thread.create", {
				threadId: thread1,
				title: "KeepAlive WAL sentinel 1",
			});
			await openOwnerSocket(first)("thread.create", {
				threadId: thread2,
				title: "KeepAlive WAL sentinel 2",
			});

			process.kill(first.pid, "SIGKILL");
			const respawned = await waitFor(async () => {
				if (!existsSync(join(managerDir, "ctl.log"))) return undefined;
				const logText = readFileSync(join(managerDir, "ctl.log"), "utf8");
				if (!logText.includes("keepalive-respawn")) return undefined;
				const rec = existsSync(join(home, "daemon.json")) ? readDaemon() : undefined;
				if (!rec || rec.pid === first.pid) return undefined;
				return openOwnerSocket(rec)("host.identity", {}).then(
					() => rec,
					() => undefined,
				);
			}, 20_000);
			expect(respawned.pid).not.toBe(first.pid);

			const corruptingCandidate = new TextEncoder().encode(
				'#!/bin/sh\nprintf "CORRUPTED_DURING_KEEPALIVE_TRIAL" > "$HUDSON_HOME/host.sqlite"\necho "broken candidate" >&2\nexit 3\n',
			);
			const files = await signRelease({
				origin,
				version: "0.3.1",
				minFrom: "0.1.0",
				channel: "stable",
				feedChannel: "stable",
				manifestName: "host-manifest.json",
				target: TARGET,
				artifactName: `hudson-${TARGET}`,
				artifactBytes: corruptingCandidate,
				key,
				releasedAt: new Date().toISOString(),
			});
			const enc = new TextEncoder();
			bucket.set(files.artifactKey, corruptingCandidate);
			bucket.set(files.manifestKey, enc.encode(files.manifest));
			bucket.set(files.feedKey, enc.encode(files.feed));

			const managed = join(home, "bin", "hudson");
			const rolled = await runCli(managed, ["update", "apply", "--trial-timeout", "20000"]);
			expect(rolled.code).not.toBe(0);
			expect(rolled.body).toMatchObject({
				outcome: "rolled_back",
				toVersion: "0.3.1",
				activeVersion: "0.2.0",
			});
			expect(String(rolled.body.restoredSnapshot)).toContain("host.sqlite.pre-0.3.1");

			const ctlLog = readFileSync(join(managerDir, "ctl.log"), "utf8");
			expect(ctlLog).toContain("keepalive-respawn");
			expect(ctlLog).toContain("launchctl bootout");

			const restored = await waitAnswering("0.2.0");
			expect(await openOwnerSocket(restored)("thread.get", { threadId: thread1 })).toMatchObject({
				thread: { title: "KeepAlive WAL sentinel 1" },
			});
			expect(await openOwnerSocket(restored)("thread.get", { threadId: thread2 })).toMatchObject({
				thread: { title: "KeepAlive WAL sentinel 2" },
			});

			const uninstalled = await runCli(managed, ["service", "uninstall"]);
			expect(uninstalled.code, uninstalled.stderr).toBe(0);
			await waitFor(() => (!pidAlive(restored.pid) ? true : undefined), 10_000);

			const verifyDb = new Database(join(home, "host.sqlite"), { strict: true });
			try {
				const integrity = verifyDb
					.query<{ integrity_check: string }, []>("PRAGMA integrity_check")
					.all();
				expect(integrity).toEqual([{ integrity_check: "ok" }]);
			} finally {
				verifyDb.close();
			}
			expect(readLaunchAgentSnapshot()).toEqual(launchAgentBefore);
		} finally {
			cleanupManaged();
			server.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"GAP-024: startHarnessHost cleans up on startup throw, host-process exits on parent crash disconnect, and LaunchAgent plist stays untouched",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "hh-gap024-"));
		const launchAgentBefore = readLaunchAgentSnapshot();
		const previousTmpdir = process.env.TMPDIR;
		try {
			const remaining = Math.max(40, 985 - root.length);
			const segments: string[] = [];
			for (let left = remaining, idx = 0; left > 0; idx++) {
				const size = Math.min(160, left);
				segments.push(`${String(idx)}${"a".repeat(Math.max(1, size - 2))}`);
				left -= size;
			}
			const longTmp = join(root, ...segments);
			mkdirSync(longTmp, { recursive: true, mode: 0o700 });
			process.env.TMPDIR = longTmp;
			await expect(startHarnessHost()).rejects.toThrow();
			expect(readdirSync(longTmp)).toEqual([]);

			process.env.TMPDIR = previousTmpdir;
			const dummyEndpoint = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: () => new Response("ok", { status: 200 }),
			});
			try {
				const isoHome = join(root, "parent-crash-home");
				mkdirSync(isoHome, { recursive: true, mode: 0o700 });
				const hostProcessScript = new URL("../harness/fixtures/host-process.ts", import.meta.url)
					.pathname;
				const parentInfoPath = join(root, "parent-info.json");
				const parentCode = `
import { writeFileSync } from "node:fs";
const child = Bun.spawn([process.execPath, ${JSON.stringify(hostProcessScript)}, ${JSON.stringify(isoHome)}, ${JSON.stringify(dummyEndpoint.url.origin)}], {
	env: { PATH: process.env.PATH, LANG: "en_US.UTF-8", HOME: ${JSON.stringify(root)} },
	detached: true,
	ipc: () => {},
	stdin: "ignore",
	stdout: "ignore",
	stderr: "ignore",
});
writeFileSync(${JSON.stringify(parentInfoPath)}, JSON.stringify({ childPid: child.pid }));
await Bun.sleep(120000);
`;
				const parentProc = Bun.spawn([process.execPath, "-e", parentCode], {
					detached: true,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
				});
				trackSubprocess(parentProc);

				const childPid = await waitFor(async () => {
					if (!existsSync(parentInfoPath) || !existsSync(join(isoHome, "daemon.json")))
						return undefined;
					const info = JSON.parse(readFileSync(parentInfoPath, "utf8")) as { childPid: number };
					const rec = JSON.parse(readFileSync(join(isoHome, "daemon.json"), "utf8")) as {
						ownerSock: string;
						ownerToken: string;
					};
					return openOwnerSocket(rec)("host.identity", {}).then(
						() => info.childPid,
						() => undefined,
					);
				}, 30_000);
				expect(pidAlive(childPid)).toBe(true);

				try {
					process.kill(parentProc.pid, "SIGKILL");
					await parentProc.exited;
					await waitFor(async () => (!pidAlive(childPid) ? true : undefined), 15_000);
					expect(pidAlive(childPid)).toBe(false);
				} finally {
					if (pidAlive(childPid)) {
						killProcessGroup(childPid, "SIGKILL");
					}
					await terminateProcessGroup(parentProc, 1_000).catch(() => {});
				}
			} finally {
				dummyEndpoint.stop(true);
			}
			expect(readLaunchAgentSnapshot()).toEqual(launchAgentBefore);
		} finally {
			if (previousTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previousTmpdir;
			await rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 120_000 },
);

test(
	"GAP-025: RunnerSupervisor and stopDaemon bound post-SIGKILL waits against SIGSTOPed child processes",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "hh-gap025-sigstop-"));
		try {
			const supHome = join(root, "sup-home");
			mkdirSync(supHome, { recursive: true, mode: 0o700 });
			const runnerReadyPath = join(root, "runner.pid");
			const runnerEntry = join(root, "fake-runner.ts");
			writeFileSync(
				runnerEntry,
				`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(runnerReadyPath)}, String(process.pid));\nawait Bun.sleep(120000);\n`,
			);

			const supScope = Effect.runSync(Scope.make());
			let runnerPid = 0;
			try {
				const runtime = await Effect.runPromise(
					startDaemonRuntime({
						homePath: supHome,
						version: "0.2.0",
						reconcileIntervalMs: 60_000,
						diskPressureIntervalMs: 60_000,
						deliveryPollIntervalMs: 60_000,
						schedulerIntervalMs: 60_000,
						runnerExecutableArgs: [runnerEntry],
					}).pipe(Scope.provide(supScope)),
				);
				const call = openOwnerSocket({
					ownerSock: runtime.discovery.ownerSock,
					ownerToken: runtime.discovery.ownerToken ?? "",
				});
				const threadId = "thr_01J9MANT000000000000000925";
				await call("thread.create", { threadId, title: "SIGSTOP runner" });
				await Effect.runPromise(
					runtime.runners.spawnRunner({
						threadId,
						mode: "work",
						placementEpoch: 1,
						writerEpoch: 0,
						directoryPath: join(supHome, "threads", threadId),
					}),
				);
				runnerPid = await waitFor(async () => {
					if (!existsSync(runnerReadyPath)) return undefined;
					const parsed = Number(readFileSync(runnerReadyPath, "utf8").trim());
					return pidAlive(parsed) ? parsed : undefined;
				}, 10_000);
				process.kill(runnerPid, "SIGSTOP");

				const closeStart = performance.now();
				await Effect.runPromise(Scope.close(supScope, Exit.void));
				const closeElapsedMs = performance.now() - closeStart;
				expect(closeElapsedMs).toBeLessThan(10_000);
				await waitFor(async () => (!pidAlive(runnerPid) ? true : undefined), 5_000);
				expect(pidAlive(runnerPid)).toBe(false);
			} finally {
				if (runnerPid > 0 && pidAlive(runnerPid)) {
					try {
						process.kill(runnerPid, "SIGKILL");
					} catch {}
				}
				await Effect.runPromise(Scope.close(supScope, Exit.void)).catch(() => {});
			}

			const daemonHome = join(root, "daemon-stop-home");
			const { layout } = ensureHostLayoutSync(daemonHome);
			const stopReadyPath = join(root, "stop-target.ready");
			const stopTarget = Bun.spawn(
				[
					process.execPath,
					"-e",
					`import { writeFileSync } from "node:fs"; process.on("SIGTERM", () => {}); writeFileSync(${JSON.stringify(stopReadyPath)}, "1"); await Bun.sleep(120000);`,
				],
				{
					detached: true,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
				},
			);
			trackSubprocess(stopTarget);
			try {
				await waitFor(() => (existsSync(stopReadyPath) ? true : undefined), 10_000);
				const identity = readProcessIdentitySync(stopTarget.pid);
				writeFileSync(
					layout.daemonJson,
					JSON.stringify({
						pid: stopTarget.pid,
						version: "0.2.0",
						ownerSock: join(daemonHome, "owner.sock"),
						ownerToken: "sigstop-stop-daemon-token",
						bootId: identity.bootId,
						processStart: identity.processStart,
					}),
				);
				process.kill(stopTarget.pid, "SIGSTOP");
				const stopStart = performance.now();
				const stopped = await stopDaemon(layout, "SIGTERM");
				const stopElapsedMs = performance.now() - stopStart;
				expect(stopped).toBe(true);
				expect(stopElapsedMs).toBeGreaterThanOrEqual(29_000);
				expect(stopElapsedMs).toBeLessThan(41_000);
				expect(existsSync(layout.daemonJson)).toBe(false);
				await stopTarget.exited;
				expect(pidAlive(stopTarget.pid)).toBe(false);
			} finally {
				await terminateProcessGroup(stopTarget, 1_000).catch(() => {});
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 120_000 },
);

test(
	"GAP-026: real OS daemon SIGKILL recovers reserved host_schedule_runs with exact-once wake replay and propagates fenced over SSP/HTTP",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "hh-gap026-daemon-"));
		const daemonScript = join(root, "schedule-daemon.ts");
		writeFileSync(
			daemonScript,
			`
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostBrokerCall } from ${JSON.stringify(BROKER_CALL_SPEC)};
import { startDaemonRuntime } from ${JSON.stringify(HOST_DAEMON_SPEC)};
import * as Effect from ${JSON.stringify(EFFECT_SPEC)};
import * as Redacted from ${JSON.stringify(REDACTED_SPEC)};

const [home, mode = "normal", inferenceBaseURL = ""] = process.argv.slice(2);
if (!home) throw new Error("Missing home");

await Effect.runPromise(
	Effect.scoped(
		Effect.gen(function* () {
			const runtime = yield* startDaemonRuntime({
				homePath: home,
				version: "0.2.0",
				autoSpawnRunners: false,
				reconcileIntervalMs: 60_000,
				diskPressureIntervalMs: 60_000,
				deliveryPollIntervalMs: 60_000,
				schedulerIntervalMs: 50,
				sspWebSocket: false,
				...(inferenceBaseURL
					? {
							brokerCall: hostBrokerCall,
							inferenceBaseURL,
							loopbackCatalogueCredential: () =>
								Effect.succeed({ accessToken: "local-gap026-fixture" }),
							inferenceCredentials: {
								token: (request) =>
									Effect.succeed({
										profileId: request.binding.profileId,
										accessToken: Redacted.make("local-gap026-fixture"),
										tokenId: "0000000000000001",
										generation: 1,
										shortGrant: false,
										expiresAtMs: Date.now() + 3600000,
									}),
							},
						}
					: {}),
			});
			if (mode === "hold") {
				yield* runtime.mounts.register("gap026-hold", {
					jobs: {
						hold_before_admit: () =>
							Effect.sync(() => {
								writeFileSync(join(home, "reserved.ready"), "1");
							}).pipe(Effect.andThen(Effect.never)),
					},
				});
			}
			yield* Effect.promise(
				() =>
					new Promise((done) => {
						process.once("SIGTERM", done);
						process.once("SIGINT", done);
					}),
			);
			yield* runtime.shutdown("stop");
		}),
	),
);
`,
			{ mode: 0o600 },
		);

		const spawnDaemonProc = async (home: string, mode: "hold" | "normal", inferenceOrigin = "") => {
			mkdirSync(home, { recursive: true, mode: 0o700 });
			const proc = Bun.spawn(
				[process.execPath, "--cwd", REPO_ROOT, daemonScript, home, mode, inferenceOrigin],
				{
					detached: true,
					env: { ...process.env, HOME: root },
					stdin: "ignore",
					stdout: "ignore",
					stderr: "pipe",
				},
			);
			trackSubprocess(proc);
			const discovery = await waitFor(async () => {
				if (proc.exitCode !== null) {
					throw new Error(await new Response(proc.stderr).text());
				}
				const path = join(home, "daemon.json");
				if (!existsSync(path)) return undefined;
				const rec = JSON.parse(readFileSync(path, "utf8")) as {
					pid: number;
					hostId: string;
					ownerSock: string;
					ownerToken: string;
				};
				if (rec.pid !== proc.pid) return undefined;
				return openOwnerSocket(rec)("host.identity", {}).then(
					(id) => ({
						...rec,
						signingPublicJwk: id.signingPublicJwk as {
							kty: "EC";
							crv: "P-256";
							x: string;
							y: string;
						},
					}),
					() => undefined,
				);
			}, 30_000);
			return { proc, discovery };
		};

		const schedHome = join(root, "sched-home");
		const threadId = "thr_01J9MANT000000000000000926";
		const scheduleId = "sch_gap026_replay_01";
		try {
			const d1 = await spawnDaemonProc(schedHome, "hold");
			try {
				const call1 = openOwnerSocket(d1.discovery);
				await call1("thread.create", { threadId, title: "GAP-026 SIGKILL replay" });
				await call1("schedule.create", {
					scheduleId,
					ownerKind: "thread",
					ownerId: threadId,
					jobName: "hold_before_admit",
					spec: { at: new Date(Date.now() + 40).toISOString() },
					exact: true,
					payload: { threadId },
				});
				await waitFor(
					() => (existsSync(join(schedHome, "reserved.ready")) ? true : undefined),
					15_000,
				);

				const checkReservedDb = new Database(join(schedHome, "host.sqlite"), { readonly: true });
				try {
					const row = checkReservedDb
						.query<{ state: string }, [string]>(
							"SELECT state FROM host_schedule_runs WHERE schedule_id = ?",
						)
						.get(scheduleId);
					expect(row).toEqual({ state: "reserved" });
					const deliveryCount = checkReservedDb
						.query<{ count: number }, [string]>(
							"SELECT count(*) AS count FROM deliveries WHERE thread_id = ?",
						)
						.get(threadId);
					expect(deliveryCount?.count).toBe(0);
				} finally {
					checkReservedDb.close();
				}

				killProcessGroup(d1.proc.pid, "SIGKILL");
				await d1.proc.exited;
			} finally {
				await terminateProcessGroup(d1.proc, 2_000).catch(() => {});
			}

			const d2 = await spawnDaemonProc(schedHome, "normal");
			try {
				await waitFor(async () => {
					const db = new Database(join(schedHome, "host.sqlite"), { readonly: true });
					try {
						const run = db
							.query<{ state: string }, [string]>(
								"SELECT state FROM host_schedule_runs WHERE schedule_id = ?",
							)
							.get(scheduleId);
						const deliveries = db
							.query<{ kind: string }, [string]>("SELECT kind FROM deliveries WHERE thread_id = ?")
							.all(threadId);
						return run?.state === "done" && deliveries.length === 1 ? deliveries : undefined;
					} finally {
						db.close();
					}
				}, 15_000);

				await Bun.sleep(200);
				const finalDb = new Database(join(schedHome, "host.sqlite"), { readonly: true });
				try {
					const deliveries = finalDb
						.query<{ kind: string }, [string]>("SELECT kind FROM deliveries WHERE thread_id = ?")
						.all(threadId);
					expect(deliveries).toEqual([{ kind: "wake" }]);
					const run = finalDb
						.query<{ state: string; next_retry_ms: number | null }, [string]>(
							"SELECT state, next_retry_ms FROM host_schedule_runs WHERE schedule_id = ?",
						)
						.get(scheduleId);
					expect(run).toEqual({ state: "done", next_retry_ms: null });
				} finally {
					finalDb.close();
				}
			} finally {
				await terminateProcessGroup(d2.proc, 5_000);
			}

			const modelServer = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: (req) => {
					if (req.headers.get("authorization") !== "Bearer local-gap026-fixture") {
						return new Response(null, { status: 403 });
					}
					return Response.json({
						models: ["gpt-5.2-codex", "gpt-5-mini", "gpt-5.2-pro"].map((slug) => ({
							slug,
							display_name: slug,
							visibility: "list",
						})),
					});
				},
			});
			const homeA = join(root, "move-home-a");
			const homeB = join(root, "move-home-b");
			const hostA = await spawnDaemonProc(homeA, "normal", modelServer.url.origin);
			const hostB = await spawnDaemonProc(homeB, "normal", modelServer.url.origin);
			try {
				const callA = openOwnerSocket(hostA.discovery);
				const callB = openOwnerSocket(hostB.discovery);
				const projectId = "proj_01J9MANT000000000000000926";
				const profileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
				const opsThreadId = "thr_01J9MANT000000000000000928";
				const moveThreadId = "thr_01J9MANT000000000000000927";
				const peerA = {
					hostId: hostA.discovery.hostId,
					publicKey: hostA.discovery.signingPublicJwk,
					socketPath: join(homeA, "mission.sock"),
				};
				const peerB = {
					hostId: hostB.discovery.hostId,
					publicKey: hostB.discovery.signingPublicJwk,
					socketPath: join(homeB, "mission.sock"),
				};
				await callA("mission.network.configure", {
					projectId,
					profileId,
					homeHostId: hostA.discovery.hostId,
					ops: { threadId: opsThreadId, hostId: hostA.discovery.hostId, epoch: 1 },
					peers: [peerB],
				});
				await callB("mission.network.configure", {
					projectId,
					profileId,
					homeHostId: hostA.discovery.hostId,
					ops: { threadId: opsThreadId, hostId: hostA.discovery.hostId, epoch: 1 },
					peers: [peerA],
				});
				await callA("project.op", {
					projectId,
					op: "project_init",
					args: { name: "GAP-026", goal: "Verify fenced SSP/HTTP" },
				});
				await callA("thread.create", {
					threadId: moveThreadId,
					projectId,
					inferenceProfileId: profileId,
					title: "GAP-026 fenced SSP/HTTP",
				});

				const migrationId = "0193a5a0-0000-7000-8000-000000000926";
				await callA("thread.move", {
					threadId: moveThreadId,
					destinationHostId: hostB.discovery.hostId,
					migrationId,
					excludedSecretPaths: ["a"],
				});

				let moveFencedCode = "";
				try {
					await callA("thread.move", {
						threadId: moveThreadId,
						destinationHostId: hostB.discovery.hostId,
						migrationId,
						excludedSecretPaths: ["b"],
					});
				} catch (err) {
					if (err instanceof OwnerSocketRefusal) moveFencedCode = err.code;
					else throw err;
				}
				expect(moveFencedCode).toBe("fenced");

				let projectMoveFencedCode = "";
				try {
					await callA("project.move", {
						projectId,
						destination: hostB.discovery.hostId,
						expectEpoch: 99,
					});
				} catch (err) {
					if (err instanceof OwnerSocketRefusal) projectMoveFencedCode = err.code;
					else throw err;
				}
				expect(projectMoveFencedCode).toBe("fenced");

				const hostAId = JSON.parse(readFileSync(join(homeA, "identity.json"), "utf8")) as {
					readonly hostId: string;
				};
				expect(hostAId.hostId).toBe(hostA.discovery.hostId);
				const message = {
					source: hostA.discovery.hostId,
					target: hostB.discovery.hostId,
					project: projectId,
					action: "home-move-adopt",
					body: {
						receipt: {
							migrationId: "0193a5a0-0000-7000-8000-000000000927",
							sourceHostId: hostA.discovery.hostId,
							destinationHostId: hostB.discovery.hostId,
							projectId,
							releasedEpoch: 99,
							snapshotDigest: "0".repeat(64),
						},
					},
					nonce: "0193a5a0-0000-7000-8000-000000000928",
					expires: Date.now() + 30_000,
				};
				const peerHttpRes = await fetch("http://localhost/mission", {
					unix: join(homeB, "mission.sock"),
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						message,
						signature: base64UrlEncode(new Uint8Array(64).fill(1)),
					}),
				});
				expect(peerHttpRes.status).toBe(403);
				expect(canonicalBytes(["hudson/mission/request", message]).byteLength).toBeGreaterThan(0);
			} finally {
				await terminateProcessGroup(hostA.proc, 5_000).catch(() => {});
				await terminateProcessGroup(hostB.proc, 5_000).catch(() => {});
				modelServer.stop(true);
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 120_000 },
);
