import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	dialLanSsp,
	dialRtcSsp,
	makeSspSession,
	type RtcPeerConnectionFactory,
	type RtcPeerConnectionPort,
	type RtcPeerDataChannel,
	rtcSignallingFromSession,
	TransportError,
} from "@hudson/client";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import { resolveHostLayout } from "@hudson/host/layout";
import { listenNativeLan, nativeNoiseTrust } from "@hudson/host/native-carriers";
import { dialHubSsp } from "@hudson/platform/ssp-hub";
import { base64UrlDecode, x25519Keygen } from "@hudson/protocol/crypto";
import { hubBinaryKinds } from "@hudson/protocol/hub";
import {
	createNextMembershipEntry,
	jwkThumbprint,
	membershipEntryHash,
	signMembershipEntry,
	type VerifiedPrincipal,
	verifyMembershipChain,
} from "@hudson/protocol/trust";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { RTCPeerConnection } from "werift";
import { createAccount, principalId } from "./admin.ts";
import { hudson, startDaemon, waitFor } from "./cli.ts";
import { startControlPlane } from "./control-plane.ts";

type Owner = Awaited<ReturnType<typeof createAccount>>;

interface IceProtocol {
	readonly transport?: { readonly socket?: { on(event: "error", listener: () => void): unknown } };
}

function weriftPeerFactory(): RtcPeerConnectionFactory {
	return (config) => {
		const peer = new RTCPeerConnection({
			iceServers: config.iceServers.map((server) => ({
				urls: Array.isArray(server.urls) ? [...server.urls] : (server.urls as string),
				...(server.username !== undefined ? { username: server.username } : {}),
				...(server.credential !== undefined ? { credential: server.credential } : {}),
			})),
			bundlePolicy: config.bundlePolicy,
		});
		const attachUdpGuards = () => {
			// workaround(https://github.com/shinyoshiaki/werift-webrtc/blob/develop/packages/common/src/transport.ts): werift UDP sockets emit unhandled error events after peer teardown.
			for (const transport of peer.iceTransports)
				for (const protocol of (transport.connection as unknown as { protocols: IceProtocol[] })
					.protocols)
					protocol.transport?.socket?.on("error", () => {});
		};
		let iceHandler: Exclude<RtcPeerConnectionPort["onicecandidate"], undefined> = null;
		let stateHandler: Exclude<RtcPeerConnectionPort["onconnectionstatechange"], undefined> = null;
		return {
			get localDescription() {
				return peer.localDescription ?? null;
			},
			get connectionState() {
				return peer.connectionState;
			},
			get onicecandidate() {
				return iceHandler;
			},
			set onicecandidate(handler) {
				iceHandler = handler;
				peer.onicecandidate = handler
					? (event) =>
							handler({
								candidate: event.candidate
									? {
											candidate: event.candidate.candidate,
											sdpMid: event.candidate.sdpMid ?? null,
										}
									: null,
							})
					: undefined;
			},
			get onconnectionstatechange() {
				return stateHandler;
			},
			set onconnectionstatechange(handler) {
				stateHandler = handler;
				peer.onconnectionstatechange = handler ? () => handler() : undefined;
			},
			createDataChannel: (label, init) => {
				const dc = peer.createDataChannel(label, { ordered: init?.ordered ?? true });
				let openHandler: Exclude<RtcPeerDataChannel["onopen"], undefined> = null;
				let messageHandler: Exclude<RtcPeerDataChannel["onmessage"], undefined> = null;
				let closeHandler: Exclude<RtcPeerDataChannel["onclose"], undefined> = null;
				let errorHandler: Exclude<RtcPeerDataChannel["onerror"], undefined> = null;
				return {
					get readyState() {
						return dc.readyState;
					},
					get onopen() {
						return openHandler;
					},
					set onopen(handler) {
						openHandler = handler;
						dc.onopen = handler ? () => handler() : undefined;
					},
					get onmessage() {
						return messageHandler;
					},
					set onmessage(handler) {
						messageHandler = handler;
						dc.onmessage = handler ? (event) => handler({ data: event.data }) : undefined;
					},
					get onclose() {
						return closeHandler;
					},
					set onclose(handler) {
						closeHandler = handler;
						dc.onclose = handler ? () => handler() : undefined;
					},
					get onerror() {
						return errorHandler;
					},
					set onerror(handler) {
						errorHandler = handler;
						dc.onerror = handler ? (event) => handler(event) : undefined;
					},
					send: (data) => dc.send(Buffer.from(data)),
					close: () => dc.close(),
				};
			},
			createOffer: () => peer.createOffer(),
			setLocalDescription: async (description) => {
				const result = await peer.setLocalDescription(description as never);
				attachUdpGuards();
				return result;
			},
			setRemoteDescription: (description) => peer.setRemoteDescription(description),
			close: () => peer.close(),
		};
	};
}

