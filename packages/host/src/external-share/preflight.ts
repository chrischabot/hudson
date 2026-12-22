import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { containsCredentialPattern, credentialRanges } from "@hudson/telemetry/redact";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

const EXTERNAL_SHARE_MAX_BYTES = 5 * 1024 * 1024;
const EXTERNAL_SHARE_MAX_FILES = 32;

export type ExternalShareTargetKind = "github-gist" | "byo-http";
export type ExternalShareAudience = "secret" | "unlisted" | "public" | "anyone_with_link";
type ExternalShareRedactionMode = "block" | "redact";

export interface ExternalShareFileInput {
	readonly name: string;
	readonly content: string;
	readonly mediaType?: string | undefined;
}

export interface ExternalSharePreflightInput {
	readonly sourceType: "brief" | "artifact" | "thread" | "review";
	readonly sourceId: string;
	readonly artifactDigest: string;
	readonly targetKind: ExternalShareTargetKind;
	readonly targetUrl?: string | undefined;
	readonly allowInsecureLocalhost?: boolean | undefined;
	readonly audience: ExternalShareAudience;
	readonly priorAudience?: ExternalShareAudience | undefined;
	readonly title: string;
	readonly description?: string | undefined;
	readonly files: readonly ExternalShareFileInput[];
	readonly redactionMode?: ExternalShareRedactionMode | undefined;
}

export interface ExternalSharePreflightResult {
	readonly targetKind: ExternalShareTargetKind;
	readonly targetLabel: string;
	readonly audience: ExternalShareAudience;
	readonly audienceWidens: boolean;
	readonly files: readonly ExternalShareFileInput[];
	readonly byteCount: number;
	readonly fileCount: number;
	readonly redactedCount: number;
	readonly payloadSha256: string;
}

class ExternalSharePreflightError extends Data.TaggedError("ExternalSharePreflightError")<{
	readonly phase: 1 | 2 | 3 | 4;
	readonly code:
		| "invalid_target"
		| "ssrf_blocked"
		| "empty_payload"
		| "too_large"
		| "forbidden_filename"
		| "secret_detected";
	readonly message: string;
}> {}

const AUDIENCE_RANK: Readonly<Record<ExternalShareAudience, number>> = {
	secret: 0,
	unlisted: 1,
	anyone_with_link: 2,
	public: 3,
};

const FORBIDDEN_FILENAMES = new Set([
	".env",
	".env.local",
	".env.production",
	".npmrc",
	".pypirc",
	".netrc",
	"id_rsa",
	"id_ed25519",
	"credentials.json",
]);

function stripHostBracketsAndZone(hostname: string): string {
	const trimmed = hostname.trim().toLowerCase();
	const unbracketed =
		trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
	return unbracketed.split("%")[0] ?? unbracketed;
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	const nums: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/u.test(part)) return null;
		const n = Number(part);
		if (n < 0 || n > 255) return null;
		nums.push(n);
	}
	return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

