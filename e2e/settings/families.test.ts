import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeSspSession } from "@hudson/client";
import { SUPERSEDED_SSP } from "@hudson/host/superseded";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { terminateProcessGroup, trackSubprocess } from "../process-group.ts";

const REPO = resolve(import.meta.dir, "../..");
let home = "";
let daemon: Bun.Subprocess | undefined;
let scope: Scope.Closeable;
let hostId = "";
let session: Effect.Success<ReturnType<typeof makeSspSession>>;

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "hh-settings-"));
	daemon = Bun.spawn([process.execPath, join(REPO, "apps/cli/src/main.ts"), "daemon", "run"], {
		cwd: REPO,
		env: { PATH: "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" },
		detached: true,
		stdout: "ignore",
		stderr: "pipe",
	});
	trackSubprocess(daemon);
	const deadline = performance.now() + 30000;
	while (!(await Bun.file(join(home, "daemon.json")).exists())) {
		if (daemon.exitCode !== null || performance.now() > deadline)
			throw new Error(await new Response(daemon.stderr as ReadableStream).text());
		await Bun.sleep(100);
	}
	hostId = (await Bun.file(join(home, "identity.json")).json()).hostId;
	scope = Effect.runSync(Scope.make());
	session = await Effect.runPromise(
		makeSspSession({
			hostId,
			candidates: Effect.succeed([{ carrier: "unix", address: home, hostId }]),
			dial: dialUnixSsp(() =>
				Effect.promise(async () => {
					const discovery = await Bun.file(join(home, "daemon.json")).json();
					return { path: discovery.ownerSock, token: discovery.ownerToken };
				}),
			),
		}).pipe(Scope.provide(scope)),
	);
}, 90000);

afterAll(async () => {
	if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
	if (daemon) await terminateProcessGroup(daemon, 10_000);
	await rm(home, { recursive: true, force: true });
}, 90000);

const wire: { method: string; params: unknown; result: unknown }[] = [];

async function call(method: keyof typeof sspMethodTable, params: Record<string, unknown> = {}) {
	const descriptor = sspMethodTable[method];
	const result = await Effect.runPromise(
		descriptor.mutation
			? session.mutate<unknown>(method, params, Bun.randomUUIDv7())
			: session.read<unknown>(method, params),
	);
	expect(Schema.is(descriptor.params as Schema.Codec<unknown>)(params)).toBe(true);
	expect({
		method,
		conforms: Schema.is(descriptor.result as Schema.Codec<unknown>)(result),
	}).toEqual({
		method,
		conforms: true,
	});
	wire.push({ method, params, result });
	// biome-ignore lint/suspicious/noExplicitAny: the result was just checked against its protocol schema
	return result as Record<string, any>;
}

async function refusal(method: string, params: Record<string, unknown> = {}) {
	const descriptor = sspMethodTable[method as keyof typeof sspMethodTable];
	const exit = await Effect.runPromiseExit(
		descriptor?.mutation
			? session.mutate(method, params, Bun.randomUUIDv7())
			: session.read(method, params),
	);
	if (Exit.isSuccess(exit))
		throw new Error(`${method} succeeded with ${JSON.stringify(exit.value)}`);
	const error = Exit.findErrorOption(exit);
	if (error._tag === "None") throw new Error(`${method} died`);
	return error.value as { readonly code: string; readonly message: string };
}

test(
	"Advanced settings read and write host settings with a revision and the ReadFacts probe",
	async () => {
		const empty = await call("host.settings.get");
		expect(empty).toEqual({ settingsRevision: 0, settings: {} });
		const first = await call("host.settings.set", {
			settings: { name: "Studio", "runSlots.limit": 2, "guard.local": true },
		});
		expect(first).toEqual({
			settingsRevision: 1,
			settings: { name: "Studio", "runSlots.limit": 2, "guard.local": true },
		});
		const cleared = await call("host.settings.set", { settings: { "runSlots.limit": null } });
		expect(cleared).toEqual({
			settingsRevision: 2,
			settings: { name: "Studio", "guard.local": true },
		});
		expect(await call("host.settings.get")).toEqual(cleared);
		expect((await refusal("host.settings.set", { settings: { "runSlots.limit": -1 } })).code).toBe(
			"invalid",
		);
		expect((await refusal("host.settings.set", { settings: { unknownKey: 1 } })).code).toBe(
			"invalid",
		);
		expect((await call("host.settings.get")).settingsRevision).toBe(2);

		const facts = await call("host.facts");
		expect(facts).toMatchObject({
			hostId,
			name: "Studio",
			guard: { local: true },
			slots: { inUse: 0, admission: "open" },
			ssp: [expect.stringMatching(/^\d+\.\d+$/u)],
		});
	},
	{ timeout: 90000 },
);

