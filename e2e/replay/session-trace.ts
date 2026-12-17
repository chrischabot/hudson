import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonRuntime } from "@hudson/host";
import { canonicalJson } from "@hudson/protocol/canonical";
import { decodeEnvelope, type WireHeader } from "@hudson/protocol/codec";
import { base64UrlDecode, base64UrlEncode } from "@hudson/protocol/crypto";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import type { SecretHandleId } from "@hudson/protocol/ids";
import {
	isSspMethodName,
	SSP_PROTOCOL_MAJOR,
	SSP_PROTOCOL_MINOR,
	SspHeader,
	SspHello,
	SspHelloAck,
	sspMethodTable,
	sspSessionDefaults,
} from "@hudson/protocol/ssp";
import { IdentityFactoryLive, mintPrefixedId, mintUuidv7 } from "@hudson/shared/identity";
import { createRedactor, type RedactorService } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

export const TRACE_FORMAT = "hudson.ssp-trace/1";

export type SocketKind = "owner" | "daemon";

const TraceFrame = Schema.Struct({
	dir: Schema.Literals(["c2s", "s2c"]),
	atMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	header: Schema.Record(Schema.String, Schema.Unknown),
	body: Schema.optionalKey(Schema.String),
});
type TraceFrame = typeof TraceFrame.Type;

export const SessionTrace = Schema.Struct({
	format: Schema.Literal(TRACE_FORMAT),
	scenario: Schema.String,
	description: Schema.String,
	socket: Schema.Literals(["owner", "daemon"]),
	frames: Schema.Array(TraceFrame),
});
export type SessionTrace = typeof SessionTrace.Type;

export const decodeSessionTrace = Schema.decodeUnknownSync(SessionTrace);

const ID_PATTERN =
	/\b(thr|host|acct|p|prof|ses|cl|sh|int|mig|bnd|proj|st|dev|sbx|rm|pl|sub|tl|job|ev|dlv|sched|blob|msg)_[0-9A-Za-z]{20,40}\b/gu;
const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu;
const PLACEHOLDER_PATTERN = /<(id|uuid|epoch|opaque|auth|num|home)(?::([a-z]+))?(?::(\d+))?>/gu;
const VOLATILE_NUMBER_KEY =
	/(At|Ms|_at|_ms|Time|time|Seconds|Bytes|bytes|pid|Pid|uptime|count|Count|size|Size)$/u;
const EPOCH_KEYS = new Set(["epoch", "sspEpoch"]);
const OPAQUE_KEY =
	/(Thumbprint|thumbprint|PublicKey|publicKey|Pem|B64|Signature|signature|Nonce|nonce|Digest|digest|sha256|InstanceId|instanceId|^x$|^y$)/u;
const RUNTIME_STATS_KEYS = new Set(["store"]);
const AUTH_KEYS = new Set(["auth"]);

export class Bindings {
	readonly #toPlaceholder = new Map<string, string>();
	readonly #toConcrete = new Map<string, string>();
	readonly #counters = new Map<string, number>();
	readonly #home: string;
	readonly #auth: string;

	constructor(home: string, auth: string) {
		this.#home = home;
		this.#auth = auth;
	}

	#next(kind: string): number {
		const n = (this.#counters.get(kind) ?? 0) + 1;
		this.#counters.set(kind, n);
		return n;
	}

