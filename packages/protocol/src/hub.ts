import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import {
	AnyObject,
	Base64Url64,
	Base64UrlString,
	NonEmptyText,
	NonNegInt,
	PosInt,
} from "./fields.ts";
import { hubMailMethods } from "./hub-mail.ts";
import {
	EventIdString,
	EventSourceIdString,
	HookIdString,
	HostIdString,
	ProjectIdString,
} from "./ids.ts";
import { args, stored } from "./schema.ts";

export const HUB_SUBPROTOCOL = "hudson.hub.v1" as const;
export const HUB_ATTACHMENT_MAX_BYTES = 16_384;
export const HUB_PENDING_LIFETIME_MS = 30_000;
const HUB_MAX_DIRECTORY_KEY_EPOCHS = 4096;
export const MAILBOX_LIFETIME_SECONDS = 7 * 86_400;
const MAILBOX_HPKE_ENC_BYTES = 65;
const MAILBOX_HPKE_TAG_BYTES = 16;
export const MAILBOX_HPKE_INFO = "hudson/mail/v1" as const;
export const PAIRING_MAX_MISMATCHES = 3;
export const R11_OFFLOAD_THRESHOLD_BYTES = 49_152;
export const R11_GITHUB_STAGE_THRESHOLD_BYTES = 262_144;

export const hubPlanLimits = Object.freeze({
	paid: Object.freeze({ keepaliveMs: 25_000, relayMinIntervalMs: 50 }),
	free: Object.freeze({ keepaliveMs: 45_000, relayMinIntervalMs: 250 }),
});

export const hubDirectoryLiveIntervalsMs = [2_000, 5_000] as const;

const RECORD_MAX_BYTES = 65_535;
export const hubLimits = Object.freeze({
	maxEventDraft: 65_536,
	maxEventOffer: 262_144,
	maxEventCount: 500,
	maxRoutes: 64,
	maxRecord: RECORD_MAX_BYTES,
	maxRecordPlaintext: RECORD_MAX_BYTES - 16,
	maxMailItem: 262_144,
	maxPushBody: 2_048,
	maxNotifications: 8_192,
	maxPushCharacters: 240,
	maxDirectoryBatch: 50,
	maxRouteId: 127,
});

export const hubCloseCodes = Object.freeze({
	protocol: 4400,
	authentication: 4401,
	revoked: 4403,
	keepalive: 4408,
	replaced: 4409,
	version: 4426,
	quota: 4429,
});

export const pairingLifetimeSeconds = Object.freeze({ device: 120, host: 600, sandbox: 600 });

export class HubProtocolError extends Data.TaggedError("HubProtocolError")<{
	readonly message: string;
	readonly code?: number;
}> {}

export class OversizedMailPutError extends Data.TaggedError("OversizedMailPutError")<{
	readonly requestId: string;
	readonly byteLength: number;
	readonly limit: number;
}> {}

class InvalidPairingTransitionError extends Data.TaggedError("InvalidPairingTransitionError")<{
	readonly from: PairingState;
	readonly event: PairingEvent;
	readonly message: string;
}> {}

const RouteId = Schema.Int.pipe(
	Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(hubLimits.maxRouteId)),
);
const Hex64 = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-fA-F0-9]{64}$/u)));
const Digest43 = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)));
const Base64UrlNonEmpty = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/u)));

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function containsJwt(value: string): boolean {
	if (!value.includes(".")) return false;
	for (const [compact] of value.matchAll(/[A-Za-z0-9_.-]+/gu)) {
		const parts = compact.split(".");
		for (let index = 0; index + 2 < parts.length; index++) {
			const header = parts[index];
			if (!header || !parts[index + 1]) continue;
			if (header.includes("eyJ")) return true;
			try {
				const decoded: unknown = JSON.parse(atob(header.replaceAll("-", "+").replaceAll("_", "/")));
				if (typeof decoded === "object" && decoded !== null && "alg" in decoded) return true;
			} catch {}
		}
	}
	return false;
}

export function publicInferenceFieldsOnly(root: unknown): boolean {
	const pending: unknown[] = [root];
	const seen = new WeakSet<object>();
	while (pending.length) {
		const value = pending.pop();
		// @guard:control-frame-token
		if (typeof value === "string" && containsJwt(value)) return false;
		if (value && typeof value === "object" && !seen.has(value)) {
			seen.add(value);
			for (const [key, child] of Object.entries(value)) {
				if (containsJwt(key)) return false;
				pending.push(child);
			}
		}
	}
	return true;
}

function encodeHubVarint(value: number): Uint8Array {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new HubProtocolError({ message: "Hub integer must be an unsigned safe integer" });
	}
	const encoded: number[] = [];
	let rest = value;
	do {
		const digit = rest % 128;
		rest = Math.floor(rest / 128);
		encoded.push(rest ? digit + 128 : digit);
	} while (rest);
	return Uint8Array.from(encoded);
}

function encodeHubString(value: string): Uint8Array {
	if (!value.isWellFormed()) {
		throw new HubProtocolError({ message: "Hub string contains an unpaired surrogate" });
	}
	if (!publicInferenceFieldsOnly(value)) {
		throw new HubProtocolError({ message: "Invalid public hub field" });
	}
	const data = utf8Encoder.encode(value);
	const prefix = encodeHubVarint(data.byteLength);
	const result = new Uint8Array(prefix.byteLength + data.byteLength);
	result.set(prefix, 0);
	result.set(data, prefix.byteLength);
	return result;
}

class HubBinaryReader {
	readonly #view: Uint8Array;
	#offset = 0;

	constructor(view: Uint8Array) {
		this.#view = view;
	}

	get remaining(): number {
		return this.#view.byteLength - this.#offset;
	}

	byte(): number {
		const value = this.#view[this.#offset];
		if (value === undefined) {
			throw new HubProtocolError({ message: "Truncated hub field" });
		}
		this.#offset += 1;
		return value;
	}

	varint(): number {
		let value = 0;
		for (let shift = 0; shift <= 49; shift += 7) {
			const b = this.byte();
			const digit = b & 127;
			value += digit * 2 ** shift;
			if (!Number.isSafeInteger(value)) {
				throw new HubProtocolError({ message: "Hub integer overflow" });
			}
			if (b < 128) {
				if (shift > 0 && digit === 0) {
					throw new HubProtocolError({ message: "Overlong hub integer" });
				}
				return value;
			}
		}
		throw new HubProtocolError({ message: "Overlong hub integer" });
	}

	bytes(length: number = this.remaining): Uint8Array {
		if (!Number.isSafeInteger(length) || length < 0 || length > this.remaining) {
			throw new HubProtocolError({ message: "Invalid hub field length" });
		}
		const start = this.#offset;
		this.#offset += length;
		return this.#view.subarray(start, this.#offset);
	}

	str(): string {
		const data = this.bytes(this.varint());
		let value: string;
		try {
			value = utf8Decoder.decode(data);
		} catch {
			throw new HubProtocolError({ message: "Invalid UTF-8 hub string" });
		}
		if (!publicInferenceFieldsOnly(value)) {
			throw new HubProtocolError({ message: "Invalid public hub field" });
		}
		return value;
	}

	finish(): void {
		if (this.remaining !== 0) {
			throw new HubProtocolError({ message: "Unexpected trailing hub fields" });
		}
	}
}

export const hubBinaryKinds = Object.freeze({
	HELLO: 0x01,
	OPEN: 0x02,
	OPEN_FOR_PEER: 0x02,
	OPENED: 0x03,
	REFUSED: 0x04,
	DATA: 0x05,
	CLOSE: 0x06,
	AUTH: 0x07,
	READY: 0x08,
	DIR_SUB: 0x10,
	DIR_SNAPSHOT: 0x11,
	DIR_CHANGES: 0x12,
	DIR_PUT: 0x13,
	DIR_LIVE: 0x14,
	WATCHERS: 0x15,
	DIR_PAGE: 0x16,
	DIR_PAGE_REPLY: 0x16,
	DIR_ACK: 0x17,
	DIR_CHANGES_WITH_EPOCHS: 0x18,
	MAIL_PUT: 0x20,
	MAIL_ITEM: 0x21,
	MAIL_ACK: 0x22,
	PUSH: 0x30,
	EV_OFFER: 0x40,
} as const);

interface HubDataFrame {
	readonly kind: "DATA";
	readonly rid: number;
	readonly record: Uint8Array;
}

