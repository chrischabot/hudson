import type { PlatformOs } from "@hudson/platform/capabilities";
import {
	DESKTOP_IPC_BRIDGE_VERSION,
	DESKTOP_IPC_CHANNEL_TABLE,
	DESKTOP_IPC_CHANNELS,
	DESKTOP_IPC_EVENT_CHANNELS,
	DESKTOP_IPC_EVENT_GROUPS,
	DESKTOP_IPC_GROUPS,
	DESKTOP_IPC_INVOKE_CHANNELS,
	DESKTOP_IPC_INVOKE_GROUPS,
	type DesktopCarrier,
	type DesktopIpcBridgeService,
	type DesktopIpcChannel,
	type DesktopIpcChannelSpec,
	type DesktopIpcEventChannel,
	type DesktopIpcEventMessage,
	type DesktopIpcInvokeChannel,
	type DesktopTitleBarInset,
	desktopSupportedCarriers,
	desktopTitleBarInset,
	validateDesktopIpcChannel,
} from "@hudson/platform/desktop-ipc";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import {
	WhiteboardEvent,
	WhiteboardRequest,
	WhiteboardResponse,
} from "@hudson/platform/whiteboard";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ARTIFACT_SCHEME, type ArtifactProtocolService } from "./artifact-protocol.ts";
import {
	type AttachedArtifactWorldPayload,
	type BrowserNativeViewDriver,
	bindDesktopPreviewIpcHandlers,
} from "./browser-view.ts";
import { buildIsolatedPreviewWorldSource } from "./preview-world.ts";
import type { DaemonSidecarProcessPort } from "./utility-connector.ts";

const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const OptionalPayloadSchema = Schema.Union([
	Schema.Undefined,
	Schema.Null,
	Schema.String,
	Schema.Number,
	Schema.Boolean,
	Schema.Array(Schema.Unknown),
	UnknownRecordSchema,
]);
const VoidResponseSchema = Schema.Union([Schema.Undefined, Schema.Null, UnknownRecordSchema]);
const BooleanResponseSchema = Schema.Union([Schema.Boolean, UnknownRecordSchema]);
const StringPayloadSchema = Schema.String;
const BytesLikeSchema = Schema.Union([
	Schema.instanceOf(Uint8Array),
	Schema.Array(Schema.Int),
	Schema.String,
]);
const NonEmptyIdSchema = Schema.String.check(Schema.isMinLength(1));

const KeysSignPayloadSchema = Schema.Union([
	BytesLikeSchema,
	Schema.Struct({ bytes: BytesLikeSchema }),
]);
const KeysOpenPayloadSchema = Schema.Struct({
	key: Schema.Union([BytesLikeSchema, Schema.String]),
	associatedData: Schema.Union([BytesLikeSchema, Schema.String]),
	ciphertext: Schema.Union([BytesLikeSchema, Schema.String]),
});
const IdScopedPayloadSchema = Schema.Union([
	NonEmptyIdSchema,
	Schema.StructWithRest(Schema.Struct({ id: NonEmptyIdSchema }), [UnknownRecordSchema]),
]);
const ControlPlaneOriginPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	origin: NonEmptyIdSchema,
});
const ControlPlaneInvitePayloadSchema = Schema.Struct({
	origin: NonEmptyIdSchema,
	invite: NonEmptyIdSchema,
});
const ControlPlaneDeployPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	request: UnknownRecordSchema,
});
const NotifyShowPayloadSchema = Schema.StructWithRest(
	Schema.Struct({ id: NonEmptyIdSchema, title: Schema.String }),
	[UnknownRecordSchema],
);
const NotifyBadgePayloadSchema = Schema.Union([
	Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	Schema.Struct({ count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
]);
const NotifyFinishPayloadSchema = Schema.Struct({ id: NonEmptyIdSchema, review: Schema.Boolean });
const ConnectorOpenPayloadSchema = Schema.Struct({
	kind: Schema.Literals(["directory", "host", "keeper", "ssh"]),
	key: NonEmptyIdSchema,
	hostId: Schema.optionalKey(NonEmptyIdSchema),
});
const PreviewBoundsSchema = Schema.Struct({
	x: Schema.Number,
	y: Schema.Number,
	width: Schema.Number,
	height: Schema.Number,
});
const PreviewAttachPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	target: Schema.Union([Schema.String, UnknownRecordSchema]),
});
const PreviewBoundsPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	bounds: PreviewBoundsSchema,
});
const PreviewVisiblePayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	visible: Schema.Boolean,
});
const SshSignInPayloadSchema = Schema.Struct({
	hostId: NonEmptyIdSchema,
	profileId: Schema.optionalKey(Schema.String),
});
const SshCallbackPayloadSchema = Schema.Struct({
	hostId: NonEmptyIdSchema,
	callback: NonEmptyIdSchema,
});
const SshPromptAnswerPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	answer: Schema.NullOr(Schema.String),
});
const SshLingerStartPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	destination: NonEmptyIdSchema,
});
const SshLingerInputPayloadSchema = Schema.Struct({ id: NonEmptyIdSchema, text: Schema.String });
const UpdateChannelSchema = Schema.Literals(["stable", "beta", "nightly"]);
const FilesSaveOrOpenPayloadSchema = Schema.Struct({
	name: NonEmptyIdSchema,
	bytes: BytesLikeSchema,
});
const FilesThreadExportPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	thread: NonEmptyIdSchema,
	format: Schema.Literals(["archive", "jsonl"]),
});
const FilesStreamWritePayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	chunk: BytesLikeSchema,
});
const ThemeModePayloadSchema = Schema.Union([
	Schema.Literals(["light", "dark", "system"]),
	Schema.Struct({ theme: Schema.Literals(["light", "dark", "system"]) }),
]);
const QuitPreferencesPayloadSchema = Schema.Struct({
	confirmQuit: Schema.Boolean,
	keepInMenuBar: Schema.Boolean,
});