test(
	"Storage reports disk, areas and per-thread bytes",
	async () => {
		const storage = await call("host.storage");
		expect(storage.measuredAt).toBeGreaterThan(0);
		expect(storage.disk.totalBytes).toBeGreaterThan(storage.disk.freeBytes);
		expect(storage.areas.map((area: { area: string }) => area.area)).toEqual([
			"threads",
			"blobs",
			"exports",
			"trash",
			"quarantine",
			"moves",
			"releases",
			"logs",
			"skills",
			"databases",
		]);
		expect(storage.areas.at(-1).bytes).toBeGreaterThan(0);
	},
	{ timeout: 90000 },
);

test(
	"Browser settings keep the preferred host in host settings",
	async () => {
		const listed = await call("browser.hosts.list");
		expect(listed).toEqual({
			hosts: [
				{
					hostId,
					name: "Studio",
					kind: "local",
					connected: true,
					ownerChromeConnected: false,
					headless: "unknown",
					preferred: false,
				},
			],
			preferredOwnerHost: null,
		});
		const before = (await call("host.settings.get")).settingsRevision;
		expect(await call("browser.preferences.set", { preferredOwnerHost: hostId })).toEqual({
			preferredOwnerHost: hostId,
		});
		expect((await call("host.settings.get")).settingsRevision).toBe(before + 1);
		expect((await call("browser.hosts.list")).hosts[0].preferred).toBe(true);
		expect(await call("browser.preferences.set", { preferredOwnerHost: null })).toEqual({
			preferredOwnerHost: null,
		});
	},
	{ timeout: 90000 },
);

test(
	"Payment settings order the rails through host settings",
	async () => {
		const status = await call("payments.status");
		expect(status).toMatchObject({ customOrder: false, cards: [] });
		const reversed = [...status.railOrder].reverse();
		expect(await call("payments.preferences.set", { railOrder: reversed })).toEqual({
			railOrder: reversed,
			customOrder: true,
		});
		expect(await call("payments.status")).toMatchObject({ railOrder: reversed, customOrder: true });
		expect(
			(await refusal("payments.preferences.set", { railOrder: [reversed[0], reversed[0]] })).code,
		).toBe("invalid");
		expect(await call("payments.preferences.set", { railOrder: null })).toEqual({
			railOrder: status.railOrder,
			customOrder: false,
		});
	},
	{ timeout: 90000 },
);

test(
	"Account, models and projects families answer their screens' reads",
	async () => {
		await call("account.op", {
			op: "setup",
			args: { ownerName: "Ada", timezone: "Europe/Amsterdam" },
		});
		const memory = await call("account.read", { view: "memory", limit: 10 });
		expect(memory.rows).toEqual([]);
		await call("harness.list");
		expect((await call("project.list")).projects).toEqual([]);
		expect(await call("speech.transcribe")).toEqual({
			unavailable: true,
			reason: "This host has no speech-to-text engine; dictate on the device instead.",
		});
	},
	{ timeout: 90000 },
);

test(
	"Superseded personal and Home-owned methods refuse with their cited decision",
	async () => {
		for (const [method, expected] of Object.entries(SUPERSEDED_SSP)) {
			const error = await refusal(method);
			expect({ method, code: error.code, message: error.message }).toEqual({
				method,
				code: expected.code,
				message: `${method} ${expected.reason}`,
			});
		}
		expect(wire.length).toBeGreaterThan(20);
	},
	{ timeout: 90000 },
);
