import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopIpcEventChannel } from "@hudson/platform/desktop-ipc";
import { generateReleaseKeyPairEd25519 } from "@hudson/protocol/release-signing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { makeDesktopHostBridge } from "../../apps/desktop/src/host-bridge.ts";
import type { ValidatedSenderFrame } from "../../apps/desktop/src/ipc-router.ts";
import type { DesktopNativeContext } from "../../apps/desktop/src/native.ts";
import { makeSshHandlers } from "../../apps/desktop/src/native-ssh.ts";
import { makeUpdateHandlers } from "../../apps/desktop/src/native-updates.ts";
import { packDesktopArtifact, signDesktopRelease } from "../../apps/desktop/src/package-desktop.ts";
import { handleUpdateRequest, makeUpdateEnvLayer } from "../../apps/update/src/main.ts";

const sender = (windowId: string): ValidatedSenderFrame => ({
	origin: "app://-",
	protocol: "app:",
	isMainFrame: true,
	windowId,
	contentsId: undefined,
});

function makeTestNativeContext(
	userData: string,
	onEmit?: (channel: DesktopIpcEventChannel, payload: unknown, windowId?: string) => void,
): DesktopNativeContext {
	return {
		os: process.platform === "darwin" ? "macos" : "linux",
		version: "0.1.0",
		userData,
		host: makeDesktopHostBridge({ home: userData, command: [process.execPath] }),
		electron: {
			dialog: {
				showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
				showSaveDialog: async () => ({ canceled: true }),
			},
			shell: {
				openPath: async () => "",
				showItemInFolder: () => {},
				openExternal: async () => {},
			},
			notifications: {
				isSupported: () => false,
				create: () => ({ show: () => {}, close: () => {}, on: () => {} }),
			},
			app: {
				isPackaged: false,
				setBadgeCount: () => true,
				getAppPath: () => userData,
				relaunch: () => {},
				quit: () => {},
			},
			execPath: process.execPath,
			powerSaveBlocker: { start: () => 1, stop: () => {} },
			nativeTheme: { themeSource: "system" },
			safeStorage: {
				isEncryptionAvailable: () => false,
				encryptString: (plain) => new TextEncoder().encode(plain),
				decryptString: (bytes) => new TextDecoder().decode(bytes),
			},
		},
		emit: (channel, payload, windowId) =>
			Effect.sync(() => {
				onEmit?.(channel, payload, windowId);
			}),
		parentWindow: () => undefined,
		onWindowClosed: () => {},
	};
}

