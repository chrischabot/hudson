import { Buffer } from "node:buffer";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { JsonValue } from "@hudson/protocol/canonical";
import { base64UrlEncode, hexEncode, sha256, zeroize } from "@hudson/protocol/crypto";
import type { SecretHandleId } from "@hudson/protocol/ids";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";

export class RedactorError extends Data.TaggedError("RedactorError")<{
	readonly code: "invalid_secret" | "aborted";
	readonly message: string;
	readonly cause?: unknown;
}> {}

export type RedactionValue =
	| null
	| boolean
	| number
	| string
	| readonly RedactionValue[]
	| { readonly [key: string]: RedactionValue };

export interface RegisteredSecretReceipt {
	readonly handle: SecretHandleId;
	readonly sha256: string;
	readonly length: number;
}

export interface CredentialRange {
	readonly start: number;
	readonly end: number;
}

export interface ActionPreviewResult {
	readonly text: string;
	readonly truncated: boolean;
}

export interface ByteRedactionStream {
	readonly push: (chunk: Uint8Array) => Uint8Array;
	readonly flush: () => Uint8Array;
}

export interface TextRedactionStream {
	readonly push: (chunk: string) => string;
	readonly flush: () => string;
}

export interface ThreadDisplayTextBlock {
	readonly type: "text";
	readonly text: string;
	readonly textSignature?: string;
}

export interface ThreadDisplayImageBlock {
	readonly type: "image";
	readonly data: string;
	readonly mimeType: string;
}

export interface ThreadDisplayThinkingBlock {
	readonly type: "thinking";
	readonly thinking: string;
	readonly thinkingSignature?: string;
}

export interface ThreadDisplayToolCallBlock {
	readonly type: "toolCall";
	readonly id: string;
	readonly name: string;
	readonly namespace?: string;
	readonly arguments: RedactionValue;
	readonly argumentsError?: string;
	readonly thoughtSignature?: string;
}

export type ThreadDisplayBlock =
	| ThreadDisplayTextBlock
	| ThreadDisplayImageBlock
	| ThreadDisplayThinkingBlock
	| ThreadDisplayToolCallBlock;

export interface ThreadDisplayDiagnostic {
	readonly type: string;
	readonly error?: {
		readonly name?: string;
		readonly code?: string;
		readonly message?: string;
		readonly stack?: string;
	};
	readonly details?: RedactionValue;
}

export interface ThreadDisplayMessage {
	readonly responseId?: string;
	readonly responseModel?: string;
	readonly providerThinkingLevel?: string;
	readonly rawStopReason?: string;
	readonly errorMessage?: string;
	readonly content: readonly ThreadDisplayBlock[];
	readonly diagnostics?: readonly ThreadDisplayDiagnostic[];
}

export interface ThreadToolDiagnostic {
	readonly code: string;
	readonly message: string;
}

export interface ThreadToolControl {
	readonly handoff?: string;
	readonly addTools?: readonly string[];
}

export interface ThreadToolResult {
	readonly output?: readonly (ThreadDisplayTextBlock | ThreadDisplayImageBlock)[];
	readonly details?: RedactionValue;
	readonly structuredOutput?: RedactionValue;
	readonly diagnostics?: readonly ThreadToolDiagnostic[];
	readonly control?: ThreadToolControl;
}

export const ACTION_PREVIEW_MAX_CODE_POINTS = 512;
const MASKED = "[REDACTED]";
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/u;

export function diagnosticToolName(value: unknown): value is string {
	return typeof value === "string" && TOOL_NAME_RE.test(value);
}

export const diagnosticCredentialPatterns: readonly RegExp[] = [
	/\bBearer[ \t]+[A-Za-z0-9+._~/-]+=*/giu,
	/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]+/gu,
	/(?<![A-Za-z0-9])(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/gu,
	/(?<![A-Za-z0-9])whsec_[A-Za-z0-9]+/gu,
	/(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/gu,
	/(?:aws[_-]?secret[_-]?access[_-]?key|awsSecretAccessKey)\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}["']?/giu,
	/(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]+/gu,
	/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]+/gu,
	/(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]+/gu,
	/(?<![A-Za-z0-9])ya29\.[A-Za-z0-9._-]{20,}/gu,
	/(?<![A-Za-z0-9])1\/\/0[A-Za-z0-9_-]{20,}/gu,
	/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/gu,
	/https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s<>"']+/giu,
	/https:\/\/antigravity\.google\/oauth-callback[^\s<>"']*/giu,
];

const PEM_BEGIN_PREFIX = "-----BEGIN ";
const PEM_END_PREFIX = "-----END ";
const PEM_DASHES = "-----";
const PEM_LABEL_RE = /^[A-Z0-9][A-Z0-9 -]{0,63}$/u;
const PEM_HEADER_PREFIXES = ["Proc-Type:", "DEK-Info:", "Version:", "Comment:", "Hash:"] as const;

function isWordCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95
	);
}

function isBase64UrlCode(code: number): boolean {
	return isWordCode(code) || code === 45;
}

function isBase64BodyCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 43 ||
		code === 47 ||
		code === 61
	);
}

function isPureBase64Body(segment: string, allowJsonSlash: boolean): boolean {
	if (segment.length < 4) return false;
	for (let i = 0; i < segment.length; i++) {
		const code = segment.charCodeAt(i);
		if (
			allowJsonSlash &&
			code === 92 &&
			i + 1 < segment.length &&
			segment.charCodeAt(i + 1) === 47
		) {
			i += 1;
			continue;
		}
		if (!isBase64BodyCode(code)) return false;
	}
	return true;
}

function isLikelyPrefixedBase64Token(token: string, sawBase64: boolean): boolean {
	if (!isPureBase64Body(token, false)) return false;
	if (sawBase64) return true;
	if (token.length < 16) return false;
	let hasUpper = false;
	let hasLower = false;
	let hasDigitOrSym = false;
	for (let i = 0; i < token.length; i++) {
		const c = token.charCodeAt(i);
		if (c >= 65 && c <= 90) hasUpper = true;
		else if (c >= 97 && c <= 122) hasLower = true;
		else hasDigitOrSym = true;
	}
	return Number(hasUpper) + Number(hasLower) + Number(hasDigitOrSym) >= 2;
}

function hasPemHeaderToken(trimmed: string): boolean {
	for (const prefix of PEM_HEADER_PREFIXES) {
		const idx = trimmed.indexOf(prefix);
		if (idx === 0) return true;
		if (idx > 0) {
			const prev = trimmed.charCodeAt(idx - 1);
			if (prev === 32 || prev === 9 || prev === 93 || prev === 124 || prev === 58) {
				return true;
			}
		}
	}
	return false;
}

function classifyPemLine(
	trimmed: string,
	allowJsonSlash: boolean,
	sawBase64: boolean,
): "blank" | "header" | "base64" | "other" {
	if (trimmed.length === 0) return "blank";
	if (hasPemHeaderToken(trimmed)) return "header";
	if (isPureBase64Body(trimmed, allowJsonSlash)) return "base64";
	if (!allowJsonSlash) {
		const sepIdx = Math.max(trimmed.lastIndexOf(" "), trimmed.lastIndexOf("\t"));
		if (sepIdx >= 0) {
			const tail = trimmed.slice(sepIdx + 1);
			if (isLikelyPrefixedBase64Token(tail, sawBase64)) return "base64";
		}
	}
	return "other";
}

