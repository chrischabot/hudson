import { randomBytes } from "node:crypto";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import { parseHostInvitation } from "@hudson/protocol/host-invitation";
import {
	ControlPlaneDiscovery,
	ControlPlaneDiscoveryLive,
	ControlPlaneFetchPort,
} from "@hudson/shared/discovery";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
	type DesktopNativeContext,
	fail,
	idOf,
	type NativeHandlers,
	perRequest,
} from "./native.ts";
import type { makeDeviceKeyCustody } from "./native-keys.ts";

interface EnrolledHost {
	readonly enrolled: true;
	readonly accountId: string;
	readonly hostId: string;
	readonly controlOrigin: string;
	readonly via: string;
	readonly head: { readonly seq: number; readonly hash: string };
}

export interface PasskeyWindowPort {
	readonly open: (input: {
		readonly url: string;
		readonly parentWindowId: string | undefined;
		readonly signal: AbortSignal;
		readonly onClosed: () => void;
	}) => Effect.Effect<string, PlatformError>;
	readonly close: (windowId: string) => void;
}

export function makeAccountHandlers(
	ctx: DesktopNativeContext,
	custody: ReturnType<typeof makeDeviceKeyCustody>,
	passkeyWindows: PasskeyWindowPort,
): NativeHandlers & {
	readonly pair: (
		invitation: string,
		options?:
			| string
			| { readonly id?: string | undefined; readonly confirmed?: boolean | undefined },
	) => Effect.Effect<EnrolledHost, PlatformError>;
} {
	const requests = perRequest();
	const invites = new Map<string, string>();
	const ceremonies = new Map<
		string,
		{
			readonly request: Readonly<Record<string, unknown>>;
			readonly resume: (result: Readonly<Record<string, unknown>>) => void;
		}
	>();
	ctx.onWindowClosed((windowId) => requests.cancelWindow(windowId));

	const identity = Effect.flatMap(ctx.host.cli(["hub", "status", "--json"]), (result) => {
		const last = result.stdout.trim().split("\n").at(-1);
		if (!last)
			return fail(
				"hudson:enrollment:identity",
				result.stderr.trim() || "hudson hub status failed.",
			);
		const status = JSON.parse(last) as { readonly enrolled: boolean } & Partial<EnrolledHost>;
		return Effect.succeed(status.enrolled ? (status as EnrolledHost) : null);
	});
	const progress = (id: string, step: string, windowId: string | undefined, extra = {}) =>
		ctx.emit("hudson:enrollment:progress", { id, step, ...extra }, windowId);

	const pair = (
		invitation: string,
		optionsOrId?:
			| string
			| {
					readonly id?: string | undefined;
					readonly windowId?: string | undefined;
					readonly confirmed?: boolean | undefined;
			  },
		windowIdArg?: string,
		confirmedArg?: boolean,
	) =>
		Effect.gen(function* () {
			const opts =
				typeof optionsOrId === "string" || optionsOrId === undefined
					? { id: optionsOrId, windowId: windowIdArg, confirmed: confirmedArg }
					: optionsOrId;
			const id = opts.id ?? "pair";
			const windowId = opts.windowId ?? windowIdArg;
			const confirmed = opts.confirmed === true;
			if (!confirmed) {
				return yield* Effect.fail(
					makePlatformError(
						"permission_denied",
						"Host enrollment requires explicit user confirmation.",
						{
							channel: "hudson:enrollment:pair",
						},
					),
				);
			}
			const parsed = yield* Effect.try({
				try: () => parseHostInvitation(invitation.trim()),
				catch: () =>
					makePlatformError("permission_denied", "That is not a Hudson host invitation.", {
						channel: "hudson:enrollment:pair",
					}),
			});
			const signal = requests.begin(id, windowId);
			yield* progress(id, "joining", windowId, {
				origin: parsed.origin,
				accountId: parsed.account,
			});
			const args = ["join", invitation.trim(), ...(confirmed ? ["--assume-yes"] : [])];
			const joined = yield* ctx.host
				.cliJson<EnrolledHost>(args, {
					signal,
					timeoutMs: 300_000,
				})
				.pipe(Effect.ensuring(Effect.sync(() => requests.end(id))));
			yield* progress(id, "joined", windowId, {
				accountId: joined.accountId,
				hostId: joined.hostId,
			});
			return { ...joined, enrolled: true as const };
		});

	const enrolledOrigin = Effect.flatMap(identity, (host) =>
		host === null
			? Effect.fail(
					makePlatformError("unavailable", "Enrol this host in an account first.", {
						channel: "hudson:enrollment:create-passkey",
					}),
				)
			: Effect.succeed(host),
	);
	const ceremony = (
		kind: "register-passkey" | "passkey",
		payload: unknown,
		windowId: string | undefined,
		request: (
			host: EnrolledHost,
		) => Effect.Effect<Readonly<Record<string, unknown>>, PlatformError>,
	) =>
		Effect.gen(function* () {
			const id = idOf(payload);
			const host = yield* enrolledOrigin;
			const signal = requests.begin(id, windowId);
			const options = yield* request(host);
			const url = new URL(`/pair?${kind}`, host.controlOrigin).href;
			let modal: string | undefined;
			let settled = false;
			return yield* Effect.callback<Readonly<Record<string, unknown>>, PlatformError>((resume) => {
				const finish = (result: Readonly<Record<string, unknown>>) => {
					if (settled) return;
					settled = true;
					if (modal !== undefined) {
						ceremonies.delete(modal);
						passkeyWindows.close(modal);
					}
					requests.end(id);
					resume(
						"error" in result
							? Effect.fail(
									makePlatformError("aborted", String(result.error), {
										channel: "hudson:enrollment:create-passkey",
									}),
								)
							: Effect.succeed(result),
					);
				};
				signal.addEventListener("abort", () => finish({ error: "cancelled" }), { once: true });
				Effect.runFork(
					passkeyWindows
						.open({
							url,
							parentWindowId: windowId,
							signal,
							onClosed: () => finish({ error: "cancelled" }),
						})
						.pipe(
							Effect.tap((opened) =>
								Effect.sync(() => {
									modal = opened;
									ceremonies.set(opened, { request: { kind, ...options }, resume: finish });
								}),
							),
							Effect.catch((error) => Effect.sync(() => finish({ error: error.message }))),
						),
				);
			});
		});

	return {
		pair: (invitation, options) => pair(invitation, options),
		"hudson:enrollment:identity": () => identity,
		"hudson:enrollment:create-local": (payload, sender) => {
			const id = payload === undefined || payload === null ? "local" : idOf(payload);
			return Effect.gen(function* () {
				yield* progress(id, "creating", sender.windowId);
				const created = yield* ctx.host.cliJson(["init", "--no-login"], { timeoutMs: 180_000 });
				yield* progress(id, "created", sender.windowId, created);
				return created;
			});
		},
		"hudson:enrollment:issuer-request": (payload, sender) => {
			const input = payload as {
				readonly id: string;
				readonly method?: string;
				readonly path?: string;
				readonly body?: unknown;
			};
			const signal = requests.begin(input.id, sender.windowId);
			return ctx.host
				.cliJson(["hub", "request", input.method ?? "GET", input.path ?? ""], {
					stdin: JSON.stringify(input.body ?? null),
					signal,
				})
				.pipe(Effect.ensuring(Effect.sync(() => requests.end(input.id))));
		},
		"hudson:enrollment:create-passkey": (payload, sender) =>
			ceremony("register-passkey", payload, sender.windowId, (host) =>
				Effect.map(custody.load, (keys) => ({
					accountId: host.accountId,
					hostId: host.hostId,
					device: custody.publicKeys(keys).thumbprint,
					challenge: base64UrlEncode(randomBytes(32)),
				})),
			),
		"hudson:enrollment:passkey": (payload, sender) =>
			ceremony("passkey", payload, sender.windowId, (host) =>
				Effect.tryPromise({
					try: async () => {
						const response = await fetch(
							new URL("/v1/passkeys/discover/options", host.controlOrigin),
							{
								method: "POST",
								headers: { "content-type": "application/json", "x-hudson-account": host.accountId },
								body: JSON.stringify({ discover: true }),
								redirect: "error",
								credentials: "omit",
							},
						);
						if (!response.ok)
							throw new Error(`Passkey sign-in is unavailable (${response.status}).`);
						return (await response.json()) as Readonly<Record<string, unknown>>;
					},
					catch: (error) =>
						makePlatformError("unavailable", String(error), {
							channel: "hudson:enrollment:passkey",
						}),
				}),
			).pipe(
				Effect.flatMap((assertion) =>
					Effect.flatMap(enrolledOrigin, (host) =>
						Effect.tryPromise({
							try: async () => {
								const response = await fetch(
									new URL("/v1/passkeys/discover/verify", host.controlOrigin),
									{
										method: "POST",
										headers: {
											"content-type": "application/json",
											"x-hudson-account": host.accountId,
											"x-hudson-passkey-expires": String(
												Effect.runSync(Clock.currentTimeMillis) + 600_000,
											),
										},
										body: JSON.stringify(assertion.proof),
										redirect: "error",
										credentials: "omit",
									},
								);
								if (!response.ok) throw new Error(`The passkey was refused (${response.status}).`);
								return (await response.json()) as Readonly<Record<string, unknown>>;
							},
							catch: (error) =>
								makePlatformError("permission_denied", String(error), {
									channel: "hudson:enrollment:passkey",
								}),
						}),
					),
				),
			),
		"hudson:passkey:options": (_payload, sender) => {
			const active = sender.windowId !== undefined ? ceremonies.get(sender.windowId) : undefined;
			return active === undefined
				? fail("hudson:passkey:options", "No passkey ceremony is open in this window.")
				: Effect.succeed(active.request);
		},
		"hudson:passkey:result": (payload, sender) => {
			const active = sender.windowId !== undefined ? ceremonies.get(sender.windowId) : undefined;
			if (active === undefined)
				return fail("hudson:passkey:result", "No passkey ceremony is open in this window.");
			const result = payload as Readonly<Record<string, unknown>>;
			active.resume(
				"proof" in result
					? { proof: result.proof, ...(result.prf ? { prf: result.prf } : {}) }
					: { error: result.error ?? "cancelled" },
			);
			return Effect.succeed(undefined);
		},
		"hudson:enrollment:confirm-device": (payload, sender) => {
			const input = payload as {
				readonly id: string;
				readonly attemptId?: string;
				readonly code?: string;
			};
			const signal = requests.begin(input.id, sender.windowId);
			return ctx.host
				.cliJson(
					[
						"hub",
						"request",
						"POST",
						`/v1/device-codes/${encodeURIComponent(input.attemptId ?? "")}/confirm`,
					],
					{ stdin: JSON.stringify({ code: input.code ?? "" }), signal },
				)
				.pipe(Effect.ensuring(Effect.sync(() => requests.end(input.id))));
		},
		"hudson:enrollment:cancel-confirm-device": (payload) =>
			Effect.sync(() => {
				requests.cancel(idOf(payload));
				return undefined;
			}),
		"hudson:enrollment:pair": (payload, sender) => {
			const input = payload as {
				readonly id: string;
				readonly invitation?: string;
				readonly invite?: string;
				readonly confirmed?: boolean;
			};
			return pair(input.invitation ?? input.invite ?? "", {
				id: input.id,
				windowId: sender.windowId,
				confirmed: input.confirmed === true,
			});
		},
		"hudson:enrollment:cancel": (payload) =>
			Effect.sync(() => {
				requests.cancel(idOf(payload));
				return undefined;
			}),
		"hudson:enrollment:clear": () => Effect.as(custody.clear, undefined),
		"hudson:control-plane:check": (payload) => {
			const input = payload as { readonly id: string; readonly origin: string };
			const signal = requests.begin(input.id, undefined);
			return ControlPlaneDiscovery.use((discovery) => discovery.check(input.origin)).pipe(
				Effect.provide(
					Layer.provide(
						ControlPlaneDiscoveryLive,
						Layer.succeed(ControlPlaneFetchPort, {
							fetch: (url, init) =>
								fetch(url, {
									...init,
									signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
								}),
						}),
					),
				),
				Effect.map((version) => ({
					origin: new URL(input.origin).origin,
					reachable: true,
					status: 200,
					version,
				})),
				Effect.catchIf(
					(error) => error.code === "http_error",
					(error) =>
						Effect.succeed({
							origin: new URL(input.origin).origin,
							reachable: false,
							status: error.status ?? 0,
						}),
				),
				Effect.mapError((error) =>
					makePlatformError("unavailable", error.message, {
						channel: "hudson:control-plane:check",
					}),
				),
				Effect.ensuring(Effect.sync(() => requests.end(input.id))),
			);
		},
		"hudson:control-plane:invite": (payload) => {
			const input = payload as { readonly origin: string; readonly invite: string };
			return Effect.try({
				try: () => {
					const parsed = parseHostInvitation(input.invite.trim());
					if (parsed.origin !== input.origin) throw new Error("origin");
					invites.set(parsed.origin, input.invite.trim());
					return undefined;
				},
				catch: () =>
					makePlatformError(
						"permission_denied",
						"The invitation does not belong to that control plane.",
						{
							channel: "hudson:control-plane:invite",
						},
					),
			});
		},
		"hudson:control-plane:connect": (payload, sender) => {
			const input = payload as { readonly id: string; readonly origin: string };
			const invite = invites.get(input.origin);
			if (invite === undefined)
				return fail(
					"hudson:control-plane:connect",
					"Paste the invitation from your account first.",
				);
			return Effect.tap(
				pair(invite, { id: input.id, windowId: sender.windowId, confirmed: true }),
				() => Effect.sync(() => invites.delete(input.origin)),
			);
		},
		"hudson:control-plane:recovery": (payload) => {
			const input = payload as { readonly id: string; readonly origin: string };
			return Effect.flatMap(enrolledOrigin, (host) =>
				host.controlOrigin !== input.origin
					? fail(
							"hudson:control-plane:recovery",
							"This host is enrolled with a different control plane.",
						)
					: Effect.fail(
							makePlatformError(
								"unsupported",
								"Recovery codes are set from the account owner's device, which holds the owner key.",
								{ channel: "hudson:control-plane:recovery" },
							),
						),
			);
		},
		"hudson:control-plane:deploy": () =>
			Effect.fail(
				makePlatformError(
					"unsupported",
					"Hudson enrols hosts with the hosted control plane; deploying a private control plane is not offered.",
					{ channel: "hudson:control-plane:deploy" },
				),
			),
		"hudson:control-plane:cancel": (payload) =>
			Effect.sync(() => {
				requests.cancel(idOf(payload));
				return undefined;
			}),
	};
}
