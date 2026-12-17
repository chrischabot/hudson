import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { RefusalSignal } from "./refusals.ts";

const MAX_SNAPSHOT_BYTES = 256 * 1024;
const MIN_PAGE_LIMIT = 1;
const MAX_PAGE_LIMIT = 200;
export const MAX_PHONE_SHELL_BYTES = 768;
export const MAX_SHELLS_PER_PUBLICATION = 50;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function utf8ByteLength(text: string): number {
	return utf8Encoder.encode(text).byteLength;
}

export interface AudienceScopedRecord {
	readonly id: string;
	readonly audience: readonly string[];
	readonly payload: unknown;
}

export function isAudienceVisible(
	recordAudience: readonly string[],
	callerAudience: readonly string[],
): boolean {
	if (recordAudience.includes("*") || callerAudience.includes("owner")) return true;
	const callerSet = new Set(callerAudience);
	for (const a of recordAudience) {
		if (callerSet.has(a)) return true;
	}
	return false;
}

export interface PageCursorBinding {
	readonly projectId: string;
	readonly view: string;
	readonly asOfSeq: number;
	readonly offset: number;
	readonly query?: string;
	readonly subject?: string;
	readonly period?: string;
	readonly version?: number;
	readonly fragment?: {
		readonly recordId: string;
		readonly fragmentIndex: number;
		readonly totalFragments: number;
		readonly fragmentDigest: string;
	};
}

export interface ProjectedPage<T = unknown> {
	readonly items: readonly T[];
	readonly totalVisible: number;
	readonly asOfSeq: number;
	readonly bytes: number;
	readonly nextCursor: PageCursorBinding | null;
	readonly fragment?: {
		readonly recordId: string;
		readonly fragmentIndex: number;
		readonly totalFragments: number;
		readonly chunk: string;
		readonly fragmentDigest: string;
	};
}

function splitUtf8IntoChunks(bytes: Uint8Array, maxChunkBytes: number): readonly Uint8Array[] {
	const budget = Math.max(4, maxChunkBytes);
	const chunks: Uint8Array[] = [];
	let pos = 0;
	while (pos < bytes.byteLength) {
		let end = Math.min(bytes.byteLength, pos + budget);
		// invariant(AD-26/Projection): split strictly on UTF-8 code-point boundaries so multi-byte CJK/emoji sequences are never bisected.
		while (end > pos && end < bytes.byteLength && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
			end -= 1;
		}
		if (end === pos) {
			end = Math.min(bytes.byteLength, pos + 1);
			while (end < bytes.byteLength && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
				end += 1;
			}
		}
		chunks.push(bytes.subarray(pos, end));
		pos = end;
	}
	return chunks;
}