function scanJsonEscapedPemBody(text: string, headerEnd: number, limit: number): number {
	let scan = headerEnd;
	let sep = "";
	if (text.startsWith("\\\\r\\\\n", scan)) sep = "\\\\r\\\\n";
	else if (text.startsWith("\\\\n", scan)) sep = "\\\\n";
	else if (text.startsWith("\\r\\n", scan)) sep = "\\r\\n";
	else if (text.startsWith("\\n", scan)) sep = "\\n";
	else return headerEnd;

	const altSep = sep.startsWith("\\\\") ? "\\\\n" : "\\n";
	scan += sep.length;
	let bodyEnd = headerEnd;
	let sawHeader = false;
	let sawBlankAfterHeader = false;
	let sawBase64 = false;
	let cachedSep = -1;
	let cachedAltSep = -1;
	let cachedQuote = -1;

	while (scan < limit) {
		if (cachedSep !== limit && cachedSep < scan) {
			const idx = text.indexOf(sep, scan);
			cachedSep = idx === -1 || idx >= limit ? limit : idx;
		}
		let nextSep = cachedSep;
		let sepLen = sep.length;
		if (altSep !== sep) {
			if (cachedAltSep !== limit && cachedAltSep < scan) {
				const idx = text.indexOf(altSep, scan);
				cachedAltSep = idx === -1 || idx >= limit ? limit : idx;
			}
			if (cachedAltSep < nextSep) {
				nextSep = cachedAltSep;
				sepLen = altSep.length;
			}
		}
		if (cachedQuote !== limit && cachedQuote < scan) {
			const idx = text.indexOf('"', scan);
			cachedQuote = idx === -1 || idx >= limit ? limit : idx;
		}
		let segEnd = limit;
		let advanceTo = limit;
		if (nextSep < segEnd) {
			segEnd = nextSep;
			advanceTo = nextSep + sepLen;
		}
		if (cachedQuote < segEnd) {
			segEnd = cachedQuote;
			advanceTo = cachedQuote;
		}
		const trimmed = text.slice(scan, segEnd).trim();
		const kind = classifyPemLine(trimmed, true, sawBase64);
		if (kind === "blank") {
			if (sawHeader && !sawBlankAfterHeader && advanceTo > segEnd) {
				sawBlankAfterHeader = true;
				scan = advanceTo;
				continue;
			}
			break;
		}
		if (kind === "header") {
			sawHeader = true;
			bodyEnd = segEnd;
		} else if (kind === "base64") {
			sawBase64 = true;
			bodyEnd = segEnd;
		} else {
			break;
		}
		if (advanceTo === segEnd) break;
		scan = advanceTo;
	}
	return bodyEnd;
}

function scanMultilinePemBody(text: string, headerEnd: number, limit: number): number {
	let scan = headerEnd;
	if (scan < limit && text.charCodeAt(scan) === 13) scan += 1;
	if (scan < limit && text.charCodeAt(scan) === 10) scan += 1;
	let bodyEnd = headerEnd;
	let sawHeader = false;
	let sawBlankAfterHeader = false;
	let sawBase64 = false;

	while (scan < limit) {
		const nl = text.indexOf("\n", scan);
		const lineEnd = nl === -1 || nl >= limit ? limit : nl;
		const trimmed = text.slice(scan, lineEnd).trim();
		const kind = classifyPemLine(trimmed, false, sawBase64);
		if (kind === "blank") {
			if (sawHeader && !sawBlankAfterHeader && nl !== -1 && nl < limit) {
				sawBlankAfterHeader = true;
				scan = nl + 1;
				continue;
			}
			break;
		}
		if (kind === "header") {
			sawHeader = true;
			bodyEnd = lineEnd;
		} else if (kind === "base64") {
			sawBase64 = true;
			bodyEnd = lineEnd;
		} else if (sawHeader && !sawBlankAfterHeader && nl !== -1 && nl + 1 < limit) {
			const nextNl = text.indexOf("\n", nl + 1);
			const nextLineEnd = nextNl === -1 || nextNl >= limit ? limit : nextNl;
			const nextKind = classifyPemLine(text.slice(nl + 1, nextLineEnd).trim(), false, false);
			if (nextKind === "base64") {
				sawBlankAfterHeader = true;
				scan = nl + 1;
				continue;
			}
			break;
		} else {
			break;
		}
		scan = nl === -1 || nl >= limit ? limit : nl + 1;
	}
	return bodyEnd;
}

function findPemRanges(text: string): CredentialRange[] {
	if (!text.includes(PEM_BEGIN_PREFIX)) return [];
	interface PemMarker {
		readonly start: number;
		readonly end: number;
		readonly label: string;
	}
	const begins: PemMarker[] = [];
	const endsByLabel = new Map<string, PemMarker[]>();

	let scan = 0;
	while (scan < text.length) {
		const nextDash = text.indexOf(PEM_DASHES, scan);
		if (nextDash === -1) break;
		if (text.startsWith(PEM_BEGIN_PREFIX, nextDash)) {
			const labelStart = nextDash + PEM_BEGIN_PREFIX.length;
			const dashesIdx = text.indexOf(PEM_DASHES, labelStart);
			if (dashesIdx !== -1 && dashesIdx - labelStart <= 64) {
				const label = text.slice(labelStart, dashesIdx);
				if (PEM_LABEL_RE.test(label)) {
					const end = dashesIdx + PEM_DASHES.length;
					begins.push({ start: nextDash, end, label });
					scan = end;
					continue;
				}
			}
			scan = labelStart;
			continue;
		}
		if (text.startsWith(PEM_END_PREFIX, nextDash)) {
			const labelStart = nextDash + PEM_END_PREFIX.length;
			const dashesIdx = text.indexOf(PEM_DASHES, labelStart);
			if (dashesIdx !== -1 && dashesIdx - labelStart <= 64) {
				const label = text.slice(labelStart, dashesIdx);
				if (PEM_LABEL_RE.test(label)) {
					const end = dashesIdx + PEM_DASHES.length;
					let list = endsByLabel.get(label);
					if (!list) {
						list = [];
						endsByLabel.set(label, list);
					}
					list.push({ start: nextDash, end, label });
					scan = end;
					continue;
				}
			}
			scan = labelStart;
			continue;
		}
		scan = nextDash + PEM_DASHES.length;
	}

	const ranges: CredentialRange[] = [];
	const endCursor = new Map<string, number>();
	let coveredUntil = 0;

	for (let i = 0; i < begins.length; i++) {
		const begin = begins[i] as PemMarker;
		if (begin.start < coveredUntil) continue;
		const nextBeginStart = i + 1 < begins.length ? (begins[i + 1] as PemMarker).start : text.length;
		const ends = endsByLabel.get(begin.label);
		let endOffset = -1;
		if (ends) {
			let idx = endCursor.get(begin.label) ?? 0;
			while (idx < ends.length && (ends[idx] as PemMarker).start < begin.end) {
				idx += 1;
			}
			endCursor.set(begin.label, idx);
			if (idx < ends.length) {
				const candidate = ends[idx] as PemMarker;
				if (candidate.start < nextBeginStart) {
					endOffset = candidate.end;
					endCursor.set(begin.label, idx + 1);
				}
			}
		}
		if (endOffset === -1) {
			const jsonBodyEnd = scanJsonEscapedPemBody(text, begin.end, nextBeginStart);
			endOffset =
				jsonBodyEnd > begin.end
					? jsonBodyEnd
					: scanMultilinePemBody(text, begin.end, nextBeginStart);
		}
		ranges.push({ start: begin.start, end: endOffset });
		coveredUntil = Math.max(endOffset, begin.end);
	}
	return ranges;
}

