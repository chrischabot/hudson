import { chmodSync, existsSync, lstatSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { MISSION_PEER_MAX_BYTES } from "@hudson/protocol/executive";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

type Frame =
	| { readonly t: "req"; readonly id: number; readonly body: string }
	| { readonly t: "res"; readonly id: number; readonly status: number; readonly body: string };

const lines = async function* (stream: ReadableStream<Uint8Array>) {
	const decoder = new TextDecoder();
	const reader = stream.getReader();
	let buffered = "";
	for (;;) {
		const next = await reader.read();
		if (next.done) return;
		buffered += decoder.decode(next.value, { stream: true });
		if (buffered.length > MISSION_PEER_MAX_BYTES * 4) return;
		for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
			yield buffered.slice(0, end);
			buffered = buffered.slice(end + 1);
		}
	}
};

export const relayMissionLink = (input: {
	readonly readable: ReadableStream<Uint8Array>;
	readonly write: (line: string) => void;
	readonly listen: string;
	readonly forward: string;
}): Effect.Effect<void, Error, Scope.Scope> =>
	Effect.gen(function* () {
		const pending = new Map<number, (res: { status: number; body: string }) => void>();
		let nextId = 1;
		const send = (frame: Frame) => {
			try {
				input.write(`${JSON.stringify(frame)}\n`);
			} catch {
				if (frame.t !== "req") return;
				pending.get(frame.id)?.({ status: 503, body: "" });
				pending.delete(frame.id);
			}
		};
		yield* Effect.acquireRelease(
			Effect.try(() => {
				ensurePrivateDirectorySync(dirname(input.listen), { recursive: true });
				if (existsSync(input.listen)) {
					if (!lstatSync(input.listen).isSocket())
						throw new Error(`${input.listen} is not a socket`);
					unlinkSync(input.listen);
				}
				const server = Bun.serve({
					unix: input.listen,
					maxRequestBodySize: MISSION_PEER_MAX_BYTES,
					async fetch(req) {
						if (req.method !== "POST" || new URL(req.url).pathname !== "/mission")
							return new Response(null, { status: 404 });
						const id = nextId++;
						const body = await req.text();
						const reply = new Promise<{ status: number; body: string }>((resolve) =>
							pending.set(id, resolve),
						);
						send({ t: "req", id, body });
						const res = await reply;
						return new Response(res.body, {
							status: res.status,
							headers: { "Content-Type": "application/json" },
						});
					},
				});
				chmodSync(input.listen, 0o600);
				return { server, inode: statSync(input.listen).ino };
			}),
			({ server, inode }) =>
				Effect.promise(async () => {
					for (const resolve of pending.values()) resolve({ status: 503, body: "" });
					pending.clear();
					await server.stop(true);
					try {
						if (lstatSync(input.listen).ino === inode) unlinkSync(input.listen);
					} catch {}
				}),
		);
		yield* Effect.promise(async () => {
			for await (const line of lines(input.readable)) {
				let frame: Frame;
				try {
					frame = JSON.parse(line) as Frame;
				} catch {
					return;
				}
				if (frame.t === "res") {
					pending.get(frame.id)?.({ status: frame.status, body: frame.body });
					pending.delete(frame.id);
					continue;
				}
				const id = frame.id;
				void fetch("http://localhost/mission", {
					unix: input.forward,
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: frame.body,
					signal: AbortSignal.timeout(15_000),
				})
					.then(async (res) => send({ t: "res", id, status: res.status, body: await res.text() }))
					.catch(() => send({ t: "res", id, status: 503, body: "" }));
			}
		});
	});