const WindowZoomPayloadSchema = Schema.Union([
	Schema.Literals(["in", "out", "reset"]),
	Schema.Number,
	Schema.Struct({ factor: Schema.Number }),
]);

const ConnectorPortEventSchema = Schema.Struct({
	key: NonEmptyIdSchema,
	kind: Schema.optionalKey(Schema.Literals(["directory", "host", "keeper", "ssh"])),
});

const ConnectorLostEventSchema = Schema.Union([
	Schema.Undefined,
	Schema.Struct({
		attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
		nextTryAt: Schema.Number,
	}),
]);

const SshLingerOutputEventSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	chunk: BytesLikeSchema,
});

type AnyIpcSchema = Schema.Decoder<unknown, never>;

interface DesktopIpcChannelRegistryEntry extends DesktopIpcChannelSpec {
	readonly payloadSchema: AnyIpcSchema;
	readonly responseSchema?: AnyIpcSchema;
}

const ep = (payload: AnyIpcSchema, response: AnyIpcSchema) => ({ payload, response });
const INVOKE_CHANNEL_SCHEMAS: Readonly<
	Record<
		DesktopIpcInvokeChannel,
		{ readonly payload: AnyIpcSchema; readonly response: AnyIpcSchema }
	>
> = {
	"hudson:keys:public": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:keys:sign": ep(KeysSignPayloadSchema, BytesLikeSchema),
	"hudson:keys:prove": ep(UnknownRecordSchema, UnknownRecordSchema),
	"hudson:keys:noise": ep(BytesLikeSchema, BytesLikeSchema),
	"hudson:keys:open": ep(KeysOpenPayloadSchema, BytesLikeSchema),
	"hudson:enrollment:identity": ep(OptionalPayloadSchema, Schema.NullOr(UnknownRecordSchema)),
	"hudson:enrollment:create-local": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:enrollment:issuer-request": ep(IdScopedPayloadSchema, UnknownRecordSchema),
	"hudson:enrollment:create-passkey": ep(IdScopedPayloadSchema, UnknownRecordSchema),
	"hudson:enrollment:confirm-device": ep(IdScopedPayloadSchema, UnknownRecordSchema),
	"hudson:enrollment:cancel-confirm-device": ep(IdScopedPayloadSchema, VoidResponseSchema),
	"hudson:enrollment:pair": ep(IdScopedPayloadSchema, UnknownRecordSchema),
	"hudson:enrollment:passkey": ep(IdScopedPayloadSchema, UnknownRecordSchema),
	"hudson:enrollment:cancel": ep(IdScopedPayloadSchema, VoidResponseSchema),
	"hudson:enrollment:clear": ep(OptionalPayloadSchema, VoidResponseSchema),
	"hudson:passkey:options": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:passkey:result": ep(UnknownRecordSchema, VoidResponseSchema),
	"hudson:control-plane:recovery": ep(
		ControlPlaneOriginPayloadSchema,
		Schema.Union([Schema.Literals(["configured", "cancelled"]), UnknownRecordSchema]),
	),
	"hudson:control-plane:check": ep(ControlPlaneOriginPayloadSchema, UnknownRecordSchema),
	"hudson:control-plane:connect": ep(ControlPlaneOriginPayloadSchema, UnknownRecordSchema),
	"hudson:control-plane:invite": ep(ControlPlaneInvitePayloadSchema, VoidResponseSchema),
	"hudson:control-plane:deploy": ep(ControlPlaneDeployPayloadSchema, UnknownRecordSchema),
	"hudson:control-plane:cancel": ep(IdScopedPayloadSchema, VoidResponseSchema),
	"hudson:notify:show": ep(NotifyShowPayloadSchema, VoidResponseSchema),
	"hudson:notify:badge": ep(NotifyBadgePayloadSchema, VoidResponseSchema),
	"hudson:notify:subscribe": ep(OptionalPayloadSchema, VoidResponseSchema),
	"hudson:notify:clear": ep(OptionalPayloadSchema, VoidResponseSchema),
	"hudson:notify:owns": ep(IdScopedPayloadSchema, BooleanResponseSchema),
	"hudson:notify:finish": ep(NotifyFinishPayloadSchema, VoidResponseSchema),
	"hudson:connector:open": ep(ConnectorOpenPayloadSchema, VoidResponseSchema),
	"hudson:connector:network": ep(OptionalPayloadSchema, VoidResponseSchema),
	"hudson:preview:attach": ep(PreviewAttachPayloadSchema, VoidResponseSchema),
	"hudson:preview:bounds": ep(PreviewBoundsPayloadSchema, VoidResponseSchema),
	"hudson:preview:visible": ep(PreviewVisiblePayloadSchema, VoidResponseSchema),
	"hudson:preview:dispose": ep(IdScopedPayloadSchema, VoidResponseSchema),
	"hudson:service:status": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:service:start": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:service:restart": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:service:install": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:service:update": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:service:logs": ep(OptionalPayloadSchema, VoidResponseSchema),
	"hudson:service:ssh-hosts": ep(
		OptionalPayloadSchema,
		Schema.Union([Schema.Array(UnknownRecordSchema), UnknownRecordSchema]),
	),
	"hudson:service:ssh-assess": ep(StringPayloadSchema, UnknownRecordSchema),
	"hudson:service:ssh-repair": ep(StringPayloadSchema, UnknownRecordSchema),
	"hudson:service:ssh-repair-host": ep(NonEmptyIdSchema, UnknownRecordSchema),
	"hudson:service:ssh-close": ep(StringPayloadSchema, VoidResponseSchema),
	"hudson:service:ssh-enrol": ep(StringPayloadSchema, UnknownRecordSchema),
	"hudson:service:ssh-install": ep(StringPayloadSchema, UnknownRecordSchema),
	"hudson:service:ssh-update": ep(StringPayloadSchema, UnknownRecordSchema),
	"hudson:service:ssh-can-remove": ep(NonEmptyIdSchema, BooleanResponseSchema),
	"hudson:service:ssh-remove": ep(NonEmptyIdSchema, VoidResponseSchema),
	"hudson:service:ssh-signin": ep(SshSignInPayloadSchema, UnknownRecordSchema),
	"hudson:service:ssh-callback": ep(SshCallbackPayloadSchema, VoidResponseSchema),
	"hudson:service:ssh-signin-cancel": ep(NonEmptyIdSchema, VoidResponseSchema),
	"hudson:service:ssh-prompt-answer": ep(SshPromptAnswerPayloadSchema, VoidResponseSchema),
	"hudson:service:ssh-linger": ep(SshLingerStartPayloadSchema, VoidResponseSchema),
	"hudson:service:ssh-linger-input": ep(SshLingerInputPayloadSchema, VoidResponseSchema),
	"hudson:service:ssh-linger-cancel": ep(NonEmptyIdSchema, VoidResponseSchema),
	"hudson:updates:state": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:updates:check": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:updates:install": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:updates:channel": ep(UpdateChannelSchema, UnknownRecordSchema),
	"hudson:files:folder": ep(
		OptionalPayloadSchema,
		Schema.NullOr(Schema.Struct({ path: NonEmptyIdSchema })),
	),
	"hudson:files:path": ep(StringPayloadSchema, VoidResponseSchema),
	"hudson:files:reveal": ep(StringPayloadSchema, VoidResponseSchema),
	"hudson:files:save": ep(FilesSaveOrOpenPayloadSchema, VoidResponseSchema),
	"hudson:files:open": ep(FilesSaveOrOpenPayloadSchema, VoidResponseSchema),
	"hudson:files:thread-export": ep(
		FilesThreadExportPayloadSchema,
		Schema.Literals(["saved", "cancelled"]),
	),
	"hudson:files:stream-open": ep(
		NonEmptyIdSchema,
		Schema.Union([
			Schema.Struct({ status: Schema.Literal("ready"), id: NonEmptyIdSchema }),
			Schema.Struct({ status: Schema.Literal("cancelled") }),
		]),
	),
	"hudson:files:stream-write": ep(FilesStreamWritePayloadSchema, VoidResponseSchema),
	"hudson:files:stream-close": ep(NonEmptyIdSchema, VoidResponseSchema),
	"hudson:files:stream-abort": ep(NonEmptyIdSchema, VoidResponseSchema),
	"hudson:app:info": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:app:local-author": ep(OptionalPayloadSchema, Schema.NullOr(UnknownRecordSchema)),
	"hudson:power:awake": ep(Schema.Boolean, VoidResponseSchema),
	"hudson:theme:set": ep(ThemeModePayloadSchema, VoidResponseSchema),
	"hudson:auth:listen": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:auth:close": ep(OptionalPayloadSchema, VoidResponseSchema),
	"hudson:auth:external": ep(NonEmptyIdSchema, VoidResponseSchema),
	"hudson:auth:subscribe": ep(OptionalPayloadSchema, VoidResponseSchema),
	"hudson:window:state": ep(OptionalPayloadSchema, UnknownRecordSchema),
	"hudson:window:sidebar": ep(Schema.Boolean, VoidResponseSchema),
	"hudson:window:commands": ep(
		Schema.Union([Schema.Array(UnknownRecordSchema), UnknownRecordSchema]),
		VoidResponseSchema,
	),
	"hudson:window:open": ep(NonEmptyIdSchema, VoidResponseSchema),
	"hudson:window:quit-preferences": ep(QuitPreferencesPayloadSchema, VoidResponseSchema),
	"hudson:window:zoom": ep(WindowZoomPayloadSchema, VoidResponseSchema),
	"hudson:whiteboard:request": ep(WhiteboardRequest, WhiteboardResponse),
};

