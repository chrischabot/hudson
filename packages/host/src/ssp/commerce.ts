import { base64UrlEncode } from "@hudson/protocol/crypto";
import { DirectoryProfile } from "@hudson/protocol/shapes";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { HostStoreWorkerService } from "../store.ts";
import { ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";
import { decodeSspParams, readHostSettings } from "./settings.ts";

const MAX_SIGNATURE_BASE_BYTES = 64 * 1024;
const SIGNATURE_TAGS_KEY = "commerce.signatureTags";
const PROFILE_URL_KEY = "commerce.profileUrl";
const DIRECTORY_URL_KEY = "commerce.directoryUrl";
const TAG_VALUE_RE = /^[a-zA-Z0-9_.-]{1,64}$/u;
const HTTP_FIELD_NAME_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+$/u;
const PARAM_KEY_RE = /^[a-z_*][a-z0-9_.*-]*$/u;
const NON_NEG_INT_RE = /^(?:0|[1-9]\d*)$/u;
const ALLOWED_DERIVED_COMPONENTS = new Set([
	"@method",
	"@target-uri",
	"@authority",
	"@scheme",
	"@request-target",
	"@path",
	"@query",
	"@query-param",
	"@status",
]);
const ALLOWED_COMPONENT_PARAMS = new Set(["sf", "key", "bs", "req", "tr", "name"]);
const ALLOWED_SIGNATURE_PARAMS = new Set(["created", "expires", "nonce", "alg", "keyid", "tag"]);
const ALLOWED_SIGNATURE_ALGS = new Set(["es256", "ecdsa-p256-sha256"]);

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const decodeDirectoryProfile = Schema.decodeUnknownSync(DirectoryProfile);
const decodeHandoffResult = Schema.decodeUnknownSync(
	sspMethodTable["commerce.handoff.get"].result as Schema.Decoder<
		{ readonly continueUrl: string },
		never
	>,
);

const invalidSignatureBase = (message: string): HostCallError =>
	new HostCallError({ code: "invalid", message });

const hasOnlyAllowedTextChars = (text: string): boolean => {
	if (text.includes("\uFEFF")) return false;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a)) {
			return false;
		}
	}
	return true;
};

const parseRfc8941String = (
	input: string,
	start: number,
): { readonly value: string; readonly nextIndex: number } | undefined => {
	if (input[start] !== '"') return undefined;
	let out = "";
	let idx = start + 1;
	while (idx < input.length) {
		const ch = input[idx];
		if (ch === undefined) return undefined;
		if (ch === '"') {
			return { value: out, nextIndex: idx + 1 };
		}
		if (ch === "\\") {
			const next = input[idx + 1];
			if (next !== "\\" && next !== '"') return undefined;
			out += next;
			idx += 2;
			continue;
		}
		const code = ch.charCodeAt(0);
		if (code < 0x20 || code > 0x7e) return undefined;
		out += ch;
		idx += 1;
	}
	return undefined;
};

const parseComponentIdentifier = (
	input: string,
	start: number,
):
	| {
			readonly serialized: string;
			readonly name: string;
			readonly params: ReadonlyMap<string, string | true>;
			readonly nextIndex: number;
	  }
	| undefined => {
	if (input[start] !== '"') return undefined;
	const closeQuote = input.indexOf('"', start + 1);
	if (closeQuote === -1) return undefined;
	const name = input.slice(start + 1, closeQuote);
	if (name.startsWith("@")) {
		if (!ALLOWED_DERIVED_COMPONENTS.has(name)) return undefined;
	} else if (!HTTP_FIELD_NAME_RE.test(name)) {
		return undefined;
	}

	const params = new Map<string, string | true>();
	let idx = closeQuote + 1;
	while (input[idx] === ";") {
		idx += 1;
		let keyEnd = idx;
		while (
			keyEnd < input.length &&
			input[keyEnd] !== "=" &&
			input[keyEnd] !== ";" &&
			input[keyEnd] !== ":" &&
			input[keyEnd] !== " " &&
			input[keyEnd] !== ")"
		) {
			keyEnd += 1;
		}
		const key = input.slice(idx, keyEnd);
		if (!PARAM_KEY_RE.test(key) || !ALLOWED_COMPONENT_PARAMS.has(key) || params.has(key)) {
			return undefined;
		}
		idx = keyEnd;
		if (input[idx] === "=") {
			idx += 1;
			if (key !== "key" && key !== "name") return undefined;
			const parsedStr = parseRfc8941String(input, idx);
			if (!parsedStr) return undefined;
			params.set(key, parsedStr.value);
			idx = parsedStr.nextIndex;
		} else {
			if (key === "key" || key === "name") return undefined;
			params.set(key, true);
		}
	}

	return {
		serialized: input.slice(start, idx),
		name,
		params,
		nextIndex: idx,
	};
};

