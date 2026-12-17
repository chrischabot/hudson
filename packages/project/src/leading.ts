import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	type DevelopmentBody,
	DevelopmentBody as DevelopmentWords,
	PlaceBody,
	PlacePath,
} from "@hudson/protocol/leading";
import type { ArtifactRef } from "@hudson/protocol/ssp/review";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { artifactRef, readArtifact, studyKind } from "./artifacts.ts";
import { type DecisionSource, resolveSources, SOURCE_REF } from "./decision-sources.ts";
import { directionsOf, followsOf, type OwnerNews, ownerNews } from "./directions.ts";
import { ownerVisible } from "./frontstage.ts";
import { readMissionTeam } from "./mission-team.ts";
import { RefusalSignal } from "./refusals.ts";

const RECENT_MS = 30 * 86_400_000;
const RECENT_LIMIT = 80;
const PER_CALL = 8;

const SHAPES = `place is where this belongs, widest first: "Buildings / The corner cottage". Leave it out for the whole project.
detail is JSON text. Every key is optional. Keys you leave out stay as they are.
{"goal":"what this is meant to achieve","limits":["what it has to stay within"],"setAside":[{"what":"an option you dropped","why":"reason"}],
"pictures":[{"digest":"<artifact sha256>","label":"From the road","kind":"build|frame|walk|sketch|generated","at":12.5}],
"mission":"<missionId working on it>","by":{"name":"who designed it","thread":"<their thread id>"},
"news":[{"kind":"progress|learned|idea|outside|gap","text":"what it means, in one or two plain sentences","detail":"more, if it helps","doubt":"best reason to question it",
"by":{"name":"whose idea or work it is"},"show":{one picture},"sources":["decision:, mission:, check:, memory:, event: with an id, plan: with its version, or an artifact sha256"],
"measure":{"now":8,"of":10,"label":"found the square","who":"agents|people|me","before":{"now":5,"of":10},"differs":"why the two can't be compared"},
"corrects":"<id of an earlier entry this replaces>"}]}
build: a version that runs. frame: captured from one. walk: a recording. sketch: drawn by hand or by an agent. generated: made by a picture model. at: seconds into a recording.
Numbers belong in measure. Hudson writes the sentence around them. progress, learned and outside need a source. An idea needs its author.
Say what changed for the owner's goal. Leave out routine activity. The same entry twice changes nothing.`;

const News = Schema.Struct({
	...DevelopmentWords.fields,
	corrects: Schema.optionalKey(Schema.String),
});
const Detail = Schema.Struct({
	...PlaceBody.fields,
	news: Schema.optionalKey(Schema.Array(News).check(Schema.isMaxLength(PER_CALL))),
});
const Args = Schema.Struct({
	place: Schema.optionalKey(Schema.String),
	detail: Schema.String,
});
const decodeDetail = Schema.decodeUnknownOption(Schema.fromJsonString(Detail));
const decodePath = Schema.decodeUnknownOption(PlacePath);
const readBody = Schema.decodeUnknownSync(Schema.fromJsonString(DevelopmentWords));
const readPlaceBody = Schema.decodeUnknownSync(Schema.fromJsonString(PlaceBody));
const readPath = Schema.decodeUnknownSync(Schema.fromJsonString(PlacePath));

const refuse = (detail: string): never => {
	throw new RefusalSignal("invalid_args", { detail });
};
const idOf = (prefix: string, value: unknown) =>
	`${prefix}_${sha256Hex(canonicalJson(value)).slice(0, 20)}`;
const placeIdOf = (path: readonly string[]) =>
	idOf(
		"plc",
		path.map((name) => name.toLocaleLowerCase("en")),
	);

interface PlaceRow {
	readonly id: string;
	readonly path_json: string;
	readonly body_json: string;
	readonly revision: number;
}
interface DevelopmentRow {
	readonly id: string;
	readonly place_id: string | null;
	readonly path_json: string | null;
	readonly body_json: string;
	readonly revision: number;
	readonly corrected: string | null;
	readonly updated_ms: number;
}

const placeRow = (tx: SqliteReadSyncTx, id: string) =>
	tx.get<PlaceRow>("SELECT id,path_json,body_json,revision FROM places WHERE id=?", id);

