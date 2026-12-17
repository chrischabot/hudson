import { lanSspAddress } from "@hudson/protocol/noise-carrier";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TransportError } from "./errors.ts";
import {
	dialLanSsp,
	dialRtcSsp,
	type NoiseCarrierDevice,
	type RtcPeerConnectionFactory,
	rtcSignallingFromSession,
} from "./noise-carrier.ts";
import { makeSspSession, type SspByteDialer, type SspSession } from "./ssp-session.ts";
import type { CarrierCandidate, CarrierKind, LinkAccountLatch } from "./transport.ts";

interface RemoteHostOptions {
	readonly hostId: string;
	readonly device: NoiseCarrierDevice;
	readonly hostNoiseKey: Uint8Array;
	readonly hubOrigin: string;
	readonly dialHub: SspByteDialer;
	readonly createPeerConnection?: RtcPeerConnectionFactory;
	readonly iceServers?: readonly { readonly urls: string | readonly string[] }[];
	readonly accountLatch?: LinkAccountLatch;
	readonly upgradeEveryMs?: number;
}

const DIRECT_CARRIERS: ReadonlySet<CarrierKind> = new Set(["unix", "ssh", "lan"]);

const lanAddressesFrom = (raw: unknown): readonly string[] => {
	const addresses = (raw as { readonly addresses?: unknown } | null)?.addresses;
	return Array.isArray(addresses)
		? addresses.filter(
				(value): value is string => typeof value === "string" && lanSspAddress(value),
			)
		: [];
};

export function connectRemoteHost(
	options: RemoteHostOptions,
): Effect.Effect<SspSession, never, Scope.Scope> {
	return Effect.gen(function* () {
		const { hostId } = options;
		const lanAddresses = yield* Ref.make<readonly string[]>([]);
		const sessionCell: { current?: SspSession } = {};
		const hostNoiseKey = () => Effect.succeed(options.hostNoiseKey);
		const lan = dialLanSsp({ device: options.device, hostNoiseKey });
		const createPeerConnection = options.createPeerConnection;
		const rtc =
			createPeerConnection === undefined
				? undefined
				: dialRtcSsp({
						device: options.device,
						hostNoiseKey,
						createPeerConnection,
						...(options.iceServers !== undefined ? { iceServers: options.iceServers } : {}),
						signalling: () =>
							sessionCell.current === undefined
								? Effect.fail(
										new TransportError({
											code: "rtc_not_negotiated",
											message: "No live session carries RTC signalling yet",
											retryable: true,
											carrier: "rtc",
											hostId,
										}),
									)
								: Effect.succeed(rtcSignallingFromSession(sessionCell.current)),
					});
		const dial: SspByteDialer = (candidate, signal) => {
			if (candidate.carrier === "hub") return options.dialHub(candidate, signal);
			if (candidate.carrier === "lan") return lan(candidate, signal);
			if (candidate.carrier === "rtc" && rtc !== undefined) return rtc(candidate, signal);
			return Effect.fail(
				new TransportError({
					code: "unsupported_carrier",
					message: `This device cannot dial ${candidate.carrier}`,
					retryable: false,
					carrier: candidate.carrier,
					hostId,
				}),
			);
		};
		const lanCandidates = (addresses: readonly string[]): CarrierCandidate[] =>
			addresses.map((address) => ({ carrier: "lan", address, hostId }));
		const session = yield* makeSspSession({
			hostId,
			dial,
			candidates: Ref.get(lanAddresses).pipe(
				Effect.map((addresses) => [
					...lanCandidates(addresses),
					{ carrier: "hub", address: options.hubOrigin, hostId },
				]),
			),
			...(options.accountLatch !== undefined ? { accountLatch: options.accountLatch } : {}),
		});
		sessionCell.current = session;

		const upgrade = Effect.gen(function* () {
			const state = yield* SubscriptionRef.get(session.status);
			if (state.state !== "live" || DIRECT_CARRIERS.has(state.carrier)) return;
			const addresses = yield* session.read("host.addresses", {}, { deadlineMs: 10_000 }).pipe(
				Effect.map(lanAddressesFrom),
				Effect.orElseSucceed(() => [] as readonly string[]),
			);
			yield* Ref.set(lanAddresses, addresses);
			const features = yield* SubscriptionRef.get(session.features);
			const candidates: CarrierCandidate[] = [
				...lanCandidates(addresses),
				...(rtc !== undefined && features.includes("rtc") && state.carrier !== "rtc"
					? [{ carrier: "rtc" as const, address: `rtc://${hostId}`, hostId }]
					: []),
			];
			if (candidates.length > 0) yield* session.upgrade(candidates);
		});

		const liveChanges = SubscriptionRef.changes(session.status).pipe(
			Stream.filter((state) => state.state === "live"),
			Stream.map((): void => undefined),
		);
		yield* Stream.merge(
			liveChanges,
			Stream.tick(Duration.millis(options.upgradeEveryMs ?? 30_000)),
		).pipe(
			Stream.buffer({ capacity: 1, strategy: "dropping" }),
			Stream.runForEach(() => upgrade),
			Effect.forkScoped,
		);
		return session;
	});
}
