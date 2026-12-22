import { Buffer } from "node:buffer";
import { zeroize } from "@hudson/protocol/crypto";

export interface CredentialRange {
	readonly start: number;
	readonly end: number;
}

export interface ByteRedactionStream {
	readonly push: (chunk: Uint8Array) => Uint8Array;
	readonly flush: () => Uint8Array;
}

export interface TextRedactionStream {
	readonly push: (chunk: string) => string;
	readonly flush: () => string;
}

export interface Replacement {
	readonly length: number;
	readonly placeholder: string;
	readonly generation: number;
}

export class TrieState {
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

export interface Matcher {
	readonly root: TrieState;
	readonly maxLength: number;
	readonly prefilter: readonly [string, Replacement][];
}

export function preferReplacement(
	current: Replacement | undefined,
	candidate: Replacement,
): Replacement {
	if (!current) return candidate;
	if (candidate.length !== current.length)
		return candidate.length > current.length ? candidate : current;
	return candidate.generation >= current.generation ? candidate : current;
}

export function advanceState(root: TrieState, state: TrieState, unit: number): TrieState {
	let cursor = state;
	while (cursor !== root && !cursor.edges.has(unit)) cursor = cursor.failure;
	return cursor.edges.get(unit) ?? root;
}

interface StreamCursor {
	readonly matcher: Matcher;
	state: TrieState;
	startsBefore: number;
}

const emitPieces = (pieces: readonly Uint8Array[], copySingle: boolean): Uint8Array =>
	pieces.length === 0
		? new Uint8Array(0)
		: pieces.length > 1
			? Buffer.concat(pieces)
			: copySingle
				? Buffer.from(pieces[0] as Uint8Array)
				: (pieces[0] as Uint8Array);

export function createRegisteredByteRedactionStream(
	current: () => Matcher | undefined,
): ByteRedactionStream {
	let active: StreamCursor | undefined;
	let retiring: StreamCursor[] = [];
	const hits = new Map<number, Replacement>();
	let emitted = 0;
	let covered = 0;
	let carry = Buffer.alloc(0);
	let used = 0;

	const scan = (cursor: StreamCursor, bytes: Uint8Array, offset: number): void => {
		for (let i = 0; i < bytes.length; i++) {
			const byte = bytes[i];
			if (byte === undefined) continue;
			cursor.state = advanceState(cursor.matcher.root, cursor.state, byte);
			for (let node: TrieState | undefined = cursor.state; node !== undefined; node = node.output) {
				const match = node.exactMatch;
				if (!match) continue;
				const start = offset + i + 1 - match.length;
				if (start < cursor.startsBefore) hits.set(start, preferReplacement(hits.get(start), match));
			}
		}
	};

	const process = (bytes: Uint8Array, final: boolean): Uint8Array => {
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
			if (active && used > 0) scan(active, carry.subarray(0, used), emitted);
		}
		if (active && bytes.length > 0) scan(active, bytes, offset);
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
		const appendPlain = (start: number, stop: number) => {
			if (start < offset && start < stop)
				pieces.push(carry.subarray(start - emitted, Math.min(offset, stop) - emitted));
			if (stop > offset && stop > start)
				pieces.push(bytes.subarray(Math.max(start - offset, 0), stop - offset));
		};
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
		const output = emitPieces(pieces, used > 0);
		const retained = Math.max(0, offset - safe);
		if (pending > carry.length || carry.length > bound) {
			const expanded = Buffer.alloc(Math.min(bound, Math.max(pending, carry.length * 2)));
			if (retained > 0) carry.copy(expanded, 0, used - retained, used);
			// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): zero released carry buffers so partial secrets do not linger in memory
			zeroize(carry);
			carry = expanded;
		} else if (retained > 0 && safe > emitted) {
			carry.copyWithin(0, used - retained, used);
		}
		if (pending > retained) carry.set(bytes.subarray(bytes.length - pending + retained), retained);
		if (used > pending && carry.length > 0) carry.fill(0, pending, Math.min(carry.length, used));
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
	};

	return {
		push: (chunk) => (chunk.length > 0 ? process(chunk, false) : chunk),
		flush: () => process(new Uint8Array(0), true),
	};
}

const PEM_BEGIN_PREFIX = "-----BEGIN ";
const PEM_END_PREFIX = "-----END ";
const PEM_DASHES = "-----";
const PEM_LABEL_RE = /^[A-Z0-9][A-Z0-9 -]{0,63}$/u;
const PEM_HEADER_RE = /^(?:Proc-Type:|DEK-Info:|Version:|Comment:|Hash:)/u;
const PEM_B64_RE = /^[A-Za-z0-9+/=\\]{4,}$/u;
const REDACTED_BYTES = Buffer.from("[REDACTED]", "ascii");
const MAX_PEM_CARRY_BYTES = 32 * 1024;
const MAX_TOKEN_HOLD_BYTES = 4 * 1024;