const validateRfc9421SignatureBase = (
	text: string,
	expectedKeyId: string,
): HostCallError | undefined => {
	if (!hasOnlyAllowedTextChars(text)) {
		return invalidSignatureBase(
			"commerce.identity.sign body contains disallowed BOM or control characters",
		);
	}
	const lines = text.split("\n");
	if (lines.length < 2 || lines.some((line) => line.length === 0)) {
		return invalidSignatureBase(
			"commerce.identity.sign body must be a valid RFC 9421 signature base with at least one component line and @signature-params",
		);
	}

	const coveredComponents: string[] = [];
	const seenComponents = new Set<string>();
	for (let i = 0; i < lines.length - 1; i += 1) {
		const line = lines[i];
		if (line === undefined) return invalidSignatureBase("Invalid signature base line");
		const parsed = parseComponentIdentifier(line, 0);
		if (!parsed || line.slice(parsed.nextIndex, parsed.nextIndex + 2) !== ": ") {
			return invalidSignatureBase(`Invalid RFC 9421 component line at index ${i}`);
		}
		if (parsed.name === "@query-param" && typeof parsed.params.get("name") !== "string") {
			return invalidSignatureBase("@query-param component requires a string name parameter");
		}
		if (seenComponents.has(parsed.serialized)) {
			return invalidSignatureBase(`Duplicate RFC 9421 covered component ${parsed.serialized}`);
		}
		seenComponents.add(parsed.serialized);
		coveredComponents.push(parsed.serialized);
	}

	const paramsLine = lines[lines.length - 1];
	const paramsPrefix = '"@signature-params": (';
	if (paramsLine === undefined || !paramsLine.startsWith(paramsPrefix)) {
		return invalidSignatureBase(
			'commerce.identity.sign final line must begin with "@signature-params": (',
		);
	}

	let pos = paramsPrefix.length;
	const innerList: string[] = [];
	while (pos < paramsLine.length && paramsLine[pos] !== ")") {
		if (innerList.length > 0) {
			if (paramsLine[pos] !== " ") {
				return invalidSignatureBase("Malformed @signature-params component list delimiter");
			}
			pos += 1;
			if (pos >= paramsLine.length || paramsLine[pos] === ")" || paramsLine[pos] === " ") {
				return invalidSignatureBase("Malformed @signature-params component list spacing");
			}
		}
		const item = parseComponentIdentifier(paramsLine, pos);
		if (!item) {
			return invalidSignatureBase("Malformed component identifier in @signature-params");
		}
		if (item.name === "@query-param" && typeof item.params.get("name") !== "string") {
			return invalidSignatureBase("@query-param component requires a string name parameter");
		}
		innerList.push(item.serialized);
		pos = item.nextIndex;
	}
	if (paramsLine[pos] !== ")") {
		return invalidSignatureBase("Unclosed component list in @signature-params");
	}
	pos += 1;

	if (
		innerList.length !== coveredComponents.length ||
		innerList.some((item, index) => item !== coveredComponents[index])
	) {
		return invalidSignatureBase(
			"@signature-params covered components do not match signature base lines in order",
		);
	}

	if (pos >= paramsLine.length || paramsLine[pos] !== ";") {
		return invalidSignatureBase("@signature-params requires created and keyid parameters");
	}

	const sigParams = new Map<string, string | number>();
	while (pos < paramsLine.length) {
		if (paramsLine[pos] !== ";") {
			return invalidSignatureBase("Malformed @signature-params parameter separator");
		}
		pos += 1;
		if (pos >= paramsLine.length) {
			return invalidSignatureBase("Trailing semicolon in @signature-params");
		}
		const eqIdx = paramsLine.indexOf("=", pos);
		if (eqIdx === -1) {
			return invalidSignatureBase("Signature parameter missing value in @signature-params");
		}
		const key = paramsLine.slice(pos, eqIdx);
		if (!ALLOWED_SIGNATURE_PARAMS.has(key) || sigParams.has(key)) {
			return invalidSignatureBase(`Invalid or duplicate signature parameter "${key}"`);
		}
		pos = eqIdx + 1;
		if (key === "created" || key === "expires") {
			const nextSemi = paramsLine.indexOf(";", pos);
			const rawNum = nextSemi === -1 ? paramsLine.slice(pos) : paramsLine.slice(pos, nextSemi);
			if (!NON_NEG_INT_RE.test(rawNum)) {
				return invalidSignatureBase(`Signature parameter ${key} must be a non-negative integer`);
			}
			const num = Number(rawNum);
			if (!Number.isSafeInteger(num)) {
				return invalidSignatureBase(`Signature parameter ${key} exceeds safe integer range`);
			}
			sigParams.set(key, num);
			pos = nextSemi === -1 ? paramsLine.length : nextSemi;
		} else {
			const parsedStr = parseRfc8941String(paramsLine, pos);
			if (!parsedStr) {
				return invalidSignatureBase(`Signature parameter ${key} must be a valid quoted string`);
			}
			sigParams.set(key, parsedStr.value);
			pos = parsedStr.nextIndex;
		}
	}

	const created = sigParams.get("created");
	if (typeof created !== "number") {
		return invalidSignatureBase("@signature-params requires created parameter");
	}
	const expires = sigParams.get("expires");
	if (typeof expires === "number" && expires < created) {
		return invalidSignatureBase("@signature-params expires must be >= created");
	}
	const keyid = sigParams.get("keyid");
	if (keyid !== expectedKeyId) {
		return invalidSignatureBase("@signature-params keyid must match host commerce keyId");
	}
	const alg = sigParams.get("alg");
	if (typeof alg === "string" && !ALLOWED_SIGNATURE_ALGS.has(alg)) {
		return invalidSignatureBase(`Unsupported RFC 9421 signature algorithm "${alg}"`);
	}
	return undefined;
};