async function enrolledHost(stack: AsyncDisposableStack) {
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const home = await mkdtemp(join(tmpdir(), "hh-edge-rtc-lan-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	const config = JSON.parse(joined.stdout) as { hostId: string; hostPrincipalId: string };
	const entries = await owner.refreshLog();
	const record = entries
		.map((e) => (e as unknown as { body: Record<string, unknown> }).body)
		.find((b) => b.principalId === config.hostPrincipalId) as { nx: string };
	return {
		cp,
		owner,
		home,
		hostId: config.hostId,
		hostNx: base64UrlDecode(record.nx),
	};
}

function ticketFor(owner: Owner) {
	return () =>
		Effect.tryPromise({
			try: async () => {
				const res = await owner.call("POST", "/v1/hub/ticket");
				return ((await res.json()) as { ticket: string }).ticket;
			},
			catch: (error) =>
				new TransportError({
					code: "dial_failed",
					message: String(error),
					retryable: true,
					carrier: "hub",
				}),
		});
}

test("SYS-34: phone dials host over WebRTC using hub SSP signalling, runs SSP calls over the Noise data channel, and handles cancel and teardown cleanly", async () => {
	await using stack = new AsyncDisposableStack();
	const { cp, owner, home, hostId, hostNx } = await enrolledHost(stack);
	const device = {
		account: owner.account,
		principalId: owner.admin.principalId,
		sigPrivateKey: owner.admin.sig.privateKey,
		noise: owner.admin.noise,
	};

	const daemon = await startDaemon(stack, home, {
		HUDSON_RTC_ICE_SERVERS: "",
	});
	const threadId = Bun.randomUUIDv7();
	await openOwnerSocket(daemon.discovery)("thread.create", { threadId, title: "Direct WebRTC" });

	const hubScope = Effect.runSync(Scope.make());
	stack.defer(() => Effect.runPromise(Scope.close(hubScope, Exit.void)));

	const hubDial = dialHubSsp({
		origin: cp.origin,
		device,
		ticket: ticketFor(owner),
		hostNoiseKey: () => Effect.succeed(hostNx),
	});
	const hubSession = await Effect.runPromise(
		makeSspSession({
			hostId,
			candidates: Effect.succeed([{ carrier: "hub", address: cp.origin, hostId }]),
			dial: hubDial,
		}).pipe(Scope.provide(hubScope)),
	);

	const negotiatedFeatures = await waitFor(
		() =>
			Effect.runPromise(
				hubSession.negotiatedFeatures().pipe(
					Effect.timeoutOption("500 millis"),
					Effect.map((opt) => (opt._tag === "Some" ? opt.value : undefined)),
				),
			),
		30_000,
	);
	expect(negotiatedFeatures).toContain("rtc");

	const baseSignalling = rtcSignallingFromSession(hubSession);
	const observedSignals: string[] = [];
	const signalling = {
		offer: (params: { readonly attempt: string; readonly sdp: string }) => {
			observedSignals.push("offer");
			return baseSignalling.offer(params);
		},
		candidate: (params: {
			readonly attempt: string;
			readonly candidate: string | null;
			readonly mid: string | null;
		}) => {
			observedSignals.push("candidate");
			return baseSignalling.candidate(params);
		},
		cancel: (params: { readonly attempt: string }) => {
			observedSignals.push("cancel");
			return baseSignalling.cancel(params);
		},
	};

	const rtcScope = Effect.runSync(Scope.make());
	const rtcDial = dialRtcSsp({
		device,
		hostNoiseKey: () => Effect.succeed(hostNx),
		signalling: () => Effect.succeed(signalling),
		createPeerConnection: weriftPeerFactory(),
		iceServers: [],
	});
	const rtcSession = await Effect.runPromise(
		makeSspSession({
			hostId,
			candidates: Effect.succeed([{ carrier: "rtc", address: `rtc://${hostId}`, hostId }]),
			dial: rtcDial,
		}).pipe(Scope.provide(rtcScope)),
	);

	const identity = (await Effect.runPromise(rtcSession.read("host.identity", {}))) as {
		readonly hostId: string;
	};
	expect(identity.hostId).toBe(hostId);
	expect(observedSignals).toContain("offer");

	const hubDataCountBefore = cp
		.frames(owner.account)
		.filter((frame) => frame[0] === hubBinaryKinds.DATA).length;

	const listed = (await Effect.runPromise(rtcSession.read("thread.list", {}))) as {
		readonly threads: readonly { readonly threadId: string; readonly title: string }[];
	};
	expect(listed.threads.some((t) => t.threadId === threadId && t.title === "Direct WebRTC")).toBe(
		true,
	);

	const hubDataCountAfter = cp
		.frames(owner.account)
		.filter((frame) => frame[0] === hubBinaryKinds.DATA).length;
	expect(hubDataCountAfter).toBe(hubDataCountBefore);

	const imposterDial = dialRtcSsp({
		device: { ...device, noise: x25519Keygen() },
		hostNoiseKey: () => Effect.succeed(hostNx),
		signalling: () => Effect.succeed(baseSignalling),
		createPeerConnection: weriftPeerFactory(),
		iceServers: [],
		deadlineMs: 4_000,
	});
	const imposterResult = await Effect.runPromise(
		imposterDial(
			{ carrier: "rtc", address: `rtc://${hostId}`, hostId },
			new AbortController().signal,
		).pipe(Effect.flip),
	);
	expect(imposterResult._tag).toBe("TransportError");

	const peerForCancel = weriftPeerFactory()({ iceServers: [], bundlePolicy: "max-bundle" });
	peerForCancel.createDataChannel("hudson", { ordered: true });
	const cancelOffer = await peerForCancel.createOffer();
	await peerForCancel.setLocalDescription(cancelOffer);
	const cancelAttempt = `cancel-${Bun.randomUUIDv7()}`;
	const answered = await Effect.runPromise(
		signalling.offer({
			attempt: cancelAttempt,
			sdp: peerForCancel.localDescription?.sdp ?? cancelOffer.sdp ?? "",
		}),
	);
	expect(answered.sdp).toContain("v=0");
	await Effect.runPromise(
		signalling.candidate({
			attempt: cancelAttempt,
			candidate: "candidate:1 1 udp 2122260223 127.0.0.1 12345 typ host",
			mid: "0",
		}),
	);
	await Effect.runPromise(signalling.cancel({ attempt: cancelAttempt }));
	expect(observedSignals).toContain("candidate");
	expect(observedSignals).toContain("cancel");
	const afterCancel = await Effect.runPromise(
		baseSignalling
			.candidate({
				attempt: cancelAttempt,
				candidate: "candidate:1 1 udp 2122260223 127.0.0.1 12346 typ host",
				mid: "0",
			})
			.pipe(Effect.flip),
	);
	expect(afterCancel.code).toBe("not_found");
	await peerForCancel.close();

	await Effect.runPromise(Scope.close(rtcScope, Exit.void));
}, 120_000);

test("SYS-34: LAN Noise listener authenticates trusted peers via nativeNoiseTrust and rejects untrusted, forged-key, revoked, and expired peers", async () => {
	await using stack = new AsyncDisposableStack();
	const { owner, home, hostId, hostNx } = await enrolledHost(stack);

	const daemon = await startDaemon(stack, home, {
		HUDSON_LAN_LISTEN: "127.0.0.1:0",
		HUDSON_RTC_ICE_SERVERS: "",
	});
	const lanAddresses = daemon.discovery.lanAddresses ?? [];
	expect(lanAddresses.length).toBe(1);
	const lanUrl = lanAddresses[0] as string;
	expect(lanUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/ssp$/u);

	const addressesResult = (await openOwnerSocket(daemon.discovery)("host.addresses", {})) as {
		readonly addresses: readonly string[];
	};
	expect(addressesResult.addresses).toEqual([lanUrl]);

	const threadId = Bun.randomUUIDv7();
	await openOwnerSocket(daemon.discovery)("thread.create", { threadId, title: "Local LAN Thread" });

	const lanScope = Effect.runSync(Scope.make());
	stack.defer(() => Effect.runPromise(Scope.close(lanScope, Exit.void)));

	const ownerDevice = {
		account: owner.account,
		principalId: owner.admin.principalId,
		noise: owner.admin.noise,
	};
	const lanSession = await Effect.runPromise(
		makeSspSession({
			hostId,
			candidates: Effect.succeed([{ carrier: "lan", address: lanUrl, hostId }]),
			dial: dialLanSsp({
				device: ownerDevice,
				hostNoiseKey: () => Effect.succeed(hostNx),
			}),
		}).pipe(Scope.provide(lanScope)),
	);

	const identity = (await Effect.runPromise(lanSession.read("host.identity", {}))) as {
		readonly hostId: string;
	};
	expect(identity.hostId).toBe(hostId);
	const listed = (await Effect.runPromise(lanSession.read("thread.list", {}))) as {
		readonly threads: readonly { readonly threadId: string; readonly title: string }[];
	};
	expect(
		listed.threads.some((t) => t.threadId === threadId && t.title === "Local LAN Thread"),
	).toBe(true);

	const unknownPeer = await Effect.runPromise(
		dialLanSsp({
			device: {
				account: owner.account,
				principalId: principalId(),
				noise: x25519Keygen(),
			},
			hostNoiseKey: () => Effect.succeed(hostNx),
			deadlineMs: 3_000,
		})({ carrier: "lan", address: lanUrl, hostId }, new AbortController().signal).pipe(Effect.flip),
	);
	expect(unknownPeer._tag).toBe("TransportError");

	const wrongKeyPeer = await Effect.runPromise(
		dialLanSsp({
			device: { ...ownerDevice, noise: x25519Keygen() },
			hostNoiseKey: () => Effect.succeed(hostNx),
			deadlineMs: 3_000,
		})({ carrier: "lan", address: lanUrl, hostId }, new AbortController().signal).pipe(Effect.flip),
	);
	expect(wrongKeyPeer._tag).toBe("TransportError");

	const nonLanRejected = await Effect.runPromise(
		dialLanSsp({
			device: ownerDevice,
			hostNoiseKey: () => Effect.succeed(hostNx),
		})(
			{ carrier: "lan", address: "ws://8.8.8.8:8080/ssp", hostId },
			new AbortController().signal,
		).pipe(Effect.flip),
	);
	expect(nonLanRejected._tag).toBe("TransportError");
	if (nonLanRejected._tag === "TransportError")
		expect(nonLanRejected.code).toBe("invalid_lan_address");

	const secondDevice = await owner.addDevice("Laptop");
	const secondChannel = await Effect.runPromise(
		dialLanSsp({
			device: {
				account: owner.account,
				principalId: secondDevice.principalId,
				noise: secondDevice.noise,
			},
			hostNoiseKey: () => Effect.succeed(hostNx),
		})({ carrier: "lan", address: lanUrl, hostId }, new AbortController().signal),
	);
	secondChannel.close();

	const log = await owner.refreshLog();
	const revokeEntry = signMembershipEntry(
		createNextMembershipEntry(log[log.length - 1], {
			op: "revoke_principal",
			ts: Math.floor(Date.now() / 1000),
			signer: { type: "device", kid: jwkThumbprint(owner.admin.sig.jwk) },
			body: { principalId: secondDevice.principalId, reason: "lost_device" },
		}),
		owner.admin.sig.privateKey,
	);
	const revokedRes = await owner.call("POST", `/v1/accounts/${owner.account}/log`, {
		entries: [revokeEntry],
	});
	expect(revokedRes.status).toBe(200);

	const revokedAttempt = await Effect.runPromise(
		dialLanSsp({
			device: {
				account: owner.account,
				principalId: secondDevice.principalId,
				noise: secondDevice.noise,
			},
			hostNoiseKey: () => Effect.succeed(hostNx),
			deadlineMs: 3_000,
		})({ carrier: "lan", address: lanUrl, hostId }, new AbortController().signal).pipe(Effect.flip),
	);
	expect(revokedAttempt._tag).toBe("TransportError");

	const standaloneScope = Effect.runSync(Scope.make());
	stack.defer(() => Effect.runPromise(Scope.close(standaloneScope, Exit.void)));
	const hostIdentity = await Effect.runPromise(loadOrCreateHostIdentity(resolveHostLayout(home)));
	const entries = await owner.refreshLog();
	const verified = verifyMembershipChain(membershipEntryHash(entries[0]), entries, {
		now: Math.floor(Date.now() / 1000),
	});
	const trustedPrincipal = verified.principals.get(owner.admin.principalId) as VerifiedPrincipal;
	expect(trustedPrincipal).toBeDefined();
	const expiredId = principalId();
	const expiredPrincipal: VerifiedPrincipal = {
		...trustedPrincipal,
		record: { ...trustedPrincipal.record, principalId: expiredId, notAfter: 1 },
	};
	const standaloneAddresses = await Effect.runPromise(
		listenNativeLan({
			bind: "127.0.0.1:0",
			host: {
				accountId: owner.account,
				identity: hostIdentity,
				sockets: {
					owner: { path: daemon.discovery.ownerSock, token: daemon.discovery.ownerToken },
					daemon: { path: daemon.discovery.daemonSock, token: daemon.discovery.token },
				},
			},
			trust: nativeNoiseTrust(owner.account, (id) =>
				Effect.succeed(
					id === owner.admin.principalId
						? trustedPrincipal
						: id === expiredId
							? expiredPrincipal
							: undefined,
				),
			),
		}).pipe(Scope.provide(standaloneScope)),
	);
	const standaloneUrl = standaloneAddresses[0] as string;
	const standaloneSession = await Effect.runPromise(
		makeSspSession({
			hostId,
			candidates: Effect.succeed([{ carrier: "lan", address: standaloneUrl, hostId }]),
			dial: dialLanSsp({
				device: ownerDevice,
				hostNoiseKey: () => Effect.succeed(hostNx),
			}),
		}).pipe(Scope.provide(standaloneScope)),
	);
	expect(
		((await Effect.runPromise(standaloneSession.read("host.identity", {}))) as { hostId: string })
			.hostId,
	).toBe(hostId);
	const expiredAttempt = await Effect.runPromise(
		dialLanSsp({
			device: { account: owner.account, principalId: expiredId, noise: owner.admin.noise },
			hostNoiseKey: () => Effect.succeed(hostNx),
			deadlineMs: 3_000,
		})({ carrier: "lan", address: standaloneUrl, hostId }, new AbortController().signal).pipe(
			Effect.flip,
		),
	);
	expect(expiredAttempt._tag).toBe("TransportError");

	const publicBindFailure = await Effect.runPromise(
		listenNativeLan({
			bind: "8.8.8.8:8080",
			host: {
				accountId: owner.account,
				identity: hostIdentity,
				sockets: {
					owner: { path: daemon.discovery.ownerSock, token: daemon.discovery.ownerToken },
					daemon: { path: daemon.discovery.daemonSock, token: daemon.discovery.token },
				},
			},
			trust: nativeNoiseTrust(owner.account, () => Effect.succeed(undefined)),
		}).pipe(Scope.provide(standaloneScope), Effect.flip),
	);
	expect(publicBindFailure.code).toBe("invalid");
}, 120_000);
