import type { ComposerAttachment, ComposerWhenBusy } from "@hudson/elements";
import { sha256Hex } from "@hudson/protocol/canonical";
import type { ReplySpeed } from "@hudson/protocol/model-roles";
import type { SspMethodName } from "@hudson/protocol/ssp";
import type { TranscriptRow } from "@hudson/shared/conversation";
import { CROCKFORD_ULID, mintUuidv7Sync } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type { ThreadViewData } from "../workspace-views.ts";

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

export function normalizeSspUlidId(
	prefix: "thr_" | "int_" | "proj_" | "bnd_" | "pa_",
	raw: string,
): string {
	const pattern = new RegExp(`^${prefix}[0-7][0-9A-HJKMNP-TV-Z]{25}$`, "u");
	if (pattern.test(raw)) return raw;
	return `${prefix}0${hashToAlphabet(`hudson/id/${prefix}:${raw}`, CROCKFORD_ULID, 25)}`;
}

export function normalizeSspDigestId(prefix: "host_" | "prof_", raw: string): string {
	const pattern = new RegExp(`^${prefix}[a-z2-7]{26}$`, "u");
	if (pattern.test(raw)) return raw;
	return `${prefix}${hashToAlphabet(`hudson/id/${prefix}:${raw}`, BASE32_LOWER_ALPHABET, 26)}`;
}

let sspMethodTable: typeof import("@hudson/protocol/ssp").sspMethodTable | undefined;

const loadSspMethodTable = Effect.suspend(() =>
	sspMethodTable !== undefined
		? Effect.succeed(sspMethodTable)
		: Effect.promise(() => import("@hudson/protocol/ssp")).pipe(
				Effect.map((module) => {
					sspMethodTable = module.sspMethodTable;
					return module.sspMethodTable;
				}),
			),
);

export function decodeStrictSspParams<M extends SspMethodName>(
	method: M,
	params: unknown,
): Effect.Effect<Readonly<Record<string, unknown>>> {
	return Effect.map(
		loadSspMethodTable,
		(table) =>
			Schema.decodeUnknownSync(table[method].params as Schema.Decoder<unknown, never>)(
				params,
			) as Readonly<Record<string, unknown>>,
	);
}

export function createUniqueToken(): string {
	return mintUuidv7Sync();
}

export function extractRowEntryId(row: TranscriptRow): number | undefined {
	if (
		"entryId" in row &&
		typeof row.entryId === "number" &&
		Number.isSafeInteger(row.entryId) &&
		row.entryId >= 0
	) {
		return row.entryId;
	}
	if (row.kind === "gap") {
		return row.upTo;
	}
	if (row.kind === "earlier" && typeof row.beforeEntryId === "number") {
		return row.beforeEntryId;
	}
	if (row.kind === "later" && typeof row.afterEntryId === "number") {
		return row.afterEntryId;
	}
	return undefined;
}

export function resolveTurnOpenerEntryId(
	thread: ThreadViewData,
	targetRowKey?: string | null,
): number {
	const selected = thread.rows.find((row) => row.key === (targetRowKey ?? thread.selectedRowKey));
	const opener =
		selected?.kind === "user"
			? selected
			: thread.rows.find((row) => row.kind === "user" && row.key === selected?.turn);
	if (opener?.kind === "user" && opener.entryId !== undefined) return opener.entryId;
	const latest = thread.rows.findLast((row) => row.kind === "user" && row.entryId !== undefined);
	return latest?.kind === "user" && latest.entryId !== undefined ? latest.entryId : 0;
}

export function resolveThreadTargetEntryId(
	thread: ThreadViewData,
	targetRowKey?: string | null,
): number {
	const selectedKey = targetRowKey ?? thread.selectedRowKey;
	if (selectedKey !== null && selectedKey !== undefined) {
		const selectedRow = thread.rows.find((row) => row.key === selectedKey);
		if (selectedRow !== undefined) {
			const entryId = extractRowEntryId(selectedRow);
			if (entryId !== undefined) {
				return entryId;
			}
		}
	}
	for (let i = thread.rows.length - 1; i >= 0; i -= 1) {
		const row = thread.rows[i];
		if (row !== undefined) {
			const entryId = extractRowEntryId(row);
			if (entryId !== undefined) {
				return entryId;
			}
		}
	}
	return Math.max(0, thread.rows.length);
}

export function normalizeThreadCreatePayload(
	rawPayload: unknown,
): Effect.Effect<Readonly<Record<string, unknown>>> {
	return Effect.flatMap(loadSspMethodTable, (table) => {
		const existing = Schema.decodeUnknownExit(
			table["thread.create"].params as Schema.Decoder<unknown, never>,
		)(rawPayload);
		return Exit.isSuccess(existing)
			? Effect.succeed(existing.value as Readonly<Record<string, unknown>>)
			: decodeStrictSspParams("thread.create", threadCreateCandidate(rawPayload));
	});
}

function threadCreateCandidate(rawPayload: unknown): Record<string, unknown> {
	const rec =
		rawPayload !== null && typeof rawPayload === "object" && !Array.isArray(rawPayload)
			? (rawPayload as Readonly<Record<string, unknown>>)
			: {};
	const rawText = typeof rec.text === "string" ? rec.text.trim() : "";
	const rawTitle =
		typeof rec.title === "string" && rec.title.trim().length > 0
			? rec.title.trim()
			: rawText.slice(0, 80);
	return {
		kind: "direct",
		...(typeof rec.inferenceProfileId === "string"
			? { inferenceProfileId: normalizeSspDigestId("prof_", rec.inferenceProfileId) }
			: {}),
		...(rawTitle.length > 0 ? { title: rawTitle } : {}),
	};
}

export function buildStrictThreadSubmitPayload(input: {
	readonly threadId: string;
	readonly text: string;
	readonly whenBusy: ComposerWhenBusy;
	readonly attachments?: readonly ComposerAttachment[];
	readonly speed?: ReplySpeed | undefined;
}): Effect.Effect<Readonly<Record<string, unknown>>> {
	return decodeStrictSspParams("thread.submit", {
		thread: normalizeSspUlidId("thr_", input.threadId),
		content: [{ type: "text", text: input.text }],
		attachments: (input.attachments ?? []).map((att) => ({
			hash: att.id,
			name: att.name,
			mediaType: att.mediaType,
			size: att.size,
			role: att.role,
		})),
		whenBusy: input.whenBusy,
		...(input.speed ? { data: { speed: input.speed } } : {}),
	});
}
