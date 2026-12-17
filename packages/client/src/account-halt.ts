import type { P256PublicJwk } from "@hudson/protocol/crypto";
import { base64UrlEncode } from "@hudson/protocol/encoding";
import { mailAckCodes } from "@hudson/protocol/hub";
import { sealMailCommand, signMailCommandWith } from "@hudson/protocol/mail-command";
import {
	accountIdFromGenesis,
	membershipEntryHash,
	verifyMembershipChainEffect,
} from "@hudson/protocol/trust";
import { deriveEffectKey } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { TransportError } from "./errors.ts";

export interface AccountHaltDevice {
	readonly account: string;
	readonly principalId: string;
	readonly sign: (bytes: Uint8Array) => Effect.Effect<Uint8Array, unknown>;
}

export interface AccountMailPort {
	readonly membershipLog: () => Effect.Effect<readonly unknown[], TransportError>;
	readonly postMail: (body: {
		readonly host: string;
		readonly requestId: string;
		readonly sealed: string;
	}) => Effect.Effect<{ readonly status: number; readonly code?: number }, TransportError>;
}

export interface AccountHaltReceipt {
	readonly hostId: string;
	readonly requestId: string;
	readonly delivery: "applied" | "queued" | "refused";
}

const refused = (message: string) =>
	new TransportError({ code: "unavailable", message, retryable: true, carrier: "hub" });

export function accountMailPort(
	account: string,
	authorizedFetch: (
		method: string,
		path: string,
		body?: unknown,
	) => Effect.Effect<Response, TransportError>,
): AccountMailPort {
	const json = (response: Response) =>
		Effect.tryPromise({
			try: () => response.json() as Promise<unknown>,
			catch: () => refused("The control plane reply was not JSON."),
		});
	return {
		membershipLog: () =>
			authorizedFetch("GET", `/v1/accounts/${encodeURIComponent(account)}/log`).pipe(
				Effect.flatMap((response) =>
					response.ok
						? json(response)
						: Effect.fail(refused(`The membership log request failed (HTTP ${response.status}).`)),
				),
				Effect.map((body) => {
					const entries = (body as { readonly entries?: unknown }).entries;
					return Array.isArray(entries) ? entries : [];
				}),
			),
		postMail: (body) =>
			authorizedFetch("POST", "/v1/cmd", body).pipe(
				Effect.flatMap((response) =>
					response.status === 200
						? json(response).pipe(
								Effect.map((reply) => {
									const code = (reply as { readonly code?: unknown }).code;
									return typeof code === "number"
										? { status: response.status, code }
										: { status: response.status };
								}),
							)
						: Effect.succeed({ status: response.status }),
				),
			),
	};
}

const enrolledHosts = (account: string, entries: readonly unknown[]) =>
	Effect.gen(function* () {
		const [genesis] = entries;
		const owned = yield* Effect.try({
			try: () => genesis !== undefined && accountIdFromGenesis(genesis) === account,
			catch: () => refused("The membership log does not belong to this account."),
		});
		if (!owned) return yield* refused("The membership log does not belong to this account.");
		const verified = yield* verifyMembershipChainEffect(membershipEntryHash(genesis), entries).pipe(
			Effect.mapError(() => refused("The membership log did not verify.")),
		);
		const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
		return [...verified.principals.values()].flatMap((principal) => {
			const { hostId, kx, kind, notAfter } = principal.record;
			return kind === "host" &&
				hostId !== undefined &&
				kx !== undefined &&
				principal.revoked === undefined &&
				(notAfter === null || nowSeconds < notAfter)
				? [{ hostId, kx }]
				: [];
		});
	});

const deliveryOf = (status: number, code: number | undefined): AccountHaltReceipt["delivery"] =>
	status === 202
		? "queued"
		: status === 200 && (code === mailAckCodes.applied || code === mailAckCodes.duplicate)
			? "applied"
			: "refused";

export function sendAccountHalt(input: {
	readonly device: AccountHaltDevice;
	readonly mail: AccountMailPort;
	readonly set: boolean;
	readonly revision: number;
}): Effect.Effect<readonly AccountHaltReceipt[], TransportError> {
	return Effect.gen(function* () {
		const { device, mail, set } = input;
		const hosts = yield* enrolledHosts(device.account, yield* mail.membershipLog());
		return yield* Effect.forEach(
			hosts,
			(host: { readonly hostId: string; readonly kx: P256PublicJwk }) =>
				Effect.gen(function* () {
					const requestId = yield* deriveEffectKey(
						"hudson/control.halt/v1",
						device.account,
						host.hostId,
						"account",
						String(set),
						String(input.revision),
					).pipe(Effect.mapError(() => refused("Could not derive the halt request.")));
					const command = yield* signMailCommandWith(
						device.account,
						host.hostId,
						{
							v: 1,
							method: "control.halt",
							params: { scope: "account", set },
							requestId,
							device: device.principalId,
							issuedAt: yield* Clock.currentTimeMillis,
						},
						device.sign,
					).pipe(Effect.mapError(() => refused("This device could not sign the halt.")));
					const sealed = yield* sealMailCommand(host.kx, command).pipe(
						Effect.mapError(() => refused("Could not seal the halt for the host.")),
					);
					const reply = yield* mail.postMail({
						host: host.hostId,
						requestId,
						sealed: base64UrlEncode(sealed),
					});
					return {
						hostId: host.hostId,
						requestId,
						delivery: deliveryOf(reply.status, reply.code),
					};
				}),
			{ concurrency: 4 },
		);
	});
}
