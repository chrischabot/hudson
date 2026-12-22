import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host";
import {
	makeHttpReviewRelayTransport,
	makeTeamSharingService,
	TeamShareAuth,
	TeamSharing,
} from "@hudson/host/team-sharing/index";
import {
	base64UrlEncode,
	p256Keygen,
	p256PublicKeyToJwk,
	p256Sign,
	x25519Keygen,
} from "@hudson/protocol/crypto";
import { NoiseError, openScopedNoiseInitiator } from "@hudson/protocol/noise";
import {
	buildTeamNoisePrologue,
	decodeTeamPairUri,
	EXTERNAL_TEAM_ALLOWED_TOOLS,
	encodeTeamPairUri,
	SandboxedCheckoutsSchema,
	TEAM_WIRE_MAX_BYTES,
	TEAM_WIRE_OPAQUE_ERROR,
	utf8ByteLength,
} from "@hudson/protocol/team-sharing";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { startRelay } from "../mission-control/relay.ts";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
}

afterEach(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Wave 3 Team Sharing P2P: 6-digit pairing, Noise_IK + relay, zero-oracle + WAL re-check, 256 KiB DTOs & sandboxed checkouts", () => {
	test("completes 6-digit pairing + Noise_IK direct handshake + HTTP review-relay fallback with WAL revocation and zero-oracle opacity", async () => {
		await using stack = new AsyncDisposableStack();
		const relay = startRelay(stack);
		const rootA = makeTempDir("hh-team-a-");
		const rootB = makeTempDir("hh-team-b-");
		const checkoutDir = join(rootA, "git-checkout");
		mkdirSync(join(checkoutDir, ".git"), { recursive: true });
		writeFileSync(join(checkoutDir, ".git", "HEAD"), "ref: refs/heads/main\n");

		const hostNoiseA = x25519Keygen();
		const hostNoiseB = x25519Keygen();
		const sigKeyA = p256Keygen();
		const kxKeyA = x25519Keygen();
		const sigKeyB = p256Keygen();
		const sigJwkB = p256PublicKeyToJwk(sigKeyB.publicKey);
		const relayTransportA = makeHttpReviewRelayTransport(relay.url);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const svcA = yield* makeTeamSharingService({
						rootDir: rootA,
						hostId: "host_alpha",
						localEndpointId: "ep_alpha",
						staticNoiseKey: hostNoiseA,
						signingIdentity: {
							signingPublicJwk: p256PublicKeyToJwk(sigKeyA.publicKey),
							kxPublicJwk: p256PublicKeyToJwk(p256Keygen().publicKey),
							kxPrivateKey: kxKeyA.privateKey,
							sign: (msg) => p256Sign(sigKeyA.privateKey, msg),
						},
						relayTransport: relayTransportA,
					});

					const offer = yield* svcA.createPairingOffer({ relayUrl: relay.url });
					expect(offer.code).toMatch(/^\d{6}$/u);
					expect(offer.uri).toContain("hudson://team-pair");

					const badCode = offer.code === "000000" ? "111111" : "000000";
					const wrongAttempt = yield* svcA.acceptPairingAttempt({
						offerId: offer.offerId,
						code: badCode,
						candidatePeerId: "peer_beta",
						candidateEndpoint: "ep_beta",
						candidateName: "Beta",
						candidateSigningJwk: JSON.stringify(sigJwkB),
						candidateNoiseKey: base64UrlEncode(hostNoiseB.publicKey),
					});
					expect(wrongAttempt.status).toBe("rejected");

					const goodAttempt = yield* svcA.acceptPairingAttempt({
						offerId: offer.offerId,
						code: offer.code,
						candidatePeerId: "peer_beta",
						candidateEndpoint: "ep_beta",
						candidateName: "Beta",
						candidateSigningJwk: JSON.stringify(sigJwkB),
						candidateNoiseKey: base64UrlEncode(hostNoiseB.publicKey),
					});
					expect(goodAttempt.status).toBe("awaiting_confirmation");

					const confirmed = yield* svcA.confirmPairing({
						offerId: offer.offerId,
						decision: "allow",
						transportHint: "relay",
						relayUrl: relay.url,
					});
					expect(confirmed.confirmed).toBe(true);
					expect(confirmed.peer?.peerId).toBe("peer_beta");

					const noiseResult = yield* openScopedNoiseInitiator({
						staticKey: hostNoiseB,
						responderStaticPublicKey: hostNoiseA.publicKey,
						prologue: buildTeamNoisePrologue("ep_beta", "ep_alpha"),
						exchange: (message1) =>
							svcA
								.acceptDirectNoiseExchange({
									remoteEndpoint: "ep_beta",
									message1,
								})
								.pipe(
									Effect.map((r) => r.message2),
									Effect.mapError(
										(e) => new NoiseError({ code: "handshake_failed", message: e.message }),
									),
								),
					});
					expect(noiseResult.session).toBeDefined();

					const share = yield* svcA.createShare({
						shareId: "share_proj_1",
						targetKind: "thread",
						targetId: "thr_shared_1",
						delegate: false,
						createdBy: "owner",
					});
					yield* svcA.grantShareAccess({
						shareId: share.shareId,
						peerId: "peer_beta",
						mode: "write",
					});

					const unknownErr = yield* svcA.readSharedThread({
						peerId: "peer_unknown",
						shareId: share.shareId,
						threadId: "thr_shared_1",
						readSnapshot: () => Effect.succeed({ title: "No", items: [], journal: [] }),
					});
					const forbiddenThreadErr = yield* svcA.readSharedThread({
						peerId: "peer_beta",
						shareId: share.shareId,
						threadId: "thr_unshared_secret",
						readSnapshot: () => Effect.succeed({ title: "No", items: [], journal: [] }),
					});
					expect(unknownErr).toEqual({ ok: false, wireError: TEAM_WIRE_OPAQUE_ERROR });
					expect(forbiddenThreadErr).toEqual({ ok: false, wireError: TEAM_WIRE_OPAQUE_ERROR });

					const giantBody = "Z".repeat(TEAM_WIRE_MAX_BYTES + 20_000);
					const readOk = yield* svcA.readSharedThread({
						peerId: "peer_beta",
						shareId: share.shareId,
						threadId: "thr_shared_1",
						readSnapshot: () =>
							Effect.succeed({
								title: "Shared Review",
								items: [
									{ kind: "tool_call", id: "tool_hidden", at: 1, text: "secret command" },
									{ kind: "assistant", id: "msg_1", at: 2, text: giantBody },
								],
								journal: [{ kind: "milestone", id: "ms_1", at: 3, text: "Ready" }],
							}),
					});
					expect(readOk.ok).toBe(true);
					if (readOk.ok) {
						const encodedBytes = utf8ByteLength(JSON.stringify(readOk.projection));
						expect(encodedBytes).toBeLessThanOrEqual(TEAM_WIRE_MAX_BYTES);
						expect(readOk.projection.truncated).toBe(true);
						const itemKinds: readonly string[] = readOk.projection.items.map((item) => item.kind);
						expect(itemKinds).not.toContain("tool_call");
					}

					const execCheck = yield* svcA.authorizeExternalToolCall({
						peerId: "peer_beta",
						shareId: share.shareId,
						threadId: "thr_shared_1",
						toolName: "exec_command",
					});
					expect(execCheck.allowed).toBe(false);

					const admittedTurns: Array<{
						deliveryMode: string;
						turnShape: string;
						allowedTools: readonly string[];
						framedPrompt: string;
					}> = [];
					const submitted = yield* svcA.submitExternalTurn({
						peerId: "peer_beta",
						shareId: share.shareId,
						threadId: "thr_shared_1",
						clientNonce: "nonce_1",
						requestText: "Please check the test logs.",
						checkoutPath: checkoutDir,
						admitDelivery: (payload) =>
							Effect.sync(() => {
								admittedTurns.push(payload);
							}),
					});
					expect(submitted.ok).toBe(true);
					expect(admittedTurns).toHaveLength(1);
					expect(admittedTurns[0]?.deliveryMode).toBe("queue");
					expect(admittedTurns[0]?.turnShape).toBe("external_team");
					expect(admittedTurns[0]?.allowedTools).toEqual(EXTERNAL_TEAM_ALLOWED_TOOLS);
					expect(admittedTurns[0]?.framedPrompt).toContain("<external-team-context");

					const sandboxedJsonPath = join(rootA, "sandboxed-checkouts.json");
					expect(existsSync(sandboxedJsonPath)).toBe(true);
					const decodedCheckouts = Schema.decodeUnknownSync(SandboxedCheckoutsSchema)(
						JSON.parse(readFileSync(sandboxedJsonPath, "utf8")),
					);
					expect(decodedCheckouts.checkouts.some((c) => c.checkoutPath === checkoutDir)).toBe(true);
					expect(svcA.auth.isCheckoutSandboxed(checkoutDir)).toBe(true);

					const dupTurn = yield* svcA.submitExternalTurn({
						peerId: "peer_beta",
						shareId: share.shareId,
						threadId: "thr_shared_1",
						clientNonce: "nonce_1",
						requestText: "Please check the test logs.",
						checkoutPath: checkoutDir,
						admitDelivery: () => Effect.void,
					});
					expect(dupTurn).toMatchObject({ ok: true, duplicate: true });

					yield* svcA.revokePeer("peer_beta", "test_revoke");
					yield* svcA.enqueueReply({
						peerId: "peer_beta",
						shareId: share.shareId,
						threadId: "thr_shared_1",
						requestId: "req_reply_1",
						replyText: "Reviewed cleanly.",
					});
					yield* svcA.drainOutboxParallel();
					const outboxRows = yield* svcA.listOutbox("peer_beta");
					expect(outboxRows.length).toBeGreaterThanOrEqual(1);
					expect(outboxRows.every((r) => r.state === "revoked")).toBe(true);
					expect(
						yield* svcA.readSharedThread({
							peerId: "peer_beta",
							shareId: share.shareId,
							threadId: "thr_shared_1",
							readSnapshot: () => Effect.succeed({ title: "No", items: [], journal: [] }),
						}),
					).toEqual({ ok: false, wireError: TEAM_WIRE_OPAQUE_ERROR });

					const offerC = yield* svcA.createPairingOffer({ relayUrl: relay.url });
					yield* svcA.acceptPairingAttempt({
						offerId: offerC.offerId,
						code: offerC.code,
						candidatePeerId: "peer_gamma",
						candidateEndpoint: "ep_gamma",
						candidateName: "Gamma",
						candidateSigningJwk: JSON.stringify(sigJwkB),
						candidateNoiseKey: base64UrlEncode(hostNoiseB.publicKey),
					});
					yield* svcA.confirmPairing({
						offerId: offerC.offerId,
						decision: "allow",
						transportHint: "relay",
						relayUrl: relay.url,
					});
					yield* svcA.grantShareAccess({
						shareId: share.shareId,
						peerId: "peer_gamma",
						mode: "write",
					});

					let admittedDuringDrainRace = false;
					const drainRacedTurn = yield* svcA.submitExternalTurn({
						peerId: "peer_gamma",
						shareId: share.shareId,
						threadId: "thr_shared_1",
						clientNonce: "nonce_drain_race",
						requestText: "Should fail if revoked during git drain.",
						checkoutPath: checkoutDir,
						drainGitInspections: svcA.revokePeer("peer_gamma", "revoked_during_git_drain"),
						admitDelivery: () =>
							Effect.sync(() => {
								admittedDuringDrainRace = true;
							}),
					});
					expect(drainRacedTurn).toEqual({ ok: false, wireError: TEAM_WIRE_OPAQUE_ERROR });
					expect(admittedDuringDrainRace).toBe(false);

					expect(existsSync(rootB)).toBe(true);
				}),
			),
		);
	});

	test("encodeTeamPairUri -> teamSharing.pairing.join pairs remote peerUrl over HTTP and never misroutes to review-relay", async () => {
		await using stack = new AsyncDisposableStack();
		const relay = startRelay(stack);
		const rootA = makeTempDir("hh-join-a-");
		const daemonHomeB = makeTempDir("hh-join-b-");
		const noiseA = x25519Keygen();
		const noiseB = x25519Keygen();
		const sigB = p256Keygen();

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const svcA = yield* makeTeamSharingService({
						rootDir: rootA,
						hostId: "host_alpha",
						localEndpointId: "ep_alpha",
						staticNoiseKey: noiseA,
					});

					const server = Bun.serve({
						hostname: "127.0.0.1",
						port: 0,
						fetch: (req) => Effect.runPromise(svcA.carrierAdapter.handleHttpRequest(req)),
					});
					yield* Effect.addFinalizer(() => Effect.sync(() => server.stop(true)));
					const peerUrl = `http://127.0.0.1:${server.port}`;

					const offer = yield* svcA.createPairingOffer({
						relayUrl: relay.url,
						peerUrl,
					});
					const decodedFull = decodeTeamPairUri(offer.uri);
					expect(decodedFull?.offer).toBe(offer.offerId);
					expect(decodedFull?.peerUrl).toBe(peerUrl);
					expect(decodedFull?.endpoint).toBe("ep_alpha");
					expect(decodedFull?.code).toBe(offer.code);

					const legacyUri = encodeTeamPairUri({
						endpoint: "ep_alpha",
						code: offer.code,
					});
					const decodedLegacy = decodeTeamPairUri(legacyUri);
					expect(decodedLegacy).toEqual({ endpoint: "ep_alpha", code: offer.code });

					const offerLegacy = yield* svcA.createPairingOffer();
					const legacyMatch = yield* svcA.acceptPairingAttempt({
						offerId: offerLegacy.code,
						targetEndpoint: "ep_alpha",
						code: offerLegacy.code,
						candidatePeerId: "peer_legacy",
						candidateEndpoint: "ep_legacy",
						candidateName: "Legacy",
						candidateSigningJwk: JSON.stringify(p256PublicKeyToJwk(sigB.publicKey)),
						candidateNoiseKey: base64UrlEncode(noiseB.publicKey),
					});
					expect(legacyMatch).toEqual({
						status: "awaiting_confirmation",
						offerId: offerLegacy.offerId,
					});

					const svcB = yield* makeTeamSharingService({
						rootDir: join(daemonHomeB, "team-sharing"),
						hostId: "host_beta",
						localEndpointId: "host_beta",
						staticNoiseKey: noiseB,
					});
					const runtimeB = yield* startDaemonRuntime({
						homePath: daemonHomeB,
						autoSpawnRunners: false,
						version: "0.1.0-test",
					}).pipe(
						Effect.provideService(TeamSharing, svcB),
						Effect.provideService(TeamShareAuth, svcB.auth),
					);
					const callB = openOwnerSocket({
						ownerSock: runtimeB.discovery.ownerSock,
						ownerToken: runtimeB.discovery.ownerToken ?? "",
					});

					const relayOnlyResult = yield* Effect.result(
						Effect.tryPromise(() =>
							callB(
								"teamSharing.pairing.join",
								{
									endpoint: "ep_alpha",
									code: offer.code,
									relay: relay.url,
								},
								"req_join_relay_only",
							),
						),
					);
					expect(relayOnlyResult._tag).toBe("Failure");

					const joined = (yield* Effect.promise(() =>
						callB(
							"teamSharing.pairing.join",
							{
								uri: offer.uri,
								endpoint: "ep_alpha",
								code: offer.code,
								peerUrl,
							},
							"req_join_remote_ok",
						),
					)) as { status: string; offerId: string };
					expect(joined).toEqual({
						status: "awaiting_confirmation",
						offerId: offer.offerId,
					});
				}),
			),
		);
	});
});
