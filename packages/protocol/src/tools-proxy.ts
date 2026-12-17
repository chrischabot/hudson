import * as Data from "effect/Data";
import * as Schema from "effect/Schema";

export const TOOLS_PROXY_PROTOCOL_VERSION = 1;
export const TOOLS_PROXY_MIN_VERSION = 1;
export const TOOLS_PROXY_MAX_VERSION = 1;

const TOOLS_PROXY_FRAME_PREFIX_BYTES = 4;
const TOOLS_PROXY_INNER_HEADER_BYTES = 6;
export const TOOLS_PROXY_MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const TOOLS_PROXY_DEFAULT_STREAM_WINDOW_BYTES = 256 * 1024;
export const TOOLS_PROXY_DEFAULT_STREAM_WINDOW_CHUNKS = 32;
export const TOOLS_PROXY_MAX_STREAM_CHUNK_BYTES = 64 * 1024;

const FRAME_FLAG_HAS_BINARY_BODY = 0x01;

const FRAME_OPCODES = {
	Hello: 0x01,
	HelloAck: 0x02,
	Request: 0x03,
	Response: 0x04,
	StreamData: 0x05,
	StreamCredit: 0x06,
	Cancel: 0x07,
	Close: 0x08,
	Event: 0x09,
} as const;

type ToolsProxyFrameOpcode = (typeof FRAME_OPCODES)[keyof typeof FRAME_OPCODES];

const NonEmptyId = Schema.NonEmptyString;
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const TimestampMsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const TOOLS_PROXY_ERROR_CODES = [
	"unauthorized",
	"unsupported_version",
	"protocol_error",
	"invalid_params",
	"not_found",
	"already_exists",
	"permission_denied",
	"outside_root",
	"is_a_directory",
	"not_a_directory",
	"invalid_path",
	"too_large",
	"window_exceeded",
	"cancelled",
	"timeout",
	"process_exited",
	"pty_closed",
	"busy",
	"io_error",
	"unsupported",
	"internal_error",
] as const;
export type ToolsProxyErrorCode = (typeof TOOLS_PROXY_ERROR_CODES)[number];
const ToolsProxyErrorCodeSchema = Schema.Literals(TOOLS_PROXY_ERROR_CODES);

const PROCESS_SIGNALS = [
	"SIGINT",
	"SIGTERM",
	"SIGKILL",
	"SIGHUP",
	"SIGQUIT",
	"SIGUSR1",
	"SIGUSR2",
] as const;
export type ProcessSignal = (typeof PROCESS_SIGNALS)[number];
const ProcessSignalSchema = Schema.Literals(PROCESS_SIGNALS);

const FS_ENTRY_KINDS = [
	"file",
	"directory",
	"symlink",
	"fifo",
	"socket",
	"device",
	"other",
] as const;
export type FsEntryKind = (typeof FS_ENTRY_KINDS)[number];
const FsEntryKindSchema = Schema.Literals(FS_ENTRY_KINDS);

const FS_WATCH_EVENT_KINDS = [
	"created",
	"modified",
	"deleted",
	"renamed",
	"overflow",
	"error",
] as const;
export type FsWatchEventKind = (typeof FS_WATCH_EVENT_KINDS)[number];
const FsWatchEventKindSchema = Schema.Literals(FS_WATCH_EVENT_KINDS);

export class ToolsProxyProtocolError extends Data.TaggedError("ToolsProxyProtocolError")<{
	readonly code: ToolsProxyErrorCode;
	readonly message: string;
	readonly requestId?: string;
	readonly retryable: boolean;
}> {}

const ToolsProxyErrorPayloadSchema = Schema.Struct({
	code: ToolsProxyErrorCodeSchema,
	message: Schema.NonEmptyString,
	retryable: Schema.Boolean,
	osErrno: Schema.optionalKey(Schema.Int),
	path: Schema.optionalKey(Schema.String),
});
export type ToolsProxyErrorPayload = typeof ToolsProxyErrorPayloadSchema.Type;

const ToolsProxyHelloSchema = Schema.Struct({
	protocolVersion: PositiveInt,
	authToken: NonEmptyId,
	clientName: NonEmptyId,
	clientVersion: NonEmptyId,
	maxFrameBytes: PositiveInt,
	defaultStreamWindowBytes: PositiveInt,
	defaultStreamWindowChunks: PositiveInt,
});
export type ToolsProxyHello = typeof ToolsProxyHelloSchema.Type;

