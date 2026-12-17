import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { canonicalBytes, signedBytes } from "./canonical.ts";
import {
	base64UrlDecode,
	base64UrlEncode,
	p256JwkToPublicKey,
	p256Verify,
	randomBytes,
} from "./crypto.ts";
import { words } from "./decision-view.ts";
import { Base64UrlString, NonEmptyText, NonNegInt } from "./fields.ts";
import { type HpkeError, hpkeOpen, hpkeSeal } from "./hpke.ts";
import { AccountId, HostId } from "./ids.ts";
import { jwkThumbprint, P256PublicJwkSchema } from "./trust.ts";

const CARD = "hudson/review-contact/v1";
const ENVELOPE = "hudson/review-envelope/v1";
const TAKE = "hudson/review-take/v1";
const PREFIX = "hudson-card:";
const MAX_SEALED = 1_600_000;
export const CLOCK_SLACK_MS = 120_000;

export const ContactKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));
const Card = Schema.Struct({
	accountId: AccountId,
	hostId: HostId,
	name: words(80),
	address: words(200),
	sig: P256PublicJwkSchema,
	kx: P256PublicJwkSchema,
});
export type ContactCard = typeof Card.Type;
const SignedCard = Schema.Struct({ card: Card, signature: Base64UrlString });

export const contactKey = ({ sig }: Pick<ContactCard, "sig">): string => jwkThumbprint(sig);

type Sign = (message: Uint8Array) => Uint8Array;

export const cardText = (card: ContactCard, sign: Sign): string =>
	`${PREFIX}${base64UrlEncode(canonicalBytes({ card, signature: base64UrlEncode(sign(signedBytes(CARD, card))) }))}`;

// invariant(mission-control-05): a contact is somebody who handed over a card their own computer signed. A name or an address that was only typed is never enough to share with.
export function readCard(text: string): ContactCard | undefined {
	const body = text.trim();
	if (!body.startsWith(PREFIX) || body.length > 4096) return undefined;
	try {
		const { card, signature } = Schema.decodeUnknownSync(SignedCard)(
			JSON.parse(new TextDecoder().decode(base64UrlDecode(body.slice(PREFIX.length)))),
			{ onExcessProperty: "error" },
		);
		return p256Verify(card.sig, signedBytes(CARD, card), base64UrlDecode(signature))
			? card
			: undefined;
	} catch {
		return undefined;
	}
}

const Sealed = Schema.Struct({
	to: ContactKey,
	from: P256PublicJwkSchema,
	id: NonEmptyText.check(Schema.isMaxLength(80)),
	live: Schema.Boolean,
	at: NonNegInt,
	enc: Base64UrlString,
	sealed: Base64UrlString.check(Schema.isMaxLength(Math.ceil((MAX_SEALED * 4) / 3))),
});
export const ReviewEnvelope = Schema.Struct({ ...Sealed.fields, signature: Base64UrlString });
export type ReviewEnvelope = typeof ReviewEnvelope.Type;

const Take = Schema.Struct({
	key: P256PublicJwkSchema,
	at: NonNegInt,
	nonce: NonEmptyText.check(Schema.isMaxLength(80)),
	live: Schema.Boolean,
	done: Schema.Array(NonEmptyText).check(Schema.isMaxLength(64)),
	waitMs: NonNegInt.check(Schema.isLessThanOrEqualTo(25_000)),
});
export const ReviewTake = Schema.Struct({ ...Take.fields, signature: Base64UrlString });
export type ReviewTake = typeof ReviewTake.Type;

export const signTake = (take: typeof Take.Type, sign: Sign): ReviewTake => ({
	...take,
	signature: base64UrlEncode(sign(signedBytes(TAKE, take))),
});
export const verifyTake = ({ signature, ...take }: ReviewTake): boolean =>
	p256Verify(take.key, signedBytes(TAKE, take), base64UrlDecode(signature));
export const verifyEnvelope = ({ signature, ...envelope }: ReviewEnvelope): boolean =>
	p256Verify(envelope.from, signedBytes(ENVELOPE, envelope), base64UrlDecode(signature));

const bound = (to: string, from: string, id: string, live: boolean, at: number) =>
	canonicalBytes({ to, from, id, live, at });

export const sealEnvelope = (input: {
	readonly to: Pick<ContactCard, "kx" | "sig">;
	readonly from: ContactCard["sig"];
	readonly live: boolean;
	readonly at: number;
	readonly message: unknown;
	readonly id?: string;
	readonly sign: Sign;
}): Effect.Effect<ReviewEnvelope, HpkeError> =>
	Effect.gen(function* () {
		const to = contactKey(input.to);
		const id = input.id ?? base64UrlEncode(randomBytes(18));
		const box = yield* hpkeSeal({
			recipientPublicKey: p256JwkToPublicKey(input.to.kx),
			info: ENVELOPE,
			aad: bound(to, jwkThumbprint(input.from), id, input.live, input.at),
			plaintext: canonicalBytes(input.message),
		});
		const envelope = {
			to,
			from: input.from,
			id,
			live: input.live,
			at: input.at,
			enc: base64UrlEncode(box.enc),
			sealed: base64UrlEncode(box.ciphertext),
		};
		return {
			...envelope,
			signature: base64UrlEncode(input.sign(signedBytes(ENVELOPE, envelope))),
		};
	});

// invariant(mission-control-05): the relay only carries. Who wrote a message and who may read it is settled here, from the two computers' own keys.
export const openEnvelope = (
	envelope: ReviewEnvelope,
	recipientKey: Uint8Array,
): Effect.Effect<unknown, HpkeError> =>
	hpkeOpen({
		recipientKey,
		info: ENVELOPE,
		aad: bound(envelope.to, jwkThumbprint(envelope.from), envelope.id, envelope.live, envelope.at),
		box: {
			enc: base64UrlDecode(envelope.enc),
			ciphertext: base64UrlDecode(envelope.sealed),
		},
	}).pipe(Effect.map((plain): unknown => JSON.parse(new TextDecoder().decode(plain))));
