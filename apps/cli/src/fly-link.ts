import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLI_SELF, GUEST_PARENT_FILE } from "@hudson/host/environments";
import {
	FLY_GUEST_LINK_COMMANDS,
	FLY_GUEST_LINK_PATH,
	flyGuestLinkKey,
	flyGuestLinkPrologue,
} from "@hudson/host/fly-guest-link";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import { resolveHostLayout } from "@hudson/host/layout";
import {
	base64UrlDecode,
	constantTimeEqual,
	x25519PublicKeyFromPrivate,
} from "@hudson/protocol/crypto";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import {
	acceptNoiseResponder,
	createNoiseInitiator,
	NOISE_MAX_PLAINTEXT_BYTES,
	type NoiseTransportSession,
} from "@hudson/protocol/noise";
import * as Effect from "effect/Effect";
import { readFlagValue, type VerbContext, writeErrLine } from "./verbs/support.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const allowed = (argv: unknown): argv is readonly string[] =>
	Array.isArray(argv) &&
	FLY_GUEST_LINK_COMMANDS.some(
		(command) => command.length === argv.length && command.every((part, i) => part === argv[i]),
	);

const sealAll = (
	session: NoiseTransportSession,
	chunk: Uint8Array,
	send: (r: Uint8Array<ArrayBuffer>) => void,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			for (let at = 0; at < chunk.byteLength; at += NOISE_MAX_PLAINTEXT_BYTES)
				send(yield* session.seal(chunk.subarray(at, at + NOISE_MAX_PLAINTEXT_BYTES)));
		}),
	);

const bytesOf = (message: string | Buffer | ArrayBuffer | Uint8Array) =>
	typeof message === "string" ? encoder.encode(message) : new Uint8Array(message);

export const flyAttach = async (context: VerbContext): Promise<number> => {
	const split = context.args.indexOf("--");
	const head = split >= 0 ? context.args.slice(0, split) : context.args;
	const command = split >= 0 ? context.args.slice(split + 1) : [];
	const home = readFlagValue(head, "--home");
	const guest = readFlagValue(head, "--guest");
	const machine = readFlagValue(head, "--machine");
	const edge = URL.parse(readFlagValue(head, "--edge") ?? "");
	if (!home || !guest || !machine || edge === null || !allowed(command)) {
		writeErrLine(
			context.io,
			"Usage: hudson sandbox fly-attach --home DIR --guest CONTAINER --machine MACHINE --edge URL -- hudson <proxy|guest-link>",
		);
		return processExitCodes.usage;
	}
	const identity = await Effect.runPromise(loadOrCreateHostIdentity(resolveHostLayout(home)));
	const link = flyGuestLinkKey(identity.x25519PrivateKey, guest);
	link.privateKey.fill(0);
	const pending = await Effect.runPromise(
		createNoiseInitiator({
			staticKey: { privateKey: identity.x25519PrivateKey, publicKey: identity.x25519PublicKey },
			responderStaticPublicKey: link.publicKey,
			prologue: flyGuestLinkPrologue(identity.hostId, guest),
			payload: encoder.encode(JSON.stringify({ argv: command })),
		}),
	);
	edge.protocol = edge.protocol === "https:" ? "wss:" : "ws:";
	edge.pathname = FLY_GUEST_LINK_PATH;
	// workaround(https://bun.sh/docs/runtime/http/websockets#connect-to-a-websocket-server): the DOM constructor type omits Bun's headers option, which Fly needs to pin the machine.
	const ws: WebSocket = Reflect.construct(WebSocket, [
		edge,
		{ headers: { "fly-force-instance-id": machine } },
	]);
	ws.binaryType = "arraybuffer";
	let session: NoiseTransportSession | undefined;
	let inbound = Promise.resolve();
	const linked = Promise.withResolvers<NoiseTransportSession>();
	const closed = new Promise<void>((resolve) => {
		ws.onclose = (event) => {
			linked.reject(
				new Error(
					`The guest closed the link before it answered (${event.code}${event.reason ? ` ${event.reason}` : ""})`,
				),
			);
			resolve();
		};
	});
	ws.onopen = () => ws.send(pending.message1);
	ws.onmessage = (event: MessageEvent<ArrayBuffer>) => {
		const record = new Uint8Array(event.data);
		inbound = inbound
			.then(async () => {
				if (session === undefined) {
					session = (await Effect.runPromise(pending.finish(record))).session;
					linked.resolve(session);
					return;
				}
				context.io.stdout(await Effect.runPromise(session.open(record)));
			})
			.catch((error) => ws.close(1011, String(error).slice(0, 120)));
	};
	try {
		const active = await linked.promise;
		const stdin = context.io.stdin;
		if (stdin instanceof ReadableStream)
			for await (const chunk of stdin) await sealAll(active, chunk, (r) => ws.send(r));
		else if (stdin.length > 0) await sealAll(active, bytesOf(stdin), (r) => ws.send(r));
		ws.close(1000);
	} catch (error) {
		pending.discard();
		writeErrLine(context.io, `The Fly guest link failed: ${(error as Error).message}`);
		ws.close();
		return processExitCodes.serviceUnavailable;
	}
	await closed;
	await inbound;
	return processExitCodes.clean;
};