function findJwtRanges(text: string): CredentialRange[] {
	const ranges: CredentialRange[] = [];
	let pos = 0;
	while (pos < text.length) {
		const start = text.indexOf("eyJ", pos);
		if (start === -1) break;
		if (start > 0 && isWordCode(text.charCodeAt(start - 1))) {
			pos = start + 3;
			continue;
		}
		let i = start + 3;
		while (i < text.length && isBase64UrlCode(text.charCodeAt(i))) i += 1;
		if (i >= text.length || text.charCodeAt(i) !== 46) {
			pos = i;
			continue;
		}
		let j = i + 1;
		const seg2Start = j;
		while (j < text.length && isBase64UrlCode(text.charCodeAt(j))) j += 1;
		if (j === seg2Start || j >= text.length || text.charCodeAt(j) !== 46) {
			pos = j;
			continue;
		}
		let k = j + 1;
		while (k < text.length && isBase64UrlCode(text.charCodeAt(k))) k += 1;
		ranges.push({ start, end: k });
		pos = k;
	}
	return ranges;
}

function isUrlBoundaryCode(code: number): boolean {
	return code <= 32 || code === 34 || code === 39 || code === 60 || code === 62 || code === 96;
}

function isSchemeCharCode(code: number): boolean {
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		(code >= 48 && code <= 57) ||
		code === 43 ||
		code === 45 ||
		code === 46
	);
}

const LOOPBACK_CALLBACK_PARAMS = [
	"code=",
	"state=",
	"token=",
	"access_token=",
	"id_token=",
] as const;

function hasLoopbackCallbackParam(tokenLower: string, pathStart: number): boolean {
	let q = tokenLower.indexOf("?", pathStart);
	if (q === -1) return false;
	while (q !== -1 && q + 1 < tokenLower.length) {
		const keyStart = q + 1;
		for (const param of LOOPBACK_CALLBACK_PARAMS) {
			if (tokenLower.startsWith(param, keyStart) && keyStart + param.length < tokenLower.length) {
				return true;
			}
		}
		q = tokenLower.indexOf("&", keyStart);
	}
	return false;
}

function isLoopbackHostPort(
	tokenLower: string,
	authorityStart: number,
	authorityEnd: number,
): boolean {
	let hostPrefixLen = 0;
	if (tokenLower.startsWith("localhost:", authorityStart)) {
		hostPrefixLen = 10;
	} else if (tokenLower.startsWith("127.0.0.1:", authorityStart)) {
		hostPrefixLen = 10;
	} else {
		return false;
	}
	const portStart = authorityStart + hostPrefixLen;
	if (portStart >= authorityEnd) return false;
	for (let i = portStart; i < authorityEnd; i++) {
		const code = tokenLower.charCodeAt(i);
		if (code < 48 || code > 57) return false;
	}
	return true;
}

function findSensitiveUrlRanges(text: string): CredentialRange[] {
	if (!text.includes("://")) return [];
	const ranges: CredentialRange[] = [];
	let pos = 0;
	while (pos < text.length) {
		const sepIdx = text.indexOf("://", pos);
		if (sepIdx === -1) break;
		let urlStart = sepIdx;
		while (
			urlStart > pos &&
			sepIdx - urlStart < 16 &&
			isSchemeCharCode(text.charCodeAt(urlStart - 1))
		) {
			urlStart -= 1;
		}
		if (urlStart === sepIdx) {
			pos = sepIdx + 3;
			continue;
		}
		let urlEnd = sepIdx + 3;
		while (urlEnd < text.length && !isUrlBoundaryCode(text.charCodeAt(urlEnd))) {
			urlEnd += 1;
		}
		const authorityStart = sepIdx + 3;
		let authorityEnd = authorityStart;
		let atIdx = -1;
		let colonIdx = -1;
		while (authorityEnd < urlEnd) {
			const code = text.charCodeAt(authorityEnd);
			if (code === 47 || code === 63 || code === 35) break;
			if (code === 64) atIdx = authorityEnd;
			if (code === 58 && colonIdx === -1) colonIdx = authorityEnd;
			authorityEnd += 1;
		}
		if (atIdx > authorityStart && colonIdx > authorityStart && colonIdx < atIdx) {
			ranges.push({ start: authorityStart, end: atIdx });
			pos = urlEnd;
			continue;
		}
		const scheme = text.slice(urlStart, sepIdx).toLowerCase();
		if (scheme === "http" && authorityEnd < urlEnd && text.charCodeAt(authorityEnd) === 47) {
			const tokenLower = text.slice(urlStart, urlEnd).toLowerCase();
			const relAuthStart = authorityStart - urlStart;
			const relAuthEnd = authorityEnd - urlStart;
			if (
				isLoopbackHostPort(tokenLower, relAuthStart, relAuthEnd) &&
				hasLoopbackCallbackParam(tokenLower, relAuthEnd)
			) {
				ranges.push({ start: urlStart, end: urlEnd });
			}
		}
		pos = urlEnd;
	}
	return ranges;
}

function findLinearCredentialRanges(text: string): CredentialRange[] {
	const ranges = findPemRanges(text);
	for (const range of findJwtRanges(text)) ranges.push(range);
	for (const range of findSensitiveUrlRanges(text)) ranges.push(range);
	return ranges;
}

const SECRET_ASSIGNMENT_PATTERN =
	/\b(?:password|passphrase|pin\s*code|secret\s*key|api[_\s-]?key|access[_\s-]?token|private[_\s-]?key|ssn|social\s+security(?:\s+number)?|passport(?:\s+(?:number|no\.?))?|routing\s+number|cvv|cvc)\s*[:=#-]\s*\S+/iu;

const DEFAULT_DIAGNOSTIC_KEYS: readonly string[] = [
	"token",
	"access_token",
	"refresh_token",
	"id_token",
	"secret",
	"client_secret",
	"api_key",
	"x-api-key",
	"private_key",
	"password",
	"authorization",
	"cookie",
	"set-cookie",
];

export function* credentialMatches(
	text: string,
	patterns: readonly RegExp[],
): Generator<RegExpExecArray & { readonly index: number }> {
	for (const pattern of patterns) {
		for (const found of text.matchAll(pattern)) {
			if (found[0].length > 0 && found.index !== undefined) {
				yield found as RegExpExecArray & { readonly index: number };
			}
		}
	}
}

export function credentialRanges(text: string): CredentialRange[] {
	const spans: CredentialRange[] = findLinearCredentialRanges(text);
	for (const match of credentialMatches(text, diagnosticCredentialPatterns)) {
		const prefix = /^Bearer[ \t]+/iu.exec(match[0])?.[0].length ?? 0;
		spans.push({ start: match.index + prefix, end: match.index + match[0].length });
	}
	spans.sort((a, b) => a.start - b.start || b.end - a.end);
	const ranges: CredentialRange[] = [];
	for (const span of spans) {
		const last = ranges[ranges.length - 1];
		if (!last || span.start >= last.end) ranges.push(span);
	}
	return ranges;
}

export function containsCredentialPattern(text: string): boolean {
	return (
		findLinearCredentialRanges(text).length > 0 ||
		!credentialMatches(text, diagnosticCredentialPatterns).next().done
	);
}

export function containsCommitCredential(text: string): boolean {
	return (
		containsCredentialPattern(text) ||
		SECRET_ASSIGNMENT_PATTERN.test(text) ||
		/(?:^|[^a-z0-9])(?:password|passphrase|secret|api_key|access_token|_authToken)\s*[:=]\s*\S|\b(?:glpat-[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9]{8,})|-----BEGIN [^-]*PRIVATE KEY-----/iu.test(
			text,
		)
	);
}

function luhnCheck(value: string): boolean {
	const digits = value.replace(/\D/gu, "");
	if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/u.test(digits)) return false;
	let sum = 0;
	let twice = false;
	for (let i = digits.length - 1; i >= 0; i--) {
		let digit = digits.charCodeAt(i) - 48;
		if (twice) {
			digit *= 2;
			if (digit > 9) digit -= 9;
		}
		sum += digit;
		twice = !twice;
	}
	return sum % 10 === 0;
}

