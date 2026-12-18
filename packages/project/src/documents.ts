import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { DocumentChange } from "@hudson/protocol/ssp/document";
import type { ArtifactRef } from "@hudson/protocol/ssp/review";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { findArtifactRef, readArtifact } from "./artifacts.ts";
import {
	type Block,
	blocksIn,
	joined,
	mergeBlocks,
	numbered,
	savedBeside,
} from "./document-blocks.ts";
import { activeInstructions } from "./instructions.ts";
import { writeLivingDocumentSync } from "./plans.ts";
import { RefusalSignal } from "./refusals.ts";

const PLAN = "prd";
const BYTES = 64 * 1024;
const PASSAGES = 40;
const VERSIONS = 20;
const OWNER = "owner:";

const Blocks = Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String }));
const readBlocks = Schema.decodeUnknownSync(Schema.fromJsonString(Blocks));
const readClashes = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const Splice = Schema.Struct({
	at: Schema.Int,
	removed: Blocks,
	inserted: Blocks,
	edit: Schema.optionalKey(Schema.String),
});
type Splice = typeof Splice.Type;
const readSplice = Schema.decodeUnknownSync(Schema.fromJsonString(Splice));

interface DraftRow {
	readonly base: number;
	readonly blocks_json: string;
	readonly clashes_json: string;
	readonly revision: number;
}
interface StepRow {
	readonly seq: number;
	readonly splice_json: string;
	readonly undone: number;
}
interface PassageRow {
	readonly id: string;
	readonly owner: string;
	readonly block_id: string;
	readonly text: string;
	readonly asked: string;
	readonly created_ms: number;
}
interface EditRow {
	readonly id: string;
	readonly passage_id: string;
	readonly find: string;
	readonly put: string;
	readonly why: string;
	readonly state: "open" | "taken" | "left";
}
interface TrialRow {
	readonly digest: string;
	readonly label: string;
	readonly wording: string;
	readonly created_ms: number;
}
interface Draft {
	readonly base: number;
	readonly blocks: readonly Block[];
	readonly clashes: Readonly<Record<string, string>>;
	readonly revision: number;
}

const refuse = (detail: string): never => {
	throw new RefusalSignal("invalid_args", { detail });
};
const moved = (detail: string): never => {
	throw new RefusalSignal("stale_version", { detail });
};
// invariant(AD-26/Move): once a project has moved, the copy left behind takes no more words. They would never reach the owner's plan.
const stillHere = (tx: SqliteReadSyncTx): void => {
	if (tx.get("SELECT 1 FROM project_meta WHERE status IN ('migrating','moved','released')"))
		moved("This project moved to another computer. Open the plan there.");
};

const savedPlan = (tx: SqliteReadSyncTx) => {
	const row = tx.get<{ version: number; text: string }>(
		"SELECT version,CAST(content AS TEXT) AS text FROM living_documents WHERE id=?",
		PLAN,
	);
	return { version: row?.version ?? 0, blocks: blocksIn(row?.text ?? "") };
};
const versionBlocks = (tx: SqliteReadSyncTx, version: number) => {
	const row = tx.get<{ text: string }>(
		"SELECT CAST(content AS TEXT) AS text FROM living_document_versions WHERE document_id=? AND version=?",
		PLAN,
		version,
	);
	return row ? blocksIn(row.text) : version === 0 ? [] : undefined;
};
const versionIds = (version: number, texts: readonly string[]) => numbered(`v${version}`, texts);

function draftOf(tx: SqliteReadSyncTx, owner: string): Draft {
	const row = tx.get<DraftRow>(
		"SELECT base,blocks_json,clashes_json,revision FROM document_drafts WHERE owner=?",
		owner,
	);
	if (row)
		return {
			base: row.base,
			blocks: readBlocks(row.blocks_json),
			clashes: readClashes(row.clashes_json),
			revision: row.revision,
		};
	const { blocks, version } = savedPlan(tx);
	return { base: version, blocks: versionIds(version, blocks), clashes: {}, revision: 0 };
}