	#bind(concrete: string, placeholder: string, kind: string, n: number): void {
		this.#toPlaceholder.set(concrete, placeholder);
		this.#toConcrete.set(placeholder, concrete);
		this.#counters.set(kind, Math.max(this.#counters.get(kind) ?? 0, n));
	}

	#placeholderFor(concrete: string, kind: string, tag: string): string {
		const known = this.#toPlaceholder.get(concrete);
		if (known) return known;
		const n = this.#next(`${kind}:${tag}`);
		const placeholder = tag === "" ? `<${kind}:${n}>` : `<${kind}:${tag}:${n}>`;
		this.#bind(concrete, placeholder, `${kind}:${tag}`, n);
		return placeholder;
	}

	#normaliseString(text: string, key: string | undefined): string {
		if (key !== undefined && AUTH_KEYS.has(key)) return "<auth>";
		if (key !== undefined && EPOCH_KEYS.has(key)) return this.#placeholderFor(text, "epoch", "");
		if (key !== undefined && OPAQUE_KEY.test(key)) return this.#placeholderFor(text, "opaque", "");
		let out = text.split(this.#home).join("<home>");
		out = out.replace(ID_PATTERN, (match: string, prefix: string) =>
			this.#placeholderFor(match, "id", prefix),
		);
		out = out.replace(UUID_PATTERN, (match: string) => this.#placeholderFor(match, "uuid", ""));
		return out;
	}

	normalise(value: unknown, key?: string): unknown {
		if (key !== undefined && RUNTIME_STATS_KEYS.has(key)) return "<runtime-stats>";
		if (typeof value === "string") return this.#normaliseString(value, key);
		if (typeof value === "number") {
			return key !== undefined && VOLATILE_NUMBER_KEY.test(key) ? "<num>" : value;
		}
		if (Array.isArray(value)) return value.map((item) => this.normalise(item, key));
		if (value !== null && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(value)) out[k] = this.normalise(v, k);
			return out;
		}
		return value;
	}

	#mint(kind: string, tag: string): string {
		switch (kind) {
			case "id":
				return Effect.runSync(mintPrefixedId(`${tag}_`));
			case "uuid":
				return Effect.runSync(mintUuidv7);
			default:
				throw new Error(`Cannot mint a fresh value for placeholder kind ${kind}`);
		}
	}

	#bindString(text: string): string | number {
		if (text === "<auth>") return this.#auth;
		if (text === "<num>") return Date.now();
		return text
			.split("<home>")
			.join(this.#home)
			.replace(
				PLACEHOLDER_PATTERN,
				(placeholder: string, kind: string, tag: string | undefined, n: string | undefined) => {
					const known = this.#toConcrete.get(placeholder);
					if (known !== undefined) return known;
					const concrete = this.#mint(kind, tag ?? "");
					this.#bind(concrete, placeholder, `${kind}:${tag ?? ""}`, Number(n ?? 0));
					return concrete;
				},
			);
	}

	bind(value: unknown): unknown {
		if (typeof value === "string") return this.#bindString(value);
		if (Array.isArray(value)) return value.map((item) => this.bind(item));
		if (value !== null && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(value)) out[k] = this.bind(v);
			return out;
		}
		return value;
	}
}

class TraceSchemaError extends Error {
	override readonly name = "TraceSchemaError";
}

interface PendingCall {
	readonly method: string;
	readonly paramsValid: boolean;
}

export class FrameValidator {
	#clientFrames = 0;
	#serverFrames = 0;
	readonly #calls = new Map<number, PendingCall>();
	readonly #drift = new Set<string>();