const ToolsProxyHelloAckSchema = Schema.Struct({
	protocolVersion: PositiveInt,
	serverName: NonEmptyId,
	serverVersion: NonEmptyId,
	workspaceRoot: NonEmptyId,
	maxFrameBytes: PositiveInt,
	defaultStreamWindowBytes: PositiveInt,
	defaultStreamWindowChunks: PositiveInt,
	capabilities: Schema.Struct({ pty: Schema.Boolean, watch: Schema.Boolean }),
});
export type ToolsProxyHelloAck = typeof ToolsProxyHelloAckSchema.Type;

const FsReadParamsSchema = Schema.Struct({
	path: NonEmptyId,
	offset: Schema.optionalKey(NonNegativeInt),
	length: Schema.optionalKey(PositiveInt),
	maxBytes: Schema.optionalKey(PositiveInt),
});
export type FsReadParams = typeof FsReadParamsSchema.Type;

const FsReadResultSchema = Schema.Struct({
	bytesRead: NonNegativeInt,
	eof: Schema.Boolean,
	totalSize: NonNegativeInt,
	mtimeMs: TimestampMsSchema,
});
export type FsReadResult = typeof FsReadResultSchema.Type;

const FsWriteParamsSchema = Schema.Struct({
	path: NonEmptyId,
	offset: Schema.optionalKey(NonNegativeInt),
	create: Schema.optionalKey(Schema.Boolean),
	exclusive: Schema.optionalKey(Schema.Boolean),
	truncate: Schema.optionalKey(Schema.Boolean),
	mode: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o7777 }))),
	mkdirp: Schema.optionalKey(Schema.Boolean),
});
export type FsWriteParams = typeof FsWriteParamsSchema.Type;

const FsWriteResultSchema = Schema.Struct({
	bytesWritten: NonNegativeInt,
	size: NonNegativeInt,
	mtimeMs: TimestampMsSchema,
});
export type FsWriteResult = typeof FsWriteResultSchema.Type;

const FsStatParamsSchema = Schema.Struct({
	path: NonEmptyId,
	followSymlinks: Schema.optionalKey(Schema.Boolean),
});
export type FsStatParams = typeof FsStatParamsSchema.Type;

const FsStatResultSchema = Schema.Struct({
	kind: FsEntryKindSchema,
	size: NonNegativeInt,
	mode: NonNegativeInt,
	mtimeMs: TimestampMsSchema,
	ctimeMs: TimestampMsSchema,
	inode: Schema.optionalKey(NonNegativeInt),
	readonly: Schema.optionalKey(Schema.Boolean),
	target: Schema.optionalKey(Schema.String),
});
export type FsStatResult = typeof FsStatResultSchema.Type;

const FsDirEntrySchema = Schema.Struct({
	name: NonEmptyId,
	kind: FsEntryKindSchema,
	size: Schema.optionalKey(NonNegativeInt),
	mtimeMs: Schema.optionalKey(TimestampMsSchema),
});

const FsListParamsSchema = Schema.Struct({
	path: NonEmptyId,
	cursor: Schema.optionalKey(Schema.String),
	limit: Schema.optionalKey(PositiveInt),
	includeHidden: Schema.optionalKey(Schema.Boolean),
});
export type FsListParams = typeof FsListParamsSchema.Type;

const FsListResultSchema = Schema.Struct({
	entries: Schema.Array(FsDirEntrySchema),
	nextCursor: Schema.NullOr(Schema.String),
	truncated: Schema.Boolean,
});
export type FsListResult = typeof FsListResultSchema.Type;

const FsWatchParamsSchema = Schema.Struct({
	path: NonEmptyId,
	recursive: Schema.optionalKey(Schema.Boolean),
	debounceMs: Schema.optionalKey(NonNegativeInt),
});
export type FsWatchParams = typeof FsWatchParamsSchema.Type;

const FsWatchResultSchema = Schema.Struct({ watchId: NonEmptyId });
export type FsWatchResult = typeof FsWatchResultSchema.Type;

const FsUnwatchParamsSchema = Schema.Struct({ watchId: NonEmptyId });
export type FsUnwatchParams = typeof FsUnwatchParamsSchema.Type;

const FsUnwatchResultSchema = Schema.Struct({ removed: Schema.Boolean });
export type FsUnwatchResult = typeof FsUnwatchResultSchema.Type;