async function startTestUpdateServer(stack: AsyncDisposableStack) {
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
	const key = await generateReleaseKeyPairEd25519("desktop-update-invariants");
	const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey));
	const origin = `http://127.0.0.1:${server.port}`;
	const target = `${process.platform}-${process.arch}` as "darwin-arm64";
	return {
		origin,
		target,
		releaseKeys: [{ keyId: key.keyId, publicKey: raw }],
		async publish(version: string, distRoot: string, scratchDir: string) {
			const artifact = join(scratchDir, `hudson-desktop-${target}-${version}.tar.gz`);
			packDesktopArtifact(distRoot, artifact);
			const files = await signDesktopRelease({
				origin,
				version,
				minFrom: "0.1.0",
				channel: "stable",
				target,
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

test("native-updates recovers from corrupt state.json, preserves installRoot when staging is missing, and rolls back previousRoot on second rename failure", async () => {
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-native-updates-"));
	stack.defer(async () => {
		if (process.platform === "darwin") {
			try {
				execFileSync("chflags", ["-R", "nouchg", root]);
			} catch {}
		}
		await rm(root, { recursive: true, force: true });
	});

	const corruptUserData = join(root, "corrupt-user-data");
	mkdirSync(join(corruptUserData, "updates"), { recursive: true });
	writeFileSync(join(corruptUserData, "updates", "state.json"), "{corrupt-json");
	const corruptHandlers = makeUpdateHandlers(makeTestNativeContext(corruptUserData), {
		origin: "http://127.0.0.1:1",
		trustedKeys: [],
		target: `${process.platform}-${process.arch}` as "darwin-arm64",
		installRoot: join(root, "unused-install"),
		trialCommand: () => ["true"],
		relaunch: () => {},
	});
	const corruptStateHandler = corruptHandlers["hudson:updates:state"];
	if (!corruptStateHandler) {
		throw new Error("Missing hudson:updates:state handler");
	}
	const corruptState = await Effect.runPromise(corruptStateHandler(undefined, sender("w1")));
	expect(corruptState).toMatchObject({ state: "idle", channel: "stable" });

	const badShapeUserData = join(root, "bad-shape-user-data");
	mkdirSync(join(badShapeUserData, "updates"), { recursive: true });
	writeFileSync(
		join(badShapeUserData, "updates", "state.json"),
		JSON.stringify({ channel: "unknown-channel", journal: 123 }),
	);
	const badShapeHandlers = makeUpdateHandlers(makeTestNativeContext(badShapeUserData), {
		origin: "http://127.0.0.1:1",
		trustedKeys: [],
		target: `${process.platform}-${process.arch}` as "darwin-arm64",
		installRoot: join(root, "unused-install-2"),
		trialCommand: () => ["true"],
		relaunch: () => {},
	});
	const badShapeStateHandler = badShapeHandlers["hudson:updates:state"];
	if (!badShapeStateHandler) {
		throw new Error("Missing hudson:updates:state handler");
	}
	const badShapeState = await Effect.runPromise(badShapeStateHandler(undefined, sender("w1")));
	expect(badShapeState).toMatchObject({ state: "idle", channel: "stable" });

	const updates = await startTestUpdateServer(stack);
	const distRoot = join(root, "dist-0.2.0");
	mkdirSync(distRoot, { recursive: true });
	writeFileSync(join(distRoot, "marker.txt"), "0.2.0");
	await updates.publish("0.2.0", distRoot, root);

	const installRootMissingStaging = join(root, "HudsonMissing.app");
	mkdirSync(installRootMissingStaging, { recursive: true });
	writeFileSync(join(installRootMissingStaging, "marker.txt"), "0.1.0");
	const missingStagingHandlers = makeUpdateHandlers(
		makeTestNativeContext(join(root, "ud-missing-staging")),
		{
			origin: updates.origin,
			trustedKeys: updates.releaseKeys,
			target: updates.target,
			installRoot: installRootMissingStaging,
			trialCommand: (stagedRoot, resultFile) => [
				process.execPath,
				"-e",
				`const fs = require("node:fs"); fs.rmSync(${JSON.stringify(stagedRoot)}, { recursive: true, force: true }); fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ version: "0.2.0" }));`,
			],
			relaunch: () => {},
		},
	);
	const missingInstallHandler = missingStagingHandlers["hudson:updates:install"];
	if (!missingInstallHandler) {
		throw new Error("Missing hudson:updates:install handler");
	}
	const missingRes = await Effect.runPromise(
		missingInstallHandler({ restart: false }, sender("w1")),
	);
	expect(missingRes).toMatchObject({ outcome: "rolled_back" });
	expect(readFileSync(join(installRootMissingStaging, "marker.txt"), "utf8")).toBe("0.1.0");
	expect(existsSync(`${installRootMissingStaging}.previous`)).toBe(false);

	if (process.platform === "darwin") {
		const installRootRollback = join(root, "HudsonRollback.app");
		mkdirSync(installRootRollback, { recursive: true });
		writeFileSync(join(installRootRollback, "marker.txt"), "0.1.0-intact");
		const rollbackHandlers = makeUpdateHandlers(makeTestNativeContext(join(root, "ud-rollback")), {
			origin: updates.origin,
			trustedKeys: updates.releaseKeys,
			target: updates.target,
			installRoot: installRootRollback,
			trialCommand: (stagedRoot, resultFile) => [
				process.execPath,
				"-e",
				`const fs = require("node:fs"); const cp = require("node:child_process"); fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ version: "0.2.0" })); cp.execFileSync("chflags", ["uchg", ${JSON.stringify(stagedRoot)}]);`,
			],
			relaunch: () => {},
		});
		const rollbackInstallHandler = rollbackHandlers["hudson:updates:install"];
		if (!rollbackInstallHandler) {
			throw new Error("Missing hudson:updates:install handler");
		}
		const rollbackRes = await Effect.runPromise(
			rollbackInstallHandler({ restart: false }, sender("w1")),
		);
		expect(rollbackRes).toMatchObject({ outcome: "rolled_back" });
		expect(existsSync(installRootRollback)).toBe(true);
		expect(readFileSync(join(installRootRollback, "marker.txt"), "utf8")).toBe("0.1.0-intact");
		expect(existsSync(`${installRootRollback}.previous`)).toBe(false);
	}
}, 60_000);

test("native-ssh handles spawn ENOENT safely, stops prior duplicate linger children, and blocks cross-window cancel", async () => {
	await using stack = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hh-native-ssh-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));

	const events: Array<{
		readonly channel: DesktopIpcEventChannel;
		readonly payload: Record<string, unknown>;
		readonly windowId?: string;
	}> = [];
	const handlers = makeSshHandlers(
		makeTestNativeContext(root, (channel, payload, windowId) => {
			events.push({
				channel,
				payload: (payload ?? {}) as Record<string, unknown>,
				...(windowId !== undefined ? { windowId } : {}),
			});
		}),
	);

	const sshLinger = handlers["hudson:service:ssh-linger"];
	const sshLingerCancel = handlers["hudson:service:ssh-linger-cancel"];
	if (!sshLinger || !sshLingerCancel) {
		throw new Error("Missing SSH linger handlers");
	}

	const prevPath = process.env.PATH;
	process.env.PATH = join(root, "empty-bin");
	mkdirSync(process.env.PATH, { recursive: true });
	try {
		await Effect.runPromise(
			sshLinger({ id: "linger-enoent", destination: "example.internal" }, sender("win-1")),
		);
		for (let i = 0; i < 50; i++) {
			if (
				events.some(
					(e) => e.channel === "hudson:service:ssh-progress" && e.payload.id === "linger-enoent",
				)
			) {
				break;
			}
			await Bun.sleep(20);
		}
		const enoentEvent = events.find(
			(e) => e.channel === "hudson:service:ssh-progress" && e.payload.id === "linger-enoent",
		);
		expect(enoentEvent).toBeDefined();
		expect(enoentEvent?.payload.exitCode).toBe(1);
		expect(typeof enoentEvent?.payload.error).toBe("string");
		expect(enoentEvent?.windowId).toBe("win-1");
	} finally {
		process.env.PATH = prevPath;
	}

	const binDir = join(root, "bin");
	mkdirSync(binDir, { recursive: true });
	const pidLog = join(root, "script-pids.log");
	const fakeScript = join(binDir, "script");
	writeFileSync(
		fakeScript,
		`#!/bin/sh\necho "$$" >> "${pidLog}"\ntrap 'exit 0' TERM INT\nwhile true; do sleep 1; done\n`,
		{ mode: 0o755 },
	);
	process.env.PATH = `${binDir}:${prevPath ?? ""}`;
	try {
		const readPids = () =>
			existsSync(pidLog)
				? readFileSync(pidLog, "utf8")
						.trim()
						.split("\n")
						.map((line) => Number(line))
						.filter((n) => Number.isInteger(n) && n > 0)
				: [];
		await Effect.runPromise(
			sshLinger({ id: "linger-dup", destination: "example.internal" }, sender("win-1")),
		);
		let pids: number[] = [];
		for (let i = 0; i < 60; i++) {
			pids = readPids();
			if (pids.length >= 1) break;
			await Bun.sleep(50);
		}
		expect(pids).toHaveLength(1);
		const crossWindowSpawn = await Effect.runPromiseExit(
			sshLinger({ id: "linger-dup", destination: "example.internal" }, sender("win-2")),
		);
		expect(Exit.isFailure(crossWindowSpawn)).toBe(true);

		const crossWindowCancel = await Effect.runPromiseExit(
			sshLingerCancel("linger-dup", sender("win-2")),
		);
		expect(Exit.isFailure(crossWindowCancel)).toBe(true);

		await Effect.runPromise(
			sshLinger({ id: "linger-dup", destination: "example.internal" }, sender("win-1")),
		);
		for (let i = 0; i < 60; i++) {
			pids = readPids();
			if (pids.length >= 2) break;
			await Bun.sleep(50);
		}
		expect(pids).toHaveLength(2);
		const [firstPid, secondPid] = pids;
		if (firstPid === undefined || secondPid === undefined) {
			throw new Error("Expected two recorded script PIDs");
		}
		const isAlive = (pid: number) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		for (let i = 0; i < 40 && isAlive(firstPid); i++) await Bun.sleep(25);
		expect(isAlive(firstPid)).toBe(false);

		await Effect.runPromise(sshLingerCancel("linger-dup", sender("win-1")));
		for (let i = 0; i < 40 && isAlive(secondPid); i++) await Bun.sleep(25);
		expect(isAlive(secondPid)).toBe(false);
	} finally {
		process.env.PATH = prevPath;
		rmSync(binDir, { recursive: true, force: true });
	}
}, 30_000);