function ibanCheck(value: string): boolean {
	const address = value.replaceAll(" ", "").toUpperCase();
	if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/u.test(address)) return false;
	let remainder = 0;
	for (const ch of address.slice(4) + address.slice(0, 4)) {
		const code = ch.charCodeAt(0);
		remainder = code >= 65 ? (remainder * 100 + code - 55) % 97 : (remainder * 10 + code - 48) % 97;
	}
	return remainder === 1;
}

export function containsSecretOrIdentifier(text: string): boolean {
	if (containsCredentialPattern(text)) return true;
	if (SECRET_ASSIGNMENT_PATTERN.test(text)) return true;
	if (/\b\d{3}-\d{2}-\d{4}\b/u.test(text)) return true;
	for (const match of text.matchAll(/\b\d(?:[ -]?\d){12,18}\b/gu)) {
		if (luhnCheck(match[0])) return true;
	}
	for (const match of text.matchAll(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{1,4}){3,8}\b/gu)) {
		if (ibanCheck(match[0])) return true;
	}
	return false;
}

interface Replacement {
	readonly length: number;
	readonly placeholder: string;
	readonly generation: number;
}

interface Hit {
	readonly start: number;
	readonly match: Replacement;
}

class TrieState {
	readonly depth: number;
	pendingLength = 0;
	readonly edges = new Map<number, TrieState>();
	failure: TrieState = this;
	output: TrieState | undefined;
	exactMatch: Replacement | undefined;
	match: Replacement | undefined;

	constructor(depth = 0) {
		this.depth = depth;
	}
}

interface Matcher {
	readonly root: TrieState;
	readonly maxLength: number;
	readonly prefilter: readonly [string, Replacement][];
}

function preferReplacement(current: Replacement | undefined, candidate: Replacement): Replacement {
	if (!current) return candidate;
	if (candidate.length !== current.length) {
		return candidate.length > current.length ? candidate : current;
	}
	return candidate.generation >= current.generation ? candidate : current;
}

function advanceState(root: TrieState, state: TrieState, unit: number): TrieState {
	let cursor = state;
	while (cursor !== root && !cursor.edges.has(unit)) {
		cursor = cursor.failure;
	}
	return cursor.edges.get(unit) ?? root;
}

interface SecretRegistration {
	readonly handle: SecretHandleId;
	readonly redacted: Redacted.Redacted<string>;
	readonly generation: number;
	readonly forms: ReadonlySet<string>;
}

function encodedForms(value: string, bytes: Uint8Array): Set<string> {
	const hex = hexEncode(bytes);
	const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
	const base64url = base64UrlEncode(bytes);
	const uri = encodeURIComponent(value);
	const form = new URLSearchParams([["v", value]]).toString().slice(2);
	const forms = new Set<string>([
		value,
		hex,
		hex.toUpperCase(),
		base64,
		base64.replace(/=+$/u, ""),
		base64url,
	]);
	for (const encoded of [uri, form]) {
		if (encoded.length > 0) {
			forms.add(encoded);
			forms.add(encoded.replace(/%[0-9A-F]{2}/gu, (percentByte) => percentByte.toLowerCase()));
		}
	}
	return forms;
}

function compileMatcher(
	registrations: ReadonlyMap<SecretHandleId, SecretRegistration>,
	mode: "text" | "stream",
): Matcher {
	const root = new TrieState();
	let maxLength = 0;
	const prefilter = new Map<string, Replacement>();

	for (const entry of registrations.values()) {
		const placeholder = `{{secret:${entry.handle}}}`;
		for (const registered of entry.forms) {
			const form =
				mode === "stream" ? Buffer.from(registered, "utf8").toString("latin1") : registered;
			if (form.length === 0) continue;
			maxLength = Math.max(maxLength, form.length);
			let state = root;
			for (let index = 0; index < form.length; index++) {
				const unit = form.charCodeAt(mode === "stream" ? index : form.length - index - 1);
				let next = state.edges.get(unit);
				if (!next) {
					next = new TrieState(state.depth + 1);
					state.edges.set(unit, next);
				}
				state = next;
			}
			const candidate: Replacement = {
				length: form.length,
				placeholder,
				generation: entry.generation,
			};
			state.exactMatch = preferReplacement(state.exactMatch, candidate);
			state.match = preferReplacement(state.match, candidate);
			const existingPrefilter = prefilter.get(form);
			if (existingPrefilter) {
				prefilter.set(form, preferReplacement(existingPrefilter, state.exactMatch));
			} else if (prefilter.size <= 8) {
				prefilter.set(form, state.exactMatch);
			}
		}
	}

	const queue = Array.from(root.edges.values());
	for (const first of queue) {
		first.failure = root;
	}
	for (let q = 0; q < queue.length; q++) {
		const state = queue[q];
		if (!state) continue;
		state.pendingLength = state.edges.size > 0 ? state.depth : state.failure.pendingLength;
		for (const [unit, child] of state.edges) {
			const fail = advanceState(root, state.failure, unit);
			child.failure = fail;
			child.output = fail.exactMatch ? fail : fail.output;
			if (fail.match) {
				child.match = preferReplacement(child.match, fail.match);
			}
			queue.push(child);
		}
	}

	return {
		root,
		maxLength,
		prefilter: prefilter.size <= 8 ? Array.from(prefilter.entries()) : [],
	};
}

function compareHits(a: Hit, b: Hit): number {
	return (
		a.start - b.start || b.match.length - a.match.length || b.match.generation - a.match.generation
	);
}

function sparseHits(text: string, forms: readonly [string, Replacement][]): Hit[] | undefined {
	const hits: Hit[] = [];
	for (const [form, match] of forms) {
		for (let start = text.indexOf(form); start >= 0; start = text.indexOf(form, start + 1)) {
			if (hits.length === 32) return undefined;
			hits.push({ start, match });
		}
	}
	return hits.sort(compareHits);
}

function registeredHits(text: string, matcher: Matcher): Hit[] {
	if (text.length >= 4096 && matcher.prefilter.length > 0) {
		const hits = sparseHits(text, matcher.prefilter);
		if (hits) return hits;
	}
	let state = matcher.root;
	const hits: Hit[] = [];
	for (let index = text.length - 1; index >= 0; index--) {
		state = advanceState(matcher.root, state, text.charCodeAt(index));
		if (state.match) {
			hits.push({ start: index, match: state.match });
		}
	}
	return hits.reverse();
}