	#valid(schema: Schema.Top, value: unknown): boolean {
		return Exit.isSuccess(
			Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown, never, never>)(value),
		);
	}

	#require(schema: Schema.Top, value: unknown, what: string): void {
		const result = Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown, never, never>)(
			value,
		);
		if (Exit.isFailure(result))
			throw new TraceSchemaError(`${what} failed schema validation: ${String(result.cause)}`);
	}

	drift(): readonly string[] {
		return [...this.#drift].sort();
	}

	client(header: Record<string, unknown>): void {
		this.#clientFrames += 1;
		if (this.#clientFrames === 1) {
			this.#require(SspHello, header, "client hello");
			return;
		}
		this.#require(SspHeader, header, `client frame ${String(header.t)}`);
		if (header.t !== "call") return;
		const method = String(header.method);
		this.#calls.set(Number(header.id), {
			method,
			paramsValid:
				isSspMethodName(method) && this.#valid(sspMethodTable[method].params, header.params ?? {}),
		});
	}

	server(header: Record<string, unknown>): void {
		this.#serverFrames += 1;
		if (this.#serverFrames === 1 && header.t === "hello.ack") {
			this.#require(SspHelloAck, header, "server hello.ack");
			return;
		}
		this.#require(SspHeader, header, `server frame ${String(header.t)}`);
		if (header.t !== "res") return;
		const call = this.#calls.get(Number(header.id));
		if (call === undefined || header.ok !== true) return;
		if (!isSspMethodName(call.method)) {
			this.#drift.add(`${call.method} served without an sspMethodTable contract`);
			return;
		}
		if (!call.paramsValid) this.#drift.add(`${call.method} accepted params outside its contract`);
		if (!this.#valid(sspMethodTable[call.method].result, header.result))
			this.#drift.add(`${call.method} result outside its contract`);
	}
}

interface Discovery {
	readonly daemonSock: string;
	readonly ownerSock: string;
	readonly token: string;
	readonly ownerToken: string;
}

export interface InProcessDaemon {
	readonly home: string;
	readonly discovery: Discovery;
	readonly sspMethods: readonly string[];
	readonly rpMethods: readonly string[];
	readonly socketPath: (kind: SocketKind) => string;
	readonly tokenFor: (kind: SocketKind) => string;
	readonly stop: () => Promise<void>;
}

export async function startInProcessDaemon(): Promise<InProcessDaemon> {
	const home = mkdtempSync(join(tmpdir(), "hh-replay-"));
	chmodSync(home, 0o700);
	const scope = Effect.runSync(Scope.make());
	const runtime = await Effect.runPromise(
		startDaemonRuntime({
			homePath: home,
			version: "1.0.0",
			autoSpawnRunners: false,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
		}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(scope)),
	);
	const discovery = JSON.parse(readFileSync(runtime.layout.daemonJson, "utf8")) as Discovery;
	return {
		home,
		discovery,
		sspMethods: runtime.sspMethods,
		rpMethods: runtime.rpMethods,
		socketPath: (kind) => (kind === "owner" ? discovery.ownerSock : discovery.daemonSock),
		tokenFor: (kind) => (kind === "owner" ? discovery.ownerToken : discovery.token),
		stop: async () => {
			await Effect.runPromise(Scope.close(scope, Exit.void));
			rmSync(home, { recursive: true, force: true });
		},
	};
}

export async function registerSecrets(
	redactor: RedactorService,
	values: readonly string[],
): Promise<void> {
	for (const value of values) {
		const handle = Effect.runSync(mintPrefixedId("sh_")) as SecretHandleId;
		await Effect.runPromise(redactor.register(handle, value));
	}
}

export function scrubFrame(
	redactor: RedactorService,
	bindings: Bindings,
	header: Record<string, unknown>,
): Record<string, unknown> {
	return redactor.diagnostic(
		bindings.normalise(header) as { readonly [key: string]: never },
	) as Record<string, unknown>;
}

interface PendingWrite {
	bytes: Uint8Array;
}

interface ProxyConn {
	upstream: Bun.Socket<ProxyUpstream> | undefined;
	readonly backlog: Uint8Array[];
	readonly toClient: PendingWrite[];
	readonly c2s: FrameDecoder;
	readonly s2c: FrameDecoder;
}

interface ProxyUpstream {
	readonly client: Bun.Socket<ProxyConn>;
	readonly toServer: PendingWrite[];
}

function writeAll<T>(socket: Bun.Socket<T>, queue: PendingWrite[], bytes?: Uint8Array): void {
	if (bytes !== undefined) queue.push({ bytes });
	while (queue.length > 0) {
		const head = queue[0] as PendingWrite;
		const written = socket.write(head.bytes);
		if (written >= head.bytes.byteLength) {
			queue.shift();
			continue;
		}
		head.bytes = head.bytes.subarray(Math.max(0, written));
		return;
	}
}

