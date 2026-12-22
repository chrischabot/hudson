import { expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSshProbeMarkers } from "@hudson/host/environments-ssh";
import { verifyHostPayload } from "@hudson/host/identity";
import {
	type ConnectedPeerProtocol,
	type DetachedSwapStatus,
	evaluateSwapProtocolGuard,
	type ProtocolVersions,
	parseDetachedSwapStatus,
	parseProtocolVersionsOutput,
	SSH_INSTALLER_RECEIPT_DOMAIN,
	type SwapGuardVerdict,
	sshDetachedSwapCommand,
	sshDetachedSwapStatusCommand,
	sshSwapGuardCommand,
} from "@hudson/host/ssh-install";
import { sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlDecode } from "@hudson/protocol/crypto";
import type { ReleaseTarget } from "@hudson/protocol/release";
import {
	generateReleaseKeyPairEd25519,
	type ReleaseKeyPairEd25519,
	signRelease,
} from "@hudson/protocol/release-signing";
import * as Effect from "effect/Effect";
import { resolveCliVersion } from "../../apps/cli/src/arguments.ts";
import { handleUpdateRequest, makeUpdateEnvLayer } from "../../apps/update/src/main.ts";
import { waitFor } from "../edge/cli.ts";
import { installDoubles } from "./doubles.ts";
import { refusal, startParent, stopTarget } from "./ssh-parent.ts";

const TARGET = `${process.platform}-${process.arch}` as ReleaseTarget;
const VERSION = resolveCliVersion();
const MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const ARTIFACT = new TextEncoder().encode(`#!/bin/sh\nexec '${process.execPath}' '${MAIN}' "$@"\n`);

async function releaseServer(clean: AsyncDisposableStack) {
	const bucket = new Map<string, Uint8Array>();
	let artifactRequests = 0;
	let oversizedServe: { readonly key: string; readonly onChunk: () => void } | undefined;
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
		fetch: (request) => {
			const pathname = new URL(request.url).pathname;
			if (pathname.startsWith("/releases/") && !pathname.endsWith(".json")) {
				artifactRequests += 1;
				if (oversizedServe && pathname === `/${oversizedServe.key}`) {
					const notify = oversizedServe.onChunk;
					const stream = new ReadableStream<Uint8Array>({
						async pull(controller) {
							notify();
							controller.enqueue(new Uint8Array(4096).fill(0x41));
							await Bun.sleep(5);
						},
					});
					return new Response(stream, {
						headers: { "Content-Type": "application/octet-stream" },
					});
				}
			}
			return Effect.runPromise(handleUpdateRequest(request).pipe(Effect.provide(layer)));
		},
	});
	clean.defer(() => server.stop(true));
	const origin = `http://127.0.0.1:${server.port}`;
	const trusted = await generateReleaseKeyPairEd25519("ssh-release");
	const rogue = await generateReleaseKeyPairEd25519("ssh-release");
	const sign = (key: ReleaseKeyPairEd25519, artifactOrigin = origin) =>
		signRelease({
			origin: artifactOrigin,
			version: VERSION,
			minFrom: "0.1.0",
			channel: "stable",
			feedChannel: "stable",
			manifestName: "host-manifest.json",
			target: TARGET,
			artifactName: `hudson-${TARGET}`,
			artifactBytes: ARTIFACT,
			key,
			releasedAt: new Date().toISOString(),
		});
	const enc = new TextEncoder();
	return {
		origin,
		keysJson: JSON.stringify([
			{ ...(await crypto.subtle.exportKey("jwk", trusted.publicKey)), kid: trusted.keyId },
		]),
		artifactRequests: () => artifactRequests,
		resetCounters: () => {
			artifactRequests = 0;
		},
		setOversizedServe: (
			spec: { readonly key: string; readonly onChunk: () => void } | undefined,
		) => {
			oversizedServe = spec;
		},
		publish: async (
			input: {
				served?: Uint8Array;
				manifestKey?: ReleaseKeyPairEd25519;
				mutateManifest?: (json: string) => string;
				artifactOrigin?: string;
			} = {},
		) => {
			const files = await sign(trusted, origin);
			let manifest = input.manifestKey ? (await sign(input.manifestKey)).manifest : files.manifest;
			if (input.artifactOrigin) {
				const signedForeign = await sign(trusted, input.artifactOrigin);
				const foreignManifest = JSON.parse(signedForeign.manifest) as Record<string, unknown>;
				manifest = JSON.stringify(foreignManifest);
			}
			if (input.mutateManifest) manifest = input.mutateManifest(manifest);
			bucket.set(files.artifactKey, input.served ?? ARTIFACT);
			bucket.set(files.manifestKey, enc.encode(manifest));
			bucket.set(files.feedKey, enc.encode(files.feed));
			return files;
		},
		rogue,
	};
}