function substitute(text: string, hits: readonly Hit[]): string {
	if (hits.length === 0) return text;
	const pieces: string[] = [];
	let end = 0;
	for (const { start, match } of hits) {
		const nextEnd = start + match.length;
		if (nextEnd <= end) continue;
		if (end < start) pieces.push(text.slice(end, start));
		pieces.push(match.placeholder);
		end = nextEnd;
	}
	pieces.push(text.slice(end));
	return pieces.join("");
}

interface StreamCursor {
	readonly matcher: Matcher;
	state: TrieState;
	startsBefore: number;
}

function createByteRedactionStream(current: () => Matcher | undefined): ByteRedactionStream {
	let active: StreamCursor | undefined;
	let retiring: StreamCursor[] = [];
	const hits = new Map<number, Replacement>();
	let emitted = 0;
	let covered = 0;
	let carry = Buffer.alloc(0);
	let used = 0;

	function scan(cursor: StreamCursor, bytes: Uint8Array, offset: number): void {
		for (let i = 0; i < bytes.length; i++) {
			const byte = bytes[i];
			if (byte === undefined) continue;
			cursor.state = advanceState(cursor.matcher.root, cursor.state, byte);
			for (let node: TrieState | undefined = cursor.state; node !== undefined; node = node.output) {
				const match = node.exactMatch;
				if (!match) continue;
				const start = offset + i + 1 - match.length;
				if (start < cursor.startsBefore) {
					hits.set(start, preferReplacement(hits.get(start), match));
				}
			}
		}
	}

	function process(bytes: Uint8Array, final: boolean): Uint8Array {
		const matcher = current();
		// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): preserve identity fast-path when zero secrets are active and no carry remains
		if (
			!final &&
			matcher === undefined &&
			active === undefined &&
			retiring.length === 0 &&
			used === 0
		) {
			return bytes;
		}
		const offset = emitted + used;
		if (active?.matcher !== matcher) {
			if (active && active.state.pendingLength > 0) {
				active.startsBefore = offset;
				retiring.push(active);
			}
			active = matcher
				? { matcher, state: matcher.root, startsBefore: Number.POSITIVE_INFINITY }
				: undefined;
			if (active && used > 0) {
				scan(active, carry.subarray(0, used), emitted);
			}
		}
		if (active && bytes.length > 0) {
			scan(active, bytes, offset);
		}
		const end = offset + bytes.length;
		let pending = active?.state.pendingLength ?? 0;
		let bound = active?.matcher.maxLength ?? 0;
		retiring = retiring.filter((cursor) => {
			if (bytes.length > 0) scan(cursor, bytes, offset);
			if (end - cursor.state.pendingLength >= cursor.startsBefore) return false;
			pending = Math.max(pending, cursor.state.pendingLength);
			bound = Math.max(bound, cursor.matcher.maxLength);
			return true;
		});
		if (final) pending = 0;
		const safe = end - pending;
		const pieces: Uint8Array[] = [];

		function appendPlain(start: number, stop: number): void {
			if (start < offset && start < stop) {
				pieces.push(carry.subarray(start - emitted, Math.min(offset, stop) - emitted));
			}
			if (stop > offset && stop > start) {
				pieces.push(bytes.subarray(Math.max(start - offset, 0), stop - offset));
			}
		}

		let next = Math.max(emitted, covered);
		if (hits.size > 0) {
			for (let start = emitted; start < safe; start++) {
				const match = hits.get(start);
				if (!match) continue;
				hits.delete(start);
				if (start + match.length <= covered) continue;
				appendPlain(next, start);
				pieces.push(Buffer.from(match.placeholder, "utf8"));
				next = start + match.length;
				covered = next;
			}
		}
		appendPlain(next, safe);
		const output =
			pieces.length === 0
				? new Uint8Array(0)
				: pieces.length === 1 && used === 0
					? (pieces[0] as Uint8Array)
					: Buffer.concat(pieces);

		const retained = Math.max(0, offset - safe);
		if (pending > carry.length || carry.length > bound) {
			const nextLen = Math.min(bound, Math.max(pending, carry.length * 2));
			const expanded = Buffer.alloc(nextLen);
			if (retained > 0) {
				carry.copy(expanded, 0, used - retained, used);
			}
			// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): zero released carry buffers so partial secrets do not linger in memory
			zeroize(carry);
			carry = expanded;
		} else if (retained > 0 && safe > emitted) {
			carry.copyWithin(0, used - retained, used);
		}
		if (pending > retained) {
			carry.set(bytes.subarray(bytes.length - pending + retained), retained);
		}
		if (used > pending && carry.length > 0) {
			carry.fill(0, pending, Math.min(carry.length, used));
		}
		used = pending;
		emitted = safe;

		if (final) {
			active = undefined;
			retiring = [];
			hits.clear();
			zeroize(carry);
			carry = Buffer.alloc(0);
			emitted = 0;
			covered = 0;
			used = 0;
		}
		return output;
	}

	return {
		push: (chunk: Uint8Array): Uint8Array => (chunk.length > 0 ? process(chunk, false) : chunk),
		flush: (): Uint8Array => process(new Uint8Array(0), true),
	};
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function createTextRedactionStream(
	current: () => Matcher | undefined,
	hasSecrets: () => boolean,
): TextRedactionStream {
	const byteStream = createByteRedactionStream(current);
	const encoder = new TextEncoder();
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	let hasBuffered = false;
	let pendingHighSurrogate = "";

	function pushUtf8Text(text: string): string {
		if (text.length === 0) return "";
		const encoded = encoder.encode(text);
		const redacted = byteStream.push(encoded);
		const decoded = redacted.length > 0 ? decoder.decode(redacted, { stream: true }) : "";
		// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): decode before zeroizing encoded bytes because byteStream.push may return a subarray view into encoded
		zeroize(encoded);
		return decoded;
	}

	return {
		push(chunk: string): string {
			if (chunk.length === 0) return chunk;
			const combined = pendingHighSurrogate.length > 0 ? pendingHighSurrogate + chunk : chunk;
			pendingHighSurrogate = "";
			const lastCode = combined.charCodeAt(combined.length - 1);
			let toEmit = combined;
			if (isHighSurrogate(lastCode)) {
				pendingHighSurrogate = combined.charAt(combined.length - 1);
				toEmit = combined.slice(0, -1);
			}
			if (toEmit.length === 0) return "";
			if (!hasBuffered && !hasSecrets()) {
				return toEmit;
			}
			hasBuffered = true;
			return pushUtf8Text(toEmit);
		},
		flush(): string {
			const tailSurrogate = pendingHighSurrogate;
			pendingHighSurrogate = "";
			if (!hasBuffered) {
				return tailSurrogate;
			}
			hasBuffered = false;
			const beforeFlush = tailSurrogate.length > 0 ? pushUtf8Text(tailSurrogate) : "";
			const remaining = byteStream.flush();
			const part = remaining.length > 0 ? decoder.decode(remaining, { stream: true }) : "";
			return beforeFlush + part + decoder.decode();
		},
	};
}

type Container = readonly RedactionValue[] | { readonly [key: string]: RedactionValue };
type Destination = RedactionValue[] | Record<string, RedactionValue>;

function copyContainer(input: Container): Destination {
	return Array.isArray(input) ? [] : {};
}

export function scrubActionPreview(
	text: string,
	redactor: Pick<RedactorService, "diagnostic">,
	maxCodePoints = ACTION_PREVIEW_MAX_CODE_POINTS,
): ActionPreviewResult {
	if (!Number.isSafeInteger(maxCodePoints) || maxCodePoints < 0) {
		throw new RangeError("Invalid action preview code point limit");
	}
	const scrubbed = redactor.diagnostic(text);
	const codePoints = Array.from(scrubbed);
	if (codePoints.length <= maxCodePoints) {
		return { text: scrubbed, truncated: false };
	}
	return { text: codePoints.slice(0, maxCodePoints).join(""), truncated: true };
}

const HOME_PATH_PROSE_STOPWORDS = new Set([
	"a",
	"an",
	"and",
	"as",
	"at",
	"by",
	"for",
	"from",
	"in",
	"into",
	"is",
	"of",
	"on",
	"or",
	"over",
	"the",
	"then",
	"to",
	"under",
	"via",
	"was",
	"with",
]);
const QUOTED_UNIX_HOME_RE = /(?<=["'`])(?:\/Users\/|\/home\/)[^/\n\r"'`<>]+(?=\/)/gu;
const QUOTED_WIN_HOME_RE = /(?<=["'`])[A-Za-z]:(\\{1,4})Users\1[^\\\n\r"'`<>]+(?=\1)/gu;
const UNIX_HOME_WITH_SUBPATH_RE =
	/(?:\/Users\/|\/home\/)([^/\s\\"'`<>]+)(?: ([^/\s\\"'`<>]+))?(?=\/)/gu;
const WIN_HOME_WITH_SUBPATH_RE =
	/[A-Za-z]:(\\{1,4})Users\1([^\\\s/"'`<>]+)(?: ([^\\\s/"'`<>]+))?(?=\1)/gu;
const UNIX_HOME_BARE_RE = /(?:\/Users\/|\/home\/)[^/\s\\"'`<>]+/gu;
const WIN_HOME_BARE_RE = /[A-Za-z]:(\\{1,4})Users\1[^\\\s/"'`<>]+/gu;
const EXACT_UNIX_HOME_RE = /^(?:\/Users\/|\/home\/)[^/\n\r"'`<>]+$/u;
const EXACT_WIN_HOME_RE = /^[A-Za-z]:(\\{1,4})Users\1[^\\\n\r"'`<>]+$/u;

export function scrubHomePaths(text: string): string {
	if (EXACT_UNIX_HOME_RE.test(text) || EXACT_WIN_HOME_RE.test(text)) {
		return "~";
	}
	return text
		.replace(QUOTED_UNIX_HOME_RE, "~")
		.replace(QUOTED_WIN_HOME_RE, "~")
		.replace(UNIX_HOME_WITH_SUBPATH_RE, (_full, _first: string, second: string | undefined) => {
			if (second !== undefined && HOME_PATH_PROSE_STOPWORDS.has(second.toLowerCase())) {
				return `~ ${second}`;
			}
			return "~";
		})
		.replace(
			WIN_HOME_WITH_SUBPATH_RE,
			(_full, _sep: string, _first: string, second: string | undefined) => {
				if (second !== undefined && HOME_PATH_PROSE_STOPWORDS.has(second.toLowerCase())) {
					return `~ ${second}`;
				}
				return "~";
			},
		)
		.replace(UNIX_HOME_BARE_RE, "~")
		.replace(WIN_HOME_BARE_RE, "~");
}

export function scrubPath(
	path: string,
	redactor: Pick<RedactorService, "diagnostic">,
	workspace?: string,
): string {
	let candidate = path;
	if (workspace) {
		const rel = relative(resolve(workspace), resolve(workspace, path));
		if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
			candidate = rel || ".";
		}
	}
	const normalized = scrubHomePaths(candidate);
	return redactor.diagnostic(normalized);
}

function diagnosticJsonLine(
	line: string,
	redactor: Pick<RedactorService, "diagnostic">,
	embedded: boolean,
): string {
	if (!/^\s*[[{]/u.test(line)) return line;
	let value: RedactionValue;
	try {
		value = JSON.parse(line) as RedactionValue;
	} catch {
		return line;
	}
	const clean = redactor.diagnostic(value);
	if (
		embedded &&
		clean !== null &&
		typeof clean === "object" &&
		!Array.isArray(clean) &&
		"err" in clean
	) {
		const errVal = clean.err;
		if (
			errVal !== null &&
			typeof errVal === "object" &&
			!Array.isArray(errVal) &&
			"message" in errVal &&
			typeof errVal.message === "string"
		) {
			const message = diagnosticJsonLine(errVal.message, redactor, false);
			if (message !== errVal.message) {
				return JSON.stringify({ ...clean, err: { ...errVal, message } });
			}
		}
	}
	const redacted = JSON.stringify(clean);
	return redacted === JSON.stringify(value) ? line : redacted;
}

export function diagnosticText(
	text: string,
	redactor: Pick<RedactorService, "diagnostic">,
): string {
	return redactor
		.diagnostic(text)
		.split("\n")
		.map((line) => diagnosticJsonLine(line, redactor, true))
		.join("\n");
}

const MAIL_CODE_LABEL = String.raw`\b(?:(?:one[ -]time|verification|security|authentication|sign[ -]?in|log[ -]?in|confirmation|access|two[ -]factor)(?:[ -](?:verification|security))?[ -](?:code|passcode|password|pin)|OTP|passcode)(?![a-z])`;
const MAIL_CODE_CORE = String.raw`(?:[A-Z\d]{3}-[A-Z\d]{3}|(?=[A-Z\d -]{3,12}\d)(?:[A-Z\d]{2,5}[ -][A-Z\d]{2,5}|[A-Z\d]{4,10}))`;
const MAIL_CODE_LABEL_GLOBAL_RE = new RegExp(MAIL_CODE_LABEL, "giu");
const MAIL_CODE_AFTER_RE = new RegExp(
	String.raw`^(?:\s+(?:is|was))?[ \t]*[:#=-]?[ \t]*` + MAIL_CODE_CORE + String.raw`\b`,
	"iu",
);
const MAIL_CODE_BEFORE_RE = new RegExp(
	`(?:^|[^A-Za-z0-9])(${MAIL_CODE_CORE}${String.raw`[ \t]+(?:is[ \t]+)?(?:your[ \t]+)?)$`}`,
	"iu",
);
const MAIL_LINKS_RE = /https?:\/\/[^\s<>"']+/giu;
const MAIL_AUTH_URL_TEST_RE =
	/(?:[?&#](?:reset_password_token|oobCode|token_hash|magic_link_token)=[^&\s<>"']+|\/(?:auth\/v1\/verify|login-actions\/action-token|passwords?\/reset|reset-password|magic-?link|passwordless\/verify_redirect|signin\/verify)(?:[/?#]|$))/iu;
const MAIL_STANDALONE_CODE_RE = /^(?:[A-Z\d]{3}[- ][A-Z\d]{3}|\d{4,10})$/u;
const MAIL_CONTEXT_RE = new RegExp(MAIL_CODE_LABEL, "iu");
const MAIL_LINK_CONTEXT_RE =
	/\b(?:magic (?:link|sign[ -]?in)|password (?:reset|recovery)|reset (?:your |my |the )?password|(?:sign[ -]?in|log[ -]?in) link)\b/iu;

function findMailRanges(text: string, isAuth: boolean): CredentialRange[] {
	const ranges: CredentialRange[] = [];
	for (const match of text.matchAll(MAIL_CODE_LABEL_GLOBAL_RE)) {
		const labelStart = match.index ?? 0;
		const labelEnd = labelStart + match[0].length;
		const afterWindow = text.slice(labelEnd, labelEnd + 36);
		const afterMatch = MAIL_CODE_AFTER_RE.exec(afterWindow);
		if (afterMatch) {
			ranges.push({ start: labelStart, end: labelEnd + afterMatch[0].length });
		}
		const beforeOffset = Math.max(0, labelStart - 36);
		const beforeWindow = text.slice(beforeOffset, labelStart);
		const beforeMatch = MAIL_CODE_BEFORE_RE.exec(beforeWindow);
		if (beforeMatch?.[1]) {
			const codeStart = labelStart - beforeMatch[1].length;
			ranges.push({ start: codeStart, end: labelEnd });
		}
	}

	for (const urlMatch of text.matchAll(MAIL_LINKS_RE)) {
		const url = urlMatch[0];
		const start = urlMatch.index ?? 0;
		if (isAuth || MAIL_AUTH_URL_TEST_RE.test(url)) {
			ranges.push({ start, end: start + url.length });
		}
	}

	if (isAuth) {
		let segStart = 0;
		for (let i = 0; i <= text.length; i++) {
			const code = i < text.length ? text.charCodeAt(i) : 10;
			if (code !== 10 && code !== 13 && code !== 60 && code !== 62) continue;
			if (i > segStart) {
				let left = segStart;
				let right = i;
				while (left < right && (text.charCodeAt(left) === 32 || text.charCodeAt(left) === 9)) {
					left += 1;
				}
				while (
					right > left &&
					(text.charCodeAt(right - 1) === 32 || text.charCodeAt(right - 1) === 9)
				) {
					right -= 1;
				}
				const len = right - left;
				if (len >= 4 && len <= 12 && MAIL_STANDALONE_CODE_RE.test(text.slice(left, right))) {
					ranges.push({ start: segStart, end: i });
				}
			}
			segStart = i + 1;
		}
	}

	return ranges;
}

function scrubTextFields<T extends object>(
	value: T,
	fields: readonly (keyof T)[],
	scrub: (input: string) => string,
): T {
	let result = value;
	for (const field of fields) {
		const original = value[field];
		if (typeof original !== "string") continue;
		const text = scrub(original);
		if (text !== original) {
			if (result === value) result = { ...value };
			Object.assign(result, { [field]: text });
		}
	}
	return result;
}

export interface RedactorService {
	readonly register: (
		handle: SecretHandleId,
		value: Redacted.Redacted<string> | string,
		signal?: AbortSignal,
	) => Effect.Effect<RegisteredSecretReceipt, RedactorError>;
	readonly unregister: (handle: SecretHandleId) => Effect.Effect<void>;
	readonly hasRegisteredValues: () => boolean;
	readonly registerPattern: (pattern: RegExp) => void;
	readonly registerDiagnosticKey: (key: string) => void;
	readonly containsCredentialPattern: (text: string) => boolean;
	readonly thread: {
		(value: string): string;
		(value: JsonValue): JsonValue;
		(value: { readonly [key: string]: RedactionValue }): { [key: string]: RedactionValue };
		(value: RedactionValue): RedactionValue;
	};
	readonly diagnostic: {
		(value: string): string;
		(value: JsonValue): JsonValue;
		(value: { readonly [key: string]: RedactionValue }): { [key: string]: RedactionValue };
		(value: RedactionValue): RedactionValue;
	};
	readonly diagnosticText: (text: string) => string;
	readonly threadByteStream: () => ByteRedactionStream;
	readonly threadTextStream: () => TextRedactionStream;
	readonly scrubPath: (path: string, workspace?: string) => string;
	readonly scrubActionPreview: (text: string, maxCodePoints?: number) => ActionPreviewResult;
	readonly scrubMailText: (text: string, subject?: string) => string;
	readonly redactToolResult: <T extends ThreadToolResult>(result: T) => T;
	readonly redactThreadMessage: <T extends ThreadDisplayMessage>(message: T) => T;
	readonly dispose: () => Effect.Effect<void>;
}

export class Redactor extends Context.Service<Redactor, RedactorService>()(
	"@hudson/telemetry/Redactor",
) {}

export function createRedactor(): RedactorService {
	const values = new Map<SecretHandleId, SecretRegistration>();
	const keys = new Set<string>(DEFAULT_DIAGNOSTIC_KEYS);
	const patterns: RegExp[] = [...diagnosticCredentialPatterns];
	let matchers: Partial<Record<"text" | "stream", Matcher>> = {};
	let nextGeneration = 0;

	function registeredMatcher(mode: "text" | "stream"): Matcher | undefined {
		if (values.size === 0) return undefined;
		matchers[mode] ??= compileMatcher(values, mode);
		return matchers[mode];
	}

	function scrubString(
		text: string,
		diagnosticMode: boolean,
		extraRanges?: readonly CredentialRange[],
	): string {
		const root = registeredMatcher("text");
		let hits: Hit[] = [];
		// @guard:registered-redaction
		if (root) hits = registeredHits(text, root);
		if (diagnosticMode) {
			const known = hits.length;
			for (const range of findLinearCredentialRanges(text)) {
				hits.push({
					start: range.start,
					match: { length: range.end - range.start, placeholder: MASKED, generation: 0 },
				});
			}
			for (const found of credentialMatches(text, patterns)) {
				hits.push({
					start: found.index,
					match: { length: found[0].length, placeholder: MASKED, generation: 0 },
				});
			}
			if (extraRanges) {
				for (const range of extraRanges) {
					hits.push({
						start: range.start,
						match: { length: range.end - range.start, placeholder: MASKED, generation: 0 },
					});
				}
			}
			if (hits.length > known) {
				hits.sort(compareHits);
			}
		}
		return substitute(text, hits);
	}

	function transform(value: RedactionValue, diagnosticMode: boolean): RedactionValue {
		if (typeof value === "string") return scrubString(value, diagnosticMode);
		if (value === null || typeof value !== "object") return value;
		const result = copyContainer(value);
		const pending: { readonly input: Container; readonly output: Destination }[] = [
			{ input: value, output: result },
		];
		for (let frame = pending.pop(); frame; frame = pending.pop()) {
			if (Array.isArray(frame.input)) {
				const outArr = frame.output as RedactionValue[];
				for (let i = 0; i < frame.input.length; i++) {
					const item = frame.input[i] as RedactionValue;
					if (item !== null && typeof item === "object") {
						const child = copyContainer(item);
						pending.push({ input: item, output: child });
						outArr.push(child);
					} else {
						outArr.push(typeof item === "string" ? scrubString(item, diagnosticMode) : item);
					}
				}
				continue;
			}
			const outObj = frame.output as Record<string, RedactionValue>;
			for (const [key, item] of Object.entries(frame.input)) {
				let replacement: RedactionValue;
				if (diagnosticMode && keys.has(key.toLowerCase())) {
					replacement = MASKED;
				} else if (item !== null && typeof item === "object") {
					const child = copyContainer(item);
					pending.push({ input: item, output: child });
					replacement = child;
				} else {
					replacement = typeof item === "string" ? scrubString(item, diagnosticMode) : item;
				}
				Object.defineProperty(outObj, scrubString(key, diagnosticMode), {
					value: replacement,
					enumerable: true,
					configurable: true,
					writable: true,
				});
			}
		}
		return result;
	}

	function threadImpl(value: string): string;
	function threadImpl(value: JsonValue): JsonValue;
	function threadImpl(value: { readonly [key: string]: RedactionValue }): {
		[key: string]: RedactionValue;
	};
	function threadImpl(value: RedactionValue): RedactionValue;
	function threadImpl(value: RedactionValue): RedactionValue {
		// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): identity fast-path when zero secrets are registered
		return values.size > 0 ? transform(value, false) : value;
	}

	function diagnosticImpl(value: string): string;
	function diagnosticImpl(value: JsonValue): JsonValue;
	function diagnosticImpl(value: { readonly [key: string]: RedactionValue }): {
		[key: string]: RedactionValue;
	};
	function diagnosticImpl(value: RedactionValue): RedactionValue;
	function diagnosticImpl(value: RedactionValue): RedactionValue {
		return transform(value, true);
	}

	const service: RedactorService = {
		register(handle, input, signal) {
			return Effect.try({
				try: () => {
					if (signal?.aborted) {
						throw new RedactorError({
							code: "aborted",
							message: "Secret registration aborted",
							cause: signal.reason,
						});
					}
					const raw = Redacted.isRedacted(input) ? Redacted.value(input) : input;
					if (typeof raw !== "string" || raw.length === 0 || !raw.isWellFormed()) {
						throw new RedactorError({
							code: "invalid_secret",
							message: "Expected a nonempty well-formed UTF-8 secret",
						});
					}
					const bytes = new TextEncoder().encode(raw);
					const digest = sha256(bytes);
					const hexDigest = hexEncode(digest);
					const byteLength = bytes.byteLength;
					const forms = encodedForms(raw, bytes);
					zeroize(bytes);
					zeroize(digest);
					if (signal?.aborted) {
						throw new RedactorError({
							code: "aborted",
							message: "Secret registration aborted",
							cause: signal.reason,
						});
					}
					const previous = values.get(handle);
					if (previous) {
						Redacted.wipeUnsafe(previous.redacted);
					}
					const generation = ++nextGeneration;
					const stored = Redacted.make(raw, { label: handle });
					values.set(handle, { handle, redacted: stored, generation, forms });
					matchers = {};
					return { handle, sha256: hexDigest, length: byteLength };
				},
				catch: (error) =>
					error instanceof RedactorError
						? error
						: new RedactorError({
								code: "invalid_secret",
								message: error instanceof Error ? error.message : String(error),
								cause: error,
							}),
			});
		},

		unregister(handle) {
			return Effect.sync(() => {
				const existing = values.get(handle);
				if (existing) {
					Redacted.wipeUnsafe(existing.redacted);
					values.delete(handle);
					matchers = {};
				}
			});
		},

		hasRegisteredValues: () => values.size > 0,

		registerPattern(pattern: RegExp): void {
			const flags = `${pattern.flags.replace(/[gy]/gu, "")}g`;
			patterns.push(new RegExp(pattern.source, flags));
		},

		registerDiagnosticKey(key: string): void {
			keys.add(key.toLowerCase());
		},

		containsCredentialPattern: (text: string): boolean =>
			findPemRanges(text).length > 0 || !credentialMatches(text, patterns).next().done,

		thread: threadImpl,
		diagnostic: diagnosticImpl,

		diagnosticText: (text: string): string => diagnosticText(text, service),

		threadByteStream: (): ByteRedactionStream =>
			createByteRedactionStream(() => registeredMatcher("stream")),

		threadTextStream: (): TextRedactionStream =>
			createTextRedactionStream(
				() => registeredMatcher("stream"),
				() => values.size > 0,
			),

		scrubPath: (path: string, workspace?: string): string => scrubPath(path, service, workspace),

		scrubActionPreview: (
			text: string,
			maxCodePoints = ACTION_PREVIEW_MAX_CODE_POINTS,
		): ActionPreviewResult => scrubActionPreview(text, service, maxCodePoints),

		scrubMailText(text: string, subject = ""): string {
			const isAuth =
				MAIL_CONTEXT_RE.test(subject) ||
				MAIL_LINK_CONTEXT_RE.test(subject) ||
				MAIL_LINK_CONTEXT_RE.test(text);
			return scrubString(text, true, findMailRanges(text, isAuth));
		},

		redactToolResult<T extends ThreadToolResult>(result: T): T {
			if (values.size === 0) return result;
			const scrub = (s: string) => threadImpl(s);
			const blocks = result.output?.map((block) =>
				block.type === "text"
					? scrubTextFields(block, ["text", "textSignature"], scrub)
					: scrubTextFields(block, ["data", "mimeType"], scrub),
			);
			const control = result.control
				? scrubTextFields(result.control, ["handoff"], scrub)
				: undefined;
			return {
				...result,
				...(blocks?.some((b, idx) => b !== result.output?.[idx]) ? { output: blocks } : {}),
				...(result.details !== undefined ? { details: threadImpl(result.details) } : {}),
				...(result.structuredOutput !== undefined
					? { structuredOutput: threadImpl(result.structuredOutput) }
					: {}),
				...(result.diagnostics
					? {
							diagnostics: result.diagnostics.map((row) =>
								scrubTextFields(row, ["code", "message"], scrub),
							),
						}
					: {}),
				...(control
					? {
							control: {
								...control,
								...(control.addTools
									? { addTools: control.addTools.map((name) => threadImpl(name)) }
									: {}),
							},
						}
					: {}),
			};
		},

		redactThreadMessage<T extends ThreadDisplayMessage>(message: T): T {
			if (values.size === 0) return message;
			const scrub = (s: string) => threadImpl(s);
			const base = scrubTextFields(
				message,
				["responseId", "responseModel", "providerThinkingLevel", "rawStopReason", "errorMessage"],
				scrub,
			);
			const content = message.content.map((block): ThreadDisplayBlock => {
				if (block.type === "text") {
					return scrubTextFields(block, ["text", "textSignature"], scrub);
				}
				if (block.type === "thinking") {
					return scrubTextFields(block, ["thinking", "thinkingSignature"], scrub);
				}
				if (block.type === "image") {
					return scrubTextFields(block, ["data", "mimeType"], scrub);
				}
				return {
					...scrubTextFields(
						block,
						["id", "name", "namespace", "argumentsError", "thoughtSignature"],
						scrub,
					),
					arguments: threadImpl(block.arguments),
				};
			});
			const diagnostics = message.diagnostics?.map(
				(row): ThreadDisplayDiagnostic => ({
					...scrubTextFields(row, ["type"], scrub),
					...(row.error
						? { error: scrubTextFields(row.error, ["name", "code", "message", "stack"], scrub) }
						: {}),
					...(row.details !== undefined ? { details: threadImpl(row.details) } : {}),
				}),
			);
			return {
				...base,
				content,
				...(diagnostics !== undefined ? { diagnostics } : {}),
			};
		},

		dispose() {
			return Effect.sync(() => {
				for (const entry of values.values()) {
					Redacted.wipeUnsafe(entry.redacted);
				}
				values.clear();
				matchers = {};
			});
		},
	};

	return service;
}

export function makeRedactor(): Effect.Effect<RedactorService, never, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.sync(() => createRedactor()),
		(redactor) => redactor.dispose(),
	);
}

export const RedactorLive: Layer.Layer<Redactor> = Layer.effect(Redactor, makeRedactor());

export function redactMailText(
	text: string,
	subject = "",
	redactor?: Pick<RedactorService, "scrubMailText">,
): string {
	return (redactor ?? createRedactor()).scrubMailText(text, subject);
}