export function encodeHubDataFrame(rid: number, record: Uint8Array): Uint8Array<ArrayBuffer> {
	if (!Number.isInteger(rid) || rid < 0 || rid > hubLimits.maxRouteId) {
		throw new HubProtocolError({ message: "Hub DATA route ID out of bounds" });
	}
	if (record.byteLength > hubLimits.maxRecord) {
		throw new HubProtocolError({ message: "Hub DATA record exceeds maximum wire size" });
	}
	const out = new Uint8Array(2 + record.byteLength);
	out[0] = hubBinaryKinds.DATA;
	out[1] = rid;
	out.set(record, 2);
	return out;
}

export function decodeHubDataFrame(view: Uint8Array): HubDataFrame {
	if (view.byteLength < 2) {
		throw new HubProtocolError({ message: "Truncated hub DATA frame" });
	}
	if (view[0] !== hubBinaryKinds.DATA) {
		throw new HubProtocolError({ message: "Expected hub DATA frame kind byte" });
	}
	const rid = view[1];
	if (rid === undefined || rid > hubLimits.maxRouteId) {
		throw new HubProtocolError({ message: "Hub DATA route ID out of bounds" });
	}
	const payloadBytes = view.byteLength - 2;
	if (payloadBytes > hubLimits.maxRecord) {
		throw new HubProtocolError({ message: "Hub DATA record exceeds maximum wire size" });
	}
	return { kind: "DATA", rid, record: view.subarray(2) };
}

function assertValidDataRelay(view: Uint8Array, newRid: number): void {
	if (
		view.byteLength < 2 ||
		view[0] !== hubBinaryKinds.DATA ||
		view.byteLength - 2 > hubLimits.maxRecord ||
		(view[1] ?? hubLimits.maxRouteId + 1) > hubLimits.maxRouteId ||
		!Number.isInteger(newRid) ||
		newRid < 0 ||
		newRid > hubLimits.maxRouteId
	) {
		throw new HubProtocolError({ message: "Invalid hub DATA relay frame" });
	}
}

export function relayHubDataFrame(view: Uint8Array, newRid: number): Uint8Array {
	assertValidDataRelay(view, newRid);
	const out = new Uint8Array(view.byteLength);
	out.set(view);
	out[1] = newRid;
	return out;
}

export function relayHubDataFrameInPlace(view: Uint8Array, newRid: number): Uint8Array {
	assertValidDataRelay(view, newRid);
	view[1] = newRid;
	return view;
}

export interface HubShellRecord {
	readonly thread: string;
	readonly host: string;
	readonly rev: number;
	readonly epoch: number;
	readonly class: number;
	readonly sortMinute: number;
	readonly keyEpoch: number;
	readonly tkid: number;
	readonly keyWrap: Uint8Array;
	readonly sealed: Uint8Array;
	readonly movedTo?: string;
}

function readSizedBytes(reader: HubBinaryReader): Uint8Array {
	return reader.bytes(reader.varint());
}

function writeSizedBytes(out: Uint8Array[], bytes: Uint8Array): void {
	out.push(encodeHubVarint(bytes.byteLength), bytes);
}

function readShellRecord(reader: HubBinaryReader): HubShellRecord {
	const thread = reader.str();
	const host = reader.str();
	const rev = reader.varint();
	const epoch = reader.varint();
	const shellClass = reader.byte();
	if (shellClass > 2) throw new HubProtocolError({ message: "Invalid hub shell class" });
	const sortMinute = reader.varint();
	const keyEpoch = reader.varint();
	const tkid = reader.varint();
	const keyWrap = readSizedBytes(reader);
	const sealed = readSizedBytes(reader);
	if (sealed.byteLength === 0) {
		const movedTo = reader.str();
		return {
			thread,
			host,
			rev,
			epoch,
			class: shellClass,
			sortMinute,
			keyEpoch,
			tkid,
			keyWrap,
			sealed,
			movedTo,
		};
	}
	return {
		thread,
		host,
		rev,
		epoch,
		class: shellClass,
		sortMinute,
		keyEpoch,
		tkid,
		keyWrap,
		sealed,
	};
}

function writeShellRecord(out: Uint8Array[], shell: HubShellRecord): void {
	if ((shell.sealed.byteLength === 0) !== (shell.movedTo !== undefined)) {
		throw new HubProtocolError({
			message: "A tombstone requires an empty sealed body and a movedTo destination",
		});
	}
	if (!Number.isInteger(shell.class) || shell.class < 0 || shell.class > 2) {
		throw new HubProtocolError({ message: "Invalid hub shell class" });
	}
	out.push(
		encodeHubString(shell.thread),
		encodeHubString(shell.host),
		encodeHubVarint(shell.rev),
		encodeHubVarint(shell.epoch),
		Uint8Array.of(shell.class),
		encodeHubVarint(shell.sortMinute),
		encodeHubVarint(shell.keyEpoch),
		encodeHubVarint(shell.tkid),
	);
	writeSizedBytes(out, shell.keyWrap);
	writeSizedBytes(out, shell.sealed);
	if (shell.movedTo !== undefined) {
		out.push(encodeHubString(shell.movedTo));
	}
}

export type HubBinaryFrame =
	| { readonly kind: "HELLO"; readonly header: Record<string, unknown> }
	| { readonly kind: "AUTH"; readonly signature: Uint8Array }
	| { readonly kind: "READY"; readonly header: Record<string, unknown> }
	| { readonly kind: "OPEN"; readonly rid: number; readonly target: string }
	| {
			readonly kind: "OPEN_FOR_PEER";
			readonly rid: number;
			readonly principal: string;
			readonly principalKind: string;
	  }
	| { readonly kind: "OPENED"; readonly rid: number }
	| { readonly kind: "REFUSED"; readonly rid: number; readonly reason: number }
	| HubDataFrame
	| { readonly kind: "CLOSE"; readonly rid: number; readonly reason: number }
	| { readonly kind: "DIR_SUB"; readonly header: Record<string, unknown> }
	| {
			readonly kind: "DIR_SNAPSHOT";
			readonly header: Record<string, unknown>;
			readonly shells: readonly HubShellRecord[];
	  }
	| {
			readonly kind: "DIR_CHANGES";
			readonly dirRev: number;
			readonly shells: readonly HubShellRecord[];
	  }
	| {
			readonly kind: "DIR_CHANGES_WITH_EPOCHS";
			readonly dirRev: number;
			readonly keyEpochs: readonly number[];
			readonly shells: readonly HubShellRecord[];
	  }
	| {
			readonly kind: "DIR_PUT";
			readonly put: number;
			readonly shells: readonly HubShellRecord[];
	  }
	| { readonly kind: "DIR_ACK"; readonly put: number }
	| { readonly kind: "DIR_LIVE"; readonly live: Uint8Array }
	| { readonly kind: "WATCHERS"; readonly count: number; readonly liveEvery: number }
	| {
			readonly kind: "DIR_PAGE";
			readonly host: string;
			readonly before: number;
			readonly thread: string;
			readonly limit: number;
	  }
	| {
			readonly kind: "DIR_PAGE_REPLY";
			readonly shells: readonly HubShellRecord[];
			readonly remaining: number;
	  }
	| {
			readonly kind: "MAIL_PUT";
			readonly host: string;
			readonly requestId: string;
			readonly thread: string;
			readonly sealed: Uint8Array;
	  }
	| {
			readonly kind: "MAIL_ITEM";
			readonly seq: number;
			readonly requestId: string;
			readonly sealed: Uint8Array;
	  }
	| { readonly kind: "MAIL_ACK"; readonly requestId: string; readonly status: MailAckStatus }
	| {
			readonly kind: "PUSH";
			readonly header: Record<string, unknown>;
			readonly sealed: Uint8Array;
	  }
	| {
			readonly kind: "EV_OFFER";
			readonly seq: number;
			readonly drafts: readonly Uint8Array[];
	  };

function parseJsonObjectBytes(bytes: Uint8Array): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(utf8Decoder.decode(bytes));
	} catch {
		throw new HubProtocolError({ message: "Malformed JSON inside binary hub frame" });
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new HubProtocolError({ message: "Expected JSON object header inside binary hub frame" });
	}
	if (!publicInferenceFieldsOnly(parsed)) {
		throw new HubProtocolError({ message: "Invalid public hub field" });
	}
	return parsed as Record<string, unknown>;
}

function encodeJsonObjectBytes(header: Record<string, unknown>): Uint8Array {
	if (!publicInferenceFieldsOnly(header)) {
		throw new HubProtocolError({ message: "Invalid public hub field" });
	}
	return utf8Encoder.encode(JSON.stringify(header));
}

