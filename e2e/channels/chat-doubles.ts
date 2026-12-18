interface ChatCall {
	readonly verb: "send" | "edit" | "read";
	readonly text: string;
}

type Match = (call: ChatCall) => boolean;
type Answer = (call: ChatCall) => Response | undefined;

export function chatFaults() {
	const calls: ChatCall[] = [];
	const held: (() => void)[] = [];
	let hold: Match | undefined;
	let refuse: Answer | undefined;
	let lose: Answer | undefined;
	const release = () => {
		for (const resolve of held.splice(0)) resolve();
	};
	return {
		calls,
		release,
		refused(call: ChatCall) {
			calls.push(call);
			return refuse?.(call);
		},
		async landed(call: ChatCall, reply: Response) {
			if (hold?.(call)) {
				hold = undefined;
				await new Promise<void>((resolve) => held.push(resolve));
			}
			const lost = lose?.(call);
			if (lost) lose = undefined;
			return lost ?? reply;
		},
		holdNext(match: Match) {
			hold = match;
		},
		refuse(answer: Answer | undefined) {
			refuse = answer;
		},
		loseNext(answer: Answer) {
			lose = answer;
		},
	};
}

const DISCORD_EPOCH = 1_420_070_400_000n;

export function startDiscordDouble() {
	const faults = chatFaults();
	const messages = new Map<string, { text: string; at: number }>();
	let sequence = 0n;
	const view = (id: string, channel: string) => ({
		id,
		channel_id: channel,
		content: messages.get(id)?.text ?? "",
		timestamp: new Date(messages.get(id)?.at ?? 0).toISOString(),
		author: { id: "4100000000000001", bot: true, username: "Hudson" },
	});
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			const [, channel, edited] =
				/^\/api\/v10\/channels\/(\d+)\/messages(?:\/(\d+))?$/u.exec(path) ?? [];
			if (!channel) return Response.json({ message: "404: Not Found", code: 0 }, { status: 404 });
			if (request.method === "GET") {
				const refusal = faults.refused({ verb: "read", text: "" });
				return (
					refusal ?? Response.json([...messages.keys()].reverse().map((id) => view(id, channel)))
				);
			}
			const text = String(((await request.json()) as { content?: unknown }).content ?? "");
			const call = { verb: edited ? "edit" : "send", text } as const;
			const refusal = faults.refused(call);
			if (refusal) return refusal;
			if (edited && !messages.has(edited))
				return Response.json({ message: "Unknown Message", code: 10008 }, { status: 404 });
			const id = edited ?? String(((BigInt(Date.now()) - DISCORD_EPOCH) << 22n) + sequence++);
			messages.set(id, { text, at: messages.get(id)?.at ?? Date.now() });
			return faults.landed(call, Response.json(view(id, channel)));
		},
	});
	return {
		...faults,
		apiBaseUrl: `http://127.0.0.1:${server.port}/api/v10`,
		messages,
		stop() {
			faults.release();
			server.stop(true);
		},
	};
}