export function projectAudienceBoundedPage(input: {
	readonly records: readonly AudienceScopedRecord[];
	readonly callerAudience: readonly string[];
	readonly binding: Omit<PageCursorBinding, "offset" | "fragment">;
	readonly cursor?: PageCursorBinding;
	readonly limit?: number;
	readonly maxBytes?: number;
}): ProjectedPage {
	const limit = Math.max(MIN_PAGE_LIMIT, Math.min(MAX_PAGE_LIMIT, input.limit ?? 50));
	const maxBytes = Math.min(
		MAX_SNAPSHOT_BYTES,
		Math.max(256, input.maxBytes ?? MAX_SNAPSHOT_BYTES),
	);

	if (input.cursor !== undefined) {
		if (
			input.cursor.projectId !== input.binding.projectId ||
			input.cursor.view !== input.binding.view ||
			input.cursor.query !== input.binding.query ||
			input.cursor.subject !== input.binding.subject ||
			input.cursor.period !== input.binding.period
		) {
			throw new RefusalSignal("stale_context", {
				detail: "Cursor binding does not match requested project/view/query parameters.",
				current: { expectedView: input.binding.view, asOfSeq: input.binding.asOfSeq },
			});
		}
	}

	// invariant(AD-26/061): filter audience strictly before counting, snippetizing, or paging.
	const visible = input.records.filter((r) => isAudienceVisible(r.audience, input.callerAudience));
	const offset = input.cursor?.offset ?? 0;

	const slice = visible.slice(offset, offset + limit);
	const first = slice[0];
	if (!first) {
		return {
			items: [],
			totalVisible: visible.length,
			asOfSeq: input.binding.asOfSeq,
			bytes: 2,
			nextCursor: null,
		};
	}

	const continuationReserve = 256;
	const itemBudget = Math.max(128, maxBytes - continuationReserve);

	const firstBytes = utf8Encoder.encode(canonicalJson(first.payload));
	if (firstBytes.byteLength > itemBudget) {
		const chunkBudget = Math.max(64, itemBudget - 128);
		const chunks = splitUtf8IntoChunks(firstBytes, chunkBudget);
		const totalFragments = chunks.length;
		const fragIndex =
			input.cursor?.fragment?.recordId === first.id ? input.cursor.fragment.fragmentIndex : 0;
		const chunkBytes = chunks[fragIndex];
		if (!chunkBytes) {
			throw new RefusalSignal("stale_context", {
				detail: `Fragment index ${fragIndex} out of range (total ${totalFragments}).`,
			});
		}
		const chunk = utf8Decoder.decode(chunkBytes);
		const fragmentDigest = hexEncode(sha256(firstBytes));
		const hasMoreFragments = fragIndex + 1 < totalFragments;
		const nextCursor: PageCursorBinding | null = hasMoreFragments
			? {
					...input.binding,
					offset,
					fragment: {
						recordId: first.id,
						fragmentIndex: fragIndex + 1,
						totalFragments,
						fragmentDigest,
					},
				}
			: offset + 1 < visible.length
				? { ...input.binding, offset: offset + 1 }
				: null;

		return {
			items: [],
			totalVisible: visible.length,
			asOfSeq: input.binding.asOfSeq,
			bytes: chunkBytes.byteLength,
			nextCursor,
			fragment: {
				recordId: first.id,
				fragmentIndex: fragIndex,
				totalFragments,
				chunk,
				fragmentDigest,
			},
		};
	}

	const accepted: unknown[] = [];
	let usedBytes = 2;
	for (const rec of slice) {
		const recBytes = utf8ByteLength(canonicalJson(rec.payload)) + 1;
		if (accepted.length > 0 && usedBytes + recBytes > itemBudget) {
			break;
		}
		accepted.push(rec.payload);
		usedBytes += recBytes;
	}
	const nextOffset = offset + accepted.length;
	const nextCursor: PageCursorBinding | null =
		nextOffset < visible.length ? { ...input.binding, offset: nextOffset } : null;

	return {
		items: accepted,
		totalVisible: visible.length,
		asOfSeq: input.binding.asOfSeq,
		bytes: usedBytes,
		nextCursor,
	};
}

export function reassembleRecordFragments(
	fragments: readonly {
		readonly recordId: string;
		readonly fragmentIndex: number;
		readonly totalFragments: number;
		readonly chunk: string;
		readonly fragmentDigest: string;
	}[],
): { readonly recordId: string; readonly payload: unknown; readonly verified: boolean } {
	const sorted = [...fragments].sort((a, b) => a.fragmentIndex - b.fragmentIndex);
	const first = sorted[0];
	if (!first) {
		throw new RefusalSignal("invalid_args", { detail: "No fragments provided for reassembly." });
	}
	const expectedTotal = first.totalFragments;
	const recordId = first.recordId;
	const expectedDigest = first.fragmentDigest;
	if (sorted.length !== expectedTotal) {
		throw new RefusalSignal("invalid_sequence", {
			detail: `Expected ${expectedTotal} fragments, received ${sorted.length}.`,
		});
	}
	for (const [i, fragment] of sorted.entries()) {
		if (fragment.fragmentIndex !== i || fragment.recordId !== recordId) {
			throw new RefusalSignal("invalid_sequence", {
				detail: "Missing or mismatched fragment index.",
			});
		}
	}
	const combined = sorted.map((f) => f.chunk).join("");
	const actualDigest = hexEncode(sha256(utf8Encoder.encode(combined)));
	const verified = actualDigest === expectedDigest;
	return {
		recordId,
		payload: JSON.parse(combined) as unknown,
		verified,
	};
}

