import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	PEOPLE_PER_REVIEW,
	type SharedAct,
	type SharedComment,
	type SharedOption,
	type SharedPerson,
	type SharedPosition,
	type SharedView,
} from "@hudson/protocol/shared-ops";
import type { ContactCard } from "@hudson/protocol/shared-review";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Data from "effect/Data";

export const SHARED_REVIEW_TABLES: readonly string[] = [
	"CREATE TABLE IF NOT EXISTS shared_reviews(review TEXT PRIMARY KEY,source TEXT NOT NULL,digest TEXT NOT NULL,title TEXT NOT NULL,question TEXT NOT NULL,owner_key TEXT NOT NULL,owner_name TEXT NOT NULL,generation INTEGER NOT NULL,open INTEGER NOT NULL,options_json TEXT NOT NULL,choice_json TEXT,created_ms INTEGER NOT NULL,updated_ms INTEGER NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS shared_people(review TEXT NOT NULL REFERENCES shared_reviews(review),contact TEXT NOT NULL,card_json TEXT NOT NULL,code TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('invited','opened','answered','removed')),expires_ms INTEGER NOT NULL,invited_ms INTEGER NOT NULL,sent_ms INTEGER,PRIMARY KEY(review,contact)) STRICT",
	"CREATE TABLE IF NOT EXISTS shared_submissions(review TEXT NOT NULL,contact TEXT NOT NULL,request_id TEXT NOT NULL,terms TEXT NOT NULL,at_ms INTEGER NOT NULL,PRIMARY KEY(review,contact,request_id)) STRICT",
	"CREATE TABLE IF NOT EXISTS shared_comments(comment TEXT NOT NULL,review TEXT NOT NULL,contact TEXT NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL,anchor_json TEXT,answers TEXT,digest TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('submitted','withdrawn','resolved','applied')),settled_by TEXT,job_id TEXT,at_ms INTEGER NOT NULL,PRIMARY KEY(review,comment)) STRICT",
	"CREATE TABLE IF NOT EXISTS shared_positions(review TEXT NOT NULL,contact TEXT NOT NULL,option INTEGER,words TEXT NOT NULL,terms TEXT NOT NULL,at_ms INTEGER NOT NULL,PRIMARY KEY(review,contact)) STRICT",
];
export const SHARED_REVIEW_TABLE_NAMES = [
	"shared_reviews",
	"shared_people",
	"shared_submissions",
	"shared_comments",
	"shared_positions",
] as const;

export class SharedRefusal extends Data.TaggedError("SharedRefusal")<{
	readonly code: "closed" | "changed" | "invalid";
	readonly message: string;
}> {}
// invariant(mission-control-05): somebody who was never invited, who was removed or whose invitation ran out gets the same answer as for a review that does not exist.
const closed = (): never => {
	throw new SharedRefusal({ code: "closed", message: "This review isn’t open to you." });
};
const changed = (message: string): never => {
	throw new SharedRefusal({ code: "changed", message });
};
const invalid = (message: string): never => {
	throw new SharedRefusal({ code: "invalid", message });
};
const NEWER = "There’s a newer version. Look at it first. Your words are still here.";

interface ReviewRow {
	readonly review: string;
	readonly source: string;
	readonly digest: string;
	readonly title: string;
	readonly question: string;
	readonly owner_key: string;
	readonly owner_name: string;
	readonly generation: number;
	readonly open: number;
	readonly options_json: string;
	readonly choice_json: string | null;
	readonly created_ms: number;
	readonly updated_ms: number;
}
interface PersonRow {
	readonly contact: string;
	readonly card_json: string;
	readonly code: string;
	readonly state: SharedPerson["state"];
	readonly expires_ms: number;
	readonly sent_ms: number | null;
}
interface CommentRow {
	readonly comment: string;
	readonly contact: string;
	readonly revision: number;
	readonly body: string;
	readonly anchor_json: string | null;
	readonly answers: string | null;
	readonly digest: string;
	readonly state: SharedComment["state"];
	readonly settled_by: string | null;
	readonly at_ms: number;
}

const reviewRow = (tx: SqliteReadSyncTx, review: string) =>
	tx.get<ReviewRow>("SELECT * FROM shared_reviews WHERE review=?", review);