const parseHttpsOrigin = (value: string): string | undefined => {
	const parsed = URL.parse(value);
	if (parsed === null || parsed.protocol !== "https:") return undefined;
	return parsed.origin;
};

const extractSignatureTags = (raw: unknown): Readonly<Record<string, string>> | undefined => {
	const record = asRecord(raw);
	const out: Record<string, string> = {};
	let count = 0;
	for (const [origin, tag] of Object.entries(record)) {
		const parsedOrigin = parseHttpsOrigin(origin);
		if (parsedOrigin === origin && typeof tag === "string" && TAG_VALUE_RE.test(tag)) {
			out[origin] = tag;
			count += 1;
		}
	}
	return count > 0 ? out : undefined;
};

export const commerceHandoffKvKey = (threadId: string, handoffId: string): string =>
	`commerce_handoff:${threadId}:${handoffId}`;

export const validateContinueUrl = (value: unknown): Effect.Effect<string, HostCallError> =>
	Effect.try({
		try: () => decodeHandoffResult({ continueUrl: value }).continueUrl,
		catch: () =>
			new HostCallError({
				code: "invalid",
				message: "Commerce handoff continueUrl must be an HTTPS URL without credentials",
			}),
	});

export const readCommerceDirectoryProfile = (
	store: HostStoreWorkerService,
	identity: HostIdentityRecord,
	controlOrigin?: string,
): Effect.Effect<typeof DirectoryProfile.Type, HostCallError> =>
	Effect.gen(function* () {
		const { settings } = yield* readHostSettings(store);
		const origin =
			(typeof controlOrigin === "string" ? parseHttpsOrigin(controlOrigin) : undefined) ??
			"https://directory.hudson.local";
		const configuredProfile =
			typeof settings[PROFILE_URL_KEY] === "string" &&
			parseHttpsOrigin(settings[PROFILE_URL_KEY]) !== undefined
				? settings[PROFILE_URL_KEY]
				: `${origin}/agents/${identity.hostId}`;
		const configuredDirectory =
			typeof settings[DIRECTORY_URL_KEY] === "string" &&
			parseHttpsOrigin(settings[DIRECTORY_URL_KEY]) !== undefined
				? settings[DIRECTORY_URL_KEY]
				: `${origin}/jwks/${identity.commerceSigningKeyThumbprint}`;
		const tags = extractSignatureTags(settings[SIGNATURE_TAGS_KEY]);
		const candidate = {
			profileUrl: configuredProfile,
			directoryUrl: configuredDirectory,
			keyId: identity.commerceSigningKeyThumbprint,
			...(tags !== undefined ? { tags } : {}),
		};
		return yield* Effect.try({
			try: () => decodeDirectoryProfile(candidate),
			catch: (error) =>
				new HostCallError({
					code: "unavailable",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
	});

export const signCommerceMessageBase = (
	identity: HostIdentityRecord,
	body: Uint8Array<ArrayBuffer> | undefined,
): Effect.Effect<{ readonly signature: string }, HostCallError> =>
	Effect.gen(function* () {
		if (!body || body.byteLength === 0) {
			return yield* new HostCallError({
				code: "invalid",
				message: "commerce.identity.sign requires a non-empty UTF-8 signature base body",
			});
		}
		if (body.byteLength > MAX_SIGNATURE_BASE_BYTES) {
			return yield* new HostCallError({
				code: "invalid",
				message: `commerce.identity.sign body exceeds ${MAX_SIGNATURE_BASE_BYTES} bytes`,
			});
		}
		const text = yield* Effect.try({
			try: () => utf8Decoder.decode(body),
			catch: () =>
				new HostCallError({
					code: "invalid",
					message: "commerce.identity.sign body must be valid UTF-8",
				}),
		});
		const validationErr = validateRfc9421SignatureBase(text, identity.commerceSigningKeyThumbprint);
		if (validationErr) {
			return yield* validationErr;
		}
		// invariant(SEC-CORE-01): commerce HTTP message signatures use the dedicated P-256 commerce keypair separate from host identity and strict RFC 9421 §2.5 signature-base syntax
		const signature = base64UrlEncode(identity.signCommerceEs256(body));
		return { signature };
	});

export const makeCommerceHandlers = (deps: SspDeps): SspHandlers => ({
	"commerce.handoff.get": ({ params }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeSspParams("commerce.handoff.get", params)) as {
				readonly threadId: string;
				readonly handoffId: string;
			};
			const raw = yield* deps.store
				.getKv(commerceHandoffKvKey(decoded.threadId, decoded.handoffId))
				.pipe(Effect.mapError(mapStoreErr));
			if (raw === undefined) {
				return yield* new HostCallError({
					code: "not_found",
					message: `Commerce handoff ${decoded.handoffId} not found for thread ${decoded.threadId}`,
				});
			}
			const stored = asRecord(raw);
			const continueUrl = yield* validateContinueUrl(stored.continueUrl);
			return { continueUrl };
		}),
	"commerce.identity.get": ({ params }) =>
		Effect.gen(function* () {
			yield* decodeSspParams("commerce.identity.get", params);
			return yield* readCommerceDirectoryProfile(
				deps.store,
				deps.identity,
				deps.options.edgeUplink?.controlOrigin,
			);
		}),
	"commerce.identity.sign": ownerOnly(({ req, params }) =>
		Effect.gen(function* () {
			yield* decodeSspParams("commerce.identity.sign", params);
			return yield* signCommerceMessageBase(deps.identity, req.body);
		}),
	),
});
