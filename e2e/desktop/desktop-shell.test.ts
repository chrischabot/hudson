import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { generateReleaseKeyPairEd25519 } from "@hudson/protocol/release-signing";
import * as Effect from "effect/Effect";
import { _electron, type ElectronApplication, type Page } from "playwright";
import { buildDesktopRoom } from "../../apps/desktop/src/build-owner-room.ts";
import { resolveHudsonCommand } from "../../apps/desktop/src/host-bridge.ts";
import {
	packageDesktop,
	packDesktopArtifact,
	signDesktopRelease,
} from "../../apps/desktop/src/package-desktop.ts";
import { handleUpdateRequest, makeUpdateEnvLayer } from "../../apps/update/src/main.ts";
import { createAccount } from "../edge/admin.ts";
import { hudson, waitFor } from "../edge/cli.ts";
import { startControlPlane } from "../edge/control-plane.ts";
import { startSignInDouble, throughDouble } from "../inference/fixtures/openai-double.ts";
import { terminateProcessGroup, trackSubprocess } from "../process-group.ts";
import { electronRuntime } from "./isolated-desktop.ts";

const CLI = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const TARGET = `${process.platform}-${process.arch}` as const;

async function updateService(stack: AsyncDisposableStack) {
	const bucket = new Map<string, Uint8Array>();
	const object = (key: string, bytes: Uint8Array) => ({
		httpEtag: `"${key.length}-${bytes.byteLength}"`,
		size: bytes.byteLength,
	});
	const layer = makeUpdateEnvLayer({
		RELEASES: {
			async get(key, options) {
				const bytes = bucket.get(key);
				if (bytes === undefined) return null;
				const slice = options
					? bytes.subarray(options.range.offset, options.range.offset + options.range.length)
					: bytes;
				return { ...object(key, bytes), body: new Blob([new Uint8Array(slice)]).stream() };
			},
			async head(key) {
				const bytes = bucket.get(key);
				return bytes === undefined ? null : object(key, bytes);
			},
		},
		DESKTOP_FEEDS: { prepare: () => ({ bind: () => ({ first: async () => null }) }) },
	});
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => Effect.runPromise(handleUpdateRequest(request).pipe(Effect.provide(layer))),
	});
	stack.defer(() => server.stop(true));
	const key = await generateReleaseKeyPairEd25519("desktop-e2e-1");
	const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey));
	const origin = `http://127.0.0.1:${server.port}`;
	return {
		origin,
		releaseKeys: [{ keyId: key.keyId, publicKey: Buffer.from(raw).toString("base64") }],
		async publish(version: string, distribution: string, root: string) {
			const artifact = join(root, `hudson-desktop-${TARGET}-${version}.tar.gz`);
			packDesktopArtifact(distribution, artifact);
			const files = await signDesktopRelease({
				origin,
				version,
				minFrom: "0.1.0",
				channel: "stable",
				target: TARGET as "darwin-arm64",
				artifact,
				key,
				releasedAt: new Date().toISOString(),
			});
			const enc = new TextEncoder();
			bucket.set(files.artifactKey, new Uint8Array(readFileSync(artifact)));
			bucket.set(files.manifestKey, enc.encode(files.manifest));
			bucket.set(files.feedKey, enc.encode(files.feed));
		},
	};
}

const bridge = <T = unknown>(page: Page, channel: string, payload?: unknown) =>
	page.evaluate(
		([c, p]) =>
			(
				window as unknown as {
					hudsonDesktop: { invoke(channel: string, payload?: unknown): Promise<unknown> };
				}
			).hudsonDesktop.invoke(c as string, p),
		[channel, payload] as const,
	) as Promise<T>;

