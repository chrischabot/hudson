import { Database, constants as sqliteConstants } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host/daemon";
import type { HostCallError } from "@hudson/host/errors";
import { ensureHostLayoutSync } from "@hudson/host/layout";
import { checkSignedRelease, readSignedAdvisories, releaseSource } from "@hudson/host/releases";
import { activateReleaseSync, makeServiceStateManager } from "@hudson/host/service";
import {
	generateReleaseKeyPairEd25519,
	type ReleaseKeyPairEd25519,
	signAdvisories,
	signRelease,
	verifySignedAdvisories,
} from "@hudson/protocol/release-signing";
import { IdentityFactoryLive } from "@hudson/shared/identity";
import { buildWebRoomSurfaces } from "@hudson/web/build";
import * as Effect from "effect/Effect";
import {
	downloadVerifiedRelease,
	recoverInterruptedTrial,
	stopDaemon,
} from "../../apps/cli/src/host-lifecycle.ts";
import { handleUpdateRequest, makeUpdateEnvLayer } from "../../apps/update/src/main.ts";
import { killProcessGroup } from "../process-group.ts";

const CLI = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const MANAGER = new URL("./fixtures/service-manager.ts", import.meta.url).pathname;

async function seedDaemonThread(isoHome: string, threadId: string, title: string): Promise<void> {
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const rt = yield* startDaemonRuntime({
					homePath: isoHome,
					version: "0.1.0",
					reconcileIntervalMs: 60_000,
					diskPressureIntervalMs: 60_000,
					deliveryPollIntervalMs: 60_000,
					schedulerIntervalMs: 60_000,
					autoSpawnRunners: false,
				});
				yield* Effect.promise(() =>
					openOwnerSocket({
						ownerSock: rt.discovery.ownerSock,
						ownerToken: rt.discovery.ownerToken ?? "",
					})("thread.create", { threadId, title }),
				);
				yield* rt.store.checkpointTruncate;
			}),
		).pipe(Effect.provide(IdentityFactoryLive)),
	);
}
const TARGET = `${process.platform}-${process.arch}` as "darwin-arm64";
const THREAD = "thr_01J9MANT000000000000000421";
const WAL_THREAD = "thr_01J9MANT000000000000000991";

let root = "";
let userHome = "";
let home = "";
let units = "";
let ctlLog = "";
let origin = "";
let key: ReleaseKeyPairEd25519;
let keysJson = "";
let server: ReturnType<typeof Bun.serve> | undefined;
const bucket = new Map<string, Uint8Array>();

const compile = (version: string) => {
	const out = join(root, `hudson-${version}`);
	if (existsSync(out)) return out;
	const built = Bun.spawnSync([
		process.execPath,
		"build",
		"--compile",
		"--external",
		"web-tree-sitter",
		"--external",
		"web-tree-sitter/*",
		CLI,
		"--define",
		`HUDSON_VERSION="${version}"`,
		"--outfile",
		out,
	]);
	if (built.exitCode !== 0) throw new Error(built.stderr.toString());
	return out;
};

async function hudsonWithEnv(
	binary: string,
	args: readonly string[],
	envVars: {
		readonly fakebinDir: string;
		readonly homeDir: string;
		readonly userHomeDir: string;
		readonly cwd: string;
		readonly managerDir?: string;
		readonly unitsDir?: string;
		readonly originOverride?: string;
		readonly keysJsonOverride?: string;
	},
) {
	const proc = Bun.spawn([binary, ...args, "--json"], {
		cwd: envVars.cwd,
		env: {
			PATH: `${envVars.fakebinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			HOME: envVars.userHomeDir,
			HUDSON_HOME: envVars.homeDir,
			HUDSON_UPDATE_ORIGIN: envVars.originOverride ?? origin,
			HUDSON_UPDATE_PUBLIC_KEYS: envVars.keysJsonOverride ?? keysJson,
			...(envVars.managerDir !== undefined ? { FAKE_SERVICE_DIR: envVars.managerDir } : {}),
			...(envVars.unitsDir !== undefined ? { FAKE_UNIT_DIR: envVars.unitsDir } : {}),
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const line = stdout.trim().split("\n").at(-1) ?? "";
	return { code, stderr, body: line ? (JSON.parse(line) as Record<string, unknown>) : {} };
}

async function hudson(binary: string, args: readonly string[]) {
	return hudsonWithEnv(binary, args, {
		fakebinDir: join(root, "fakebin"),
		homeDir: home,
		userHomeDir: userHome,
		cwd: root,
	});
}

async function publish(version: string, artifact: Uint8Array, served = artifact) {
	const files = await signRelease({
		origin,
		version,
		minFrom: "0.1.0",
		channel: "stable",
		feedChannel: "stable",
		manifestName: "host-manifest.json",
		target: TARGET,
		artifactName: `hudson-${TARGET}`,
		artifactBytes: artifact,
		key,
		releasedAt: new Date().toISOString(),
	});
	const enc = new TextEncoder();
	bucket.set(files.artifactKey, served);
	bucket.set(files.manifestKey, enc.encode(files.manifest));
	bucket.set(files.feedKey, enc.encode(files.feed));
}

const daemon = () => JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
const owner = () => openOwnerSocket(daemon());
const service = () => JSON.parse(readFileSync(join(home, "service.json"), "utf8"));
const active = () => readlinkSync(join(home, "bin", "hudson"));

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "hh-uj21-"));
	userHome = join(root, "user-home");
	home = join(root, "home");
	units = join(root, "units");
	ctlLog = join(root, "ctl.log");
	mkdirSync(userHome, { mode: 0o700 });
	mkdirSync(join(root, "fakebin"));
	for (const tool of ["launchctl", "systemctl"]) {
		const path = join(root, "fakebin", tool);
		writeFileSync(path, `#!/bin/sh\necho "${tool} $*" >> "${ctlLog}"\n`);
		chmodSync(path, 0o755);
	}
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
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => Effect.runPromise(handleUpdateRequest(request).pipe(Effect.provide(layer))),
	});
	origin = `http://127.0.0.1:${server.port}`;
	key = await generateReleaseKeyPairEd25519("uj21-release");
	keysJson = JSON.stringify([
		{ ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: key.keyId },
	]);
}, 60_000);

afterAll(async () => {
	if (existsSync(join(home, "daemon.json"))) {
		try {
			process.kill(daemon().pid, "SIGKILL");
		} catch {}
	}
	server?.stop(true);
	await rm(root, { recursive: true, force: true });
}, 60_000);