const ProcExecParamsSchema = Schema.Struct({
	command: NonEmptyId,
	args: Schema.Array(Schema.String),
	cwd: Schema.optionalKey(NonEmptyId),
	env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	clearEnv: Schema.optionalKey(Schema.Boolean),
	timeoutMs: Schema.optionalKey(PositiveInt),
	stdinMode: Schema.Literals(["closed", "stream"]),
	stdoutWindowBytes: Schema.optionalKey(PositiveInt),
	stderrWindowBytes: Schema.optionalKey(PositiveInt),
	mergeStderr: Schema.optionalKey(Schema.Boolean),
});
export type ProcExecParams = typeof ProcExecParamsSchema.Type;

const ProcExecResultSchema = Schema.Struct({
	pid: PositiveInt,
	stdoutStreamId: NonEmptyId,
	stderrStreamId: Schema.optionalKey(NonEmptyId),
	stdinStreamId: Schema.optionalKey(NonEmptyId),
});
export type ProcExecResult = typeof ProcExecResultSchema.Type;

const ProcSignalParamsSchema = Schema.Struct({
	targetRequestId: NonEmptyId,
	signal: ProcessSignalSchema,
});
export type ProcSignalParams = typeof ProcSignalParamsSchema.Type;

const ProcSignalResultSchema = Schema.Struct({ delivered: Schema.Boolean });
export type ProcSignalResult = typeof ProcSignalResultSchema.Type;

const PtyOpenParamsSchema = Schema.Struct({
	command: NonEmptyId,
	args: Schema.Array(Schema.String),
	cwd: Schema.optionalKey(NonEmptyId),
	env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	clearEnv: Schema.optionalKey(Schema.Boolean),
	cols: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
	rows: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
	term: Schema.optionalKey(NonEmptyId),
	windowBytes: Schema.optionalKey(PositiveInt),
});
export type PtyOpenParams = typeof PtyOpenParamsSchema.Type;

const PtyOpenResultSchema = Schema.Struct({
	ptyId: NonEmptyId,
	pid: PositiveInt,
	outputStreamId: NonEmptyId,
	inputStreamId: NonEmptyId,
});
export type PtyOpenResult = typeof PtyOpenResultSchema.Type;

const PtyResizeParamsSchema = Schema.Struct({
	ptyId: NonEmptyId,
	cols: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
	rows: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
});
export type PtyResizeParams = typeof PtyResizeParamsSchema.Type;

const PtyResizeResultSchema = Schema.Struct({ cols: PositiveInt, rows: PositiveInt });
export type PtyResizeResult = typeof PtyResizeResultSchema.Type;

const PtySignalParamsSchema = Schema.Struct({
	ptyId: NonEmptyId,
	signal: ProcessSignalSchema,
});
export type PtySignalParams = typeof PtySignalParamsSchema.Type;

const PtySignalResultSchema = Schema.Struct({ delivered: Schema.Boolean });
export type PtySignalResult = typeof PtySignalResultSchema.Type;

const PtyCloseParamsSchema = Schema.Struct({
	ptyId: NonEmptyId,
	force: Schema.optionalKey(Schema.Boolean),
});
export type PtyCloseParams = typeof PtyCloseParamsSchema.Type;

const PtyCloseResultSchema = Schema.Struct({ closed: Schema.Boolean });
export type PtyCloseResult = typeof PtyCloseResultSchema.Type;

const ToolsProxyRequestHeaderSchema = Schema.Union([
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("fs.read"),
		params: FsReadParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("fs.write"),
		params: FsWriteParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("fs.stat"),
		params: FsStatParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("fs.list"),
		params: FsListParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("fs.watch"),
		params: FsWatchParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("fs.unwatch"),
		params: FsUnwatchParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("proc.exec"),
		params: ProcExecParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("proc.signal"),
		params: ProcSignalParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("pty.open"),
		params: PtyOpenParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("pty.resize"),
		params: PtyResizeParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("pty.signal"),
		params: PtySignalParamsSchema,
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		method: Schema.Literal("pty.close"),
		params: PtyCloseParamsSchema,
	}),
]);
export type ToolsProxyRequestHeader = typeof ToolsProxyRequestHeaderSchema.Type;