function concatParts(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	let total = 0;
	for (const part of parts) total += part.byteLength;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

export function decodeHubBinaryFrame(
	view: Uint8Array,
	direction: "toHub" | "toPeer",
): HubBinaryFrame {
	if (view.byteLength < 1) {
		throw new HubProtocolError({ message: "Empty binary hub frame" });
	}
	if (view[0] === hubBinaryKinds.DATA) {
		return decodeHubDataFrame(view);
	}
	const reader = new HubBinaryReader(view);
	const code = reader.byte();
	switch (code) {
		case hubBinaryKinds.HELLO: {
			const header = parseJsonObjectBytes(reader.bytes());
			reader.finish();
			return { kind: "HELLO", header };
		}
		case hubBinaryKinds.AUTH: {
			const signature = reader.bytes();
			if (signature.byteLength !== 64) {
				throw new HubProtocolError({ message: "Invalid hub ES256 signature length" });
			}
			reader.finish();
			return { kind: "AUTH", signature };
		}
		case hubBinaryKinds.READY: {
			const header = parseJsonObjectBytes(reader.bytes());
			reader.finish();
			return { kind: "READY", header };
		}
		case hubBinaryKinds.OPEN: {
			const rid = reader.byte();
			if (rid > hubLimits.maxRouteId) {
				throw new HubProtocolError({ message: "Route ID out of bounds" });
			}
			if (direction === "toPeer") {
				const principal = reader.str();
				const principalKind = reader.str();
				reader.finish();
				return { kind: "OPEN_FOR_PEER", rid, principal, principalKind };
			}
			const target = reader.str();
			reader.finish();
			return { kind: "OPEN", rid, target };
		}
		case hubBinaryKinds.OPENED: {
			const rid = reader.byte();
			if (rid > hubLimits.maxRouteId) {
				throw new HubProtocolError({ message: "Route ID out of bounds" });
			}
			reader.finish();
			return { kind: "OPENED", rid };
		}
		case hubBinaryKinds.REFUSED: {
			const rid = reader.byte();
			const reason = reader.byte();
			if (rid > hubLimits.maxRouteId || reason < 1 || reason > 5) {
				throw new HubProtocolError({ message: "Invalid REFUSED frame bounds" });
			}
			reader.finish();
			return { kind: "REFUSED", rid, reason };
		}
		case hubBinaryKinds.CLOSE: {
			const rid = reader.byte();
			const reason = reader.byte();
			if (rid > hubLimits.maxRouteId) {
				throw new HubProtocolError({ message: "Route ID out of bounds" });
			}
			reader.finish();
			return { kind: "CLOSE", rid, reason };
		}
		case hubBinaryKinds.DIR_SUB: {
			const header = parseJsonObjectBytes(reader.bytes());
			reader.finish();
			return { kind: "DIR_SUB", header };
		}
		case hubBinaryKinds.DIR_SNAPSHOT: {
			const header = parseJsonObjectBytes(readSizedBytes(reader));
			const shells: HubShellRecord[] = [];
			while (reader.remaining > 0) shells.push(readShellRecord(reader));
			reader.finish();
			return { kind: "DIR_SNAPSHOT", header, shells };
		}
		case hubBinaryKinds.DIR_CHANGES: {
			const dirRev = reader.varint();
			const shells: HubShellRecord[] = [];
			while (reader.remaining > 0) shells.push(readShellRecord(reader));
			reader.finish();
			return { kind: "DIR_CHANGES", dirRev, shells };
		}
		case hubBinaryKinds.DIR_CHANGES_WITH_EPOCHS: {
			const dirRev = reader.varint();
			const epochCount = reader.varint();
			if (epochCount > HUB_MAX_DIRECTORY_KEY_EPOCHS || epochCount > reader.remaining) {
				throw new HubProtocolError({ message: "Invalid directory key epoch count" });
			}
			const keyEpochs: number[] = [];
			let prev = 0;
			for (let i = 0; i < epochCount; i++) {
				const value = reader.varint();
				if (value <= prev) {
					throw new HubProtocolError({
						message: "Directory key epochs must be positive and strictly increasing",
					});
				}
				prev = value;
				keyEpochs.push(value);
			}
			const shells: HubShellRecord[] = [];
			while (reader.remaining > 0) shells.push(readShellRecord(reader));
			reader.finish();
			return { kind: "DIR_CHANGES_WITH_EPOCHS", dirRev, keyEpochs, shells };
		}
		case hubBinaryKinds.DIR_PUT: {
			const put = reader.varint();
			const shells: HubShellRecord[] = [];
			while (reader.remaining > 0) {
				if (shells.length >= hubLimits.maxDirectoryBatch) {
					throw new HubProtocolError({ message: "DIR_PUT exceeds maximum batch size" });
				}
				shells.push(readShellRecord(reader));
			}
			reader.finish();
			return { kind: "DIR_PUT", put, shells };
		}
		case hubBinaryKinds.DIR_ACK: {
			const put = reader.varint();
			reader.finish();
			return { kind: "DIR_ACK", put };
		}
		case hubBinaryKinds.DIR_LIVE: {
			const live = reader.bytes();
			reader.finish();
			return { kind: "DIR_LIVE", live };
		}
		case hubBinaryKinds.WATCHERS: {
			const count = reader.varint();
			const liveEvery = reader.varint();
			reader.finish();
			return { kind: "WATCHERS", count, liveEvery };
		}
		case hubBinaryKinds.DIR_PAGE: {
			if (direction === "toPeer") {
				const shellCount = reader.varint();
				if (shellCount > hubLimits.maxDirectoryBatch) {
					throw new HubProtocolError({ message: "DIR_PAGE_REPLY exceeds maximum batch size" });
				}
				const shells: HubShellRecord[] = [];
				for (let i = 0; i < shellCount; i++) shells.push(readShellRecord(reader));
				const remaining = reader.varint();
				reader.finish();
				return { kind: "DIR_PAGE_REPLY", shells, remaining };
			}
			const host = reader.str();
			const before = reader.varint();
			const thread = reader.str();
			const limit = reader.varint();
			if (limit < 1 || limit > hubLimits.maxDirectoryBatch) {
				throw new HubProtocolError({ message: "DIR_PAGE limit out of bounds" });
			}
			reader.finish();
			return { kind: "DIR_PAGE", host, before, thread, limit };
		}
		case hubBinaryKinds.MAIL_PUT: {
			const host = reader.str();
			const requestId = reader.str();
			const thread = reader.str();
			const sealed = reader.bytes();
			if (sealed.byteLength > hubLimits.maxMailItem) {
				throw new OversizedMailPutError({
					requestId,
					byteLength: sealed.byteLength,
					limit: hubLimits.maxMailItem,
				});
			}
			reader.finish();
			return { kind: "MAIL_PUT", host, requestId, thread, sealed };
		}
		case hubBinaryKinds.MAIL_ITEM: {
			const seq = reader.varint();
			const requestId = reader.str();
			const sealed = reader.bytes();
			if (sealed.byteLength > hubLimits.maxMailItem) {
				throw new HubProtocolError({ message: "MAIL_ITEM exceeds maximum size" });
			}
			reader.finish();
			return { kind: "MAIL_ITEM", seq, requestId, sealed };
		}
		case hubBinaryKinds.MAIL_ACK: {
			const requestId = reader.str();
			const status = reader.byte();
			if (status > 5) throw new HubProtocolError({ message: "Invalid MAIL_ACK status byte" });
			reader.finish();
			return { kind: "MAIL_ACK", requestId, status: status as MailAckStatus };
		}
		case hubBinaryKinds.PUSH: {
			const header = parseJsonObjectBytes(readSizedBytes(reader));
			const sealed = reader.bytes();
			if (sealed.byteLength > hubLimits.maxPushBody) {
				throw new HubProtocolError({ message: "PUSH body exceeds maximum size" });
			}
			reader.finish();
			return { kind: "PUSH", header, sealed };
		}
		case hubBinaryKinds.EV_OFFER: {
			if (view.byteLength > hubLimits.maxEventOffer) {
				throw new HubProtocolError({ message: "EV_OFFER exceeds frame budget" });
			}
			const seq = reader.varint();
			const draftCount = reader.varint();
			if (draftCount > hubLimits.maxEventCount) {
				throw new HubProtocolError({ message: "EV_OFFER exceeds maximum event count" });
			}
			const drafts: Uint8Array[] = [];
			for (let i = 0; i < draftCount; i++) {
				const draft = readSizedBytes(reader);
				if (draft.byteLength > hubLimits.maxEventDraft) {
					throw new HubProtocolError({ message: "Event draft exceeds maximum size" });
				}
				drafts.push(draft);
			}
			reader.finish();
			return { kind: "EV_OFFER", seq, drafts };
		}
		default:
			throw new HubProtocolError({ message: `Unknown binary hub frame kind: ${code}` });
	}
}

export function encodeHubBinaryFrame(frame: HubBinaryFrame): Uint8Array<ArrayBuffer> {
	if (frame.kind === "DATA") {
		return encodeHubDataFrame(frame.rid, frame.record);
	}
	const parts: Uint8Array[] = [Uint8Array.of(hubBinaryKinds[frame.kind])];
	switch (frame.kind) {
		case "HELLO":
		case "READY":
		case "DIR_SUB":
			parts.push(encodeJsonObjectBytes(frame.header));
			break;
		case "AUTH":
			if (frame.signature.byteLength !== 64) {
				throw new HubProtocolError({ message: "Invalid hub ES256 signature length" });
			}
			parts.push(frame.signature);
			break;
		case "OPEN":
			if (!Number.isInteger(frame.rid) || frame.rid < 0 || frame.rid > hubLimits.maxRouteId) {
				throw new HubProtocolError({ message: "Route ID out of bounds" });
			}
			parts.push(Uint8Array.of(frame.rid), encodeHubString(frame.target));
			break;
		case "OPEN_FOR_PEER":
			if (!Number.isInteger(frame.rid) || frame.rid < 0 || frame.rid > hubLimits.maxRouteId) {
				throw new HubProtocolError({ message: "Route ID out of bounds" });
			}
			parts.push(
				Uint8Array.of(frame.rid),
				encodeHubString(frame.principal),
				encodeHubString(frame.principalKind),
			);
			break;
		case "OPENED":
			if (!Number.isInteger(frame.rid) || frame.rid < 0 || frame.rid > hubLimits.maxRouteId) {
				throw new HubProtocolError({ message: "Route ID out of bounds" });
			}
			parts.push(Uint8Array.of(frame.rid));
			break;
		case "REFUSED":
			if (
				!Number.isInteger(frame.rid) ||
				frame.rid < 0 ||
				frame.rid > hubLimits.maxRouteId ||
				!Number.isInteger(frame.reason) ||
				frame.reason < 1 ||
				frame.reason > 5
			) {
				throw new HubProtocolError({ message: "Invalid REFUSED frame fields" });
			}
			parts.push(Uint8Array.of(frame.rid, frame.reason));
			break;
		case "CLOSE":
			if (
				!Number.isInteger(frame.rid) ||
				frame.rid < 0 ||
				frame.rid > hubLimits.maxRouteId ||
				!Number.isInteger(frame.reason) ||
				frame.reason < 0 ||
				frame.reason > 255
			) {
				throw new HubProtocolError({ message: "Invalid CLOSE frame fields" });
			}
			parts.push(Uint8Array.of(frame.rid, frame.reason));
			break;
		case "DIR_SNAPSHOT":
			writeSizedBytes(parts, encodeJsonObjectBytes(frame.header));
			for (const shell of frame.shells) writeShellRecord(parts, shell);
			break;
		case "DIR_CHANGES":
			parts.push(encodeHubVarint(frame.dirRev));
			for (const shell of frame.shells) writeShellRecord(parts, shell);
			break;
		case "DIR_CHANGES_WITH_EPOCHS":
			if (frame.keyEpochs.length > HUB_MAX_DIRECTORY_KEY_EPOCHS) {
				throw new HubProtocolError({ message: "Too many directory key epochs" });
			}
			parts.push(encodeHubVarint(frame.dirRev), encodeHubVarint(frame.keyEpochs.length));
			for (let i = 0; i < frame.keyEpochs.length; i++) {
				const value = frame.keyEpochs[i] ?? 0;
				const prev = i > 0 ? (frame.keyEpochs[i - 1] ?? 0) : 0;
				if (value <= prev) {
					throw new HubProtocolError({
						message: "Directory key epochs must be positive and strictly increasing",
					});
				}
				parts.push(encodeHubVarint(value));
			}
			for (const shell of frame.shells) writeShellRecord(parts, shell);
			break;
		case "DIR_PUT":
			if (frame.shells.length > hubLimits.maxDirectoryBatch) {
				throw new HubProtocolError({ message: "DIR_PUT exceeds maximum batch size" });
			}
			parts.push(encodeHubVarint(frame.put));
			for (const shell of frame.shells) writeShellRecord(parts, shell);
			break;
		case "DIR_ACK":
			parts.push(encodeHubVarint(frame.put));
			break;
		case "DIR_LIVE":
			parts.push(frame.live);
			break;
		case "WATCHERS":
			parts.push(encodeHubVarint(frame.count), encodeHubVarint(frame.liveEvery));
			break;
		case "DIR_PAGE":
			if (frame.limit < 1 || frame.limit > hubLimits.maxDirectoryBatch) {
				throw new HubProtocolError({ message: "DIR_PAGE limit out of bounds" });
			}
			parts.push(
				encodeHubString(frame.host),
				encodeHubVarint(frame.before),
				encodeHubString(frame.thread),
				encodeHubVarint(frame.limit),
			);
			break;
		case "DIR_PAGE_REPLY":
			if (frame.shells.length > hubLimits.maxDirectoryBatch) {
				throw new HubProtocolError({ message: "DIR_PAGE_REPLY exceeds maximum batch size" });
			}
			parts.push(encodeHubVarint(frame.shells.length));
			for (const shell of frame.shells) writeShellRecord(parts, shell);
			parts.push(encodeHubVarint(frame.remaining));
			break;
		case "MAIL_PUT":
			if (frame.sealed.byteLength > hubLimits.maxMailItem) {
				throw new OversizedMailPutError({
					requestId: frame.requestId,
					byteLength: frame.sealed.byteLength,
					limit: hubLimits.maxMailItem,
				});
			}
			parts.push(
				encodeHubString(frame.host),
				encodeHubString(frame.requestId),
				encodeHubString(frame.thread),
				frame.sealed,
			);
			break;
		case "MAIL_ITEM":
			if (frame.sealed.byteLength > hubLimits.maxMailItem) {
				throw new HubProtocolError({ message: "MAIL_ITEM exceeds maximum size" });
			}
			parts.push(encodeHubVarint(frame.seq), encodeHubString(frame.requestId), frame.sealed);
			break;
		case "MAIL_ACK":
			if (!Number.isInteger(frame.status) || frame.status < 0 || frame.status > 5) {
				throw new HubProtocolError({ message: "Invalid MAIL_ACK status" });
			}
			parts.push(encodeHubString(frame.requestId), Uint8Array.of(frame.status));
			break;
		case "PUSH":
			if (frame.sealed.byteLength > hubLimits.maxPushBody) {
				throw new HubProtocolError({ message: "PUSH body exceeds maximum size" });
			}
			writeSizedBytes(parts, encodeJsonObjectBytes(frame.header));
			parts.push(frame.sealed);
			break;
		case "EV_OFFER": {
			if (frame.drafts.length > hubLimits.maxEventCount) {
				throw new HubProtocolError({ message: "EV_OFFER exceeds maximum event count" });
			}
			parts.push(encodeHubVarint(frame.seq), encodeHubVarint(frame.drafts.length));
			for (const draft of frame.drafts) {
				if (draft.byteLength > hubLimits.maxEventDraft) {
					throw new HubProtocolError({ message: "Event draft exceeds maximum size" });
				}
				writeSizedBytes(parts, draft);
			}
			const encoded = concatParts(parts);
			if (encoded.byteLength > hubLimits.maxEventOffer) {
				throw new HubProtocolError({ message: "EV_OFFER exceeds frame budget" });
			}
			return encoded;
		}
	}
	return concatParts(parts);
}

export const PairingKind = Schema.Literals(["device", "host", "sandbox"]);
export type PairingKind = typeof PairingKind.Type;

export const PairingState = Schema.Literals([
	"open",
	"committed",
	"revealed",
	"welcomed",
	"cancelled",
	"expired",
]);
export type PairingState = typeof PairingState.Type;

const PairingEvent = Schema.Literals([
	"PAIR_COMMIT",
	"PAIR_REVEAL",
	"PAIR_WELCOME",
	"PAIR_CANCEL",
	"PAIR_EXPIRE",
	"PAIR_MISMATCH",
]);
type PairingEvent = typeof PairingEvent.Type;

interface PairingTransitionResult {
	readonly state: PairingState;
	readonly mismatchCount: number;
}

export function transitionPairingState(
	current: PairingState,
	event: PairingEvent,
	mismatchCount = 0,
): PairingTransitionResult {
	if (current === "welcomed" || current === "cancelled" || current === "expired") {
		throw new InvalidPairingTransitionError({
			from: current,
			event,
			message: `Cannot apply ${event} to terminal pairing state ${current}`,
		});
	}
	if (event === "PAIR_CANCEL") {
		return { state: "cancelled", mismatchCount };
	}
	if (event === "PAIR_EXPIRE") {
		return { state: "expired", mismatchCount };
	}
	if (event === "PAIR_MISMATCH") {
		const nextMismatches = mismatchCount + 1;
		return {
			state: nextMismatches >= PAIRING_MAX_MISMATCHES ? "cancelled" : current,
			mismatchCount: nextMismatches,
		};
	}
	if (current === "open" && event === "PAIR_COMMIT") {
		return { state: "committed", mismatchCount };
	}
	if (current === "committed" && event === "PAIR_REVEAL") {
		return { state: "revealed", mismatchCount };
	}
	if (current === "revealed" && event === "PAIR_WELCOME") {
		return { state: "welcomed", mismatchCount };
	}
	throw new InvalidPairingTransitionError({
		from: current,
		event,
		message: `Invalid pairing transition ${current} -> ${event}`,
	});
}

const PublicP256Jwk = stored({
	kty: Schema.Literal("EC"),
	crv: Schema.Literal("P-256"),
	x: Digest43,
	y: Digest43,
});

export const PairingPlatform = stored({
	os: NonEmptyText,
	arch: NonEmptyText,
	version: NonEmptyText,
});

const PairingJoinPayload = stored({
	pairing: NonEmptyText,
	name: NonEmptyText,
	platform: PairingPlatform,
	sig: PublicP256Jwk,
	kx: PublicP256Jwk,
	nx: Digest43,
	Np: Digest43,
});

export const HubAttestation = stored({
	account: NonEmptyText,
	seq: NonNegInt,
	hash: Digest43,
	ts: NonNegInt,
	principal: NonEmptyText,
	sig: Base64Url64,
});

const StaleOwnerFrame = stored({
	threadId: Schema.String.pipe(
		Schema.check(
			Schema.isPattern(
				/^(?:(?:thr|proj|st|int|dec|prof|sbx)_[0-7][0-9A-HJKMNP-TV-Z]{25}|host_[a-z2-7]{26})$/u,
			),
		),
	),
	yourEpoch: NonNegInt,
	currentEpoch: NonNegInt,
	host: Schema.NullOr(stored({ hostId: HostIdString })),
});
const isStaleOwnerFrame = Schema.is(StaleOwnerFrame);

export const HubControlFrame = Schema.Union([
	stored({
		t: Schema.Literal("pair.open"),
		pairing: NonEmptyText,
		kind: PairingKind,
		expiresAt: NonNegInt,
		commit: Digest43,
	}),
	stored({ t: Schema.Literal("pair.commit"), pairing: NonEmptyText, c: Digest43, mac: Digest43 }),
	stored({ t: Schema.Literal("pair.nonce"), pairing: NonEmptyText, Nd: Digest43, mac: Digest43 }),
	stored({
		t: Schema.Literal("pair.reveal"),
		pairing: NonEmptyText,
		join: PairingJoinPayload,
		mac: Digest43,
	}),
	stored({
		t: Schema.Literal("pair.join"),
		pairing: NonEmptyText,
		join: PairingJoinPayload,
		mac: Digest43,
	}),
	stored({ t: Schema.Literal("pair.welcome"), pairing: NonEmptyText, sealed: Base64UrlNonEmpty }),
	stored({ t: Schema.Literal("pair.cancel"), pairing: NonEmptyText }),
	stored({ t: Schema.Literal("pair.expired"), pairing: NonEmptyText }),
	stored({
		t: Schema.Literal("presence"),
		host: NonEmptyText,
		online: Schema.Boolean,
		at: NonNegInt,
		lastClose: Schema.optionalKey(
			Schema.Int.pipe(
				Schema.check(Schema.isGreaterThanOrEqualTo(1000), Schema.isLessThanOrEqualTo(4999)),
			),
		),
	}),
	stored({
		t: Schema.Literal("presence.report"),
		state: Schema.Literals(["active", "idle", "locked"]),
		idleSeconds: NonNegInt,
	}),
	stored({
		t: Schema.Literal("focus"),
		thread: Schema.NullOr(NonEmptyText),
		visible: Schema.Boolean,
	}),
	stored({ t: Schema.Literal("ping"), n: NonNegInt }),
	stored({ t: Schema.Literal("pong"), n: NonNegInt }),
	stored({
		t: Schema.Literal("mail.result"),
		requestId: NonEmptyText,
		status: Schema.Literals([
			"stored",
			"duplicate",
			"full",
			"too_large",
			"delivered",
			"expired",
			"withdrawn",
		]),
		code: Schema.optionalKey(NonEmptyText),
	}),
	stored({ t: Schema.Literal("mail.drop"), host: NonEmptyText, requestId: NonEmptyText }),
	stored({
		t: Schema.Literal("mail.drop.result"),
		host: NonEmptyText,
		requestId: NonEmptyText,
		status: Schema.Literals([
			"withdrawn",
			"in_flight",
			"missing",
			"forbidden",
			"unavailable",
			"unknown",
		]),
	}),
	stored({
		t: Schema.Literal("mail.pending"),
		host: NonEmptyText,
		mail: NonNegInt,
		oldestAt: NonNegInt,
		threads: Schema.Array(NonEmptyText).pipe(Schema.check(Schema.isMaxLength(8))),
	}),
	stored({
		t: Schema.Literal("log.head"),
		seq: NonNegInt,
		hash: Digest43,
		entries: Schema.Array(AnyObject).pipe(Schema.check(Schema.isMaxLength(64))),
		attestations: Schema.Array(HubAttestation),
	}),
	stored({
		t: Schema.Literal("principal.retired"),
		principal: NonEmptyText,
		kid: Digest43,
		at: NonNegInt,
	}),
	stored({
		t: Schema.Literal("change.watch.nudge"),
		requestId: NonEmptyText,
		repositoryId: NonEmptyText,
		number: PosInt,
		eventKind: NonEmptyText,
	}),
	stored({ t: Schema.Literal("push.subscribe"), subscription: AnyObject }),
	stored({ t: Schema.Literal("push.unsubscribe"), subId: NonEmptyText }),
	stored({ t: Schema.Literal("prefs.set"), prefs: AnyObject }),
	stored({
		t: Schema.Literal("notify.result"),
		id: NonEmptyText,
		devices: Schema.Array(AnyObject),
	}),
	stored({
		t: Schema.Literal("banner"),
		header: AnyObject,
		sealed: Schema.optionalKey(Base64UrlNonEmpty),
	}),
	stored({
		t: Schema.Literal("migration.plan"),
		migrationId: NonEmptyText,
		threadId: NonEmptyText,
		expectEpoch: PosInt,
		to: stored({ hostId: NonEmptyText }),
		options: AnyObject,
	}),
	stored({
		t: Schema.Literal("migration.plan.result"),
		migrationId: NonEmptyText,
		threadId: NonEmptyText,
		to: stored({ hostId: NonEmptyText }),
		blockers: Schema.Array(AnyObject),
		warnings: Schema.Array(AnyObject),
		moves: AnyObject,
		leftBehind: Schema.Array(AnyObject),
	}),
	stored({
		t: Schema.Literal("migration.begin"),
		migrationId: NonEmptyText,
		threadId: NonEmptyText,
		expectEpoch: PosInt,
		from: stored({ hostId: NonEmptyText }),
		to: Schema.optionalKey(Schema.NullOr(stored({ hostId: NonEmptyText }))),
		deadline: NonNegInt,
	}),
	stored({
		t: Schema.Literal("migration.verified"),
		migrationId: NonEmptyText,
		threadId: NonEmptyText,
		expectEpoch: PosInt,
		manifestSha256: Hex64,
		checks: Schema.Array(NonEmptyText),
	}),
	stored({
		t: Schema.Literal("migration.commit"),
		migrationId: NonEmptyText,
		threadId: NonEmptyText,
		expectEpoch: PosInt,
		manifestSha256: Hex64,
		verifiedBy: Schema.optionalKey(Schema.NullOr(stored({ hostId: NonEmptyText }))),
		blobKey: Schema.optionalKey(NonEmptyText),
		resealedMail: Schema.optionalKey(Schema.Array(AnyObject)),
	}),
	stored({
		t: Schema.Literal("migration.cancel"),
		migrationId: NonEmptyText,
		threadId: NonEmptyText,
		expectEpoch: PosInt,
		reason: NonEmptyText,
	}),
	stored({
		t: Schema.Literal("migration.activate"),
		migrationId: NonEmptyText,
		threadId: NonEmptyText,
		epoch: PosInt,
	}),
	stored({
		t: Schema.Literal("migration.activated"),
		migrationId: NonEmptyText,
		threadId: NonEmptyText,
		epoch: PosInt,
		head: stored({ entryId: NonNegInt, seq: NonNegInt }),
	}),
	stored({
		t: Schema.Literal("thread.placement"),
		threadId: NonEmptyText,
		epoch: PosInt,
		placement: Schema.Literals(["settled", "migrating", "stored"]),
		host: Schema.NullOr(stored({ hostId: NonEmptyText })),
	}),
	stored({
		t: Schema.Literal("thread.moved"),
		threadId: NonEmptyText,
		epoch: PosInt,
		host: stored({ hostId: NonEmptyText }),
		previousHost: stored({ hostId: NonEmptyText }),
	}),
	stored({
		t: Schema.Literal("thread.reclaim"),
		migrationId: NonEmptyText,
		threadId: NonEmptyText,
		expectEpoch: PosInt,
		toHost: stored({ hostId: NonEmptyText }),
		confirmedLoss: NonEmptyText,
	}),
	stored({
		t: Schema.Literal("thread.adopt"),
		migrationId: NonEmptyText,
		threadId: NonEmptyText,
		expectEpoch: PosInt,
		toHost: stored({ hostId: NonEmptyText }),
		source: Schema.Literals(["verified_copy", "stored"]),
	}),
	stored({
		t: Schema.Literal("sandbox.resume"),
		host: NonEmptyText,
		expectEpoch: PosInt,
		requestId: Schema.optionalKey(NonEmptyText),
		outcome: Schema.optionalKey(Schema.Literals(["applied", "replayed", "rejected"])),
	}),
	stored({ t: Schema.Literal("oauth.code"), state: NonEmptyText, sealed: Base64UrlNonEmpty }),
	stored({
		t: Schema.Literal("quota"),
		kind: Schema.Literals(["daily_cap", "frame_rate", "storage"]),
		until: Schema.optionalKey(NonNegInt),
	}),
	stored({
		t: Schema.Literal("error"),
		code: NonEmptyText,
		requestId: Schema.optionalKey(NonEmptyText),
	}).pipe(
		Schema.check(
			Schema.makeFilter((frame) => {
				if (frame.code !== "stale_owner") return true;
				return isStaleOwnerFrame(frame);
			}),
		),
	),
]).pipe(Schema.check(Schema.makeFilter(publicInferenceFieldsOnly)));
export type HubControlFrame = typeof HubControlFrame.Type;

const forwardedHubControlTypes = [
	"commerce.key.put",
	"ev.ack",
	"ev.groups",
	"ev.groups.ack",
	"hook.put",
	"hook.rotate",
	"hook.delete",
	"hook.rules.put",
	"hook.health.get",
	"hook.health.result",
	"ch.listener.manager.lookup",
	"ch.listener.manager.result",
	"ch.listener.ready",
	"ch.listener.status",
	"ch.listener.event",
	"ch.listener.parsed",
	"ch.listener.invoke",
	"ch.listener.result",
	"ch.listener.raw",
	"ch.listener.delivered",
	"ch.listener.bind",
	"ch.listener.unbind",
	"ch.listener.ack",
	"ch.listener.send",
	"ch.listener.file.part",
	"ch.listener.file.send",
	"ch.listener.file.next",
	"ch.in",
	"ch.in.ack",
	"ch.out",
	"ch.out.ack",
	"ch.ledger.metrics",
	"ev.source.metrics",
	"ch.answer",
	"ch.prefs",
] as const;

type ForwardedHubControlType = (typeof forwardedHubControlTypes)[number];

const HookScopeFields = {
	account: NonEmptyText,
	hostId: NonEmptyText,
	hookId: NonEmptyText,
	targetId: NonEmptyText,
	requestId: NonEmptyText,
	epoch: PosInt,
	revision: NonNegInt,
};

const HookHealthScopeFields = {
	account: NonEmptyText,
	hostId: NonEmptyText,
	targetId: NonEmptyText,
	hookId: NonEmptyText,
	requestId: NonEmptyText,
};

const ListenerBindingFields = { bindingId: NonEmptyText, generation: PosInt };

const ListenerFileFields = {
	bindingId: NonEmptyText,
	generation: PosInt,
	outboundId: NonEmptyText,
	enc: Base64UrlNonEmpty,
};

const ListenerModeSchema = Schema.Literals([
	"discord",
	"slack-socket",
	"imsg",
	"slack-raw",
	"whatsapp-raw",
]);

const ListenerBox = stored({ enc: Base64UrlNonEmpty, ciphertext: Base64UrlNonEmpty });
const ListenerFileMeta = stored({
	filename: NonEmptyText,
	mimeType: NonEmptyText,
	bytes: NonNegInt,
	sha256: Hex64,
});

const HookHealthPayload = stored({
	last_ok_at: Schema.NullOr(NonNegInt),
	last_error: Schema.NullOr(Schema.String),
	fail_count: NonNegInt,
	events: Schema.Array(
		stored({ at: NonNegInt, kind: Schema.String, detail: Schema.NullOr(Schema.String) }),
	),
	heldEvents: Schema.optionalKey(NonNegInt),
	heldGroups: Schema.optionalKey(NonNegInt),
});

const HeldTargetId = Schema.Union([Schema.Literal("account"), ProjectIdString]);
const HeldEventTitle = Schema.String.pipe(
	Schema.check(Schema.isPattern(/^[^\p{Cc}\u2028\u2029]{0,120}$/u)),
);
const HeldSamplePayload = Schema.Union([
	stored({
		sealed: Base64UrlString,
		r2Key: Schema.optionalKey(Schema.Never),
		inline: Schema.optionalKey(Schema.Never),
	}),
	stored({
		sealed: Schema.optionalKey(Schema.Never),
		r2Key: NonEmptyText,
		inline: Schema.optionalKey(Schema.Never),
	}),
	stored({
		sealed: Schema.optionalKey(Schema.Never),
		r2Key: Schema.optionalKey(Schema.Never),
		inline: Base64UrlString,
	}),
]);
const HELD_GROUP_TYPED_MAX_BYTES = 4_096;
const HeldGroupTyped = Schema.Record(
	Schema.String,
	Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]),
).pipe(
	Schema.check(
		Schema.makeFilter(
			(value) => utf8Encoder.encode(JSON.stringify(value)).byteLength <= HELD_GROUP_TYPED_MAX_BYTES,
			{ description: `at most ${HELD_GROUP_TYPED_MAX_BYTES} UTF-8 JSON bytes` },
		),
	),
);

