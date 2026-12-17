import { closeSync, constants, fstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { type EffectBinding, executiveEffectDigest } from "@hudson/protocol/executive-effects";
import { openPrivateFileSync } from "@hudson/store/fs";
import * as Schema from "effect/Schema";

const Destination = Schema.Struct({
	operation: Schema.Literals(["spend", "send_message", "disclose"]),
	recipient: Schema.NonEmptyString,
	socket: Schema.NonEmptyString,
});
function readObject(root: string, path: string, max: number) {
	const fd = openPrivateFileSync(path, constants.O_RDONLY, root);
	try {
		if (fstatSync(fd).size > max) throw new Error("The approved delivery exceeds its size limit.");
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
}

export function deliverExecutiveEffect(
	home: string,
	binding: EffectBinding,
	authorize: () => void,
	remainingMs: number,
) {
	const { action } = binding;
	if (action.op !== "spend" && action.op !== "send_message" && action.op !== "disclose")
		throw new Error("Unsupported connector action.");
	const routes = Schema.decodeUnknownSync(Schema.Array(Destination))(
		JSON.parse(readObject(home, join(home, "effect-destinations.json"), 65536).toString()),
	);
	const matches = routes.filter(
		(r) => r.operation === action.op && r.recipient === action.recipient,
	);
	const route = matches.length === 1 ? matches[0] : undefined;
	if (!route || !isAbsolute(route.socket))
		throw new Error("No unique broker route for this recipient.");
	const hash =
		action.op === "spend"
			? action.orderDigest
			: action.op === "send_message"
				? action.bodyDigest
				: action.payloadDigest;
	if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error("Missing approved payload digest.");
	const blobRoot = join(home, "blobs");
	const payload = readObject(blobRoot, join(blobRoot, hash.slice(0, 2), hash), 1048576);
	if (sha256Hex(payload) !== hash) throw new Error("The approved delivery payload changed.");
	const content = new TextDecoder("utf-8", { fatal: true }).decode(payload);
	if (action.op === "disclose") {
		const fields = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
			JSON.parse(content),
		);
		if (canonicalJson(Object.keys(fields).sort()) !== canonicalJson([...action.fields].sort()))
			throw new Error("The disclosure fields differ from the approved terms.");
	}
	const digest = executiveEffectDigest(binding);
	const body = canonicalJson({
		action,
		payload: content,
		scope: binding.scope,
		effectKey: binding.key,
		bindingDigest: digest,
	});
	authorize();
	return fetch(`http://localhost/effects/${action.op}`, {
		method: "POST",
		unix: route.socket,
		redirect: "error",
		signal: AbortSignal.timeout(Math.max(1, Math.min(remainingMs, 10000))),
		headers: {
			"content-type": "application/json",
			"idempotency-key": sha256Hex(canonicalJson([binding.scope, binding.key])),
		},
		body,
	})
		.then(async (response) => {
			try {
				if (!response.ok || response.headers.get("x-hudson-binding") !== digest)
					throw new Error("The destination did not confirm this delivery.");
				const receipt = response.headers.get("x-hudson-receipt");
				if (!receipt || !/^[a-zA-Z0-9._-]{1,128}$/u.test(receipt))
					throw new Error("Missing destination receipt.");
				return { state: "committed", result: { receipt, bindingDigest: digest } };
			} finally {
				await response.body?.cancel();
			}
		})
		.catch(() => ({ state: "unknown", result: { reason: "destination_unconfirmed" } }));
}