interface RecordedFrame {
	readonly dir: "c2s" | "s2c";
	readonly atMs: number;
	readonly header: Record<string, unknown>;
	readonly body?: Uint8Array;
}

interface RecordingProxy {
	readonly path: string;
	readonly frames: RecordedFrame[];
	readonly stop: () => void;
}

export function startRecordingProxy(target: string, directory: string): RecordingProxy {
	const path = join(directory, `proxy-${process.pid}-${Date.now()}.sock`);
	const frames: RecordedFrame[] = [];
	const started = performance.now();
	const record = (dir: "c2s" | "s2c", raw: Uint8Array<ArrayBuffer>) => {
		const envelope = decodeEnvelope(raw);
		frames.push({
			dir,
			atMs: Math.round(performance.now() - started),
			header: envelope.header as Record<string, unknown>,
			...(envelope.body.byteLength > 0 ? { body: envelope.body } : {}),
		});
	};
	const server = Bun.listen<ProxyConn>({
		unix: path,
		socket: {
			open(client) {
				client.data = {
					upstream: undefined,
					backlog: [],
					toClient: [],
					c2s: new FrameDecoder(sspSessionDefaults.limits.message),
					s2c: new FrameDecoder(sspSessionDefaults.limits.message),
				};
				void Bun.connect<ProxyUpstream>({
					unix: target,
					data: { client, toServer: [] },
					socket: {
						data(upstream, chunk) {
							const bytes = new Uint8Array(chunk);
							upstream.data.client.data.s2c.push(bytes, (raw) => record("s2c", raw));
							writeAll(upstream.data.client, upstream.data.client.data.toClient, bytes);
						},
						drain(upstream) {
							writeAll(upstream, upstream.data.toServer);
						},
						close(upstream) {
							upstream.data.client.end();
						},
						error(upstream) {
							upstream.data.client.end();
						},
					},
				}).then((upstream) => {
					client.data.upstream = upstream;
					for (const pending of client.data.backlog.splice(0))
						writeAll(upstream, upstream.data.toServer, pending);
				});
			},
			data(client, chunk) {
				const bytes = new Uint8Array(chunk);
				client.data.c2s.push(bytes, (raw) => record("c2s", raw));
				const upstream = client.data.upstream;
				if (upstream) writeAll(upstream, upstream.data.toServer, bytes);
				else client.data.backlog.push(bytes);
			},
			drain(client) {
				writeAll(client, client.data.toClient);
			},
			close(client) {
				client.data.upstream?.end();
			},
		},
	});
	return {
		path,
		frames,
		stop: () => server.stop(true),
	};
}

export interface RawSspConnection {
	readonly send: (header: WireHeader, body?: Uint8Array) => void;
	readonly next: (
		timeoutMs: number,
	) => Promise<{ readonly header: Record<string, unknown>; readonly body: Uint8Array }>;
	readonly close: () => void;
}

