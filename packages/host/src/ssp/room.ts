import { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HostCallError } from "../errors.ts";
import { answerInlineDecision } from "../inline-decisions.ts";
import {
	contracted,
	ownerOnly,
	type SspDeps,
	type SspHandler,
	type SspHandlers,
} from "./context.ts";
import { decodeSspParams } from "./settings.ts";

const ROOM_SURFACES = ["desktop", "web", "mobile"] as const;

const verifyExternalRoomOrigin = (
	deps: SspDeps,
	seat: { readonly thread: string; readonly scope: string },
	parsed: URL,
) =>
	Effect.gen(function* () {
		if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port) {
			return false;
		}
		const port = Number(parsed.port);
		if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
		const originsDbPath = join(deps.layout.home, "owner-room-origins.sqlite");
		if (!existsSync(originsDbPath)) return false;
		const threadRow = yield* deps.store
			.read((tx) =>
				tx.get<{ account_id: string | null; placement_epoch: number }>(
					"SELECT account_id, placement_epoch FROM threads WHERE thread_id=?",
					seat.thread,
				),
			)
			.pipe(Effect.orElseSucceed(() => undefined));
		if (!threadRow) return false;
		const accountId = threadRow.account_id ?? deps.identity.principalId;
		const bindResult = yield* deps.missionHome
			.apply({
				projectId: seat.scope,
				op: "room_bind",
				owner: true,
				requestId: deps.identityFactory?.uuidv7Sync() ?? randomUUID(),
				args: {
					thread: seat.thread,
					host: deps.identity.hostId,
					epoch: threadRow.placement_epoch,
				},
			})
			.pipe(Effect.option);
		const seatRecord =
			bindResult._tag === "Some" && bindResult.value.status === "applied"
				? bindResult.value.result
				: null;
		const matched = yield* Effect.try({
			try: () => {
				const db = new Database(originsDbPath, { readonly: true });
				try {
					for (const surface of ROOM_SURFACES) {
						const id = createHash("sha256")
							.update(
								JSON.stringify([
									deps.identity.hostId,
									deps.identity.principalId,
									accountId,
									seat.thread,
									surface,
								]),
							)
							.digest("hex");
						const row = db
							.query<{ port: number; secret: string }, [string, number]>(
								"SELECT port, secret FROM room_origins WHERE id=? AND port=?",
							)
							.get(id, port);
						if (row) return { id, secret: row.secret };
					}
					return undefined;
				} finally {
					db.close();
				}
			},
			catch: () => undefined,
		}).pipe(Effect.orElseSucceed(() => undefined));
		if (!matched) return false;
		const authContext = JSON.stringify([
			"room-header-v1",
			matched.id,
			port,
			seatRecord,
			threadRow.placement_epoch,
		]);
		const nonce = randomBytes(32).toString("hex");
		const nowMs = yield* Clock.currentTimeMillis;
		const body = `${nowMs + 10_000}.${randomBytes(16).toString("hex")}`;
		const ticket = `${body}.${createHmac("sha256", matched.secret)
			.update(JSON.stringify(["bootstrap", authContext + nonce, body]))
			.digest("hex")}`;
		const expectedReceipt = createHmac("sha256", matched.secret)
			.update(`issued:${nonce}`)
			.digest("hex");
		return yield* Effect.tryPromise({
			try: async () => {
				const response = await fetch(`${parsed.origin}/room/bootstrap`, {
					method: "POST",
					headers: {
						authorization: ticket,
						"x-room-link": nonce,
					},
					redirect: "error",
					signal: AbortSignal.timeout(2500),
				});
				if (!response.ok) {
					await response.body?.cancel().catch(() => undefined);
					return false;
				}
				const payload = (await response.json().catch(() => null)) as {
					readonly receipt?: unknown;
				} | null;
				const receipt = payload?.receipt;
				if (typeof receipt !== "string" || receipt.length !== expectedReceipt.length) return false;
				return timingSafeEqual(Buffer.from(receipt), Buffer.from(expectedReceipt));
			},
			catch: () => false,
		}).pipe(Effect.catch(() => Effect.succeed(false)));
	});

