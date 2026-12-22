import type { AppWorkspaceData } from "@hudson/app";
import type { AccountHaltDevice, AccountMailPort } from "@hudson/client/account-halt";
import { TransportError } from "@hudson/client/errors";
import { type AccountAccess, accountAccess, linkAccountHosts } from "@hudson/client/remote-account";
import { makeSspSession, type SspSession } from "@hudson/client/ssp-session";
import { createHubConnection, createLinkAccountLatch } from "@hudson/client/transport";
import { makePlatformError, type PlatformError } from "@hudson/platform";
import { dialHubSsp } from "@hudson/platform/ssp-hub";
import type { P256PublicJwk } from "@hudson/protocol/crypto";
import { createDpopProof, DpopError } from "@hudson/protocol/dpop";
import { base64UrlDecode } from "@hudson/protocol/encoding";
import { HpkeError } from "@hudson/protocol/hpke";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { fetchHubDirectoryPage, type MobileHubDirectoryOptions } from "./hub-directory.ts";
import type { IosMobileBridge } from "./ios-bridge.ts";

const DeviceState = Schema.Struct({
	generation: Schema.String,
	account: Schema.Struct({
		account: Schema.String,
		principal: Schema.String,
		origin: Schema.String,
		name: Schema.String,
	}),
});
const PublicKeys = Schema.Struct({
	sig: Schema.Struct({ x: Schema.String, y: Schema.String }),
	nx: Schema.String,
});

const toBase64 = (bytes: Uint8Array): string => {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
};
const fromBase64 = (text: string): Uint8Array<ArrayBuffer> =>
	Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

const unavailable = (message: string) =>
	makePlatformError("unavailable", message, { channel: "hub" });

interface NativeDevice {
	readonly account: string;
	readonly principalId: string;
	readonly origin: string;
	readonly sign: (bytes: Uint8Array) => Promise<Uint8Array>;
	readonly noise: {
		readonly publicKey: Uint8Array<ArrayBuffer>;
		readonly agree: (peer: Uint8Array) => Promise<Uint8Array<ArrayBuffer>>;
	};
	readonly access: AccountAccess;
	readonly directory: MobileHubDirectoryOptions;
	readonly fetchDirectoryPage: (params: {
		readonly host: string;
		readonly before: number;
		readonly thread: string;
		readonly limit?: number;
	}) => ReturnType<typeof fetchHubDirectoryPage>;
	readonly createHubSession: () => ReturnType<typeof createHubConnection>;
	readonly connectHostSession: (
		hostId: string,
		hostNoiseKey: Uint8Array,
	) => Effect.Effect<SspSession, never, Scope.Scope>;
	readonly accountMail: { readonly device: AccountHaltDevice; readonly mail: AccountMailPort };
}

