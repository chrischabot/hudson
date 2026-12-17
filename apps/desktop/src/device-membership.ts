import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { TransportError } from "@hudson/client/errors";
import { type AccountAccess, accountAccess } from "@hudson/client/remote-account";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import { createDpopProof } from "@hudson/protocol/dpop";
import { base32Encode, base64UrlDecode } from "@hudson/protocol/encoding";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { writeFileAtomic } from "./native.ts";
import type { makeDeviceKeyCustody } from "./native-keys.ts";

const DeviceMembership = Schema.Struct({
	origin: Schema.String,
	account: Schema.String,
	principal: Schema.String,
	name: Schema.String,
});
export type DeviceMembership = typeof DeviceMembership.Type;

const StartedAttempt = Schema.Struct({
	attemptId: Schema.String,
	userCode: Schema.String,
	expiresAt: Schema.Number,
});

const refused = (message: string) =>
	makePlatformError("unavailable", message, { channel: "hudson:enrollment:pair" });

const controlOrigin = (raw: string): string | undefined => {
	const url = URL.parse(raw.trim());
	if (url === null || url.username || url.password || url.search || url.hash) return undefined;
	const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
	return url.protocol === "https:" || (url.protocol === "http:" && loopback)
		? url.origin
		: undefined;
};

export function makeDeviceMembership(
	userData: string,
	custody: ReturnType<typeof makeDeviceKeyCustody>,
	fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
) {
	const path = join(userData, "device-membership.json");
	const read = (): DeviceMembership | undefined => {
		if (!existsSync(path)) return undefined;
		const decoded = Schema.decodeUnknownOption(DeviceMembership)(
			JSON.parse(readFileSync(path, "utf8")),
		);
		return decoded._tag === "Some" ? decoded.value : undefined;
	};
	const guest = (method: "GET" | "POST", url: string, body?: unknown) =>
		Effect.gen(function* () {
			const keys = yield* custody.load;
			const proof = yield* createDpopProof(
				{ request: { method, url }, publicKey: custody.publicKeys(keys).sig },
				keys.sig,
			).pipe(Effect.mapError(() => refused("This computer could not prove its device key.")));
			return yield* Effect.tryPromise({
				try: () =>
					fetcher(url, {
						method,
						redirect: "error",
						headers: {
							dpop: proof,
							...(body !== undefined ? { "content-type": "application/json" } : {}),
						},
						...(body !== undefined ? { body: JSON.stringify(body) } : {}),
					}),
				catch: () => refused("The control plane is unreachable."),
			});
		});

	const start = (input: {
		readonly origin: string;
		readonly account: string;
	}): Effect.Effect<
		{
			readonly attemptId: string;
			readonly userCode: string;
			readonly approved: Effect.Effect<DeviceMembership, PlatformError>;
		},
		PlatformError
	> =>
		Effect.gen(function* () {
			const origin = controlOrigin(input.origin);
			const account = input.account.trim();
			if (origin === undefined || !/^acct_[a-z0-9]{26}$/u.test(account))
				return yield* Effect.fail(refused("Enter the account's control-plane address and id."));
			const keys = custody.publicKeys(yield* custody.load);
			const principal = `p_${base32Encode(base64UrlDecode(keys.thumbprint)).slice(0, 20)}`;
			const name = hostname().slice(0, 80) || "Hudson desktop";
			const scoped = (route: string) => `${origin}${route}?account=${encodeURIComponent(account)}`;
			const opened = yield* guest("POST", scoped("/v1/device-codes"), {
				account,
				sig: keys.sig,
				kx: keys.kx,
				nx: keys.nx,
				admission: {
					principalId: principal,
					kind: "device",
					role: "admin",
					name,
					sig: keys.sig,
					kx: keys.kx,
					nx: keys.nx,
					capabilities: [],
					notAfter: null,
					via: "typed-code",
				},
			});
			if (opened.status === 403)
				return yield* Effect.fail(refused("Typed device codes are turned off for this account."));
			if (opened.status !== 201)
				return yield* Effect.fail(
					refused(`The control plane refused enrolment (HTTP ${opened.status}).`),
				);
			const attempt = yield* Effect.tryPromise({
				try: () => opened.json(),
				catch: () => refused("The enrolment reply was not JSON."),
			}).pipe(
				Effect.flatMap((raw) =>
					Schema.decodeUnknownEffect(StartedAttempt)(raw).pipe(
						Effect.mapError(() => refused("The enrolment reply was malformed.")),
					),
				),
			);
			const deadlineMs = attempt.expiresAt < 1e12 ? attempt.expiresAt * 1000 : attempt.expiresAt;
			const poll = scoped(`/v1/device-codes/${encodeURIComponent(attempt.attemptId)}`);
			const approved = Effect.gen(function* () {
				for (;;) {
					if ((yield* Clock.currentTimeMillis) >= deadlineMs)
						return yield* Effect.fail(refused("The device code expired."));
					yield* Effect.sleep("1 second");
					const response = yield* guest("GET", poll);
					if (response.status === 202 || response.status === 429) continue;
					if (response.status !== 200)
						return yield* Effect.fail(refused("The device code expired or was cancelled."));
					const membership = { origin, account, principal, name };
					yield* Effect.try({
						try: () => writeFileAtomic(path, new TextEncoder().encode(JSON.stringify(membership))),
						catch: () => refused("This computer could not save its account membership."),
					});
					return membership;
				}
			});
			return { attemptId: attempt.attemptId, userCode: attempt.userCode, approved };
		});

	let cachedAccess: { readonly key: string; readonly access: AccountAccess } | undefined;
	const accessFor = (membership: DeviceMembership) => {
		const key = JSON.stringify(membership);
		if (cachedAccess?.key === key) return cachedAccess.access;
		const access = accountAccess({
			origin: membership.origin,
			account: membership.account,
			principal: membership.principal,
			prove: (method, url, accessToken) =>
				custody.load.pipe(
					Effect.flatMap((keys) =>
						createDpopProof(
							{
								request: { method, url },
								publicKey: custody.publicKeys(keys).sig,
								...(accessToken !== undefined ? { accessToken } : {}),
							},
							keys.sig,
						),
					),
					Effect.mapError(
						() =>
							new TransportError({
								code: "unavailable",
								message: "This computer could not prove its device key.",
								retryable: false,
								carrier: "hub",
							}),
					),
				),
			fetcher,
		});
		cachedAccess = { key, access };
		return access;
	};
	// invariant(SYS-34): the remote page reaches the control plane only through these two main-process routes, so device keys and access tokens never enter the renderer.
	const serveAccountRequest = (pathname: string, method: string) => {
		const membership = read();
		if (membership === undefined) return undefined;
		const access = accessFor(membership);
		const reply =
			pathname === "/account/hub-ticket" && method === "POST"
				? access.hubTicket().pipe(Effect.map((ticket) => ({ ticket })))
				: pathname === "/account/log" && method === "GET"
					? access.membershipLog()
					: undefined;
		return reply?.pipe(
			Effect.match({
				onSuccess: (body) => Response.json(body, { headers: { "cache-control": "no-store" } }),
				onFailure: (error) => Response.json({ message: error.message }, { status: 502 }),
			}),
		);
	};

	return { read, start, serveAccountRequest };
}
