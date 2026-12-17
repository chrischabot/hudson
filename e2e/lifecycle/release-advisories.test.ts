import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import type { DaemonRuntimeHandle } from "@hudson/host/daemon";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { makeHostReleases, readSignedAdvisories, releaseSource } from "@hudson/host/releases";
import {
	generateReleaseKeyPairEd25519,
	type ReleaseKeyPairEd25519,
	signAdvisories,
	signRelease,
} from "@hudson/protocol/release-signing";
import { RP_PROTOCOL_VERSION } from "@hudson/protocol/rp";
import { connectUnixSocketPort, createRunnerLink } from "@hudson/runner/rp";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { handleUpdateRequest, makeUpdateEnvLayer } from "../../apps/update/src/main.ts";

const CLI = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const TARGET = `${process.platform}-${process.arch}` as "darwin-arm64";
const THREAD = "thr_01J9MANT000000000000000541";
const INSTALLED = "0.1.0";
const ADVISED = [
	{ kind: "package", name: "hudson", version: INSTALLED },
	{ kind: "package", name: "hudson", version: "0.0.9" },
	{ kind: "mcp", name: "harbour-tides" },
	{ kind: "skill", name: "chart-plotter", version: "3.1.0" },
] as const;

let root = "";
let origin = "";
let key: ReleaseKeyPairEd25519;
let keysJson = "";
let server: ReturnType<typeof Bun.serve> | undefined;
let scope: Scope.Closeable;
let runtime: DaemonRuntimeHandle;
const bucket = new Map<string, Uint8Array>();
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
	Effect.runPromise(effect.pipe(Scope.provide(scope)));

async function publish(rollout: { readonly percent: number; readonly startedAt: string }) {
	const artifact = new TextEncoder().encode("hudson 1.2.0");
	const files = await signRelease({
		origin,
		version: "1.2.0",
		minFrom: "0.0.1",
		channel: "stable",
		feedChannel: "stable",
		manifestName: "host-manifest.json",
		target: TARGET,
		artifactName: `hudson-${TARGET}`,
		artifactBytes: artifact,
		key,
		releasedAt: new Date().toISOString(),
		rollout,
	});
	const enc = new TextEncoder();
	bucket.set(files.artifactKey, artifact);
	bucket.set(files.manifestKey, enc.encode(files.manifest));
	bucket.set(files.feedKey, enc.encode(files.feed));
}

async function publishAdvisories(tamper = false) {
	const signed = await signAdvisories({ advisories: ADVISED }, key.privateKey);
	const json = tamper ? signed.json.replace('"harbour-tides"', '"harbour-tide"') : signed.json;
	bucket.set("advisories.json", new TextEncoder().encode(json));
	bucket.set("advisories.json.sig", signed.signature);
}

