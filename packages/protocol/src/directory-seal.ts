import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { canonicalBytes } from "./canonical.ts";
import {
	base64UrlDecode,
	base64UrlEncode,
	concatBytes,
	type P256PublicJwk,
	p256JwkToPublicKey,
	randomBytes,
	toOwnedBytes,
} from "./crypto.ts";
import { HpkeError, hpkeOpen, hpkeSeal } from "./hpke.ts";
import { type HubShellRecord, packSealedMailboxBytes, unpackSealedMailboxBytes } from "./hub.ts";

const SHELL_DOMAIN = "hudson/directory-shell/v1";
const SHELL_KEY_INFO = "hudson/directory-key/v1";
const NONCE_BYTES = 12;
const KEY_BYTES = 32;
const GCM_TAG_BYTES = 16;
const PADDING_BLOCK_BYTES = 512;
const LENGTH_PREFIX_BYTES = 4;

export const DirectoryThreadSummary = Schema.Struct({
	threadId: Schema.String,
	title: Schema.String,
	kind: Schema.String,
	lifecycle: Schema.String,
	projectId: Schema.NullOr(Schema.String),
	pinned: Schema.Boolean,
	createdMs: Schema.Number,
	updatedMs: Schema.Number,
});
export type DirectoryThreadSummary = typeof DirectoryThreadSummary.Type;

type DirectoryShellHeader = Omit<HubShellRecord, "keyWrap" | "sealed" | "movedTo">;

interface DirectoryRecipient {
	readonly principalId: string;
	readonly kx: P256PublicJwk;
}

const KeyWraps = Schema.Record(Schema.String, Schema.String);
const decodeWraps = Schema.decodeUnknownOption(Schema.fromJsonString(KeyWraps));
const decodeSummary = Schema.decodeUnknownOption(Schema.fromJsonString(DirectoryThreadSummary));

function shellAad(account: string, header: DirectoryShellHeader): Uint8Array<ArrayBuffer> {
	return toOwnedBytes(
		canonicalBytes({
			domain: SHELL_DOMAIN,
			account,
			thread: header.thread,
			host: header.host,
			rev: header.rev,
			epoch: header.epoch,
			class: header.class,
			sortMinute: header.sortMinute,
			keyEpoch: header.keyEpoch,
			tkid: header.tkid,
		}),
	);
}

function pad(body: Uint8Array): Uint8Array<ArrayBuffer> {
	const total =
		Math.ceil(
			(body.byteLength + LENGTH_PREFIX_BYTES + NONCE_BYTES + GCM_TAG_BYTES) / PADDING_BLOCK_BYTES,
		) *
			PADDING_BLOCK_BYTES -
		NONCE_BYTES -
		GCM_TAG_BYTES;
	const padded = new Uint8Array(total);
	new DataView(padded.buffer).setUint32(0, body.byteLength);
	padded.set(body, LENGTH_PREFIX_BYTES);
	return padded;
}

function unpad(padded: Uint8Array): Uint8Array | undefined {
	if (padded.byteLength < LENGTH_PREFIX_BYTES) return undefined;
	const length = new DataView(padded.buffer, padded.byteOffset).getUint32(0);
	const end = LENGTH_PREFIX_BYTES + length;
	if (end > padded.byteLength || padded.subarray(end).some((byte) => byte !== 0)) return undefined;
	return padded.subarray(LENGTH_PREFIX_BYTES, end);
}

function importContentKey(key: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt") {
	return crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, [usage]);
}

