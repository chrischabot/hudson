import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connectBrokerUnix,
	encodeSecretBytes,
	issueBrokerSessionTicket,
	makeBrokerRuntime,
} from "@hudson/broker";
import { HostSpeechTranscriber, SPEECH_UNAVAILABLE_REASON, startDaemonRuntime } from "@hudson/host";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import {
	SSP_PROTOCOL_MAJOR,
	SSP_PROTOCOL_MINOR,
	SspErrorPayload,
	sspSessionDefaults,
} from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { hostBrokerCall } from "../../apps/cli/src/broker-call.ts";

function callUnixSsp(
	socketPath: string,
	authToken: string,
	method: string,
	params: Record<string, unknown> = {},
	body?: Uint8Array<ArrayBuffer>,
): Promise<
	| { readonly ok: true; readonly result: Record<string, unknown> }
	| { readonly ok: false; readonly code: string; readonly message: string }
> {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		const timeout = setTimeout(() => {
			socket.destroy(new Error(`SSP timeout: ${method}`));
		}, 15_000);
		const decoder = new FrameDecoder();
		let settled = false;
		socket.once("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			reject(err);
		});
		socket.once("close", () => {
			clearTimeout(timeout);
			if (!settled) {
				settled = true;
				reject(new Error(`SSP closed before reply: ${method}`));
			}
		});
		socket.once("connect", () => {
			socket.write(
				encodeFramedEnvelope({
					t: "hello",
					protocol: SSP_PROTOCOL_MAJOR,
					minor: SSP_PROTOCOL_MINOR,
					role: "client",
					auth: authToken,
					features: [],
					compression: [],
					calls: 16,
					limits: sspSessionDefaults.limits,
					time: Date.now(),
				}),
			);
		});
		socket.on("data", (chunk) => {
			try {
				decoder.push(Uint8Array.from(chunk), (raw) => {
					const header = decodeEnvelope(raw).header;
					if (header.t === "hello.ack") {
						socket.write(
							encodeFramedEnvelope(
								{
									t: "call",
									id: 1,
									method,
									params,
									requestId: crypto.randomUUID(),
								},
								body,
							),
						);
						return;
					}
					if (header.t === "res") {
						settled = true;
						clearTimeout(timeout);
						if (header.ok) {
							resolve({ ok: true, result: header.result as Record<string, unknown> });
						} else {
							const err = Schema.decodeUnknownSync(SspErrorPayload)(header.error);
							resolve({ ok: false, code: err.code, message: err.message });
						}
						socket.destroy();
					}
				});
			} catch (err) {
				if (!settled) {
					settled = true;
					clearTimeout(timeout);
					socket.destroy();
					reject(err);
				}
			}
		});
	});
}