interface DirectoryAuthorityVersion {
	readonly homeEpoch: number;
	readonly sourceSeq: number;
	readonly sourceKind: "home" | "rich" | "shell";
}

export function compareDirectoryAuthority(
	candidate: DirectoryAuthorityVersion,
	current: DirectoryAuthorityVersion,
): number {
	if (candidate.homeEpoch !== current.homeEpoch) {
		return candidate.homeEpoch > current.homeEpoch ? 1 : -1;
	}
	if (candidate.sourceSeq !== current.sourceSeq) {
		return candidate.sourceSeq > current.sourceSeq ? 1 : -1;
	}
	const rank = (k: "home" | "rich" | "shell"): number => (k === "home" ? 3 : k === "rich" ? 2 : 1);
	const diff = rank(candidate.sourceKind) - rank(current.sourceKind);
	return diff === 0 ? 0 : diff > 0 ? 1 : -1;
}

export interface PhoneProjectShell {
	readonly id: string;
	readonly name: string;
	readonly status: string;
	readonly homeHostId: string;
	readonly homeEpoch: number;
	readonly sourceSeq: number;
	readonly shellRevision: number;
	readonly attentionCount: number;
	readonly headline: string;
}

function truncateUtf8ToBytes(value: string, maxBytes: number): string {
	if (utf8ByteLength(value) <= maxBytes) return value;
	let low = 0;
	let high = value.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const candidate = value.slice(0, mid);
		if (utf8ByteLength(candidate) <= maxBytes) low = mid;
		else high = mid - 1;
	}
	return value.slice(0, low);
}

export function buildBoundedPhoneShell(input: PhoneProjectShell): {
	readonly shell: PhoneProjectShell;
	readonly json: string;
	readonly bytes: number;
} {
	let name = truncateUtf8ToBytes(input.name, 96);
	let headline = truncateUtf8ToBytes(input.headline, 240);
	const make = (): PhoneProjectShell => ({
		id: input.id,
		name,
		status: input.status,
		homeHostId: input.homeHostId,
		homeEpoch: input.homeEpoch,
		sourceSeq: input.sourceSeq,
		shellRevision: input.shellRevision,
		attentionCount: input.attentionCount,
		headline,
	});
	let shell = make();
	let json = canonicalJson(shell);
	let bytes = utf8ByteLength(json);
	while (bytes > MAX_PHONE_SHELL_BYTES && (headline.length > 0 || name.length > 16)) {
		if (headline.length > 0) {
			headline = truncateUtf8ToBytes(headline, Math.max(0, utf8ByteLength(headline) - 32));
		} else {
			name = truncateUtf8ToBytes(name, Math.max(16, utf8ByteLength(name) - 16));
		}
		shell = make();
		json = canonicalJson(shell);
		bytes = utf8ByteLength(json);
	}
	if (bytes > MAX_PHONE_SHELL_BYTES) {
		throw new RefusalSignal("message_too_long", {
			detail: `Phone shell (${bytes} bytes) exceeds 768-byte ceiling.`,
		});
	}
	return { shell, json, bytes };
}

export interface DirectoryPublicationBatch {
	readonly batchIndex: number;
	readonly totalBatches: number;
	readonly shells: readonly PhoneProjectShell[];
	readonly digest: string;
}

export function partitionPhoneShellPublication(
	shells: readonly PhoneProjectShell[],
): readonly DirectoryPublicationBatch[] {
	const normalized = shells.map((s) => buildBoundedPhoneShell(s).shell);
	const batches: DirectoryPublicationBatch[] = [];
	const totalBatches = Math.max(1, Math.ceil(normalized.length / MAX_SHELLS_PER_PUBLICATION));
	for (let i = 0; i < totalBatches; i++) {
		const chunk = normalized.slice(
			i * MAX_SHELLS_PER_PUBLICATION,
			(i + 1) * MAX_SHELLS_PER_PUBLICATION,
		);
		const digest = hexEncode(sha256(utf8Encoder.encode(canonicalJson(chunk))));
		batches.push({
			batchIndex: i,
			totalBatches,
			shells: chunk,
			digest,
		});
	}
	return batches;
}