function checkPictures(tx: SqliteReadSyncTx, digests: readonly string[]) {
	for (const digest of digests)
		if (!readArtifact(tx, digest))
			refuse(`There is no file ${digest} the owner can open. Use a digest a mission published.`);
}

function checkPeople(tx: SqliteReadSyncTx, { by, mission }: PlaceBody) {
	const visible =
		mission === undefined ||
		tx.get(
			`SELECT 1 FROM missions m WHERE m.id=? AND m.current=1 AND ${ownerVisible("m.audience")}`,
			mission,
		);
	if (!visible) refuse("mission names work that is not in this project.");
	if (
		by?.thread !== undefined &&
		!readMissionTeam(tx, mission ?? "").some(({ threadId }) => threadId === by.thread)
	)
		refuse("by.thread has to be someone on that mission.");
}

// invariant(mission-control-17): what a place is for changes only when the owner agrees. A manager can describe it once, and after that a different goal has to come from the owner's own direction.
function writePlace(
	tx: SqliteSyncTx,
	path: readonly string[],
	change: PlaceBody,
	now: number,
): string {
	for (let depth = 1; depth < path.length; depth++)
		tx.run(
			"INSERT OR IGNORE INTO places(id,path_json,body_json,revision,created_ms,updated_ms) VALUES(?,?,'{}',1,?,?)",
			placeIdOf(path.slice(0, depth)),
			canonicalJson(path.slice(0, depth)),
			now,
			now,
		);
	const id = placeIdOf(path);
	const row = placeRow(tx, id);
	const before = row ? readPlaceBody(row.body_json) : {};
	if (before.goal !== undefined && change.goal !== undefined && change.goal !== before.goal)
		refuse(
			`The owner agreed to this goal: “${before.goal}”. Ask them with decision_propose before you change it.`,
		);
	const body = { ...before, ...change };
	checkPeople(tx, body);
	checkPictures(
		tx,
		(change.pictures ?? []).map(({ digest }) => digest),
	);
	if (row && canonicalJson(before) === canonicalJson(body)) return id;
	tx.run(
		"INSERT INTO places(id,path_json,body_json,revision,created_ms,updated_ms) VALUES(?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET body_json=excluded.body_json,revision=revision+1,updated_ms=excluded.updated_ms",
		id,
		canonicalJson(path),
		canonicalJson(body),
		now,
		now,
	);
	return id;
}

function checkNews(tx: SqliteReadSyncTx, body: DevelopmentBody) {
	const { by, kind, show, sources = [] } = body;
	if (sources.some((ref) => !SOURCE_REF.test(ref))) refuse(SHAPES);
	if (["progress", "learned", "outside"].includes(kind) && sources.length === 0)
		refuse(`“${body.text}” needs a source the owner can open.`);
	if (kind === "idea" && !by) refuse(`Say whose idea this is: “${body.text}”`);
	if (show) checkPictures(tx, [show.digest]);
}

// invariant(mission-control-17): an entry is known by its place, kind and words. Sending it again adds nothing, and it returns to the owner only when its evidence or its meaning changed.
function writeNews(
	tx: SqliteSyncTx,
	placeId: string | null,
	{ corrects, ...body }: typeof News.Type,
	now: number,
) {
	checkNews(tx, body);
	const id = idOf("dev", [placeId, body.kind, body.text]);
	const json = canonicalJson(body);
	const row = tx.get<{ body_json: string }>("SELECT body_json FROM developments WHERE id=?", id);
	if (row?.body_json === json) return { id, state: "unchanged" };
	if (corrects !== undefined) {
		if (corrects === id || !tx.get("SELECT 1 FROM developments WHERE id=?", corrects))
			refuse("corrects names an entry that is not in this project.");
		tx.run("UPDATE developments SET corrected_by=? WHERE id=?", id, corrects);
	}
	tx.run(
		"INSERT INTO developments(id,place_id,body_json,revision,corrects,created_ms,updated_ms) VALUES(?,?,?,1,?,?,?) ON CONFLICT(id) DO UPDATE SET body_json=excluded.body_json,revision=revision+1,corrects=coalesce(excluded.corrects,corrects),corrected_by=NULL,updated_ms=excluded.updated_ms",
		id,
		placeId,
		json,
		corrects ?? null,
		now,
		now,
	);
	return { id, state: row ? "updated" : "added" };
}

