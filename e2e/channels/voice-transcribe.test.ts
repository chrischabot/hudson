import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeSecretBytes, makeBrokerRuntime } from "@hudson/broker";
import {
	ChannelVoiceTranscriber,
	type ChannelVoiceTranscriberService,
	makeChannelAdapter,
	makeChannelGateway,
	makeInMemoryChannelStorage,
	type StagedAttachmentRef,
} from "@hudson/channels";
import { hostBrokerCall } from "@hudson/cli/broker-call";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import {
	SSP_PROTOCOL_MAJOR,
	SSP_PROTOCOL_MINOR,
	SspErrorPayload,
	sspSessionDefaults,
} from "@hudson/protocol/ssp";
import { IdentityFactoryLive } from "@hudson/shared/identity";
import { makeTestTiming } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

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

test(
	"GAP-DIR-03: ChannelRuntime transcribes voice notes via host/broker loopback STT and stays crash-idempotent across duplicate delivery and daemon restart",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "hh-gap-dir03-voice-"));
		chmodSync(root, 0o700);
		const hostHome = join(root, "host");
		const brokerDir = join(root, "broker");
		mkdirSync(hostHome, { recursive: true, mode: 0o700 });
		mkdirSync(brokerDir, { recursive: true, mode: 0o700 });

		let sttShouldFail = false;
		const sttCalls: {
			readonly auth: string;
			readonly model: string;
			readonly size: number;
			readonly mime: string;
		}[] = [];

		const sttServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname === "/v1/audio/transcriptions") {
					if (sttShouldFail) {
						return new Response("upstream transcription error", { status: 500 });
					}
					const form = await req.formData();
					const file = form.get("file");
					const blob = file instanceof Blob ? file : undefined;
					sttCalls.push({
						auth: req.headers.get("authorization") ?? "",
						model: String(form.get("model") ?? ""),
						size: blob?.size ?? 0,
						mime: blob?.type ?? "",
					});
					return Response.json({
						text: "please schedule the team sync for tomorrow",
						language: "en",
					});
				}
				return new Response("not found", { status: 404 });
			},
		});

		const brokerScope = Effect.runSync(Scope.make());
		let daemonScope1: Scope.Closeable | undefined;
		let daemonScope2: Scope.Closeable | undefined;
		try {
			const brokerSock = join(hostHome, "broker.sock");
			const brokerRuntime = await Effect.runPromise(
				Effect.gen(function* () {
					const rt = yield* makeBrokerRuntime({
						dataDir: brokerDir,
						capabilities: {
							stt: {
								endpointUrl: `${sttServer.url.origin}/v1/audio/transcriptions`,
								allowLocal: true,
								model: "whisper-local-v1",
							},
						},
						server: {
							verifyPlacementEpoch: () => Effect.succeed(true),
						},
					});
					yield* rt.secrets.storeVaultSecret({
						name: "voice-stt-key",
						category: "api_credential",
						origins: [sttServer.url.origin],
						scope: "account",
						value: encodeSecretBytes("sk-voice-e2e-stt"),
					});
					yield* rt.server.listenUnix(brokerSock);
					return rt;
				}).pipe(Scope.provide(brokerScope)),
			);

			const spawner = () =>
				Effect.succeed({
					pid: process.pid,
					bootId: "test-boot",
					processStart: "0",
					exited: new Promise<number>(() => {}),
					stderrTail: () => "",
					kill: () => {},
					isAlive: () => true,
				});

			daemonScope1 = Effect.runSync(Scope.make());
			const rt1 = await Effect.runPromise(
				startDaemonRuntime({
					homePath: hostHome,
					version: "1.0.0",
					autoSpawnRunners: false,
					reconcileIntervalMs: 60_000,
					diskPressureIntervalMs: 60_000,
					deliveryPollIntervalMs: 60_000,
					schedulerIntervalMs: 60_000,
					brokerTicketKey: brokerRuntime.ticketKey,
					brokerEpoch: brokerRuntime.brokerEpoch,
					spawner,
					brokerCall: hostBrokerCall,
				}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(daemonScope1)),
			);

			const owner1 = openOwnerSocket({
				ownerSock: rt1.discovery.ownerSock,
				ownerToken: rt1.discovery.ownerToken ?? "",
			});
			const chiefThreadId = "thr_01J9VOICE00000000000000001";
			await owner1("thread.create", {
				threadId: chiefThreadId,
				accountId: rt1.identity.principalId,
				kind: "chief",
				role: "chief",
				title: "Chief Voice Channel",
			});

			const audioBytes1 = new Uint8Array([
				0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff,
			]);
			const published1 = await Effect.runPromise(rt1.blobs.publish(audioBytes1, "audio/ogg"));

			const audioBytes2 = new Uint8Array([
				0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x11, 0x22, 0x33, 0x44,
			]);
			const published2 = await Effect.runPromise(rt1.blobs.publish(audioBytes2, "audio/ogg"));

			const stagedByMsg = new Map<string, StagedAttachmentRef>([
				[
					"tg_voice_1",
					{
						attachmentId: "att_voice_1",
						kind: "voice",
						mimeType: "audio/ogg",
						name: "voice-note.ogg",
						bytes: audioBytes1.byteLength,
						r2Key: "att/voice-1",
						sha256: published1.sha256,
						transcript: { pending: true },
					},
				],
				[
					"tg_voice_2",
					{
						attachmentId: "att_voice_2",
						kind: "voice",
						mimeType: "audio/ogg",
						name: "voice-note-2.ogg",
						bytes: audioBytes2.byteLength,
						r2Key: "att/voice-2",
						sha256: published2.sha256,
						transcript: { pending: true },
					},
				],
			]);

			const clock = makeTestTiming({ initialWallMs: 1_764_547_200_000 });
			const sealVoiceOffer = async (msgId: string) =>
				Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const gw = yield* makeChannelGateway(makeInMemoryChannelStorage(), {
								accountId: rt1.identity.principalId,
								ingressKey: randomBytes(32),
								inboundPublicKey: () => Effect.succeed({ key: rt1.identity.kxPublicKey, epoch: 1 }),
								hostFor: () => Effect.succeed(rt1.identity.hostId),
								managerNamed: () => Effect.succeed(null),
								copyAttachments: (_bindingId, message) => {
									const staged = stagedByMsg.get(message.platformMessageId);
									return Effect.succeed(staged ? [staged] : []);
								},
							});
							const bindingId = "bnd_tg_voice_e2e";
							yield* gw.registerBinding(
								{
									bindingId,
									platform: "telegram",
									runtime: "gateway",
									generation: 1,
									credentials: {
										webhookSecret: `tg-sec-${hexEncode(randomBytes(8))}`,
										botToken: `1234:${hexEncode(randomBytes(8))}`,
									},
								},
								(b) => Effect.succeed(makeChannelAdapter(b)),
							);
							yield* gw.delivery.setHomeMoveState({
								targetKey: "account",
								hostId: rt1.identity.hostId,
								epoch: 1,
								state: "settled",
							});
							const link = yield* gw.contacts.issueLinkCode({
								bindingId,
								requestId: `req-${msgId}`,
								principalId: rt1.identity.principalId,
							});
							yield* gw.contacts.claimLinkCode({
								bindingId,
								userId: "4242",
								code: link.code,
								direct: true,
								bot: false,
							});
							const burst = yield* gw.delivery.receive(bindingId, {
								kind: "message",
								platform: "telegram",
								platformMessageId: msgId,
								conversationId: "telegram:4242",
								channelId: "telegram:4242",
								userId: "4242",
								bot: false,
								direct: true,
								addressed: true,
								text: "",
								attachments: [
									{
										id: msgId,
										kind: "voice",
										mimeType: "audio/ogg",
										name: `${msgId}.ogg`,
										size: 14,
										fetchMetadata: { voice: "true" },
									},
								],
								receivedAt: clock.clock.currentTimeMillisUnsafe(),
							});
							if (burst.kind !== "burst") {
								throw new Error(`Expected burst for ${msgId}`);
							}
							clock.advanceWallMs(10_000);
							const sealedOffers: Uint8Array<ArrayBuffer>[] = [];
							yield* gw.delivery.offerBurst(burst.burstId, (_hostId, bytes) =>
								Effect.sync(() => {
									sealedOffers.push(bytes);
								}),
							);
							const offer = sealedOffers[0];
							if (!offer) throw new Error(`Missing sealed offer for ${msgId}`);
							return offer;
						}).pipe(Effect.provide(Layer.succeed(Clock.Clock, clock.clock))),
					),
				);

			const offer1 = await sealVoiceOffer("tg_voice_1");
			const offer2 = await sealVoiceOffer("tg_voice_2");

			const makeTranscriber =
				(rt: typeof rt1): ChannelVoiceTranscriberService =>
				(att) =>
					Effect.gen(function* () {
						const info = rt.blobs.stat(att.sha256);
						if (!info || info.bytes <= 0) return null;
						const audio = yield* rt.blobs.readRange(att.sha256, 0, info.bytes);
						const sspRes = yield* Effect.promise(() =>
							callUnixSsp(
								rt.discovery.ownerSock,
								rt.discovery.ownerToken ?? "",
								"speech.transcribe",
								{ mimeType: att.mimeType },
								audio,
							),
						);
						if (!sspRes.ok || sspRes.result.unavailable === true) return null;
						return typeof sspRes.result.text === "string" ? sspRes.result.text : null;
					}).pipe(Effect.catch(() => Effect.succeed(null)));

			const firstAdmit = await Effect.runPromise(
				rt1.channels.local.home
					.admitOffer(offer1)
					.pipe(Effect.provideService(ChannelVoiceTranscriber, makeTranscriber(rt1))),
			);
			expect(firstAdmit.replayed).toBe(false);
			expect(firstAdmit.ack.state).toBe("delivered");
			expect(firstAdmit.rendered?.envelope).toContain(
				"[voice transcript (att_voice_1)]: please schedule the team sync for tomorrow",
			);
			expect(sttCalls).toEqual([
				{
					auth: "Bearer sk-voice-e2e-stt",
					model: "whisper-local-v1",
					size: audioBytes1.byteLength,
					mime: "audio/ogg",
				},
			]);

			const countSubmissions = async (rt: typeof rt1) =>
				Effect.runPromise(
					rt.store.read((tx) =>
						tx.all<{ readonly id: string; readonly payload_json: string }>(
							"SELECT delivery_id AS id, payload_json FROM deliveries WHERE thread_id = ?",
							chiefThreadId,
						),
					),
				);

			const rowsBeforeReplay = await countSubmissions(rt1);
			expect(rowsBeforeReplay).toHaveLength(1);
			expect(rowsBeforeReplay[0]?.payload_json).toContain(
				"please schedule the team sync for tomorrow",
			);

			const duplicateAdmit = await Effect.runPromise(
				rt1.channels.local.home
					.admitOffer(offer1)
					.pipe(Effect.provideService(ChannelVoiceTranscriber, makeTranscriber(rt1))),
			);
			expect(duplicateAdmit.replayed).toBe(true);
			expect(duplicateAdmit.ack.submissionId).toBe(firstAdmit.ack.submissionId);
			expect(sttCalls).toHaveLength(1);
			expect(await countSubmissions(rt1)).toHaveLength(1);

			await Effect.runPromise(Scope.close(daemonScope1, Exit.void));
			daemonScope1 = undefined;

			daemonScope2 = Effect.runSync(Scope.make());
			const rt2 = await Effect.runPromise(
				startDaemonRuntime({
					homePath: hostHome,
					version: "1.0.0",
					autoSpawnRunners: false,
					reconcileIntervalMs: 60_000,
					diskPressureIntervalMs: 60_000,
					deliveryPollIntervalMs: 60_000,
					schedulerIntervalMs: 60_000,
					brokerTicketKey: brokerRuntime.ticketKey,
					brokerEpoch: brokerRuntime.brokerEpoch,
					spawner,
					brokerCall: hostBrokerCall,
				}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(daemonScope2)),
			);

			const postRestartReplay = await Effect.runPromise(
				rt2.channels.local.home
					.admitOffer(offer1)
					.pipe(Effect.provideService(ChannelVoiceTranscriber, makeTranscriber(rt2))),
			);
			expect(postRestartReplay.replayed).toBe(true);
			expect(postRestartReplay.ack.submissionId).toBe(firstAdmit.ack.submissionId);
			expect(sttCalls).toHaveLength(1);
			expect(await countSubmissions(rt2)).toHaveLength(1);

			sttShouldFail = true;
			const degradedAdmit = await Effect.runPromise(
				rt2.channels.local.home
					.admitOffer(offer2)
					.pipe(Effect.provideService(ChannelVoiceTranscriber, makeTranscriber(rt2))),
			);
			expect(degradedAdmit.replayed).toBe(false);
			expect(degradedAdmit.ack.state).toBe("delivered");
			expect(degradedAdmit.rendered?.envelope).toContain(
				"[attachment voice with no words made out: voice-note-2.ogg]",
			);
			expect(await countSubmissions(rt2)).toHaveLength(2);
		} finally {
			if (daemonScope1) {
				await Effect.runPromise(Scope.close(daemonScope1, Exit.void)).catch(() => undefined);
			}
			if (daemonScope2) {
				await Effect.runPromise(Scope.close(daemonScope2, Exit.void)).catch(() => undefined);
			}
			await Effect.runPromise(Scope.close(brokerScope, Exit.void)).catch(() => undefined);
			sttServer.stop(true);
			rmSync(root, { recursive: true, force: true });
		}
	},
	{ timeout: 120_000 },
);
