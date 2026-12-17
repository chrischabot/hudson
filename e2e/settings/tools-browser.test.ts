import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeSspSession } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

const REPO = resolve(import.meta.dir, "../..");
const BROWSE_BUILT = ["release", "debug"].some((profile) =>
	existsSync(join(REPO, "native/browse/target", profile, "hudson-browse")),
);
const TOKEN = "ops_e2eFakeServiceAccountToken7Qx2Lm9Vr4Tz8Kd1";
let home = "";
let daemon: Bun.Subprocess | undefined;
let scope: Scope.Closeable;
let session: Effect.Success<ReturnType<typeof makeSspSession>>;

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "hh-tools-browser-"));
	daemon = Bun.spawn([process.execPath, join(REPO, "apps/cli/src/main.ts"), "daemon", "run"], {
		cwd: REPO,
		env: { PATH: "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" },
		stdout: "ignore",
		stderr: "pipe",
	});
	const deadline = performance.now() + 30000;
	while (!(await Bun.file(join(home, "daemon.json")).exists())) {
		if (daemon.exitCode !== null || performance.now() > deadline)
			throw new Error(await new Response(daemon.stderr as ReadableStream).text());
		await Bun.sleep(100);
	}
	const hostId = (await Bun.file(join(home, "identity.json")).json()).hostId;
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
}, 120000);

afterAll(async () => {
	if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
	daemon?.kill("SIGTERM");
	await daemon?.exited;
	await rm(home, { recursive: true, force: true });
}, 120000);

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
	}).toEqual({ method, conforms: true });
	// biome-ignore lint/suspicious/noExplicitAny: the result was just checked against its protocol schema
	return result as Record<string, any>;
}

async function refusal(method: keyof typeof sspMethodTable, params: Record<string, unknown> = {}) {
	expect(Schema.is(sspMethodTable[method].params as Schema.Codec<unknown>)(params)).toBe(true);
	const exit = await Effect.runPromiseExit(
		sspMethodTable[method].mutation
			? session.mutate(method, params, Bun.randomUUIDv7())
			: session.read(method, params),
	);
	if (Exit.isSuccess(exit))
		throw new Error(`${method} succeeded with ${JSON.stringify(exit.value)}`);
	const error = Exit.findErrorOption(exit);
	if (error._tag === "None") throw new Error(`${method} died`);
	return error.value as { readonly code: string; readonly message: string };
}

const row = (providers: { provider: string }[], provider: string) =>
	providers.find((entry) => entry.provider === provider) as Record<string, unknown>;

async function filesUnder(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const nested = await Promise.all(
		entries.map((entry) =>
			entry.isDirectory()
				? filesUnder(join(dir, entry.name))
				: Promise.resolve(entry.isFile() ? [join(dir, entry.name)] : []),
		),
	);
	return nested.flat();
}

test(
	"Tools settings show the secret providers and list owner secrets from the broker vault",
	async () => {
		const status = await call("secrets.providers.status");
		expect(status.providers.map((entry: { provider: string }) => entry.provider).sort()).toEqual([
			"1password_desktop",
			"1password_service_account",
			"hudson_vault",
		]);
		expect(row(status.providers, "1password_desktop")).toMatchObject({
			state: "unconfigured",
			desktopEnabled: false,
			serviceAccountConfigured: false,
		});
		expect(row(status.providers, "1password_service_account")).toMatchObject({
			state: "unconfigured",
			serviceAccountConfigured: false,
		});
		expect(row(status.providers, "hudson_vault")).toMatchObject({ state: "ready" });
		expect(typeof status.onePasswordMcp.path === "string").toBe(status.onePasswordMcp.detected);

		const desktop = await refusal("secrets.1password.configure", { desktopEnabled: true });
		expect(desktop.code).toBe("unavailable");
		expect(desktop.message).toContain("1Password CLI (op)");

		const { handle } = await call("capability.secret.set", {
			name: "GITHUB_TOKEN",
			value: "ghp_e2eSecretValueNeverListed",
		});
		const listed = await call("secrets.list");
		expect(listed.items).toEqual([
			expect.objectContaining({
				handle,
				provider: "hudson_vault",
				title: "GITHUB_TOKEN",
				category: "api_credential",
				origins: [],
				hasTotp: false,
			}),
		]);
		expect(JSON.stringify(listed)).not.toContain("ghp_e2eSecretValueNeverListed");
		expect((await call("secrets.list", { query: "github" })).items).toHaveLength(1);
		expect((await call("secrets.list", { category: "login" })).items).toEqual([]);
		expect((await call("secrets.list", { query: "nothing-like-it" })).items).toEqual([]);
	},
	{ timeout: 120000 },
);