const EVENT_CHANNEL_SCHEMAS: Readonly<Record<DesktopIpcEventChannel, AnyIpcSchema>> = {
	"hudson:auth:received": UnknownRecordSchema,
	"hudson:auth:shared": UnknownRecordSchema,
	"hudson:auth:link": Schema.Union([StringPayloadSchema, UnknownRecordSchema]),
	"hudson:window:fullscreen": Schema.Boolean,
	"hudson:window:command": NonEmptyIdSchema,
	"hudson:whiteboard:event": WhiteboardEvent,
	"hudson:connector:ready": OptionalPayloadSchema,
	"hudson:connector:lost": ConnectorLostEventSchema,
	"hudson:connector:port": ConnectorPortEventSchema,
	"hudson:updates:changed": UnknownRecordSchema,
	"hudson:notify:action": UnknownRecordSchema,
	"hudson:enrollment:progress": UnknownRecordSchema,
	"hudson:control-plane:deploy-progress": UnknownRecordSchema,
	"hudson:service:ssh-linger-output": SshLingerOutputEventSchema,
	"hudson:service:ssh-progress": UnknownRecordSchema,
	"hudson:service:ssh-prompt": UnknownRecordSchema,
};

export const DESKTOP_IPC_CHANNEL_REGISTRY: readonly DesktopIpcChannelRegistryEntry[] =
	DESKTOP_IPC_CHANNEL_TABLE.map((spec) => {
		if (spec.direction === "invoke") {
			const pair = INVOKE_CHANNEL_SCHEMAS[spec.channel as DesktopIpcInvokeChannel];
			return {
				...spec,
				payloadSchema: pair.payload,
				responseSchema: pair.response,
			};
		}
		return {
			...spec,
			payloadSchema: EVENT_CHANNEL_SCHEMAS[spec.channel as DesktopIpcEventChannel],
		};
	});

