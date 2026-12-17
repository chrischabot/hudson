import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	base64UrlEncode,
	p256Keygen,
	p256PublicKeyToJwk,
	p256Sign,
	randomBytes,
} from "@hudson/protocol/crypto";
import { SharedMessage } from "@hudson/protocol/shared-ops";
import {
	openEnvelope,
	ReviewEnvelope,
	readCard,
	sealEnvelope,
	signTake,
} from "@hudson/protocol/shared-review";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { until } from "../executive/driver/host.ts";
import { startMorning } from "./morning.ts";
import { anchorOn, pen, startShared } from "./shared.ts";
import { buildDashboard, studio } from "./studio.ts";

const QUIET = studio({ revised: { time: "THU", note: "" }, results: [] }).reply;
const said = (review: string, digest: string, body: string) => ({
	op: "submit" as const,
	review,
	requestId: randomUUID(),
	digest,
	words: "",
	comments: [{ id: randomUUID(), body, anchor: anchorOn("Teams", "#teams"), answers: null }],
});
const stored = (home: string) => {
	const db = new Database(join(home, "host.sqlite"), { readonly: true });
	try {
		return JSON.stringify(
			db.query("SELECT key,value_json FROM kv WHERE key >= 'shared_' AND key < 'shared`'").all(),
		);
	} finally {
		db.close();
	}
};

test("MC35 J06 a forwarded invitation, a copied link and a removed person get the same closed door", async () => {
	await using clean = new AsyncDisposableStack();
	const room = await startShared(clean, QUIET, ["Meher", "Paloma"]);
	const { act, follow, guests, joined, owner, relay, start, write } = room;
	const page = await buildDashboard(room);
	const scope = page.source;
	const review = await start(page, ["Meher", "Paloma"], { question: "Is the plan right?" });
	const { generation } = await joined(guests.Meher, review);
	await joined(guests.Paloma, review);

	const thief = { sig: p256Keygen(), kx: p256Keygen() };
	const card = readCard(room.ownerKey ?? "");
	if (!card) throw new Error("The owner has no card.");
	const invitation = stored(guests.Meher.home).match(/"code\\?":\\?"([^"\\]+)/u)?.[1] ?? "";
	expect(invitation.length).toBeGreaterThan(20);
	const sig = p256PublicKeyToJwk(thief.sig.publicKey);
	const sign = (bytes: Uint8Array) => p256Sign(thief.sig.privateKey, bytes);
	const post = async (path: string, body: unknown) =>
		(await fetch(`${relay.url}${path}`, { method: "POST", body: JSON.stringify(body) })).json();
	for (const request of [
		{ op: "open", review, code: invitation },
		{ op: "read", review },
		{ op: "page", review, digest: page.digest },
		{ op: "read", review: randomUUID() },
	]) {
		const re = randomUUID();
		await post(
			"/v1/reviews/put",
			await Effect.runPromise(
				sealEnvelope({
					to: card,
					from: sig,
					live: true,
					at: Date.now(),
					message: { kind: "ask", re, kx: p256PublicKeyToJwk(thief.kx.publicKey), request },
					sign,
				}),
			),
		);
		const answer = await until(async () => {
			const take = signTake(
				{
					key: sig,
					at: Date.now(),
					nonce: base64UrlEncode(randomBytes(18)),
					done: [],
					live: true,
					waitMs: 1_000,
				},
				sign,
			);
			const { envelopes } = Schema.decodeUnknownSync(
				Schema.Struct({ envelopes: Schema.Array(ReviewEnvelope) }),
			)(await post("/v1/reviews/take", take));
			const [envelope] = envelopes;
			return envelope
				? Schema.decodeUnknownSync(SharedMessage)(
						await Effect.runPromise(openEnvelope(envelope, thief.kx.privateKey)),
					)
				: undefined;
		});
		expect(answer).toMatchObject({
			kind: "refused",
			code: "closed",
			words: "This review isn’t open to you.",
		});
	}

	const words = "Ruben should hear about the finance numbers first";
	const { says } = pen(page.digest, generation);
	await write(guests.Paloma, review, says(words));
	await guests.Paloma.call("shared.draft", {
		review,
		draft: {
			composing: { id: randomUUID(), body: words, anchor: null, answers: null },
			staged: [],
		},
	});
	await until(
		async () => (await follow(guests.Meher, review)).live[0]?.text === words || undefined,
	);
	expect(stored(guests.Paloma.home)).toContain(words);
	expect(stored(guests.Meher.home)).not.toContain(words);
	const watching = follow(
		guests.Paloma,
		review,
		undefined,
		(await follow(guests.Paloma, review)).tick,
	);
	await owner.call("shared.people", {
		scope,
		review,
		add: [],
		remove: [room.keys.Paloma],
	});
	expect(await watching).toMatchObject({ state: "gone", view: null, live: [], draft: null });
	const left = stored(guests.Paloma.home);
	for (const secret of [words, "Is the plan right?", "Move dashboard"])
		expect(left).not.toContain(secret);
	await expect(guests.Paloma.call("shared.page", { review, digest: page.digest })).rejects.toThrow(
		"isn’t open to you",
	);
	await expect(act(guests.Paloma, said(review, page.digest, "Still here"))).rejects.toThrow(
		"isn’t open to you",
	);
	expect(await room.list(guests.Paloma)).toEqual([]);
	const after = await until(async () => {
		const { live, view } = await follow(guests.Meher, review);
		return live.length === 0 && view?.people.length === 1 ? view : undefined;
	});
	expect(after.generation).toBeGreaterThan(generation);
	const mine = pen(page.digest, generation);
	await write(guests.Meher, review, mine.says("Written for the old group"));
	await write(
		guests.Meher,
		review,
		mine.says("Written for this group", { generation: after.generation }),
	);
	await until(
		async () =>
			(await follow(owner, review, scope)).live[0]?.text === "Written for this group" || undefined,
	);
	await act(guests.Meher, said(review, page.digest, "I’m still in"));
	expect((await follow(owner, review, scope)).view?.comments).toHaveLength(1);
}, 120_000);