function keepDraft(tx: SqliteSyncTx, owner: string, draft: Draft, now: number): void {
	const { base, blocks, clashes } = draft;
	if (Buffer.byteLength(joined(blocks)) > BYTES) refuse("The plan is too long.");
	const here = new Set(blocks.map(({ id }) => id));
	const open = Object.fromEntries(Object.entries(clashes).filter(([id]) => here.has(id)));
	tx.run(
		"INSERT INTO document_drafts(owner,base,blocks_json,clashes_json,revision,updated_ms) VALUES(?,?,?,?,1,?) ON CONFLICT(owner) DO UPDATE SET base=excluded.base,blocks_json=excluded.blocks_json,clashes_json=excluded.clashes_json,revision=revision+1,updated_ms=excluded.updated_ms",
		owner,
		base,
		canonicalJson(blocks),
		canonicalJson(open),
		now,
	);
}

const spliced = (blocks: readonly Block[], { at, inserted, removed }: Splice): readonly Block[] => [
	...blocks.slice(0, at),
	...inserted,
	...blocks.slice(at + removed.length),
];

function step(
	tx: SqliteSyncTx,
	owner: string,
	draft: Draft,
	splice: Splice,
	requestId: string,
	now: number,
	clashes = draft.clashes,
): void {
	tx.run("DELETE FROM document_steps WHERE owner=? AND undone=1", owner);
	tx.run(
		"INSERT INTO document_steps(owner,request_id,splice_json,created_ms) VALUES(?,?,?,?)",
		owner,
		requestId,
		canonicalJson(splice),
		now,
	);
	keepDraft(tx, owner, { ...draft, clashes, blocks: spliced(draft.blocks, splice) }, now);
}

const setEdit = (tx: SqliteSyncTx, id: string, state: EditRow["state"]) =>
	tx.run("UPDATE document_edits SET state=? WHERE id=?", state, id);

function turnBack(tx: SqliteSyncTx, owner: string, back: boolean, now: number) {
	const row = tx.get<StepRow>(
		back
			? "SELECT seq,splice_json,undone FROM document_steps WHERE owner=? AND undone=0 ORDER BY seq DESC LIMIT 1"
			: "SELECT seq,splice_json,undone FROM document_steps WHERE owner=? AND undone=1 ORDER BY seq LIMIT 1",
		owner,
	);
	if (!row) return refuse(back ? "There is nothing to undo." : "There is nothing to redo.");
	const splice = readSplice(row.splice_json);
	const { at, edit, inserted, removed } = splice;
	const draft = draftOf(tx, owner);
	const turn = back ? { at, removed: inserted, inserted: removed } : splice;
	keepDraft(tx, owner, { ...draft, blocks: spliced(draft.blocks, turn) }, now);
	tx.run("UPDATE document_steps SET undone=? WHERE seq=?", back ? 1 : 0, row.seq);
	if (edit) setEdit(tx, edit, back ? "open" : "taken");
}

const editRow = (tx: SqliteReadSyncTx, owner: string, id: string) =>
	tx.get<EditRow & { block_id: string }>(
		"SELECT e.id,e.passage_id,e.find,e.put,e.why,e.state,p.block_id FROM document_edits e JOIN document_passages p ON p.id=e.passage_id WHERE e.id=? AND p.owner=?",
		id,
		owner,
	) ?? refuse("That suggestion is no longer here.");

const placeOf = (blocks: readonly Block[], blockId: string, text: string): Block | undefined => {
	const holding = blocks.filter((block) => block.text.includes(text));
	return (
		holding.find(({ id }) => id === blockId) ?? (holding.length === 1 ? holding[0] : undefined)
	);
};

function rewritten(
	draft: Draft,
	block: Block,
	text: string,
	requestId: string,
	edit?: string,
): Splice {
	const texts = blocksIn(text);
	const fresh = numbered(`n${sha256Hex(requestId).slice(0, 12)}`, texts);
	return {
		at: draft.blocks.indexOf(block),
		removed: [block],
		inserted: fresh.map((entry, index) => (index === 0 ? { ...entry, id: block.id } : entry)),
		...(edit ? { edit } : {}),
	};
}