const isUrlStop = (c: number) =>
	c <= 32 || c === 34 || c === 39 || c === 60 || c === 62 || c === 96;

function findPemRangesLinear(text: string): CredentialRange[] {
	if (!text.includes(PEM_BEGIN_PREFIX)) return [];
	const ranges: CredentialRange[] = [];
	for (let scan = 0; scan < text.length; ) {
		const beginIdx = text.indexOf(PEM_BEGIN_PREFIX, scan);
		if (beginIdx === -1) break;
		const labelStart = beginIdx + PEM_BEGIN_PREFIX.length;
		const dashesIdx = text.indexOf(PEM_DASHES, labelStart);
		if (
			dashesIdx === -1 ||
			dashesIdx - labelStart > 64 ||
			!PEM_LABEL_RE.test(text.slice(labelStart, dashesIdx))
		) {
			scan = labelStart;
			continue;
		}
		const headerEnd = dashesIdx + PEM_DASHES.length;
		const nextBegin = text.indexOf(PEM_BEGIN_PREFIX, headerEnd);
		const limit = nextBegin === -1 ? text.length : nextBegin;
		const endMarker = `${PEM_END_PREFIX}${text.slice(labelStart, dashesIdx)}${PEM_DASHES}`;
		const endIdx = text.indexOf(endMarker, headerEnd);
		let rangeEnd = headerEnd;
		if (endIdx !== -1 && endIdx < limit) rangeEnd = endIdx + endMarker.length;
		else {
			const jsonSep =
				["\\\\r\\\\n", "\\\\n", "\\r\\n", "\\n"].find((s) => text.startsWith(s, headerEnd)) ?? "";
			let cur = headerEnd + jsonSep.length;
			if (!jsonSep && cur < limit && text.charCodeAt(cur) === 13) cur += 1;
			if (!jsonSep && cur < limit && text.charCodeAt(cur) === 10) cur += 1;
			for (let sawHdr = false, sawBlank = false; cur < limit; ) {
				const sepIdx = jsonSep ? text.indexOf(jsonSep, cur) : text.indexOf("\n", cur);
				const qIdx = jsonSep ? text.indexOf('"', cur) : -1;
				const rawEnd = sepIdx === -1 || sepIdx >= limit ? limit : sepIdx;
				const segEnd = qIdx !== -1 && qIdx < rawEnd ? qIdx : rawEnd;
				const nextCur =
					segEnd === qIdx
						? qIdx
						: sepIdx === -1 || sepIdx >= limit
							? limit
							: sepIdx + (jsonSep ? jsonSep.length : 1);
				const trimmed = text.slice(cur, segEnd).trim();
				if (!trimmed) {
					if (sawHdr && !sawBlank && nextCur > segEnd) {
						sawBlank = true;
						cur = nextCur;
						continue;
					}
					break;
				}
				if (PEM_HEADER_RE.test(trimmed)) sawHdr = true;
				else if (!PEM_B64_RE.test(trimmed)) break;
				rangeEnd = segEnd;
				if (nextCur === segEnd) break;
				cur = nextCur;
			}
		}
		ranges.push({ start: beginIdx, end: rangeEnd });
		scan = Math.max(rangeEnd, headerEnd);
	}
	return ranges;
}

const STREAM_TOKEN_PATTERNS: readonly RegExp[] = [
	/\bBearer[ \t]+[A-Za-z0-9+._~/-]+=*/giu,
	/(?<![A-Za-z0-9_])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/gu,
	/[A-Za-z][A-Za-z0-9+.-]{0,15}:\/\/[^\s<>"'/@:]+:[^\s<>"'/@]+@[^\s<>"']+/gu,
	/http:\/\/(?:localhost|127\.0\.0\.1):\d+\/[^\s<>"']*\?(?:[^#\s<>"']*&)?(?:code|state|token|access_token|id_token)=[^\s<>"']+/giu,
	/(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]+|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9]+|(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9]{8,}|xox[abprs]-[A-Za-z0-9-]+|ya29\.[A-Za-z0-9._-]{20,}|1\/\/0[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})/gu,
	/(?:aws[_-]?secret[_-]?access[_-]?key|awsSecretAccessKey)\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}["']?|https:\/\/(?:accounts\.google\.com\/o\/oauth2\/[^\s<>"']+|antigravity\.google\/oauth-callback[^\s<>"']*)/giu,
];

const STARTER_KEYWORDS =
	"-----BEGIN ,eyJ,Bearer,bearer,sk-,sk_,rk_,pk_,whsec_,AKIA,ASIA,aws,ghp_,gho_,ghu_,ghs_,ghr_,github_pat_,glpat-,npm_,xox,ya29.,1//0,AIza,http".split(
		",",
	);