const REGISTRY_BY_CHANNEL: ReadonlyMap<DesktopIpcChannel, DesktopIpcChannelRegistryEntry> = new Map(
	DESKTOP_IPC_CHANNEL_REGISTRY.map((entry) => [entry.channel, entry]),
);

export interface DesktopIpcSenderFrame {
	readonly url: string;
	readonly isMainFrame: boolean;
	readonly frameRoutingId?: number;
	readonly processId?: number;
	readonly windowId?: string;
	readonly fromPreloadBridge?: boolean;
	readonly isPasskeyRegistrationFrame?: boolean;
}

export interface SenderFrameValidationPolicy {
	readonly appOrigin: string;
	readonly allowedOrigins?: readonly string[];
	readonly allowFileProtocol?: boolean;
	readonly passkeyOrigin?: string;
	readonly requirePreloadBridge?: boolean;
}

export interface ValidatedSenderFrame {
	readonly origin: string;
	readonly protocol: string;
	readonly isMainFrame: boolean;
	readonly windowId: string | undefined;
}

function parseTrustedUrl(raw: string): URL | null {
	if (raw.length === 0 || !URL.canParse(raw)) return null;
	const parsed = new URL(raw);
	if (parsed.username.length > 0 || parsed.password.length > 0) return null;
	return parsed;
}

function originMatches(candidate: URL, allowedRaw: string): boolean {
	const allowed = parseTrustedUrl(allowedRaw);
	if (allowed === null) return false;
	return candidate.protocol === allowed.protocol && candidate.host === allowed.host;
}

