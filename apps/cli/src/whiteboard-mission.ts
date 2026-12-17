import { createInterface } from "node:readline";
import { runWhiteboardMission } from "@hudson/host/whiteboard-mission";
import * as Effect from "effect/Effect";

export async function serveWhiteboardMission(signal: AbortSignal) {
	const input = createInterface({ input: process.stdin, terminal: false });
	const reader = input[Symbol.asyncIterator]();
	const gone = new AbortController();
	input.on("close", () => gone.abort());
	const next = Effect.tryPromise<unknown, Error>({
		try: async () => {
			const line = await reader.next();
			if (line.done || line.value.length > 32768) throw new Error();
			return JSON.parse(line.value);
		},
		catch: () => new Error("Invalid investigation message."),
	});
	const send = (packet: unknown) => process.stdout.write(`${JSON.stringify(packet)}\n`);
	try {
		const result = await Effect.runPromise(
			Effect.flatMap(next, (start) =>
				runWhiteboardMission(start, (message) => {
					send(message);
					return next;
				}),
			),
			{ signal: AbortSignal.any([signal, gone.signal, AbortSignal.timeout(95000)]) },
		);
		send(result);
		return 0;
	} catch (error) {
		if (!gone.signal.aborted && !signal.aborted)
			process.stderr.write(
				`${error instanceof Error && /^Investigation refused at [a-z_]+\.$/u.test(error.message) ? error.message : "Hudson could not complete this investigation."}\n`,
			);
		return 1;
	} finally {
		input.close();
		process.stdin.pause();
	}
}
