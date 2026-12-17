import { TransportError } from "@hudson/client/errors";
import * as Schema from "effect/Schema";

type Call = (
	method: string,
	params: Record<string, unknown>,
	requestId?: string,
) => Promise<Record<string, unknown>>;
type Child = { url: string; issueLink?: () => string; close: () => void };

const TEMPORARY = new Set(["unavailable", "busy", "overloaded", "shutting_down"]);
// invariant(G-1): a refusal that can pass by itself is never remembered under its request id, or trying again could only repeat it.
export const isFinalRefusal = (error: unknown): error is TransportError =>
	error instanceof TransportError && !error.retryable && !TEMPORARY.has(error.code);

const THREAD_ID = /^thr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const PROJECT_ID = /^proj_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const decodeTarget = Schema.decodeUnknownOption(
	Schema.Struct({
		thread: Schema.Struct({
			account_id: Schema.NullOr(Schema.String),
			placement_state: Schema.String,
		}),
	}),
);

const decodeSeats = Schema.decodeUnknownOption(
	Schema.Struct({
		seats: Schema.Array(
			Schema.Struct({
				thread: Schema.String,
				scope: Schema.String,
				account: Schema.NullOr(Schema.String),
			}),
		),
	}),
);

export function roomHops(deps: {
	readonly call: Call;
	readonly surface: string;
	readonly accountId: string;
	readonly thread: { readonly thread_id: string; readonly account_id: string | null };
	readonly serve: (threadId: string) => Promise<Child>;
	readonly json: (value: unknown, status?: number) => Response;
}) {
	const children = new Map<string, Promise<Child>>();
	// invariant(mission-control-15): each room link opens once. A room served elsewhere gives one link per request, so it is asked again every time instead of being remembered.
	const child = async (threadId: string): Promise<string> => {
		const cached = children.get(threadId);
		if (cached) {
			const room = await cached;
			return room.issueLink ? room.issueLink() : child(threadId);
		}
		const started = deps.serve(threadId);
		children.set(threadId, started);
		started.then(
			(room) => room.issueLink || children.delete(threadId),
			() => children.delete(threadId),
		);
		return (await started).url;
	};
	const open = async (scope: string, threadId: string, path?: string) => {
		try {
			return await deps.call("room.open", { scope, surface: deps.surface });
		} catch (error) {
			if (!(error instanceof TransportError) || error.code !== "unavailable") throw error;
		}
		const url = await child(threadId);
		return { url: path ? url.replace(`/t/${threadId}`, path) : url };
	};
	const absent = (error: unknown) => {
		if (isFinalRefusal(error)) return null;
		throw error;
	};
	const seatsHere = async () => {
		const decoded = decodeSeats(await deps.call("room.directory", {}).catch(absent));
		return decoded._tag === "Some" ? decoded.value.seats : [];
	};
	// invariant(mission-control-15): a worker's conversation is filed under its project, so its account is the one that project belongs to. A conversation outside every account is the owner's own and opens from any room.
	const sameAccount = async (theirs: string | null) => {
		const mine = deps.thread.account_id;
		if (theirs === null || mine === null || theirs === mine) return true;
		if (!PROJECT_ID.test(theirs) && !PROJECT_ID.test(mine)) return false;
		const seats = await seatsHere();
		const accountOf = (id: string) =>
			PROJECT_ID.test(id) ? seats.find((seat) => seat.scope === id)?.account : id;
		return accountOf(theirs) !== undefined && accountOf(theirs) === accountOf(mine);
	};
	const seatRoom = async (
		picks: (seat: { readonly scope: string; readonly account: string | null }) => boolean,
		scope: string,
		path: string,
		missing: string,
	) => {
		const seats = (await seatsHere()).filter(picks);
		const seat = seats.find((s) => s.account === deps.accountId) ?? seats[0];
		if (!seat) return deps.json({ error: missing }, 404);
		try {
			return deps.json(await open(scope, seat.thread, path));
		} catch {
			return deps.json({ error: "This room could not be opened." }, 503);
		}
	};
	const chief = () =>
		seatRoom(
			(s) => s.scope.startsWith("acct_"),
			"chief",
			"/chief",
			"This account has no Chief room yet.",
		);
	// invariant(mission-control-15): a room that cannot be reached right now is told apart from one that does not exist, because only the first is worth waiting for.
	const thread = (req: Request) =>
		find(req).catch(() => deps.json({ error: "This room could not be opened." }, 503));
	const find = async (req: Request) => {
		const body = (await req.json().catch(() => null)) as { thread?: unknown } | null;
		const id = typeof body?.thread === "string" ? body.thread : "";
		if (id === "chief") return chief();
		if (PROJECT_ID.test(id))
			return seatRoom((s) => s.scope === id, id, `/p/${id}`, "This project has no room here.");
		if (!THREAD_ID.test(id) || id === deps.thread.thread_id) return deps.json({}, 400);
		const target = decodeTarget(await deps.call("thread.get", { threadId: id }).catch(absent));
		if (target._tag === "None" || !(await sameAccount(target.value.thread.account_id)))
			return deps.json({ error: "This thread is not available here." }, 404);
		if (target.value.thread.placement_state !== "here")
			return deps.json({ error: "This thread is not on this computer." }, 409);
		try {
			return deps.json(await open(id, id));
		} catch {
			return deps.json({ error: "This thread could not be opened." }, 503);
		}
	};
	const close = () => {
		for (const started of children.values())
			void started.then(
				(room) => room.close(),
				() => {},
			);
		children.clear();
	};
	return { open, thread, close };
}
