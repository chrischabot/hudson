import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodePresence = Schema.decodeUnknownOption(
	Schema.Struct({ typing: Schema.Boolean, surface: Schema.String }),
);

type Call = (
	method: string,
	params: Record<string, unknown>,
	requestId?: string,
) => Promise<Record<string, unknown>>;

export const roomPresence =
	(deps: {
		readonly json: (value: unknown, status?: number) => Response;
		readonly call: Call;
		readonly roomOp: Call;
		readonly seat: unknown;
		readonly threadId: string;
	}) =>
	async (req: Request) => {
		const body = decodePresence(await req.json().catch(() => null));
		if (Option.isNone(body)) return deps.json({}, 400);
		if (body.value.typing)
			await deps
				.call("thread.prepare", { threadId: deps.threadId }, crypto.randomUUID())
				.catch(() => undefined);
		if (!deps.seat) return deps.json({});
		const reported = await deps.roomOp("room_presence", { roomSeat: deps.seat, ...body.value });
		return deps.json(reported.result);
	};