export function validateSenderFrame(
	frame: DesktopIpcSenderFrame | null | undefined,
	policy: SenderFrameValidationPolicy,
	channelSpec?: DesktopIpcChannelSpec,
): Effect.Effect<ValidatedSenderFrame, PlatformError> {
	// invariant(BP05/Desktop-IPC): reject untrusted iframes, external origins, and credentialed URLs before decoding IPC payloads.
	if (frame === null || frame === undefined) {
		return Effect.fail(
			makePlatformError("permission_denied", "Missing IPC sender frame.", {
				...(channelSpec !== undefined ? { channel: channelSpec.channel } : {}),
			}),
		);
	}
	if (policy.requirePreloadBridge === true && frame.fromPreloadBridge !== true) {
		return Effect.fail(
			makePlatformError("permission_denied", "IPC sender did not originate from preload bridge.", {
				...(channelSpec !== undefined ? { channel: channelSpec.channel } : {}),
			}),
		);
	}
	if (!frame.isMainFrame) {
		return Effect.fail(
			makePlatformError(
				"permission_denied",
				"Untrusted subframe IPC call rejected; only the main frame is permitted.",
				{
					...(channelSpec !== undefined ? { channel: channelSpec.channel } : {}),
					detail: frame.url,
				},
			),
		);
	}
	const parsed = parseTrustedUrl(frame.url);
	if (parsed === null || parsed.protocol === `${ARTIFACT_SCHEME}:`) {
		return Effect.fail(
			makePlatformError("permission_denied", "Invalid or restricted IPC sender URL.", {
				...(channelSpec !== undefined ? { channel: channelSpec.channel } : {}),
				detail: frame.url,
			}),
		);
	}

	const okFrame = (origin: string) =>
		Effect.succeed({
			origin,
			protocol: parsed.protocol,
			isMainFrame: true,
			windowId: frame.windowId,
		});
	if (channelSpec?.specialPreload === true) {
		const passkeyAllowed =
			policy.passkeyOrigin !== undefined &&
			frame.isPasskeyRegistrationFrame === true &&
			originMatches(parsed, policy.passkeyOrigin);
		if (passkeyAllowed) return okFrame(`${parsed.protocol}//${parsed.host}`);
	}
	if (parsed.protocol === "file:" && policy.allowFileProtocol === true) return okFrame("file://");
	const allowedOrigins = [policy.appOrigin, ...(policy.allowedOrigins ?? [])];
	if (allowedOrigins.some((allowed) => originMatches(parsed, allowed)))
		return okFrame(`${parsed.protocol}//${parsed.host}`);

	return Effect.fail(
		makePlatformError(
			"permission_denied",
			`Untrusted IPC sender origin "${parsed.protocol}//${parsed.host}" rejected.`,
			{
				...(channelSpec !== undefined ? { channel: channelSpec.channel } : {}),
				detail: frame.url,
			},
		),
	);
}

export type DesktopIpcHandler<TPayload = unknown, TResult = unknown> = (
	payload: TPayload,
	sender: ValidatedSenderFrame,
) => Effect.Effect<TResult, PlatformError>;

interface DesktopIpcRouterOptions {
	readonly os: PlatformOs;
	readonly serviceAvailable: boolean;
	readonly senderPolicy: SenderFrameValidationPolicy;
	readonly handlers?: Partial<Record<DesktopIpcInvokeChannel, DesktopIpcHandler>>;
	readonly onEventEmitted?: (
		message: DesktopIpcEventMessage,
		targetWindowId?: string,
	) => Effect.Effect<void>;
}

export interface DesktopIpcRouterService {
	readonly registry: readonly DesktopIpcChannelRegistryEntry[];
	readonly channelCount: number;
	readonly groupCount: number;
	readonly invokeChannelCount: number;
	readonly eventChannelCount: number;
	readonly validateSenderFrame: (
		frame: DesktopIpcSenderFrame | null | undefined,
		channel?: DesktopIpcChannel,
	) => Effect.Effect<ValidatedSenderFrame, PlatformError>;
	readonly registerHandler: (
		channel: DesktopIpcInvokeChannel,
		handler: DesktopIpcHandler,
	) => Effect.Effect<void, PlatformError>;
	readonly hasHandler: (channel: DesktopIpcInvokeChannel) => boolean;
	readonly invoke: <TResult = unknown>(
		channel: string,
		rawPayload: unknown,
		senderFrame: DesktopIpcSenderFrame | null | undefined,
	) => Effect.Effect<TResult, PlatformError>;
	readonly emitEvent: (
		channel: string,
		rawPayload: unknown,
		targetWindowId?: string,
	) => Effect.Effect<DesktopIpcEventMessage, PlatformError>;
	readonly subscribe: (
		channel: DesktopIpcEventChannel,
	) => Stream.Stream<DesktopIpcEventMessage, PlatformError>;
	readonly toDesktopIpcBridge: (senderFrame: DesktopIpcSenderFrame) => DesktopIpcBridgeService;
	readonly dispose: () => Effect.Effect<void>;
}