const ToolsProxyResponseHeaderSchema = Schema.Union([
	Schema.Struct({
		requestId: NonEmptyId,
		ok: Schema.Literal(true),
		result: Schema.Union([
			FsReadResultSchema,
			FsWriteResultSchema,
			FsStatResultSchema,
			FsListResultSchema,
			FsWatchResultSchema,
			FsUnwatchResultSchema,
			ProcExecResultSchema,
			ProcSignalResultSchema,
			PtyOpenResultSchema,
			PtyResizeResultSchema,
			PtySignalResultSchema,
			PtyCloseResultSchema,
		]),
	}),
	Schema.Struct({
		requestId: NonEmptyId,
		ok: Schema.Literal(false),
		error: ToolsProxyErrorPayloadSchema,
	}),
]);
export type ToolsProxyResponseHeader = typeof ToolsProxyResponseHeaderSchema.Type;

const ToolsProxyStreamDataHeaderSchema = Schema.Struct({
	requestId: NonEmptyId,
	streamId: NonEmptyId,
	seq: NonNegativeInt,
	eof: Schema.Boolean,
});
type ToolsProxyStreamDataHeader = typeof ToolsProxyStreamDataHeaderSchema.Type;

const ToolsProxyStreamCreditHeaderSchema = Schema.Struct({
	requestId: NonEmptyId,
	streamId: NonEmptyId,
	grantBytes: NonNegativeInt,
	grantChunks: NonNegativeInt,
});
type ToolsProxyStreamCreditHeader = typeof ToolsProxyStreamCreditHeaderSchema.Type;

const ToolsProxyCancelHeaderSchema = Schema.Struct({
	requestId: NonEmptyId,
	reason: Schema.optionalKey(Schema.String),
});
type ToolsProxyCancelHeader = typeof ToolsProxyCancelHeaderSchema.Type;

const ToolsProxyCloseHeaderSchema = Schema.Struct({
	code: ToolsProxyErrorCodeSchema,
	reason: Schema.String,
	clean: Schema.Boolean,
});
type ToolsProxyCloseHeader = typeof ToolsProxyCloseHeaderSchema.Type;

const ToolsProxyEventHeaderSchema = Schema.Union([
	Schema.Struct({
		event: Schema.Literal("fs.watch.event"),
		watchId: NonEmptyId,
		kind: FsWatchEventKindSchema,
		path: NonEmptyId,
		previousPath: Schema.optionalKey(NonEmptyId),
		atMs: TimestampMsSchema,
	}),
	Schema.Struct({
		event: Schema.Literal("proc.exit"),
		requestId: NonEmptyId,
		exitCode: Schema.NullOr(Schema.Int),
		signal: Schema.NullOr(Schema.String),
		timedOut: Schema.Boolean,
		durationMs: NonNegativeInt,
	}),
	Schema.Struct({
		event: Schema.Literal("pty.exit"),
		ptyId: NonEmptyId,
		requestId: NonEmptyId,
		exitCode: Schema.NullOr(Schema.Int),
		signal: Schema.NullOr(Schema.String),
		durationMs: NonNegativeInt,
	}),
]);
export type ToolsProxyEventHeader = typeof ToolsProxyEventHeaderSchema.Type;

export type ToolsProxyFrame =
	| { readonly _tag: "Hello"; readonly header: ToolsProxyHello }
	| { readonly _tag: "HelloAck"; readonly header: ToolsProxyHelloAck }
	| {
			readonly _tag: "Request";
			readonly header: ToolsProxyRequestHeader;
			readonly body?: Uint8Array;
	  }
	| {
			readonly _tag: "Response";
			readonly header: ToolsProxyResponseHeader;
			readonly body?: Uint8Array;
	  }
	| {
			readonly _tag: "StreamData";
			readonly header: ToolsProxyStreamDataHeader;
			readonly body: Uint8Array;
	  }
	| { readonly _tag: "StreamCredit"; readonly header: ToolsProxyStreamCreditHeader }
	| { readonly _tag: "Cancel"; readonly header: ToolsProxyCancelHeader }
	| { readonly _tag: "Close"; readonly header: ToolsProxyCloseHeader }
	| { readonly _tag: "Event"; readonly header: ToolsProxyEventHeader };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function constantTimeEqualUtf8(left: string, right: string): boolean {
	const a = textEncoder.encode(left);
	const b = textEncoder.encode(right);
	const maxLen = Math.max(a.byteLength, b.byteLength);
	let diff = a.byteLength ^ b.byteLength;
	// invariant(tools-proxy auth): compare full max length so shared-token mismatch leaks neither prefix length nor byte position.
	for (let i = 0; i < maxLen; i++) {
		diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
	}
	return diff === 0;
}

