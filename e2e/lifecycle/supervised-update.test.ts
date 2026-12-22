import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import {
	generateReleaseKeyPairEd25519,
	type ReleaseKeyPairEd25519,
	signRelease,
} from "@hudson/protocol/release-signing";
import * as Effect from "effect/Effect";
import { handleUpdateRequest, makeUpdateEnvLayer } from "../../apps/update/src/main.ts";
import { waitFor } from "../edge/cli.ts";

const CLI = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const MANAGER = new URL("./fixtures/service-manager.ts", import.meta.url).pathname;
const TARGET = `${process.platform}-${process.arch}` as "darwin-arm64";
const THREAD = "thr_01J9MANT000000000000000551";

let root = "";
let origin = "";
let key: ReleaseKeyPairEd25519;
let keysJson = "";
let server: ReturnType<typeof Bun.serve> | undefined;
const bucket = new Map<string, Uint8Array>();
const builds = new Map<string, Uint8Array>();
const homes: string[] = [];

const compile = (version: string) => {
	const out = join(root, `hudson-${version}`);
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

async function publish(version: string, artifact: Uint8Array) {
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
	bucket.set(files.artifactKey, artifact);
	bucket.set(files.manifestKey, enc.encode(files.manifest));
	bucket.set(files.feedKey, enc.encode(files.feed));
}

function supervised(manager: "launchd" | "systemd") {
	const base = join(root, manager);
	const home = join(base, "home");
	const units = join(base, "units");
	const managerDir = join(base, "manager");
	mkdirSync(join(base, "fakebin"), { recursive: true });
	mkdirSync(managerDir, { recursive: true });
	homes.push(home);
	for (const tool of ["launchctl", "systemctl"]) {
		const path = join(base, "fakebin", tool);
		writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${MANAGER}" ${tool} "$@"\n`);
		chmodSync(path, 0o755);
	}
	const hudson = async (binary: string, args: readonly string[]) => {
		const proc = Bun.spawn([binary, ...args, "--json"], {
			cwd: root,
			env: {
				PATH: `${join(base, "fakebin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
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
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const line = stdout.trim().split("\n").at(-1) ?? "";
		return { code, stderr, body: line ? (JSON.parse(line) as Record<string, unknown>) : {} };
	};
	const daemon = () =>
		JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as {
			pid: number;
			version: string;
			ownerSock: string;
			ownerToken: string;
		};
	const supervisedPid = () =>
		(JSON.parse(readFileSync(join(managerDir, "manager.json"), "utf8")) as { pid?: number }).pid;
	const ctl = () => readFileSync(join(managerDir, "ctl.log"), "utf8").trim().split("\n");
	const answering = (version: string) =>
		waitFor(async () => {
			if (!existsSync(join(home, "daemon.json"))) return undefined;
			const record = daemon();
			if (record.version !== version || record.pid !== supervisedPid()) return undefined;
			return openOwnerSocket(record)("host.identity", {}).then(
				() => record,
				() => undefined,
			);
		}, 60_000);
	return { home, units, hudson, daemon, ctl, answering, supervisedPid };
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "hh-sys31-trial-"));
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
	key = await generateReleaseKeyPairEd25519("sys31-trial");
	keysJson = JSON.stringify([
		{ ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: key.keyId },
	]);
	for (const version of ["0.1.0", "0.2.0"])
		builds.set(version, new Uint8Array(readFileSync(compile(version))));
}, 300_000);

afterAll(async () => {
	for (const home of homes) {
		try {
			const record = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as {
				pid: number;
			};
			process.kill(record.pid, "SIGKILL");
		} catch {}
	}
	server?.stop(true);
	await rm(root, { recursive: true, force: true });
}, 300_000);

for (const manager of ["systemd", "launchd"] as const)
	test(
		`SYS-31: under ${manager}, an update trial runs closed to calls until the launcher commits it, and a failing candidate rolls back through the service manager`,
		async () => {
			const host = supervised(manager);
			const base = join(root, "hudson-0.1.0");
			const installed = await host.hudson(base, [
				"service",
				"install",
				"--manager",
				manager,
				"--unit-dir",
				host.units,
				"--binary",
				base,
			]);
			expect(installed.code, installed.stderr).toBe(0);
			const unit = readFileSync((installed.body.files as string[])[0] ?? "", "utf8");
			expect(unit).toContain(origin);
			if (manager === "systemd") expect(unit).toContain("Type=simple");
			const first = await host.answering("0.1.0");
			await openOwnerSocket(first)("thread.create", { threadId: THREAD, title: "Watch log" });

			const managed = join(host.home, "bin", "hudson");
			await publish("0.2.0", builds.get("0.2.0") ?? new Uint8Array());
			const applied = await host.hudson(managed, ["update", "apply"]);
			expect(applied.code, applied.stderr).toBe(0);
			expect(applied.body).toMatchObject({
				outcome: "applied",
				fromVersion: "0.1.0",
				toVersion: "0.2.0",
			});
			const trialId = String(applied.body.trialId);
			const second = await host.answering("0.2.0");
			expect(second.pid).not.toBe(first.pid);
			expect(host.ctl()).toEqual(
				expect.arrayContaining([
					manager === "systemd"
						? "systemctl --user restart hudson-host.service"
						: `launchctl kickstart -k gui/${process.getuid?.()}/app.hudson.host`,
					expect.stringMatching(
						new RegExp(`^probe ${trialId} prepared: .*not yet accepting calls`),
					),
				]),
			);
			expect(await openOwnerSocket(second)("thread.get", { threadId: THREAD })).toMatchObject({
				thread: { title: "Watch log" },
			});

			await publish(
				"0.3.0",
				new TextEncoder().encode("#!/bin/sh\necho 'broken build' >&2\nexit 3\n"),
			);
			const broken = await host.hudson(managed, ["update", "apply", "--trial-timeout", "15000"]);
			expect(broken.code).not.toBe(0);
			expect(broken.body).toMatchObject({
				outcome: "rolled_back",
				toVersion: "0.3.0",
				activeVersion: "0.2.0",
			});
			expect(
				host
					.ctl()
					.filter((line) => line.includes("probe"))
					.at(-1),
			).toContain("candidate never prepared");
			const restored = await host.answering("0.2.0");
			expect(restored.pid).toBe(host.supervisedPid() ?? -1);
			expect(await openOwnerSocket(restored)("thread.get", { threadId: THREAD })).toMatchObject({
				thread: { title: "Watch log" },
			});

			const removed = await host.hudson(managed, ["service", "uninstall"]);
			expect(removed.code, removed.stderr).toBe(0);
			await waitFor(() => (host.supervisedPid() === undefined ? true : undefined));
		},
		{ timeout: 300_000 },
	);