const target = async (clean: AsyncDisposableStack) => {
	const home = await mkdtemp(join(tmpdir(), "hh-ssh-target-"));
	clean.defer(async () => {
		stopTarget(home);
		await rm(home, { recursive: true, force: true });
	});
	return home;
};

test("UJ-03: a host added over SSH without Hudson gets the verified signed release installed and enrols", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const releases = await releaseServer(clean);
	const parent = await startParent(clean, {
		HUDSON_UPDATE_ORIGIN: releases.origin,
		HUDSON_UPDATE_PUBLIC_KEYS: releases.keysJson,
	});
	await releases.publish();
	const home = await target(clean);
	await doubles.sshHost("fresh-box", { home, bare: true });

	const added = await parent.call("host.add", { mode: "ssh", alias: "fresh-box" });
	await parent.forgetMaster("fresh-box");
	const targetId = JSON.parse(readFileSync(join(home, "identity.json"), "utf8")).hostId;
	expect(added).toMatchObject({ name: "fresh-box", mode: "ssh", hostId: targetId, state: "ready" });
	expect(readlinkSync(join(home, "bin", "hudson"))).toBe(join("..", "releases", VERSION, "hudson"));
	expect(new Uint8Array(readFileSync(join(home, "releases", VERSION, "hudson")))).toEqual(ARTIFACT);

	const onTarget = JSON.parse(readFileSync(join(home, "installer-receipt.json"), "utf8"));
	expect(onTarget.receipt).toMatchObject({
		installer: parent.hostId,
		alias: "fresh-box",
		version: VERSION,
		target: TARGET,
		sha256: sha256Hex(ARTIFACT),
		bytes: ARTIFACT.byteLength,
		releaseKeyId: "ssh-release",
	});
	expect(
		verifyHostPayload(
			parent.identityPem,
			SSH_INSTALLER_RECEIPT_DOMAIN,
			onTarget.receipt,
			base64UrlDecode(onTarget.signature),
		),
	).toBe(true);
	const detail = await parent.call("host.detail", { host: "fresh-box" });
	expect(detail).toMatchObject({ hostId: targetId, state: "ready" });
	expect((detail.facts as Record<string, unknown>).installer).toEqual(onTarget);
	const remote = doubles.viaProxy(parent.home, "fresh-box");
	expect(await remote("host.identity", {})).toMatchObject({ hostId: targetId });

	const again = await parent.call("host.add", { mode: "ssh", alias: "fresh-box" });
	expect(again).toMatchObject({ hostId: targetId, state: "ready" });
	const commands = readFileSync(join(doubles.dir, "ssh.log"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line).command as string);
	expect(commands.filter((command) => command.includes("hudson-install"))).toHaveLength(1);
}, 180_000);