type HandshakeValidationResult =
	| {
			readonly ok: true;
			readonly negotiatedVersion: number;
			readonly maxFrameBytes: number;
			readonly defaultStreamWindowBytes: number;
			readonly defaultStreamWindowChunks: number;
	  }
	| {
			readonly ok: false;
			readonly code: "unauthorized" | "unsupported_version" | "invalid_params";
			readonly message: string;
	  };

export function validateToolsProxyHello(
	hello: ToolsProxyHello,
	expectedAuthToken: string,
	limits?: {
		readonly minVersion?: number;
		readonly maxVersion?: number;
		readonly maxFrameBytes?: number;
		readonly defaultStreamWindowBytes?: number;
		readonly defaultStreamWindowChunks?: number;
	},
): HandshakeValidationResult {
	if (!constantTimeEqualUtf8(hello.authToken, expectedAuthToken)) {
		return { ok: false, code: "unauthorized", message: "Shared auth token mismatch" };
	}
	const minVersion = limits?.minVersion ?? TOOLS_PROXY_MIN_VERSION;
	const maxVersion = limits?.maxVersion ?? TOOLS_PROXY_MAX_VERSION;
	if (hello.protocolVersion < minVersion || hello.protocolVersion > maxVersion) {
		return {
			ok: false,
			code: "unsupported_version",
			message: `Protocol version ${hello.protocolVersion} outside supported range ${minVersion}..${maxVersion}`,
		};
	}
	const serverMaxFrame = limits?.maxFrameBytes ?? TOOLS_PROXY_MAX_FRAME_BYTES;
	const serverWindowBytes =
		limits?.defaultStreamWindowBytes ?? TOOLS_PROXY_DEFAULT_STREAM_WINDOW_BYTES;
	const serverWindowChunks =
		limits?.defaultStreamWindowChunks ?? TOOLS_PROXY_DEFAULT_STREAM_WINDOW_CHUNKS;
	return {
		ok: true,
		negotiatedVersion: hello.protocolVersion,
		maxFrameBytes: Math.min(hello.maxFrameBytes, serverMaxFrame),
		defaultStreamWindowBytes: Math.min(hello.defaultStreamWindowBytes, serverWindowBytes),
		defaultStreamWindowChunks: Math.min(hello.defaultStreamWindowChunks, serverWindowChunks),
	};
}

export interface StreamWindowState {
	readonly streamId: string;
	readonly remainingBytes: number;
	readonly remainingChunks: number;
	readonly maxWindowBytes: number;
	readonly maxWindowChunks: number;
	readonly nextSeq: number;
	readonly closed: boolean;
}

export function createStreamWindow(
	streamId: string,
	maxWindowBytes = TOOLS_PROXY_DEFAULT_STREAM_WINDOW_BYTES,
	maxWindowChunks = TOOLS_PROXY_DEFAULT_STREAM_WINDOW_CHUNKS,
): StreamWindowState {
	if (!Number.isSafeInteger(maxWindowBytes) || maxWindowBytes <= 0) {
		throw new RangeError(`Invalid maxWindowBytes: ${maxWindowBytes}`);
	}
	if (!Number.isSafeInteger(maxWindowChunks) || maxWindowChunks <= 0) {
		throw new RangeError(`Invalid maxWindowChunks: ${maxWindowChunks}`);
	}
	return {
		streamId,
		remainingBytes: maxWindowBytes,
		remainingChunks: maxWindowChunks,
		maxWindowBytes,
		maxWindowChunks,
		nextSeq: 0,
		closed: false,
	};
}

type StreamWindowStepResult =
	| { readonly ok: true; readonly state: StreamWindowState }
	| {
			readonly ok: false;
			readonly code: "window_exceeded" | "protocol_error";
			readonly message: string;
	  };