test("H12: the desktop shell enrols a host, saves a file, answers a notification, opens a second window, and upgrades then rolls back a broken release", async () => {
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-desktop-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const executablePath = await electronRuntime(root);
	const updates = await updateService(stack);
	const build = (dir: string, version: string) =>
		buildDesktopRoom(join(root, dir), {
			version,
			updateOrigin: updates.origin,
			releaseKeys: updates.releaseKeys,
		});
	const installed = await build("Hudson", "0.1.0");
	const home = join(root, "home");
	const cli = join(root, "hudson-cli");
	writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
	chmodSync(cli, 0o755);

	let app: ElectronApplication | undefined;
	stack.defer(() => app?.close());
	const launch = async () => {
		app = await _electron.launch({
			executablePath,
			args: [installed, `--user-data-dir=${join(root, "profile")}`],
			env: {
				HUDSON_HOME: home,
				HUDSON_CLI: cli,
				HOME: homedir(),
				PATH: process.env.PATH ?? "",
				LANG: "en_US.UTF-8",
			},
		});
		const page = await app.firstWindow({ timeout: 20_000 });
		await page.waitForLoadState();
		page.setDefaultTimeout(20_000);
		return { app, page };
	};

	const first = await launch();
	expect(first.page.url()).toBe("hudson-desktop://app/pair");
	await expect(
		first.page.getByRole("button", { name: "Set up this computer" }).count(),
	).resolves.toBe(1);

	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const invite = await owner.inviteHost();
	const [enrolled] = await Promise.all([
		bridge<{ readonly accountId: string; readonly hostId: string }>(
			first.page,
			"hudson:enrollment:pair",
			{
				id: "pair-1",
				invitation: invite.link,
				confirmed: true,
			},
		),
		invite.welcome(),
	]);
	expect(enrolled.accountId).toBe(owner.account);
	const status = JSON.parse((await hudson(home, ["hub", "status", "--json"])).stdout) as {
		readonly enrolled: boolean;
		readonly hostId: string;
	};
	expect(status).toMatchObject({ enrolled: true, hostId: enrolled.hostId });
	await expect(bridge(first.page, "hudson:enrollment:identity")).resolves.toMatchObject({
		accountId: owner.account,
		hostId: enrolled.hostId,
	});

	await expect(
		bridge(first.page, "hudson:control-plane:check", { id: "check-1", origin: cp.origin }),
	).resolves.toMatchObject({
		origin: cp.origin,
		reachable: true,
		status: 200,
		version: { hubSubprotocol: "hudson.hub.v1", ssp: { major: 1 } },
	});
	await expect(
		bridge(first.page, "hudson:control-plane:check", {
			id: "check-2",
			origin: `${cp.origin}/account?next=1`,
		}),
	).rejects.toThrow("Enter the HTTPS address of your control plane");
	await expect(
		bridge(first.page, "hudson:enrollment:issuer-request", {
			id: "version-1",
			method: "GET",
			path: "/v1/version",
		}),
	).resolves.toMatchObject({ status: 200 });
	await expect(
		bridge(first.page, "hudson:enrollment:issuer-request", {
			id: "accounts-1",
			method: "GET",
			path: `/v1/accounts/${owner.account}`,
		}),
	).rejects.toThrow("not allowed from this host");
	const saved = join(root, "Saved notes.md");
	await first.app.evaluate(({ dialog }, target) => {
		dialog.showSaveDialog = (async () => ({ canceled: false, filePath: target })) as never;
	}, saved);
	await bridge(first.page, "hudson:files:save", {
		name: "notes.md",
		bytes: [...new TextEncoder().encode("# Desk notes\n")],
	});
	expect(readFileSync(saved, "utf8")).toBe("# Desk notes\n");

	await first.app.evaluate(({ Notification }) => {
		const shown: string[] = [];
		(globalThis as { shownNotifications?: string[] }).shownNotifications = shown;
		Notification.prototype.show = function (this: InstanceType<typeof Notification>) {
			shown.push(this.title);
			setTimeout(() => this.emit("click"), 20);
		};
	});
	await first.page.evaluate(() => {
		const received: unknown[] = [];
		const target = window as unknown as {
			notifyActions: unknown[];
			hudsonDesktop: { subscribe(channel: string, listener: (payload: unknown) => void): unknown };
		};
		target.notifyActions = received;
		target.hudsonDesktop.subscribe("hudson:notify:action", (payload) => received.push(payload));
	});
	await bridge(first.page, "hudson:notify:subscribe");
	await bridge(first.page, "hudson:notify:show", {
		id: "notice-1",
		title: "Review ready",
		body: "Chief finished the review.",
		route: "/today",
	});
	await first.page.waitForFunction(
		() => (window as unknown as { notifyActions: unknown[] }).notifyActions.length === 1,
	);
	expect(
		await first.app.evaluate(
			() => (globalThis as { shownNotifications?: string[] }).shownNotifications,
		),
	).toEqual(["Review ready"]);
	expect(
		await first.page.evaluate(
			() => (window as unknown as { notifyActions: unknown[] }).notifyActions[0],
		),
	).toMatchObject({ notificationId: "notice-1", action: "open" });

	const opened = first.app.waitForEvent("window");
	await bridge(first.page, "hudson:window:open", "/today");
	const second = await opened;
	await second.waitForLoadState();
	expect(first.app.windows()).toHaveLength(2);
	await expect(bridge(second, "hudson:app:info")).resolves.toMatchObject({ version: "0.1.0" });

	await updates.publish("0.2.0", await build("release-0.2.0", "0.2.0"), root);
	await expect(bridge(first.page, "hudson:updates:check")).resolves.toMatchObject({
		state: "available",
		version: "0.2.0",
	});
	await expect(
		bridge(first.page, "hudson:updates:install", { restart: false }),
	).resolves.toMatchObject({
		state: "installed",
		version: "0.2.0",
	});
	await first.app.close();

	const upgraded = await launch();
	await expect(bridge(upgraded.page, "hudson:app:info")).resolves.toMatchObject({
		version: "0.2.0",
	});
	await expect(bridge(upgraded.page, "hudson:enrollment:identity")).resolves.toMatchObject({
		hostId: enrolled.hostId,
	});

	const broken = await build("release-0.3.0", "0.3.0");
	writeFileSync(join(broken, "main.cjs"), "process.exit(3);\n");
	await updates.publish("0.3.0", broken, root);
	await expect(bridge(upgraded.page, "hudson:updates:check")).resolves.toMatchObject({
		state: "available",
		version: "0.3.0",
	});
	await expect(
		bridge(upgraded.page, "hudson:updates:install", { restart: false }),
	).resolves.toMatchObject({ state: "rolled_back", version: "0.3.0" });
	expect(JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version).toBe("0.2.0");
	await upgraded.app.close();

	const after = await launch();
	await expect(bridge(after.page, "hudson:app:info")).resolves.toMatchObject({ version: "0.2.0" });
	await expect(bridge(after.page, "hudson:updates:state")).resolves.toMatchObject({
		currentVersion: "0.2.0",
	});
}, 240_000);