test("UJ-03: a tampered archive or a manifest signed by an untrusted key is refused and nothing is installed", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const releases = await releaseServer(clean);
	const parent = await startParent(clean, {
		HUDSON_UPDATE_ORIGIN: releases.origin,
		HUDSON_UPDATE_PUBLIC_KEYS: releases.keysJson,
	});
	const tampered = ARTIFACT.slice();
	tampered[tampered.length - 2] = 0x23;
	const cases = [
		{
			alias: "tampered-box",
			publish: { served: tampered },
			reason: "digest_mismatch",
			expectZeroArtifactRequests: false,
		},
		{
			alias: "forged-box",
			publish: { manifestKey: releases.rogue },
			reason: "invalid_signature",
			expectZeroArtifactRequests: true,
		},
		{
			alias: "mutated-manifest-box",
			publish: {
				mutateManifest: (json: string) => {
					const parsed = JSON.parse(json) as { manifest: { notes: string } };
					parsed.manifest.notes = "tampered-after-sign";
					return JSON.stringify(parsed);
				},
			},
			reason: "invalid_signature",
			expectZeroArtifactRequests: true,
		},
	];
	for (const item of cases) {
		releases.resetCounters();
		await releases.publish(item.publish);
		const home = await target(clean);
		await doubles.sshHost(item.alias, { home, bare: true });
		const refused = await refusal(parent.call("host.add", { mode: "ssh", alias: item.alias }));
		expect(refused).toMatchObject({
			code: "not_authorised",
			details: { step: "install", problem: "release_invalid", reason: item.reason },
		});
		if (item.expectZeroArtifactRequests) {
			expect(releases.artifactRequests()).toBe(0);
		}
		for (const path of ["bin", "releases", "installer-receipt.json", "daemon.json"])
			expect(existsSync(join(home, path))).toBe(false);
		expect((await parent.call("host.list")).hosts).toEqual([
			expect.objectContaining({ name: "local" }),
		]);
	}

	let secondServerHits = 0;
	const foreignServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			secondServerHits += 1;
			return new Response(ARTIFACT);
		},
	});
	clean.defer(() => foreignServer.stop(true));
	releases.resetCounters();
	await releases.publish({ artifactOrigin: `http://127.0.0.1:${foreignServer.port}` });
	const crossOriginHome = await target(clean);
	await doubles.sshHost("cross-origin-box", { home: crossOriginHome, bare: true });
	const crossOriginRefused = await refusal(
		parent.call("host.add", { mode: "ssh", alias: "cross-origin-box" }),
	);
	expect(crossOriginRefused).toMatchObject({
		code: "not_authorised",
		details: { step: "install", problem: "release_invalid", reason: "invalid_manifest" },
	});
	expect(secondServerHits).toBe(0);
	expect(releases.artifactRequests()).toBe(0);
	for (const path of ["bin", "releases", "installer-receipt.json", "daemon.json"])
		expect(existsSync(join(crossOriginHome, path))).toBe(false);

	let chunksSent = 0;
	const files = await releases.publish();
	releases.setOversizedServe({
		key: files.artifactKey,
		onChunk: () => {
			chunksSent += 1;
		},
	});
	const oversizedHome = await target(clean);
	await doubles.sshHost("oversized-box", { home: oversizedHome, bare: true });
	const oversizedRefused = await refusal(
		parent.call("host.add", { mode: "ssh", alias: "oversized-box" }),
	);
	expect(oversizedRefused).toMatchObject({ code: "unavailable" });
	expect(chunksSent).toBeGreaterThan(0);
	expect(chunksSent).toBeLessThan(8);
	for (const path of ["bin", "releases", "installer-receipt.json", "daemon.json"])
		expect(existsSync(join(oversizedHome, path))).toBe(false);

	const commands = readFileSync(join(doubles.dir, "ssh.log"), "utf8");
	expect(commands).not.toContain("hudson-install");
}, 180_000);

