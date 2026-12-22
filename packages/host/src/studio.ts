import { describeArtifact, readArtifact } from "@hudson/project/artifacts";
import { RefusalSignal } from "@hudson/project/refusals";
import {
	allowPictures,
	changeBoard,
	finishStudy,
	keepSketch,
	readSitting,
	reserveStudy,
	type SittingRow,
	sittingOf,
} from "@hudson/project/sittings";
import { ThreadId } from "@hudson/protocol/ids";
import type { BoardChange, MarkBody } from "@hudson/protocol/studio";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "./call-support.ts";
import { type FencedWriteTx, makeCustodyAuthority } from "./custody-authority.ts";
import { HostCallError } from "./errors.ts";
import type { HostInference } from "./inference.ts";
import type { ChannelPublisherService } from "./session.ts";
import type { HostMissions } from "./ssp/context.ts";
import type { HostStoreWorkerService } from "./store.ts";

const TEXT_BYTES = 96 * 1024;
const IMAGE_BYTES = 3 * 1024 * 1024;
const Text = Schema.optionalKey(Schema.String);
const Read = Schema.Struct({ digest: Text });
const Edit = Schema.Struct({
	picture: Text,
	sketch: Text,
	label: Text,
	note: Text,
	on: Text,
	detail: Text,
	line: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite]))),
	remove: Text,
	undo: Schema.optionalKey(Schema.Boolean),
});
const Make = Schema.Struct({ prompt: Schema.String, label: Schema.String, from: Text });

const invalid = (message: string) => new HostCallError({ code: "invalid", message });
const decode = <S extends Schema.Decoder<unknown>>(schema: S, raw: unknown) =>
	Schema.decodeUnknownEffect(schema)(raw, { onExcessProperty: "error" }).pipe(
		Effect.mapError((error) => invalid(error.message.slice(0, 400))),
	);
const refused = (error: { readonly message: string; readonly cause?: unknown }) => {
	const { cause } = error;
	if (cause instanceof HostCallError) return cause;
	if (cause instanceof RefusalSignal) return invalid(cause.receipt.detail);
	return new HostCallError({ code: "unavailable", message: error.message });
};

export const sittingKey = (threadId: string) => `sitting:${threadId}`;
type Shown = NonNullable<ReturnType<typeof readSitting>>;

const NOTHING_CHANGES =
	"You are thinking this through with the owner. Nothing said or drawn here changes the work or reaches the team. Disagree when you have a reason, and show what you mean on the board. If they want something changed, they send that direction themselves.";
const placed = (share: number) => `${Math.round(share / 100)}%`;

function told(marks: Shown["marks"]) {
	const labels = new Map(
		marks.flatMap(({ body, markId }) =>
			body.kind === "picture" ? [[markId, body.label] as const] : [],
		),
	);
	return marks.map(({ artifact, body, markId, mine }) => {
		const by = mine ? "owner" : "you";
		if (body.kind === "picture")
			return {
				id: markId,
				by,
				picture: body.label,
				kind: body.picture,
				digest: body.digest,
				...(body.at === undefined ? {} : { atSeconds: body.at }),
				...(artifact ? {} : { missing: true }),
			};
		const on = body.on === null ? null : (labels.get(body.on) ?? null);
		if (body.kind === "note")
			return {
				id: markId,
				by,
				note: body.text,
				on,
				...(body.detail ? { detail: body.detail } : {}),
				...(body.spot ? { at: `${placed(body.spot.x)} across, ${placed(body.spot.y)} down` } : {}),
			};
		const xs = body.points.map(([x]) => x);
		const ys = body.points.map(([, y]) => y);
		return {
			id: markId,
			by,
			line: `from ${placed(Math.min(...xs))} to ${placed(Math.max(...xs))} across, ${placed(Math.min(...ys))} to ${placed(Math.max(...ys))} down`,
			on,
		};
	});
}