test("H12: the packaged desktop build carries the v1 fuses, a valid signature, and refuses a tampered app archive", async () => {
	if (process.platform !== "darwin") return;
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-desktop-pack-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const executablePath = await electronRuntime(root);
	const distribution = await buildDesktopRoom(join(root, "distribution"), { version: "0.4.2" });
	const hostCli = join(root, "hudson");
	expect(
		Bun.spawnSync([
			process.execPath,
			"build",
			"--compile",
			"--external",
			"web-tree-sitter",
			"--external",
			"web-tree-sitter/*",
			CLI,
			"--define",
			'HUDSON_VERSION="0.4.2"',
			"--outfile",
			hostCli,
		]).exitCode,
	).toBe(0);
	mkdirSync(join(root, "owner-rooms/desktop"), { recursive: true });
	writeFileSync(join(root, "owner-rooms/desktop/room-assets.json"), '{"outputFiles":[]}');
	const packaged = packageDesktop({
		electron: join(executablePath, "../../.."),
		distribution,
		hostCli,
		outDir: join(root, "out"),
		adHoc: true,
	});
	expect(packaged.fuses).toMatchObject({ ok: true, version: "v1", mismatches: [] });
	expect(packaged.executable).toBe(join(packaged.root, "Contents/MacOS/Hudson"));
	expect(existsSync(packaged.executable)).toBe(true);
	expect(existsSync(join(packaged.root, "Contents/MacOS/Electron"))).toBe(false);
	expect(
		Bun.spawnSync([
			"plutil",
			"-extract",
			"CFBundleExecutable",
			"raw",
			"-o",
			"-",
			join(packaged.root, "Contents/Info.plist"),
		])
			.stdout.toString()
			.trim(),
	).toBe("Hudson");
	expect(
		Bun.spawnSync([
			"plutil",
			"-extract",
			"NSMicrophoneUsageDescription",
			"raw",
			"-o",
			"-",
			join(packaged.root, "Contents/Info.plist"),
		]).stdout.toString(),
	).toContain("voice conversations");
	expect(packaged.signature).toContain("Identifier=app.hudson.desktop");
	const hostApp = join(packaged.root, "Contents/Resources/host/Hudson Host.app");
	const helperApps = [
		"Electron Helper.app",
		"Electron Helper (GPU).app",
		"Electron Helper (Plugin).app",
		"Electron Helper (Renderer).app",
	].map((name) => join(packaged.root, "Contents/Frameworks", name));
	for (const bundle of [packaged.root, hostApp, ...helperApps]) {
		expect(
			Bun.spawnSync(["codesign", "--verify", "--strict", "--verbose=2", bundle]).exitCode,
		).toBe(0);
	}
	const readEntitlements = (target: string) =>
		Bun.spawnSync(["codesign", "-d", "--entitlements", ":-", target], {
			stdout: "pipe",
			stderr: "pipe",
		}).stdout.toString();
	const mainEntitlements = readEntitlements(packaged.root);
	expect(mainEntitlements).toContain("com.apple.security.cs.allow-jit");
	expect(mainEntitlements).toContain("com.apple.security.device.audio-input");
	expect(mainEntitlements).not.toContain("com.apple.security.cs.allow-unsigned-executable-memory");
	for (const helper of helperApps) {
		const helperEntitlements = readEntitlements(helper);
		expect(helperEntitlements).toContain("com.apple.security.cs.allow-jit");
		expect(helperEntitlements).toContain("com.apple.security.device.audio-input");
		expect(helperEntitlements).not.toContain(
			"com.apple.security.cs.allow-unsigned-executable-memory",
		);
	}
	const hostEntitlements = readEntitlements(hostApp);
	expect(hostEntitlements).not.toContain("com.apple.security.cs.allow-jit");
	expect(hostEntitlements).not.toContain("com.apple.security.cs.allow-unsigned-executable-memory");
	expect(packaged.hostCli).toBe(
		join(packaged.root, "Contents/Resources/host/Hudson Host.app/Contents/MacOS/hudson"),
	);
	expect(
		JSON.parse(Bun.spawnSync([packaged.hostCli, "--version", "--json"]).stdout.toString()),
	).toMatchObject({ version: "0.4.2" });
	expect(
		resolveHudsonCommand({
			env: {},
			packaged: true,
			resourcesPath: join(packaged.root, "Contents/Resources"),
			platform: "darwin",
		}),
	).toEqual([packaged.hostCli]);

	const boot = async (name: string) => {
		const result = join(root, `${name}.json`);
		const proc = Bun.spawn(
			[
				packaged.executable,
				`--hudson-update-trial=${result}`,
				`--user-data-dir=${join(root, name)}`,
			],
			{ stdout: "ignore", stderr: "ignore" },
		);
		const code = await Promise.race([
			proc.exited,
			Bun.sleep(30_000).then(() => {
				proc.kill();
				return -1;
			}),
		]);
		return {
			code,
			version: existsSync(result) ? JSON.parse(readFileSync(result, "utf8")).version : null,
		};
	};
	await expect(boot("intact")).resolves.toEqual({ code: 0, version: "0.4.2" });

	const asar = join(packaged.root, "Contents/Resources/app.asar");
	const bytes = new Uint8Array(readFileSync(asar));
	const at = Buffer.from(bytes).indexOf(
		Buffer.from("The Hudson daemon returned an unusable room link."),
	);
	expect(at).toBeGreaterThan(0);
	bytes[at] = "t".charCodeAt(0);
	writeFileSync(asar, bytes);
	const tampered = await boot("tampered");
	expect(tampered.version).toBeNull();
	expect(tampered.code).not.toBe(0);
}, 120_000);

