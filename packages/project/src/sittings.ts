import { canonicalJson, sha256Bytes, sha256Hex } from "@hudson/protocol/canonical";
import { type BoardChange, BoardChange as Change, type MarkBody } from "@hudson/protocol/studio";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { artifactRef, readArtifact, studyKind } from "./artifacts.ts";
import { readPlace } from "./leading.ts";
import { RefusalSignal } from "./refusals.ts";

const CHANGES = 600;
const STUDY_BYTES = 4 * 1024 * 1024;
const SKETCH_BYTES = 256 * 1024;
const readChange = Schema.decodeUnknownSync(Schema.fromJsonString(Change));

export interface SittingWho {
	readonly name: string;
	readonly role: "contributor" | "orchestrator";
	readonly remembers: boolean;
}
export interface SittingRow {
	readonly id: string;
	readonly owner: string;
	readonly place_id: string;
	readonly source_thread: string;
	readonly thread_id: string;
	readonly who_json: string;
	readonly pictures_left: number;
	readonly revision: number;
	readonly ready: number;
}
interface ChangeRow {
	readonly seq: number;
	readonly mine: number;
	readonly change_json: string;
	readonly undone: number;
	readonly created_ms: number;
}
interface BoardMark {
	readonly markId: string;
	readonly mine: boolean;
	readonly body: MarkBody;
	readonly at: number;
}

const refuse = (detail: string): never => {
	throw new RefusalSignal("invalid_args", { detail });
};

export const sittingOf = (tx: SqliteReadSyncTx, threadId: string) =>
	tx.get<SittingRow>("SELECT * FROM sittings WHERE thread_id=? AND ready=1", threadId);

export function reserveSitting(
	tx: SqliteSyncTx,
	input: {
		readonly owner: string;
		readonly placeId: string;
		readonly source: string;
		readonly threadId: string;
		readonly who: SittingWho;
	},
	now: number,
): SittingRow {
	const { owner, placeId, source, threadId, who } = input;
	const id = `sit_${sha256Hex(canonicalJson([owner, placeId, source])).slice(0, 20)}`;
	tx.run(
		"INSERT OR IGNORE INTO sittings(id,owner,place_id,source_thread,thread_id,who_json,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?,?)",
		id,
		owner,
		placeId,
		source,
		threadId,
		canonicalJson(who),
		now,
		now,
	);
	const row = tx.get<SittingRow>("SELECT * FROM sittings WHERE id=?", id);
	if (!row) throw new RefusalSignal("not_found");
	return row;
}

export const settleSitting = (
	tx: SqliteSyncTx,
	id: string,
	threadId: string,
	who: SittingWho,
	now: number,
) =>
	tx.run(
		"UPDATE sittings SET ready=1,thread_id=?,who_json=?,updated_ms=? WHERE id=? AND ready=0",
		threadId,
		canonicalJson(who),
		now,
		id,
	);

const touch = (tx: SqliteSyncTx, id: string, now: number) =>
	tx.run("UPDATE sittings SET revision=revision+1,updated_ms=? WHERE id=?", now, id);

const changesOf = (tx: SqliteReadSyncTx, id: string) =>
	tx.all<ChangeRow>(
		"SELECT seq,mine,change_json,undone,created_ms FROM sitting_marks WHERE sitting_id=? ORDER BY seq",
		id,
	);

function fold(rows: readonly ChangeRow[]): readonly BoardMark[] {
	let marks: BoardMark[] = [];
	for (const row of rows) {
		if (row.undone === 1) continue;
		const change = readChange(row.change_json);
		if (change.do === "add")
			marks.push({
				markId: change.markId,
				mine: row.mine === 1,
				body: change.body,
				at: row.created_ms,
			});
		else if (change.do === "remove")
			marks = marks.filter(
				({ body, markId }) =>
					markId !== change.markId && !("on" in body && body.on === change.markId),
			);
		else if (change.do === "move") {
			const moved = marks.find(({ markId }) => markId === change.markId);
			if (!moved) continue;
			const rest = marks.filter((mark) => mark !== moved);
			const at = rest.findIndex(({ markId }) => markId === change.before);
			marks = at < 0 ? [...rest, moved] : [...rest.slice(0, at), moved, ...rest.slice(at)];
		}
	}
	return marks;
}