export function makeStudio(deps: {
	readonly store: HostStoreWorkerService;
	readonly missionHome: HostMissions["home"];
	readonly inference: Pick<HostInference, "picture">;
	readonly publisher: ChannelPublisherService;
}) {
	const { inference, missionHome, publisher, store } = deps;
	const custody = makeCustodyAuthority(missionHome);
	const drawing = new Set<string>();

	const scopeOf = (threadId: string) =>
		store.getKv(sittingKey(threadId)).pipe(
			Effect.mapError(mapStoreErr),
			Effect.map((value) => {
				const { scope } = asRecord(value);
				return typeof scope === "string" ? scope : undefined;
			}),
		);
	const announce = (nowMs: number) =>
		publisher.publish("host:threads", { kind: "inbox.changed" }, { nowMs });
	const reading = <A>(scope: string, work: (tx: SqliteReadSyncTx) => A) =>
		missionHome
			.maintenanceConnection(scope, (db) => db.readQueryOnly(work))
			.pipe(Effect.mapError(refused));
	const writing = <A>(scope: string, work: (tx: FencedWriteTx) => A) =>
		custody
			.withHomeWrite(scope, "studio_sitting", work)
			.pipe(Effect.mapError((error) => refused(error as Parameters<typeof refused>[0])));
	const gone = () => invalid("This place is no longer available.");
	const need = (tx: SqliteReadSyncTx, threadId: string): SittingRow => {
		const row = sittingOf(tx, threadId);
		if (!row) throw gone();
		return row;
	};

	const board = (threadId: string) =>
		Effect.gen(function* () {
			const scope = yield* scopeOf(threadId);
			if (scope === undefined) return null;
			const now = yield* Clock.currentTimeMillis;
			return yield* reading(scope, (tx) => {
				const row = sittingOf(tx, threadId);
				return (row && readSitting(tx, scope, row, now)) ?? null;
			});
		});
	const withSitting = (
		threadId: string,
		work: (tx: SqliteSyncTx, row: SittingRow, now: number) => void,
	) =>
		Effect.gen(function* () {
			const scope = yield* scopeOf(threadId);
			if (scope === undefined) return yield* gone();
			const now = yield* Clock.currentTimeMillis;
			yield* writing(scope, (tx) => work(tx, need(tx, threadId), now));
			announce(now);
			return scope;
		});
	const change = (
		threadId: string,
		next: BoardChange,
		by: { readonly mine: boolean; readonly requestId: string },
	) => withSitting(threadId, (tx, row, now) => changeBoard(tx, row, next, by, now));

	const look = (threadId: string, input: unknown) =>
		Effect.gen(function* () {
			const { digest } = yield* decode(Read, input);
			const shown = yield* board(threadId);
			if (!shown) return yield* gone();
			const { goal, limits, marks, path, picturesLeft, pictures, setAside } = shown;
			const known = [
				...pictures.map((picture) => picture.digest),
				...marks.flatMap(({ body }) => (body.kind === "picture" ? [body.digest] : [])),
			];
			if (digest === undefined)
				return {
					about: shown.who.remembers
						? NOTHING_CHANGES
						: `${NOTHING_CHANGES} You have no memory of the work itself, only these facts. Say so when it matters.`,
					place: path.join(" / "),
					goal,
					limits,
					setAside,
					board: told(marks),
					pictures: pictures.map(({ digest: id, kind, label }) => ({ digest: id, label, kind })),
					generatedPicturesAllowed: picturesLeft,
				};
			if (!known.includes(digest))
				return yield* invalid("Only a picture of this place or on this board can be opened.");
			const scope = yield* scopeOf(threadId);
			const file = yield* reading(scope ?? "", (tx) => readArtifact(tx, digest));
			if (!file) return yield* invalid("That picture is no longer available.");
			const { kind, mediaType, name } = describeArtifact(scope ?? "", file);
			if (kind === "image" && mediaType !== "image/svg+xml" && file.bytes.byteLength <= IMAGE_BYTES)
				return { name, image: { mediaType, data: Buffer.from(file.bytes).toString("base64") } };
			if (kind === "file") return { name, note: "This kind of file cannot be read here." };
			return { name, text: new TextDecoder().decode(file.bytes.subarray(0, TEXT_BYTES)) };
		});

	const edit = (threadId: string, input: unknown, requestId: string) =>
		Effect.gen(function* () {
			const given = yield* decode(Edit, input);
			const markId = requestId.toLowerCase();
			const by = { mine: false, requestId };
			const add = (body: (tx: SqliteSyncTx, row: SittingRow, now: number) => MarkBody) =>
				withSitting(threadId, (tx, row, now) =>
					changeBoard(tx, row, { do: "add", markId, body: body(tx, row, now) }, by, now),
				);
			const on = given.on ?? null;
			if (given.undo) yield* change(threadId, { do: "undo" }, by);
			else if (given.remove) yield* change(threadId, { do: "remove", markId: given.remove }, by);
			else if (given.sketch) {
				const label = given.label?.trim() || "Sketch";
				const page = given.sketch;
				yield* add((tx, _row, now) => ({
					kind: "picture",
					digest: keepSketch(tx, label, page, now),
					label: label.slice(0, 80),
					picture: "sketch",
				}));
			} else if (given.picture) {
				const digest = given.picture;
				const shown = yield* board(threadId);
				const known = shown?.pictures.find((picture) => picture.digest === digest);
				if (!known)
					return yield* invalid("picture takes the digest of one of this place's pictures.");
				yield* add(() => ({ kind: "picture", digest, label: known.label, picture: known.kind }));
			} else if (given.line) {
				if (on === null) return yield* invalid("Say which picture the line goes on.");
				const points = given.line.map(([x, y]) => {
					const share = (value: number) => Math.round(Math.min(100, Math.max(0, value)) * 100);
					return [share(x), share(y)] as const;
				});
				yield* add(() => ({ kind: "line", on, points }));
			} else if (given.note?.trim()) {
				const text = given.note.trim().slice(0, 1000);
				yield* add(() => ({
					kind: "note",
					on,
					detail: (given.detail ?? "").slice(0, 200),
					spot: null,
					text,
				}));
			} else return yield* invalid("Give one of sketch, picture, line, note, remove or undo.");
			return { state: "done", id: markId };
		});

	const make = (threadId: string, input: unknown, requestId: string) =>
		Effect.gen(function* () {
			const { from, label, prompt } = yield* decode(Make, input);
			const thread = yield* decode(ThreadId, threadId);
			const scope = yield* scopeOf(threadId);
			if (scope === undefined) return yield* gone();
			const start = yield* Clock.currentTimeMillis;
			const { reserved, source } = yield* writing(scope, (tx) => {
				const row = need(tx, threadId);
				const file = from === undefined ? undefined : readArtifact(tx, from);
				const type = file && describeArtifact(scope, file);
				if (from !== undefined && (type?.kind !== "image" || type.mediaType === "image/svg+xml"))
					throw invalid(
						"from takes a photo or a captured frame. Describe other pictures in words.",
					);
				return {
					reserved: reserveStudy(
						tx,
						row,
						{ id: requestId, asked: prompt, source: from ?? null },
						start,
					),
					source: file && type ? { mediaType: type.mediaType, bytes: file.bytes } : undefined,
				};
			});
			if (reserved === "not_allowed")
				return {
					state: "not_allowed",
					detail:
						"The owner has not allowed generated pictures here. Draw it yourself with board_edit sketch, or tell them what a picture would show and let them decide.",
				};
			if (reserved !== "new" && reserved.state === "ready")
				return { state: "ready", digest: reserved.digest };
			if (reserved !== "new" && (reserved.state === "failed" || drawing.has(requestId)))
				return { state: reserved.state, detail: reserved.detail };
			const { profileId } = asRecord(
				yield* store.getKv(`runner_launch:${threadId}`).pipe(Effect.mapError(mapStoreErr)),
			);
			drawing.add(requestId);
			announce(start);
			const outcome = yield* (
				reserved === "new"
					? inference.picture({
							requestId,
							threadId: thread,
							...(typeof profileId === "string" ? { profileId } : {}),
							prompt,
							...(source
								? {
										from: {
											mediaType: source.mediaType,
											dataBase64: Buffer.from(source.bytes).toString("base64"),
										},
									}
								: {}),
						})
					: Effect.fail({
							message: "This was interrupted. It may still have been charged.",
							unsent: false,
						})
			).pipe(Effect.result, Effect.ensuring(Effect.sync(() => drawing.delete(requestId))));
			const now = yield* Clock.currentTimeMillis;
			const digest = yield* writing(scope, (tx) => {
				const row = need(tx, threadId);
				const made = finishStudy(
					tx,
					row,
					requestId,
					outcome._tag === "Success"
						? { ...outcome.success, label: label.trim().slice(0, 80) || "Study" }
						: { problem: outcome.failure.message, unsent: outcome.failure.unsent },
					now,
				);
				if (made)
					changeBoard(
						tx,
						row,
						{
							do: "add",
							markId: requestId.toLowerCase(),
							body: {
								kind: "picture",
								digest: made,
								label: label.trim().slice(0, 80) || "Study",
								picture: "generated",
							},
						},
						{ mine: false, requestId },
						now,
					);
				return made;
			});
			announce(now);
			return digest
				? { state: "ready", digest, note: "It is on the board, marked as a generated picture." }
				: {
						state: "failed",
						detail:
							outcome._tag === "Failure" ? outcome.failure.message : "The picture was too large.",
					};
		});

	return {
		board,
		change: (threadId: string, next: BoardChange, requestId: string) =>
			change(threadId, next, { mine: true, requestId }).pipe(Effect.andThen(board(threadId))),
		allow: (threadId: string, pictures: number) =>
			withSitting(threadId, (tx, row, now) => allowPictures(tx, row.id, pictures, now)).pipe(
				Effect.andThen(board(threadId)),
			),
		agent: (
			threadId: string,
			tool: "board_read" | "board_edit" | "picture_make",
			input: unknown,
			requestId: string,
		): Effect.Effect<object, HostCallError> =>
			tool === "board_read"
				? look(threadId, input)
				: tool === "board_edit"
					? edit(threadId, input, requestId)
					: make(threadId, input, requestId),
	};
}
export type Studio = ReturnType<typeof makeStudio>;