test("DIR-03: BP Unix socket transcribe, Host SSP speech.transcribe owner-only boundary, and Plan 019 STT guards", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hh-e2e-stt-"));
	let sttServer: ReturnType<typeof Bun.serve> | undefined;
	let redirectServer: ReturnType<typeof Bun.serve> | undefined;
	try {
		const audioBytes = new Uint8Array([
			0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
		]);
		const seenRequests: Array<{
			readonly auth: string;
			readonly model: string;
			readonly language: string;
			readonly size: number;
			readonly mime: string;
		}> = [];

		sttServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname === "/v1/audio/transcriptions") {
					const form = await req.formData();
					const file = form.get("file");
					const blob = file instanceof Blob ? file : undefined;
					seenRequests.push({
						auth: req.headers.get("authorization") ?? "",
						model: String(form.get("model") ?? ""),
						language: String(form.get("language") ?? ""),
						size: blob?.size ?? 0,
						mime: blob?.type ?? "",
					});
					return Response.json({
						text: "local whisper transcript",
						language: "en",
						segments: [{ start: 0.25, end: 1.5, text: "local whisper transcript" }],
					});
				}
				if (url.pathname === "/fail-secret") {
					return new Response("bad key sk-upstream-leak-1234567890abcdef", { status: 500 });
				}
				return new Response("not found", { status: 404 });
			},
		});

		redirectServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				return new Response(null, {
					status: 302,
					headers: { location: `http://127.0.0.1:${sttServer?.port}/v1/audio/transcriptions` },
				});
			},
		});

		const hostHome = join(dir, "host-with-broker");
		mkdirSync(hostHome, { recursive: true, mode: 0o700 });
		const brokerSock = join(hostHome, "broker.sock");
		let ticketKey: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(32));
		let brokerEpoch = 1;

		const scope = Effect.runSync(Scope.make());
		try {
			const brokerRuntime = await Effect.runPromise(
				Effect.gen(function* () {
					const runtime = yield* makeBrokerRuntime({
						dataDir: join(dir, "broker"),
						capabilities: {
							stt: {
								endpointUrl: `http://127.0.0.1:${sttServer?.port}/v1/audio/transcriptions`,
								allowLocal: true,
								model: "whisper-local-v1",
							},
						},
						server: {
							verifyPlacementEpoch: () => Effect.succeed(true),
						},
					});
					yield* runtime.secrets.storeVaultSecret({
						name: "local-stt-key",
						category: "api_credential",
						origins: [`http://127.0.0.1:${sttServer?.port}`],
						scope: "account",
						value: encodeSecretBytes("sk-vault-e2e-stt-secret"),
					});
					yield* runtime.server.listenUnix(brokerSock);
					return runtime;
				}).pipe(Scope.provide(scope)),
			);
			ticketKey = brokerRuntime.ticketKey;
			brokerEpoch = brokerRuntime.brokerEpoch;

			const bpResult = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const client = yield* connectBrokerUnix(brokerSock);
						const ticket = issueBrokerSessionTicket(
							ticketKey,
							brokerEpoch,
							"host",
							"dmn_e2e_host_0000000000001",
							0,
							{ principal: "host" },
						);
						yield* client.hello({
							ticket,
							threadId: "host",
							runnerInstanceId: "dmn_e2e_host_0000000000001",
							placementEpoch: 0,
						});
						return yield* client.call(
							"transcribe",
							{ language: "en-US", mimeType: "audio/ogg" },
							{ body: audioBytes },
						);
					}),
				),
			);
			expect(bpResult.result).toEqual({
				text: "local whisper transcript",
				language: "en",
				segments: [{ startMs: 250, endMs: 1500, text: "local whisper transcript" }],
			});
			expect(seenRequests).toEqual([
				{
					auth: "Bearer sk-vault-e2e-stt-secret",
					model: "whisper-local-v1",
					language: "en-US",
					size: 12,
					mime: "audio/ogg",
				},
			]);

			const hostScope = Effect.runSync(Scope.make());
			try {
				let alive = true;
				await Effect.runPromise(
					startDaemonRuntime({
						homePath: hostHome,
						version: "1.0.0",
						autoSpawnRunners: false,
						reconcileIntervalMs: 60_000,
						diskPressureIntervalMs: 60_000,
						deliveryPollIntervalMs: 60_000,
						schedulerIntervalMs: 60_000,
						brokerTicketKey: ticketKey,
						brokerEpoch,
						spawner: () =>
							Effect.sync(() => ({
								pid: process.pid,
								bootId: "test-boot",
								processStart: "0",
								exited: new Promise<number>(() => {}),
								stderrTail: () => "",
								kill: () => {
									alive = false;
								},
								isAlive: () => alive,
							})),
						brokerCall: hostBrokerCall,
					}).pipe(Scope.provide(hostScope)),
				);

				const discovery = JSON.parse(readFileSync(join(hostHome, "daemon.json"), "utf8")) as {
					readonly ownerSock: string;
					readonly ownerToken: string;
					readonly daemonSock: string;
					readonly token: string;
				};
				const endToEndSsp = await callUnixSsp(
					discovery.ownerSock,
					discovery.ownerToken,
					"speech.transcribe",
					{ language: "en-US", mimeType: "audio/ogg" },
					audioBytes,
				);
				expect(endToEndSsp).toEqual({
					ok: true,
					result: {
						text: "local whisper transcript",
						language: "en",
						segments: [{ startMs: 250, endMs: 1500, text: "local whisper transcript" }],
					},
				});
				expect(seenRequests).toHaveLength(2);

				const memberBlocked = await callUnixSsp(
					discovery.daemonSock,
					discovery.token,
					"speech.transcribe",
					{ language: "en-US", mimeType: "audio/ogg" },
					audioBytes,
				);
				expect(memberBlocked.ok).toBe(false);
				if (!memberBlocked.ok) {
					expect(memberBlocked.code).toBe("forbidden");
				}
			} finally {
				await Effect.runPromise(Scope.close(hostScope, Exit.void));
			}
		} finally {
			await Effect.runPromise(Scope.close(scope, Exit.void));
		}

		const sspHome = join(dir, "host-ssp");
		const sspScope = Effect.runSync(Scope.make());
		try {
			await Effect.runPromise(
				startDaemonRuntime({
					homePath: sspHome,
					version: "1.0.0",
					autoSpawnRunners: false,
					reconcileIntervalMs: 60_000,
					diskPressureIntervalMs: 60_000,
					deliveryPollIntervalMs: 60_000,
					schedulerIntervalMs: 60_000,
				}).pipe(
					Effect.provideService(HostSpeechTranscriber, {
						transcribe: (req) =>
							Effect.succeed({
								text: `ssp:${req.mimeType ?? "unknown"}:${req.audio.byteLength}`,
								language: req.language ?? "en",
								segments: [{ startMs: 0, endMs: 300, text: "ssp" }],
							}),
					}),
					Scope.provide(sspScope),
				),
			);

			const discovery = JSON.parse(readFileSync(join(sspHome, "daemon.json"), "utf8")) as {
				readonly ownerSock: string;
				readonly ownerToken: string;
				readonly daemonSock: string;
				readonly token: string;
			};
			const ownerReply = await callUnixSsp(
				discovery.ownerSock,
				discovery.ownerToken,
				"speech.transcribe",
				{ language: "en", mimeType: "audio/ogg" },
				audioBytes,
			);
			expect(ownerReply).toEqual({
				ok: true,
				result: {
					text: "ssp:audio/ogg:12",
					language: "en",
					segments: [{ startMs: 0, endMs: 300, text: "ssp" }],
				},
			});

			const memberReply = await callUnixSsp(
				discovery.daemonSock,
				discovery.token,
				"speech.transcribe",
				{ language: "en", mimeType: "audio/ogg" },
				audioBytes,
			);
			expect(memberReply.ok).toBe(false);
			if (!memberReply.ok) {
				expect(memberReply.code).toBe("forbidden");
			}

			const emptyReply = await callUnixSsp(
				discovery.ownerSock,
				discovery.ownerToken,
				"speech.transcribe",
				{ language: "en", mimeType: "audio/ogg" },
			);
			expect(emptyReply.ok).toBe(false);
			if (!emptyReply.ok) {
				expect(emptyReply.code).toBe("invalid");
			}
		} finally {
			await Effect.runPromise(Scope.close(sspScope, Exit.void));
		}

		const unconfiguredHome = join(dir, "host-unconfigured");
		const unconfiguredScope = Effect.runSync(Scope.make());
		try {
			await Effect.runPromise(
				startDaemonRuntime({
					homePath: unconfiguredHome,
					version: "1.0.0",
					autoSpawnRunners: false,
					reconcileIntervalMs: 60_000,
					diskPressureIntervalMs: 60_000,
					deliveryPollIntervalMs: 60_000,
					schedulerIntervalMs: 60_000,
				}).pipe(Scope.provide(unconfiguredScope)),
			);

			const discovery = JSON.parse(readFileSync(join(unconfiguredHome, "daemon.json"), "utf8")) as {
				readonly ownerSock: string;
				readonly ownerToken: string;
			};
			const unconfiguredReply = await callUnixSsp(
				discovery.ownerSock,
				discovery.ownerToken,
				"speech.transcribe",
				{},
			);
			expect(unconfiguredReply).toEqual({
				ok: true,
				result: {
					unavailable: true,
					reason: SPEECH_UNAVAILABLE_REASON,
				},
			});
		} finally {
			await Effect.runPromise(Scope.close(unconfiguredScope, Exit.void));
		}

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const redirRuntime = yield* makeBrokerRuntime({
						dataDir: join(dir, "broker-redir"),
						capabilities: {
							stt: {
								endpointUrl: `http://127.0.0.1:${redirectServer?.port}/v1/audio/transcriptions`,
								allowLocal: true,
							},
						},
					});
					const redirExit = yield* Effect.result(
						redirRuntime.capabilities.transcribe({ mimeType: "audio/ogg" }, audioBytes),
					);
					expect(redirExit._tag).toBe("Failure");
					if (redirExit._tag === "Failure") {
						expect(redirExit.failure.code).toBe("denied");
					}
					expect(seenRequests).toHaveLength(2);

					const t0 = performance.now();
					const malformedDataExit = yield* Effect.result(
						redirRuntime.capabilities.transcribe({
							blob: `data:audio/wav${";a".repeat(200)}`,
						}),
					);
					expect(performance.now() - t0).toBeLessThan(50);
					expect(malformedDataExit._tag).toBe("Failure");
					if (malformedDataExit._tag === "Failure") {
						expect(malformedDataExit.failure.code).toBe("invalid");
					}
				}),
			),
		);

		const whisperBin = join(dir, "slow-whisper.sh");
		const whisperModel = join(dir, "whisper.bin");
		writeFileSync(whisperBin, "#!/bin/sh\ntrap '' TERM\nexec sleep 5\n", "utf8");
		chmodSync(whisperBin, 0o755);
		writeFileSync(whisperModel, "model", "utf8");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const whisperRuntime = yield* makeBrokerRuntime({
						dataDir: join(dir, "broker-whisper"),
						capabilities: {
							stt: {
								whisperBinary: whisperBin,
								whisperModelPath: whisperModel,
								timeoutMs: 80,
							},
						},
					});
					const t0 = performance.now();
					const timeoutExit = yield* Effect.result(
						whisperRuntime.capabilities.transcribe({ mimeType: "audio/ogg" }, audioBytes),
					);
					expect(performance.now() - t0).toBeLessThan(1500);
					expect(timeoutExit._tag).toBe("Failure");
					if (timeoutExit._tag === "Failure") {
						expect(timeoutExit.failure.code).toBe("unavailable");
					}
				}),
			),
		);
	} finally {
		sttServer?.stop(true);
		redirectServer?.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}
});