test("ssh-install --protocol-versions swap guard blocks incompatible peers and executes SIGHUP-immune detached swap", async () => {
	await using clean = new AsyncDisposableStack();
	const home = await target(clean);
	mkdirSync(join(home, "releases", "1.0.0"), { recursive: true });
	mkdirSync(join(home, "releases", "1.1.0"), { recursive: true });
	mkdirSync(join(home, "bin"), { recursive: true });

	const makeMockBinary = (path: string, ver: string, minMinor: number, maxMinor: number) => {
		const script = [
			"#!/bin/sh",
			'if [ "$1" = "--protocol-versions" ]; then',
			`  printf '{"ssp":{"major":1,"min":${minMinor},"max":${maxMinor}},"rp":"1.0","bp":"1.0"}\\n'`,
			"  exit 0",
			"fi",
			'if [ "$1" = "--version" ]; then',
			`  printf 'Hudson ${ver} (test)\\n'`,
			"  exit 0",
			"fi",
			"exit 0",
		].join("\n");
		writeFileSync(path, `${script}\n`);
		chmodSync(path, 0o755);
	};

	const oldBin = join(home, "releases", "1.0.0", "hudson");
	const newBin = join(home, "releases", "1.1.0", "hudson");
	makeMockBinary(oldBin, "1.0.0", 0, 1);
	makeMockBinary(newBin, "1.1.0", 1, 2);
	symlinkSync(join("..", "releases", "1.0.0", "hudson"), join(home, "bin", "hudson"));

	const runSh = async (command: string) => {
		const proc = Bun.spawn(["sh", "-c", command], {
			env: { ...process.env, HUDSON_HOME: home },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { stdout, stderr, code };
	};

	const guardOk = await runSh(
		sshSwapGuardCommand("GUARD_OK", newBin, { requiredSspMajor: 1, requiredSspMinor: 2 }),
	);
	expect(guardOk.code).toBe(0);
	const guardMarkers = parseSshProbeMarkers(guardOk.stdout, "GUARD_OK");
	const parsedProto: ProtocolVersions | undefined = parseProtocolVersionsOutput(
		guardMarkers.PROTOCOL_VERSIONS ?? "",
	);
	expect(parsedProto).toEqual({
		ssp: { major: 1, min: 1, max: 2 },
		rp: "1.0",
		bp: "1.0",
	});
	if (!parsedProto) throw new Error("Expected parsed protocol versions");

	const okPeer: ConnectedPeerProtocol = {
		name: "desktop-1",
		sspMajor: 1,
		sspMinor: 2,
		rp: "1.0",
	};
	const okVerdict: SwapGuardVerdict = evaluateSwapProtocolGuard(parsedProto, [okPeer]);
	expect(okVerdict).toEqual({ compatible: true });
	expect(
		evaluateSwapProtocolGuard(parsedProto, [
			{ name: "desktop-legacy", sspMajor: 1, sspMinor: 0 },
			{ name: "mobile-ok", sspMajor: 1, sspMinor: 1 },
		]),
	).toEqual({
		compatible: false,
		reason: "protocol_incompatible",
		heldBy: ["desktop-legacy"],
	});

	const guardFail = await runSh(
		sshSwapGuardCommand("GUARD_FAIL", newBin, { requiredSspMajor: 1, requiredSspMinor: 0 }),
	);
	expect(guardFail.code).not.toBe(0);
	expect(parseSshProbeMarkers(guardFail.stdout, "GUARD_FAIL").ERR).toBe("protocol_guard");

	const blockedSwap = await runSh(
		sshDetachedSwapCommand({
			marker: "SWAP_BLK",
			opId: "op-blocked-1",
			version: "1.1.0",
			delaySeconds: 0,
			stopDaemon: false,
			startDaemon: false,
			requiredSspMajor: 1,
			requiredSspMinor: 0,
		}),
	);
	expect(blockedSwap.code).not.toBe(0);
	expect(parseSshProbeMarkers(blockedSwap.stdout, "SWAP_BLK").ERR).toBe("protocol_guard");
	expect(readlinkSync(join(home, "bin", "hudson"))).toBe(join("..", "releases", "1.0.0", "hudson"));

	const opId = "op-sighup-1";
	const swapCmd = sshDetachedSwapCommand({
		marker: "SWAP_GO",
		opId,
		version: "1.1.0",
		delaySeconds: 0,
		stopDaemon: false,
		startDaemon: false,
		requiredSspMajor: 1,
		requiredSspMinor: 2,
	});
	const launched = await runSh(`${swapCmd}; kill -HUP $$ 2>/dev/null || true`);
	expect(launched.code).toBe(0);
	expect(parseSshProbeMarkers(launched.stdout, "SWAP_GO").DETACHED).toBe(opId);

	const statusResult: DetachedSwapStatus = await waitFor(async () => {
		const polled = await runSh(sshDetachedSwapStatusCommand("SWAP_POLL", opId));
		const markers = parseSshProbeMarkers(polled.stdout, "SWAP_POLL");
		const parsed = parseDetachedSwapStatus(markers);
		return parsed !== undefined && parsed !== "pending" ? parsed : undefined;
	}, 10_000);
	expect(statusResult).toEqual({ opId, ok: true, version: "1.1.0" });
	expect(readlinkSync(join(home, "bin", "hudson"))).toBe(join("..", "releases", "1.1.0", "hudson"));
});
