import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { brokerPreEffectFault } from "../errors.ts";
import { normalizeOrigin } from "../secrets.ts";
import { type BrowserEngineService, type BrowserEngineState, textDecoder } from "./types.ts";

export function makeSecretsFillOps(
	state: BrowserEngineState,
	deps: { readonly requireOwnedTab: BrowserEngineService["requireOwnedTab"] },
) {
	const { sidecar, secrets, redact } = state;

	const resolveAndFill: BrowserEngineService["resolveAndFill"] = (params) =>
		Effect.gen(function* () {
			const tab = yield* deps.requireOwnedTab(params.threadId, params.tab ?? params.session);
			if (tab.userControl)
				return yield* Effect.fail(
					brokerPreEffectFault("conflict", { reason: "owner_has_control" }),
				);
			// invariant(03-host-broker §178): always verify live tab/frame origin from driver and fail closed if unavailable
			if (!sidecar.getTabOrigin) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ reason: "live_origin_unverified" },
						"Live tab origin verification is unavailable; private fill refused",
					),
				);
			}
			const liveOriginRes = yield* Effect.result(sidecar.getTabOrigin(tab.tabId, params.kind));
			const liveOriginInfo = liveOriginRes._tag === "Success" ? liveOriginRes.success : undefined;
			if (!liveOriginInfo || (!liveOriginInfo.pageUrl && !liveOriginInfo.frameOrigin)) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ reason: "live_origin_unverified" },
						"Could not verify live tab origin from browser driver; private fill refused",
					),
				);
			}
			const actualPageUrl = liveOriginInfo.pageUrl ?? liveOriginInfo.frameOrigin ?? "";
			const actualPageOrigin = normalizeOrigin(actualPageUrl);
			const actualFrameRaw = liveOriginInfo.frameOrigin ?? actualPageUrl;
			const actualFrameOrigin = normalizeOrigin(actualFrameRaw);

			if (!actualPageOrigin || !actualFrameOrigin) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ reason: "origin_mismatch", actualUrl: actualPageUrl },
						"Active tab does not have a valid http(s) origin for private fill",
					),
				);
			}

			if (params.expectedOrigin !== undefined) {
				const claimedOrigin = normalizeOrigin(params.expectedOrigin);
				if (
					!claimedOrigin ||
					(claimedOrigin !== actualPageOrigin && claimedOrigin !== actualFrameOrigin)
				) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"denied",
							{
								reason: "origin_mismatch",
								expectedOrigin: params.expectedOrigin,
								actualOrigin: actualPageOrigin,
								actualFrameOrigin,
							},
							`Private fill origin mismatch: page is at ${actualPageOrigin}, not ${params.expectedOrigin}`,
						),
					);
				}
			}

			const targetOrigin = actualFrameOrigin;

			let handle = params.handle;
			if (!handle) {
				const category =
					params.kind === "card"
						? "credit_card"
						: params.kind === "identity"
							? "identity"
							: "login";
				const matches = yield* secrets
					.listMetadata({ origin: targetOrigin, category, threadId: params.threadId })
					.pipe(Effect.orElseSucceed(() => []));
				if (matches.length === 0) {
					return { result: { status: "no_item" as const, origin: targetOrigin } };
				}
				if (matches.length > 1) {
					return {
						result: {
							status: "ambiguous" as const,
							origin: targetOrigin,
							matches: [...matches],
						},
					};
				}
				handle = matches[0]?.handle;
			}
			if (!handle) {
				return { result: { status: "no_item" as const, origin: targetOrigin } };
			}

			if (params.kind === "login") {
				const fillRes = yield* secrets
					.withResolvedLogin(
						{ handle, threadId: params.threadId, expectedOrigin: targetOrigin },
						(login, meta) =>
							Effect.gen(function* () {
								const res = yield* sidecar.privateFill({
									tabId: tab.tabId,
									frameOrigin: targetOrigin,
									expectedOrigin: actualPageOrigin,
									kind: "login",
									fields: [
										{ role: "username", bytes: Redacted.value(login.username) },
										{ role: "password", bytes: Redacted.value(login.password) },
									],
								});
								return {
									status: "filled" as const,
									filled: res.filled,
									roles: [...res.roles],
									origin: res.origin,
									handle: meta.handle,
									hasTotp: login.hasTotp,
								};
							}),
					)
					.pipe(
						Effect.catch((err) => {
							if (err._tag === "BrokerFault") {
								return Effect.fail(err);
							}
							if (err.code === "origin_mismatch" || err.code === "permission_denied") {
								return Effect.fail(
									brokerPreEffectFault(
										"denied",
										{ reason: err.code, actualOrigin: targetOrigin },
										redact(err.message),
									),
								);
							}
							const status =
								err.code === "no_item" ||
								err.code === "vault_locked" ||
								err.code === "auth_denied" ||
								err.code === "rate_limited" ||
								err.code === "passkey_required"
									? err.code
									: ("auth_denied" as const);
							return Effect.succeed({
								status,
								detail: redact(err.message),
							});
						}),
					);
				return { result: fillRes };
			}

			if (params.kind === "totp") {
				const fillRes = yield* secrets
					.withResolvedSecret(
						{ handle, purpose: "totp", threadId: params.threadId, expectedOrigin: targetOrigin },
						(codeBytes, meta) =>
							Effect.gen(function* () {
								const res = yield* sidecar.privateFill({
									tabId: tab.tabId,
									frameOrigin: targetOrigin,
									expectedOrigin: actualPageOrigin,
									kind: "totp",
									fields: [{ role: "totp", bytes: Redacted.value(codeBytes) }],
								});
								return {
									status: "filled" as const,
									filled: res.filled,
									roles: [...res.roles],
									origin: res.origin,
									handle: meta.handle,
								};
							}),
					)
					.pipe(
						Effect.catch((err) => {
							if (err._tag === "BrokerFault") {
								return Effect.fail(err);
							}
							if (err.code === "origin_mismatch" || err.code === "permission_denied") {
								return Effect.fail(
									brokerPreEffectFault(
										"denied",
										{ reason: err.code, actualOrigin: targetOrigin },
										redact(err.message),
									),
								);
							}
							const status =
								err.code === "no_code" ||
								err.code === "expired" ||
								err.code === "no_item" ||
								err.code === "vault_locked" ||
								err.code === "auth_denied"
									? err.code
									: ("no_code" as const);
							return Effect.succeed({ status, detail: redact(err.message) });
						}),
					);
				return { result: fillRes };
			}

			if (params.kind === "card") {
				const fillRes = yield* secrets
					.withResolvedCard(
						{ handle, threadId: params.threadId, expectedOrigin: targetOrigin },
						(card, meta) =>
							Effect.gen(function* () {
								const res = yield* sidecar.privateFill({
									tabId: tab.tabId,
									frameOrigin: targetOrigin,
									expectedOrigin: actualPageOrigin,
									kind: "card",
									fields: [
										{ role: "card_number", bytes: Redacted.value(card.number) },
										{ role: "card_exp_month", bytes: Redacted.value(card.expMonth) },
										{ role: "card_exp_year", bytes: Redacted.value(card.expYear) },
										{ role: "card_cvc", bytes: Redacted.value(card.cvc) },
									],
								});
								return {
									status: "filled" as const,
									filled: res.filled,
									roles: [...res.roles],
									origin: res.origin,
									handle: meta.handle,
								};
							}),
					)
					.pipe(
						Effect.catch((err) => {
							if (err._tag === "BrokerFault") {
								return Effect.fail(err);
							}
							if (err.code === "origin_mismatch" || err.code === "permission_denied") {
								return Effect.fail(
									brokerPreEffectFault(
										"denied",
										{ reason: err.code, actualOrigin: targetOrigin },
										redact(err.message),
									),
								);
							}
							const status =
								err.code === "no_item" || err.code === "vault_locked" || err.code === "auth_denied"
									? err.code
									: ("auth_denied" as const);
							return Effect.succeed({ status, detail: redact(err.message) });
						}),
					);
				return { result: fillRes };
			}

			return { result: { status: "no_item" as const, origin: targetOrigin } };
		});

	const resolveForRemoteFill: BrowserEngineService["resolveForRemoteFill"] = (params) =>
		Effect.gen(function* () {
			const origin = normalizeOrigin(params.expectedOrigin);
			if (!origin) {
				return { result: { status: "origin_mismatch" as const } };
			}
			const handle = params.handle;
			if (!handle) {
				return { result: { status: "no_item" as const, origin } };
			}
			if (params.kind === "login") {
				const out = yield* secrets
					.withResolvedLogin(
						{ handle, threadId: params.threadId, expectedOrigin: origin },
						(login, meta) =>
							Effect.succeed({
								status: "resolved" as const,
								origin,
								handle: meta.handle,
								hasTotp: login.hasTotp,
								fields: [
									{ role: "username", value: textDecoder.decode(Redacted.value(login.username)) },
									{ role: "password", value: textDecoder.decode(Redacted.value(login.password)) },
								],
							}),
					)
					.pipe(
						Effect.catch((err) => {
							if (err.code === "permission_denied") {
								return Effect.fail(
									brokerPreEffectFault("denied", { reason: err.code }, redact(err.message)),
								);
							}
							return Effect.succeed({
								status:
									err.code === "origin_mismatch" ||
									err.code === "no_item" ||
									err.code === "vault_locked" ||
									err.code === "auth_denied"
										? err.code
										: ("auth_denied" as const),
								detail: redact(err.message),
							});
						}),
					);
				return { result: out };
			}
			if (params.kind === "totp") {
				const out = yield* secrets
					.withResolvedSecret(
						{ handle, purpose: "totp", threadId: params.threadId, expectedOrigin: origin },
						(codeBytes, meta) =>
							Effect.succeed({
								status: "resolved" as const,
								origin,
								handle: meta.handle,
								fields: [{ role: "totp", value: textDecoder.decode(Redacted.value(codeBytes)) }],
							}),
					)
					.pipe(
						Effect.catch((err) => {
							if (err.code === "permission_denied") {
								return Effect.fail(
									brokerPreEffectFault("denied", { reason: err.code }, redact(err.message)),
								);
							}
							return Effect.succeed({
								status:
									err.code === "origin_mismatch" ||
									err.code === "no_code" ||
									err.code === "expired" ||
									err.code === "no_item" ||
									err.code === "vault_locked" ||
									err.code === "auth_denied"
										? err.code
										: ("no_code" as const),
								detail: redact(err.message),
							});
						}),
					);
				return { result: out };
			}
			return { result: { status: "no_item" as const, origin } };
		});

	const login: BrowserEngineService["login"] = (params) =>
		resolveAndFill({
			threadId: params.threadId,
			callId: params.callId,
			kind: "login",
			...(params.session !== undefined ? { session: params.session } : {}),
			...(params.target !== undefined ? { target: params.target } : {}),
			...(params.tab !== undefined ? { tab: params.tab } : {}),
			...(params.origin !== undefined
				? { expectedOrigin: params.origin }
				: params.site !== undefined
					? { expectedOrigin: params.site }
					: {}),
			...(params.handle !== undefined ? { handle: params.handle } : {}),
		}).pipe(
			Effect.map(({ result }) => ({
				result: {
					status:
						result.status === "filled" ||
						result.status === "ambiguous" ||
						result.status === "passkey_required" ||
						result.status === "no_item" ||
						result.status === "vault_locked" ||
						result.status === "auth_denied" ||
						result.status === "rate_limited"
							? result.status
							: ("auth_denied" as const),
					...(result.status === "filled" ? { filled: 1 as const } : {}),
					...(result.origin !== undefined ? { origin: result.origin } : {}),
					...(result.handle !== undefined ? { handle: result.handle } : {}),
					...(result.hasTotp !== undefined ? { hasTotp: result.hasTotp } : {}),
					...(result.matches !== undefined ? { matches: result.matches } : {}),
					...(result.detail !== undefined ? { detail: result.detail } : {}),
				},
			})),
		);

	const code: BrowserEngineService["code"] = (params) =>
		resolveAndFill({
			threadId: params.threadId,
			callId: params.callId,
			kind: "totp",
			...(params.session !== undefined ? { session: params.session } : {}),
			...(params.target !== undefined ? { target: params.target } : {}),
			...(params.tab !== undefined ? { tab: params.tab } : {}),
			...(params.origin !== undefined
				? { expectedOrigin: params.origin }
				: params.site !== undefined
					? { expectedOrigin: params.site }
					: {}),
			...(params.handle !== undefined ? { handle: params.handle } : {}),
		}).pipe(
			Effect.map(({ result }) => ({
				result: {
					status:
						result.status === "filled" ||
						result.status === "ambiguous" ||
						result.status === "no_code" ||
						result.status === "expired" ||
						result.status === "no_item" ||
						result.status === "vault_locked" ||
						result.status === "auth_denied" ||
						result.status === "rate_limited"
							? result.status
							: ("no_code" as const),
					...(result.status === "filled" ? { filled: 1 as const } : {}),
					...(result.origin !== undefined ? { origin: result.origin } : {}),
					...(result.handle !== undefined ? { handle: result.handle } : {}),
					...(result.matches !== undefined ? { matches: result.matches } : {}),
					...(result.detail !== undefined ? { detail: result.detail } : {}),
				},
			})),
		);

	return {
		resolveAndFill,
		resolveForRemoteFill,
		login,
		code,
	};
}
