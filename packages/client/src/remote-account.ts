import { base64UrlDecode } from "@hudson/protocol/encoding";
import {
	accountIdFromGenesis,
	membershipEntryHash,
	type PrincipalRecord,
	verifyMembershipChainEffect,
} from "@hudson/protocol/trust";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { type AccountMailPort, accountMailPort } from "./account-halt.ts";
import { browserPeerConnection } from "./browser-rtc.ts";
import { TransportError } from "./errors.ts";
import type { NoiseCarrierDevice } from "./noise-carrier.ts";
import { connectRemoteHost } from "./remote-host.ts";
import type { SspByteDialer } from "./ssp-session.ts";
import type { CarrierKind, LinkState } from "./transport.ts";

const IssuedAccess = Schema.Struct({ access_token: Schema.String, expires_in: Schema.Number });
const IssuedTicket = Schema.Struct({ ticket: Schema.String });
const MembershipLog = Schema.Struct({ entries: Schema.Array(Schema.Unknown) });

const unavailable = (message: string) =>
	new TransportError({ code: "unavailable", message, retryable: true, carrier: "hub" });

export interface AccountAccess {
	readonly membershipLog: () => Effect.Effect<unknown, TransportError>;
	readonly hubTicket: () => Effect.Effect<string, TransportError>;
}

export function accountAccess(options: {
	readonly origin: string;
	readonly account: string;
	readonly principal: string;
	readonly prove: (
		method: string,
		url: string,
		accessToken?: string,
	) => Effect.Effect<string, TransportError>;
	readonly fetcher?: typeof fetch;
}): AccountAccess & { readonly mail: AccountMailPort } {
	const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
	const endpoint = (path: string) => new URL(path, options.origin).href;
	const request = (url: string, init: RequestInit) =>
		Effect.tryPromise({
			try: () =>
				fetcher(url, {
					...init,
					cache: "no-store",
					credentials: "omit",
					referrerPolicy: "no-referrer",
				}),
			catch: () => unavailable("The control plane is unreachable."),
		});
	const json = <A>(schema: Schema.Decoder<A>, response: Response, what: string) =>
		response.ok
			? Effect.tryPromise({
					try: () => response.json(),
					catch: () => unavailable(`The ${what} reply was not JSON.`),
				}).pipe(
					Effect.flatMap((raw) =>
						Schema.decodeUnknownEffect(schema)(raw).pipe(
							Effect.mapError(() => unavailable(`The ${what} reply was malformed.`)),
						),
					),
				)
			: Effect.fail(unavailable(`The ${what} request failed (HTTP ${response.status}).`));

	let access: { readonly token: string; readonly expiresAtMs: number } | undefined;
	const accessToken = Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		if (access !== undefined && access.expiresAtMs - 30_000 > now) return access.token;
		const url = endpoint("/v1/token");
		const response = yield* request(url, {
			method: "POST",
			headers: { "content-type": "application/json", dpop: yield* options.prove("POST", url) },
			body: JSON.stringify({ account: options.account, principal: options.principal }),
		});
		const issued = yield* json(IssuedAccess, response, "token");
		access = { token: issued.access_token, expiresAtMs: now + issued.expires_in * 1000 };
		return issued.access_token;
	});
	const authorizedFetch = (method: string, path: string, body?: unknown) =>
		Effect.gen(function* () {
			const token = yield* accessToken;
			const url = endpoint(path);
			return yield* request(url, {
				method,
				headers: {
					authorization: `DPoP ${token}`,
					dpop: yield* options.prove(method, url, token),
					...(body !== undefined ? { "content-type": "application/json" } : {}),
				},
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			});
		});
	return {
		mail: accountMailPort(options.account, authorizedFetch),
		membershipLog: () =>
			authorizedFetch("GET", `/v1/accounts/${encodeURIComponent(options.account)}/log`).pipe(
				Effect.flatMap((response) => json(Schema.Unknown, response, "membership log")),
			),
		hubTicket: () =>
			authorizedFetch("POST", "/v1/hub/ticket").pipe(
				Effect.flatMap((response) => json(IssuedTicket, response, "hub ticket")),
				Effect.map((issued) => issued.ticket),
			),
	};
}