const peopleRows = (tx: SqliteReadSyncTx, review: string) =>
	tx.all<PersonRow>("SELECT * FROM shared_people WHERE review=? ORDER BY invited_ms,rowid", review);
const cardOf = ({ card_json }: PersonRow) => JSON.parse(card_json) as ContactCard;
const optionsOf = ({ options_json }: ReviewRow) =>
	JSON.parse(options_json) as readonly SharedOption[];
const termsOf = (row: ReviewRow) => sha256Hex(canonicalJson([row.digest, optionsOf(row)]));
const pagesOf = (row: ReviewRow) => [
	row.digest,
	...optionsOf(row).flatMap(({ digest }) => digest ?? []),
];
const touch = (tx: SqliteSyncTx, review: string, now: number, audience = false) =>
	tx.run(
		"UPDATE shared_reviews SET updated_ms=?,generation=generation+? WHERE review=?",
		now,
		audience ? 1 : 0,
		review,
	);

interface InvitedPerson {
	readonly key: string;
	readonly card: ContactCard;
	readonly code: string;
}

function invite(
	tx: SqliteSyncTx,
	review: string,
	people: readonly InvitedPerson[],
	expiresMs: number,
	now: number,
) {
	for (const { card, code, key } of people)
		tx.run(
			"INSERT INTO shared_people VALUES(?,?,?,?,'invited',?,?,NULL) ON CONFLICT(review,contact) DO UPDATE SET card_json=excluded.card_json,code=excluded.code,state='invited',expires_ms=excluded.expires_ms,sent_ms=NULL WHERE state='removed'",
			review,
			key,
			canonicalJson(card),
			code,
			expiresMs,
			now,
		);
	const active = peopleRows(tx, review).filter(({ state }) => state !== "removed").length;
	if (active > PEOPLE_PER_REVIEW) invalid(`A review holds up to ${PEOPLE_PER_REVIEW} people.`);
}

export function openSharedReview(
	tx: SqliteSyncTx,
	input: {
		readonly review: string;
		readonly source: string;
		readonly digest: string;
		readonly title: string;
		readonly question: string;
		readonly owner: { readonly key: string; readonly name: string };
		readonly options: readonly SharedOption[];
		readonly people: readonly InvitedPerson[];
		readonly expiresMs: number;
	},
	now: number,
) {
	const { digest, expiresMs, options, owner, people, question, review, source, title } = input;
	const prior = reviewRow(tx, review);
	if (prior) {
		if (prior.digest !== digest || prior.source !== source)
			invalid("This request was already used for something else.");
		return;
	}
	if (people.length === 0) invalid("Choose who should see it.");
	tx.run(
		"INSERT INTO shared_reviews VALUES(?,?,?,?,?,?,?,1,1,?,NULL,?,?)",
		review,
		source,
		digest,
		title,
		question,
		owner.key,
		owner.name,
		canonicalJson(options),
		now,
		now,
	);
	invite(tx, review, people, expiresMs, now);
}

export function addPeople(
	tx: SqliteSyncTx,
	review: string,
	people: readonly InvitedPerson[],
	expiresMs: number,
	now: number,
) {
	if (reviewRow(tx, review)?.open !== 1) changed("This review is closed.");
	invite(tx, review, people, expiresMs, now);
	touch(tx, review, now, true);
}

export function removePerson(tx: SqliteSyncTx, review: string, contact: string, now: number) {
	const person = peopleRows(tx, review).find((row) => row.contact === contact);
	if (!person || person.state === "removed") return undefined;
	tx.run(
		"UPDATE shared_people SET state='removed',code='' WHERE review=? AND contact=?",
		review,
		contact,
	);
	touch(tx, review, now, true);
	return cardOf(person);
}

export function closeSharedReview(tx: SqliteSyncTx, review: string, now: number) {
	tx.run("UPDATE shared_reviews SET open=0 WHERE review=?", review);
	touch(tx, review, now);
}