export async function connectRaw(path: string): Promise<RawSspConnection> {
	const inbox: { header: Record<string, unknown>; body: Uint8Array }[] = [];
	const waiters: ((frame: { header: Record<string, unknown>; body: Uint8Array }) => void)[] = [];
	const decoder = new FrameDecoder(sspSessionDefaults.limits.message);
	const pending: PendingWrite[] = [];
	let closed = false;
	const socket = await Bun.connect<undefined>({
		unix: path,
		socket: {
			data(_socket, chunk) {
				decoder.push(new Uint8Array(chunk), (raw) => {
					const envelope = decodeEnvelope(raw);
					const frame = { header: envelope.header as Record<string, unknown>, body: envelope.body };
					const waiter = waiters.shift();
					if (waiter) waiter(frame);
					else inbox.push(frame);
				});
			},
			drain(sock) {
				writeAll(sock, pending);
			},
			close() {
				closed = true;
			},
		},
	});
	return {
		send: (header, body) =>
			writeAll(
				socket,
				pending,
				encodeFramedEnvelope(header, body as Uint8Array<ArrayBuffer> | undefined),
			),
		next: (timeoutMs) =>
			new Promise((resolve, reject) => {
				const queued = inbox.shift();
				if (queued) {
					resolve(queued);
					return;
				}
				if (closed) {
					reject(new Error("SSP connection closed while waiting for a server frame"));
					return;
				}
				const timer = setTimeout(() => {
					const index = waiters.indexOf(onFrame);
					if (index >= 0) waiters.splice(index, 1);
					reject(new Error(`No server frame within ${timeoutMs}ms`));
				}, timeoutMs);
				const onFrame = (frame: { header: Record<string, unknown>; body: Uint8Array }) => {
					clearTimeout(timer);
					resolve(frame);
				};
				waiters.push(onFrame);
			}),
		close: () => socket.end(),
	};
}

export function clientHello(auth: string): WireHeader {
	return {
		t: "hello",
		protocol: SSP_PROTOCOL_MAJOR,
		minor: SSP_PROTOCOL_MINOR,
		role: "client",
		auth,
		features: [],
		compression: [],
		calls: sspSessionDefaults.calls,
		limits: sspSessionDefaults.limits,
		time: Date.now(),
	};
}

export function encodeBody(body: Uint8Array | undefined): string | undefined {
	return body === undefined || body.byteLength === 0 ? undefined : base64UrlEncode(body);
}

function decodeBody(body: string | undefined): Uint8Array | undefined {
	return body === undefined ? undefined : base64UrlDecode(body);
}

interface ReplayMismatch {
	readonly index: number;
	readonly expected: readonly string[];
	readonly actual: readonly string[];
}

interface ReplayOutcome {
	readonly frames: number;
	readonly mismatch?: ReplayMismatch;
	readonly contractDrift: readonly string[];
}

export async function replayTrace(
	trace: SessionTrace,
	daemon: InProcessDaemon,
	timeoutMs = 10_000,
): Promise<ReplayOutcome> {
	const redactor = createRedactor();
	await registerSecrets(redactor, [daemon.discovery.token, daemon.discovery.ownerToken]);
	const bindings = new Bindings(daemon.home, daemon.tokenFor(trace.socket));
	const validator = new FrameValidator();
	const connection = await connectRaw(daemon.socketPath(trace.socket));
	try {
		let index = 0;
		while (index < trace.frames.length) {
			const frame = trace.frames[index] as TraceFrame;
			if (frame.dir === "c2s") {
				const header = bindings.bind(frame.header) as Record<string, unknown>;
				validator.client(header);
				connection.send(header as WireHeader, decodeBody(frame.body));
				index += 1;
				continue;
			}
			const start = index;
			const expected: string[] = [];
			while (index < trace.frames.length && (trace.frames[index] as TraceFrame).dir === "s2c") {
				expected.push(
					canonicalJson({
						header: (trace.frames[index] as TraceFrame).header,
						body: (trace.frames[index] as TraceFrame).body ?? null,
					}),
				);
				index += 1;
			}
			const actual: string[] = [];
			for (let i = start; i < index; i++) {
				const received = await connection.next(timeoutMs);
				validator.server(received.header);
				actual.push(
					canonicalJson({
						header: scrubFrame(redactor, bindings, received.header),
						body: encodeBody(received.body) ?? null,
					}),
				);
			}
			const sortedExpected = [...expected].sort();
			const sortedActual = [...actual].sort();
			if (sortedExpected.some((line, i) => line !== sortedActual[i])) {
				return {
					frames: trace.frames.length,
					mismatch: { index: start, expected, actual },
					contractDrift: validator.drift(),
				};
			}
		}
		return { frames: trace.frames.length, contractDrift: validator.drift() };
	} finally {
		connection.close();
	}
}