const HeldGroupSample = stored({
	eventId: EventIdString,
	targetId: HeldTargetId,
	sourceId: EventSourceIdString,
	sourceKind: NonEmptyText,
	provider: NonEmptyText,
	type: NonEmptyText,
	externalId: Schema.String,
	fingerprint: NonEmptyText,
	severity: Schema.Literals([1, 2, 3, 4, 5]),
	urgency: NonEmptyText,
	entity: Schema.optionalKey(Schema.String),
	actor: Schema.optionalKey(Schema.String),
	principal: Schema.optionalKey(Schema.String),
	title: HeldEventTitle,
	typed: HeldGroupTyped,
	url: Schema.optionalKey(Schema.String),
	occurredAt: NonNegInt,
	receivedAt: NonNegInt,
	provenance: NonEmptyText,
	resolves: Schema.optionalKey(NonEmptyText),
	payload: HeldSamplePayload,
});

export const ForwardedHubControlFrame = Schema.Union([
	stored({
		t: Schema.Literal("commerce.key.put"),
		key: args({
			kty: Schema.Literal("EC"),
			crv: Schema.Literal("P-256"),
			alg: Schema.Literal("ES256"),
			use: Schema.Literal("sig"),
			kid: Digest43,
			x: Digest43,
			y: Digest43,
		}),
		requestId: NonEmptyText,
	}),
	stored({ t: Schema.Literal("ev.ack"), upTo: NonNegInt, credit: NonNegInt }),
	stored({
		t: Schema.Literal("ev.groups"),
		items: Schema.Array(
			stored({
				hostId: HostIdString,
				targetId: HeldTargetId,
				fingerprint: NonEmptyText,
				hookId: HookIdString,
				type: NonEmptyText,
				severity: Schema.Literals([1, 2, 3, 4, 5]),
				urgency: NonEmptyText,
				title: HeldEventTitle,
				count: PosInt,
				firstAt: NonNegInt,
				lastAt: NonNegInt,
				samples: Schema.Array(HeldGroupSample).pipe(Schema.check(Schema.isMaxLength(5))),
				deliveryIds: Schema.Array(NonEmptyText).pipe(Schema.check(Schema.isMaxLength(10_000))),
				escalatedAt: Schema.NullOr(NonNegInt),
			}),
		),
	}),
	stored({
		t: Schema.Literal("ev.groups.ack"),
		keys: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
		offerIds: Schema.optionalKey(Schema.Array(Schema.String)),
	}),
	stored({
		t: Schema.Literal("hook.put"),
		...HookScopeFields,
		sourceId: NonEmptyText,
		provider: NonEmptyText,
		tokenHash: Base64UrlNonEmpty,
		secret: Schema.optionalKey(Schema.String),
		config: Schema.optionalKey(AnyObject),
		maxBody: Schema.optionalKey(PosInt),
		maxHeldGroups: Schema.optionalKey(PosInt),
		ttlSeconds: Schema.optionalKey(PosInt),
		ratePerMin: Schema.optionalKey(PosInt),
		highVolume: Schema.optionalKey(Schema.Boolean),
		verifyAt: Schema.optionalKey(Schema.Literals(["hub", "host"])),
		maxHeld: Schema.optionalKey(PosInt),
	}),
	stored({
		t: Schema.Literal("hook.rotate"),
		...HookScopeFields,
		previousUntil: NonNegInt,
		secret: Schema.optionalKey(Schema.String),
		tokenHash: Schema.optionalKey(Base64UrlNonEmpty),
	}),
	stored({ t: Schema.Literal("hook.delete"), ...HookScopeFields }),
	stored({
		t: Schema.Literal("hook.rules.put"),
		...HookScopeFields,
		rules: Schema.Array(Schema.Unknown),
	}),
	stored({ t: Schema.Literal("hook.health.get"), ...HookHealthScopeFields }),
	stored({
		t: Schema.Literal("hook.health.result"),
		...HookHealthScopeFields,
		health: Schema.NullOr(HookHealthPayload),
	}),
	stored({
		t: Schema.Literal("ch.listener.manager.lookup"),
		account: NonEmptyText,
		host: NonEmptyText,
		requestId: NonEmptyText,
		box: ListenerBox,
	}),
	stored({
		t: Schema.Literal("ch.listener.manager.result"),
		account: NonEmptyText,
		host: NonEmptyText,
		requestId: NonEmptyText,
		ciphertext: Base64UrlNonEmpty,
	}),
	stored({
		t: Schema.Literal("ch.listener.ready"),
		modes: Schema.Array(ListenerModeSchema).pipe(
			Schema.check(Schema.isMinLength(1), Schema.isMaxLength(5)),
		),
	}),
	stored({
		t: Schema.Literal("ch.listener.status"),
		...ListenerBindingFields,
		state: Schema.Literals(["online", "offline"]),
	}),
	stored({
		t: Schema.Literal("ch.listener.event"),
		...ListenerBindingFields,
		eventId: NonEmptyText,
		payload: stored({ body: Schema.String, contentType: NonEmptyText }),
	}),
	stored({
		t: Schema.Literal("ch.listener.parsed"),
		...ListenerBindingFields,
		receipt: NonEmptyText,
		parsed: AnyObject,
	}),
	stored({
		t: Schema.Literal("ch.listener.invoke"),
		...ListenerBindingFields,
		requestId: NonEmptyText,
		operation: AnyObject,
		files: Schema.optionalKey(
			Schema.Array(
				stored({ outboundId: NonEmptyText, enc: Base64UrlNonEmpty, file: ListenerFileMeta }),
			),
		),
	}),
	stored({
		t: Schema.Literal("ch.listener.result"),
		...ListenerBindingFields,
		requestId: NonEmptyText,
		outcome: Schema.Literal("ok"),
		result: Schema.Unknown,
	}),
	stored({
		t: Schema.Literal("ch.listener.result"),
		...ListenerBindingFields,
		requestId: NonEmptyText,
		outcome: Schema.Literal("error"),
		error: NonEmptyText,
	}),
	stored({
		t: Schema.Literal("ch.listener.raw"),
		...ListenerBindingFields,
		receipt: NonEmptyText,
		platform: NonEmptyText,
		ownerIds: Schema.Array(Schema.String),
		request: AnyObject,
	}),
	stored({
		t: Schema.Literal("ch.listener.delivered"),
		...ListenerBindingFields,
		outboundId: NonEmptyText,
		outcome: Schema.Literals(["sent", "unknown", "failed"]),
		platformMessageId: Schema.optionalKey(NonEmptyText),
	}),
	stored({
		t: Schema.Literal("ch.listener.bind"),
		account: NonEmptyText,
		host: NonEmptyText,
		...ListenerBindingFields,
		platform: ListenerModeSchema,
		box: ListenerBox,
	}),
	stored({ t: Schema.Literal("ch.listener.unbind"), ...ListenerBindingFields }),
	stored({ t: Schema.Literal("ch.listener.ack"), ...ListenerBindingFields, eventId: NonEmptyText }),
	stored({
		t: Schema.Literal("ch.listener.send"),
		...ListenerBindingFields,
		outboundId: NonEmptyText,
		conversationId: NonEmptyText,
		text: Schema.String,
	}),
	stored({
		t: Schema.Literal("ch.listener.file.part"),
		...ListenerFileFields,
		index: NonNegInt,
		data: Base64UrlNonEmpty,
	}),
	stored({
		t: Schema.Literal("ch.listener.file.send"),
		...ListenerFileFields,
		conversationId: NonEmptyText,
		text: Schema.String,
		file: ListenerFileMeta,
	}),
	stored({ t: Schema.Literal("ch.listener.file.next"), ...ListenerFileFields, next: PosInt }),
	stored({ t: Schema.Literal("ch.in"), offer: Base64UrlNonEmpty }),
	stored({
		t: Schema.Literal("ch.in.ack"),
		burstId: NonEmptyText,
		state: Schema.Literals(["delivered", "consumed", "failed"]),
		submissionId: Schema.optionalKey(NonEmptyText),
	}),
	stored({
		t: Schema.Literal("ch.out"),
		bindingId: NonEmptyText,
		threadId: NonEmptyText,
		requestId: NonEmptyText,
		frame: AnyObject,
		receipt: Schema.optionalKey(Schema.Literal(true)),
	}),
	stored({
		t: Schema.Literal("ch.out.ack"),
		outboundId: NonEmptyText,
		state: Schema.String,
		platformMessageIds: Schema.optionalKey(Schema.Array(Schema.String)),
		errorKind: Schema.optionalKey(Schema.String),
	}),
	stored({
		t: Schema.Literal("ch.ledger.metrics"),
		at: NonNegInt,
		rows: Schema.Array(
			stored({
				platform: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,31}$/u))),
				state: Schema.Literals(["queued", "sending", "sent", "abandoned"]),
				count: PosInt,
			}),
		).pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
	}),
	stored({
		t: Schema.Literal("ev.source.metrics"),
		at: NonNegInt,
		rows: Schema.Array(
			stored({
				sourceId: NonEmptyText,
				stage: Schema.Literals(["duplicate", "verification_failed"]),
				count: PosInt,
			}),
		).pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
	}),
	stored({
		t: Schema.Literal("ch.answer"),
		interactionId: NonEmptyText,
		threadId: NonEmptyText,
		answerId: NonEmptyText,
		actor: Schema.String,
		via: NonEmptyText,
	}),
	stored({
		t: Schema.Literal("ch.prefs"),
		rev: NonNegInt,
		prefs: stored({
			timezone: NonEmptyText,
			quietHours: Schema.NullOr(stored({ start: NonEmptyText, end: NonEmptyText })),
			order: Schema.Array(NonEmptyText),
			importantPerHour: Schema.optionalKey(NonNegInt),
			urgentPerDay: Schema.optionalKey(NonNegInt),
		}),
	}),
]).pipe(Schema.check(Schema.makeFilter(publicInferenceFieldsOnly)));
export type ForwardedHubControlFrame = typeof ForwardedHubControlFrame.Type;