// invariant(mission-control-16): agreement belongs to the version somebody looked at. A new version keeps every position and every objection, and counts none of them as consent to it.
export function moveToVersion(
	tx: SqliteSyncTx,
	review: string,
	to: { readonly digest: string; readonly options: readonly SharedOption[] },
	now: number,
) {
	if (reviewRow(tx, review)?.open !== 1) changed("This review is closed.");
	tx.run("UPDATE shared_people SET state='opened' WHERE review=? AND state='answered'", review);
	tx.run(
		"UPDATE shared_reviews SET digest=?,options_json=? WHERE review=?",
		to.digest,
		canonicalJson(to.options),
		review,
	);
	touch(tx, review, now);
}

const admitted = (tx: SqliteReadSyncTx, review: string, contact: string) => {
	const row = reviewRow(tx, review);
	if (row?.owner_key === contact) return row;
	const person = tx.get<PersonRow>(
		"SELECT * FROM shared_people WHERE review=? AND contact=?",
		review,
		contact,
	);
	return row && (person?.state === "opened" || person?.state === "answered") ? row : closed();
};

export function redeem(
	tx: SqliteSyncTx,
	review: string,
	contact: string,
	code: string,
	now: number,
) {
	const { changes } = tx.run(
		"UPDATE shared_people SET state='opened',code='' WHERE review=? AND contact=? AND code=? AND state='invited' AND expires_ms>?",
		review,
		contact,
		code,
		now,
	);
	if (changes > 0) touch(tx, review, now);
	return sharedView(tx, review, contact);
}

export function sharedView(tx: SqliteReadSyncTx, review: string, contact: string): SharedView {
	const row = admitted(tx, review, contact);
	const people = peopleRows(tx, review);
	const names = new Map([
		[row.owner_key, row.owner_name],
		...people.map((person) => [person.contact, cardOf(person).name] as const),
	]);
	const nameOf = (key: string) => names.get(key) ?? "Someone";
	const terms = termsOf(row);
	const choice =
		row.choice_json === null
			? null
			: (JSON.parse(row.choice_json) as {
					option: number;
					why: string;
					at: number;
					terms: string;
				});
	return {
		review,
		generation: row.generation,
		title: row.title,
		question: row.question,
		owner: { key: row.owner_key, name: row.owner_name },
		digest: row.digest,
		terms,
		open: row.open === 1,
		people: people.flatMap(({ contact: key, state }) =>
			state === "removed" ? [] : [{ key, name: nameOf(key), state, here: false }],
		),
		comments: tx
			.all<CommentRow>("SELECT * FROM shared_comments WHERE review=? ORDER BY at_ms,rowid", review)
			.map(
				(comment): SharedComment => ({
					id: comment.comment,
					revision: comment.revision,
					author: comment.contact,
					name: nameOf(comment.contact),
					body: comment.state === "withdrawn" ? "" : comment.body,
					anchor:
						comment.anchor_json === null || comment.state === "withdrawn"
							? null
							: (JSON.parse(comment.anchor_json) as SharedComment["anchor"]),
					answers: comment.answers,
					digest: comment.digest,
					state: comment.state,
					settledBy: comment.settled_by === null ? null : nameOf(comment.settled_by),
					at: comment.at_ms,
				}),
			),
		options: optionsOf(row),
		positions: tx
			.all<{
				contact: string;
				option: number | null;
				words: string;
				terms: string;
				at_ms: number;
			}>("SELECT * FROM shared_positions WHERE review=? ORDER BY at_ms,rowid", review)
			.map(
				(position): SharedPosition => ({
					author: position.contact,
					name: nameOf(position.contact),
					option: position.option,
					words: position.words,
					at: position.at_ms,
					current: position.terms === terms,
				}),
			),
		choice: choice && {
			option: choice.option,
			why: choice.why,
			at: choice.at,
			current: choice.terms === terms,
		},
	};
}

type Submit = Extract<SharedAct, { op: "submit" }>;
const commentId = (contact: string, draft: string) => `${contact.slice(0, 12)}/${draft}`;