function decodeWithSchema(
	schema: AnyIpcSchema,
	value: unknown,
	channel: string,
	kind: "payload" | "response" | "event",
): Effect.Effect<unknown, PlatformError> {
	return Schema.decodeUnknownEffect(schema)(value).pipe(
		Effect.mapError((cause) =>
			makePlatformError(
				"bridge_failed",
				`Desktop IPC ${kind} schema validation failed for ${channel}.`,
				{ channel, detail: String(cause) },
			),
		),
	);
}

function buildProvisionalDebugSpec(nowMs: number, defaultWorkspace?: string) {
	const d = new Date(nowMs);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	const cwd =
		defaultWorkspace && defaultWorkspace.trim().length > 0 ? defaultWorkspace.trim() : "~";
	return {
		commandId: "thread.debug" as const,
		shortcut: "CmdOrCtrl+Shift+D" as const,
		threadId: `debug-${nowMs}`,
		title: `Debug ${hh}:${mm}`,
		hostId: "" as const,
		cwd,
		warp: null,
		setup: undefined,
		provisional: true as const,
		opensAtOnce: true as const,
	};
}

interface DefaultDesktopIpcHandlersOptions {
	readonly version?: string;
	readonly channel?: "stable" | "beta" | "nightly";
	readonly os?: PlatformOs;
	readonly daemon?: DaemonSidecarProcessPort;
	readonly onThemeChange?: (theme: "light" | "dark" | "system") => void;
	readonly onQuitPreferencesChange?: (prefs: {
		readonly confirmQuit: boolean;
		readonly keepInMenuBar: boolean;
	}) => void;
	readonly onConnectorOpen?: (request: {
		readonly kind: "directory" | "host" | "keeper" | "ssh";
		readonly key: string;
		readonly hostId?: string;
	}) => Effect.Effect<void, PlatformError>;
	readonly onConnectorNetwork?: (payload: unknown) => Effect.Effect<void, PlatformError>;
	readonly onWindowOpen?: (route: string) => Effect.Effect<void, PlatformError>;
	readonly onDebugThread?: (
		spec: ReturnType<typeof buildProvisionalDebugSpec>,
	) => Effect.Effect<void, PlatformError>;
	readonly defaultWorkspace?: string;
	readonly onWindowCommands?: (commands: unknown) => Effect.Effect<void, PlatformError>;
	readonly onWindowZoom?: (payload: unknown) => Effect.Effect<void, PlatformError>;
	readonly artifactProtocol?: ArtifactProtocolService | undefined;
	readonly browserDriver?: BrowserNativeViewDriver | undefined;
	readonly onAttachArtifact?:
		| ((artifact: AttachedArtifactWorldPayload) => Promise<void> | void)
		| undefined;
	readonly overrides?: Partial<Record<DesktopIpcInvokeChannel, DesktopIpcHandler>>;
}

const daemonStatus = (snap: {
	readonly status: string;
	readonly running: boolean;
	readonly pid: number | null;
	readonly socketPath: string | null;
	readonly hostId: string;
	readonly instanceId: string | null;
}) => ({
	state: snap.status,
	running: snap.running,
	pid: snap.pid,
	socketPath: snap.socketPath,
	hostId: snap.hostId,
	instanceId: snap.instanceId,
});