const forwardedHubControlSet = new Set<string>(forwardedHubControlTypes);
const decodeHubControlFrameSync = Schema.decodeUnknownSync(HubControlFrame);
const decodeForwardedHubControlFrameSync = Schema.decodeUnknownSync(ForwardedHubControlFrame);

export type DecodedHubControl =
	| { readonly kind: "owned"; readonly frame: HubControlFrame }
	| {
			readonly kind: "forwarded";
			readonly t: ForwardedHubControlType;
			readonly frame: ForwardedHubControlFrame;
			readonly raw: string;
	  };

export function decodeHubControl(raw: string): DecodedHubControl {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new HubProtocolError({ message: "Invalid JSON hub control frame" });
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		Array.isArray(parsed) ||
		!("t" in parsed) ||
		typeof (parsed as { t: unknown }).t !== "string"
	) {
		throw new HubProtocolError({ message: "Invalid hub control frame type" });
	}
	if (!publicInferenceFieldsOnly(parsed)) {
		throw new HubProtocolError({ message: "Invalid public hub control field" });
	}
	const typeName = (parsed as { t: string }).t;
	if (forwardedHubControlSet.has(typeName)) {
		try {
			const frame = decodeForwardedHubControlFrameSync(parsed);
			return { kind: "forwarded", t: frame.t, frame, raw };
		} catch {
			throw new HubProtocolError({ message: `Invalid forwarded hub control frame: ${typeName}` });
		}
	}
	try {
		return { kind: "owned", frame: decodeHubControlFrameSync(parsed) };
	} catch {
		throw new HubProtocolError({
			message: `Invalid or unsupported hub control frame: ${typeName}`,
		});
	}
}