function findTrailingHoldStart(text: string): number {
	const len = text.length;
	if (len === 0) return len;
	const pemBegin = text.lastIndexOf(PEM_BEGIN_PREFIX);
	if (
		pemBegin >= 0 &&
		text.indexOf(PEM_END_PREFIX, pemBegin) === -1 &&
		len - pemBegin < MAX_PEM_CARRY_BYTES
	)
		return pemBegin;
	const bearer = /\bBearer[ \t]+$/iu.exec(text.slice(Math.max(0, len - 64)));
	if (bearer?.index !== undefined) return Math.max(0, len - 64) + bearer.index;
	const aws =
		/(?:aws[_-]?secret[_-]?access[_-]?key|awsSecretAccessKey)\s*[:=]?\s*["']?[A-Za-z0-9/+=]*$/iu.exec(
			text.slice(Math.max(0, len - 128)),
		);
	if (aws?.index !== undefined) return Math.max(0, len - 128) + aws.index;
	let tokStart = len;
	const floor = Math.max(0, len - MAX_TOKEN_HOLD_BYTES);
	while (tokStart > floor && !isUrlStop(text.charCodeAt(tokStart - 1))) tokStart -= 1;
	const tail = text.slice(tokStart);
	if (
		tail.length > 0 &&
		(tail.includes("://") ||
			STARTER_KEYWORDS.some((k) =>
				tail.length <= k.length ? k.startsWith(tail) : tail.startsWith(k),
			))
	) {
		return tokStart;
	}
	const dashIdx = text.lastIndexOf("-");
	return dashIdx >= Math.max(0, len - 16) && PEM_BEGIN_PREFIX.startsWith(text.slice(dashIdx))
		? dashIdx
		: len;
}

export function createPatternByteRedactionStream(): ByteRedactionStream {
	let carry = Buffer.alloc(0);
	const process = (chunk: Uint8Array, final: boolean): Uint8Array => {
		if (!final && chunk.byteLength === 0) return chunk;
		const combined =
			carry.byteLength === 0
				? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
				: chunk.byteLength === 0
					? carry
					: Buffer.concat([carry, chunk]);
		if (combined.byteLength === 0) {
			zeroize(carry);
			carry = Buffer.alloc(0);
			return combined.subarray(0, 0);
		}
		const text = combined.toString("latin1");
		const spans = findPemRangesLinear(text);
		for (const pattern of STREAM_TOKEN_PATTERNS) {
			for (const found of text.matchAll(pattern)) {
				if (found[0].length === 0 || found.index === undefined) continue;
				const m = found[0];
				const prefix = /^Bearer[ \t]+/iu.exec(m)?.[0].length ?? 0;
				const userinfo = /^[A-Za-z][A-Za-z0-9+.-]{0,15}:\/\/([^\s<>"'/@:]+:[^\s<>"'/@]+)@/u.exec(m);
				if (userinfo?.[1]) {
					const offset = m.indexOf("://") + 3;
					spans.push({
						start: found.index + offset,
						end: found.index + offset + userinfo[1].length,
					});
				} else {
					spans.push({ start: found.index + prefix, end: found.index + m.length });
				}
			}
		}
		spans.sort((a, b) => a.start - b.start || b.end - a.end);
		const ranges: CredentialRange[] = [];
		for (const s of spans) {
			const last = ranges[ranges.length - 1];
			if (!last || s.start >= last.end) ranges.push(s);
		}
		let safeEnd = final ? text.length : findTrailingHoldStart(text);
		if (!final)
			for (const r of ranges) if (r.end >= text.length && r.start < safeEnd) safeEnd = r.start;
		const pieces: Uint8Array[] = [];
		let cursor = 0;
		for (const r of ranges) {
			if (r.end > safeEnd) break;
			if (r.start > cursor) pieces.push(combined.subarray(cursor, r.start));
			pieces.push(REDACTED_BYTES);
			cursor = r.end;
		}
		if (safeEnd > cursor) pieces.push(combined.subarray(cursor, safeEnd));
		const output = emitPieces(pieces, carry.byteLength > 0);
		const nextCarry =
			!final && safeEnd < combined.byteLength
				? Buffer.from(combined.subarray(safeEnd))
				: Buffer.alloc(0);
		if (carry.byteLength > 0) zeroize(carry);
		carry = nextCarry;
		return output;
	};
	return { push: (c) => process(c, false), flush: () => process(new Uint8Array(0), true) };
}

export function createByteRedactionStream(registered?: ByteRedactionStream): ByteRedactionStream {
	const pattern = createPatternByteRedactionStream();
	if (!registered) return pattern;
	return {
		push: (chunk) => {
			if (chunk.byteLength === 0) return chunk;
			const first = registered.push(chunk);
			return first.byteLength > 0 ? pattern.push(first) : first;
		},
		flush: () => {
			const tailReg = registered.flush();
			const first = tailReg.byteLength > 0 ? pattern.push(tailReg) : new Uint8Array(0);
			return emitPieces(
				[first, pattern.flush()].filter((p) => p.byteLength > 0),
				false,
			);
		},
	};
}