// invariant(mission-control-14): forgetting takes the words made from it along. The news stays as a dated gap, so nobody wonders where it went.
function told(tx: SqliteReadSyncTx, row: Pick<DevelopmentRow, "body_json">) {
	const body = readBody(row.body_json);
	const forgotten = body.sources?.some(
		(ref) =>
			ref.startsWith("memory:") &&
			!!tx.get("SELECT 1 FROM mem_entry WHERE id=? AND status='forgotten'", ref.slice(7)),
	);
	if (!forgotten) return body;
	const { show: _show, ...rest } = body;
	return { ...rest, text: "Something said here was forgotten, as you asked." };
}

const FIELDS =
	"SELECT d.id,d.place_id,p.path_json,d.body_json,d.revision,(SELECT json_extract(o.body_json,'$.text') FROM developments o WHERE o.id=d.corrects) AS corrected,d.updated_ms FROM developments d LEFT JOIN places p ON p.id=d.place_id WHERE d.corrected_by IS NULL";

const current = (tx: SqliteReadSyncTx) => ({
	places: tx
		.all<PlaceRow>("SELECT id,path_json,body_json,revision FROM places ORDER BY path_json LIMIT 60")
		.map((row) => ({
			place: readPath(row.path_json).join(" / "),
			goal: readPlaceBody(row.body_json).goal ?? null,
		})),
	news: tx.all<DevelopmentRow>(`${FIELDS} ORDER BY d.updated_ms DESC,d.id LIMIT 20`).map((row) => ({
		id: row.id,
		place: row.path_json ? readPath(row.path_json).join(" / ") : null,
		text: told(tx, row).text,
	})),
});

export function writeBrief(tx: SqliteSyncTx, args: unknown, now: number) {
	const given = Option.getOrUndefined(
		Schema.decodeUnknownOption(Args)(args, { onExcessProperty: "error" }),
	);
	const detail = Option.getOrUndefined(
		decodeDetail(given?.detail ?? "", { onExcessProperty: "error" }),
	);
	if (given?.detail.trim() === "?") return { shapes: SHAPES, ...current(tx) };
	if (!given || !detail) return refuse(SHAPES);
	const { news = [], ...place } = detail;
	const named = (given.place ?? "")
		.split("/")
		.map((part) => part.trim())
		.filter(Boolean);
	const path = Option.getOrUndefined(decodePath(named));
	if (named.length > 0 && !path) return refuse("place takes up to three names, separated by /.");
	if (!path && Object.keys(place).length > 0)
		return refuse("Name the place this describes. Only news can be about the whole project.");
	const placeId = path ? writePlace(tx, path, place, now) : null;
	return {
		...(placeId ? { place: placeId } : {}),
		news: news.map((entry) => writeNews(tx, placeId, entry, now)),
	};
}

export interface HomePlaceRef {
	readonly placeId: string;
	readonly path: readonly string[];
}
type Shown = NonNullable<DevelopmentBody["show"]> & { readonly artifact: ArtifactRef | null };
export interface HomeDevelopment {
	readonly id: string;
	readonly revision: number;
	readonly body: Omit<DevelopmentBody, "show" | "sources">;
	readonly show: Shown | null;
	readonly place: HomePlaceRef | null;
	readonly sources: readonly DecisionSource[];
	readonly asks: readonly string[];
	readonly corrects: string | null;
	readonly updatedAt: number;
}

const shown = (tx: SqliteReadSyncTx, scope: string, picture: Omit<Shown, "artifact">): Shown => {
	const found = readArtifact(tx, picture.digest);
	const kind = studyKind(tx, picture.digest) ?? picture.kind;
	return { ...picture, kind, artifact: found ? artifactRef(scope, found) : null };
};

function developmentOf(
	tx: SqliteReadSyncTx,
	scope: string,
	row: DevelopmentRow,
	now: number,
): HomeDevelopment {
	const { show, sources = [], ...body } = told(tx, row);
	return {
		id: row.id,
		revision: row.revision,
		body,
		show: show ? shown(tx, scope, show) : null,
		place:
			row.place_id && row.path_json
				? { placeId: row.place_id, path: readPath(row.path_json) }
				: null,
		sources: resolveSources(tx, scope, sources, now),
		asks: sources.flatMap((ref) => {
			const id = ref.startsWith("decision:") ? ref.slice(9) : "";
			return id &&
				tx.get("SELECT 1 FROM decisions WHERE id=? AND state='open' AND authority='owner'", id)
				? [id]
				: [];
		}),
		corrects: row.corrected,
		updatedAt: row.updated_ms,
	};
}

