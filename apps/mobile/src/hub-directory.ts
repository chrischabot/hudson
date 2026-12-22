import {
	type HubDirectoryDevice,
	type HubDirectoryListing,
	threadsFromHubShells,
} from "@hudson/client/hub-directory";
import { makePlatformError, type PlatformError } from "@hudson/platform";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	decodeHubBinaryFrame,
	encodeHubBinaryFrame,
	HUB_SUBPROTOCOL,
	type HubBinaryFrame,
	type HubShellRecord,
} from "@hudson/protocol/hub";
import { isHubHelloRefusal, negotiateHubHello } from "@hudson/protocol/hub-hello";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

type ThreadSummary = HubDirectoryListing["threads"][number];

interface MobileHubDevice extends HubDirectoryDevice {
	readonly sign: (bytes: Uint8Array) => Effect.Effect<Uint8Array, PlatformError>;
}

export interface MobileHubDirectoryOptions {
	readonly origin: string;
	readonly device: MobileHubDevice;
	readonly ticket: () => Effect.Effect<string, PlatformError>;
	readonly webSocket?: (url: string, protocols: readonly string[]) => WebSocket;
}

type DirectoryFrame = Extract<
	HubBinaryFrame,
	{ readonly kind: "DIR_SNAPSHOT" | "DIR_CHANGES" | "DIR_PAGE_REPLY" }
>;

function hubUrl(origin: string, ticket: string): string {
	const url = new URL("/v1/hub", origin);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("t", ticket);
	return url.href;
}

function connectDirectorySocket(
	options: MobileHubDirectoryOptions,
	onReady: (send: (frame: HubBinaryFrame) => void) => void,
	onFrame: (frame: HubBinaryFrame) => void,
	onFail: (message: string) => void,
): Effect.Effect<WebSocket, PlatformError> {
	const open =
		options.webSocket ??
		((url: string, protocols: readonly string[]) => new WebSocket(url, [...protocols]));
	return Effect.map(options.ticket(), (ticket) => {
		const socket = open(hubUrl(options.origin, ticket), [HUB_SUBPROTOCOL]);
		socket.binaryType = "arraybuffer";
		const send = (frame: HubBinaryFrame) => {
			if (socket.readyState === WebSocket.OPEN) socket.send(encodeHubBinaryFrame(frame));
		};
		let greeted = false;
		socket.onclose = (event) => onFail(`The hub closed the directory socket (${event.code}).`);
		socket.onerror = () => onFail("The hub directory socket failed.");
		socket.onmessage = (event) => {
			if (typeof event.data === "string") return;
			let frame: HubBinaryFrame;
			try {
				frame = decodeHubBinaryFrame(new Uint8Array(event.data as ArrayBuffer), "toPeer");
			} catch {
				return onFail("The hub sent a malformed directory frame.");
			}
			if (!greeted) {
				if (frame.kind !== "HELLO") return onFail("The hub did not greet this phone.");
				greeted = true;
				const hello = negotiateHubHello(frame.header, options.device.account);
				if (isHubHelloRefusal(hello)) return onFail(`The hub refused: ${hello.reason}`);
				Effect.runFork(
					options.device
						.sign(
							canonicalBytes({
								domain: "hudson/hub-auth/v1",
								account: options.device.account,
								principal: options.device.principalId,
								nonce: hello.nonce,
							}),
						)
						.pipe(
							Effect.match({
								onFailure: (error) => onFail(error.message),
								onSuccess: (signature) => send({ kind: "AUTH", signature }),
							}),
						),
				);
				return;
			}
			if (frame.kind === "READY") {
				onReady(send);
				return;
			}
			onFrame(frame);
		};
		return socket;
	});
}

function closeDirectorySocket(socket: WebSocket): void {
	socket.onclose = null;
	socket.onerror = null;
	socket.onmessage = null;
	try {
		socket.close(1000);
	} catch {}
}

function directoryFrames(
	options: MobileHubDirectoryOptions,
	since: number | undefined,
): Stream.Stream<DirectoryFrame, PlatformError> {
	return Stream.callback<DirectoryFrame, PlatformError>((queue) =>
		Effect.acquireRelease(
			connectDirectorySocket(
				options,
				(send) => send({ kind: "DIR_SUB", header: since !== undefined ? { since } : {} }),
				(frame) => {
					if (
						frame.kind === "DIR_SNAPSHOT" ||
						frame.kind === "DIR_CHANGES" ||
						frame.kind === "DIR_PAGE_REPLY"
					) {
						Queue.offerUnsafe(queue, frame);
					}
				},
				(message) =>
					Queue.failCauseUnsafe(
						queue,
						Cause.fail(makePlatformError("unavailable", message, { channel: "hub" })),
					),
			),
			(socket) => Effect.sync(() => closeDirectorySocket(socket)),
		),
	);
}