interface LinkSocket {
	session?: NoiseTransportSession;
	child?: Bun.Subprocess<"pipe", "pipe", "inherit">;
	inbound: Promise<void>;
}

export const serveFlyGuestLink = (
	home: string,
	env: Readonly<Record<string, string | undefined>>,
) => {
	const pin = JSON.parse(readFileSync(join(home, GUEST_PARENT_FILE), "utf8")) as {
		readonly parentHostId?: unknown;
		readonly containerHostId?: unknown;
		readonly parentNoiseKey?: unknown;
	};
	const port = Number(env.HUDSON_GUEST_LINK_PORT);
	if (
		typeof pin.parentHostId !== "string" ||
		typeof pin.containerHostId !== "string" ||
		typeof pin.parentNoiseKey !== "string" ||
		!env.HUDSON_GUEST_LINK_KEY ||
		!Number.isInteger(port)
	)
		return undefined;
	const parentKey = base64UrlDecode(pin.parentNoiseKey);
	const privateKey = base64UrlDecode(env.HUDSON_GUEST_LINK_KEY);
	const staticKey = { privateKey, publicKey: x25519PublicKeyFromPrivate(privateKey) };
	const prologue = flyGuestLinkPrologue(pin.parentHostId, pin.containerHostId);
	const answer = async (ws: Bun.ServerWebSocket<LinkSocket>, record: Uint8Array) => {
		const state = ws.data;
		if (state.session !== undefined) {
			state.child?.stdin.write(await Effect.runPromise(state.session.open(record)));
			await state.child?.stdin.flush();
			return;
		}
		const pending = await Effect.runPromise(
			acceptNoiseResponder({ staticKey, message1: record, prologue }),
		);
		const argv = (JSON.parse(decoder.decode(pending.payload)) as { readonly argv?: unknown }).argv;
		if (!constantTimeEqual(pending.remoteStaticPublicKey, parentKey) || !allowed(argv)) {
			pending.discard();
			ws.close(1008, "the link is not from this guest's parent");
			return;
		}
		const { message2, session } = await Effect.runPromise(pending.respond(new Uint8Array(0)));
		state.session = session;
		ws.send(message2);
		const child = Bun.spawn([...CLI_SELF, ...argv.slice(1)], {
			env: { ...process.env, HUDSON_HOME: home },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		});
		state.child = child;
		void (async () => {
			for await (const chunk of child.stdout) await sealAll(session, chunk, (r) => ws.send(r));
			await child.exited;
			ws.close(1000);
		})().catch((error) => ws.close(1011, String(error).slice(0, 120)));
	};
	return Bun.serve<LinkSocket>({
		hostname: "0.0.0.0",
		port,
		fetch: (request, server) =>
			new URL(request.url).pathname === FLY_GUEST_LINK_PATH &&
			server.upgrade(request, { data: { inbound: Promise.resolve() } })
				? undefined
				: new Response(null, { status: 404 }),
		websocket: {
			message: (ws, message) => {
				const record = bytesOf(message);
				ws.data.inbound = ws.data.inbound
					.then(() => answer(ws, record))
					.catch((error) => ws.close(1011, String(error).slice(0, 120)));
			},
			close: (ws) => {
				ws.data.session?.destroy();
				ws.data.child?.kill();
			},
		},
	});
};