const fromOwner = (tx: SqliteReadSyncTx, news: readonly OwnerNews[]): readonly HomeDevelopment[] =>
	news.map(({ id, kind, placeId, text, updatedAt }) => {
		const row = placeRow(tx, placeId);
		return {
			id,
			revision: 1,
			body: { kind, text },
			show: null,
			place: row ? { placeId, path: readPath(row.path_json) } : null,
			sources: [],
			asks: [],
			corrects: null,
			updatedAt,
		};
	});

export const readDevelopments = (
	tx: SqliteReadSyncTx,
	scope: string,
	now: number,
): readonly HomeDevelopment[] =>
	tx
		.all<DevelopmentRow>(
			`${FIELDS} AND d.updated_ms>? ORDER BY d.updated_ms DESC,d.id LIMIT ?`,
			now - RECENT_MS,
			RECENT_LIMIT,
		)
		.map((row) => developmentOf(tx, scope, row, now))
		.concat(fromOwner(tx, ownerNews(tx, null, now)).filter((e) => e.updatedAt > now - RECENT_MS));

export function readPlace(tx: SqliteReadSyncTx, scope: string, placeId: string, now: number) {
	const row = placeRow(tx, placeId);
	if (!row) return undefined;
	const { by, mission, pictures = [], ...purpose } = readPlaceBody(row.body_json);
	const path = readPath(row.path_json);
	const inside = tx
		.all<{ id: string; path_json: string }>("SELECT id,path_json FROM places ORDER BY path_json")
		.map((entry): HomePlaceRef => ({ placeId: entry.id, path: readPath(entry.path_json) }))
		.filter(
			(entry) =>
				entry.path.length > path.length && path.every((name, at) => entry.path[at] === name),
		);
	const team = mission ? readMissionTeam(tx, mission) : [];
	const workers = team.filter(({ role }) => role !== "orchestrator");
	const contributor =
		workers.find(({ threadId }) => threadId === by?.thread) ??
		(workers.length === 1 ? workers[0] : undefined);
	return {
		placeId,
		path,
		revision: row.revision,
		purpose,
		missionId: mission ?? null,
		pictures: pictures.map((picture) => shown(tx, scope, picture)),
		contributor: contributor ? { ...contributor, called: by?.name ?? null } : null,
		orchestrator: team.find(({ role }) => role === "orchestrator") ?? null,
		above: path.slice(1).map((_, depth): HomePlaceRef => {
			const upper = path.slice(0, depth + 1);
			return { placeId: placeIdOf(upper), path: upper };
		}),
		inside: inside.filter((entry) => entry.path.length === path.length + 1),
		developments: tx
			.all<DevelopmentRow>(
				`${FIELDS} AND d.place_id IN (SELECT value FROM json_each(?)) ORDER BY d.updated_ms DESC,d.id LIMIT ?`,
				canonicalJson([placeId, ...inside.map((entry) => entry.placeId)]),
				RECENT_LIMIT,
			)
			.map((entry) => developmentOf(tx, scope, entry, now))
			.concat(fromOwner(tx, ownerNews(tx, placeId, now))),
		directions: directionsOf(tx, placeId).map((direction) => ({
			directionId: direction.ask_id,
			before: direction.before_goal,
			goal: direction.goal,
			evidence: direction.evidence,
			state:
				direction.state === "sent" && direction.reached ? ("delivered" as const) : direction.state,
			detail: direction.detail,
			at: direction.created_ms,
		})),
		follows: followsOf(tx, placeId).map((follow) => ({
			followId: follow.ask_id,
			asked: follow.asked,
			question: follow.question,
			answer: follow.answer,
			state:
				follow.state === "open"
					? follow.due_ms !== null && follow.due_ms <= now
						? ("overdue" as const)
						: ("waiting" as const)
					: follow.state,
			dueAt: follow.due_ms,
			at: follow.created_ms,
		})),
	};
}