function parseIpv6Hextets(raw: string): readonly number[] | null {
	if (!raw.includes(":")) return null;
	let addr = raw;
	const lastColon = addr.lastIndexOf(":");
	const tail = addr.slice(lastColon + 1);
	if (tail.includes(".")) {
		const octets = parseIpv4Octets(tail);
		if (!octets) return null;
		const hi = ((octets[0] << 8) | octets[1]).toString(16);
		const lo = ((octets[2] << 8) | octets[3]).toString(16);
		addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
	}
	const halves = addr.split("::");
	if (halves.length > 2) return null;
	const parseGroup = (part: string): number[] | null => {
		if (part === "") return [];
		const tokens = part.split(":");
		const out: number[] = [];
		for (const token of tokens) {
			if (!/^[0-9a-f]{1,4}$/iu.test(token)) return null;
			out.push(Number.parseInt(token, 16));
		}
		return out;
	};
	const left = parseGroup(halves[0] ?? "");
	if (!left) return null;
	if (halves.length === 1) {
		return left.length === 8 ? left : null;
	}
	const right = parseGroup(halves[1] ?? "");
	if (!right) return null;
	const missing = 8 - (left.length + right.length);
	if (missing < 1) return null;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function extractMappedIpv4FromIpv6(
	hextets: readonly number[],
): readonly [number, number, number, number] | null {
	const isMapped =
		hextets[0] === 0 &&
		hextets[1] === 0 &&
		hextets[2] === 0 &&
		hextets[3] === 0 &&
		hextets[4] === 0 &&
		(hextets[5] === 0xffff || hextets[5] === 0);
	if (!isMapped) return null;
	const h6 = hextets[6] ?? 0;
	const h7 = hextets[7] ?? 0;
	if (hextets[5] === 0 && h6 === 0 && (h7 === 0 || h7 === 1)) return null;
	return [(h6 >>> 8) & 0xff, h6 & 0xff, (h7 >>> 8) & 0xff, h7 & 0xff];
}

function isPrivateOrMetadataIpv4(octets: readonly [number, number, number, number]): boolean {
	const [a, b] = octets;
	if (a === 0 || a === 10 || a >= 224) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	return false;
}

export function isPrivateOrMetadataHost(hostname: string): boolean {
	const h = stripHostBracketsAndZone(hostname);
	if (h === "metadata.google.internal" || h.endsWith(".internal")) return true;
	const v4 = parseIpv4Octets(h);
	if (v4) return isPrivateOrMetadataIpv4(v4);
	const v6 = parseIpv6Hextets(h);
	if (v6) {
		if (v6.every((n) => n === 0)) return true;
		const mapped = extractMappedIpv4FromIpv6(v6);
		if (mapped) return isPrivateOrMetadataIpv4(mapped);
		const h0 = v6[0] ?? 0;
		if ((h0 & 0xfe00) === 0xfc00) return true;
		if ((h0 & 0xffc0) === 0xfe80) return true;
		if ((h0 & 0xff00) === 0xff00) return true;
	}
	return false;
}

export function isLoopbackHost(hostname: string): boolean {
	const h = stripHostBracketsAndZone(hostname);
	if (h === "localhost" || h.endsWith(".localhost")) return true;
	const v4 = parseIpv4Octets(h);
	if (v4) return v4[0] === 127;
	const v6 = parseIpv6Hextets(h);
	if (v6) {
		const isV6Loopback =
			v6[0] === 0 &&
			v6[1] === 0 &&
			v6[2] === 0 &&
			v6[3] === 0 &&
			v6[4] === 0 &&
			v6[5] === 0 &&
			v6[6] === 0 &&
			v6[7] === 1;
		if (isV6Loopback) return true;
		const mapped = extractMappedIpv4FromIpv6(v6);
		if (mapped) return mapped[0] === 127;
	}
	return false;
}

function validateTargetPhase1(input: ExternalSharePreflightInput): {
	readonly targetLabel: string;
	readonly audienceWidens: boolean;
} {
	if (input.targetKind === "github-gist") {
		if (input.audience === "anyone_with_link") {
			throw new ExternalSharePreflightError({
				phase: 1,
				code: "invalid_target",
				message: "GitHub Gist supports 'secret', 'unlisted', or 'public' audiences.",
			});
		}
	} else {
		if (!input.targetUrl || !URL.canParse(input.targetUrl)) {
			throw new ExternalSharePreflightError({
				phase: 1,
				code: "invalid_target",
				message: "BYO HTTP share requires a valid targetUrl.",
			});
		}
		const parsed = new URL(input.targetUrl);
		if (parsed.username || parsed.password) {
			throw new ExternalSharePreflightError({
				phase: 1,
				code: "invalid_target",
				message: "Target URL must not embed credentials.",
			});
		}
		const loopback = isLoopbackHost(parsed.hostname);
		if (parsed.protocol !== "https:") {
			if (!(input.allowInsecureLocalhost === true && loopback && parsed.protocol === "http:")) {
				throw new ExternalSharePreflightError({
					phase: 1,
					code: "invalid_target",
					message: "BYO HTTP targetUrl must use HTTPS.",
				});
			}
		}
		if (isPrivateOrMetadataHost(parsed.hostname) || (loopback && !input.allowInsecureLocalhost)) {
			throw new ExternalSharePreflightError({
				phase: 1,
				code: "ssrf_blocked",
				message: `Refusing external share to private or loopback host "${parsed.hostname}".`,
			});
		}
	}

	const audienceWidens =
		input.priorAudience !== undefined &&
		AUDIENCE_RANK[input.audience] > AUDIENCE_RANK[input.priorAudience];

	const targetLabel =
		input.targetKind === "github-gist"
			? "GitHub Gist"
			: new URL(input.targetUrl ?? "https://invalid").host;

	return { targetLabel, audienceWidens };
}

const CONFUSABLE_MAP: Readonly<Record<string, string>> = {
	"\u0430": "a",
	"\u0410": "a",
	"\u0432": "b",
	"\u0412": "b",
	"\u0435": "e",
	"\u0415": "e",
	"\u0451": "e",
	"\u0401": "e",
	"\u043a": "k",
	"\u041a": "k",
	"\u043c": "m",
	"\u041c": "m",
	"\u043d": "h",
	"\u041d": "h",
	"\u043e": "o",
	"\u041e": "o",
	"\u0440": "p",
	"\u0420": "p",
	"\u0441": "c",
	"\u0421": "c",
	"\u0442": "t",
	"\u0422": "t",
	"\u0443": "y",
	"\u0423": "y",
	"\u0445": "x",
	"\u0425": "x",
	"\u0456": "i",
	"\u0406": "i",
	"\u03b1": "a",
	"\u03b5": "e",
	"\u03bf": "o",
	"\u03c1": "p",
	"\u03c5": "y",
	"\u03ba": "k",
	"\u03bd": "v",
};

function foldHomoglyphsAndStripInvisible(value: string): string {
	const stripped = value.replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/gu, "");
	const nfkc = stripped.normalize("NFKC");
	let out = "";
	for (const ch of nfkc) {
		out += CONFUSABLE_MAP[ch] ?? ch;
	}
	return out;
}