test(
	"UJ-21: service units install and uninstall in a temporary unit directory, with a signed installer receipt that status and uninstall verify",
	async () => {
		const base = compile("0.1.0");
		for (const manager of ["systemd", "launchd"] as const) {
			writeFileSync(ctlLog, "");
			const installed = await hudson(base, [
				"service",
				"install",
				"--manager",
				manager,
				"--unit-dir",
				units,
				"--binary",
				base,
			]);
			expect(installed.code).toBe(0);
			const files = installed.body.files as string[];
			const unit = readFileSync(files[0] ?? "", "utf8");
			expect(unit).toContain(join(home, "bin", "hudson"));
			expect(unit).toContain(home);
			expect(service()).toMatchObject({ serviceManager: manager, unitPath: files[0] });
			expect(active()).toBe(join("..", "releases", "0.1.0", "hudson"));
			const receipt = {
				version: "0.1.0",
				serviceManager: manager,
				binarySha256: createHash("sha256").update(readFileSync(base)).digest("hex"),
			};
			expect(installed.body.installerReceipt).toMatchObject({ payload: receipt });
			const receiptId = (installed.body.installerReceipt as { payload: { receiptId: string } })
				.payload.receiptId;
			expect((await hudson(base, ["service", "status"])).body.installerReceipt).toEqual(
				expect.objectContaining({ ...receipt, receiptId, verified: true }),
			);
			if (manager === "launchd") {
				const path = join(home, "installer-receipt.json");
				writeFileSync(path, readFileSync(path, "utf8").replace('"0.1.0"', '"9.9.9"'));
				expect((await hudson(base, ["service", "status"])).body.installerReceipt).toMatchObject({
					version: "9.9.9",
					verified: false,
				});
			}

			const removed = await hudson(base, ["service", "uninstall"]);
			expect(removed.code).toBe(0);
			expect(removed.body.removed).toEqual(files);
			if (manager === "systemd") {
				expect(removed.body).toMatchObject({
					installerReceipt: { receiptId, verified: true },
					installerRemoval: { payload: { previousReceiptId: receiptId, purgedData: false } },
				});
				expect(existsSync(join(home, "installer-receipt.json"))).toBe(false);
				expect(JSON.parse(readFileSync(join(home, "installer-removal.json"), "utf8"))).toEqual(
					removed.body.installerRemoval,
				);
			} else {
				expect(removed.body).toMatchObject({
					installerReceipt: { receiptId, verified: false },
					installerRemoval: null,
				});
			}
			for (const file of files) expect(existsSync(file)).toBe(false);
			expect(service()).toMatchObject({ serviceManager: "detached", unitPath: null });
			const calls = readFileSync(ctlLog, "utf8").trim().split("\n");
			expect(calls).toEqual(
				manager === "systemd"
					? [
							"systemctl --user daemon-reload",
							"systemctl --user enable --now hudson-host.service",
							"systemctl --user disable --now hudson-host.service",
							"systemctl --user daemon-reload",
						]
					: [
							`launchctl bootstrap gui/${process.getuid?.()} ${files[0]}`,
							`launchctl bootout gui/${process.getuid?.()}/app.hudson.host`,
						],
			);
			if (manager === "launchd") {
				const launchctlPath = join(root, "fakebin", "launchctl");
				const loadedFlag = join(root, "launchd.loaded");
				writeFileSync(loadedFlag, "1");
				writeFileSync(
					launchctlPath,
					[
						"#!/bin/sh",
						`echo "launchctl $*" >> "${ctlLog}"`,
						`if [ "$1" = "bootstrap" ] && [ -f "${loadedFlag}" ]; then`,
						'  echo "Bootstrap failed: 5: Input/output error" >&2',
						"  exit 5",
						"fi",
						'if [ "$1" = "bootout" ]; then',
						`  if [ -f "${loadedFlag}" ]; then rm -f "${loadedFlag}"; exit 0; fi`,
						'  echo "Boot-out failed: 3: No such process" >&2',
						"  exit 3",
						"fi",
						"",
					].join("\n"),
				);
				chmodSync(launchctlPath, 0o755);
				writeFileSync(ctlLog, "");
				const reinstalled = await hudson(base, [
					"service",
					"install",
					"--manager",
					"launchd",
					"--unit-dir",
					units,
					"--binary",
					base,
				]);
				expect(reinstalled.code).toBe(0);
				expect((await hudson(base, ["service", "status"])).body.installerReceipt).toMatchObject({
					...receipt,
					verified: true,
				});
				const uid = process.getuid?.();
				expect(readFileSync(ctlLog, "utf8").trim().split("\n")).toEqual([
					`launchctl bootstrap gui/${uid} ${files[0]}`,
					`launchctl bootout gui/${uid}/app.hudson.host`,
					`launchctl bootstrap gui/${uid} ${files[0]}`,
				]);
				writeFileSync(launchctlPath, `#!/bin/sh\necho "launchctl $*" >> "${ctlLog}"\n`);
				chmodSync(launchctlPath, 0o755);
				expect((await hudson(base, ["service", "uninstall"])).code).toBe(0);
			}
		}
	},
	{ timeout: 240_000 },
);

test(
	"UJ-21: a signed build updates through a trial, a broken signed build rolls back, and a tampered build is refused",
	async () => {
		const managed = join(home, "bin", "hudson");
		if (!existsSync(managed)) {
			const base = compile("0.1.0");
			const installed = await hudson(base, [
				"service",
				"install",
				"--manager",
				"launchd",
				"--unit-dir",
				units,
				"--binary",
				base,
			]);
			expect(installed.code).toBe(0);
			const removed = await hudson(base, ["service", "uninstall"]);
			expect(removed.code).toBe(0);
		}
		const started = await hudson(managed, ["service", "start"]);
		expect(started.code).toBe(0);
		expect(daemon().version).toBe("0.1.0");
		await owner()("thread.create", { threadId: THREAD, title: "Kept across updates" });

		await publish("0.2.0", new Uint8Array(readFileSync(compile("0.2.0"))));
		expect((await hudson(managed, ["update", "check"])).body.available).toBe("0.2.0");
		const applied = await hudson(managed, ["update", "apply"]);
		expect(applied.body).toMatchObject({
			outcome: "applied",
			fromVersion: "0.1.0",
			toVersion: "0.2.0",
			verifiedKeyId: "uj21-release",
		});
		expect(applied.code).toBe(0);
		expect(daemon().version).toBe("0.2.0");
		expect(active()).toBe(join("..", "releases", "0.2.0", "hudson"));
		expect(service()).toMatchObject({
			activeVersion: "0.2.0",
			previousVersion: "0.1.0",
			pending: null,
			activeCommit: { phase: "committed", toVersion: "0.2.0" },
		});
		expect(await owner()("thread.get", { threadId: THREAD })).toMatchObject({
			thread: { title: "Kept across updates" },
		});

		await publish(
			"0.3.0",
			new TextEncoder().encode("#!/bin/sh\necho 'broken build' >&2\nexit 3\n"),
		);
		const broken = await hudson(managed, ["update", "apply", "--trial-timeout", "20000"]);
		expect(broken.code).not.toBe(0);
		expect(broken.body).toMatchObject({
			outcome: "rolled_back",
			toVersion: "0.3.0",
			activeVersion: "0.2.0",
		});
		expect(String(broken.body.reason)).toContain("exited");
		expect(String(broken.body.restoredSnapshot)).toContain("host.sqlite.pre-0.3.0");
		expect(daemon().version).toBe("0.2.0");
		expect(active()).toBe(join("..", "releases", "0.2.0", "hudson"));
		expect(service()).toMatchObject({
			activeVersion: "0.2.0",
			pending: null,
			activeCommit: {
				phase: "rolled_back",
				toVersion: "0.3.0",
				result: { status: "candidate_failed" },
			},
		});
		expect(service().activeCommit.result.stderrTail).toContain("broken build");
		expect(await owner()("thread.get", { threadId: THREAD })).toMatchObject({
			thread: { title: "Kept across updates" },
		});

		const genuine = new Uint8Array(readFileSync(compile("0.4.0")));
		const tampered = new Uint8Array(genuine);
		tampered[tampered.byteLength - 1] = (tampered[tampered.byteLength - 1] ?? 0) ^ 0xff;
		await publish("0.4.0", genuine, tampered);
		const refused = await hudson(managed, ["update", "apply"]);
		expect(refused.code).not.toBe(0);
		expect(refused.stderr).toContain("does not match signed digest");
		expect(existsSync(join(home, "releases", "0.4.0"))).toBe(false);
		expect(daemon().version).toBe("0.2.0");

		const reverted = await hudson(managed, ["update", "rollback"]);
		expect(reverted.body).toMatchObject({ outcome: "applied", toVersion: "0.1.0" });
		expect(daemon().version).toBe("0.1.0");

		const uninstalled = await hudson(managed, ["uninstall", "--purge", "--yes"]);
		expect(uninstalled.code).toBe(0);
		expect(uninstalled.body).toMatchObject({ executed: true, daemonStopped: true });
		expect(existsSync(home)).toBe(false);
	},
	{ timeout: 240_000 },
);