export function encodeHubControl(control: DecodedHubControl): string {
	if (control.kind === "forwarded") {
		const verified = decodeHubControl(control.raw);
		if (verified.kind !== "forwarded" || verified.t !== control.t) {
			throw new HubProtocolError({ message: "Invalid forwarded hub control frame" });
		}
		decodeForwardedHubControlFrameSync(control.frame);
		return control.raw;
	}
	return JSON.stringify(decodeHubControlFrameSync(control.frame));
}

export type MailAckStatus = 0 | 1 | 2 | 3 | 4 | 5;

export const mailAckCodes = Object.freeze({
	applied: 0 as const,
	duplicate: 1 as const,
	expired: 2 as const,
	forbidden: 3 as const,
	already_resolved: 4 as const,
	invalid: 5 as const,
});

export { hubMailMethods };

export const MailCommand = stored({
	v: Schema.Literal(1),
	method: Schema.Literals(hubMailMethods),
	params: Schema.Json,
	accountHaltProof: Schema.optionalKey(
		Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(2048))),
	),
	requestId: NonEmptyText,
	thread: Schema.optionalKey(NonEmptyText),
	device: NonEmptyText,
	issuedAt: NonNegInt,
	sig: Base64Url64,
});
export type MailCommand = typeof MailCommand.Type;