test("MC38 J05 J09 a reply survives a lost connection and a crash on either side, and arrives once", async () => {
	await using clean = new AsyncDisposableStack();
	const room = await startShared(clean, QUIET, ["Meher"]);
	const { act, follow, guests, joined, owner, relay, start } = room;
	const page = await buildDashboard(room);
	const scope = page.source;
	const review = await start(page, ["Meher"]);
	await joined(guests.Meher, review);

	relay.cut();
	const first = said(review, page.digest, "Written on the train");
	expect(await act(guests.Meher, first)).toEqual({ state: "waiting" });
	expect((await follow(guests.Meher, review)).sending).toBe(true);
	await guests.Meher.crash();
	await guests.Meher.restart();
	expect((await follow(guests.Meher, review)).state).toBe("offline");
	relay.mend();
	await until(async () => {
		const { sending, view } = await follow(guests.Meher, review);
		return !sending && view?.comments.length === 1 ? true : undefined;
	}, 40_000);

	await owner.crash();
	const second = said(review, page.digest, "Written while they were away");
	expect(await act(guests.Meher, second)).toEqual({ state: "waiting" });
	await owner.restart();
	const bodies = async () =>
		(await follow(owner, review, scope)).view?.comments.map(({ body }) => body) ?? [];
	await until(async () => ((await bodies()).length === 2 ? true : undefined), 40_000);
	expect(await act(guests.Meher, second)).toEqual({ state: "sent" });
	expect(await bodies()).toEqual(["Written on the train", "Written while they were away"]);
	await expect(
		act(guests.Meher, { ...second, comments: [], words: "Something else" }),
	).rejects.toThrow("already sent with other words");
}, 150_000);

test("J06 a page is covered when the owner’s computer has been silent for a minute, and comes back only after it agrees", async () => {
	await using clean = new AsyncDisposableStack();
	const room = await startShared(clean, QUIET, ["Meher"]);
	const { follow, guests, joined, owner, relay, start } = room;
	const page = await buildDashboard(room);
	const review = await start(page, ["Meher"]);
	await joined(guests.Meher, review);
	const pass = async (ms: number) => {
		relay.advance(ms);
		await Promise.all([guests.Meher.advance(ms), owner.advance(ms)]);
	};
	relay.cut();
	await pass(40_000);
	const held = await follow(guests.Meher, review);
	expect(held.state).toBe("ready");
	expect(held.leaseMs).toBeLessThan(21_000);
	await pass(21_000);
	expect(await follow(guests.Meher, review)).toMatchObject({
		state: "offline",
		view: null,
		live: [],
	});
	relay.mend();
	await until(
		async () => (await follow(guests.Meher, review)).state === "ready" || undefined,
		40_000,
	);
}, 90_000);

test("sharing is off unless a relay was set up for it", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean, QUIET);
	const page = await buildDashboard(morning);
	expect(await morning.host.call("shared.me")).toMatchObject({
		enabled: false,
		card: null,
		people: [],
	});
	for (const [method, params] of [
		["shared.introduce", { name: "Alex", address: "a@example.test" }],
		[
			"shared.start",
			{ scope: page.source, digest: page.digest, question: "Look?", options: [], people: [] },
		],
		["shared.follow", { review: randomUUID() }],
	] as const)
		await expect(morning.host.call(method, params)).rejects.toThrow("turned off");
});