function verifiedHosts(
	access: AccountAccess,
	account: string,
): Effect.Effect<readonly PrincipalRecord[], TransportError> {
	return Effect.gen(function* () {
		const log = yield* access
			.membershipLog()
			.pipe(
				Effect.flatMap((raw) =>
					Schema.decodeUnknownEffect(MembershipLog)(raw).pipe(
						Effect.mapError(() => unavailable("The membership log was malformed.")),
					),
				),
			);
		const [genesis] = log.entries;
		if (genesis === undefined || accountIdFromGenesis(genesis) !== account)
			return yield* Effect.fail(unavailable("The membership log does not belong to this account."));
		const verified = yield* verifyMembershipChainEffect(
			membershipEntryHash(genesis),
			log.entries,
		).pipe(Effect.mapError(() => unavailable("The membership log did not verify.")));
		return [...verified.principals.values()]
			.filter((principal) => principal.revoked === undefined)
			.map((principal) => principal.record)
			.filter((record) => record.kind === "host" && record.hostId !== undefined);
	});
}

interface RemoteAccountDevice {
	readonly account: string;
	readonly principalId: string;
	readonly origin: string;
	readonly noise: NoiseCarrierDevice["noise"];
	readonly access: AccountAccess;
	readonly dialHub: (options: {
		readonly hostNoiseKey: Uint8Array;
		readonly ticket: () => Effect.Effect<string, TransportError>;
	}) => SspByteDialer;
}

interface RemoteHostView {
	readonly host: {
		readonly hostId: string;
		readonly rev: number;
		readonly name: string;
		readonly kind: "host";
		readonly version: string;
		readonly hubOnline: boolean;
		readonly lastSeenAt: number;
	};
	readonly reach: "reachable" | "paused" | "unreachable";
	readonly directCarrier: Exclude<CarrierKind, "hub"> | null;
	readonly halted: boolean;
}

const remoteHostView = (
	record: PrincipalRecord,
	state: LinkState,
	nowMs: number,
): RemoteHostView => ({
	host: {
		hostId: record.hostId ?? record.principalId,
		rev: 0,
		name: record.name,
		kind: "host",
		version: "",
		hubOnline: true,
		lastSeenAt: nowMs,
	},
	reach:
		state.state === "live"
			? "reachable"
			: state.state === "connecting" || state.state === "reconnecting"
				? "paused"
				: "unreachable",
	directCarrier: state.state === "live" && state.carrier !== "hub" ? state.carrier : null,
	halted: false,
});

export function linkAccountHosts(
	device: RemoteAccountDevice,
	publish: (view: RemoteHostView) => void,
): Effect.Effect<void, never, Scope.Scope> {
	return Effect.gen(function* () {
		const hosts = yield* verifiedHosts(device.access, device.account).pipe(
			Effect.retry(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")])),
			Effect.orElseSucceed((): readonly PrincipalRecord[] => []),
		);
		const createPeerConnection =
			typeof globalThis.RTCPeerConnection === "function" ? browserPeerConnection : undefined;
		const noiseDevice = {
			account: device.account,
			principalId: device.principalId,
			noise: device.noise,
		};
		for (const record of hosts) {
			const hostId = record.hostId ?? record.principalId;
			const hostNoiseKey = base64UrlDecode(record.nx);
			const session = yield* connectRemoteHost({
				hostId,
				device: noiseDevice,
				hostNoiseKey,
				hubOrigin: device.origin,
				dialHub: device.dialHub({
					hostNoiseKey,
					ticket: () =>
						device.access.hubTicket().pipe(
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
				}),
				...(createPeerConnection !== undefined ? { createPeerConnection } : {}),
			});
			yield* SubscriptionRef.changes(session.status).pipe(
				Stream.runForEach((state) =>
					Clock.currentTimeMillis.pipe(
						Effect.map((nowMs) => publish(remoteHostView(record, state, nowMs))),
					),
				),
				Effect.forkScoped,
			);
		}
	});
}