export function packSealedMailboxBytes(enc: Uint8Array, ciphertext: Uint8Array): Uint8Array {
	if (enc.byteLength !== MAILBOX_HPKE_ENC_BYTES) {
		throw new HubProtocolError({
			message: `HPKE encapsulation must be ${MAILBOX_HPKE_ENC_BYTES} bytes`,
		});
	}
	if (ciphertext.byteLength <= MAILBOX_HPKE_TAG_BYTES) {
		throw new HubProtocolError({ message: "Sealed mailbox ciphertext is too short" });
	}
	const total = enc.byteLength + ciphertext.byteLength;
	if (total > hubLimits.maxMailItem) {
		throw new HubProtocolError({ message: "Sealed mailbox envelope exceeds maximum size" });
	}
	const packed = new Uint8Array(total);
	packed.set(enc, 0);
	packed.set(ciphertext, enc.byteLength);
	return packed;
}

export function unpackSealedMailboxBytes(sealed: Uint8Array): {
	readonly enc: Uint8Array;
	readonly ciphertext: Uint8Array;
} {
	if (
		sealed.byteLength > hubLimits.maxMailItem ||
		sealed.byteLength <= MAILBOX_HPKE_ENC_BYTES + MAILBOX_HPKE_TAG_BYTES
	) {
		throw new HubProtocolError({ message: "Sealed mailbox bytes out of bounds" });
	}
	return {
		enc: sealed.subarray(0, MAILBOX_HPKE_ENC_BYTES),
		ciphertext: sealed.subarray(MAILBOX_HPKE_ENC_BYTES),
	};
}

