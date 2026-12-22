import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { WORK_ASK_OPS } from "@hudson/project/agent-tables";
import { directionOf, followOf, settleFollow } from "@hudson/project/directions";
import { admitPrincipal } from "@hudson/project/executive-grants";
import type { ProjectGrantClaims } from "@hudson/project/home";
import type { MissionDelivery } from "@hudson/project/mission-routing";
import {
	type AskedWork,
	type AskRow,
	acknowledge,
	askId,
	closeAsk,
	dueAsks,
	findWork,
	frontName,
	isLive,
	lookAtWork,
	openAsk,
	postponeAsk,
	readAsk,
	recordAnswer,
	settleStep,
	stillWanted,
	stopWaiting,
	waitsFor,
	workNow,
	workTitle,
} from "@hudson/project/work-asks";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { Field } from "@hudson/protocol/executive-connectors";
import { AccountId, ProjectId, Ulid } from "@hudson/protocol/ids";
import type { SqliteConnection, SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import type { MissionHomeContext } from "./context.ts";
import { readTx, writeTx } from "./support.ts";

const PAGE = 20;
const CONDITION = /^([0-9A-HJKMNP-TV-Z]{26})\s*:\s*(.+)$/su;
const CHAIN = 32;
const Scope = Schema.Union([ProjectId, AccountId]);
const Audience = Schema.Array(Field).check(Schema.isMaxLength(64));
const Counter = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Said = Schema.NonEmptyString.check(Schema.isMaxLength(1280));
const Ask = Schema.Struct({
	id: Field,
	peer_scope: Scope,
	mission_id: Ulid,
	asker_mission: Schema.NullOr(Ulid),
	asker_name: Field,
	question: Field,
	starts: Schema.NullOr(Ulid),
	starts_name: Schema.NullOr(Field),
	expires_ms: Counter,
});
const Relay = Schema.Union([
	Schema.Struct({ action: Schema.Literal("find"), audience: Audience, query: Schema.String }),
	Schema.Struct({ action: Schema.Literal("look"), audience: Audience, missionId: Ulid }),
	Schema.Struct({ action: Schema.Literal("waits"), missionId: Ulid }),
	Schema.Struct({ action: Schema.Literal("receive"), ask: Ask }),
	Schema.Struct({
		action: Schema.Literal("answer"),
		id: Field,
		answer: Said,
		holds: Schema.NullOr(Schema.Boolean),
		final: Schema.Boolean,
		revision: Counter,
	}),
	Schema.Struct({ action: Schema.Literal("close"), id: Field }),
]);
type Relay = typeof Relay.Type;
const Work = Schema.Struct({
	missionId: Ulid,
	generation: Counter,
	threadId: Schema.String,
	title: Schema.String,
	state: Schema.String,
	outcome: Schema.NullOr(Schema.String),
	summary: Schema.NullOr(Schema.String),
	updatedAt: Counter,
});
const Found = Schema.Struct({ name: Schema.String, work: Schema.Array(Work) });
const Looked = Schema.Struct({ work: Schema.NullOr(Work) });
const Waits = Schema.Struct({
	waits: Schema.Array(Schema.Struct({ scope: Scope, missionId: Ulid })),
});
const Received = Schema.Struct({ name: Schema.NullOr(Schema.String) });

const FindArgs = Schema.Struct({ query: Schema.optionalKey(Schema.String) });
const AskArgs = Schema.Struct({ missionId: Ulid, text: Field });
const AnswerArgs = Schema.Struct({
	askId: Field,
	text: Field,
	holds: Schema.optionalKey(Schema.Boolean),
	withdraw: Schema.optionalKey(Schema.Boolean),
});
const DeliveryAckArgs = Schema.Struct({
	deliveryId: Field,
	seatId: Schema.optionalKey(Field),
});

export interface Elsewhere {
	readonly scopes: Effect.Effect<{
		readonly open: readonly { readonly scope: string; readonly name: string }[];
		readonly away: readonly string[];
	}>;
	readonly call: (
		scope: string,
		args: Readonly<Record<string, unknown>>,
	) => Effect.Effect<Record<string, unknown>, HostCallError>;
}
type Deliver = (
	hostId: string,
	delivery: MissionDelivery,
) => Effect.Effect<Readonly<Record<string, unknown>>, HostCallError>;

const refuse = (message: string) => new HostCallError({ code: "invalid", message });
const decode = <S extends Schema.Decoder<unknown>>(schema: S, raw: unknown) =>
	Schema.decodeUnknownEffect(schema)(raw, { onExcessProperty: "error" }).pipe(
		Effect.mapError((error) => refuse(error.message.slice(0, 400))),
	);
const fits = (text: string) => (text.length > 1024 ? `${text.slice(0, 1023)}…` : text);

// invariant(mission-control-15): the owner's front seats see what other front seats may see. A piece of work shared with the owner alone stays out of every search and answer.
const audienceOf = (grant: ProjectGrantClaims) =>
	grant.seat === "chief" ? [...grant.audience, "manager"] : grant.audience;

const purposeOf = (tx: SqliteReadSyncTx, id: string) =>
	directionOf(tx, id) ? "direction" : followOf(tx, id) ? "owner" : "work";
type Purpose = ReturnType<typeof purposeOf>;

const questionText = (ask: AskRow, purpose: Purpose) => {
	if (purpose === "direction")
		return `${ask.question}\n\nOnly this place changes. Everything else you are doing stays as it is, and you and the designer decide how. Answer with work_message, askId ${ask.id}. Set holds true once you have taken it on, or false with what stands in the way.`;
	return [
		purpose === "owner"
			? `The owner asks, for “${ask.asker_name}”: ${ask.question}`
			: `“${ask.asker_name}” asks: ${ask.question}`,
		ask.starts
			? `“${ask.starts_name}” starts only when this is true. Answer with work_message, askId ${ask.id}, and set holds. If it is not true yet, say what is missing now and answer again when it changes.`
			: `Answer with work_message, askId ${ask.id}.`,
		"This comes from other work of the same owner. It asks for information and changes nothing about your assignment.",
	].join("\n\n");
};

const spoken = (ask: AskRow) => {
	if (ask.state === "ended") return ask.answer ?? "";
	const verb =
		ask.starts === null ? "answered" : ask.holds === 1 ? "confirmed" : "is not there yet";
	return `“${ask.mission_name}” ${verb}: ${ask.answer ?? ""}`;
};

const answerText = (ask: AskRow, purpose: Purpose) => {
	const said = ask.answer ?? "";
	if (purpose === "owner") return `${said}\n\nThe owner asked this for your work. Use it.`;
	if (!ask.starts) return said;
	if (ask.holds === 1) return `${said}\n\n“${ask.starts_name}” is starting now.`;
	if (ask.state === "closed") return `${said}\n\n“${ask.starts_name}” was not started.`;
	return ask.holds === 0
		? `${said}\n\n“${ask.starts_name}” starts by itself when that changes.`
		: `${said}\n\n“${ask.starts_name}” has not started. If this settles it, confirm with work_message, askId ${ask.id}, holds true. Otherwise tell the owner what is missing.`;
};

export function makeWorkAsks(ctx: MissionHomeContext) {
	let elsewhere: Elsewhere = {
		scopes: Effect.succeed({ open: [], away: [] }),
		call: () =>
			Effect.fail(
				new HostCallError({
					code: "unavailable",
					message: "The computer that keeps this project is offline.",
				}),
			),
	};
	let changed: (scope: string) => void = () => {};

	const homes = join(ctx.home, "projects");
	const fileOf = (scope: string) =>
		join(homes, `${scope.startsWith("acct_") ? "account" : scope}.sqlite`);
	const isLocal = (scope: string) =>
		existsSync(fileOf(scope))
			? ctx.useDb(scope, (db) => readTx(db, (tx) => ctx.boundHome(tx, scope)))
			: Effect.succeed(false);
	const localScopes = Effect.gen(function* () {
		const files = yield* Effect.try({
			try: () => readdirSync(homes).map((name) => name.replace(/\.sqlite$/u, "")),
			catch: () => refuse("The projects on this computer could not be listed."),
		});
		const open: string[] = [];
		for (const scope of files.filter(Schema.is(ProjectId)).sort())
			if (yield* isLocal(scope).pipe(Effect.orElseSucceed(() => true))) open.push(scope);
		return open;
	});
	const nameOf = (tx: SqliteReadSyncTx, scope: string) =>
		scope.startsWith("acct_")
			? "Chief"
			: (tx.get<{ name: string }>("SELECT name FROM project_meta WHERE id=?", scope)?.name ??
				scope);

	const serve = (scope: string, request: Relay): Effect.Effect<object, HostCallError> => {
		switch (request.action) {
			case "find":
				return ctx.boundRead(scope, (tx) => {
					const name = nameOf(tx, scope);
					return { name, work: findWork(tx, request.audience, name, request.query) };
				});
			case "look":
				return ctx.boundRead(scope, (tx) => ({
					work: lookAtWork(tx, request.audience, request.missionId) ?? null,
				}));
			case "waits":
				return ctx.boundRead(scope, (tx) => ({ waits: waitsFor(tx, request.missionId) }));
			case "receive":
				return ctx.boundWrite(scope, (tx) => {
					const row = tx.get<{ brief: string }>(
						"SELECT json_extract(brief_json,'$.brief') AS brief FROM missions WHERE id=? AND current=1",
						request.ask.mission_id,
					);
					if (!row) return { name: null };
					const name = workTitle(row.brief);
					openAsk(tx, { ...request.ask, side: "received", mission_name: name }, 0);
					return { name };
				});
			case "answer":
				return Effect.flatMap(
					Effect.clockWith((clock) => clock.currentTimeMillis),
					(now) =>
						ctx.boundWrite(scope, (tx) => {
							const ask = readAsk(tx, request.id, "asked");
							return { recorded: !!ask && recordAnswer(tx, ask, request, now) };
						}),
				);
			case "close":
				return ctx.boundWrite(scope, (tx) => ({ closed: closeAsk(tx, request.id, "received") }));
		}
	};
	const relay = (scope: string, request: Relay) =>
		Effect.gen(function* () {
			if (!(yield* isLocal(scope))) return yield* elsewhere.call(scope, { ...request });
			const result = yield* serve(scope, request);
			if (["receive", "answer", "close"].includes(request.action)) changed(scope);
			return result;
		});

	const everywhere = (own: string) =>
		Effect.gen(function* () {
			const remote = yield* elsewhere.scopes;
			const names = new Map(remote.open.map(({ name, scope }) => [scope, name]));
			return {
				names,
				away: remote.away,
				scopes: [...new Set([own, ...(yield* localScopes), ...names.keys()])],
			};
		});

	const look = (grant: ProjectGrantClaims, missionId: string) =>
		Effect.gen(function* () {
			const request = yield* decode(Relay, {
				action: "look",
				audience: audienceOf(grant),
				missionId,
			});
			const { away, scopes } = yield* everywhere(grant.projectId);
			for (const scope of scopes) {
				const { work } = yield* relay(scope, request).pipe(
					Effect.flatMap((raw) => decode(Looked, raw)),
					Effect.orElseSucceed((): typeof Looked.Type => ({ work: null })),
				);
				if (work) return { scope, work };
			}
			return yield* refuse(
				away.length > 0
					? `That work was not found. ${away.join(", ")} could not be searched.`
					: "No such work here. Copy missionId exactly from a work_find result.",
			);
		});

	const finished = (work: AskedWork) => ({
		state: work.state,
		title: work.title,
		outcome: work.outcome,
		result: work.summary,
		finishedMs: work.updatedAt,
	});

	const find = (grant: ProjectGrantClaims, args: unknown) =>
		Effect.gen(function* () {
			const { query = "" } = yield* decode(FindArgs, args);
			const { away, names, scopes } = yield* everywhere(grant.projectId);
			const request = yield* decode(Relay, { action: "find", audience: audienceOf(grant), query });
			const answers = yield* Effect.forEach(
				scopes,
				(scope) =>
					relay(scope, request).pipe(
						Effect.flatMap((raw) => decode(Found, raw)),
						Effect.option,
						Effect.map((found) => ({ scope, found: found._tag === "Some" ? found.value : null })),
					),
				{ concurrency: 4 },
			);
			const all = answers.flatMap(({ found }) =>
				(found?.work ?? []).map((work) => ({ project: found?.name, work })),
			);
			const missed = answers.flatMap(({ found, scope }) =>
				found ? [] : [names.get(scope) ?? "A project on this computer"],
			);
			const unread = [...missed, ...away];
			return {
				work: all.slice(0, PAGE).map(({ project, work }) => ({
					missionId: work.missionId,
					project,
					title: work.title,
					state: work.state,
					changedMs: work.updatedAt,
					...(work.summary ? { outcome: work.outcome, result: work.summary } : {}),
				})),
				...(all.length > PAGE ? { more: all.length - PAGE } : {}),
				...(unread.length > 0 ? { notSearched: unread } : {}),
			};
		});

	const leadsTo = (scope: string, missionId: string, target: string) =>
		Effect.gen(function* () {
			const queue = [{ scope, missionId }];
			const seen = new Set<string>();
			for (let next = queue.shift(); next && seen.size < CHAIN; next = queue.shift()) {
				if (next.missionId === target) return true;
				if (seen.has(next.missionId)) continue;
				seen.add(next.missionId);
				const { waits } = yield* relay(
					next.scope,
					yield* decode(Relay, { action: "waits", missionId: next.missionId }),
				).pipe(
					Effect.flatMap((raw) => decode(Waits, raw)),
					Effect.orElseSucceed((): typeof Waits.Type => ({ waits: [] })),
				);
				queue.push(...waits);
			}
			return false;
		});

	const ask = (db: SqliteConnection, grant: ProjectGrantClaims, args: unknown, id: string) =>
		Effect.gen(function* () {
			const { missionId, text: question } = yield* decode(AskArgs, args);
			const ref = askId(id);
			const own = yield* readTx(db, (tx) => ({
				prior: readAsk(tx, ref, "asked") !== undefined,
				mission:
					grant.seat === "mission"
						? tx.get<{ id: string; brief: string }>(
								"SELECT id,json_extract(brief_json,'$.brief') AS brief FROM missions WHERE mission_thread_id=? AND current=1",
								grant.threadId,
							)
						: undefined,
				front: frontName(tx, grant.projectId),
			}));
			const sent = { state: "asked", askId: ref };
			if (own.prior) return sent;
			const { scope, work } = yield* look(grant, missionId);
			if (work.missionId === own.mission?.id) return yield* refuse("That is this mission.");
			if (work.state === "not started")
				return {
					state: work.state,
					title: work.title,
					detail: "It is waiting for something else.",
				};
			if (!isLive(work)) return finished(work);
			if (own.mission && (yield* leadsTo(scope, work.missionId, own.mission.id)))
				return {
					state: "circular",
					title: work.title,
					detail: `“${work.title}” is already waiting for an answer from this mission. Answer it first, or decide without it.`,
				};
			const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
			yield* writeTx(db, (tx) => {
				admitPrincipal(tx, grant, "work_message");
				openAsk(
					tx,
					{
						id: ref,
						side: "asked",
						peer_scope: scope,
						mission_id: work.missionId,
						mission_name: work.title,
						asker_mission: own.mission?.id ?? null,
						asker_name: own.mission ? workTitle(own.mission.brief) : own.front,
						question,
						starts: null,
						starts_name: null,
					},
					now,
				);
			});
			changed(grant.projectId);
			return { ...sent, title: work.title, detail: "The answer arrives as a message." };
		});

	const answer = (db: SqliteConnection, grant: ProjectGrantClaims, args: unknown) =>
		Effect.gen(function* () {
			const given = yield* decode(AnswerArgs, args);
			const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
			const result = yield* writeTx(
				db,
				(tx) => {
					admitPrincipal(tx, grant, "work_message");
					const mission = tx.get<{ id: string }>(
						"SELECT id FROM missions WHERE mission_thread_id=? AND current=1",
						grant.threadId,
					)?.id;
					const asked = readAsk(tx, given.askId, "received");
					if (asked && mission === asked.mission_id) {
						if (given.withdraw) throw refuse("Only the side that asked can withdraw a question.");
						if (
							(asked.starts || purposeOf(tx, asked.id) === "direction") &&
							given.holds === undefined
						)
							throw refuse("Other work is waiting on this. Set holds to true or false.");
						const recorded = recordAnswer(
							tx,
							asked,
							{
								answer: given.text,
								holds: given.holds ?? null,
								final: false,
								revision: asked.revision + 1,
							},
							now,
						);
						return { state: recorded ? "answered" : "already closed" };
					}
					const own = readAsk(tx, given.askId, "asked");
					if (!own || (own.asker_mission ? own.asker_mission !== mission : mission !== undefined))
						throw refuse("There is no open question with that askId here.");
					if (given.withdraw)
						return { state: stopWaiting(tx, own, now) ? "withdrawn" : "already closed" };
					if (!own.starts || given.holds !== true)
						throw refuse("Set holds true to start the waiting work, or withdraw true to drop it.");
					const revision = own.revision + 1;
					const started = recordAnswer(
						tx,
						own,
						{
							answer: `Confirmed from the result of “${own.mission_name}”: ${given.text}`,
							holds: true,
							final: true,
							revision,
						},
						now,
					);
					if (started) settleStep(tx, own, "told", revision);
					return { state: started ? "started" : "already closed" };
				},
				(error) => refuse(error.message),
			);
			changed(grant.projectId);
			return result;
		});

	const tell = (
		project: string,
		db: SqliteConnection,
		ask: AskRow,
		send: Deliver,
		now: number,
		to: { readonly mission: string } | "front",
		text: string,
		step: number,
	) =>
		Effect.gen(function* () {
			const place = yield* readTx(db, (tx) =>
				to === "front"
					? tx.get<{ thread: string; host: string; epoch: number; generation: number }>(
							"SELECT s.thread_id AS thread,p.host_id AS host,p.epoch,s.generation FROM executive_principals s JOIN mission_placements p USING(thread_id) WHERE s.scope=? AND s.role=? AND s.active=1 AND NOT EXISTS(SELECT 1 FROM executive_presence WHERE expires_ms>?) LIMIT 1",
							project,
							project.startsWith("acct_") ? "chief" : "manager",
							now,
						)
					: tx.get<{ thread: string; host: string; epoch: number; generation: number }>(
							"SELECT m.mission_thread_id AS thread,p.host_id AS host,p.epoch,m.generation FROM missions m JOIN mission_placements p ON p.thread_id=m.mission_thread_id WHERE m.id=? AND m.current=1",
							to.mission,
						),
			);
			if (!place) return false;
			const payload = {
				message:
					to === "front"
						? text
						: `${text}\n\nIf you were waiting for something, await it again afterwards.`,
				whenBusy: "steer",
			};
			const reply = yield* send(place.host, {
				key: canonicalJson(["work_ask", ask.id, ask.side, step, place.thread, place.epoch]),
				missionId: (to === "front" ? ask.mission_id : to.mission) as MissionDelivery["missionId"],
				generation: place.generation,
				kind: "input",
				threadId: place.thread as MissionDelivery["threadId"],
				hostId: place.host as MissionDelivery["hostId"],
				epoch: place.epoch,
				payload,
				digest: sha256Hex(canonicalJson(payload)),
			});
			const accepted = reply.accepted === true;
			if (accepted)
				yield* writeTx(db, (tx) => {
					settleStep(tx, ask, "told", step);
					if (ask.side === "asked") settleFollow(tx, ask.id, "answered", "passed", now);
				});
			return accepted;
		});

	const follow = (
		project: string,
		db: SqliteConnection,
		ask: AskRow,
		send: Deliver,
		now: number,
	): Effect.Effect<boolean, HostCallError> =>
		Effect.gen(function* () {
			const purpose = yield* readTx(db, (tx) => purposeOf(tx, ask.id));
			if (ask.side === "asked") {
				const wanted = yield* readTx(db, (tx) => stillWanted(tx, ask));
				if (ask.told < ask.revision && (wanted || ask.starts || !ask.asker_mission))
					return yield* tell(
						project,
						db,
						ask,
						send,
						now,
						ask.asker_mission ? { mission: ask.asker_mission } : "front",
						answerText(ask, purpose),
						ask.revision,
					);
				if (ask.state === "open") {
					const dropped = yield* writeTx(db, (tx) =>
						!wanted
							? stopWaiting(tx, ask, now)
							: ask.expires_ms <= now &&
								stopWaiting(
									tx,
									ask,
									now,
									`“${ask.mission_name || "The other work"}” did not answer in two weeks.`,
								),
					);
					if (dropped) return true;
					const { name } = yield* relay(
						ask.peer_scope,
						yield* decode(Relay, {
							action: "receive",
							ask: {
								id: ask.id,
								peer_scope: project,
								mission_id: ask.mission_id,
								asker_mission: ask.asker_mission,
								asker_name: ask.asker_name,
								question: ask.question,
								starts: ask.starts,
								starts_name: ask.starts_name,
								expires_ms: ask.expires_ms,
							},
						}),
					).pipe(Effect.flatMap((raw) => decode(Received, raw)));
					yield* writeTx(db, (tx) => {
						if (name === null) {
							stopWaiting(tx, ask, now, "The work this waited for no longer exists.");
							return;
						}
						tx.run("UPDATE work_asks SET mission_name=? WHERE id=? AND side='asked'", name, ask.id);
						settleStep(tx, ask, "shared", 1);
					});
					return true;
				}
				if (ask.shared < 2)
					yield* relay(ask.peer_scope, yield* decode(Relay, { action: "close", id: ask.id }));
				yield* writeTx(db, (tx) => {
					settleStep(tx, ask, "told", ask.revision);
					settleFollow(tx, ask.id, "answered", "late", now);
					settleStep(tx, ask, "shared", 2);
				});
				return true;
			}
			if (ask.shared < ask.revision) {
				yield* relay(
					ask.peer_scope,
					yield* decode(Relay, {
						action: "answer",
						id: ask.id,
						answer: spoken(ask),
						holds: ask.holds === null ? null : ask.holds === 1,
						final: ask.state === "ended",
						revision: ask.revision,
					}),
				);
				yield* writeTx(db, (tx) => settleStep(tx, ask, "shared", ask.revision));
				return true;
			}
			const work = yield* readTx(db, (tx) => workNow(tx, ask.mission_id));
			if (work && !isLive(work)) {
				yield* writeTx(db, (tx) =>
					recordAnswer(
						tx,
						ask,
						{
							answer: fits(
								work.state === "stopped"
									? `“${work.title}” was stopped before it answered.`
									: `“${work.title}” finished without answering. Its result: ${work.summary ?? work.outcome ?? "none"}`,
							),
							holds: null,
							final: true,
							revision: ask.revision + 1,
						},
						now,
					),
				);
				return true;
			}
			return work
				? yield* tell(
						project,
						db,
						ask,
						send,
						now,
						{ mission: ask.mission_id },
						questionText(ask, purpose),
						work.generation,
					)
				: false;
		});

	return {
		ops: new Set<string>(WORK_ASK_OPS),
		connect: (peers: Elsewhere, onChange: (scope: string) => void) => {
			elsewhere = peers;
			changed = onChange;
		},
		serve: (scope: string, args: unknown) =>
			decode(Relay, args).pipe(Effect.flatMap((request) => serve(scope, request))),
		tool: (
			db: SqliteConnection,
			grant: ProjectGrantClaims,
			op: string,
			args: unknown,
			id: string,
		): Effect.Effect<object, HostCallError> =>
			Effect.gen(function* () {
				yield* ctx.homeRead(db, grant, op, () => true);
				if (op === "work_find") return yield* find(grant, args);
				if (Schema.is(DeliveryAckArgs)(args)) {
					const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
					const result = yield* writeTx(
						db,
						(tx) => {
							admitPrincipal(tx, grant, op);
							return acknowledge(tx, {
								deliveryId: args.deliveryId,
								...(args.seatId !== undefined ? { seatId: args.seatId } : {}),
								acknowledgedBy: grant.threadId,
								nowMs: now,
							});
						},
						(error) => refuse(error.message),
					);
					changed(grant.projectId);
					return result;
				}
				return yield* Schema.is(Schema.Struct({ askId: Schema.String }))(args)
					? answer(db, grant, args)
					: ask(db, grant, args, id);
			}),
		condition: (db: SqliteConnection, grant: ProjectGrantClaims, terms: unknown, cause: string) =>
			Effect.gen(function* () {
				if (!Schema.is(Schema.Struct({ when: Schema.String }))(terms)) return terms;
				const [, missionId, question] = CONDITION.exec(terms.when) ?? [];
				if (!missionId || !question)
					return yield* refuse(
						'when takes "<missionId>: question", with missionId from work_find.',
					);
				const { scope, work } = yield* look(grant, missionId);
				const reserved = yield* readTx(db, (tx) =>
					tx.get("SELECT 1 FROM missions WHERE cause_key=?", cause),
				);
				if (!reserved && !isLive(work))
					return yield* refuse(
						`“${work.title}” already ended (${work.outcome ?? work.state}). Its result: ${work.summary ?? "none"} If that settles the condition, dispatch without when.`,
					);
				return { ...terms, when: { missionId, projectId: scope, question } };
			}),
		exchange: (project: string, now: number, send: Deliver) =>
			ctx.useDb(project, (db) =>
				Effect.gen(function* () {
					const rows = yield* readTx(db, (tx) =>
						ctx.boundHome(tx, project) ? dueAsks(tx, now) : [],
					);
					let moved = false;
					for (const row of rows) {
						const advanced = yield* follow(project, db, row, send, now).pipe(
							Effect.orElseSucceed(() => false),
						);
						if (advanced) moved = true;
						else yield* writeTx(db, (tx) => postponeAsk(tx, row, now));
					}
					if (moved) changed(project);
				}),
			),
	};
}

export type WorkAsks = ReturnType<typeof makeWorkAsks>;