// invariant(mission-control-16): a private draft changes one step at a time and only from what its writer saw. A second window that started from older words is refused, so neither version is lost.
export function changeDocument(
	tx: SqliteSyncTx,
	owner: string,
	change: DocumentChange,
	requestId: string,
	now: number,
) {
	const seen = tx.get(
		"SELECT 1 FROM document_steps WHERE owner=? AND request_id=?",
		owner,
		requestId,
	);
	if (seen) return;
	stillHere(tx);
	const draft = draftOf(tx, owner);
	const { blocks, clashes } = draft;
	const find = (id: string) =>
		blocks.find((block) => block.id === id) ?? moved("This part is no longer in your draft.");
	const apply = (splice: Splice, open = clashes) =>
		step(tx, owner, draft, splice, requestId, now, open);
	const replaceAll = (texts: readonly string[], version: number) =>
		apply({ at: 0, removed: blocks, inserted: versionIds(version, texts) }, {});
	const without = (id: string) =>
		Object.fromEntries(Object.entries(clashes).filter(([key]) => key !== id));
	switch (change.do) {
		case "write": {
			const block = find(change.blockId);
			if (block.text !== change.was) moved("You changed this part in another window.");
			if (block.text === change.text.trim()) return;
			return apply(rewritten(draft, block, change.text, requestId));
		}
		case "add": {
			const at = change.after === null ? 0 : blocks.indexOf(find(change.after)) + 1;
			const inserted = numbered(`n${sha256Hex(requestId).slice(0, 12)}`, blocksIn(change.text));
			return inserted.length === 0 ? undefined : apply({ at, removed: [], inserted });
		}
		case "take": {
			const edit = editRow(tx, owner, change.editId);
			if (edit.state !== "open") return;
			const block = placeOf(blocks, edit.block_id, edit.find);
			if (!block) return moved("This part has changed since the suggestion was made.");
			apply(
				rewritten(
					draft,
					block,
					block.text.replace(edit.find, () => edit.put),
					requestId,
					edit.id,
				),
			);
			return void setEdit(tx, edit.id, "taken");
		}
		case "leave":
			if (editRow(tx, owner, change.editId).state === "open") setEdit(tx, change.editId, "left");
			return;
		case "settle": {
			const block = find(change.blockId);
			const theirs = clashes[block.id];
			if (theirs === undefined) return;
			if (change.keep === "mine")
				return keepDraft(tx, owner, { ...draft, clashes: without(block.id) }, now);
			return apply(rewritten(draft, block, theirs, requestId), without(block.id));
		}
		case "discard": {
			const saved = savedPlan(tx);
			return replaceAll(saved.blocks, saved.version);
		}
		case "restore":
			return replaceAll(
				versionBlocks(tx, change.version) ?? refuse("That version is not here."),
				change.version,
			);
		case "undo":
		case "redo":
			return turnBack(tx, owner, change.do === "undo", now);
	}
}

export function saveDocument(
	tx: SqliteSyncTx,
	owner: string,
	input: { readonly version: number; readonly why: string },
	requestId: string,
	now: number,
): void {
	const request = `${OWNER}${requestId}`;
	const done = tx.get(
		"SELECT 1 FROM living_document_versions WHERE document_id=? AND request_id=?",
		PLAN,
		request,
	);
	if (done) return;
	stillHere(tx);
	const draft = draftOf(tx, owner);
	const saved = savedPlan(tx);
	if (saved.version !== input.version) moved("The plan changed while you were writing.");
	if (Object.keys(draft.clashes).length > 0)
		refuse("Choose what to keep where the plan changed first.");
	if (joined(draft.blocks) === saved.blocks.join("\n\n")) return;
	const held = tx.get<{ title: string; source: string; audience_json: string }>(
		"SELECT title,source,audience_json FROM living_documents WHERE id=?",
		PLAN,
	);
	const { version } = writeLivingDocumentSync(tx, {
		documentId: PLAN,
		title: held?.title ?? PLAN,
		mediaType: "text/markdown",
		source: held?.source ?? "owner",
		audience: held
			? (JSON.parse(held.audience_json) as readonly string[])
			: ["owner", "manager", "ops"],
		expectedVersion: saved.version,
		content: new TextEncoder().encode(joined(draft.blocks)),
		changelog: input.why,
		requestId: request,
		nowMs: now,
	});
	tx.run("DELETE FROM document_steps WHERE owner=?", owner);
	keepDraft(tx, owner, { ...draft, base: version }, now);
	carryDrafts(tx, now, owner);
}