function decodePercentLayers(raw: string): string {
	let current = raw;
	for (let pass = 0; pass < 2; pass += 1) {
		if (!current.includes("%")) break;
		current = decodeURIComponent(current);
	}
	return current;
}

function validateContentPhase2(input: ExternalSharePreflightInput): {
	readonly files: readonly ExternalShareFileInput[];
	readonly byteCount: number;
} {
	if (input.files.length === 0 || input.files.length > EXTERNAL_SHARE_MAX_FILES) {
		throw new ExternalSharePreflightError({
			phase: 2,
			code: input.files.length === 0 ? "empty_payload" : "too_large",
			message:
				input.files.length === 0
					? "External share must include at least one file."
					: `External share cannot exceed ${EXTERNAL_SHARE_MAX_FILES} files.`,
		});
	}

	let byteCount = 0;
	const cleanFiles: ExternalShareFileInput[] = [];
	for (const file of input.files) {
		const raw = file.name.trim();
		let decoded: string;
		try {
			decoded = decodePercentLayers(raw);
		} catch {
			throw new ExternalSharePreflightError({
				phase: 2,
				code: "forbidden_filename",
				message: `Invalid percent-encoded external share file name: "${file.name}".`,
			});
		}
		const normalized = foldHomoglyphsAndStripInvisible(decoded);
		const segments = normalized.split(/[/\\]+/u).filter((s) => s.length > 0 && s !== ".");
		const rawBase = segments.at(-1) ?? "";
		const base = rawBase.replace(/\.+$/u, "");
		const lower = base.toLowerCase();
		if (
			FORBIDDEN_FILENAMES.has(lower) ||
			lower.startsWith(".env") ||
			lower.startsWith(".git") ||
			lower.endsWith(".pem") ||
			lower.endsWith(".key") ||
			segments.some((s) => {
				const sl = s.replace(/\.+$/u, "").toLowerCase();
				return sl.startsWith(".git") || sl.startsWith(".env") || FORBIDDEN_FILENAMES.has(sl);
			})
		) {
			throw new ExternalSharePreflightError({
				phase: 2,
				code: "forbidden_filename",
				message: `Refusing to publish sensitive file "${base}".`,
			});
		}
		if (
			raw.length === 0 ||
			raw.includes("\0") ||
			decoded.includes("\0") ||
			normalized.includes("\0") ||
			raw.includes("/") ||
			raw.includes("\\") ||
			decoded.includes("/") ||
			decoded.includes("\\") ||
			normalized.includes("/") ||
			normalized.includes("\\") ||
			base.length === 0 ||
			base === "." ||
			base === ".." ||
			segments.some((s) => s === "..")
		) {
			throw new ExternalSharePreflightError({
				phase: 2,
				code: "forbidden_filename",
				message: `Invalid external share file name: "${file.name}".`,
			});
		}
		byteCount += Buffer.byteLength(file.content, "utf8");
		cleanFiles.push({
			name: base,
			content: file.content,
			...(file.mediaType !== undefined ? { mediaType: file.mediaType } : {}),
		});
	}
	if (byteCount === 0) {
		throw new ExternalSharePreflightError({
			phase: 2,
			code: "empty_payload",
			message: "External share files cannot all be empty.",
		});
	}
	if (byteCount > EXTERNAL_SHARE_MAX_BYTES) {
		throw new ExternalSharePreflightError({
			phase: 2,
			code: "too_large",
			message: `External share payload (${byteCount} bytes) exceeds 5 MiB limit.`,
		});
	}
	return { files: cleanFiles, byteCount };
}

