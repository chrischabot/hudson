import { describeArtifact, readArtifact } from "@hudson/project/artifacts";
import { holdsHiddenDetails } from "@hudson/project/picture-details";
import {
	act,
	addPeople,
	audienceOf,
	chooseTogether,
	closeSharedReview,
	invitationSent,
	moveToVersion,
	openSharedReview,
	redeem,
	removePerson,
	SharedRefusal,
	sharedPage,
	sharedView,
	unsentInvitations,
	waitingToSend,
	writingRoom,
} from "@hudson/project/shared-reviews";
import { base64UrlDecode, base64UrlEncode, randomBytes } from "@hudson/protocol/crypto";
import {
	type LivePacket,
	type Pointing,
	type SharedAct,
	type SharedMessage,
	type SharedOption,
	type SharedPage,
	SharedPageMediaType,
	type SharedView,
} from "@hudson/protocol/shared-ops";
import { type ContactCard, contactKey } from "@hudson/protocol/shared-review";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { HostMissions } from "../ssp/context.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { Received, ReviewLink } from "./link.ts";
import { rowsUnder, type SharedPeople } from "./people.ts";
import type { Rooms } from "./rooms.ts";

const HOME = "shared_home:";
const INVITE_DAYS = 14;
const DAY_MS = 86_400_000;
const SHAREABLE_BYTES = 1_100_000;
const FOLLOW_MS = 12_000;

const isDurable = (op: string) => !["open", "read", "page"].includes(op);
const code = () => base64UrlEncode(randomBytes(24));
type Raised = { readonly message: string; readonly cause?: unknown };

export const sharedError = (error: Raised): HostCallError => {
	const refusal =
		error instanceof SharedRefusal
			? error
			: error.cause instanceof SharedRefusal
				? error.cause
				: undefined;
	if (error instanceof HostCallError) return error;
	if (error.cause instanceof HostCallError) return error.cause;
	return new HostCallError(
		refusal
			? {
					code: { closed: "not_found", changed: "conflict", invalid: "invalid" }[
						refusal.code
					] as HostCallError["code"],
					message: refusal.message,
				}
			: { code: "unavailable", message: error.message },
	);
};

const pageOf = (tx: SqliteReadSyncTx, scope: string, digest: string): SharedPage => {
	const found = readArtifact(tx, digest);
	if (!found)
		throw new SharedRefusal({ code: "closed", message: "This version is no longer available." });
	const { bytes, kind, mediaType, name, title } = describeArtifact(scope, found);
	const validMediaType = Schema.decodeUnknownOption(SharedPageMediaType)(mediaType);
	if (Option.isNone(validMediaType))
		throw new SharedRefusal({
			code: "invalid",
			message: `${title} can’t be shared. Its media type is not supported.`,
		});
	return {
		digest,
		name,
		title,
		kind,
		mediaType: validMediaType.value,
		bytes,
		data: kind === "file" ? null : base64UrlEncode(found.bytes),
	};
};