export const makeRoomHandlers = (deps: SspDeps): SspHandlers => {
	const { dispatchSspCall, inboxPeers, options, roomSeats } = deps;
	const openRoom: SspHandler = ownerOnly(({ req, params }) =>
		Effect.gen(function* () {
			const seats = [...(yield* roomSeats()), ...inboxPeers.seats()];
			if (req.method === "room.directory")
				return { seats: seats.filter((s) => !params.account || s.account === params.account) };
			const seat = seats.find(
				(s) =>
					s.scope === params.scope ||
					s.thread === params.scope ||
					(params.scope === "chief" && s.scope.startsWith("acct_")),
			);
			const rooms = options.rooms;
			const surface =
				params.surface === "mobile" || params.surface === "desktop" ? params.surface : "web";
			if (!seat && rooms && /^thr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(String(params.scope))) {
				const thread = yield* deps.store
					.read((tx) =>
						tx.get<{ placement_state: string; placement_epoch: number }>(
							"SELECT placement_state, placement_epoch FROM threads WHERE thread_id=? AND lifecycle NOT IN ('erasing','deleted')",
							String(params.scope),
						),
					)
					.pipe(Effect.orElseSucceed(() => undefined));
				const elsewhere =
					thread?.placement_state !== "here" && inboxPeers.holds(String(params.scope));
				if (thread?.placement_state !== "here" && !elsewhere)
					return yield* new HostCallError({
						code: "unknown_thread",
						message: "This thread is not on this computer.",
					});
				return {
					url: yield* Effect.tryPromise({
						try: () =>
							rooms.open(
								String(params.scope),
								`thread:${thread?.placement_epoch ?? "elsewhere"}`,
								surface,
								params.rebind === true,
							),
						catch: (error) =>
							new HostCallError({
								code: "unavailable",
								message: error instanceof Error ? error.message : "Room open failed.",
							}),
					}),
				};
			}
			if (!seat || !rooms)
				return yield* new HostCallError({
					code: "unavailable",
					message: "This executive room is unavailable.",
				});
			const url = yield* Effect.tryPromise({
				try: () =>
					rooms.open(seat.thread, seat.binding, surface, params.rebind === true, seat.scope),
				catch: (error) =>
					new HostCallError({
						code: "unavailable",
						message: error instanceof Error ? error.message : "Room open failed.",
					}),
			});
			return {
				url: url.replace(
					`/t/${seat.thread}`,
					seat.scope.startsWith("acct_") ? "/chief" : `/p/${seat.scope}`,
				),
			};
		}),
	);
	const verifyOrigin: SspHandler = ownerOnly(({ params }) =>
		Effect.gen(function* () {
			const decoded = yield* decodeSspParams("room.verifyOrigin", params);
			const scope = String(decoded.scope);
			const rawOrigin = String(decoded.origin);
			const parsed = URL.canParse(rawOrigin) ? new URL(rawOrigin) : undefined;
			if (
				!parsed ||
				parsed.origin !== rawOrigin ||
				(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
				parsed.username ||
				parsed.password
			) {
				return { valid: false };
			}
			const seats = yield* roomSeats();
			const matchedSeats = seats.filter((s) =>
				scope === "chief" || scope === "today"
					? s.scope.startsWith("acct_")
					: s.scope === scope || s.thread === scope,
			);
			const ordinary = /^thr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(scope) ? [{ thread: scope }] : [];
			if (matchedSeats.length === 0 && (!options.rooms || ordinary.length === 0))
				return { valid: false };
			if (options.rooms) {
				const hasOrigin = options.rooms.hasOrigin;
				if (!hasOrigin) return { valid: false };
				for (const seat of matchedSeats.length > 0 ? matchedSeats : ordinary) {
					const valid = yield* Effect.tryPromise({
						try: () => hasOrigin(seat.thread, parsed.origin),
						catch: () => false,
					}).pipe(Effect.catch(() => Effect.succeed(false)));
					if (valid) return { valid: true };
				}
				return { valid: false };
			}
			for (const seat of matchedSeats) {
				const valid = yield* verifyExternalRoomOrigin(deps, seat, parsed);
				if (valid) return { valid: true };
			}
			return { valid: false };
		}),
	);
	return {
		"room.directory": openRoom,
		"room.open": openRoom,
		"room.verifyOrigin": verifyOrigin,
		"room.answer": contracted(({ req, reqId }) =>
			answerInlineDecision(dispatchSspCall, req, reqId),
		),
	};
};