function admitted(
	tx: SqliteReadSyncTx,
	marks: readonly BoardMark[],
	change: BoardChange,
	mine: boolean,
): BoardChange {
	const find = (id: string | null) => marks.find(({ markId }) => markId === id);
	if (change.do === "add") {
		const { body } = change;
		if (find(change.markId)) refuse("That is already on the board.");
		if (body.kind !== "picture") {
			if (body.on !== null && find(body.on)?.body.kind !== "picture")
				refuse("That picture is not on the board.");
			return change;
		}
		if (!readArtifact(tx, body.digest)) refuse("That picture is not available here.");
		return { ...change, body: { ...body, picture: studyKind(tx, body.digest) ?? body.picture } };
	}
	if (change.do === "remove" || change.do === "move") {
		const target = find(change.markId);
		if (!target) return refuse("That is no longer on the board.");
		if (!mine && target.mine) refuse("The owner put that there. Only they can move or remove it.");
	}
	return change;
}

// invariant(mission-control-17): the board is a list of changes. Each side can take back its own last change and never the other side's.
export function changeBoard(
	tx: SqliteSyncTx,
	sitting: SittingRow,
	change: BoardChange,
	by: { readonly mine: boolean; readonly requestId: string },
	now: number,
): void {
	const mine = by.mine ? 1 : 0;
	if (
		tx.get(
			"SELECT 1 FROM sitting_marks WHERE sitting_id=? AND request_id=?",
			sitting.id,
			by.requestId,
		)
	)
		return;
	const rows = changesOf(tx, sitting.id);
	const own = rows.filter((row) => row.mine === mine);
	if (change.do === "undo" || change.do === "redo") {
		const undo = change.do === "undo";
		const target = undo
			? own.findLast(({ undone }) => undone === 0)
			: own.find(({ undone }) => undone === 1);
		if (!target) return;
		tx.run("UPDATE sitting_marks SET undone=? WHERE seq=?", undo ? 1 : 0, target.seq);
	} else {
		if (rows.length >= CHANGES)
			refuse("This board is full. Remove something or start another one.");
		const next = admitted(tx, fold(rows), change, by.mine);
		tx.run(
			"DELETE FROM sitting_marks WHERE sitting_id=? AND mine=? AND undone=1",
			sitting.id,
			mine,
		);
		tx.run(
			"INSERT INTO sitting_marks(sitting_id,request_id,mine,change_json,created_ms) VALUES(?,?,?,?,?)",
			sitting.id,
			by.requestId,
			mine,
			canonicalJson(next),
			now,
		);
	}
	touch(tx, sitting.id, now);
}

interface StudyRow {
	readonly id: string;
	readonly state: "drawing" | "ready" | "failed";
	readonly asked: string;
	readonly source: string | null;
	readonly detail: string;
	readonly digest: string | null;
	readonly model: string | null;
	readonly tokens: number | null;
	readonly created_ms: number;
}
const studiesOf = (tx: SqliteReadSyncTx, id: string) =>
	tx.all<StudyRow>("SELECT * FROM studies WHERE sitting_id=? ORDER BY created_ms,id", id);

export function readSitting(tx: SqliteReadSyncTx, scope: string, row: SittingRow, now: number) {
	const place = readPlace(tx, scope, row.place_id, now);
	if (!place) return undefined;
	const rows = changesOf(tx, row.id);
	const mine = rows.filter((change) => change.mine === 1);
	return {
		sittingId: row.id,
		threadId: row.thread_id,
		scope,
		placeId: row.place_id,
		path: place.path,
		goal: place.purpose.goal ?? null,
		limits: place.purpose.limits ?? [],
		setAside: place.purpose.setAside ?? [],
		who: JSON.parse(row.who_json) as SittingWho,
		marks: fold(rows).map((mark) => {
			const found = mark.body.kind === "picture" ? readArtifact(tx, mark.body.digest) : undefined;
			return { ...mark, artifact: found ? artifactRef(scope, found) : null };
		}),
		canUndo: mine.some(({ undone }) => undone === 0),
		canRedo: mine.some(({ undone }) => undone === 1),
		picturesLeft: row.pictures_left,
		studies: studiesOf(tx, row.id).map(
			({ asked, created_ms, detail, digest, id, model, state, tokens }) => ({
				studyId: id,
				asked,
				state,
				detail,
				digest,
				model,
				tokens,
				at: created_ms,
			}),
		),
		pictures: place.pictures,
		revision: row.revision,
	};
}

