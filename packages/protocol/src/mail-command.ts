import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { canonicalBytes } from "./canonical.ts";
import {
	base64UrlDecode,
	base64UrlEncode,
	type P256PublicJwk,
	p256JwkToPublicKey,
	p256Sign,
	p256Verify,
} from "./crypto.ts";
import { type HpkeError, hpkeOpen, hpkeSeal } from "./hpke.ts";
import {
	MAILBOX_HPKE_INFO,
	MailCommand,
	packSealedMailboxBytes,
	unpackSealedMailboxBytes,
} from "./hub.ts";

const MAIL_COMMAND_DOMAIN = "hudson/mail-command/v1";

type UnsignedMailCommand = Omit<MailCommand, "sig">;

function mailCommandSigningBytes(
	account: string,
	host: string,
	command: UnsignedMailCommand,
): Uint8Array {
	const { sig: _sig, ...unsigned } = command as MailCommand;
	return canonicalBytes({ domain: MAIL_COMMAND_DOMAIN, account, host, command: unsigned });
}

export function signMailCommand(
	account: string,
	host: string,
	command: UnsignedMailCommand,
	devicePrivateKey: Uint8Array,
): MailCommand {
	const sig = base64UrlEncode(
		p256Sign(devicePrivateKey, mailCommandSigningBytes(account, host, command)),
	);
	return { ...command, sig } as MailCommand;
}

export function signMailCommandWith<E>(
	account: string,
	host: string,
	command: UnsignedMailCommand,
	sign: (bytes: Uint8Array) => Effect.Effect<Uint8Array, E>,
): Effect.Effect<MailCommand, E> {
	return sign(mailCommandSigningBytes(account, host, command)).pipe(
		Effect.map((signature) => ({ ...command, sig: base64UrlEncode(signature) }) as MailCommand),
	);
}

export function verifyMailCommand(
	account: string,
	host: string,
	command: MailCommand,
	deviceSigJwk: P256PublicJwk,
): boolean {
	let signature: Uint8Array;
	try {
		signature = base64UrlDecode(command.sig);
	} catch {
		return false;
	}
	return p256Verify(deviceSigJwk, mailCommandSigningBytes(account, host, command), signature);
}

export function sealMailCommand(
	hostKxJwk: P256PublicJwk,
	command: MailCommand,
): Effect.Effect<Uint8Array, HpkeError> {
	return hpkeSeal({
		recipientPublicKey: p256JwkToPublicKey(hostKxJwk),
		info: MAILBOX_HPKE_INFO,
		plaintext: canonicalBytes(command),
	}).pipe(Effect.map((box) => packSealedMailboxBytes(box.enc, box.ciphertext)));
}

const decodeMailCommand = Schema.decodeUnknownOption(MailCommand);

export function openMailCommand(
	hostKxPrivateKey: Uint8Array,
	sealed: Uint8Array,
): Effect.Effect<MailCommand | undefined> {
	return Effect.gen(function* () {
		const box = yield* Effect.try(() => {
			const unpacked = unpackSealedMailboxBytes(sealed);
			return {
				enc: Uint8Array.from(unpacked.enc),
				ciphertext: Uint8Array.from(unpacked.ciphertext),
			};
		}).pipe(Effect.option);
		if (box._tag === "None") return undefined;
		const opened = yield* hpkeOpen({
			recipientKey: hostKxPrivateKey,
			info: MAILBOX_HPKE_INFO,
			box: box.value,
		}).pipe(Effect.option);
		if (opened._tag === "None") return undefined;
		let parsed: unknown;
		try {
			parsed = JSON.parse(new TextDecoder().decode(opened.value));
		} catch {
			return undefined;
		}
		const command = decodeMailCommand(parsed);
		return command._tag === "Some" ? command.value : undefined;
	});
}