function submit(tx: SqliteSyncTx, contact: string, request: Submit, now: number) {
	const row = admitted(tx, request.review, contact);
	const said = request.words.trim();
	const terms = sha256Hex(canonicalJson([request.digest, said, request.comments]));
	const prior = tx.get<{ terms: string }>(
		"SELECT terms FROM shared_submissions WHERE review=? AND contact=? AND request_id=?",
		request.review,
		contact,
		request.requestId,
	);
	if (prior) {
		if (prior.terms !== terms) invalid("This reply was already sent with other words.");
		return;
	}
	if (row.open !== 1) changed("The review is closed. Your words are still here.");
	if (!pagesOf(row).includes(request.digest)) changed(NEWER);
	const comments = [
		...request.comments,
		...(said ? [{ id: request.requestId, body: said, anchor: null, answers: null }] : []),
	];
	if (comments.length === 0 || comments.some(({ body }) => body.trim() === ""))
		invalid("Write something first.");
	tx.run(
		"INSERT INTO shared_submissions VALUES(?,?,?,?,?)",
		request.review,
		contact,
		request.requestId,
		terms,
		now,
	);
	for (const { anchor, answers, body, id } of comments)
		tx.run(
			"INSERT INTO shared_comments VALUES(?,?,?,1,?,?,?,?,'submitted',NULL,NULL,?)",
			commentId(contact, id),
			request.review,
			contact,
			body.trim(),
			anchor === null ? null : canonicalJson(anchor),
			answers,
			request.digest,
			now,
		);
	answeredBy(tx, request.review, contact);
}

const answeredBy = (tx: SqliteSyncTx, review: string, contact: string) =>
	tx.run(
		"UPDATE shared_people SET state='answered' WHERE review=? AND contact=? AND state='opened'",
		review,
		contact,
	);

// invariant(mission-control-05): every request from another person is judged here, by the owner's own records, at the moment it arrives. What their screen showed a minute ago grants nothing.
export function act(tx: SqliteSyncTx, contact: string, request: SharedAct, now: number) {
	const { review } = request;
	const row = admitted(tx, review, contact);
	switch (request.op) {
		case "submit":
			submit(tx, contact, request, now);
			break;
		case "withdraw":
			tx.run(
				"UPDATE shared_comments SET state='withdrawn',revision=revision+1 WHERE review=? AND comment=? AND contact=? AND state='submitted'",
				review,
				request.comment,
				contact,
			);
			break;
		case "settle":
			tx.run(
				"UPDATE shared_comments SET state=?,settled_by=?,revision=revision+1 WHERE review=? AND comment=? AND (contact=? OR ?=?) AND state=?",
				request.state,
				request.state === "resolved" ? contact : null,
				review,
				request.comment,
				contact,
				contact,
				row.owner_key,
				request.state === "resolved" ? "submitted" : "resolved",
			);
			break;
		case "position":
			if (row.open !== 1) changed("The review is closed.");
			if (termsOf(row) !== request.terms) changed(NEWER);
			if (request.option !== null && request.option >= optionsOf(row).length)
				invalid("This isn’t one of the choices.");
			tx.run(
				"INSERT INTO shared_positions VALUES(?,?,?,?,?,?) ON CONFLICT(review,contact) DO UPDATE SET option=excluded.option,words=excluded.words,terms=excluded.terms,at_ms=excluded.at_ms",
				review,
				contact,
				request.option,
				request.words.trim(),
				request.terms,
				now,
			);
			answeredBy(tx, review, contact);
	}
	touch(tx, review, now);
	return sharedView(tx, review, contact);
}

export const sharedPage = (
	tx: SqliteReadSyncTx,
	review: string,
	contact: string,
	digest: string,
) => {
	if (!pagesOf(admitted(tx, review, contact)).includes(digest)) closed();
	return digest;
};

// invariant(mission-control-16): the owner's choice names what was chosen, why and on which version. It asks for no work and releases nothing, and the people who disagreed stay visible beside it.
export function chooseTogether(
	tx: SqliteSyncTx,
	review: string,
	choice: { readonly option: number; readonly why: string; readonly terms: string },
	now: number,
) {
	const row = reviewRow(tx, review) ?? closed();
	if (termsOf(row) !== choice.terms)
		changed("There’s a newer version. Look at it before you choose.");
	if (choice.option >= optionsOf(row).length) invalid("This isn’t one of the choices.");
	tx.run(
		"UPDATE shared_reviews SET choice_json=? WHERE review=?",
		canonicalJson({ ...choice, at: now }),
		review,
	);
	touch(tx, review, now);
}

