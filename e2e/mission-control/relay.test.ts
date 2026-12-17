import { expect, test } from "bun:test";
import { p256Keygen, p256PublicKeyToJwk, p256Sign } from "@hudson/protocol/crypto";
import {
	type ContactCard,
	cardText,
	contactKey,
	openEnvelope,
	type ReviewEnvelope,
	readCard,
	sealEnvelope,
	signTake,
} from "@hudson/protocol/shared-review";
import * as Effect from "effect/Effect";
import { startRelay } from "./relay.ts";

const person = (name: string, letter: string) => {
	const signing = p256Keygen();
	const sealing = p256Keygen();
	const card: ContactCard = {
		accountId: `acct_${letter.repeat(26)}` as ContactCard["accountId"],
		hostId: `host_${letter.repeat(26)}` as ContactCard["hostId"],
		name,
		address: `${name.toLowerCase()}@example.com`,
		sig: p256PublicKeyToJwk(signing.publicKey),
		kx: p256PublicKeyToJwk(sealing.publicKey),
	};
	const sign = (message: Uint8Array) => p256Sign(signing.privateKey, message);
	return { card, sign, secret: sealing.privateKey };
};
type Person = ReturnType<typeof person>;

test("the relay carries a sealed message once to the one person it is for, and cannot read, forge or replay it", async () => {
	await using clean = new AsyncDisposableStack();
	const relay = startRelay(clean);
	const [robin, paloma, stranger] = [
		person("Robin", "a"),
		person("Paloma", "b"),
		person("Sam", "c"),
	];
	const post = async (path: string, body: unknown) => {
		const reply = await fetch(`${relay.url}/v1/reviews/${path}`, {
			method: "POST",
			body: JSON.stringify(body),
		});
		return { status: reply.status, body: (await reply.json()) as { envelopes?: ReviewEnvelope[] } };
	};
	const take = async (who: Person, done: readonly string[] = [], waitMs = 0, live = false) =>
		(
			await post(
				"take",
				signTake(
					{ key: who.card.sig, at: Date.now(), nonce: crypto.randomUUID(), live, done, waitMs },
					who.sign,
				),
			)
		).body.envelopes ?? [];
	const seal = (from: Person, to: Person, message: unknown, live = false, id?: string) =>
		Effect.runPromise(
			sealEnvelope({
				to: to.card,
				from: from.card.sig,
				live,
				at: Date.now(),
				message,
				sign: from.sign,
				...(id ? { id } : {}),
			}),
		);

	const text = cardText(paloma.card, paloma.sign);
	expect(readCard(text)).toEqual(paloma.card);
	expect(readCard(cardText({ ...paloma.card, name: "Robin" }, stranger.sign))).toBeUndefined();
	expect(readCard("paloma@example.com")).toBeUndefined();

	const words = { ask: "Can you try this before Thursday?" };
	const envelope = await seal(robin, paloma, words);
	expect((await post("put", envelope)).status).toBe(200);
	expect((await post("put", envelope)).status).toBe(200);
	expect((await post("put", { ...envelope, to: contactKey(stranger.card) })).status).toBe(401);
	expect(await take(stranger)).toEqual([]);
	const [arrived, ...more] = await take(paloma);
	expect(more).toEqual([]);
	if (!arrived) throw new Error("Nothing arrived.");
	expect(await Effect.runPromise(openEnvelope(arrived, paloma.secret))).toEqual(words);
	expect(
		await Effect.runPromise(Effect.flip(openEnvelope(arrived, stranger.secret))),
	).toMatchObject({ code: "open_failed" });
	expect(await take(paloma)).toHaveLength(1);
	expect(await take(paloma, [arrived.signature])).toEqual([]);

	const first = await seal(robin, paloma, words, false, "reply-1");
	await post("put", first);
	const again = await seal(robin, paloma, { ask: "The same request, once more" }, false, "reply-1");
	await post("put", again);
	expect(await take(paloma, [first.signature])).toEqual([again]);
	expect(await take(paloma, [again.signature])).toEqual([]);

	const used = signTake(
		{ key: paloma.card.sig, at: Date.now(), nonce: "once", live: false, done: [], waitMs: 0 },
		paloma.sign,
	);
	expect((await post("take", used)).status).toBe(200);
	expect((await post("take", used)).status).toBe(409);
	expect((await post("take", { ...used, nonce: "twice" })).status).toBe(401);

	const waiting = take(paloma, [], 5_000, true);
	await Bun.sleep(100);
	const typed = await seal(robin, paloma, { typing: "Show the finish day" }, true);
	await post("put", typed);
	expect((await waiting).map(({ id }) => id)).toEqual([typed.id]);
	expect(await take(paloma, [], 0, true)).toEqual([]);
	const old = await Effect.runPromise(
		sealEnvelope({
			to: paloma.card,
			from: robin.card.sig,
			live: true,
			at: Date.now() - 600_000,
			message: {},
			sign: robin.sign,
		}),
	);
	expect((await post("put", old)).status).toBe(401);
	expect(relay.carried.join("")).not.toContain("Thursday");
	expect(relay.carried.join("")).not.toContain("finish day");
}, 30_000);
