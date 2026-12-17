import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlDecode } from "@hudson/protocol/crypto";
import {
	LEASE_MS,
	type LivePacket,
	type Pointing,
	type SharedAct,
	type SharedMessage,
	type SharedPage,
	type SharedRequest,
	type SharedView,
} from "@hudson/protocol/shared-ops";
import { contactKey, readCard } from "@hudson/protocol/shared-review";
import type { Following, SavedDraft } from "@hudson/protocol/ssp/shared";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { HostIdentityRecord } from "../identity.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { Address, Received, ReviewLink } from "./link.ts";
import { forget, rowsUnder, type SharedPeople } from "./people.ts";
import type { Rooms } from "./rooms.ts";

const GUEST = "shared_guest:";
const SEND = "shared_send:";
const DRAFT = "shared_draft:";
const ANSWER_MS = 8_000;
const RENEW_MS = LEASE_MS / 2;
const FOLLOW_MS = 12_000;
const RESEND_MS = 30_000;

export interface GuestReview {
	readonly review: string;
	readonly code: string;
	readonly state: "invited" | "opened" | "answered" | "closed" | "removed";
	readonly issuer: Address & { readonly key: string; readonly name: string };
	readonly title: string;
	readonly question: string;
	readonly people: readonly string[];
	readonly digest: string | null;
	readonly answered: string | null;
	readonly problem: string | null;
	readonly expiresMs: number;
	readonly at: number;
	readonly updated: number;
}
interface Sending {
	readonly re: string;
	readonly review: string;
	readonly request: SharedAct;
}

const gone = () =>
	new HostCallError({ code: "not_found", message: "This review isn’t open to you." });
const offline = () =>
	new HostCallError({ code: "unavailable", message: "Their computer can’t be reached right now." });

export const savedDraft = (store: HostStoreWorkerService, review: string) =>
	store.getKv(`${DRAFT}${review}`).pipe(
		Effect.mapError(mapStoreErr),
		Effect.map((draft) => (draft as SavedDraft | undefined) ?? null),
	);
export const saveDraft = (
	store: HostStoreWorkerService,
	review: string,
	draft: SavedDraft | null,
): Effect.Effect<void, HostCallError> =>
	(draft === null
		? store.write((tx) => void forget(tx, `${DRAFT}${review}`))
		: store.setKv(`${DRAFT}${review}`, draft)
	).pipe(Effect.asVoid, Effect.mapError(mapStoreErr));