const shellCacheKey = (shell: HubShellRecord) =>
	`${shell.host}:${shell.thread}:${shell.rev}:${shell.epoch}:${shell.keyEpoch}`;

function decryptShellsIncremental(
	device: HubDirectoryDevice,
	shells: readonly HubShellRecord[],
	cache: Map<string, { readonly cacheKey: string; readonly thread: ThreadSummary }>,
): Effect.Effect<HubDirectoryListing> {
	return Effect.gen(function* () {
		const threads: ThreadSummary[] = [];
		const unreadable: string[] = [];
		const moved: { threadId: string; movedTo: string }[] = [];
		const pending: HubShellRecord[] = [];
		for (const shell of shells) {
			if (shell.movedTo !== undefined) {
				cache.delete(shell.thread);
				if (shell.movedTo.length > 0)
					moved.push({ threadId: shell.thread, movedTo: shell.movedTo });
				continue;
			}
			if (shell.sealed.byteLength === 0) {
				cache.delete(shell.thread);
				continue;
			}
			const key = shellCacheKey(shell);
			const hit = cache.get(shell.thread);
			if (hit && hit.cacheKey === key) {
				threads.push(hit.thread);
			} else {
				pending.push(shell);
			}
		}
		if (pending.length > 0) {
			const decoded = yield* threadsFromHubShells(device, pending);
			const pendingById = new Map(pending.map((shell) => [shell.thread, shell]));
			for (const thread of decoded.threads) {
				const threadId = typeof thread.id === "string" ? thread.id : undefined;
				const shell = threadId !== undefined ? pendingById.get(threadId) : undefined;
				if (shell && threadId !== undefined) {
					cache.set(threadId, { cacheKey: shellCacheKey(shell), thread });
				}
				threads.push(thread);
			}
			unreadable.push(...decoded.unreadable);
			moved.push(...decoded.moved);
		}
		threads.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
		return { threads, unreadable, moved };
	});
}

export function fetchHubDirectoryPage(
	options: MobileHubDirectoryOptions,
	params: {
		readonly host: string;
		readonly before: number;
		readonly thread: string;
		readonly limit?: number;
	},
): Effect.Effect<HubDirectoryListing & { readonly remaining: number }, PlatformError> {
	return Effect.scoped(
		Effect.gen(function* () {
			const replyDeferred = yield* Deferred.make<
				Extract<HubBinaryFrame, { readonly kind: "DIR_PAGE_REPLY" }>,
				PlatformError
			>();
			yield* Effect.acquireRelease(
				connectDirectorySocket(
					options,
					(send) =>
						send({
							kind: "DIR_PAGE",
							host: params.host,
							before: params.before,
							thread: params.thread,
							limit: Math.max(1, Math.min(50, params.limit ?? 50)),
						}),
					(frame) => {
						if (frame.kind === "DIR_PAGE_REPLY") {
							Deferred.doneUnsafe(replyDeferred, Exit.succeed(frame));
						}
					},
					(message) => {
						Deferred.failSync(replyDeferred, () =>
							makePlatformError("unavailable", message, { channel: "hub" }),
						).pipe(Effect.runFork);
					},
				),
				(socket) => Effect.sync(() => closeDirectorySocket(socket)),
			);
			const reply = yield* Deferred.await(replyDeferred);
			const listing = yield* threadsFromHubShells(options.device, reply.shells);
			return { ...listing, remaining: reply.remaining };
		}),
	);
}

export function watchHubDirectory(
	options: MobileHubDirectoryOptions,
): Stream.Stream<HubDirectoryListing, PlatformError> {
	const shells = new Map<string, HubShellRecord>();
	const decryptedCache = new Map<
		string,
		{ readonly cacheKey: string; readonly thread: ThreadSummary }
	>();
	let dirRev: number | undefined;
	const apply = (frame: DirectoryFrame) => {
		if (frame.kind === "DIR_SNAPSHOT") {
			shells.clear();
			decryptedCache.clear();
			const rev = frame.header.dirRev;
			dirRev = typeof rev === "number" ? rev : undefined;
		} else if (frame.kind === "DIR_CHANGES") {
			dirRev = frame.dirRev;
		}
		for (const shell of frame.shells) {
			if (shell.sealed.byteLength === 0 || shell.movedTo === "") {
				shells.delete(shell.thread);
				decryptedCache.delete(shell.thread);
			} else {
				shells.set(shell.thread, shell);
			}
		}
		return decryptShellsIncremental(options.device, [...shells.values()], decryptedCache);
	};
	return Stream.suspend(() => directoryFrames(options, dirRev)).pipe(
		Stream.mapEffect(apply),
		Stream.retry(Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("30 seconds")])),
	);
}