export function sealDirectoryShell(
	account: string,
	header: DirectoryShellHeader,
	summary: DirectoryThreadSummary,
	recipients: readonly DirectoryRecipient[],
): Effect.Effect<HubShellRecord, HpkeError> {
	return Effect.gen(function* () {
		if (summary.threadId !== header.thread)
			return yield* new HpkeError({
				code: "integrity_mismatch",
				message: "Directory summary does not describe its shell's thread",
			});
		if (recipients.length === 0)
			return yield* new HpkeError({
				code: "seal_failed",
				message: "A directory shell needs at least one recipient device",
			});
		const aad = shellAad(account, header);
		const key = randomBytes(KEY_BYTES);
		const nonce = randomBytes(NONCE_BYTES);
		const ciphertext = yield* Effect.tryPromise({
			try: async () =>
				new Uint8Array(
					await crypto.subtle.encrypt(
						{ name: "AES-GCM", iv: nonce, additionalData: aad },
						await importContentKey(key, "encrypt"),
						pad(canonicalBytes(summary)),
					),
				),
			catch: (cause) =>
				new HpkeError({ code: "seal_failed", message: "Directory shell sealing failed", cause }),
		});
		const wraps: Record<string, string> = {};
		for (const recipient of recipients) {
			const box = yield* hpkeSeal({
				recipientPublicKey: p256JwkToPublicKey(recipient.kx),
				info: SHELL_KEY_INFO,
				aad,
				plaintext: key,
			});
			wraps[recipient.principalId] = base64UrlEncode(
				packSealedMailboxBytes(box.enc, box.ciphertext),
			);
		}
		return {
			...header,
			keyWrap: toOwnedBytes(canonicalBytes(wraps)),
			sealed: concatBytes(nonce, ciphertext),
		};
	});
}

export type DirectoryKeyOpener = (wrap: {
	readonly info: string;
	readonly aad: Uint8Array<ArrayBuffer>;
	readonly box: {
		readonly enc: Uint8Array<ArrayBuffer>;
		readonly ciphertext: Uint8Array<ArrayBuffer>;
	};
}) => Effect.Effect<Uint8Array, HpkeError>;

export function openDirectoryShell(params: {
	readonly account: string;
	readonly shell: HubShellRecord;
	readonly principalId: string;
	readonly kxPrivateKey: Uint8Array | DirectoryKeyOpener;
}): Effect.Effect<DirectoryThreadSummary, HpkeError> {
	return Effect.gen(function* () {
		const { shell } = params;
		const invalid = (message: string) => new HpkeError({ code: "invalid_ciphertext", message });
		if (shell.movedTo !== undefined || shell.sealed.byteLength <= NONCE_BYTES)
			return yield* invalid("Directory shell has no sealed summary");
		const wraps = decodeWraps(new TextDecoder().decode(shell.keyWrap));
		const wrap = wraps._tag === "Some" ? wraps.value[params.principalId] : undefined;
		if (wrap === undefined)
			return yield* new HpkeError({
				code: "open_failed",
				message: "Directory shell is not sealed to this device",
			});
		const box = yield* Effect.try({
			try: () => {
				const unpacked = unpackSealedMailboxBytes(base64UrlDecode(wrap));
				return {
					enc: Uint8Array.from(unpacked.enc),
					ciphertext: Uint8Array.from(unpacked.ciphertext),
				};
			},
			catch: () => invalid("Malformed directory key"),
		});
		const aad = shellAad(params.account, shell);
		const key =
			typeof params.kxPrivateKey === "function"
				? yield* params.kxPrivateKey({ info: SHELL_KEY_INFO, aad, box })
				: yield* hpkeOpen({ recipientKey: params.kxPrivateKey, info: SHELL_KEY_INFO, aad, box });
		const padded = yield* Effect.tryPromise({
			try: async () =>
				new Uint8Array(
					await crypto.subtle.decrypt(
						{
							name: "AES-GCM",
							iv: toOwnedBytes(shell.sealed.subarray(0, NONCE_BYTES)),
							additionalData: aad,
						},
						await importContentKey(toOwnedBytes(key), "decrypt"),
						toOwnedBytes(shell.sealed.subarray(NONCE_BYTES)),
					),
				),
			catch: (cause) =>
				new HpkeError({ code: "open_failed", message: "Directory shell did not open", cause }),
		});
		const body = unpad(padded);
		if (body === undefined) return yield* invalid("Directory shell padding is malformed");
		const summary = decodeSummary(new TextDecoder().decode(body));
		if (summary._tag === "None") return yield* invalid("Directory shell is not a thread summary");
		if (summary.value.threadId !== shell.thread)
			return yield* new HpkeError({
				code: "integrity_mismatch",
				message: "Directory summary does not describe its shell's thread",
			});
		return summary.value;
	});
}