test("H12: first run in the desktop shell sets up the account and opens the browser for sign-in", async () => {
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-desktop-signin-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const executablePath = await electronRuntime(root);
	const distribution = await buildDesktopRoom(join(root, "distribution"));
	const home = join(root, "home");
	const cli = join(root, "hudson-cli");
	writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
	chmodSync(cli, 0o755);
	stack.defer(async () => {
		const daemon = join(home, "daemon.json");
		if (existsSync(daemon)) {
			const { pid } = JSON.parse(readFileSync(daemon, "utf8")) as { readonly pid: number };
			try {
				process.kill(pid, "SIGTERM");
			} catch {}
		}
	});
	const app = await _electron.launch({
		executablePath,
		args: [distribution, `--user-data-dir=${join(root, "profile")}`],
		env: {
			HUDSON_HOME: home,
			HUDSON_CLI: cli,
			HOME: homedir(),
			PATH: process.env.PATH ?? "",
			LANG: "en_US.UTF-8",
		},
	});
	stack.defer(() => app.close());
	await app.evaluate(({ shell }) => {
		const opened: string[] = [];
		(globalThis as { openedExternally?: string[] }).openedExternally = opened;
		shell.openExternal = (async (url: string) => {
			opened.push(url);
		}) as never;
	});
	const page = await app.firstWindow({ timeout: 20_000 });
	page.setDefaultTimeout(60_000);
	await page.getByRole("button", { name: "Set up this computer" }).click();
	await page.getByRole("heading", { name: "Sign in with OpenAI" }).waitFor();
	await page.getByRole("button", { name: "Sign in with OpenAI" }).click();
	await page.getByRole("heading", { name: "Finish signing in in your browser" }).waitFor();
	const opened = await (async () => {
		for (let i = 0; i < 200; i += 1) {
			const urls = await app.evaluate(
				() => (globalThis as { openedExternally?: string[] }).openedExternally,
			);
			if (urls?.length) return urls;
			await Bun.sleep(100);
		}
		return [];
	})();
	expect(opened).toHaveLength(1);
	const auth = new URL(opened[0] ?? "");
	expect(auth.protocol).toBe("https:");
	expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
	await page.getByRole("button", { name: "Cancel" }).click();
	await page.getByRole("heading", { name: "Sign in with OpenAI" }).waitFor();
	expect(existsSync(join(home, "daemon.json"))).toBe(true);
}, 180_000);