export function consumeStreamWindowSend(
	window: StreamWindowState,
	seq: number,
	chunkBytes: number,
	eof: boolean,
): StreamWindowStepResult {
	if (window.closed) {
		return { ok: false, code: "protocol_error", message: `Stream ${window.streamId} is closed` };
	}
	if (!Number.isSafeInteger(seq) || seq < 0) {
		return { ok: false, code: "protocol_error", message: `Invalid stream sequence ${seq}` };
	}
	if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 0) {
		return {
			ok: false,
			code: "protocol_error",
			message: `Invalid negative or non-integer stream chunk size ${chunkBytes}`,
		};
	}
	if (seq !== window.nextSeq) {
		return {
			ok: false,
			code: "protocol_error",
			message: `Expected stream sequence ${window.nextSeq}, received ${seq}`,
		};
	}
	if (chunkBytes > TOOLS_PROXY_MAX_STREAM_CHUNK_BYTES) {
		return {
			ok: false,
			code: "window_exceeded",
			message: `Stream chunk ${chunkBytes} exceeds maximum ${TOOLS_PROXY_MAX_STREAM_CHUNK_BYTES}`,
		};
	}
	if (chunkBytes > window.remainingBytes || window.remainingChunks < 1) {
		return {
			ok: false,
			code: "window_exceeded",
			message: `Stream ${window.streamId} credit exhausted`,
		};
	}
	return {
		ok: true,
		state: {
			...window,
			remainingBytes: window.remainingBytes - chunkBytes,
			remainingChunks: window.remainingChunks - 1,
			nextSeq: window.nextSeq + 1,
			closed: eof,
		},
	};
}

export function applyStreamWindowCredit(
	window: StreamWindowState,
	grantBytes: number,
	grantChunks: number,
): StreamWindowStepResult {
	if (
		!Number.isSafeInteger(grantBytes) ||
		grantBytes < 0 ||
		!Number.isSafeInteger(grantChunks) ||
		grantChunks < 0
	) {
		return {
			ok: false,
			code: "protocol_error",
			message: "Stream credit grant must use non-negative safe integers",
		};
	}
	const nextBytes = window.remainingBytes + grantBytes;
	const nextChunks = window.remainingChunks + grantChunks;
	if (nextBytes > window.maxWindowBytes || nextChunks > window.maxWindowChunks) {
		return {
			ok: false,
			code: "window_exceeded",
			message: `Credit grant exceeds bounded window for stream ${window.streamId}`,
		};
	}
	return { ok: true, state: { ...window, remainingBytes: nextBytes, remainingChunks: nextChunks } };
}

function opcodeOfFrame(frame: ToolsProxyFrame): ToolsProxyFrameOpcode {
	return FRAME_OPCODES[frame._tag];
}

export function encodeToolsProxyFrame(
	frame: ToolsProxyFrame,
	maxFrameBytes = TOOLS_PROXY_MAX_FRAME_BYTES,
): Uint8Array {
	if (frame._tag === "StreamData" && frame.body.byteLength > TOOLS_PROXY_MAX_STREAM_CHUNK_BYTES) {
		throw new ToolsProxyProtocolError({
			code: "window_exceeded",
			message: `StreamData chunk ${frame.body.byteLength} exceeds maximum ${TOOLS_PROXY_MAX_STREAM_CHUNK_BYTES}`,
			requestId: frame.header.requestId,
			retryable: false,
		});
	}
	const headerBytes = textEncoder.encode(JSON.stringify(frame.header));
	const body = "body" in frame && frame.body !== undefined ? frame.body : undefined;
	const flags = body !== undefined ? FRAME_FLAG_HAS_BINARY_BODY : 0;
	const payloadLength =
		TOOLS_PROXY_INNER_HEADER_BYTES + headerBytes.byteLength + (body?.byteLength ?? 0);
	if (payloadLength > maxFrameBytes) {
		throw new ToolsProxyProtocolError({
			code: "too_large",
			message: `Encoded frame size ${payloadLength} exceeds limit ${maxFrameBytes}`,
			retryable: false,
		});
	}
	const out = new Uint8Array(TOOLS_PROXY_FRAME_PREFIX_BYTES + payloadLength);
	const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
	view.setUint32(0, payloadLength, false);
	out[4] = opcodeOfFrame(frame);
	out[5] = flags;
	view.setUint32(6, headerBytes.byteLength, false);
	out.set(headerBytes, 10);
	if (body !== undefined) {
		out.set(body, 10 + headerBytes.byteLength);
	}
	return out;
}