export const allowPictures = (
	tx: SqliteSyncTx,
	id: string,
	pictures: number,
	now: number,
): void => {
	tx.run("UPDATE sittings SET pictures_left=? WHERE id=?", pictures, id);
	touch(tx, id, now);
};

const keepFile = (
	tx: SqliteSyncTx,
	kind: "sketch" | "generated",
	name: string,
	bytes: Uint8Array,
	now: number,
) => {
	const digest = Buffer.from(sha256Bytes(bytes)).toString("hex");
	tx.run(
		"INSERT OR IGNORE INTO study_files(digest,name,kind,bytes,created_ms) VALUES(?,?,?,?,?)",
		digest,
		name,
		kind,
		new Uint8Array(bytes),
		now,
	);
	return digest;
};

export function keepSketch(tx: SqliteSyncTx, label: string, page: string, now: number): string {
	const bytes = new TextEncoder().encode(page);
	if (bytes.byteLength > SKETCH_BYTES) refuse("Keep a sketch under 256 KB.");
	const svg = /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/iu.test(page);
	return keepFile(tx, "sketch", `${label}.${svg ? "svg" : "html"}`, bytes, now);
}

// invariant(mission-control-17): a picture costs money or plan use, so its place is taken from what the owner allowed before anything is asked for. Asking twice under the same request never pays twice.
export function reserveStudy(
	tx: SqliteSyncTx,
	sitting: SittingRow,
	study: { readonly id: string; readonly asked: string; readonly source: string | null },
	now: number,
): StudyRow | "not_allowed" | "new" {
	const known = tx.get<StudyRow>("SELECT * FROM studies WHERE id=?", study.id);
	if (known) return known;
	const taken = tx.run(
		"UPDATE sittings SET pictures_left=pictures_left-1 WHERE id=? AND pictures_left>0",
		sitting.id,
	).changes;
	if (!taken) return "not_allowed";
	tx.run(
		"INSERT INTO studies(id,sitting_id,state,asked,source,created_ms,updated_ms) VALUES(?,?,'drawing',?,?,?,?)",
		study.id,
		sitting.id,
		study.asked,
		study.source,
		now,
		now,
	);
	touch(tx, sitting.id, now);
	return "new";
}

export function finishStudy(
	tx: SqliteSyncTx,
	sitting: SittingRow,
	id: string,
	result:
		| {
				readonly bytes: Uint8Array;
				readonly format: string;
				readonly label: string;
				readonly model: string;
				readonly tokens: number | null;
		  }
		| { readonly problem: string; readonly unsent: boolean },
	now: number,
): string | undefined {
	const failed = (detail: string, unsent: boolean) => {
		tx.run(
			"UPDATE studies SET state='failed',detail=?,updated_ms=? WHERE id=? AND state='drawing'",
			detail,
			now,
			id,
		);
		if (unsent) tx.run("UPDATE sittings SET pictures_left=pictures_left+1 WHERE id=?", sitting.id);
		touch(tx, sitting.id, now);
		return undefined;
	};
	if ("problem" in result) return failed(result.problem, result.unsent);
	if (result.bytes.byteLength > STUDY_BYTES) return failed("The picture was too large.", false);
	const digest = keepFile(tx, "generated", `${result.label}.${result.format}`, result.bytes, now);
	tx.run(
		"UPDATE studies SET state='ready',digest=?,model=?,tokens=?,updated_ms=? WHERE id=?",
		digest,
		result.model,
		result.tokens,
		now,
		id,
	);
	touch(tx, sitting.id, now);
	return digest;
}