test("H12: first run in the desktop shell completes OpenAI OAuth callback, admits the subscription, and enters the chief room", async () => {
	await using stack = new AsyncDisposableStack();
	const root = await realpath(await mkdtemp(join(tmpdir(), "hh-ds-")));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const double = await startSignInDouble();
	stack.defer(() => double.stop());
	const executablePath = await electronRuntime(root);
	const distribution = await buildDesktopRoom(join(root, "distribution"));
	const userHome = join(root, "user-home");
	const xdgConfig = join(userHome, ".config");
	const hudsonHome = join(root, "h");
	const profileDir = join(root, "profile");
	const fakeBin = join(root, "fakebin");
	mkdirSync(userHome, { recursive: true });
	mkdirSync(xdgConfig, { recursive: true });
	mkdirSync(hudsonHome, { recursive: true, mode: 0o700 });
	chmodSync(hudsonHome, 0o700);
	mkdirSync(profileDir, { recursive: true });
	mkdirSync(fakeBin, { recursive: true });
	for (const tool of ["launchctl", "systemctl"]) {
		const shim = join(fakeBin, tool);
		writeFileSync(shim, "#!/bin/sh\nexit 0\n");
		chmodSync(shim, 0o755);
	}
	const cli = join(root, "hudson-cli");
	writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
	chmodSync(cli, 0o755);

	const fetchShimPath = join(root, "openai-fetch-shim.ts");
	const doubleFixturePath = new URL("../inference/fixtures/openai-double.ts", import.meta.url)
		.pathname;
	writeFileSync(
		fetchShimPath,
		[
			`import { throughDouble } from ${JSON.stringify(doubleFixturePath)};`,
			`const origin = process.env.HUDSON_OPENAI_DOUBLE ?? "";`,
			`const localFetch = globalThis.fetch;`,
			`globalThis.fetch = Object.assign(`,
			`	(input: RequestInfo | URL, init?: RequestInit) => {`,
			`		const target = input instanceof Request ? input.url : String(input);`,
			`		const routed = throughDouble(origin, target);`,
			`		if (routed === null && !/^https?:\\/\\/(127\\.0\\.0\\.1|localhost)[:/]/u.test(target)) {`,
			`			return Promise.reject(new Error(\`Refused non-loopback request to \${target}\`));`,
			`		}`,
			`		return localFetch(routed ?? input, init);`,
			`	},`,
			`	{ preconnect: () => {} },`,
			`);`,
		].join("\n"),
	);

	const daemon = Bun.spawn(
		[process.execPath, "--preload", fetchShimPath, CLI, "daemon", "run", "--home", hudsonHome],
		{
			detached: true,
			env: {
				...process.env,
				HUDSON_HOME: hudsonHome,
				HUDSON_OPENAI_DOUBLE: double.origin,
				HOME: userHome,
				XDG_CONFIG_HOME: xdgConfig,
				PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
			},
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	trackSubprocess(daemon);
	stack.defer(() => terminateProcessGroup(daemon));

	await waitFor(async () => {
		if (daemon.exitCode !== null) throw new Error(await new Response(daemon.stderr).text());
		if (!existsSync(join(hudsonHome, "daemon.json"))) return undefined;
		return (await hudson(hudsonHome, ["inference", "status", "--json"])).code === 0 || undefined;
	});

	const app = await _electron.launch({
		executablePath,
		args: [distribution, `--user-data-dir=${profileDir}`, "--use-mock-keychain"],
		env: {
			HUDSON_HOME: hudsonHome,
			HUDSON_CLI: cli,
			HOME: userHome,
			XDG_CONFIG_HOME: xdgConfig,
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
			LANG: "en_US.UTF-8",
		},
	});
	stack.defer(() =>
		Promise.race([
			app.close().catch(() => undefined),
			Bun.sleep(3_000).then(() => {
				try {
					app.process().kill("SIGKILL");
				} catch {}
			}),
		]),
	);
	await app.evaluate(({ shell }) => {
		const opened: string[] = [];
		(globalThis as { openedExternally?: string[] }).openedExternally = opened;
		shell.openExternal = (async (url: string) => {
			opened.push(url);
		}) as never;
	});

	const page = await app.firstWindow({ timeout: 20_000 });
	page.setDefaultTimeout(60_000);
	await page.getByRole("button", { name: "Set up this computer" }).click();
	await page.getByRole("heading", { name: "Sign in with OpenAI" }).waitFor();
	await page.getByRole("button", { name: "Sign in with OpenAI" }).click();
	await page.getByRole("heading", { name: "Finish signing in in your browser" }).waitFor();

	const authUrl = await waitFor(async () => {
		const urls = await app.evaluate(
			() => (globalThis as { openedExternally?: string[] }).openedExternally,
		);
		return urls?.[0];
	});
	const auth = new URL(authUrl);
	expect(auth.protocol).toBe("https:");
	expect(auth.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:[0-9a-f-]{36}$/i);
	expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
	expect(auth.searchParams.get("code_challenge")).toBeTruthy();
	expect(auth.searchParams.get("state")).toBeTruthy();

	const consent = await fetch(throughDouble(double.origin, authUrl) ?? authUrl, {
		redirect: "manual",
	});
	expect(consent.status).toBe(302);
	const callbackUrl = consent.headers.get("location");
	expect(callbackUrl).toBeTruthy();
	expect(new URL(callbackUrl ?? "").hostname).toBe("127.0.0.1");
	const callbackRes = await fetch(callbackUrl ?? "");
	expect(callbackRes.status).toBe(200);
	expect(await callbackRes.text()).toContain("Return to Hudson");

	await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/needs-you(?:#.*)?$/u, { timeout: 60_000 });

	const statusRes = await hudson(hudsonHome, ["inference", "status", "--json"]);
	expect(statusRes.code).toBe(0);
	const status = JSON.parse(statusRes.stdout) as {
		signedIn: boolean;
		profiles: { connection: string; admission: string; planUsage: string }[];
	};
	expect(status.signedIn).toBe(true);
	expect(
		status.profiles.some(
			(p) => p.connection === "connected" && p.admission === "ok" && p.planUsage === "enabled",
		),
	).toBe(true);
	expect(double.exchanges.map((exchange) => exchange.grant)).toContain("authorization_code");
	expect(double.admissions.length).toBeGreaterThan(0);
}, 180_000);
