import { ThreadIdString, Ulid } from "@hudson/protocol/ids";
import * as Schema from "effect/Schema";

export const LOCAL_WHITEBOARD_ORIGIN = "hudson-desktop://whiteboard";

export const privateBoardText = (text: string) =>
	/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza)[A-Za-z0-9_-]{16,}|\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|client[_-]?secret|authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?[A-Za-z0-9+/_=.-]{12,}|\bBearer\s+[A-Za-z0-9+/_=.-]{16,}|\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}|:\/\/[^\s/:]+:[^\s/@]+@/iu.test(
		text,
	);
const key = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,72}$/u));
const session = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/u));
const bounded = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const nonempty = (max: number) => bounded(max).check(Schema.isPattern(/\S/u));
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const coord = Schema.Int.check(Schema.isBetween({ minimum: -100000, maximum: 100000 }));
const color = Schema.Literals(["blue", "green", "amber", "plum", "slate"]);
export type BoardColor = typeof color.Type;
const point = Schema.Tuple([coord, coord]);
export type BoardPoint = typeof point.Type;

const shape = { id: key, color };
const note = Schema.Struct({
	...shape,
	kind: Schema.Literal("note"),
	x: coord,
	y: coord,
	text: nonempty(180),
});
const arrow = Schema.Struct({
	...shape,
	kind: Schema.Literal("arrow"),
	from: key,
	to: key,
	text: bounded(60),
});
const line = Schema.Struct({
	...shape,
	kind: Schema.Literal("line"),
	points: Schema.Array(point).check(Schema.isMinLength(2), Schema.isMaxLength(512)),
});
const figure = Schema.Union([note, arrow, line]);
export type BoardFigure = typeof figure.Type;

const remove = Schema.Struct({ kind: Schema.Literal("remove"), id: key });
const focus = Schema.Struct({ kind: Schema.Literal("focus"), id: Schema.NullOr(key) });
const edit = <A extends Schema.Top>(link: A) =>
	Schema.Struct({
		revision,
		changes: Schema.Array(Schema.Union([note, link, line, remove, focus])).check(
			Schema.isMinLength(1),
			Schema.isMaxLength(48),
		),
	});
export const BoardEdit = edit(arrow);
export type BoardEdit = typeof BoardEdit.Type;
export type BoardOperation = BoardEdit["changes"][number];
export const BoardVoiceEdit = edit(
	Schema.Struct({ ...arrow.fields, color: Schema.optionalKey(color) }),
);
export const BoardDocument = Schema.Struct({
	revision,
	figures: Schema.Array(figure).check(Schema.isMaxLength(160)),
});
export type BoardDocument = typeof BoardDocument.Type;
const state = Schema.Struct({
	document: BoardDocument,
	undo: Schema.Boolean,
	redo: Schema.Boolean,
	selection: Schema.NullOr(key),
});
export type BoardState = typeof state.Type;

const source = Schema.Struct({ ticket: session, name: nonempty(256) });
export type WhiteboardSource = typeof source.Type;
const citation = Schema.Struct({ location: nonempty(520), excerpt: nonempty(1600) });
export type BoardCitation = typeof citation.Type;
const report = Schema.Struct({
	source: Schema.Literals(["project", "folder"]),
	threadId: ThreadIdString,
	task: nonempty(1024),
	summary: nonempty(1024),
	outcome: Schema.Literals(["succeeded", "failed"]),
	citations: Schema.Array(citation).check(Schema.isMaxLength(4)),
});
export type BoardReport = typeof report.Type;
const investigation = Schema.Struct({
	question: nonempty(1024),
	status: Schema.Literals(["working", "succeeded", "partial", "failed", "stopped"]),
	message: nonempty(1024),
	missionId: Schema.optionalKey(Ulid),
	reports: Schema.optionalKey(Schema.Array(report).check(Schema.isMaxLength(2))),
});
export type BoardInvestigation = typeof investigation.Type;
const pace = Schema.Literals(["patient", "natural", "quick"]);
export type BoardPace = typeof pace.Type;
export const BoardVoices = Schema.Struct({
	selected: key,
	voices: Schema.Array(
		Schema.Struct({ voice: key, name: nonempty(96), accent: Schema.NullOr(bounded(128)) }),
	).check(Schema.isMaxLength(200)),
});
export type BoardVoices = typeof BoardVoices.Type;
const sdp = nonempty(65536);
const context = bounded(38000);
const binding = { session };
const call = { ...binding, call: session };
export const WhiteboardRequest = Schema.Union([
	Schema.Struct({ ...binding, op: Schema.Literal("personal") }),
	Schema.Struct({
		...binding,
		op: Schema.Literal("open"),
		threadId: ThreadIdString,
		owner: nonempty(512),
	}),
	Schema.Struct({ ...binding, op: Schema.Literal("edit"), edit: BoardEdit }),
	Schema.Struct({ ...binding, op: Schema.Literals(["undo", "redo", "clear"]), revision }),
	Schema.Struct({ ...binding, op: Schema.Literal("select"), id: Schema.NullOr(key) }),
	Schema.Struct({ ...binding, op: Schema.Literals(["close", "warm"]) }),
	Schema.Struct({ ...binding, op: Schema.Literal("voices") }),
	Schema.Struct({ ...binding, op: Schema.Literal("saveVoice"), voice: key, current: key }),
	Schema.Struct({ ...binding, op: Schema.Literals(["sources", "chooseFolder", "forgetFolder"]) }),
	Schema.Struct({
		...call,
		op: Schema.Literal("prepare"),
		pace: Schema.optionalKey(pace),
		visuals: Schema.optionalKey(Schema.Boolean),
		context,
		project: Schema.optionalKey(session),
		folder: Schema.optionalKey(session),
	}),
	Schema.Struct({ ...call, op: Schema.Literal("start"), sdp }),
	Schema.Struct({ ...call, op: Schema.Literal("ask"), text: nonempty(2000) }),
	Schema.Struct({
		...call,
		op: Schema.Literal("sharing"),
		source: Schema.Literals(["board", "screen", "off"]),
	}),
	Schema.Struct({ ...call, op: Schema.Literals(["stop", "interrupt", "heartbeat"]) }),
]);
export type WhiteboardRequest = typeof WhiteboardRequest.Type;
export const WhiteboardResponse = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		state: Schema.optionalKey(state),
		sdp: Schema.optionalKey(sdp),
		accountVoices: Schema.optionalKey(BoardVoices),
		project: Schema.optionalKey(source),
		folder: Schema.optionalKey(source),
	}),
	Schema.Struct({
		ok: Schema.Literal(false),
		message: nonempty(500),
		state: Schema.optionalKey(state),
	}),
]);
export type WhiteboardResponse = typeof WhiteboardResponse.Type;
export const WhiteboardEvent = Schema.Union([
	Schema.Struct({ ...call, kind: Schema.Literal("draw"), state, frame: Schema.Boolean }),
	Schema.Struct({
		...call,
		kind: Schema.Literal("speech"),
		role: Schema.Literals(["user", "assistant"]),
		text: bounded(16000),
		done: Schema.Boolean,
	}),
	Schema.Struct({ ...call, kind: Schema.Literal("investigation"), investigation }),
	Schema.Struct({ ...call, kind: Schema.Literal("task"), running: Schema.Boolean }),
	Schema.Struct({ ...call, kind: Schema.Literal("ended"), message: bounded(500) }),
]);
export type WhiteboardEvent = typeof WhiteboardEvent.Type;
