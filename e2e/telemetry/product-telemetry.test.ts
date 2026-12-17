import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHudsonAppController } from "@hudson/app";
import type { OutboxWirePort } from "@hudson/client";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { type DaemonRuntimeHandle, startDaemonRuntime } from "@hudson/host/daemon";
import { makeTestTiming } from "@hudson/shared/timing";
import { writeCrashRecord } from "@hudson/telemetry/crash-record";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import {
	TELEMETRY_D1_V1_DDL,
	type TelemetryCountsPort,
	type TelemetryStatement,
	default as telemetryWorker,
} from "../../apps/telemetry/src/index.ts";

const HOUR = 3_600_000;
const VERSION = "0.0.0";
const TARGET = `bun-${process.platform}-${process.arch}`;
const INSTALL_KEY = "hudson:product:install:v1";

interface Bound extends TelemetryStatement {
	readonly sql: string;
	readonly params: readonly string[];
}

const db = new Database(":memory:");
db.run(TELEMETRY_D1_V1_DDL);
const statement = (sql: string, params: readonly string[] = []): Bound => ({
	sql,
	params,
	bind: (...values: readonly string[]) => statement(sql, values),
});
const counts: TelemetryCountsPort = {
	prepare: (sql) => statement(sql),
	async batch(queries) {
		db.transaction((items: readonly TelemetryStatement[]) => {
			for (const item of items) {
				const bound = item as Bound;
				db.query(bound.sql).run(...bound.params);
			}
		})(queries);
		return [];
	},
};
const symbols = JSON.stringify({
	version: 3,
	sources: ["packages/host/src/daemon/runtime.ts"],
	names: [],
	mappings: "AAAA",
});

let root = "";
let home = "";
let origin = "";
let server: ReturnType<typeof Bun.serve> | undefined;
let scope: Scope.Closeable;
let runtime: DaemonRuntimeHandle;
const batches: unknown[] = [];
const timing = makeTestTiming({ initialWallMs: Date.now() });
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
	Effect.runPromise(effect.pipe(Scope.provide(scope)));

async function waitFor(check: () => boolean | Promise<boolean>, label: string, ms = 30_000) {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
		await Bun.sleep(100);
	}
}

const storageHas = (key: string) => {
	const path = join(home, "product-telemetry.json");
	return existsSync(path) && key in (JSON.parse(readFileSync(path, "utf8")) as object);
};

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "hh-product-telemetry-"));
	home = join(root, "home");
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const body = await request.clone().text();
			if (request.method === "POST") batches.push(JSON.parse(body));
			return telemetryWorker.fetch(request, {
				COUNTS: counts,
				RELEASES: {
					async get(key) {
						if (key !== `releases/${VERSION}/${TARGET}/symbols/hudson.map`) return null;
						return { text: async () => symbols };
					},
				},
			});
		},
	});
	origin = `http://127.0.0.1:${server.port}`;
	scope = await Effect.runPromise(Scope.make());
	const identity = { bootId: "", processStart: "" };
	runtime = await run(
		startDaemonRuntime({
			homePath: home,
			version: VERSION,
			productTelemetryTiming: timing.timing,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
			autoSpawnRunners: false,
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
	db.close();
	await rm(root, { recursive: true, force: true });
});

test("product telemetry stays off until the owner opts in on the Welcome screen, then reaches the configured origin until consent is withdrawn", async () => {
	const owner = openOwnerSocket({
		ownerSock: runtime.discovery.ownerSock,
		ownerToken: runtime.discovery.ownerToken ?? "",
	});
	const hostId = runtime.identity.hostId;
	const crash = new Error("boom");
	crash.stack = "Error: boom\n    at boom (/$bunfs/root/hudson:1:1)";
	writeCrashRecord(home, "daemon", crash, 1);

	await owner("host.settings.set", { settings: { "telemetry.product.origin": origin } });
	await Bun.sleep(6_000);
	await Effect.runPromise(timing.advanceBothMs(2 * HOUR));
	await Bun.sleep(500);
	expect(batches).toEqual([]);
	expect(existsSync(join(home, "product-telemetry.json"))).toBe(false);

	const wire: OutboxWirePort = {
		send: (record) =>
			Effect.promise(async () => ({
				kind: "applied" as const,
				receipt: await owner(
					/^([a-z][a-z0-9]*(?:\.[a-z0-9_]+)+):/u.exec(record.receiptTargetKey ?? "")?.[1] ?? "",
					JSON.parse(record.payloadJson),
				),
			})),
		reconcile: () => Effect.succeed({ kind: "unknown" as const }),
	};
	const ctrl = await Effect.runPromise(
		createHudsonAppController({ ssrMode: true, outboxWire: wire }),
	);
	await Effect.runPromise(ctrl.setProductTelemetry({ usage: true, crashes: true }));
	expect(ctrl.getState().workspace.settings).toMatchObject({
		productUsage: true,
		productCrashes: true,
	});
	ctrl.updateWorkspace((prev) => ({
		...prev,
		hosts: [
			{
				host: {
					hostId,
					rev: 1,
					name: "studio",
					kind: "mac",
					version: VERSION,
					hubOnline: true,
					lastSeenAt: Date.now(),
				},
				reach: "reachable",
				directCarrier: null,
				halted: false,
			},
		],
	}));
	await Effect.runPromise(ctrl.whenIdle());
	const settings = (await owner("host.settings.get", {})) as {
		settings: Record<string, unknown>;
	};
	expect(settings.settings).toMatchObject({
		"telemetry.product.usage": true,
		"telemetry.product.crashes": true,
		"telemetry.product.origin": origin,
	});

	await waitFor(() => storageHas(INSTALL_KEY), "the daemon to accept consent");
	await waitFor(async () => {
		await Effect.runPromise(timing.advanceBothMs(HOUR + 1_000));
		await Bun.sleep(250);
		const active = db.query("SELECT release FROM active").all() as { release: string }[];
		const crashes = db.query("SELECT dimensions FROM receipt WHERE kind = 'crash_report'").all();
		return active.length > 0 && crashes.length > 0;
	}, "a batch to land in the local telemetry store");

	expect(db.query("SELECT release FROM active").all()).toEqual([{ release: VERSION }]);
	const [report] = db.query("SELECT dimensions FROM receipt WHERE kind = 'crash_report'").all() as {
		dimensions: string;
	}[];
	expect(JSON.parse(report?.dimensions ?? "{}")).toMatchObject({
		buildId: VERSION,
		frames: [{ source: "packages/host/src/daemon/runtime.ts", line: 1 }],
	});
	const sent = JSON.stringify(batches);
	expect(sent).not.toContain(hostId);
	expect(sent).not.toContain(home);
	expect(sent).not.toContain("boom");

	await owner("host.settings.set", {
		settings: { "telemetry.product.usage": false, "telemetry.product.crashes": false },
	});
	await waitFor(() => !storageHas(INSTALL_KEY), "the daemon to purge its install state");
	const delivered = batches.length;
	await Effect.runPromise(timing.advanceBothMs(3 * HOUR));
	await Bun.sleep(500);
	expect(batches.length).toBe(delivered);
	await Effect.runPromise(ctrl.dispose());
}, 180_000);