export function createDefaultDesktopIpcHandlers(
	options?: DefaultDesktopIpcHandlersOptions,
): Partial<Record<DesktopIpcInvokeChannel, DesktopIpcHandler>> {
	const version = options?.version ?? "1.0.0";
	const updateChannel: "stable" | "beta" | "nightly" = options?.channel ?? "stable";
	let sidebarOpen = true;
	const daemon = options?.daemon;
	const bound = <K extends DesktopIpcInvokeChannel>(
		channel: K,
		handler: DesktopIpcHandler | undefined,
	): Partial<Record<K, DesktopIpcHandler>> =>
		handler === undefined ? {} : ({ [channel]: handler } as Partial<Record<K, DesktopIpcHandler>>);
	const handleWindowOpen: DesktopIpcHandler | undefined =
		options?.onWindowOpen || options?.onDebugThread
			? (payload) =>
					Effect.gen(function* () {
						const route = payload as string;
						if (route === "/new?debug=1" || route === "thread.debug") {
							const nowMs = yield* Clock.currentTimeMillis;
							const spec = buildProvisionalDebugSpec(nowMs, options?.defaultWorkspace);
							if (options?.onDebugThread) yield* options.onDebugThread(spec);
							else if (options?.onWindowOpen) yield* options.onWindowOpen("/new?debug=1");
							return undefined;
						}
						if (options?.onWindowOpen) yield* options.onWindowOpen(route);
						return undefined;
					})
			: undefined;
	const previewOps =
		options?.browserDriver || options?.artifactProtocol || options?.onAttachArtifact
			? bindDesktopPreviewIpcHandlers({
					browserDriver: options?.browserDriver,
					buildWorldSource: buildIsolatedPreviewWorldSource,
					onAttachArtifact: options?.onAttachArtifact,
					onDisposeSession: options?.artifactProtocol?.disposeSession,
				})
			: {};
	return {
		"hudson:app:info": () =>
			Effect.succeed({
				kind: "desktop",
				version,
				channel: updateChannel,
				os: options?.os ?? "macos",
				bridgeVersion: DESKTOP_IPC_BRIDGE_VERSION,
			}),
		"hudson:window:state": () => Effect.succeed({ sidebar: sidebarOpen, fullscreen: false }),
		"hudson:window:sidebar": (payload) =>
			Effect.sync(() => {
				sidebarOpen = payload as boolean;
				return undefined;
			}),
		...bound(
			"hudson:connector:open",
			options?.onConnectorOpen &&
				((payload) =>
					options.onConnectorOpen?.(
						payload as {
							readonly kind: "directory" | "host" | "keeper" | "ssh";
							readonly key: string;
							readonly hostId?: string;
						},
					) ?? Effect.void),
		),
		...bound(
			"hudson:connector:network",
			options?.onConnectorNetwork &&
				((payload) => options.onConnectorNetwork?.(payload) ?? Effect.void),
		),
		...bound(
			"hudson:service:status",
			daemon && (() => daemon.snapshot().pipe(Effect.map(daemonStatus))),
		),
		...bound(
			"hudson:service:start",
			daemon && (() => daemon.ensureRunning().pipe(Effect.map(daemonStatus))),
		),
		...bound(
			"hudson:service:restart",
			daemon &&
				(() =>
					daemon.stopExplicitly().pipe(
						Effect.andThen(() => daemon.ensureRunning()),
						Effect.map(daemonStatus),
					)),
		),
		...bound(
			"hudson:theme:set",
			options?.onThemeChange &&
				((payload) =>
					Effect.sync(() => {
						options.onThemeChange?.(
							typeof payload === "string"
								? (payload as "light" | "dark" | "system")
								: (payload as { readonly theme: "light" | "dark" | "system" }).theme,
						);
						return undefined;
					})),
		),
		...bound(
			"hudson:window:commands",
			options?.onWindowCommands &&
				((payload) => options.onWindowCommands?.(payload) ?? Effect.void),
		),
		...bound("hudson:window:open", handleWindowOpen),
		...bound(
			"hudson:window:quit-preferences",
			options?.onQuitPreferencesChange &&
				((payload) =>
					Effect.sync(() => {
						options.onQuitPreferencesChange?.(
							payload as { readonly confirmQuit: boolean; readonly keepInMenuBar: boolean },
						);
						return undefined;
					})),
		),
		...bound(
			"hudson:window:zoom",
			options?.onWindowZoom && ((payload) => options.onWindowZoom?.(payload) ?? Effect.void),
		),
		...previewOps,
		...options?.overrides,
	};
}