async function makeIsolatedEnv(
	prefix: string,
	overrides?: { readonly origin?: string; readonly keysJson?: string },
) {
	const isoRoot = await mkdtemp(join(tmpdir(), prefix));
	const isoUserHome = join(isoRoot, "user-home");
	const isoHome = join(isoRoot, "home");
	const isoUnits = join(isoRoot, "units");
	const isoManagerDir = join(isoRoot, "manager");
	const isoFakebin = join(isoRoot, "fakebin");
	mkdirSync(isoUserHome, { mode: 0o700 });
	mkdirSync(isoManagerDir, { recursive: true });
	mkdirSync(isoFakebin, { mode: 0o755 });
	for (const tool of ["launchctl", "systemctl"]) {
		const path = join(isoFakebin, tool);
		writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${MANAGER}" ${tool} "$@"\n`);
		chmodSync(path, 0o755);
	}
	const runCli = (binary: string, args: readonly string[], cwd = isoRoot) =>
		hudsonWithEnv(binary, args, {
			fakebinDir: isoFakebin,
			homeDir: isoHome,
			userHomeDir: isoUserHome,
			cwd,
			managerDir: isoManagerDir,
			unitsDir: isoUnits,
			...(overrides?.origin !== undefined ? { originOverride: overrides.origin } : {}),
			...(overrides?.keysJson !== undefined ? { keysJsonOverride: overrides.keysJson } : {}),
		});
	return { isoRoot, isoUserHome, isoHome, isoUnits, isoManagerDir, isoFakebin, runCli };
}

function readDaemonRecord(homeDir: string) {
	return JSON.parse(readFileSync(join(homeDir, "daemon.json"), "utf8")) as {
		pid: number;
		version: string;
		ownerSock: string;
		ownerToken: string;
	};
}