export function carryDrafts(tx: SqliteSyncTx, now: number, except = ""): void {
	const saved = savedPlan(tx);
	for (const { owner } of tx.all<{ owner: string }>(
		"SELECT owner FROM document_drafts WHERE owner<>? AND base<>?",
		except,
		saved.version,
	)) {
		const draft = draftOf(tx, owner);
		const base = versionBlocks(tx, draft.base) ?? [];
		const theirs = versionIds(saved.version, saved.blocks);
		const { blocks, clashes } = mergeBlocks(base, draft.blocks, theirs);
		tx.run("DELETE FROM document_steps WHERE owner=?", owner);
		keepDraft(
			tx,
			owner,
			{ ...draft, base: saved.version, blocks, clashes: { ...draft.clashes, ...clashes } },
			now,
		);
	}
}

export function askAbout(
	tx: SqliteSyncTx,
	owner: string,
	input: { readonly blockId: string; readonly text: string; readonly asked: string },
	requestId: string,
	now: number,
): string {
	const id = `pas_${sha256Hex(requestId).slice(0, 16)}`;
	if (tx.get("SELECT 1 FROM document_passages WHERE id=?", id)) return id;
	stillHere(tx);
	const block = draftOf(tx, owner).blocks.find((entry) => entry.id === input.blockId);
	if (!block?.text.includes(input.text)) moved("This part changed. Select it again.");
	tx.run(
		"INSERT INTO document_passages(id,owner,block_id,text,asked,created_ms) VALUES(?,?,?,?,?,?)",
		id,
		owner,
		input.blockId,
		input.text,
		input.asked,
		now,
	);
	return id;
}

const PlanPage = Schema.Struct({
	passageId: Schema.optionalKey(Schema.String),
	detail: Schema.optionalKey(Schema.String),
});
const Words = Schema.String.check(Schema.isMaxLength(4_000));
const Suggestion = Schema.fromJsonString(
	Schema.Struct({
		edits: Schema.optionalKey(
			Schema.Array(
				Schema.Struct({
					find: Words.check(Schema.isNonEmpty()),
					replace: Words,
					why: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
				}),
			).check(Schema.isMaxLength(6)),
		),
		show: Schema.optionalKey(
			Schema.Struct({
				digest: Schema.String,
				label: Schema.NonEmptyString.check(Schema.isMaxLength(80)),
			}),
		),
	}),
);
const readSuggestion = Schema.decodeUnknownOption(Suggestion);
const SHAPE = `detail is JSON text: {"edits":[{"find":"exact words from the passage","replace":"new words","why":"one plain reason"}],"show":{"digest":"<artifact sha256>","label":"Hold the conflicts"}}
Leave out what you don't have. The owner takes each edit or leaves it. show is a version they can try, made for the passage as it reads with your edits.`;

// invariant(mission-control-16): the product manager reads the saved plan and the passages the owner sent. Everything else in the owner's draft stays private, and a suggestion changes nothing until the owner takes it.
export function planPage(tx: SqliteSyncTx, raw: unknown, now: number) {
	const { detail, passageId } = Schema.decodeUnknownSync(PlanPage)(raw);
	if (passageId === undefined) {
		if (detail !== undefined) return { shape: SHAPE };
		const { blocks, version } = savedPlan(tx);
		return { version, text: blocks.join("\n\n"), instructions: activeInstructions(tx, now) };
	}
	const passage = tx.get<PassageRow>("SELECT * FROM document_passages WHERE id=?", passageId);
	if (!passage) return refuse("There is no passage with that passageId.");
	const given = readSuggestion(detail);
	if (given._tag === "None") return { passage: passage.text, asked: passage.asked, shape: SHAPE };
	const { edits = [], show } = given.value;
	const wording = edits.reduce(
		(text, { find, replace }) => text.replace(find, () => replace),
		passage.text,
	);
	for (const { find, replace, why = "" } of edits) {
		if (passage.text.split(find).length !== 2)
			refuse(`“${find.slice(0, 120)}” has to appear exactly once in the passage.`);
		tx.run(
			"INSERT OR IGNORE INTO document_edits(id,passage_id,find,put,why,created_ms) VALUES(?,?,?,?,?,?)",
			`edt_${sha256Hex(canonicalJson([passageId, find, replace])).slice(0, 16)}`,
			passageId,
			find,
			replace,
			why,
			now,
		);
	}
	if (show) {
		if (!readArtifact(tx, show.digest))
			refuse(`There is no file ${show.digest} the owner can open.`);
		tx.run(
			"INSERT INTO document_trials(passage_id,digest,label,wording,created_ms) VALUES(?,?,?,?,?) ON CONFLICT(passage_id,digest) DO UPDATE SET label=excluded.label,wording=excluded.wording",
			passageId,
			show.digest,
			show.label,
			wording,
			now,
		);
	}
	tx.run("UPDATE document_drafts SET revision=revision+1 WHERE owner=?", passage.owner);
	return { shown: edits.length + (show ? 1 : 0) };
}