test(
	"A 1Password service account token is sealed in the broker and never echoed",
	async () => {
		const configured = await call("secrets.1password.configure", {
			serviceAccountToken: TOKEN,
			allowedVaults: ["Engineering", " Engineering ", "Shared"],
		});
		expect(configured.configured).toBe(true);
		expect(row(configured.providers, "1password_service_account")).toMatchObject({
			state: "ready",
			serviceAccountConfigured: true,
			allowedVaults: ["Engineering", "Shared"],
		});
		expect(JSON.stringify(configured)).not.toContain(TOKEN);
		const status = await call("secrets.providers.status");
		expect(JSON.stringify(status)).not.toContain(TOKEN);
		expect(row(status.providers, "1password_desktop")).toMatchObject({
			serviceAccountConfigured: true,
			allowedVaults: ["Engineering", "Shared"],
		});
		for (const file of await filesUnder(home)) {
			const bytes = await readFile(file);
			expect({ file, holdsToken: bytes.includes(TOKEN) }).toEqual({ file, holdsToken: false });
		}

		const both = await refusal("secrets.1password.configure", {
			serviceAccountToken: TOKEN,
			clearServiceAccountToken: true,
		});
		expect(both.code).toBe("invalid");

		const cleared = await call("secrets.1password.configure", {
			clearServiceAccountToken: true,
			allowedVaults: [],
		});
		expect(cleared.configured).toBe(false);
		expect(row(cleared.providers, "1password_service_account")).toMatchObject({
			state: "unconfigured",
			serviceAccountConfigured: false,
			allowedVaults: [],
		});

		const before = Date.now();
		const refreshed = await call("secrets.1password.refresh", { force: true });
		expect(refreshed.refreshedAt).toBeGreaterThanOrEqual(before);
		expect(refreshed.itemCount).toBe(1);
		expect(row(refreshed.providers, "hudson_vault").lastRefreshedAt).toBeGreaterThanOrEqual(before);
	},
	{ timeout: 120000 },
);

test(
	"Chrome extension settings round-trip through browser preferences and the pairing list",
	async () => {
		const initial = await call("browser.pair.list");
		expect(initial.extensionSettings).toEqual({ humanInput: true, idleCloseMinutes: 30 });
		expect(initial.preferredOwnerHost).toBeNull();

		expect(
			await call("browser.preferences.set", { humanInput: false, idleCloseMinutes: null }),
		).toEqual({
			preferredOwnerHost: null,
			extensionSettings: { humanInput: false, idleCloseMinutes: null },
		});
		expect(await call("browser.preferences.set", { idleCloseMinutes: 60 })).toEqual({
			preferredOwnerHost: null,
			extensionSettings: { humanInput: false, idleCloseMinutes: 60 },
		});
		expect((await call("browser.pair.list")).extensionSettings).toEqual({
			humanInput: false,
			idleCloseMinutes: 60,
		});
		expect(await call("browser.preferences.set", { preferredOwnerHost: "Studio" })).toEqual({
			preferredOwnerHost: "Studio",
		});
		expect((await call("browser.pair.list")).preferredOwnerHost).toBe("Studio");
	},
	{ timeout: 120000 },
);

test(
	"Pairing Chrome mints a code from the browser relay, lists it as pending and revokes by key",
	async () => {
		const before = await call("browser.pair.list");
		if (!BROWSE_BUILT) {
			expect(before).toMatchObject({ relay: "not_installed", pairings: [], pendingCodes: 0 });
			expect((await refusal("browser.pair.begin")).code).toBe("unavailable");
			return;
		}
		expect(before).toMatchObject({ relay: "running", pairings: [], pendingCodes: 0 });
		expect(["available", "unavailable"]).toContain(before.headless);
		expect(typeof before.chromium === "string").toBe(before.headless === "available");

		const minted = await call("browser.pair.begin");
		expect(minted.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/u);
		expect(minted.display.replace(/[^0-9A-Z]/gu, "")).toBe(minted.code);
		expect(minted.ttlMs).toBe(600000);
		expect(minted.expiresAt).toBeGreaterThan(Date.now());
		expect(minted.port).toBeGreaterThan(0);
		const probe = await fetch(`http://127.0.0.1:${minted.port}/version`, {
			signal: AbortSignal.timeout(5000),
		});
		expect(probe.status).toBe(200);
		expect(await probe.json()).toMatchObject({ version: expect.any(String) });
		expect(minted.extensionIds.length).toBeGreaterThan(0);
		expect(minted.opened).toBeUndefined();
		expect((await call("browser.pair.list")).pendingCodes).toBe(1);

		expect(await call("browser.pair.revoke", { key: "never-paired" })).toEqual({
			revoked: false,
			dropped: false,
		});
	},
	{ timeout: 120000 },
);

test(
	"Owner input into a live tab is refused with the reason",
	async () => {
		const refused = await refusal("browser.input", { tabId: 1, event: { type: "takeover" } });
		expect(refused.code).toBe("unavailable");
		expect(refused.message).toContain("no owner input channel");
	},
	{ timeout: 120000 },
);