export function readNativeDevice(
	bridge: IosMobileBridge,
	fetcher?: typeof fetch,
): Effect.Effect<NativeDevice | undefined, PlatformError> {
	return Effect.gen(function* () {
		const state = Schema.decodeUnknownOption(DeviceState)(yield* bridge.device.state());
		if (state._tag === "None") return undefined;
		const { generation, account } = state.value;
		const keys = yield* bridge.device
			.publicKeys({ generation })
			.pipe(
				Effect.flatMap((raw) =>
					Schema.decodeUnknownEffect(PublicKeys)(raw).pipe(
						Effect.mapError(() => unavailable("The device returned malformed public keys.")),
					),
				),
			);
		const sigJwk: P256PublicJwk = { kty: "EC", crv: "P-256", x: keys.sig.x, y: keys.sig.y };
		const signEffect = (bytes: Uint8Array) =>
			bridge.device
				.sign({ generation, bytes: toBase64(bytes) })
				.pipe(Effect.map((signed) => fromBase64(signed.bytes)));
		const sign = (bytes: Uint8Array) => Effect.runPromise(signEffect(bytes));
		const agree = (peer: Uint8Array) =>
			Effect.runPromise(
				bridge.device
					.agreeNoise({ generation, peer: toBase64(peer) })
					.pipe(Effect.map((shared) => fromBase64(shared.bytes))),
			);
		const dpopSigner = {
			sign: (bytes: Uint8Array<ArrayBuffer>) =>
				signEffect(bytes).pipe(
					Effect.mapError(
						(error) => new DpopError({ code: "invalid_key", message: error.message }),
					),
				),
		};
		const access = accountAccess({
			origin: account.origin,
			account: account.account,
			principal: account.principal,
			prove: (method, url, accessToken) =>
				createDpopProof(
					{
						request: { method, url },
						publicKey: sigJwk,
						...(accessToken !== undefined ? { accessToken } : {}),
					},
					dpopSigner,
				).pipe(
					Effect.mapError(
						() =>
							new TransportError({
								code: "unavailable",
								message: "Could not prove this device.",
								retryable: false,
								carrier: "hub",
							}),
					),
				),
			...(fetcher !== undefined ? { fetcher } : {}),
		});
		const directory: MobileHubDirectoryOptions = {
			origin: account.origin,
			device: {
				account: account.account,
				principalId: account.principal,
				kxPrivateKey: (wrap) =>
					bridge.device
						.openDirectoryKey({
							generation,
							wrap: {
								address: toBase64(wrap.aad),
								enc: toBase64(wrap.box.enc),
								ciphertext: toBase64(wrap.box.ciphertext),
							},
						})
						.pipe(
							Effect.map((opened) => fromBase64(opened.bytes)),
							Effect.mapError(
								(error) => new HpkeError({ code: "open_failed", message: error.message }),
							),
						),
				sign: signEffect,
			},
			ticket: () => access.hubTicket().pipe(Effect.mapError((error) => unavailable(error.message))),
		};
		const device: NativeDevice = {
			account: account.account,
			principalId: account.principal,
			origin: account.origin,
			sign,
			noise: { publicKey: base64UrlDecode(keys.nx), agree },
			access,
			directory,
			fetchDirectoryPage: (params) => fetchHubDirectoryPage(directory, params),
			createHubSession: () =>
				Effect.flatMap(createLinkAccountLatch(account.account), (latch) =>
					createHubConnection(account.account, latch),
				),
			connectHostSession: (hostId, hostNoiseKey) =>
				Effect.flatMap(createLinkAccountLatch(account.account), (latch) =>
					makeSspSession({
						hostId,
						accountLatch: latch,
						candidates: Effect.succeed([{ carrier: "hub", address: account.origin, hostId }]),
						dial: dialHubSsp({
							origin: account.origin,
							device: {
								account: account.account,
								principalId: account.principal,
								noise: { publicKey: base64UrlDecode(keys.nx), agree },
								sigPrivateKey: sign,
							},
							ticket: () =>
								access.hubTicket().pipe(
									Effect.mapError(
										(error) =>
											new TransportError({
												code: "dial_failed",
												message: error.message,
												retryable: true,
												carrier: "hub",
												hostId,
											}),
									),
								),
							hostNoiseKey: () => Effect.succeed(hostNoiseKey),
						}),
					}),
				),
			// invariant(SYS-34): account-wide halts are signed by the Keychain key through the native bridge.
			accountMail: {
				device: { account: account.account, principalId: account.principal, sign: signEffect },
				mail: access.mail,
			},
		};
		return device;
	});
}

type HostScreenItem = AppWorkspaceData["hosts"][number];

const idleHostScreen = { mailboxPending: 0, probeStatus: "idle" as const };

export function linkEnrolledHosts(
	device: NativeDevice,
	publish: (item: HostScreenItem) => void,
): Effect.Effect<void, never, Scope.Scope> {
	return linkAccountHosts(
		{
			...device,
			dialHub: ({ hostNoiseKey, ticket }) =>
				dialHubSsp({
					origin: device.origin,
					device: {
						account: device.account,
						principalId: device.principalId,
						noise: device.noise,
						sigPrivateKey: device.sign,
					},
					ticket,
					hostNoiseKey: () => Effect.succeed(hostNoiseKey),
				}),
		},
		(view) => publish({ ...idleHostScreen, ...view }),
	);
}