function passagesOf(tx: SqliteReadSyncTx, scope: string, owner: string, draft: Draft) {
	const shown = (digest: string): ArtifactRef | null => findArtifactRef(tx, scope, digest) ?? null;
	return tx
		.all<PassageRow>(
			"SELECT id,owner,block_id,text,asked,created_ms FROM document_passages WHERE owner=? ORDER BY created_ms DESC,id LIMIT ?",
			owner,
			PASSAGES,
		)
		.map((passage) => {
			const block =
				draft.blocks.find(({ id }) => id === passage.block_id) ??
				placeOf(draft.blocks, "", passage.text);
			const edits = tx
				.all<EditRow>(
					"SELECT id,passage_id,find,put,why,state FROM document_edits WHERE passage_id=? ORDER BY created_ms,rowid",
					passage.id,
				)
				.map(({ find, id, put, state, why }) => ({
					editId: id,
					find,
					replace: put,
					why,
					state:
						state === "open" && !placeOf(draft.blocks, passage.block_id, find)
							? ("stale" as const)
							: state,
				}));
			const trials = tx
				.all<TrialRow>(
					"SELECT digest,label,wording,created_ms FROM document_trials WHERE passage_id=? ORDER BY created_ms,digest",
					passage.id,
				)
				.map((trial) => ({
					digest: trial.digest,
					label: trial.label,
					artifact: shown(trial.digest),
					current: [trial.wording, passage.text].some((text) => block?.text.includes(text)),
					at: trial.created_ms,
				}));
			return {
				passageId: passage.id,
				blockId: block?.id ?? null,
				text: passage.text,
				asked: passage.asked,
				edits,
				trials,
				at: passage.created_ms,
			};
		});
}

export function readDocument(tx: SqliteReadSyncTx, scope: string, owner: string) {
	const saved = savedPlan(tx);
	const draft = draftOf(tx, owner);
	const beside = savedBeside(saved.blocks, draft.blocks);
	const steps = tx.get<{ back: number; forward: number }>(
		"SELECT coalesce(sum(undone=0),0) AS back,coalesce(sum(undone=1),0) AS forward FROM document_steps WHERE owner=?",
		owner,
	);
	return {
		version: saved.version,
		blocks: draft.blocks.map(({ id, text }) => ({
			blockId: id,
			text,
			saved: beside.get(id) ?? null,
			theirs: draft.clashes[id] ?? null,
		})),
		changed: joined(draft.blocks) !== saved.blocks.join("\n\n"),
		canUndo: (steps?.back ?? 0) > 0,
		canRedo: (steps?.forward ?? 0) > 0,
		passages: passagesOf(tx, scope, owner, draft),
		versions: tx
			.all<{ version: number; changelog: string; request_id: string; created_at: number }>(
				"SELECT version,changelog,request_id,created_at FROM living_document_versions WHERE document_id=? ORDER BY version DESC LIMIT ?",
				PLAN,
				VERSIONS,
			)
			.map(({ changelog, created_at: at, request_id, version }) => {
				const yours = request_id.startsWith(OWNER);
				return {
					version,
					by: yours ? ("you" as const) : ("manager" as const),
					why: yours ? changelog : "",
					at,
				};
			}),
		revision: draft.revision,
	};
}
