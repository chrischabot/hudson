import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { ownerBrokerCall } from "./broker-owner.ts";
import { ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";
import { decodeSspParams, readHostSettings } from "./settings.ts";

const BROWSER_PREFERRED = "capabilities.browser.preferred_owner_host";

const pick = (record: Readonly<Record<string, unknown>>, keys: readonly string[]) =>
	Object.fromEntries(
		keys.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]),
	);

const openInBrowser = (url: string) =>
	Effect.promise(async () => {
		const opener = process.platform === "darwin" ? "open" : Bun.which("xdg-open");
		if (!opener) return false;
		const child = Bun.spawn([opener, url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		return (await child.exited) === 0;
	});

export const makeToolsSettingsHandlers = (deps: SspDeps): SspHandlers => {
	const broker = (method: string, params: Record<string, unknown> = {}) =>
		ownerBrokerCall(deps, method, params);
	return {
		"secrets.list": ({ params }) =>
			Effect.gen(function* () {
				const decoded = yield* decodeSspParams("secrets.list", params);
				const { items } = yield* broker(
					"secrets.owner.metadata",
					pick(decoded, ["query", "category", "origin", "vault"]),
				);
				return { items };
			}),
		"secrets.providers.status": ({ params }) =>
			Effect.gen(function* () {
				yield* decodeSspParams("secrets.providers.status", params);
				const { providers, onePasswordMcp } = yield* broker("secrets.owner.providers");
				const mcp = asRecord(onePasswordMcp);
				if (typeof mcp.path !== "string") return { providers, onePasswordMcp: { detected: false } };
				const servers = JSON.stringify(
					yield* deps.store.getKv("host:tool_servers").pipe(Effect.mapError(mapStoreErr)),
				);
				return {
					providers,
					onePasswordMcp: {
						detected: true,
						path: mcp.path,
						enabled: servers?.includes(JSON.stringify(mcp.path)) === true,
					},
				};
			}),
		"secrets.1password.configure": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const decoded = yield* decodeSspParams("secrets.1password.configure", params);
				if (decoded.serviceAccountToken !== undefined && decoded.clearServiceAccountToken === true)
					return yield* new HostCallError({
						code: "invalid",
						message:
							"Send either a new service account token or clearServiceAccountToken, not both.",
					});
				const result = yield* broker(
					"secrets.owner.configure",
					pick(decoded, [
						"desktopEnabled",
						"desktopAccount",
						"serviceAccountToken",
						"clearServiceAccountToken",
						"allowedVaults",
					]),
				);
				return { configured: result.configured, providers: result.providers };
			}),
		),
		"secrets.1password.refresh": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const decoded = yield* decodeSspParams("secrets.1password.refresh", params);
				return yield* broker("secrets.owner.refresh", pick(decoded, ["force"]));
			}),
		),
		"browser.pair.begin": ownerOnly(({ params, reqId }) =>
			Effect.gen(function* () {
				const decoded = yield* decodeSspParams("browser.pair.begin", params);
				const minted = yield* broker("browser.owner.pair.begin", { receipt: reqId.slice(0, 128) });
				const storeUrl =
					typeof minted.storeId === "string"
						? `https://chromewebstore.google.com/detail/${minted.storeId}`
						: undefined;
				return {
					code: minted.code,
					display: minted.display,
					expiresAt: minted.expiresAt,
					ttlMs: minted.ttlMs,
					...(typeof minted.port === "number" ? { port: minted.port } : {}),
					...(storeUrl ? { storeUrl } : {}),
					extensionIds: minted.extensionIds,
					...(decoded.open === true
						? { opened: storeUrl ? yield* openInBrowser(storeUrl) : false }
						: {}),
				};
			}),
		),
		"browser.pair.list": ({ params }) =>
			Effect.gen(function* () {
				yield* decodeSspParams("browser.pair.list", params);
				const listed = yield* broker("browser.owner.pair.list");
				const { settings } = yield* readHostSettings(deps.store);
				const preferred = settings[BROWSER_PREFERRED];
				return {
					...listed,
					preferredOwnerHost: typeof preferred === "string" ? preferred : null,
				};
			}),
		"browser.pair.revoke": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const decoded = yield* decodeSspParams("browser.pair.revoke", params);
				const { revoked, dropped } = yield* broker("browser.owner.pair.revoke", {
					key: decoded.key,
				});
				return { revoked, dropped };
			}),
		),
		"browser.input": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				yield* decodeSspParams("browser.input", params);
				return yield* new HostCallError({
					code: "unavailable",
					message:
						"This host's browser engine has no owner input channel into live tabs, so take over the tab in Chrome itself.",
				});
			}),
		),
	};
};