export function makeIssuer(deps: {
	readonly store: HostStoreWorkerService;
	readonly missionHome: HostMissions["home"];
	readonly people: SharedPeople;
	readonly link: ReviewLink;
	readonly rooms: Rooms;
	readonly changed: (now: number) => void;
}) {
	const { changed, link, missionHome, people, rooms, store } = deps;
	const reading = <A>(scope: string, work: (tx: SqliteReadSyncTx) => A) =>
		missionHome.maintenanceConnection(scope, (db) => db.readQueryOnly(work));
	const writing = <A>(scope: string, work: (tx: SqliteSyncTx) => A) =>
		missionHome.maintenanceConnection(scope, (db) => db.writeImmediate(work));
	const scopeOf = (review: string) =>
		store.getKv(`${HOME}${review}`).pipe(
			Effect.mapError(mapStoreErr),
			Effect.map((value) => {
				const { scope } = asRecord(value);
				return typeof scope === "string" ? scope : undefined;
			}),
		);

	const tell = (
		cards: readonly ContactCard[],
		message: SharedMessage,
		options: { readonly id?: string } = {},
	) =>
		Effect.forEach(cards, (card) => link.send(card, message, options).pipe(Effect.ignore), {
			concurrency: "unbounded",
			discard: true,
		});
	// invariant(mission-control-04): others are told only that something changed. Each of them then asks for what they may still see, so nobody keeps receiving after they were removed.
	const announce = (
		scope: string,
		review: string,
		now: number,
		news: { readonly durable?: boolean; readonly except?: string } = {},
	) =>
		Effect.gen(function* () {
			rooms.bump(review);
			changed(now);
			const { audience, view } = yield* reading(scope, (tx) => ({
				audience: audienceOf(tx, review),
				view: sharedView(tx, review, people.key),
			}));
			yield* tell(
				audience.filter((card) => contactKey(card) !== news.except),
				{ kind: "changed", review, digest: view.digest, open: view.open },
				news.durable ? { id: `changed:${review.slice(0, 13)}:${now}` } : {},
			);
		}).pipe(Effect.ignore, Effect.forkDetach);

	const seen = (view: SharedView, now: number): SharedView => {
		const here = rooms.here(view.review, now);
		return { ...view, people: view.people.map((one) => ({ ...one, here: here.has(one.key) })) };
	};
	const perform = (scope: string, contact: string, request: SharedAct, now: number) =>
		Effect.gen(function* () {
			const view = yield* writing(scope, (tx) => act(tx, contact, request, now));
			if (request.op === "submit")
				rooms.retire(request.review, contact, [
					...request.comments.map(({ id }) => id),
					request.requestId,
				]);
			yield* announce(scope, request.review, now, { except: contact });
			return view;
		});

	const flushInvitations = Effect.gen(function* () {
		const card = yield* people.card;
		if (card === null) return;
		const homes = yield* rowsUnder<{ readonly scope: string }>(store, HOME);
		for (const scope of new Set(homes.map((home) => home.scope))) {
			const now = yield* Clock.currentTimeMillis;
			const waiting = yield* reading(scope, (tx) => unsentInvitations(tx, now));
			for (const { card: to, contact, ...invitation } of waiting) {
				yield* link.send(
					to,
					{ kind: "invite", card, ...invitation },
					{ id: `invite:${invitation.code}` },
				);
				yield* writing(scope, (tx) => invitationSent(tx, invitation.review, contact, now));
				rooms.bump(invitation.review);
			}
		}
	}).pipe(Effect.ignore);
	const invited = (keys: readonly string[]) =>
		people.cards(keys).pipe(Effect.map((cards) => cards.map((one) => ({ ...one, code: code() }))));
	const shareable = (tx: SqliteReadSyncTx, scope: string, digests: readonly string[]) => {
		const pages = digests.map((digest) => pageOf(tx, scope, digest));
		const large = pages.find((page) => page.bytes > SHAREABLE_BYTES || page.data === null);
		if (large)
			throw new SharedRefusal({
				code: "invalid",
				message: `${large.title} can’t be shared. It’s a file or it’s too large.`,
			});
		const telling = pages.find(({ data, mediaType }) =>
			holdsHiddenDetails(base64UrlDecode(data ?? ""), mediaType),
		);
		if (telling)
			throw new SharedRefusal({
				code: "invalid",
				message: `${telling.title} can’t be shared yet. A picture in it holds hidden details, such as where it was taken. Ask for a copy without them.`,
			});
		return pages[0]?.title ?? "Page";
	};
	const digestsOf = (digest: string, options: readonly SharedOption[]) => [
		...new Set([digest, ...options.flatMap((option) => option.digest ?? [])]),
	];

	return {
		scopeOf,
		answer: ({ from, message, now, sig }: Received) =>
			Effect.gen(function* () {
				if (message.kind !== "ask") return;
				const { kx, re, request } = message;
				const { review } = request;
				const scope = yield* scopeOf(review);
				const respond =
					scope === undefined
						? Effect.fail(
								new SharedRefusal({ code: "closed", message: "This review isn’t open to you." }),
							)
						: request.op === "page"
							? reading(scope, (tx) =>
									pageOf(tx, scope, sharedPage(tx, review, from, request.digest)),
								).pipe(Effect.map((page): SharedMessage => ({ kind: "page", re, page })))
							: (request.op === "open"
									? writing(scope, (tx) => redeem(tx, review, from, request.code, now)).pipe(
											Effect.tap(() => announce(scope, review, now, { except: from })),
										)
									: request.op === "read"
										? reading(scope, (tx) => sharedView(tx, review, from))
										: perform(scope, from, request, now)
								).pipe(
									Effect.tap(() => Effect.sync(() => rooms.arrive(review, from, now))),
									Effect.map(
										(view): SharedMessage => ({ kind: "view", re, view: seen(view, now) }),
									),
								);
				const reply = yield* respond.pipe(
					Effect.catch((error: Raised) => {
						const refusal = error instanceof SharedRefusal ? error : error.cause;
						return refusal instanceof SharedRefusal
							? Effect.succeed<SharedMessage>({
									kind: "refused",
									re,
									review,
									code: refusal.code,
									words: refusal.message,
								})
							: Effect.fail(error);
					}),
				);
				yield* link.send({ kx, sig }, reply, isDurable(request.op) ? { id: `${re}:re` } : {});
			}),
		hear: ({ from, message, now }: Received) =>
			Effect.gen(function* () {
				if (message.kind !== "live" && message.kind !== "point") return;
				if (message.author !== from) return;
				const { review } = message;
				const scope = yield* scopeOf(review);
				if (scope === undefined) return;
				if (message.kind === "live") yield* spread(scope, from, review, message.packet, now);
				else yield* pointAt(scope, from, review, message.point, now);
			}).pipe(Effect.ignore),
		flushInvitations,
		start: (
			scope: string,
			input: {
				readonly review: string;
				readonly digest: string;
				readonly options: readonly SharedOption[];
				readonly title?: string;
				readonly question: string;
				readonly people: readonly string[];
			},
			now: number,
		) =>
			Effect.gen(function* () {
				const { name } = yield* people.profile;
				if (name === "")
					return yield* new HostCallError({ code: "invalid", message: "Add your name first." });
				const guests = yield* invited(input.people);
				yield* store.setKv(`${HOME}${input.review}`, { scope }).pipe(Effect.mapError(mapStoreErr));
				yield* writing(scope, (tx) => {
					const title = shareable(tx, scope, digestsOf(input.digest, input.options));
					openSharedReview(
						tx,
						{
							...input,
							source: scope,
							title: input.title ?? title,
							owner: { key: people.key, name },
							people: guests,
							expiresMs: now + INVITE_DAYS * DAY_MS,
						},
						now,
					);
				});
				changed(now);
				yield* flushInvitations.pipe(Effect.forkDetach);
			}).pipe(Effect.mapError(sharedError)),
		people: (
			scope: string,
			review: string,
			change: { readonly add: readonly string[]; readonly remove: readonly string[] },
			now: number,
		) =>
			Effect.gen(function* () {
				const guests = yield* invited(change.add);
				const gone = yield* writing(scope, (tx) => {
					const left = change.remove.flatMap(
						(contact) => removePerson(tx, review, contact, now) ?? [],
					);
					if (guests.length > 0) addPeople(tx, review, guests, now + INVITE_DAYS * DAY_MS, now);
					return left;
				});
				for (const contact of change.remove) rooms.leave(review, contact);
				if (guests.length > 0) rooms.silence(review);
				yield* tell(
					gone,
					{ kind: "removed", review },
					{ id: `removed:${review.slice(0, 13)}:${now}` },
				).pipe(Effect.forkDetach);
				yield* announce(scope, review, now);
				yield* flushInvitations.pipe(Effect.forkDetach);
			}).pipe(Effect.mapError(sharedError)),
		move: (
			scope: string,
			review: string,
			to: { readonly digest: string; readonly options: readonly SharedOption[] },
			now: number,
		) =>
			writing(scope, (tx) => {
				shareable(tx, scope, digestsOf(to.digest, to.options));
				moveToVersion(tx, review, to, now);
			}).pipe(
				Effect.tap(() => announce(scope, review, now, { durable: true })),
				Effect.mapError(sharedError),
			),
		close: (scope: string, review: string, now: number) =>
			writing(scope, (tx) => closeSharedReview(tx, review, now)).pipe(
				Effect.tap(() => Effect.sync(() => rooms.silence(review))),
				Effect.tap(() => announce(scope, review, now, { durable: true })),
				Effect.mapError(sharedError),
			),
		choose: (
			scope: string,
			review: string,
			choice: { readonly option: number; readonly why: string; readonly terms: string },
			now: number,
		) =>
			writing(scope, (tx) => chooseTogether(tx, review, choice, now)).pipe(
				Effect.tap(() => announce(scope, review, now)),
				Effect.mapError(sharedError),
			),
		announce,
		act: (scope: string, request: SharedAct, now: number) =>
			perform(scope, people.key, request, now).pipe(Effect.asVoid, Effect.mapError(sharedError)),
		page: (scope: string, review: string, digest: string) =>
			reading(scope, (tx) => pageOf(tx, scope, sharedPage(tx, review, people.key, digest))).pipe(
				Effect.mapError(sharedError),
			),
		write: (scope: string, review: string, packet: LivePacket, now: number) =>
			spread(scope, people.key, review, packet, now).pipe(Effect.mapError(sharedError)),
		point: (scope: string, review: string, point: Pointing, now: number) =>
			pointAt(scope, people.key, review, point, now).pipe(Effect.mapError(sharedError)),
		follow: (scope: string, review: string, after: number | undefined) =>
			Effect.gen(function* () {
				if (after !== undefined)
					yield* rooms.wait(review, after, FOLLOW_MS, yield* Clock.currentTimeMillis);
				const now = yield* Clock.currentTimeMillis;
				rooms.arrive(review, people.key, now);
				const tick = rooms.tick(review);
				const { unsent, view } = yield* reading(scope, (tx) => ({
					view: sharedView(tx, review, people.key),
					unsent: waitingToSend(tx, review),
				}));
				const names = new Map([
					[view.owner.key, view.owner.name] as const,
					...view.people.map(({ key, name }) => [key, name] as const),
				]);
				const nameOf = (key: string) => names.get(key);
				return {
					tick,
					view: seen(view, now),
					unsent,
					live: rooms.live(review, now, nameOf, people.key),
					pointers: rooms.pointers(review, now, nameOf, people.key),
				};
			}).pipe(Effect.mapError(sharedError)),
	};

	function pointAt(scope: string, author: string, review: string, point: Pointing, now: number) {
		return Effect.gen(function* () {
			const audience = yield* reading(scope, (tx) =>
				writingRoom(tx, review, author, { generation: point.generation, draft: "" }),
			);
			if (!audience) return;
			rooms.point(review, author, point, now);
			yield* tell(
				audience.filter((card) => contactKey(card) !== author),
				{ kind: "point", review, author, point },
			);
		});
	}

	function spread(scope: string, author: string, review: string, packet: LivePacket, now: number) {
		return Effect.gen(function* () {
			const audience = yield* reading(scope, (tx) => writingRoom(tx, review, author, packet));
			if (!audience || !rooms.write(review, author, packet, now)) return;
			yield* tell(
				audience.filter((card) => contactKey(card) !== author),
				{ kind: "live", review, author, packet },
			);
		});
	}
}
