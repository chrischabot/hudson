import { readUplinkConfig } from "@hudson/host/enrollment";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import { ensureHostLayoutSync } from "@hudson/host/layout";
import { makeEdgeSession } from "@hudson/host/uplink";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import * as Effect from "effect/Effect";
import {
	readStdinBytes,
	stripFlags,
	type VerbHandler,
	writeErrLine,
	writeOutLine,
} from "./support.ts";

const ALLOWED: readonly (readonly [string, RegExp])[] = [
	["GET", /^\/v1\/version$/u],
	["POST", /^\/v1\/pairings$/u],
	["GET", /^\/v1\/pairings\/[A-Za-z0-9_-]{1,64}$/u],
	["POST", /^\/v1\/pairings\/[A-Za-z0-9_-]{1,64}\/(?:commit|reveal|confirm|welcome|cancel)$/u],
	["POST", /^\/v1\/device-codes\/(?:enable|disable)$/u],
	["GET", /^\/v1\/device-codes\/[A-Za-z0-9_-]{1,64}\/inspect$/u],
	["POST", /^\/v1\/device-codes\/[A-Za-z0-9_-]{1,64}\/(?:confirm|approve)$/u],
	["GET", /^\/v1\/keeper\/[A-Za-z0-9_/-]{1,200}$/u],
	["POST", /^\/v1\/keeper\/[A-Za-z0-9_/-]{1,200}$/u],
];

export const hubRequest: VerbHandler = async (verb) => {
	const [method, path, ...extra] = stripFlags(verb.args, new Set(), new Set(["--json"]));
	if (!method || !path || extra.length > 0) {
		writeErrLine(verb.io, "Usage: hudson hub request <GET|POST> <path> < body.json");
		return processExitCodes.usage;
	}
	if (!ALLOWED.some(([allowedMethod, pattern]) => allowedMethod === method && pattern.test(path))) {
		writeErrLine(
			verb.io,
			`The control plane request ${method} ${path} is not allowed from this host.`,
		);
		return processExitCodes.usage;
	}
	const { layout } = ensureHostLayoutSync(verb.home);
	const config = readUplinkConfig(layout);
	if (!config) {
		writeErrLine(verb.io, "This host is not enrolled in an account.");
		return processExitCodes.failed;
	}
	const text = new TextDecoder().decode(await readStdinBytes(verb.io.stdin)).trim();
	const body = text.length > 0 ? (JSON.parse(text) as unknown) : null;
	const identity = await Effect.runPromise(loadOrCreateHostIdentity(layout));
	const session = makeEdgeSession({
		controlOrigin: config.controlOrigin,
		accountId: config.accountId,
		principalId: config.hostPrincipalId,
		dpopPublicKey: identity.signingPublicJwk,
		dpopSigner: identity.signingPrivateKey,
		...(config.jurisdiction !== undefined ? { jurisdiction: config.jurisdiction } : {}),
	});
	try {
		const response = await Effect.runPromise(
			session.authorizedFetch({
				method: method as "GET" | "POST",
				path,
				query: { account: config.accountId },
				...(method === "POST" && body !== null ? { body } : {}),
			}),
			{ signal: verb.signal },
		);
		const result = (await response.text()) || "null";
		if (!response.ok) {
			writeErrLine(
				verb.io,
				`The control plane refused ${method} ${path} (${response.status}): ${result}`,
			);
			return processExitCodes.failed;
		}
		writeOutLine(verb.io, JSON.stringify({ status: response.status, body: JSON.parse(result) }));
		return processExitCodes.clean;
	} catch (error) {
		writeErrLine(verb.io, error instanceof Error ? error.message : String(error));
		return processExitCodes.serviceUnavailable;
	}
};
