import { hexEncode, sha256, toOwnedBytes } from "@hudson/protocol/crypto";
import { canParseUrl, utf8Encoder } from "./core.ts";
import { sliceCodeUnitsWellFormed } from "./helpers.ts";

const ipv4Pattern = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/gu;

const LOG_TEMPLATE_MAX_INPUT = 65_536;

function isEmailLocalChar(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 46 ||
		code === 33 ||
		code === 35 ||
		code === 36 ||
		code === 37 ||
		code === 38 ||
		code === 39 ||
		code === 42 ||
		code === 43 ||
		code === 47 ||
		code === 61 ||
		code === 63 ||
		code === 94 ||
		code === 96 ||
		code === 123 ||
		code === 124 ||
		code === 125 ||
		code === 126 ||
		code === 45
	);
}

function isEmailDomainChar(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 45
	);
}

function isWordOrColonChar(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 58
	);
}

function isIpv6BodyChar(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 70) ||
		(code >= 97 && code <= 102) ||
		code === 58 ||
		code === 46
	);
}

function isHexChar(code: number): boolean {
	return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isLineTerminator(code: number): boolean {
	return code === 10 || code === 13 || code === 8232 || code === 8233;
}

function replaceQuotedStringsLinear(input: string): string {
	if (!input.includes("\x22") && !input.includes("\x27")) return input;
	let out = "";
	let last = 0;
	let i = 0;
	let noMoreDouble = false;
	let noMoreSingle = false;
	while (i < input.length) {
		const code = input.charCodeAt(i);
		if ((code === 34 && !noMoreDouble) || (code === 39 && !noMoreSingle)) {
			let j = i + 1;
			let closed = false;
			let hitLineTerminatorEscape = false;
			while (j < input.length) {
				const cur = input.charCodeAt(j);
				if (cur === 92) {
					if (j + 1 >= input.length) {
						j = input.length;
						break;
					}
					const escaped = input.charCodeAt(j + 1);
					if (isLineTerminator(escaped)) {
						hitLineTerminatorEscape = true;
						break;
					}
					if (
						escaped >= 0xd800 &&
						escaped <= 0xdbff &&
						j + 2 < input.length &&
						input.charCodeAt(j + 2) >= 0xdc00 &&
						input.charCodeAt(j + 2) <= 0xdfff
					) {
						j += 3;
					} else {
						j += 2;
					}
					continue;
				}
				if (cur === code) {
					closed = true;
					j += 1;
					break;
				}
				j += 1;
			}
			if (closed) {
				out += `${input.slice(last, i)}<str>`;
				last = j;
				i = j;
				continue;
			}
			if (!hitLineTerminatorEscape) {
				if (code === 34) noMoreDouble = true;
				else noMoreSingle = true;
			}
		}
		i += 1;
	}
	return last === 0 ? input : out + input.slice(last);
}

function replaceEmailsLinear(input: string): string {
	if (!input.includes("@")) return input;
	let out = "";
	let last = 0;
	let searchFrom = 0;
	while (searchFrom < input.length) {
		const at = input.indexOf("@", searchFrom);
		if (at < 0) break;
		let start = at;
		while (start > last && isEmailLocalChar(input.charCodeAt(start - 1))) {
			start -= 1;
		}
		if (start === at) {
			searchFrom = at + 1;
			continue;
		}
		let end = at + 1;
		const firstLabelStart = end;
		while (end < input.length && isEmailDomainChar(input.charCodeAt(end))) {
			end += 1;
		}
		if (end === firstLabelStart) {
			searchFrom = at + 1;
			continue;
		}
		let dots = 0;
		while (end < input.length && input.charCodeAt(end) === 46) {
			const nextStart = end + 1;
			let nextEnd = nextStart;
			while (nextEnd < input.length && isEmailDomainChar(input.charCodeAt(nextEnd))) {
				nextEnd += 1;
			}
			if (nextEnd === nextStart) break;
			dots += 1;
			end = nextEnd;
		}
		if (dots === 0) {
			searchFrom = at + 1;
			continue;
		}
		out += `${input.slice(last, start)}<email>`;
		last = end;
		searchFrom = end;
	}
	return last === 0 ? input : out + input.slice(last);
}

function replaceIpv6Linear(input: string): string {
	if (!input.includes(":")) return input;
	let out = "";
	let last = 0;
	let i = 0;
	while (i < input.length) {
		const code = input.charCodeAt(i);
		if (!isIpv6BodyChar(code) || code === 46) {
			i += 1;
			continue;
		}
		if (i > 0 && isWordOrColonChar(input.charCodeAt(i - 1))) {
			while (i < input.length && isWordOrColonChar(input.charCodeAt(i))) {
				i += 1;
			}
			continue;
		}
		const start = i;
		let pos = start;
		let colons = 0;
		let groupHex = 0;
		let minEnd = -1;
		while (pos < input.length) {
			const cur = input.charCodeAt(pos);
			if (isHexChar(cur)) {
				groupHex += 1;
				if (groupHex > 4) break;
				pos += 1;
				continue;
			}
			if (cur === 58) {
				colons += 1;
				groupHex = 0;
				pos += 1;
				if (colons === 2) {
					minEnd = pos;
					break;
				}
				continue;
			}
			break;
		}
		if (minEnd < 0) {
			i = Math.max(start + 1, pos);
			continue;
		}
		let end = minEnd;
		while (end < input.length && isIpv6BodyChar(input.charCodeAt(end))) {
			end += 1;
		}
		let candEnd = end;
		if (candEnd < input.length && isWordOrColonChar(input.charCodeAt(candEnd))) {
			candEnd -= 1;
			while (candEnd >= minEnd && input.charCodeAt(candEnd) !== 46) {
				candEnd -= 1;
			}
			if (candEnd < minEnd) {
				i = end;
				continue;
			}
		}
		const candidate = input.slice(start, candEnd);
		if (canParseUrl(`http://[${candidate}]/`)) {
			out += `${input.slice(last, start)}<ip>`;
			last = candEnd;
			i = candEnd;
		} else {
			i = end;
		}
	}
	return last === 0 ? input : out + input.slice(last);
}

export function logTemplate(message: string): string {
	let normalised = replaceQuotedStringsLinear(message);
	if (normalised.length > LOG_TEMPLATE_MAX_INPUT) {
		normalised = sliceCodeUnitsWellFormed(normalised, LOG_TEMPLATE_MAX_INPUT);
	}
	if (normalised.includes("-")) {
		normalised = normalised.replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/giu, "<uuid>");
		if (normalised.includes(":")) {
			normalised = normalised.replace(
				/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/giu,
				"<ts>",
			);
		}
	}
	normalised = replaceEmailsLinear(normalised);
	if (normalised.includes(".")) {
		normalised = normalised.replace(ipv4Pattern, "<ip>");
	}
	normalised = replaceIpv6Linear(normalised);
	normalised = normalised
		.replace(/\b(?:0x)?[\da-f]{8,}\b/giu, "<hex>")
		.replace(/\d+/gu, "<n>")
		.replace(/\s+/gu, " ")
		.trim();
	return Array.from(normalised).slice(0, 200).join("");
}

export async function logTemplateHash(message: string, signal: AbortSignal): Promise<string> {
	signal.throwIfAborted();
	const digest = sha256(toOwnedBytes(utf8Encoder.encode(logTemplate(message))));
	signal.throwIfAborted();
	return hexEncode(digest);
}