export const HubRouteTuple = Schema.Tuple([RouteId, NonEmptyText, RouteId]);
export type HubRouteTuple = typeof HubRouteTuple.Type;

const attachmentBaseFields = {
	principal: NonEmptyText,
	kind: Schema.Literals(["device", "host", "browser", "sandbox", "service"]),
	hostId: Schema.optionalKey(NonEmptyText),
	jkt: NonEmptyText,
	bootKey: Schema.optionalKey(NonEmptyText),
	restoreDigest: Schema.optionalKey(NonEmptyText),
	conn: NonEmptyText,
	epoch: Schema.optionalKey(PosInt),
	acceptedAt: NonNegInt,
	deliveredHead: Schema.optionalKey(NonNegInt),
	connectionRole: Schema.optionalKey(Schema.Literal("listener")),
	dirSub: Schema.optionalKey(
		stored({
			since: Schema.optionalKey(NonNegInt),
			liveEvery: Schema.Literals(hubDirectoryLiveIntervalsMs),
			watching: Schema.optionalKey(Schema.Boolean),
			keyEpochs: Schema.optionalKey(Schema.Literal(true)),
		}),
	),
	focus: Schema.optionalKey(
		args({ thread: Schema.NullOr(Schema.String), visible: Schema.Boolean, at: NonNegInt }),
	),
	presence: Schema.optionalKey(
		args({ state: Schema.String, idleSeconds: NonNegInt, at: NonNegInt }),
	),
	routes: Schema.Array(HubRouteTuple).pipe(Schema.check(Schema.isMaxLength(hubLimits.maxRoutes))),
};

export const HubWebSocketAttachment = Schema.Union([
	args({
		...attachmentBaseFields,
		state: Schema.Literal("pending"),
		authNonce: NonEmptyText,
		bootRequested: Schema.optionalKey(Schema.Literal(true)),
		ticket: AnyObject,
	}),
	args({
		...attachmentBaseFields,
		state: Schema.Literal("resume"),
		pendingResume: args({ expectEpoch: PosInt }),
	}),
	args({ ...attachmentBaseFields, state: Schema.Literal("boot"), bootNonce: NonEmptyText }),
	args({ ...attachmentBaseFields, state: Schema.Literal("ready") }),
]);
export type HubWebSocketAttachment = typeof HubWebSocketAttachment.Type;

const decodeAttachmentSync = Schema.decodeUnknownSync(HubWebSocketAttachment);

export function encodeHubAttachment(attachment: HubWebSocketAttachment): Uint8Array {
	const validated = decodeAttachmentSync(attachment);
	const encoded = utf8Encoder.encode(JSON.stringify(validated));
	if (encoded.byteLength > HUB_ATTACHMENT_MAX_BYTES) {
		throw new HubProtocolError({
			message: `WebSocket hibernation attachment exceeds ${HUB_ATTACHMENT_MAX_BYTES} bytes`,
		});
	}
	return encoded;
}

export function decodeHubAttachment(bytes: Uint8Array): HubWebSocketAttachment {
	if (bytes.byteLength > HUB_ATTACHMENT_MAX_BYTES) {
		throw new HubProtocolError({
			message: `WebSocket hibernation attachment exceeds ${HUB_ATTACHMENT_MAX_BYTES} bytes`,
		});
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(utf8Decoder.decode(bytes));
	} catch {
		throw new HubProtocolError({ message: "Malformed WebSocket hibernation attachment JSON" });
	}
	try {
		return decodeAttachmentSync(parsed);
	} catch {
		throw new HubProtocolError({ message: "Invalid WebSocket hibernation attachment schema" });
	}
}