async function updateCheck(home: string) {
	const proc = Bun.spawn([process.execPath, CLI, "update", "check", "--json"], {
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HUDSON_HOME: home,
			HUDSON_UPDATE_ORIGIN: origin,
			HUDSON_UPDATE_PUBLIC_KEYS: keysJson,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	const line = stdout.trim().split("\n").at(-1) ?? "";
	return { code, stderr, body: line ? (JSON.parse(line) as Record<string, unknown>) : {} };
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "hh-sys31-advisories-"));
	const object = (k: string, bytes: Uint8Array) => ({
		httpEtag: `"${k.length}-${bytes.byteLength}"`,
		size: bytes.byteLength,
	});
	const layer = makeUpdateEnvLayer({
		RELEASES: {
			async get(k) {
				const bytes = bucket.get(k);
				return bytes === undefined
					? null
					: { ...object(k, bytes), body: new Blob([new Uint8Array(bytes)]).stream() };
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
	key = await generateReleaseKeyPairEd25519("sys31-release");
	keysJson = JSON.stringify([
		{ ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: key.keyId },
	]);
	scope = await Effect.runPromise(Scope.make());
	const identity = { bootId: "", processStart: "" };
	const source = releaseSource({ origin, keysJson });
	runtime = await run(
		startDaemonRuntime({
			homePath: join(root, "home"),
			version: INSTALLED,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
			autoSpawnRunners: false,
			...(source ? { release: source } : {}),
			spawner: () =>
				Effect.succeed({
					pid: process.pid,
					bootId: identity.bootId,
					processStart: identity.processStart,
					exited: new Promise<number>(() => {}),
					stderrTail: () => "",
					kill: () => {},
					isAlive: () => true,
				}),
		}),
	);
	identity.bootId = runtime.identity.bootId;
	identity.processStart = runtime.identity.processStart;
}, 120_000);

afterAll(async () => {
	if (runtime) await run(runtime.shutdown("stop"));
	if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
	server?.stop(true);
	await rm(root, { recursive: true, force: true });
}, 120_000);

test(
	"SYS-31: the host offers a signed release only inside its rollout, and a work runner learns which of its capabilities and the installed Hudson have signed advisories; tampered advisories are refused",
	async () => {
		const owner = openOwnerSocket({
			ownerSock: runtime.discovery.ownerSock,
			ownerToken: runtime.discovery.ownerToken ?? "",
		});
		await expect(owner("host.update", {})).rejects.toThrow(/HTTP 404/);

		await publish({ percent: 100, startedAt: new Date(Date.now() + 86_400_000).toISOString() });
		expect(await owner("host.update", {})).toMatchObject({
			updateAvailable: false,
			currentVersion: INSTALLED,
		});
		await publish({ percent: 0, startedAt: new Date(Date.now() - 60_000).toISOString() });
		expect(await owner("host.update", {})).toMatchObject({ updateAvailable: false });
		await publish({ percent: 100, startedAt: new Date(Date.now() - 60_000).toISOString() });
		expect(await owner("host.update", {})).toMatchObject({
			updateAvailable: true,
			latestVersion: "1.2.0",
			channel: "stable",
			artifactUrl: `${origin}/releases/1.2.0/hudson-${TARGET}`,
		});

		await publishAdvisories();
		await owner("thread.create", { threadId: THREAD, title: "Chart room" });
		const spawned = await run(
			runtime.runners.spawnRunner({
				threadId: THREAD,
				mode: "work",
				placementEpoch: 1,
				directoryPath: join(runtime.layout.threadsDir, THREAD),
			}),
		);
		const connect = () =>
			run(
				Effect.gen(function* () {
					const port = yield* connectUnixSocketPort(runtime.layout.runnerSock);
					return yield* createRunnerLink({
						port,
						onRequest: () => Effect.succeed({ result: { busy: true } }),
					});
				}),
			);
		const match = {
			requestId: Bun.randomUUIDv7(),
			capabilities: [
				{ kind: "mcp", name: "harbour-tides" },
				{ kind: "skill", name: "chart-plotter", version: "3.0.0" },
				{ kind: "package", name: "hudson", version: "0.0.9" },
			],
		};
		const stranger = await connect();
		await expect(run(stranger.call("release.advisories.match", match))).rejects.toThrow(
			/requires prior authenticated runner.hello|reader terminated/,
		);
		await run(stranger.close);

		const link = await connect();
		const call = (method: string, params: Record<string, unknown>) =>
			run(link.call(method, params).pipe(Effect.map((reply) => reply.header)));
		const hello = await call("runner.hello", {
			rp: [RP_PROTOCOL_VERSION],
			runnerInstanceId: spawned.record.runner_instance_id,
			threadId: THREAD,
			secret: spawned.secret,
			pid: spawned.record.pid,
			bootId: spawned.record.boot_id,
			processStart: spawned.record.process_start,
			writerEpoch: spawned.record.writer_epoch,
			placementEpoch: spawned.record.placement_epoch,
			mode: "work",
		});
		expect(hello).toMatchObject({ result: { ok: true } });

		const matched = await call("release.advisories.match", match);
		expect(matched).toMatchObject({
			result: {
				advisories: [
					{ kind: "package", name: "hudson", version: INSTALLED },
					{ kind: "mcp", name: "harbour-tides" },
				],
			},
		});

		const cli = await updateCheck(join(root, "cli-home"));
		expect(cli.code, cli.stderr).toBe(0);
		expect(cli.body).toMatchObject({
			action: "check",
			activeVersion: INSTALLED,
			available: "1.2.0",
			advisories: [{ kind: "package", name: "hudson", version: INSTALLED }],
		});

		await publishAdvisories(true);
		const tampered = await updateCheck(join(root, "cli-home"));
		expect(tampered.code).not.toBe(0);
		expect(tampered.stderr).toMatch(/signature/i);
		await run(link.close);
	},
	{ timeout: 120_000 },
);

test(
	"GAP-020: expired advisories and regressed advisory issuedAt or sequence fail closed",
	async () => {
		const isoRoot = await mkdtemp(join(tmpdir(), "hh-p020-adv-"));
		const isoBucket = new Map<string, Uint8Array>();
		const object = (k: string, bytes: Uint8Array) => ({
			httpEtag: `"${k.length}-${bytes.byteLength}"`,
			size: bytes.byteLength,
		});
		const isoLayer = makeUpdateEnvLayer({
			RELEASES: {
				async get(k) {
					const bytes = isoBucket.get(k);
					return bytes === undefined
						? null
						: { ...object(k, bytes), body: new Blob([new Uint8Array(bytes)]).stream() };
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
			fetch: (request) =>
				Effect.runPromise(handleUpdateRequest(request).pipe(Effect.provide(isoLayer))),
		});
		try {
			const isoOrigin = `http://127.0.0.1:${isoServer.port}`;
			const isoKey = await generateReleaseKeyPairEd25519("p020-adv");
			const isoKeysJson = JSON.stringify([
				{ ...(await crypto.subtle.exportKey("jwk", isoKey.publicKey)), kid: isoKey.keyId },
			]);
			const enc = new TextEncoder();
			const relFiles = await signRelease({
				origin: isoOrigin,
				version: "1.3.0",
				minFrom: "0.0.1",
				channel: "stable",
				feedChannel: "stable",
				manifestName: "host-manifest.json",
				target: TARGET,
				artifactName: `hudson-${TARGET}`,
				artifactBytes: enc.encode("hudson 1.3.0"),
				key: isoKey,
				releasedAt: new Date().toISOString(),
			});
			isoBucket.set(relFiles.manifestKey, enc.encode(relFiles.manifest));
			isoBucket.set(relFiles.feedKey, enc.encode(relFiles.feed));

			const publishFeed = async (feed: Parameters<typeof signAdvisories>[0]) => {
				const signed = await signAdvisories(feed, isoKey.privateKey);
				isoBucket.set("advisories.json", enc.encode(signed.json));
				isoBucket.set("advisories.json.sig", signed.signature);
			};

			const now = Date.now();
			await publishFeed({
				advisories: [{ kind: "package", name: "hudson", version: INSTALLED }],
				issuedAt: new Date(now - 120_000).toISOString(),
				expiresAt: new Date(now - 60_000).toISOString(),
				sequence: 10,
			});
			const expiredProc = Bun.spawn([process.execPath, CLI, "update", "check", "--json"], {
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					HUDSON_HOME: join(isoRoot, "cli-expired"),
					HUDSON_UPDATE_ORIGIN: isoOrigin,
					HUDSON_UPDATE_PUBLIC_KEYS: isoKeysJson,
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [expiredCode, expiredErr] = await Promise.all([
				expiredProc.exited,
				new Response(expiredProc.stderr).text(),
			]);
			expect(expiredCode).not.toBe(0);
			expect(expiredErr).toMatch(/expired/i);

			const isoSource = releaseSource({ origin: isoOrigin, keysJson: isoKeysJson });
			expect(isoSource).toBeDefined();
			if (!isoSource) throw new Error("Missing release source");

			const t0 = 1_760_000_000_000;
			await publishFeed({
				advisories: [{ kind: "mcp", name: "harbour-tides" }],
				issuedAt: t0,
				expiresAt: t0 + 1_000,
				sequence: 20,
			});
			const fresh = await Effect.runPromise(readSignedAdvisories(isoSource, { nowMs: t0 }));
			expect(fresh).toEqual([{ kind: "mcp", name: "harbour-tides" }]);

			await publishFeed({
				advisories: [{ kind: "mcp", name: "harbour-downgraded" }],
				issuedAt: t0 - 1_000,
				expiresAt: t0 + 60_000,
				sequence: 19,
			});
			const regressedErr = await Effect.runPromise(
				Effect.flip(
					readSignedAdvisories(isoSource, {
						nowMs: t0,
						lastSeenIssuedAtMs: t0,
						minSequence: 20,
					}),
				),
			);
			expect(regressedErr.code).toBe("not_authorised");
			expect(regressedErr.message).toMatch(/regressed/i);

			await publishFeed({
				advisories: [{ kind: "mcp", name: "harbour-tides" }],
				issuedAt: t0,
				expiresAt: t0 + 1_000,
				sequence: 20,
			});
			await Effect.runPromise(
				Effect.gen(function* () {
					yield* TestClock.setTime(t0);
					const svc = yield* makeHostReleases({
						version: INSTALLED,
						hostId: "host-adv-monotonic",
						source: isoSource,
					});
					const first = yield* svc.matchAdvisories([{ kind: "mcp", name: "harbour-tides" }]);
					expect(first).toEqual([{ kind: "mcp", name: "harbour-tides" }]);

					yield* TestClock.adjust(Duration.millis(2_000));
					yield* Effect.promise(() =>
						publishFeed({
							advisories: [{ kind: "mcp", name: "harbour-stale-replay" }],
							issuedAt: t0 - 5_000,
							expiresAt: t0 + 120_000,
							sequence: 15,
						}),
					);
					const blocked = yield* svc.matchAdvisories([
						{ kind: "mcp", name: "harbour-stale-replay" },
					]);
					expect(blocked).toEqual([]);

					yield* TestClock.adjust(Duration.millis(5 * 60 * 1000 + 1_000));
					yield* Effect.promise(() =>
						publishFeed({
							advisories: [{ kind: "mcp", name: "harbour-next" }],
							issuedAt: t0 + 2_000,
							expiresAt: t0 + 600_000,
							sequence: 21,
						}),
					);
					const updated = yield* svc.matchAdvisories([{ kind: "mcp", name: "harbour-next" }]);
					expect(updated).toEqual([{ kind: "mcp", name: "harbour-next" }]);
				}).pipe(Effect.provide(TestClock.layer())),
			);
		} finally {
			isoServer.stop(true);
			await rm(isoRoot, { recursive: true, force: true });
		}
	},
	{ timeout: 120_000 },
);