function redactTextValue(text: string): { readonly text: string; readonly count: number } {
	const ranges = credentialRanges(text);
	if (ranges.length === 0) return { text, count: 0 };
	let out = "";
	let cursor = 0;
	for (const range of ranges) {
		if (range.start < cursor) continue;
		out += text.slice(cursor, range.start);
		out += "[REDACTED]";
		cursor = range.end;
	}
	out += text.slice(cursor);
	return { text: out, count: ranges.length };
}

function scanSecretsPhase3(
	files: readonly ExternalShareFileInput[],
	title: string,
	description: string | undefined,
	mode: ExternalShareRedactionMode,
): { readonly files: readonly ExternalShareFileInput[]; readonly redactedCount: number } {
	if (containsCredentialPattern(title) || (description && containsCredentialPattern(description))) {
		throw new ExternalSharePreflightError({
			phase: 3,
			code: "secret_detected",
			message: "External share title or description contains a secret or credential pattern.",
		});
	}
	let redactedCount = 0;
	const processed: ExternalShareFileInput[] = [];
	for (const file of files) {
		if (containsCredentialPattern(file.content)) {
			if (mode === "block") {
				throw new ExternalSharePreflightError({
					phase: 3,
					code: "secret_detected",
					message: `External share preflight blocked "${file.name}": detected secret or credential pattern.`,
				});
			}
			const redacted = redactTextValue(file.content);
			redactedCount += redacted.count;
			processed.push({ ...file, content: redacted.text });
		} else {
			processed.push(file);
		}
	}
	return { files: processed, redactedCount };
}

export function runExternalSharePreflight(
	input: ExternalSharePreflightInput,
): Effect.Effect<ExternalSharePreflightResult, ExternalSharePreflightError> {
	return Effect.try({
		try: () => {
			const phase1 = validateTargetPhase1(input);
			const phase2 = validateContentPhase2(input);
			const phase3 = scanSecretsPhase3(
				phase2.files,
				input.title,
				input.description,
				input.redactionMode ?? "block",
			);
			const finalBytes = phase3.files.reduce(
				(acc, f) => acc + Buffer.byteLength(f.content, "utf8"),
				0,
			);
			const payloadSha256 = sha256Hex(
				canonicalJson({
					sourceType: input.sourceType,
					sourceId: input.sourceId,
					artifactDigest: input.artifactDigest,
					targetKind: input.targetKind,
					audience: input.audience,
					title: input.title,
					files: phase3.files.map((f) => ({ name: f.name, content: f.content })),
				}),
			);
			return {
				targetKind: input.targetKind,
				targetLabel: phase1.targetLabel,
				audience: input.audience,
				audienceWidens: phase1.audienceWidens,
				files: phase3.files,
				byteCount: finalBytes,
				fileCount: phase3.files.length,
				redactedCount: phase3.redactedCount,
				payloadSha256,
			};
		},
		catch: (error) =>
			error instanceof ExternalSharePreflightError
				? error
				: new ExternalSharePreflightError({
						phase: 1,
						code: "invalid_target",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}
