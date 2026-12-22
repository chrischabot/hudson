import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BROWSER_FRAME_FEATURE,
	decodeBrowserFrameBytesV1,
	encodeBrowserFrameBytesV1,
	makeBrokerRuntime,
	makeInMemoryComputerHelper,
	makeLiveViewHub,
	type SecretBackendAdapter,
} from "@hudson/broker";
import {
	buildBrowserFrameAckMessage,
	buildBrowserInputCall,
	decodeLiveViewWireFrame,
	negotiateBrowserFrameCodec,
} from "@hudson/client/transport-frames";
import {
	encodeSshBootstrapCommand,
	runSshFenced,
	sshTransportOptions,
} from "@hudson/host/environments-ssh";
import { hexEncode, hmacSha256, sha256 } from "@hudson/protocol/crypto";
import {
	BROWSER_FRAME_BYTES_CODEC,
	BrowserFrameHeader,
	decodeNormalizedBrowserFramePacket,
	encodeBrowserFramePacket,
} from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("E2E SSH bootstrap matrix, live-view binary framing & computer PNG passthrough", () => {
	test("SSH bootstrap encodes POSIX base64 wrapper safe for fish/zsh/sh and completes HUDSON_READY/GO fence", async () => {
		const marker = "HUDSON_TEST_MARKER";
		const script = [
			"#!/bin/sh",
			"set -eu",
			'ARG1="$1"',
			`printf '%s:HUDSON_READY\\n' "${marker}"`,
			"IFS= read -r GO_LINE",
			"PAYLOAD=$(cat)",
			'printf "SHELL_OK:%s:%s:%s\\n" "$ARG1" "$GO_LINE" "$PAYLOAD"',
		].join("\n");

		const cmd = encodeSshBootstrapCommand(script, ["'arg-with-quote'"]);
		expect(cmd.startsWith("exec sh -c '")).toBe(true);
		expect(cmd).not.toContain("$(base64");

		const transportOpts = sshTransportOptions("/tmp/hudson-ctl-%C", "yes");
		expect(transportOpts).toContain("StrictHostKeyChecking=yes");
		expect(transportOpts).toContain("ServerAliveInterval=15");
		expect(transportOpts).toContain("ServerAliveCountMax=3");
		expect(transportOpts).toContain("ControlMaster=auto");
		expect(transportOpts).toContain("ControlPath=/tmp/hudson-ctl-%C");

		const stdinPayload = new TextEncoder().encode("FENCED_TARBALL_BYTES");
		for (const shellBin of ["/bin/sh", "/bin/zsh"] as const) {
			const res = await Effect.runPromise(
				runSshFenced(["mock-host", cmd], {
					marker,
					stdinPayload,
					timeoutMs: 5000,
					spawn: ((argv, spawnOpts) => {
						const remoteCmd = argv[argv.length - 1] ?? "";
						return Bun.spawn([shellBin, "-c", remoteCmd], spawnOpts);
					}) as typeof Bun.spawn,
				}),
			);
			expect(res.exitCode).toBe(0);
			expect(res.stdout).toContain(`${marker}:HUDSON_READY`);
			expect(res.stdout).toContain("SHELL_OK:arg-with-quote:GO:FENCED_TARBALL_BYTES");
		}
	});

	test("browser-frame-bytes.v1 negotiates binary vs inline-base64 fallback, coalesces frames, and rejects tampered sha256", async () => {
		expect(negotiateBrowserFrameCodec([BROWSER_FRAME_BYTES_CODEC])).toBe("browser-frame-bytes.v1");
		expect(negotiateBrowserFrameCodec([])).toBe("inline-base64");
		expect(BROWSER_FRAME_FEATURE).toBe(BROWSER_FRAME_BYTES_CODEC);

		const binaryReceived: Array<{ seq: number; bytes: Uint8Array }> = [];
		const legacyReceived: Array<unknown> = [];
		let inputEvents = 0;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const hub = yield* makeLiveViewHub({
						onInput: () =>
							Effect.sync(() => {
								inputEvents += 1;
							}),
					});
					const binaryViewer = yield* hub.attachViewerScoped({
						viewerId: "v-bin",
						tabId: "tab-1",
						peerFeatures: [BROWSER_FRAME_FEATURE],
						onMessage: (msg) => {
							if (msg.kind === "frame" && msg.frame.mode === "binary") {
								binaryReceived.push({ seq: msg.frame.header.seq, bytes: msg.frame.payload });
							}
						},
					});
					const legacyViewer = yield* hub.attachViewerScoped({
						viewerId: "v-leg",
						tabId: "tab-1",
						peerFeatures: [],
						onMessage: (msg) => {
							if (msg.kind === "frame" && msg.frame.mode === "legacy") {
								legacyReceived.push(msg.frame);
							}
						},
					});

					const mkJpeg = (seed: number) =>
						new Uint8Array([0xff, 0xd8, 0xff, 0xe0, seed, 0x80, 0x99, 0xff, 0xd9]);

					const f1 = yield* hub.publishFrame(
						{
							seq: 1,
							tabId: "tab-1",
							width: 1280,
							height: 720,
							timestampMs: 1000,
							mimeType: "image/jpeg",
							byteLength: 9,
							url: "https://example.test/one",
							controlState: "agent",
						},
						mkJpeg(1),
					);
					expect(f1.delivered).toBe(2);
					expect(binaryReceived).toHaveLength(1);
					expect(legacyReceived).toHaveLength(1);

					const firstBin = binaryReceived[0];
					expect(firstBin).toBeDefined();
					if (!firstBin) throw new Error("missing binary frame");
					const decodedBin = decodeBrowserFrameBytesV1(firstBin.bytes);
					expect(decodedBin.header.seq).toBe(1);
					expect(decodedBin.header.url).toBe("https://example.test/one");
					expect(decodedBin.jpegBytes).toEqual(mkJpeg(1));

					const decodedClientBin = decodeLiveViewWireFrame(firstBin.bytes);
					expect(decodedClientBin.codec).toBe(BROWSER_FRAME_FEATURE);
					expect(decodedClientBin.packet.header.frameSeq).toBe(1);
					expect(decodedClientBin.packet.body).toEqual(mkJpeg(1));

					const wirePacket = encodeBrowserFramePacket({
						header: Schema.decodeUnknownSync(BrowserFrameHeader)({
							tabId: "tab-1",
							frameSeq: 7,
							width: 800,
							height: 600,
							mime: "image/jpeg",
							capturedAtMs: 7000,
						}),
						body: mkJpeg(7),
					});
					const unpackedWire = decodeNormalizedBrowserFramePacket(wirePacket);
					expect(unpackedWire.header.frameSeq).toBe(7);
					expect(unpackedWire.body).toEqual(mkJpeg(7));

					const decodedClientLeg = decodeLiveViewWireFrame(legacyReceived[0]);
					expect(decodedClientLeg.codec).toBe("inline-base64");
					expect(decodedClientLeg.packet.body).toEqual(mkJpeg(1));

					const tampered = {
						...(legacyReceived[0] as Record<string, unknown>),
						sha256: "0".repeat(64),
					};
					let tamperedErr: unknown;
					try {
						decodeLiveViewWireFrame(tampered);
					} catch (err) {
						tamperedErr = err;
					}
					expect(tamperedErr).toBeInstanceOf(Error);
					expect((tamperedErr as { reason?: string }).reason).toContain("sha256 mismatch");

					yield* hub.publishFrame(
						{
							seq: 2,
							tabId: "tab-1",
							width: 1280,
							height: 720,
							timestampMs: 1001,
							mimeType: "image/jpeg",
							byteLength: 9,
						},
						mkJpeg(2),
					);
					const c3 = yield* hub.publishFrame(
						{
							seq: 3,
							tabId: "tab-1",
							width: 1280,
							height: 720,
							timestampMs: 1002,
							mimeType: "image/jpeg",
							byteLength: 9,
						},
						mkJpeg(3),
					);
					expect(c3.coalesced).toBeGreaterThan(0);
					expect(binaryReceived).toHaveLength(1);

					yield* binaryViewer.ackFrame(1);
					expect(binaryReceived.map((f) => f.seq)).toEqual([1, 3]);
					const ackPayload = JSON.parse(buildBrowserFrameAckMessage(3));
					expect(ackPayload).toEqual({ type: "ack", seq: 3 });

					const inputCall = buildBrowserInputCall("tab-1", {
						type: "key",
						action: "press",
						key: "Enter",
					});
					expect(inputCall.method).toBe("browser.input");
					if (hub.sendInput) {
						yield* hub.sendInput("tab-1", { type: "takeover" });
					}
					expect(inputEvents).toBe(1);

					yield* legacyViewer.ackFrame(1);
					const directEncoded = encodeBrowserFrameBytesV1(
						{
							seq: 9,
							tabId: "tab-1",
							width: 100,
							height: 100,
							timestampMs: 9000,
							mimeType: "image/jpeg",
							byteLength: 9,
						},
						mkJpeg(9),
					);
					expect(hexEncode(sha256(decodeBrowserFrameBytesV1(directEncoded).jpegBytes))).toBe(
						hexEncode(sha256(mkJpeg(9))),
					);
				}),
			),
		);
	});

	test("ComputerBridge passes binary PNG screenshot bytes verbatim while still redacting UTF-8 text outputs", async () => {
		const dataDir = createTempDir("hudson-computer-png-");
		const secretText = "sk-hudson-cu-canary-secret-value-99";
		const secretBytes = new TextEncoder().encode(secretText);

		const pngBytes = new Uint8Array([
			0x89,
			0x50,
			0x4e,
			0x47,
			0x0d,
			0x0a,
			0x1a,
			0x0a,
			0x00,
			0x00,
			0x00,
			0x0d,
			0x49,
			0x48,
			0x44,
			0x52,
			0xff,
			0xfe,
			0x80,
			0x81,
			0x9c,
			0xa5,
			0xc3,
			0x28,
			...secretBytes,
			0x00,
			0x00,
			0x00,
			0x00,
			0x49,
			0x45,
			0x4e,
			0x44,
			0xae,
			0x42,
			0x60,
			0x82,
		]);
		const pngCopy = new Uint8Array(new ArrayBuffer(pngBytes.byteLength));
		pngCopy.set(pngBytes);

		const helperSecretKey = new TextEncoder().encode("test-cu-helper-key");
		const helper = makeInMemoryComputerHelper({
			secretKey: helperSecretKey,
			onCall: (_threadId, tool, args) => {
				if (tool === "screenshot") {
					return Effect.succeed({
						result: {
							state: "completed" as const,
							content: [{ type: "text" as const, text: `captured token=${args.token ?? ""}` }],
							isError: false,
							untrusted: false,
						},
						body: pngCopy,
					});
				}
				return Effect.succeed({
					result: {
						state: "completed" as const,
						content: [{ type: "text" as const, text: `echo:${String(args.token ?? "")}` }],
						isError: false,
						untrusted: false,
					},
					body: new Uint8Array(new TextEncoder().encode(`body:${String(args.token ?? "")}`)),
				});
			},
		});

		const backend: SecretBackendAdapter = {
			provider: "hudson_vault",
			status: () =>
				Effect.succeed({ provider: "hudson_vault", state: "ready", detail: "test-ready" }),
			listEntries: () =>
				Effect.succeed([
					{
						provider: "hudson_vault",
						vaultId: "v1",
						vaultName: "TestVault",
						itemId: "item-1",
						title: "CU Secret",
						category: "api_credential",
						origins: [],
						hasTotp: false,
						fieldLabels: ["token"],
						tags: [],
					},
				]),
			resolveField: () => Effect.succeed(new Uint8Array(new TextEncoder().encode(secretText))),
		};

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* makeBrokerRuntime({
						dataDir,
						secrets: { adapters: [backend] },
						computer: { helper, secretKey: helperSecretKey },
					});

					const proofCheck = runtime.computer.verifyHelperProof(helper.auth());
					expect(proofCheck).toBe(true);
					const macCheck = hmacSha256(
						helperSecretKey,
						new TextEncoder().encode("hudson/codex-cu/v1:gui-session-1:local:1"),
					);
					expect(macCheck.byteLength).toBe(32);

					const matches = yield* runtime.secrets.listMetadata({ query: "CU Secret" });
					expect(matches.length).toBeGreaterThan(0);
					const firstMatch = matches[0];
					expect(firstMatch).toBeDefined();
					if (!firstMatch) throw new Error("missing secret match");
					const handle = firstMatch.handle;

					const shot = yield* runtime.computer.call({
						threadId: "thr_01J9MANT000000000000000901",
						callId: "call_cu_shot_1",
						tool: "screenshot",
						args: { token: `{{secret:${handle}}}` },
						argsDigest: hexEncode(sha256(new TextEncoder().encode(handle))),
					});
					expect(shot.body).toBeDefined();
					if (!shot.body) throw new Error("missing screenshot body");
					expect(shot.body.byteLength).toBe(pngCopy.byteLength);
					expect(Array.from(shot.body)).toEqual(Array.from(pngCopy));
					expect(JSON.stringify(shot.result)).not.toContain(secretText);

					const txtCall = yield* runtime.computer.call({
						threadId: "thr_01J9MANT000000000000000901",
						callId: "call_cu_js_2",
						tool: "js",
						args: { token: `{{secret:${handle}}}` },
						argsDigest: hexEncode(sha256(new TextEncoder().encode(handle))),
					});
					expect(txtCall.body).toBeDefined();
					if (!txtCall.body) throw new Error("missing text body");
					expect(new TextDecoder().decode(txtCall.body)).not.toContain(secretText);
					expect(JSON.stringify(txtCall.result)).not.toContain(secretText);
				}),
			),
		);
	});
});