// invariant(mission-control-04): only the comments the owner had in front of them join the request, each at the revision they read. One that was withdrawn, settled or rewritten since then stops the whole request.
export function takeComments(
	tx: SqliteSyncTx,
	input: {
		readonly review: string;
		readonly jobId: string;
		readonly digest: string;
		readonly comments: readonly { readonly id: string; readonly revision: number }[];
	},
	now: number,
) {
	const { comments, digest, jobId, review } = input;
	const names = new Map(peopleRows(tx, review).map((row) => [row.contact, cardOf(row).name]));
	const taken = comments.map(({ id, revision }) => {
		const row = tx.get<CommentRow>(
			"SELECT * FROM shared_comments WHERE review=? AND comment=? AND revision=? AND digest=? AND state='submitted'",
			review,
			id,
			revision,
			digest,
		);
		if (!row)
			return changed("One of these comments changed since you opened it. Nothing was sent.");
		tx.run(
			"UPDATE shared_comments SET state='applied',job_id=?,revision=revision+1 WHERE review=? AND comment=?",
			jobId,
			review,
			id,
		);
		return {
			noteId: id,
			text: row.body,
			anchor:
				row.anchor_json === null ? null : (JSON.parse(row.anchor_json) as SharedComment["anchor"]),
			by: names.get(row.contact) ?? null,
		};
	});
	touch(tx, review, now);
	return taken;
}

export const audienceOf = (tx: SqliteReadSyncTx, review: string): readonly ContactCard[] =>
	peopleRows(tx, review)
		.filter(({ state }) => state === "opened" || state === "answered")
		.map(cardOf);

export const unsentInvitations = (tx: SqliteReadSyncTx, now: number) =>
	tx
		.all<PersonRow & ReviewRow>(
			"SELECT p.*,r.title,r.question,r.review FROM shared_people p JOIN shared_reviews r USING(review) WHERE r.open=1 AND p.state='invited' AND p.sent_ms IS NULL AND p.expires_ms>?",
			now,
		)
		.map((row) => ({
			review: row.review,
			contact: row.contact,
			card: cardOf(row),
			code: row.code,
			title: row.title,
			question: row.question,
			expiresMs: row.expires_ms,
			people: peopleRows(tx, row.review).flatMap((person) =>
				person.state === "removed" || person.contact === row.contact ? [] : [cardOf(person).name],
			),
		}));
export const invitationSent = (tx: SqliteSyncTx, review: string, contact: string, now: number) =>
	tx.run("UPDATE shared_people SET sent_ms=? WHERE review=? AND contact=?", now, review, contact);
export const waitingToSend = (tx: SqliteReadSyncTx, review: string): readonly string[] =>
	peopleRows(tx, review).flatMap(({ contact, sent_ms, state }) =>
		state === "invited" && sent_ms === null ? [contact] : [],
	);

export interface SharedReturn {
	readonly view: SharedView;
	readonly source: string;
	readonly createdAt: number;
	readonly updatedAt: number;
}
export const sharedReturns = (tx: SqliteReadSyncTx, since: number): readonly SharedReturn[] =>
	tx
		.all<ReviewRow>(
			"SELECT * FROM shared_reviews WHERE open=1 OR updated_ms>? ORDER BY updated_ms DESC LIMIT 100",
			since,
		)
		.map((row) => ({
			view: sharedView(tx, row.review, row.owner_key),
			source: row.source,
			createdAt: row.created_ms,
			updatedAt: row.updated_ms,
		}));

// invariant(mission-control-05): unsent words reach only people who are in the review at this moment, and only while its audience is the one the writer agreed to.
export const writingRoom = (
	tx: SqliteReadSyncTx,
	review: string,
	contact: string,
	packet: { readonly generation: number; readonly draft: string },
): readonly ContactCard[] | undefined => {
	const row = admitted(tx, review, contact);
	const sent = tx.get(
		"SELECT 1 FROM shared_comments WHERE review=? AND comment=?",
		review,
		commentId(contact, packet.draft),
	);
	return row.open === 1 && row.generation === packet.generation && !sent
		? audienceOf(tx, review)
		: undefined;
};