function pidAlive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test(
	"BUG-CORE-01: uncheckpointed WAL-only rows after SIGKILL survive pretrial snapshot and rollback when candidate corrupts host.sqlite",
	async () => {
		const env = await makeIsolatedEnv("hh-p011-wal-");
		const base = compile("0.2.0");
		const killDaemonIfPresent = () => {
			const daemonPath = join(env.isoHome, "daemon.json");
			if (existsSync(daemonPath)) {
				try {
					const rec = readDaemonRecord(env.isoHome);
					process.kill(rec.pid, "SIGKILL");
				} catch {}
			}
			const mgrPath = join(env.isoManagerDir, "manager.json");
			if (existsSync(mgrPath)) {
				try {
					const mgr = JSON.parse(readFileSync(mgrPath, "utf8")) as { pid?: number };
					if (mgr.pid !== undefined) process.kill(mgr.pid, "SIGKILL");
				} catch {}
			}
		};
		try {
			const installed = await env.runCli(base, [
				"service",
				"install",
				"--manager",
				process.platform === "darwin" ? "launchd" : "systemd",
				"--unit-dir",
				env.isoUnits,
				"--binary",
				base,
			]);
			expect(installed.code, installed.stderr).toBe(0);
			const managed = join(env.isoHome, "bin", "hudson");
			const startDeadline = performance.now() + 30_000;
			let beforeKill: ReturnType<typeof readDaemonRecord> | undefined;
			while (performance.now() < startDeadline) {
				if (existsSync(join(env.isoHome, "daemon.json"))) {
					const rec = readDaemonRecord(env.isoHome);
					const ok = await openOwnerSocket(rec)("host.identity", {}).then(
						() => true,
						() => false,
					);
					if (ok) {
						beforeKill = rec;
						break;
					}
				}
				await Bun.sleep(100);
			}
			expect(beforeKill).toBeDefined();
			if (!beforeKill) throw new Error("Daemon did not start");

			await openOwnerSocket(beforeKill)("thread.create", {
				threadId: WAL_THREAD,
				title: "WAL-only sentinel",
			});

			process.kill(beforeKill.pid, "SIGKILL");
			const deadline = performance.now() + 10_000;
			while (pidAlive(beforeKill.pid) && performance.now() < deadline) {
				await Bun.sleep(25);
			}
			expect(pidAlive(beforeKill.pid)).toBe(false);

			const dbPath = join(env.isoHome, "host.sqlite");
			const walPath = `${dbPath}-wal`;
			expect(existsSync(walPath)).toBe(true);
			expect(statSync(walPath).size).toBeGreaterThan(0);

			const uri = pathToFileURL(dbPath);
			uri.searchParams.set("immutable", "1");
			const immutableDb = new Database(
				uri.href,
				sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
			);
			let rowInMainDb: unknown = null;
			try {
				const hasThreads = immutableDb
					.query<{ n: number }, []>(
						"SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'threads'",
					)
					.get();
				if ((hasThreads?.n ?? 0) > 0) {
					rowInMainDb = immutableDb
						.query<{ thread_id: string }, [string]>(
							"SELECT thread_id FROM threads WHERE thread_id = ?",
						)
						.get(WAL_THREAD);
				}
			} finally {
				immutableDb.close();
			}
			expect(rowInMainDb).toBeNull();

			await publish(
				"0.3.1",
				new TextEncoder().encode(
					`#!/bin/sh\nprintf 'CORRUPTED_BY_CANDIDATE' > "$HUDSON_HOME/host.sqlite"\necho 'candidate corrupted host db' >&2\nexit 3\n`,
				),
			);
			const rolled = await env.runCli(managed, ["update", "apply", "--trial-timeout", "20000"]);
			expect(rolled.code).not.toBe(0);
			expect(rolled.body).toMatchObject({
				outcome: "rolled_back",
				toVersion: "0.3.1",
				activeVersion: "0.2.0",
			});
			expect(String(rolled.body.restoredSnapshot)).toContain("host.sqlite.pre-0.3.1");

			const restoredDeadline = performance.now() + 30_000;
			let restoredDaemon: ReturnType<typeof readDaemonRecord> | undefined;
			while (performance.now() < restoredDeadline) {
				if (existsSync(join(env.isoHome, "daemon.json"))) {
					const rec = readDaemonRecord(env.isoHome);
					if (rec.version === "0.2.0") {
						const ok = await openOwnerSocket(rec)("host.identity", {}).then(
							() => true,
							() => false,
						);
						if (ok) {
							restoredDaemon = rec;
							break;
						}
					}
				}
				await Bun.sleep(100);
			}
			expect(restoredDaemon).toBeDefined();
			if (!restoredDaemon) throw new Error("Restored daemon did not start");
			expect(
				await openOwnerSocket(restoredDaemon)("thread.get", { threadId: WAL_THREAD }),
			).toMatchObject({
				thread: { title: "WAL-only sentinel" },
			});

			killDaemonIfPresent();
			const deadlineAfter = performance.now() + 10_000;
			while (pidAlive(restoredDaemon.pid) && performance.now() < deadlineAfter) {
				await Bun.sleep(25);
			}
			const verifyDb = new Database(dbPath, { strict: true, readonly: true });
			try {
				const integrity = verifyDb
					.query<{ integrity_check: string }, []>("PRAGMA integrity_check")
					.all();
				expect(integrity).toEqual([{ integrity_check: "ok" }]);
			} finally {
				verifyDb.close();
			}
		} finally {
			killDaemonIfPresent();
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"BUG-CORE-01: held shared service lease causes pretrial snapshot and rollback to fail with busy and leave zero temp artifacts",
	async () => {
		const env = await makeIsolatedEnv("hh-p011-busy-");
		const children: ReturnType<typeof Bun.spawn>[] = [];
		const lockModuleUrl = import.meta.resolve("@hudson/store/lock");
		const spawnLeaseHolder = async (dbPath: string) => {
			const script = [
				`import { acquireServiceLeaseSync } from ${JSON.stringify(lockModuleUrl)};`,
				'const lease = acquireServiceLeaseSync(process.env.TARGET_DB ?? "", "shared");',
				'process.stdout.write("LOCKED\\n");',
				"await new Promise(() => {});",
				"lease.release();",
			].join("\n");
			const proc = Bun.spawn([process.execPath, "-e", script], {
				cwd: process.cwd(),
				env: { ...process.env, TARGET_DB: dbPath },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			children.push(proc);
			const reader = proc.stdout.getReader();
			let buf = "";
			const dec = new TextDecoder();
			while (!buf.includes("LOCKED\n")) {
				const chunk = await reader.read();
				if (chunk.done)
					throw new Error(`Lease holder exited early: ${await new Response(proc.stderr).text()}`);
				buf += dec.decode(chunk.value, { stream: true });
			}
			reader.releaseLock();
			return proc;
		};
		try {
			const { layout } = ensureHostLayoutSync(env.isoHome);
			await seedDaemonThread(env.isoHome, "thr_01J9MANT00000000000000BUS1", "Busy snapshot seed");
			const svcMgr = makeServiceStateManager(layout, { activeVersion: "0.2.0" });
			await Effect.runPromise(
				svcMgr.stageUpdate({
					trialId: "trial-busy-1",
					toVersion: "0.3.0",
					manifestSha256: "a".repeat(64),
					requestedBy: "cli",
				}),
			);
			await Effect.runPromise(svcMgr.beginStopping("trial-busy-1"));

			const holder1 = await spawnLeaseHolder(layout.hostDb);
			const snapErr = await Effect.runPromise(
				Effect.flip(svcMgr.createPretrialSnapshotAndStartTrial({ trialId: "trial-busy-1" })),
			);
			expect(snapErr._tag).toBe("HostCallError");
			expect(snapErr.code).toBe("busy");
			const backupsDir = join(env.isoHome, "backups");
			const backupEntries = existsSync(backupsDir) ? readdirSync(backupsDir) : [];
			expect(backupEntries.filter((name) => name.includes(".tmp-"))).toEqual([]);
			holder1.kill("SIGKILL");
			await holder1.exited;

			const started = await Effect.runPromise(
				svcMgr.createPretrialSnapshotAndStartTrial({ trialId: "trial-busy-1" }),
			);
			expect(existsSync(started.snapshot.snapshotPath)).toBe(true);

			const holder2 = await spawnLeaseHolder(layout.hostDb);
			const rbErr = await Effect.runPromise(
				Effect.flip(
					svcMgr.rollbackTrial({
						trialId: "trial-busy-1",
						status: "candidate_failed",
						stderrTail: "",
					}),
				),
			);
			expect(rbErr._tag).toBe("HostCallError");
			expect(rbErr.code).toBe("busy");
			expect(readdirSync(env.isoHome).filter((name) => name.includes(".rollback-tmp"))).toEqual([]);
			holder2.kill("SIGKILL");
			await holder2.exited;
		} finally {
			for (const child of children) {
				try {
					child.kill("SIGKILL");
				} catch {}
			}
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"BUG-CORE-01: corrupt service.json surfaces typed HostCallError instead of unhandled defects",
	async () => {
		const env = await makeIsolatedEnv("hh-p011-corrupt-json-");
		const base = compile("0.2.0");
		try {
			const { layout } = ensureHostLayoutSync(env.isoHome);
			writeFileSync(layout.serviceJson, "{corrupt-service-json");
			const svcMgr = makeServiceStateManager(layout, { activeVersion: "0.2.0" });

			const operations: readonly Effect.Effect<unknown, HostCallError>[] = [
				svcMgr.loadState(),
				svcMgr.stageUpdate({
					trialId: "trial-corrupt-1",
					toVersion: "0.3.0",
					manifestSha256: "b".repeat(64),
					requestedBy: "cli",
				}),
				svcMgr.beginStopping("trial-corrupt-1"),
				svcMgr.createPretrialSnapshotAndStartTrial({ trialId: "trial-corrupt-1" }),
				svcMgr.markPrepared("trial-corrupt-1"),
				svcMgr.commitTrial("trial-corrupt-1"),
				svcMgr.rollbackTrial({
					trialId: "trial-corrupt-1",
					status: "crashed",
					stderrTail: "",
				}),
			];

			for (const op of operations) {
				const err = await Effect.runPromise(Effect.flip(op));
				expect(err._tag).toBe("HostCallError");
				expect(err.code).toBe("invalid");
			}

			const cliRes = await env.runCli(base, ["service", "status"]);
			expect(cliRes.code).not.toBe(0);
		} finally {
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"BUG-CORE-01: rejected StartTrial transition or corrupt host.sqlite cleans all temporary snapshot files",
	async () => {
		const env = await makeIsolatedEnv("hh-p011-cleanup-");
		try {
			const { layout } = ensureHostLayoutSync(env.isoHome);
			await seedDaemonThread(env.isoHome, "thr_01J9MANT00000000000000CLN1", "Clean snapshot seed");
			const svcMgr = makeServiceStateManager(layout, { activeVersion: "0.2.0" });
			await Effect.runPromise(
				svcMgr.stageUpdate({
					trialId: "trial-clean-1",
					toVersion: "0.3.2",
					manifestSha256: "c".repeat(64),
					requestedBy: "cli",
				}),
			);

			const rejectedErr = await Effect.runPromise(
				Effect.flip(svcMgr.createPretrialSnapshotAndStartTrial({ trialId: "trial-clean-1" })),
			);
			expect(rejectedErr._tag).toBe("HostCallError");
			expect(rejectedErr.code).toBe("invalid");
			const backupsDir = join(env.isoHome, "backups");
			expect(readdirSync(backupsDir)).toEqual([]);

			await Effect.runPromise(svcMgr.beginStopping("trial-clean-1"));
			writeFileSync(layout.hostDb, "NOT_A_VALID_SQLITE_DATABASE");
			const corruptErr = await Effect.runPromise(
				Effect.flip(svcMgr.createPretrialSnapshotAndStartTrial({ trialId: "trial-clean-1" })),
			);
			expect(corruptErr._tag).toBe("HostCallError");
			expect(corruptErr.code).toBe("invalid");
			expect(readdirSync(backupsDir)).toEqual([]);
		} finally {
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

async function makePerTestReleaseServer() {
	const isoBucket = new Map<string, Uint8Array>();
	let artifactRequests = 0;
	let customFetch: ((request: Request) => Response | Promise<Response> | undefined) | undefined;
	const object = (k: string, bytes: Uint8Array) => ({
		httpEtag: `"${k.length}-${bytes.byteLength}"`,
		size: bytes.byteLength,
	});
	const layer = makeUpdateEnvLayer({
		RELEASES: {
			async get(k, options) {
				const bytes = isoBucket.get(k);
				if (bytes === undefined) return null;
				const slice = options
					? bytes.subarray(options.range.offset, options.range.offset + options.range.length)
					: bytes;
				return { ...object(k, bytes), body: new Blob([new Uint8Array(slice)]).stream() };
			},
			async head(k) {
				const bytes = isoBucket.get(k);
				return bytes === undefined ? null : object(k, bytes);
			},
		},
		DESKTOP_FEEDS: { prepare: () => ({ bind: () => ({ first: async () => null }) }) },
	});
	const isoServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const pathname = new URL(request.url).pathname;
			if (pathname.startsWith("/releases/") && !pathname.endsWith(".json")) {
				artifactRequests += 1;
			}
			const override = customFetch ? await customFetch(request) : undefined;
			if (override !== undefined) return override;
			return Effect.runPromise(handleUpdateRequest(request).pipe(Effect.provide(layer)));
		},
	});
	const isoOrigin = `http://127.0.0.1:${isoServer.port}`;
	const isoKey = await generateReleaseKeyPairEd25519("p020-test");
	const isoKeysJson = JSON.stringify([
		{ ...(await crypto.subtle.exportKey("jwk", isoKey.publicKey)), kid: isoKey.keyId },
	]);
	const enc = new TextEncoder();
	const publishSigned = async (
		version: string,
		artifact: Uint8Array,
		options?: {
			readonly artifactOrigin?: string;
			readonly signingKey?: ReleaseKeyPairEd25519;
			readonly mutateManifest?: (manifestJson: string) => string;
			readonly minFrom?: string;
		},
	) => {
		const files = await signRelease({
			origin: options?.artifactOrigin ?? isoOrigin,
			version,
			minFrom: options?.minFrom ?? "0.1.0",
			channel: "stable",
			feedChannel: "stable",
			manifestName: "host-manifest.json",
			target: TARGET,
			artifactName: `hudson-${TARGET}`,
			artifactBytes: artifact,
			key: options?.signingKey ?? isoKey,
			releasedAt: new Date().toISOString(),
		});
		const feedFiles =
			options?.artifactOrigin !== undefined
				? await signRelease({
						origin: isoOrigin,
						version,
						minFrom: options?.minFrom ?? "0.1.0",
						channel: "stable",
						feedChannel: "stable",
						manifestName: "host-manifest.json",
						target: TARGET,
						artifactName: `hudson-${TARGET}`,
						artifactBytes: artifact,
						key: options?.signingKey ?? isoKey,
						releasedAt: new Date().toISOString(),
					})
				: files;
		const manifestText = options?.mutateManifest
			? options.mutateManifest(files.manifest)
			: files.manifest;
		isoBucket.set(feedFiles.artifactKey, artifact);
		isoBucket.set(feedFiles.manifestKey, enc.encode(manifestText));
		isoBucket.set(feedFiles.feedKey, enc.encode(feedFiles.feed));
		return feedFiles;
	};
	return {
		bucket: isoBucket,
		server: isoServer,
		origin: isoOrigin,
		key: isoKey,
		keysJson: isoKeysJson,
		artifactRequests: () => artifactRequests,
		resetArtifactRequests: () => {
			artifactRequests = 0;
		},
		setCustomFetch: (
			handler: ((request: Request) => Response | Promise<Response> | undefined) | undefined,
		) => {
			customFetch = handler;
		},
		publishSigned,
	};
}

function killIsolatedDaemons(env: { readonly isoHome: string; readonly isoManagerDir: string }) {
	const daemonPath = join(env.isoHome, "daemon.json");
	if (existsSync(daemonPath)) {
		try {
			const rec = readDaemonRecord(env.isoHome);
			killProcessGroup(rec.pid, "SIGKILL");
		} catch {}
	}
	const mgrPath = join(env.isoManagerDir, "manager.json");
	if (existsSync(mgrPath)) {
		try {
			const mgr = JSON.parse(readFileSync(mgrPath, "utf8")) as { pid?: number };
			if (mgr.pid !== undefined) killProcessGroup(mgr.pid, "SIGKILL");
		} catch {}
	}
}

async function waitForIsolatedDaemon(isoHome: string, expectedVersion: string) {
	const deadline = performance.now() + 30_000;
	while (performance.now() < deadline) {
		if (existsSync(join(isoHome, "daemon.json"))) {
			const rec = readDaemonRecord(isoHome);
			if (rec.version === expectedVersion) {
				const ok = await openOwnerSocket(rec)("host.identity", {}).then(
					() => true,
					() => false,
				);
				if (ok) return rec;
			}
		}
		await Bun.sleep(100);
	}
	throw new Error(`Daemon version ${expectedVersion} did not become ready in ${isoHome}`);
}

async function stageOwnerRoomsFixture(destDir: string) {
	const prebuilt = new URL("../../apps/cli/dist/owner-rooms", import.meta.url).pathname;
	if (
		existsSync(join(prebuilt, "web", "room-assets.json")) &&
		existsSync(join(prebuilt, "desktop", "room-assets.json")) &&
		existsSync(join(prebuilt, "mobile", "room-assets.json"))
	) {
		cpSync(prebuilt, destDir, { recursive: true, force: true });
		return;
	}
	const results = await buildWebRoomSurfaces({
		web: join(destDir, "web"),
		desktop: join(destDir, "desktop"),
		mobile: join(destDir, "mobile"),
	});
	await Promise.all(
		(["web", "desktop", "mobile"] as const).map((surface) =>
			Bun.write(
				join(destDir, surface, "room-assets.json"),
				JSON.stringify({ outputFiles: results[surface].outputFiles }),
			),
		),
	);
}

test(
	"SEC-CORE-11: tampered manifest signature causes checkSignedRelease, downloadVerifiedRelease, and update CLI to fail with 0 HTTP requests to artifact.url",
	async () => {
		const srv = await makePerTestReleaseServer();
		const env = await makeIsolatedEnv("hh-p020-tampered-", {
			origin: srv.origin,
			keysJson: srv.keysJson,
		});
		const base = compile("0.1.0");
		try {
			const files = await srv.publishSigned("0.5.0", new TextEncoder().encode("payload-0.5.0"), {
				mutateManifest: (raw) => {
					const parsed = JSON.parse(raw) as { manifest: { notes: string } };
					parsed.manifest.notes = "tampered-notes";
					return JSON.stringify(parsed);
				},
			});
			const source = releaseSource({ origin: srv.origin, keysJson: srv.keysJson });
			expect(source).toBeDefined();
			if (!source) throw new Error("Missing releaseSource");

			const checkErr = await Effect.runPromise(Effect.flip(checkSignedRelease(source, "0.1.0")));
			expect(checkErr.code).toBe("not_authorised");
			expect(checkErr.message).toMatch(/signature/i);
			expect(srv.artifactRequests()).toBe(0);

			const { layout } = ensureHostLayoutSync(env.isoHome);
			const dec = new TextDecoder();
			const envelope = JSON.parse(
				dec.decode(srv.bucket.get(files.manifestKey) ?? new Uint8Array()),
			) as {
				manifest: Parameters<typeof downloadVerifiedRelease>[1]["manifest"];
				signature: string;
			};
			const feedEnvelope = JSON.parse(
				dec.decode(srv.bucket.get(files.feedKey) ?? new Uint8Array()),
			) as { feed: Parameters<typeof downloadVerifiedRelease>[1]["feed"] };
			const tamperedOffered = {
				origin: srv.origin,
				version: "0.5.0",
				feed: feedEnvelope.feed,
				manifest: envelope.manifest,
				signature: envelope.signature,
				artifactUrl: `${srv.origin}/${files.artifactKey}`,
			};
			await expect(
				downloadVerifiedRelease(layout, tamperedOffered, {
					origin: srv.origin,
					channel: "stable",
					keysJson: srv.keysJson,
					currentVersion: "0.1.0",
				}),
			).rejects.toThrow(/signature/i);
			expect(srv.artifactRequests()).toBe(0);

			const checkCli = await env.runCli(base, ["update", "check"]);
			expect(checkCli.code).not.toBe(0);
			expect(checkCli.stderr).toMatch(/signature/i);
			expect(srv.artifactRequests()).toBe(0);

			const applyCli = await env.runCli(base, ["update", "apply"]);
			expect(applyCli.code).not.toBe(0);
			expect(applyCli.stderr).toMatch(/signature/i);
			expect(srv.artifactRequests()).toBe(0);
			expect(existsSync(join(env.isoHome, "releases", "0.5.0"))).toBe(false);
		} finally {
			srv.server.stop(true);
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"SEC-CORE-11: cross-origin, non-loopback http://, userinfo URLs, 302 redirects, and oversized streams are rejected pre-completion",
	async () => {
		const srv = await makePerTestReleaseServer();
		const env = await makeIsolatedEnv("hh-p020-url-cap-", {
			origin: srv.origin,
			keysJson: srv.keysJson,
		});
		const base = compile("0.1.0");
		let targetHits = 0;
		const foreignServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				targetHits += 1;
				return new Response("foreign-payload");
			},
		});
		try {
			const source = releaseSource({ origin: srv.origin, keysJson: srv.keysJson });
			if (!source) throw new Error("Missing releaseSource");
			const { layout } = ensureHostLayoutSync(env.isoHome);
			const smallBytes = new TextEncoder().encode(
				"valid-64-bytes-payload-for-url-and-stream-cap-check-0123456789ab",
			);

			const badOrigins = [
				`http://127.0.0.1:${foreignServer.port}`,
				"http://updates.example.com",
				`http://user:pass@127.0.0.1:${srv.server.port}`,
			];
			for (const badOrigin of badOrigins) {
				srv.resetArtifactRequests();
				targetHits = 0;
				await srv.publishSigned("0.6.0", smallBytes, { artifactOrigin: badOrigin });
				const checkErr = await Effect.runPromise(Effect.flip(checkSignedRelease(source, "0.1.0")));
				expect(checkErr.code).toBe("not_authorised");
				const cliRes = await env.runCli(base, ["update", "apply"]);
				expect(cliRes.code).not.toBe(0);
				expect(targetHits).toBe(0);
				expect(srv.artifactRequests()).toBe(0);
			}

			srv.resetArtifactRequests();
			targetHits = 0;
			const redirectFiles = await srv.publishSigned("0.6.1", smallBytes);
			srv.setCustomFetch((request) => {
				if (new URL(request.url).pathname === `/${redirectFiles.artifactKey}`) {
					return new Response(null, {
						status: 302,
						headers: { Location: `http://127.0.0.1:${foreignServer.port}/redirected` },
					});
				}
				return undefined;
			});
			const redirectCli = await env.runCli(base, ["update", "apply"]);
			expect(redirectCli.code).not.toBe(0);
			expect(targetHits).toBe(0);

			let chunksSent = 0;
			const oversizedFiles = await srv.publishSigned("0.6.2", smallBytes);
			srv.setCustomFetch((request) => {
				if (new URL(request.url).pathname === `/${oversizedFiles.artifactKey}`) {
					const stream = new ReadableStream<Uint8Array>({
						async pull(controller) {
							chunksSent += 1;
							controller.enqueue(new Uint8Array(4096).fill(0x58));
							await Bun.sleep(5);
						},
					});
					return new Response(stream, {
						headers: { "Content-Type": "application/octet-stream" },
					});
				}
				return undefined;
			});
			const offered = await Effect.runPromise(checkSignedRelease(source, "0.1.0"));
			expect(offered).toBeDefined();
			if (!offered) throw new Error("Expected offered release");
			await expect(
				downloadVerifiedRelease(layout, offered, {
					origin: srv.origin,
					channel: "stable",
					keysJson: srv.keysJson,
					currentVersion: "0.1.0",
				}),
			).rejects.toThrow(/exceeded maximum size/i);
			expect(chunksSent).toBeGreaterThan(0);
			expect(chunksSent).toBeLessThan(8);
			expect(existsSync(join(env.isoHome, "releases", "0.6.2"))).toBe(false);
		} finally {
			foreignServer.stop(true);
			srv.server.stop(true);
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"SEC-CORE-11: expired and regressed signed advisories.json are rejected",
	async () => {
		const srv = await makePerTestReleaseServer();
		const env = await makeIsolatedEnv("hh-p020-advisories-", {
			origin: srv.origin,
			keysJson: srv.keysJson,
		});
		const base = compile("0.1.0");
		try {
			await srv.publishSigned("0.5.0", new TextEncoder().encode("ok-0.5.0"));
			const enc = new TextEncoder();
			const now = Date.now();
			const expiredSigned = await signAdvisories(
				{
					advisories: [{ kind: "package", name: "hudson", version: "0.1.0" }],
					issuedAt: new Date(now - 120_000).toISOString(),
					expiresAt: new Date(now - 60_000).toISOString(),
					sequence: 5,
				},
				srv.key.privateKey,
			);
			srv.bucket.set("advisories.json", enc.encode(expiredSigned.json));
			srv.bucket.set("advisories.json.sig", expiredSigned.signature);

			const expiredCli = await env.runCli(base, ["update", "check"]);
			expect(expiredCli.code).not.toBe(0);
			expect(expiredCli.stderr).toMatch(/expired/i);

			const t0 = now + 10_000;
			const freshSigned = await signAdvisories(
				{
					advisories: [{ kind: "package", name: "hudson", version: "0.1.0" }],
					issuedAt: t0,
					expiresAt: t0 + 300_000,
					sequence: 10,
				},
				srv.key.privateKey,
			);
			srv.bucket.set("advisories.json", enc.encode(freshSigned.json));
			srv.bucket.set("advisories.json.sig", freshSigned.signature);

			const source = releaseSource({ origin: srv.origin, keysJson: srv.keysJson });
			if (!source) throw new Error("Missing releaseSource");
			expect(await Effect.runPromise(readSignedAdvisories(source, { nowMs: t0 }))).toEqual([
				{ kind: "package", name: "hudson", version: "0.1.0" },
			]);

			const regressedSigned = await signAdvisories(
				{
					advisories: [{ kind: "package", name: "hudson", version: "0.1.0" }],
					issuedAt: t0 - 10_000,
					expiresAt: t0 + 300_000,
					sequence: 9,
				},
				srv.key.privateKey,
			);
			const regressedErr = await Effect.runPromise(
				Effect.flip(
					verifySignedAdvisories({
						advisories: JSON.parse(regressedSigned.json),
						signature: regressedSigned.signature,
						trustedPublicKeys: source.keys,
						nowMs: t0,
						lastSeenIssuedAtMs: t0,
						minSequence: 10,
					}),
				),
			);
			expect(regressedErr.code).toBe("downgrade_rejected");
		} finally {
			srv.server.stop(true);
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"TEST-05: compiled service install with symlinked --binary and non-repo cwd resolves realpath and stages owner-rooms/",
	async () => {
		const env = await makeIsolatedEnv("hh-p020-symlink-install-");
		const base = compile("0.1.0");
		try {
			const distDir = join(env.isoRoot, "dist");
			const binLinkDir = join(env.isoRoot, "bin-link");
			mkdirSync(distDir, { recursive: true });
			mkdirSync(binLinkDir, { recursive: true });
			const realBinary = join(distDir, "hudson-0.1.0");
			cpSync(base, realBinary);
			chmodSync(realBinary, 0o755);
			await stageOwnerRoomsFixture(join(distDir, "owner-rooms"));
			const symlinkedBinary = join(binLinkDir, "hudson");
			symlinkSync(realBinary, symlinkedBinary);

			const installed = await env.runCli(
				symlinkedBinary,
				[
					"service",
					"install",
					"--manager",
					process.platform === "darwin" ? "launchd" : "systemd",
					"--unit-dir",
					env.isoUnits,
					"--binary",
					symlinkedBinary,
				],
				tmpdir(),
			);
			expect(installed.code, installed.stderr).toBe(0);
			for (const surface of ["web", "desktop", "mobile"] as const) {
				expect(
					existsSync(
						join(env.isoHome, "releases", "0.1.0", "owner-rooms", surface, "room-assets.json"),
					),
				).toBe(true);
			}
			expect(realpathSync(join(env.isoHome, "bin", "hudson"))).toBe(
				realpathSync(join(env.isoHome, "releases", "0.1.0", "hudson")),
			);
		} finally {
			killIsolatedDaemons(env);
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"TEST-05: update apply and downloadVerifiedRelease from non-repo cwd stage owner-rooms/ and serve room HTML",
	async () => {
		const srv = await makePerTestReleaseServer();
		const env = await makeIsolatedEnv("hh-p020-apply-rooms-", {
			origin: srv.origin,
			keysJson: srv.keysJson,
		});
		const base01 = compile("0.1.0");
		const base02 = compile("0.2.0");
		try {
			const distDir = join(env.isoRoot, "dist");
			mkdirSync(distDir, { recursive: true });
			const realBinary = join(distDir, "hudson-0.1.0");
			cpSync(base01, realBinary);
			chmodSync(realBinary, 0o755);
			await stageOwnerRoomsFixture(join(distDir, "owner-rooms"));

			const installed = await env.runCli(
				realBinary,
				[
					"service",
					"install",
					"--manager",
					process.platform === "darwin" ? "launchd" : "systemd",
					"--unit-dir",
					env.isoUnits,
					"--binary",
					realBinary,
				],
				tmpdir(),
			);
			expect(installed.code, installed.stderr).toBe(0);
			await waitForIsolatedDaemon(env.isoHome, "0.1.0");

			await srv.publishSigned("0.2.0", new Uint8Array(readFileSync(base02)));
			const managed = join(env.isoHome, "bin", "hudson");
			const applied = await env.runCli(managed, ["update", "apply"], tmpdir());
			expect(applied.code, applied.stderr).toBe(0);
			expect(applied.body).toMatchObject({ outcome: "applied", toVersion: "0.2.0" });
			for (const surface of ["web", "desktop", "mobile"] as const) {
				expect(
					existsSync(
						join(env.isoHome, "releases", "0.2.0", "owner-rooms", surface, "room-assets.json"),
					),
				).toBe(true);
			}

			const updatedDaemon = await waitForIsolatedDaemon(env.isoHome, "0.2.0");
			const ownerClient = openOwnerSocket(updatedDaemon);
			const hostIdentity = (await ownerClient("host.identity", {})) as { hostId: string };
			const created = (await ownerClient("project.create", { name: "NonRepoRoom" })) as {
				project: { projectId: string };
			};
			const opsThreadId = "thr_01J9MANT000000000000000204";
			const roomThreadId = "thr_01J9MANT000000000000000205";
			await ownerClient("mission.network.configure", {
				projectId: created.project.projectId,
				profileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
				homeHostId: hostIdentity.hostId,
				ops: { threadId: opsThreadId, hostId: hostIdentity.hostId, epoch: 1 },
				peers: [],
			});
			await ownerClient("project.op", {
				projectId: created.project.projectId,
				op: "project_init",
				args: { name: "NonRepoRoom", goal: "Verify staged owner-rooms" },
			});
			await ownerClient("thread.create", {
				threadId: roomThreadId,
				projectId: created.project.projectId,
				kind: "project",
				role: "project-manager",
				inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
				title: "NonRepoRoom",
			});
			const seat = (await ownerClient("project.op", {
				projectId: created.project.projectId,
				op: "executive_principal_set",
				args: {
					role: "manager",
					threadId: roomThreadId,
					audience: ["owner", "manager"],
					placement: { hostId: hostIdentity.hostId, epoch: 1 },
				},
			})) as { status?: string; code?: string };
			expect(seat.status).toBe("applied");
			const opened = (await ownerClient("room.open", { scope: created.project.projectId })) as {
				url: string;
			};
			const roomRes = await fetch(opened.url);
			expect(roomRes.status).toBe(200);
			const roomHtml = await roomRes.text();
			expect(roomHtml.toLowerCase()).toContain("<!doctype html");

			const source = releaseSource({ origin: srv.origin, keysJson: srv.keysJson });
			if (!source) throw new Error("Missing releaseSource");
			await srv.publishSigned("0.2.1", new Uint8Array(readFileSync(base02)));
			const offered = await Effect.runPromise(checkSignedRelease(source, "0.2.0"));
			expect(offered).toBeDefined();
			if (!offered) throw new Error("Expected offered 0.2.1");
			const { layout } = ensureHostLayoutSync(env.isoHome);
			const staged = await downloadVerifiedRelease(layout, offered, {
				origin: srv.origin,
				channel: "stable",
				keysJson: srv.keysJson,
				currentVersion: "0.2.0",
			});
			expect(staged.version).toBe("0.2.1");
			expect(
				existsSync(
					join(env.isoHome, "releases", "0.2.1", "owner-rooms", "web", "room-assets.json"),
				),
			).toBe(true);
		} finally {
			killIsolatedDaemons(env);
			srv.server.stop(true);
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"TEST-05: recoverInterruptedTrial rolls back active pending trial after candidate exit and restores pretrial host.sqlite snapshot and symlink",
	async () => {
		const env = await makeIsolatedEnv("hh-p020-recover-trial-");
		const base01 = compile("0.1.0");
		const base02 = compile("0.2.0");
		try {
			const { layout } = ensureHostLayoutSync(env.isoHome);
			const bin01 = new Uint8Array(readFileSync(base01));
			const bin02 = new Uint8Array(readFileSync(base02));
			const { installReleaseBinarySync } = await import("@hudson/host/service");
			installReleaseBinarySync(layout, "0.1.0", bin01);
			installReleaseBinarySync(layout, "0.2.0", bin02);
			activateReleaseSync(layout, "0.1.0");

			await seedDaemonThread(
				env.isoHome,
				"thr_01J9MANT00000000000000TRL1",
				"Pre-trial snapshot intact",
			);

			const svcMgr = makeServiceStateManager(layout, { activeVersion: "0.1.0" });
			await Effect.runPromise(
				svcMgr.stageUpdate({
					trialId: "trial-interrupted-1",
					toVersion: "0.2.0",
					manifestSha256: "d".repeat(64),
					requestedBy: "cli",
				}),
			);
			await Effect.runPromise(svcMgr.beginStopping("trial-interrupted-1"));
			await Effect.runPromise(
				svcMgr.createPretrialSnapshotAndStartTrial({ trialId: "trial-interrupted-1" }),
			);
			activateReleaseSync(layout, "0.2.0");
			writeFileSync(layout.hostDb, "CORRUPTED_BEFORE_COMMIT");

			const exitedProc = Bun.spawn([process.execPath, "-e", "process.exit(0)"], {
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			});
			await exitedProc.exited;
			writeFileSync(
				layout.daemonJson,
				JSON.stringify({
					pid: exitedProc.pid,
					version: "0.2.0",
					ownerSock: join(env.isoHome, "owner.sock"),
					ownerToken: "dead-token",
				}),
			);

			const statusRes = await env.runCli(base01, ["update", "status"]);
			expect(statusRes.code, statusRes.stderr).toBe(0);
			expect(statusRes.body).toMatchObject({
				action: "status",
				pending: { trialId: "trial-interrupted-1", phase: "trial" },
			});
			expect(readlinkSync(join(env.isoHome, "bin", "hudson"))).toBe(
				join("..", "releases", "0.2.0", "hudson"),
			);

			const recovered = await recoverInterruptedTrial(layout, "0.1.0");
			expect(recovered).toBeDefined();
			expect(recovered?.trialId).toBe("trial-interrupted-1");
			expect(String(recovered?.restoredSnapshot)).toContain("host.sqlite.pre-0.2.0");

			const stateAfter = JSON.parse(readFileSync(layout.serviceJson, "utf8")) as {
				activeVersion: string;
				pending: unknown;
				activeCommit: { phase: string; result?: { status: string } } | null;
			};
			expect(stateAfter.activeVersion).toBe("0.1.0");
			expect(stateAfter.pending).toBeNull();
			expect(stateAfter.activeCommit?.phase).toBe("rolled_back");
			expect(stateAfter.activeCommit?.result?.status).toBe("launcher_interrupted");
			expect(readlinkSync(join(env.isoHome, "bin", "hudson"))).toBe(
				join("..", "releases", "0.1.0", "hudson"),
			);

			const verifyDb = new Database(layout.hostDb, { strict: true, readonly: true });
			try {
				expect(
					verifyDb.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all(),
				).toEqual([{ integrity_check: "ok" }]);
				expect(
					verifyDb
						.query<{ title: string }, [string]>("SELECT title FROM threads WHERE thread_id = ?")
						.get("thr_01J9MANT00000000000000TRL1"),
				).toEqual({ title: "Pre-trial snapshot intact" });
			} finally {
				verifyDb.close();
			}
		} finally {
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"Plan 021: systemd install in isolated home escapes percent and spaces with 0o600 permissions",
	async () => {
		const isoRoot = realpathSync(await mkdtemp(join(tmpdir(), "hh-p021-systemd-")));
		const isoUserHome = join(isoRoot, "user home");
		const isoHome = join(isoRoot, "home %u space");
		const isoUnits = join(isoRoot, "units");
		const isoFakebin = join(isoRoot, "fakebin");
		const ctlCalls = join(isoRoot, "ctl.log");
		const base = compile("0.2.0");
		try {
			mkdirSync(isoUserHome, { mode: 0o700 });
			mkdirSync(isoFakebin, { mode: 0o755 });
			for (const tool of ["launchctl", "systemctl"]) {
				const shim = join(isoFakebin, tool);
				writeFileSync(shim, `#!/bin/sh\necho "${tool} $*" >> "${ctlCalls}"\n`);
				chmodSync(shim, 0o755);
			}
			const installed = await hudsonWithEnv(
				base,
				["service", "install", "--manager", "systemd", "--unit-dir", isoUnits, "--binary", base],
				{
					fakebinDir: isoFakebin,
					homeDir: isoHome,
					userHomeDir: isoUserHome,
					cwd: isoRoot,
				},
			);
			expect(installed.code).toBe(0);
			const files = installed.body.files as string[];
			expect(files.length).toBe(2);
			for (const file of files) {
				expect(statSync(file).mode & 0o777).toBe(0o600);
			}
			const serviceUnit = readFileSync(files[0] ?? "", "utf8");
			expect(serviceUnit).toContain(`--home "${isoHome.replaceAll("%", "%%")}"`);
			expect(serviceUnit).toContain(`"${join(isoHome, "bin", "hudson").replaceAll("%", "%%")}"`);
			expect(serviceUnit).toContain(`Environment="HUDSON_HOME=${isoHome.replaceAll("%", "%%")}"`);

			const removed = await hudsonWithEnv(base, ["service", "uninstall"], {
				fakebinDir: isoFakebin,
				homeDir: isoHome,
				userHomeDir: isoUserHome,
				cwd: isoRoot,
			});
			expect(removed.code).toBe(0);
			expect(removed.body.removed).toEqual(files);
			for (const file of files) {
				expect(existsSync(file)).toBe(false);
			}
		} finally {
			await rm(isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"Plan 025: stopDaemon verifies process identity before signaling and ignores ESRCH",
	async () => {
		const env = await makeIsolatedEnv("hh-p025-stop-");
		const { layout } = ensureHostLayoutSync(env.isoHome);
		const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(30000)"], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		try {
			writeFileSync(
				layout.daemonJson,
				JSON.stringify({
					pid: child.pid,
					version: "0.2.0",
					ownerSock: join(env.isoHome, "owner.sock"),
					ownerToken: "mismatch-token",
					bootId: "mismatched-boot-id",
					processStart: "mismatched-process-start",
				}),
			);
			const stoppedMismatch = await stopDaemon(layout, "SIGTERM");
			expect(stoppedMismatch).toBe(false);
			expect(existsSync(layout.daemonJson)).toBe(false);
			expect(pidAlive(child.pid)).toBe(true);

			const deadChild = Bun.spawn([process.execPath, "-e", "process.exit(0)"], {
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			});
			await deadChild.exited;
			writeFileSync(
				layout.daemonJson,
				JSON.stringify({
					pid: deadChild.pid,
					version: "0.2.0",
					ownerSock: join(env.isoHome, "owner.sock"),
					ownerToken: "dead-token",
				}),
			);
			const stoppedDead = await stopDaemon(layout, "SIGTERM");
			expect(stoppedDead).toBe(false);
			expect(existsSync(layout.daemonJson)).toBe(false);
		} finally {
			try {
				process.kill(child.pid, "SIGKILL");
			} catch {}
			await child.exited.catch(() => {});
			await rm(env.isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);
