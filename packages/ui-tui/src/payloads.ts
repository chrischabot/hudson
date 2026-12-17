import { sha256Hex } from "@hudson/protocol/canonical";
import { type SspMethodName, sspMethodTable } from "@hudson/protocol/ssp";
import { CROCKFORD_ULID } from "@hudson/shared/identity";
import * as Schema from "effect/Schema";

const BASE32_LOWER_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function hashToAlphabet(seed: string, alphabet: string, length: number): string {
	const hex = sha256Hex(seed);
	let out = "";
	for (let i = 0; i < length; i += 1) {
		const byteHex = hex.slice((i * 2) % hex.length, ((i * 2) % hex.length) + 2);
		const val = Number.parseInt(byteHex, 16);
		out += alphabet[val % alphabet.length] ?? alphabet[0] ?? "0";
	}
	return out;
}

function normalizeSspUlidId(prefix: "thr_" | "int_", raw: string): string {
	const pattern = new RegExp(`^${prefix}[0-7][0-9A-HJKMNP-TV-Z]{25}$`, "u");
	if (pattern.test(raw)) return raw;
	return `${prefix}0${hashToAlphabet(`hudson/id/${prefix}:${raw}`, CROCKFORD_ULID, 25)}`;
}

function normalizeSspDigestId(prefix: "host_" | "prof_", raw: string): string {
	const pattern = new RegExp(`^${prefix}[a-z2-7]{26}$`, "u");
	if (pattern.test(raw)) return raw;
	return `${prefix}${hashToAlphabet(`hudson/id/${prefix}:${raw}`, BASE32_LOWER_ALPHABET, 26)}`;
}

function decodeStrictSspParams<M extends SspMethodName>(
	method: M,
	params: unknown,
): Readonly<Record<string, unknown>> {
	const contract = sspMethodTable[method];
	return Schema.decodeUnknownSync(contract.params as Schema.Decoder<unknown, never>)(
		params,
	) as Readonly<Record<string, unknown>>;
}

export type TuiComposerWhenBusy = "steer" | "followUp";

export function buildStrictTuiThreadSubmitPayload(input: {
	readonly threadId: string;
	readonly text: string;
	readonly whenBusy?: TuiComposerWhenBusy | undefined;
}): Readonly<Record<string, unknown>> {
	return decodeStrictSspParams("thread.submit", {
		thread: normalizeSspUlidId("thr_", input.threadId),
		content: [{ type: "text", text: input.text }],
		attachments: [],
		whenBusy: input.whenBusy ?? "followUp",
	});
}

export function buildStrictTuiThreadCreatePayload(input: {
	readonly title?: string | undefined;
	readonly inferenceProfileId?: string | undefined;
}): Readonly<Record<string, unknown>> {
	return decodeStrictSspParams("thread.create", {
		kind: "direct",
		...(input.inferenceProfileId !== undefined
			? { inferenceProfileId: normalizeSspDigestId("prof_", input.inferenceProfileId) }
			: {}),
		...(input.title !== undefined && input.title.length > 0 ? { title: input.title } : {}),
	});
}
