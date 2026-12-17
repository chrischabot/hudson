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
	Schema.Struct({
		id: NonEmptyIdSchema,
		title: Schema.String,
	}),
	[UnknownRecordSchema],
);

const NotifyBadgePayloadSchema = Schema.Union([
	Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	Schema.Struct({ count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
]);

const NotifyFinishPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	review: Schema.Boolean,
});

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

const SshLingerInputPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	text: Schema.String,
});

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

const INVOKE_CHANNEL_SCHEMAS: Readonly<
	Record<
		DesktopIpcInvokeChannel,
		{ readonly payload: AnyIpcSchema; readonly response: AnyIpcSchema }
	>
> = {
	"hudson:keys:public": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:keys:sign": { payload: KeysSignPayloadSchema, response: BytesLikeSchema },
	"hudson:keys:prove": { payload: UnknownRecordSchema, response: UnknownRecordSchema },
	"hudson:keys:noise": { payload: BytesLikeSchema, response: BytesLikeSchema },
	"hudson:keys:open": { payload: KeysOpenPayloadSchema, response: BytesLikeSchema },

	"hudson:enrollment:identity": {
		payload: OptionalPayloadSchema,
		response: Schema.NullOr(UnknownRecordSchema),
	},
	"hudson:enrollment:create-local": {
		payload: OptionalPayloadSchema,
		response: UnknownRecordSchema,
	},
	"hudson:enrollment:issuer-request": {
		payload: IdScopedPayloadSchema,
		response: UnknownRecordSchema,
	},
	"hudson:enrollment:create-passkey": {
		payload: IdScopedPayloadSchema,
		response: UnknownRecordSchema,
	},
	"hudson:enrollment:confirm-device": {
		payload: IdScopedPayloadSchema,
		response: UnknownRecordSchema,
	},
	"hudson:enrollment:cancel-confirm-device": {
		payload: IdScopedPayloadSchema,
		response: VoidResponseSchema,
	},
	"hudson:enrollment:pair": { payload: IdScopedPayloadSchema, response: UnknownRecordSchema },
	"hudson:enrollment:passkey": { payload: IdScopedPayloadSchema, response: UnknownRecordSchema },
	"hudson:enrollment:cancel": { payload: IdScopedPayloadSchema, response: VoidResponseSchema },
	"hudson:enrollment:clear": { payload: OptionalPayloadSchema, response: VoidResponseSchema },

	"hudson:passkey:options": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:passkey:result": { payload: UnknownRecordSchema, response: VoidResponseSchema },

	"hudson:control-plane:recovery": {
		payload: ControlPlaneOriginPayloadSchema,
		response: Schema.Union([Schema.Literals(["configured", "cancelled"]), UnknownRecordSchema]),
	},
	"hudson:control-plane:check": {
		payload: ControlPlaneOriginPayloadSchema,
		response: UnknownRecordSchema,
	},
	"hudson:control-plane:connect": {
		payload: ControlPlaneOriginPayloadSchema,
		response: UnknownRecordSchema,
	},
	"hudson:control-plane:invite": {
		payload: ControlPlaneInvitePayloadSchema,
		response: VoidResponseSchema,
	},
	"hudson:control-plane:deploy": {
		payload: ControlPlaneDeployPayloadSchema,
		response: UnknownRecordSchema,
	},
	"hudson:control-plane:cancel": { payload: IdScopedPayloadSchema, response: VoidResponseSchema },

	"hudson:notify:show": { payload: NotifyShowPayloadSchema, response: VoidResponseSchema },
	"hudson:notify:badge": { payload: NotifyBadgePayloadSchema, response: VoidResponseSchema },
	"hudson:notify:subscribe": { payload: OptionalPayloadSchema, response: VoidResponseSchema },
	"hudson:notify:clear": { payload: OptionalPayloadSchema, response: VoidResponseSchema },
	"hudson:notify:owns": { payload: IdScopedPayloadSchema, response: BooleanResponseSchema },
	"hudson:notify:finish": { payload: NotifyFinishPayloadSchema, response: VoidResponseSchema },

	"hudson:connector:open": { payload: ConnectorOpenPayloadSchema, response: VoidResponseSchema },
	"hudson:connector:network": { payload: OptionalPayloadSchema, response: VoidResponseSchema },

	"hudson:preview:attach": { payload: PreviewAttachPayloadSchema, response: VoidResponseSchema },
	"hudson:preview:bounds": { payload: PreviewBoundsPayloadSchema, response: VoidResponseSchema },
	"hudson:preview:visible": { payload: PreviewVisiblePayloadSchema, response: VoidResponseSchema },
	"hudson:preview:dispose": { payload: IdScopedPayloadSchema, response: VoidResponseSchema },

	"hudson:service:status": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:start": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:restart": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:install": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:update": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:logs": { payload: OptionalPayloadSchema, response: VoidResponseSchema },

	"hudson:service:ssh-hosts": {
		payload: OptionalPayloadSchema,
		response: Schema.Union([Schema.Array(UnknownRecordSchema), UnknownRecordSchema]),
	},
	"hudson:service:ssh-assess": { payload: StringPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:ssh-repair": { payload: StringPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:ssh-repair-host": { payload: NonEmptyIdSchema, response: UnknownRecordSchema },
	"hudson:service:ssh-close": { payload: StringPayloadSchema, response: VoidResponseSchema },
	"hudson:service:ssh-enrol": { payload: StringPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:ssh-install": { payload: StringPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:ssh-update": { payload: StringPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:ssh-can-remove": { payload: NonEmptyIdSchema, response: BooleanResponseSchema },
	"hudson:service:ssh-remove": { payload: NonEmptyIdSchema, response: VoidResponseSchema },
	"hudson:service:ssh-signin": { payload: SshSignInPayloadSchema, response: UnknownRecordSchema },
	"hudson:service:ssh-callback": {
		payload: SshCallbackPayloadSchema,
		response: VoidResponseSchema,
	},
	"hudson:service:ssh-signin-cancel": { payload: NonEmptyIdSchema, response: VoidResponseSchema },
	"hudson:service:ssh-prompt-answer": {
		payload: SshPromptAnswerPayloadSchema,
		response: VoidResponseSchema,
	},
	"hudson:service:ssh-linger": {
		payload: SshLingerStartPayloadSchema,
		response: VoidResponseSchema,
	},
	"hudson:service:ssh-linger-input": {
		payload: SshLingerInputPayloadSchema,
		response: VoidResponseSchema,
	},
	"hudson:service:ssh-linger-cancel": { payload: NonEmptyIdSchema, response: VoidResponseSchema },

	"hudson:updates:state": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:updates:check": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:updates:install": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:updates:channel": { payload: UpdateChannelSchema, response: UnknownRecordSchema },

	"hudson:files:folder": {
		payload: OptionalPayloadSchema,
		response: Schema.NullOr(Schema.Struct({ path: NonEmptyIdSchema })),
	},
	"hudson:files:path": { payload: StringPayloadSchema, response: VoidResponseSchema },
	"hudson:files:reveal": { payload: StringPayloadSchema, response: VoidResponseSchema },
	"hudson:files:save": { payload: FilesSaveOrOpenPayloadSchema, response: VoidResponseSchema },
	"hudson:files:open": { payload: FilesSaveOrOpenPayloadSchema, response: VoidResponseSchema },
	"hudson:files:thread-export": {
		payload: FilesThreadExportPayloadSchema,
		response: Schema.Literals(["saved", "cancelled"]),
	},
	"hudson:files:stream-open": {
		payload: NonEmptyIdSchema,
		response: Schema.Union([
			Schema.Struct({ status: Schema.Literal("ready"), id: NonEmptyIdSchema }),
			Schema.Struct({ status: Schema.Literal("cancelled") }),
		]),
	},
	"hudson:files:stream-write": {
		payload: FilesStreamWritePayloadSchema,
		response: VoidResponseSchema,
	},
	"hudson:files:stream-close": { payload: NonEmptyIdSchema, response: VoidResponseSchema },
	"hudson:files:stream-abort": { payload: NonEmptyIdSchema, response: VoidResponseSchema },

	"hudson:app:info": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:app:local-author": {
		payload: OptionalPayloadSchema,
		response: Schema.NullOr(UnknownRecordSchema),
	},
	"hudson:power:awake": { payload: Schema.Boolean, response: VoidResponseSchema },
	"hudson:theme:set": { payload: ThemeModePayloadSchema, response: VoidResponseSchema },

	"hudson:auth:listen": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:auth:close": { payload: OptionalPayloadSchema, response: VoidResponseSchema },
	"hudson:auth:external": { payload: NonEmptyIdSchema, response: VoidResponseSchema },
	"hudson:auth:subscribe": { payload: OptionalPayloadSchema, response: VoidResponseSchema },

	"hudson:window:state": { payload: OptionalPayloadSchema, response: UnknownRecordSchema },
	"hudson:window:sidebar": { payload: Schema.Boolean, response: VoidResponseSchema },
	"hudson:window:commands": {
		payload: Schema.Union([Schema.Array(UnknownRecordSchema), UnknownRecordSchema]),
		response: VoidResponseSchema,
	},
	"hudson:window:open": { payload: NonEmptyIdSchema, response: VoidResponseSchema },
	"hudson:window:quit-preferences": {
		payload: QuitPreferencesPayloadSchema,
		response: VoidResponseSchema,
	},
	"hudson:window:zoom": { payload: WindowZoomPayloadSchema, response: VoidResponseSchema },
	"hudson:whiteboard:request": { payload: WhiteboardRequest, response: WhiteboardResponse },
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
	if (parsed === null) {
		return Effect.fail(
			makePlatformError("permission_denied", "Invalid or credentialed IPC sender URL.", {
				...(channelSpec !== undefined ? { channel: channelSpec.channel } : {}),
				detail: frame.url,
			}),
		);
	}

	if (channelSpec?.specialPreload === true) {
		const passkeyAllowed =
			policy.passkeyOrigin !== undefined &&
			frame.isPasskeyRegistrationFrame === true &&
			originMatches(parsed, policy.passkeyOrigin);
		if (passkeyAllowed) {
			return Effect.succeed({
				origin: `${parsed.protocol}//${parsed.host}`,
				protocol: parsed.protocol,
				isMainFrame: true,
				windowId: frame.windowId,
			});
		}
	}

	if (parsed.protocol === "file:" && policy.allowFileProtocol === true) {
		return Effect.succeed({
			origin: "file://",
			protocol: parsed.protocol,
			isMainFrame: true,
			windowId: frame.windowId,
		});
	}

	const allowedOrigins = [policy.appOrigin, ...(policy.allowedOrigins ?? [])];
	if (allowedOrigins.some((allowed) => originMatches(parsed, allowed))) {
		return Effect.succeed({
			origin: `${parsed.protocol}//${parsed.host}`,
			protocol: parsed.protocol,
			isMainFrame: true,
			windowId: frame.windowId,
		});
	}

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
	readonly onWindowCommands?: (commands: unknown) => Effect.Effect<void, PlatformError>;
	readonly onWindowZoom?: (payload: unknown) => Effect.Effect<void, PlatformError>;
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
		...bound(
			"hudson:window:open",
			options?.onWindowOpen &&
				((payload) => options.onWindowOpen?.(payload as string) ?? Effect.void),
		),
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

				if (options.os === "windows" && !spec.windowsSupported) {
					return yield* Effect.fail(
						makePlatformError(
							"unsupported",
							`Desktop IPC channel ${spec.channel} is not supported on Windows remote shell.`,
							{ channel: spec.channel },
						),
					);
				}
				if (spec.requiresService && !options.serviceAvailable) {
					return yield* Effect.fail(
						makePlatformError(
							"unavailable",
							`Desktop IPC channel ${spec.channel} requires the local daemon service.`,
							{ channel: spec.channel },
						),
					);
				}

				const entry = REGISTRY_BY_CHANNEL.get(spec.channel);
				if (entry === undefined || entry.responseSchema === undefined) {
					return yield* Effect.fail(
						makePlatformError(
							"invalid_channel",
							`Missing schema registration for channel ${spec.channel}.`,
							{ channel: spec.channel },
						),
					);
				}

				const decodedPayload = yield* decodeWithSchema(
					entry.payloadSchema,
					rawPayload,
					spec.channel,
					"payload",
				);

				const handler = handlers.get(spec.channel as DesktopIpcInvokeChannel);
				if (handler === undefined) {
					return yield* Effect.fail(
						makePlatformError(
							"unavailable",
							`No handler registered for Desktop IPC channel ${spec.channel}.`,
							{ channel: spec.channel },
						),
					);
				}

				const rawResult = yield* handler(decodedPayload, validatedSender);
				const decodedResult = yield* decodeWithSchema(
					entry.responseSchema,
					rawResult,
					spec.channel,
					"response",
				);
				return decodedResult as TResult;
			});

		const emitEvent = (
			channel: string,
			rawPayload: unknown,
			targetWindowId?: string,
		): Effect.Effect<DesktopIpcEventMessage, PlatformError> =>
			Effect.gen(function* () {
				const spec = yield* validateDesktopIpcChannel(channel, "event");
				const entry = REGISTRY_BY_CHANNEL.get(spec.channel);
				if (entry === undefined) {
					return yield* Effect.fail(
						makePlatformError(
							"invalid_channel",
							`Missing schema registration for event channel ${spec.channel}.`,
							{ channel: spec.channel },
						),
					);
				}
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
				if (options.onEventEmitted !== undefined) {
					yield* options.onEventEmitted(message, targetWindowId);
				}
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