function parseJsonHeader(bytes: Uint8Array): unknown {
	try {
		return JSON.parse(textDecoder.decode(bytes));
	} catch (cause) {
		throw new ToolsProxyProtocolError({
			code: "protocol_error",
			message: `Malformed UTF-8 JSON frame header: ${cause instanceof Error ? cause.message : String(cause)}`,
			retryable: false,
		});
	}
}

function decodeSchema<A, I>(schema: Schema.Codec<A, I>, raw: unknown, label: string): A {
	try {
		return Schema.decodeUnknownSync(schema)(raw);
	} catch (cause) {
		throw new ToolsProxyProtocolError({
			code: "protocol_error",
			message: `Invalid ${label} frame header: ${cause instanceof Error ? cause.message : String(cause)}`,
			retryable: false,
		});
	}
}

export function decodeToolsProxyPayload(
	payload: Uint8Array,
	maxFrameBytes = TOOLS_PROXY_MAX_FRAME_BYTES,
): ToolsProxyFrame {
	if (payload.byteLength < TOOLS_PROXY_INNER_HEADER_BYTES || payload.byteLength > maxFrameBytes) {
		throw new ToolsProxyProtocolError({
			code: payload.byteLength > maxFrameBytes ? "too_large" : "protocol_error",
			message: `Invalid tools-proxy payload length ${payload.byteLength}`,
			retryable: false,
		});
	}
	const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	const opcode = view.getUint8(0);
	const flags = view.getUint8(1);
	const headerLen = view.getUint32(2, false);
	if ((flags & ~FRAME_FLAG_HAS_BINARY_BODY) !== 0) {
		throw new ToolsProxyProtocolError({
			code: "protocol_error",
			message: `Unknown frame flags 0x${flags.toString(16)}`,
			retryable: false,
		});
	}
	const bodyOffset = TOOLS_PROXY_INNER_HEADER_BYTES + headerLen;
	if (bodyOffset > payload.byteLength) {
		throw new ToolsProxyProtocolError({
			code: "protocol_error",
			message: "Declared header length exceeds frame payload",
			retryable: false,
		});
	}
	const hasBody = (flags & FRAME_FLAG_HAS_BINARY_BODY) !== 0;
	const trailingBytes = payload.byteLength - bodyOffset;
	if (!hasBody && trailingBytes > 0) {
		throw new ToolsProxyProtocolError({
			code: "protocol_error",
			message: "Unexpected trailing binary bytes without HAS_BINARY_BODY flag",
			retryable: false,
		});
	}
	const rawHeader = parseJsonHeader(payload.subarray(TOOLS_PROXY_INNER_HEADER_BYTES, bodyOffset));
	const body = hasBody ? payload.subarray(bodyOffset) : undefined;

	switch (opcode) {
		case FRAME_OPCODES.Hello:
			if (hasBody) {
				throw new ToolsProxyProtocolError({
					code: "protocol_error",
					message: "Hello frame cannot carry binary body",
					retryable: false,
				});
			}
			return { _tag: "Hello", header: decodeSchema(ToolsProxyHelloSchema, rawHeader, "Hello") };
		case FRAME_OPCODES.HelloAck:
			if (hasBody) {
				throw new ToolsProxyProtocolError({
					code: "protocol_error",
					message: "HelloAck frame cannot carry binary body",
					retryable: false,
				});
			}
			return {
				_tag: "HelloAck",
				header: decodeSchema(ToolsProxyHelloAckSchema, rawHeader, "HelloAck"),
			};
		case FRAME_OPCODES.Request: {
			const header = decodeSchema(ToolsProxyRequestHeaderSchema, rawHeader, "Request");
			return body !== undefined ? { _tag: "Request", header, body } : { _tag: "Request", header };
		}
		case FRAME_OPCODES.Response: {
			const header = decodeSchema(ToolsProxyResponseHeaderSchema, rawHeader, "Response");
			return body !== undefined ? { _tag: "Response", header, body } : { _tag: "Response", header };
		}
		case FRAME_OPCODES.StreamData: {
			const header = decodeSchema(ToolsProxyStreamDataHeaderSchema, rawHeader, "StreamData");
			const streamBody = body ?? new Uint8Array(0);
			if (streamBody.byteLength > TOOLS_PROXY_MAX_STREAM_CHUNK_BYTES) {
				throw new ToolsProxyProtocolError({
					code: "window_exceeded",
					message: `Decoded StreamData chunk ${streamBody.byteLength} exceeds maximum ${TOOLS_PROXY_MAX_STREAM_CHUNK_BYTES}`,
					requestId: header.requestId,
					retryable: false,
				});
			}
			return { _tag: "StreamData", header, body: streamBody };
		}
		case FRAME_OPCODES.StreamCredit:
			if (hasBody) {
				throw new ToolsProxyProtocolError({
					code: "protocol_error",
					message: "StreamCredit frame cannot carry binary body",
					retryable: false,
				});
			}
			return {
				_tag: "StreamCredit",
				header: decodeSchema(ToolsProxyStreamCreditHeaderSchema, rawHeader, "StreamCredit"),
			};
		case FRAME_OPCODES.Cancel:
			if (hasBody) {
				throw new ToolsProxyProtocolError({
					code: "protocol_error",
					message: "Cancel frame cannot carry binary body",
					retryable: false,
				});
			}
			return {
				_tag: "Cancel",
				header: decodeSchema(ToolsProxyCancelHeaderSchema, rawHeader, "Cancel"),
			};
		case FRAME_OPCODES.Close:
			if (hasBody) {
				throw new ToolsProxyProtocolError({
					code: "protocol_error",
					message: "Close frame cannot carry binary body",
					retryable: false,
				});
			}
			return {
				_tag: "Close",
				header: decodeSchema(ToolsProxyCloseHeaderSchema, rawHeader, "Close"),
			};
		case FRAME_OPCODES.Event:
			if (hasBody) {
				throw new ToolsProxyProtocolError({
					code: "protocol_error",
					message: "Event frame cannot carry binary body",
					retryable: false,
				});
			}
			return {
				_tag: "Event",
				header: decodeSchema(ToolsProxyEventHeaderSchema, rawHeader, "Event"),
			};
		default:
			throw new ToolsProxyProtocolError({
				code: "protocol_error",
				message: `Unknown tools-proxy frame opcode 0x${opcode.toString(16)}`,
				retryable: false,
			});
	}
}