export function makeGuest(deps: {
	readonly identity: HostIdentityRecord;
	readonly store: HostStoreWorkerService;
	readonly people: SharedPeople;
	readonly link: ReviewLink;
	readonly rooms: Rooms;
	readonly changed: (now: number) => void;
}) {
	const { changed, identity, link, people, rooms, store } = deps;
	const views = new Map<string, { readonly view: SharedView; readonly until: number }>();
	const stale = new Set<string>();
	const waiting = new Map<string, Deferred.Deferred<SharedMessage>>();
	const sentAt = new Map<string, number>();

	const recordOf = (review: string) =>
		store.getKv(`${GUEST}${review}`).pipe(
			Effect.mapError(mapStoreErr),
			Effect.map((value) => value as GuestReview | undefined),
		);
	const open = (review: string) =>
		recordOf(review).pipe(
			Effect.flatMap((record) =>
				record && record.state !== "removed" ? Effect.succeed(record) : Effect.fail(gone()),
			),
		);
	const save = (record: GuestReview) =>
		store.setKv(`${GUEST}${record.review}`, record).pipe(Effect.mapError(mapStoreErr));
	const sendings = rowsUnder<Sending>(store, SEND);

	// invariant(mission-control-05): losing access takes everything with it. The page, other people’s words, the title and this person’s own unsent words are all removed, and only the fact that the invitation ended is kept.
	const purge = (record: GuestReview, now: number) =>
		Effect.gen(function* () {
			views.delete(record.review);
			const held = (yield* sendings).filter(({ review }) => review === record.review);
			yield* store
				.write((tx) => {
					forget(tx, `${DRAFT}${record.review}`);
					for (const { re } of held) forget(tx, `${SEND}${re}`);
				})
				.pipe(Effect.mapError(mapStoreErr));
			yield* save({
				...record,
				state: "removed",
				title: "",
				question: "",
				people: [],
				digest: null,
				answered: null,
				problem: null,
				updated: now,
			});
			rooms.silence(record.review);
			changed(now);
		});

	const adopt = (record: GuestReview, view: SharedView, askedAt: number) =>
		Effect.gen(function* () {
			views.set(record.review, { view, until: askedAt + LEASE_MS });
			stale.delete(record.review);
			rooms.outdate(record.review, view.generation);
			for (const { author, id } of view.comments)
				rooms.retire(record.review, author, [id.slice(id.indexOf("/") + 1)]);
			const mine = view.people.find(({ key }) => key === people.key)?.state;
			const next: GuestReview = {
				...record,
				state: view.open ? (mine === "answered" ? "answered" : "opened") : "closed",
				title: view.title,
				question: view.question,
				people: view.people.flatMap(({ key, name }) => (key === people.key ? [] : [name])),
				digest: view.digest,
			};
			const moved =
				next.state !== record.state || next.digest !== record.digest || next.title !== record.title;
			if (!moved) return;
			yield* save({ ...next, updated: askedAt });
			changed(askedAt);
		});

	const ask = (record: GuestReview, request: SharedRequest, id?: string) => {
		const re = id ?? mintUuidv7Sync();
		return Effect.gen(function* () {
			const heard = yield* Deferred.make<SharedMessage>();
			waiting.set(re, heard);
			const askedAt = yield* Clock.currentTimeMillis;
			yield* link.send(
				record.issuer,
				{ kind: "ask", re, kx: identity.kxPublicJwk, request },
				id === undefined ? {} : { id },
			);
			sentAt.set(re, askedAt);
			const reply = yield* Deferred.await(heard).pipe(Effect.timeoutOption(ANSWER_MS));
			return { askedAt, reply: Option.getOrUndefined(reply) };
		}).pipe(Effect.ensuring(Effect.sync(() => waiting.delete(re))));
	};

	const refresh = (record: GuestReview) =>
		Effect.gen(function* () {
			const { review } = record;
			const { askedAt, reply } = yield* ask(
				record,
				record.state === "invited"
					? { op: "open", review, code: record.code }
					: { op: "read", review },
			);
			if (reply?.kind === "view") yield* adopt(record, reply.view, askedAt);
			else if (reply?.kind === "refused") yield* purge(record, askedAt);
		}).pipe(Effect.ignore);

	const settle = (sending: Sending, message: SharedMessage, now: number) =>
		Effect.gen(function* () {
			const { re, request, review } = sending;
			const record = yield* recordOf(review);
			const drop = (alsoDraft: boolean) =>
				store
					.write((tx) => {
						forget(tx, `${SEND}${re}`);
						if (alsoDraft) forget(tx, `${DRAFT}${review}`);
					})
					.pipe(Effect.mapError(mapStoreErr));
			if (!record || record.state === "removed") return yield* drop(true);
			if (message.kind === "refused" && message.code === "closed") return yield* purge(record, now);
			if (message.kind === "refused") {
				yield* save({ ...record, problem: message.words, updated: now });
				stale.add(review);
				yield* drop(false);
			} else if (message.kind === "view") {
				const replied = request.op === "submit" || request.op === "position";
				const next = {
					...record,
					problem: null,
					...(replied ? { answered: message.view.digest } : {}),
				};
				yield* save({ ...next, updated: now });
				yield* adopt(next, message.view, now);
				yield* drop(request.op === "submit");
			}
			rooms.bump(review);
			changed(now);
		});

	const mine = (record: GuestReview | undefined, from: string): record is GuestReview =>
		record !== undefined && record.state !== "removed" && record.issuer.key === from;

	const hear = ({ from, message, now }: Received) =>
		Effect.gen(function* () {
			switch (message.kind) {
				case "invite": {
					const card = readCard(message.card);
					if (!card || contactKey(card) !== from || message.expiresMs <= now) return;
					const prior = yield* recordOf(message.review);
					if (prior && (prior.issuer.key !== from || prior.code === message.code)) return;
					yield* people.keep(card);
					yield* save({
						review: message.review,
						code: message.code,
						state: "invited",
						issuer: { key: from, name: card.name, sig: card.sig, kx: card.kx },
						title: message.title,
						question: message.question,
						people: message.people,
						digest: null,
						answered: null,
						problem: null,
						expiresMs: message.expiresMs,
						at: now,
						updated: now,
					});
					return changed(now);
				}
				case "view":
				case "page":
				case "refused": {
					const held = (yield* store
						.getKv(`${SEND}${message.re}`)
						.pipe(Effect.mapError(mapStoreErr))) as Sending | undefined;
					const record = held && (yield* recordOf(held.review));
					if (held && record?.issuer.key === from) yield* settle(held, message, now);
					const heard = waiting.get(message.re);
					waiting.delete(message.re);
					if (heard) yield* Deferred.succeed(heard, message);
					return;
				}
				case "changed": {
					const record = yield* recordOf(message.review);
					if (!mine(record, from)) return;
					stale.add(message.review);
					rooms.bump(message.review);
					if (record.state === "invited") return;
					const state = message.open
						? record.state === "closed"
							? "opened"
							: record.state
						: "closed";
					if (record.digest === message.digest && record.state === state) return;
					yield* save({ ...record, digest: message.digest, state, updated: now });
					return changed(now);
				}
				case "removed": {
					const record = yield* recordOf(message.review);
					if (mine(record, from)) yield* purge(record, now);
					return;
				}
				case "live":
				case "point": {
					const { author, review } = message;
					const held = views.get(review);
					const known = held?.view.people.some(({ key }) => key === author);
					if (author === people.key || !held || (!known && author !== held.view.owner.key)) return;
					const record = yield* recordOf(review);
					if (!mine(record, from)) return;
					if (message.kind === "live") rooms.write(review, author, message.packet, now);
					else rooms.point(review, author, message.point, now);
				}
			}
		});

	const current = (review: string, now: number) => {
		const held = views.get(review);
		if (held && held.until > now) return held;
		views.delete(review);
		return undefined;
	};

	return {
		hear,
		list: rowsUnder<GuestReview>(store, GUEST),
		resend: Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			for (const { re, request, review } of yield* sendings) {
				if (now - (sentAt.get(re) ?? 0) < RESEND_MS) continue;
				const record = yield* recordOf(review);
				if (!record || record.state === "removed") continue;
				yield* link.send(
					record.issuer,
					{ kind: "ask", re, kx: identity.kxPublicJwk, request },
					{ id: re },
				);
				sentAt.set(re, now);
			}
		}).pipe(Effect.ignore),
		follow: (review: string, after: number | undefined) =>
			Effect.gen(function* () {
				const before = yield* Clock.currentTimeMillis;
				const lease = (current(review, before)?.until ?? before) - before;
				if (after !== undefined)
					yield* rooms.wait(
						review,
						after,
						Math.min(FOLLOW_MS, lease > RENEW_MS ? lease - RENEW_MS : lease > 0 ? 2_000 : 500),
						before,
					);
				const record = yield* recordOf(review);
				const looked = yield* Clock.currentTimeMillis;
				const kept = current(review, looked);
				if (
					record &&
					record.state !== "removed" &&
					(!kept || stale.has(review) || kept.until - looked <= RENEW_MS)
				)
					yield* refresh(record);
				const now = yield* Clock.currentTimeMillis;
				const held = current(review, now);
				const settled = yield* recordOf(review);
				const lost = !settled || settled.state === "removed";
				const names = new Map([
					...(held?.view.people ?? []).map(({ key, name }) => [key, name] as const),
					...(held ? [[held.view.owner.key, held.view.owner.name] as const] : []),
				]);
				const nameOf = (key: string) => names.get(key);
				const tick = rooms.tick(review);
				return {
					role: "guest",
					me: people.key as Following["me"],
					tick,
					state: lost ? "gone" : held ? "ready" : "offline",
					view: held?.view ?? null,
					leaseMs: held ? held.until - now : 0,
					live: held ? rooms.live(review, now, nameOf, people.key) : [],
					pointers: held ? rooms.pointers(review, now, nameOf, people.key) : [],
					sending: (yield* sendings).some(
						(one) => one.review === review && one.request.op === "submit",
					),
					problem: settled?.problem ?? null,
					unsent: [],
					draft: lost ? null : yield* savedDraft(store, review),
				} satisfies Following;
			}),
		page: (review: string, digest: string): Effect.Effect<SharedPage, HostCallError> =>
			Effect.gen(function* () {
				const record = yield* open(review);
				const { askedAt, reply } = yield* ask(record, { op: "page", review, digest });
				if (reply?.kind === "refused") {
					if (reply.code === "closed") yield* refresh(record);
					return yield* gone();
				}
				if (reply?.kind !== "page") return yield* offline();
				const { data } = reply.page;
				if (data === null || sha256Hex(base64UrlDecode(data)) !== digest || askedAt <= 0)
					return yield* gone();
				return reply.page;
			}),
		// invariant(mission-control-05): a reply is written down before it leaves and is called sent only when the owner’s computer says it has it. The same ID goes with every retry of the same words, so a late answer to other words is never taken for this one.
		act: (request: SharedAct, requestId: string) =>
			Effect.gen(function* () {
				const { review } = request;
				const record = yield* open(review);
				const re = `${requestId}.${sha256Hex(canonicalJson(request)).slice(0, 16)}`;
				const sending = { re, review, request } satisfies Sending;
				yield* store.setKv(`${SEND}${re}`, sending).pipe(Effect.mapError(mapStoreErr));
				if (record.problem !== null) yield* save({ ...record, problem: null });
				rooms.bump(review);
				const { reply } = yield* ask(record, request, re).pipe(
					Effect.orElseSucceed(() => ({ reply: undefined })),
				);
				if (reply?.kind === "refused")
					return yield* reply.code === "closed"
						? gone()
						: new HostCallError({
								code: reply.code === "changed" ? "conflict" : "invalid",
								message: reply.words,
							});
				return reply ? ("sent" as const) : ("waiting" as const);
			}),
		draft: (review: string, draft: SavedDraft | null) =>
			Effect.andThen(open(review), saveDraft(store, review, draft)),
		point: (review: string, point: Pointing, now: number) =>
			Effect.gen(function* () {
				const record = yield* open(review);
				if (!current(review, now)) return;
				yield* link
					.send(record.issuer, { kind: "point", review, author: people.key, point })
					.pipe(Effect.ignore);
			}),
		write: (review: string, packet: LivePacket, now: number) =>
			Effect.gen(function* () {
				const record = yield* open(review);
				if (!current(review, now)) return;
				yield* link
					.send(record.issuer, { kind: "live", review, author: people.key, packet })
					.pipe(Effect.ignore);
			}),
	};
}