export function createDesktopIpcRouter(
	options: DesktopIpcRouterOptions,
): Effect.Effect<DesktopIpcRouterService> {
	return Effect.gen(function* () {
		const eventsPubSub = yield* PubSub.unbounded<DesktopIpcEventMessage>();
		const handlers = new Map<DesktopIpcInvokeChannel, DesktopIpcHandler>();
		if (options.handlers !== undefined) {
			for (const [channel, handler] of Object.entries(options.handlers)) {
				if (handler !== undefined) {
					handlers.set(channel as DesktopIpcInvokeChannel, handler);
				}
			}
		}

		const validateFrameForChannel = (
			frame: DesktopIpcSenderFrame | null | undefined,
			channel?: DesktopIpcChannel,
		): Effect.Effect<ValidatedSenderFrame, PlatformError> => {
			const spec = channel !== undefined ? REGISTRY_BY_CHANNEL.get(channel) : undefined;
			return validateSenderFrame(frame, options.senderPolicy, spec);
		};

		const invoke = <TResult = unknown>(
			channel: string,
			rawPayload: unknown,
			senderFrame: DesktopIpcSenderFrame | null | undefined,
		): Effect.Effect<TResult, PlatformError> =>
			Effect.gen(function* () {
				const spec = yield* validateDesktopIpcChannel(channel, "invoke");
				const validatedSender = yield* validateSenderFrame(senderFrame, options.senderPolicy, spec);

				if (options.os === "windows" && !spec.windowsSupported)
					return yield* Effect.fail(
						makePlatformError(
							"unsupported",
							`Desktop IPC channel ${spec.channel} is not supported on Windows remote shell.`,
							{ channel: spec.channel },
						),
					);
				if (spec.requiresService && !options.serviceAvailable)
					return yield* Effect.fail(
						makePlatformError(
							"unavailable",
							`Desktop IPC channel ${spec.channel} requires the local daemon service.`,
							{ channel: spec.channel },
						),
					);
				const entry = REGISTRY_BY_CHANNEL.get(spec.channel);
				if (entry === undefined || entry.responseSchema === undefined)
					return yield* Effect.fail(
						makePlatformError(
							"invalid_channel",
							`Missing schema registration for channel ${spec.channel}.`,
							{ channel: spec.channel },
						),
					);
				const decodedPayload = yield* decodeWithSchema(
					entry.payloadSchema,
					rawPayload,
					spec.channel,
					"payload",
				);
				const handler = handlers.get(spec.channel as DesktopIpcInvokeChannel);
				if (handler === undefined)
					return yield* Effect.fail(
						makePlatformError(
							"unavailable",
							`No handler registered for Desktop IPC channel ${spec.channel}.`,
							{ channel: spec.channel },
						),
					);
				const rawResult = yield* handler(decodedPayload, validatedSender);
				return (yield* decodeWithSchema(
					entry.responseSchema,
					rawResult,
					spec.channel,
					"response",
				)) as TResult;
			});

		const emitEvent = (
			channel: string,
			rawPayload: unknown,
			targetWindowId?: string,
		): Effect.Effect<DesktopIpcEventMessage, PlatformError> =>
			Effect.gen(function* () {
				const spec = yield* validateDesktopIpcChannel(channel, "event");
				const entry = REGISTRY_BY_CHANNEL.get(spec.channel);
				if (entry === undefined)
					return yield* Effect.fail(
						makePlatformError(
							"invalid_channel",
							`Missing schema registration for event channel ${spec.channel}.`,
							{ channel: spec.channel },
						),
					);
				const decodedPayload = yield* decodeWithSchema(
					entry.payloadSchema,
					rawPayload,
					spec.channel,
					"event",
				);
				const receivedAtMs = yield* Clock.currentTimeMillis;
				const message: DesktopIpcEventMessage = {
					channel: spec.channel as DesktopIpcEventChannel,
					payload: decodedPayload,
					receivedAtMs,
				};
				yield* PubSub.publish(eventsPubSub, message);
				if (options.onEventEmitted !== undefined)
					yield* options.onEventEmitted(message, targetWindowId);
				return message;
			});

		const subscribe = (
			channel: DesktopIpcEventChannel,
		): Stream.Stream<DesktopIpcEventMessage, PlatformError> =>
			Stream.fromEffect(validateDesktopIpcChannel(channel, "event")).pipe(
				Stream.flatMap(() =>
					Stream.fromPubSub(eventsPubSub).pipe(Stream.filter((msg) => msg.channel === channel)),
				),
			);

		const toDesktopIpcBridge = (senderFrame: DesktopIpcSenderFrame): DesktopIpcBridgeService => ({
			bridgeVersion: DESKTOP_IPC_BRIDGE_VERSION,
			isAvailable: () => Effect.succeed(true),
			validateChannel: validateDesktopIpcChannel,
			invoke: <TResult = unknown>(channel: DesktopIpcInvokeChannel, payload?: unknown) =>
				invoke<TResult>(channel, payload, senderFrame),
			subscribe,
			publishEvent: (channel: DesktopIpcEventChannel, payload: unknown) =>
				emitEvent(channel, payload).pipe(Effect.asVoid),
			supportedCarriers: (os: PlatformOs, serviceAvailable: boolean): readonly DesktopCarrier[] =>
				desktopSupportedCarriers(os, serviceAvailable),
			titleBarInset: (
				os: PlatformOs,
				sidebarOpen: boolean,
				fullscreen: boolean,
			): DesktopTitleBarInset => desktopTitleBarInset(os, sidebarOpen, fullscreen),
		});

		return {
			registry: DESKTOP_IPC_CHANNEL_REGISTRY,
			channelCount: DESKTOP_IPC_CHANNELS.length,
			groupCount: DESKTOP_IPC_GROUPS.length,
			invokeChannelCount: DESKTOP_IPC_INVOKE_CHANNELS.length,
			eventChannelCount: DESKTOP_IPC_EVENT_CHANNELS.length,
			validateSenderFrame: validateFrameForChannel,
			registerHandler: (channel, handler) =>
				validateDesktopIpcChannel(channel, "invoke").pipe(
					Effect.andThen(
						Effect.sync(() => {
							handlers.set(channel, handler);
						}),
					),
				),
			hasHandler: (channel) => handlers.has(channel),
			invoke,
			emitEvent,
			subscribe,
			toDesktopIpcBridge,
			dispose: () => PubSub.shutdown(eventsPubSub),
		};
	});
}

export {
	DESKTOP_IPC_CHANNELS,
	DESKTOP_IPC_EVENT_CHANNELS,
	DESKTOP_IPC_EVENT_GROUPS,
	DESKTOP_IPC_GROUPS,
	DESKTOP_IPC_INVOKE_CHANNELS,
	DESKTOP_IPC_INVOKE_GROUPS,
};