export class ToolsProxyFrameReader {
	readonly #maxFrameBytes: number;
	#buffer: Uint8Array = new Uint8Array(0);

	constructor(maxFrameBytes = TOOLS_PROXY_MAX_FRAME_BYTES) {
		this.#maxFrameBytes = maxFrameBytes;
	}

	get bufferedBytes(): number {
		return this.#buffer.byteLength;
	}

	push(chunk: Uint8Array): ToolsProxyFrame[] {
		if (chunk.byteLength > 0) {
			const merged = new Uint8Array(this.#buffer.byteLength + chunk.byteLength);
			merged.set(this.#buffer, 0);
			merged.set(chunk, this.#buffer.byteLength);
			this.#buffer = merged;
		}
		const frames: ToolsProxyFrame[] = [];
		let offset = 0;
		while (this.#buffer.byteLength - offset >= TOOLS_PROXY_FRAME_PREFIX_BYTES) {
			const view = new DataView(
				this.#buffer.buffer,
				this.#buffer.byteOffset + offset,
				this.#buffer.byteLength - offset,
			);
			const payloadLength = view.getUint32(0, false);
			if (payloadLength === 0 || payloadLength > this.#maxFrameBytes) {
				this.#buffer = new Uint8Array(0);
				throw new ToolsProxyProtocolError({
					code: payloadLength > this.#maxFrameBytes ? "too_large" : "protocol_error",
					message: `Invalid framed message length ${payloadLength}`,
					retryable: false,
				});
			}
			const totalFrameLength = TOOLS_PROXY_FRAME_PREFIX_BYTES + payloadLength;
			if (this.#buffer.byteLength - offset < totalFrameLength) break;
			const payload = this.#buffer.slice(
				offset + TOOLS_PROXY_FRAME_PREFIX_BYTES,
				offset + totalFrameLength,
			);
			frames.push(decodeToolsProxyPayload(payload, this.#maxFrameBytes));
			offset += totalFrameLength;
		}
		if (offset > 0) {
			this.#buffer = this.#buffer.slice(offset);
		}
		return frames;
	}

	assertCleanEof(): void {
		if (this.#buffer.byteLength > 0) {
			throw new ToolsProxyProtocolError({
				code: "protocol_error",
				message: `Truncated frame at EOF (${this.#buffer.byteLength} trailing bytes)`,
				retryable: false,
			});
		}
	}
}
