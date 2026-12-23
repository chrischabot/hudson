import { NonNegativeInt } from "@hudson/protocol/ids";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import type { PlatformOs } from "./capabilities.ts";
import { makePlatformError, type PlatformError } from "./errors.ts";

export const DESKTOP_IPC_BRIDGE_VERSION = 1 as const;
export const DESKTOP_BRIDGE_GLOBAL_KEY = "hudsonDesktop" as const;
export const DESKTOP_SANDBOX_ORIGIN = "hudson-mcp://sandbox" as const;
export const DESKTOP_PORT_CORRELATION_KEY_LENGTH = 36 as const;
export const ROOM_AHEAD_KEEP_MS = 30_000 as const;
export const DESKTOP_TITLEBAR_MAC_CLOSED_SIDEBAR_LEFT_PX = 78 as const;
export const DESKTOP_TITLEBAR_NON_MAC_RIGHT_PX = 138 as const;
export const DESKTOP_TITLEBAR_HEIGHT_PX = 32 as const;

export const DESKTOP_IPC_INVOKE_GROUPS = [
	"keys",
	"enrollment",
	"passkey",
	"control-plane",
	"notify",
	"connector",
	"previews",
	"service-local",
	"service-ssh",
	"updates",
	"files",
	"app-power-theme",
	"auth",
	"window",
	"whiteboard",
] as const;

export const DESKTOP_IPC_EVENT_GROUPS = [
	"auth-events",
	"window-events",
	"whiteboard-events",
	"connector-events",
	"lifecycle-events",
	"service-ssh-events",
] as const;

export const DESKTOP_IPC_GROUPS = [
	...DESKTOP_IPC_INVOKE_GROUPS,
	...DESKTOP_IPC_EVENT_GROUPS,
] as const;

export const DesktopIpcGroupSchema = Schema.Literals(DESKTOP_IPC_GROUPS);
export type DesktopIpcGroup = Schema.Schema.Type<typeof DesktopIpcGroupSchema>;

export const DesktopIpcDirectionSchema = Schema.Literals(["invoke", "event"]);
export type DesktopIpcDirection = Schema.Schema.Type<typeof DesktopIpcDirectionSchema>;

export const DESKTOP_IPC_INVOKE_CHANNELS = [
	"hudson:keys:public",
	"hudson:keys:sign",
	"hudson:keys:prove",
	"hudson:keys:noise",
	"hudson:keys:open",
	"hudson:enrollment:identity",
	"hudson:enrollment:create-local",
	"hudson:enrollment:issuer-request",
	"hudson:enrollment:create-passkey",
	"hudson:enrollment:confirm-device",
	"hudson:enrollment:cancel-confirm-device",
	"hudson:enrollment:pair",
	"hudson:enrollment:passkey",
	"hudson:enrollment:cancel",
	"hudson:enrollment:clear",
	"hudson:passkey:options",
	"hudson:passkey:result",
	"hudson:control-plane:recovery",
	"hudson:control-plane:check",
	"hudson:control-plane:connect",
	"hudson:control-plane:invite",
	"hudson:control-plane:deploy",
	"hudson:control-plane:cancel",
	"hudson:notify:show",
	"hudson:notify:badge",
	"hudson:notify:subscribe",
	"hudson:notify:clear",
	"hudson:notify:owns",
	"hudson:notify:finish",
	"hudson:connector:open",
	"hudson:connector:network",
	"hudson:preview:attach",
	"hudson:preview:bounds",
	"hudson:preview:visible",
	"hudson:preview:dispose",
	"hudson:service:status",
	"hudson:service:start",
	"hudson:service:restart",
	"hudson:service:install",
	"hudson:service:update",
	"hudson:service:logs",
	"hudson:service:ssh-hosts",
	"hudson:service:ssh-assess",
	"hudson:service:ssh-repair",
	"hudson:service:ssh-repair-host",
	"hudson:service:ssh-close",
	"hudson:service:ssh-enrol",
	"hudson:service:ssh-install",
	"hudson:service:ssh-update",
	"hudson:service:ssh-can-remove",
	"hudson:service:ssh-remove",
	"hudson:service:ssh-signin",
	"hudson:service:ssh-callback",
	"hudson:service:ssh-signin-cancel",
	"hudson:service:ssh-prompt-answer",
	"hudson:service:ssh-linger",
	"hudson:service:ssh-linger-input",
	"hudson:service:ssh-linger-cancel",
	"hudson:updates:state",
	"hudson:updates:check",
	"hudson:updates:install",
	"hudson:updates:channel",
	"hudson:files:folder",
	"hudson:files:path",
	"hudson:files:reveal",
	"hudson:files:save",
	"hudson:files:open",
	"hudson:files:thread-export",
	"hudson:files:stream-open",
	"hudson:files:stream-write",
	"hudson:files:stream-close",
	"hudson:files:stream-abort",
	"hudson:app:info",
	"hudson:app:local-author",
	"hudson:power:awake",
	"hudson:theme:set",
	"hudson:auth:listen",
	"hudson:auth:close",
	"hudson:auth:external",
	"hudson:auth:subscribe",
	"hudson:window:state",
	"hudson:window:sidebar",
	"hudson:window:commands",
	"hudson:window:open",
	"hudson:window:quit-preferences",
	"hudson:window:zoom",
	"hudson:window:ahead",
	"hudson:whiteboard:request",
] as const;

export const DESKTOP_IPC_EVENT_CHANNELS = [
	"hudson:auth:received",
	"hudson:auth:shared",
	"hudson:auth:link",
	"hudson:window:fullscreen",
	"hudson:window:command",
	"hudson:whiteboard:event",
	"hudson:connector:ready",
	"hudson:connector:lost",
	"hudson:connector:port",
	"hudson:updates:changed",
	"hudson:notify:action",
	"hudson:enrollment:progress",
	"hudson:control-plane:deploy-progress",
	"hudson:service:ssh-linger-output",
	"hudson:service:ssh-progress",
	"hudson:service:ssh-prompt",
] as const;

export const DESKTOP_IPC_CHANNELS = [
	...DESKTOP_IPC_INVOKE_CHANNELS,
	...DESKTOP_IPC_EVENT_CHANNELS,
] as const;

export const DesktopIpcInvokeChannelSchema = Schema.Literals(DESKTOP_IPC_INVOKE_CHANNELS);
export type DesktopIpcInvokeChannel = Schema.Schema.Type<typeof DesktopIpcInvokeChannelSchema>;

export const DesktopIpcEventChannelSchema = Schema.Literals(DESKTOP_IPC_EVENT_CHANNELS);
export type DesktopIpcEventChannel = Schema.Schema.Type<typeof DesktopIpcEventChannelSchema>;

export const DesktopIpcChannelSchema = Schema.Literals(DESKTOP_IPC_CHANNELS);
export type DesktopIpcChannel = Schema.Schema.Type<typeof DesktopIpcChannelSchema>;

export interface DesktopIpcChannelSpec {
	readonly channel: DesktopIpcChannel;
	readonly group: DesktopIpcGroup;
	readonly direction: DesktopIpcDirection;
	readonly requiresService: boolean;
	readonly windowsSupported: boolean;
	readonly specialPreload: boolean;
}

function spec(
	channel: DesktopIpcChannel,
	group: DesktopIpcGroup,
	direction: DesktopIpcDirection,
	options?: {
		readonly requiresService?: boolean;
		readonly windowsSupported?: boolean;
		readonly specialPreload?: boolean;
	},
): DesktopIpcChannelSpec {
	return {
		channel,
		group,
		direction,
		requiresService: options?.requiresService ?? false,
		windowsSupported: options?.windowsSupported ?? true,
		specialPreload: options?.specialPreload ?? false,
	};
}

export const DESKTOP_IPC_CHANNEL_TABLE: readonly DesktopIpcChannelSpec[] = [
	spec("hudson:keys:public", "keys", "invoke"),
	spec("hudson:keys:sign", "keys", "invoke"),
	spec("hudson:keys:prove", "keys", "invoke"),
	spec("hudson:keys:noise", "keys", "invoke"),
	spec("hudson:keys:open", "keys", "invoke"),

	spec("hudson:enrollment:identity", "enrollment", "invoke"),
	spec("hudson:enrollment:create-local", "enrollment", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:enrollment:issuer-request", "enrollment", "invoke"),
	spec("hudson:enrollment:create-passkey", "enrollment", "invoke"),
	spec("hudson:enrollment:confirm-device", "enrollment", "invoke"),
	spec("hudson:enrollment:cancel-confirm-device", "enrollment", "invoke"),
	spec("hudson:enrollment:pair", "enrollment", "invoke"),
	spec("hudson:enrollment:passkey", "enrollment", "invoke"),
	spec("hudson:enrollment:cancel", "enrollment", "invoke"),
	spec("hudson:enrollment:clear", "enrollment", "invoke"),

	spec("hudson:passkey:options", "passkey", "invoke", { specialPreload: true }),
	spec("hudson:passkey:result", "passkey", "invoke", { specialPreload: true }),

	spec("hudson:control-plane:recovery", "control-plane", "invoke"),
	spec("hudson:control-plane:check", "control-plane", "invoke"),
	spec("hudson:control-plane:connect", "control-plane", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:control-plane:invite", "control-plane", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:control-plane:deploy", "control-plane", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:control-plane:cancel", "control-plane", "invoke"),

	spec("hudson:notify:show", "notify", "invoke"),
	spec("hudson:notify:badge", "notify", "invoke"),
	spec("hudson:notify:subscribe", "notify", "invoke"),
	spec("hudson:notify:clear", "notify", "invoke"),
	spec("hudson:notify:owns", "notify", "invoke"),
	spec("hudson:notify:finish", "notify", "invoke"),

	spec("hudson:connector:open", "connector", "invoke"),
	spec("hudson:connector:network", "connector", "invoke"),

	spec("hudson:preview:attach", "previews", "invoke"),
	spec("hudson:preview:bounds", "previews", "invoke"),
	spec("hudson:preview:visible", "previews", "invoke"),
	spec("hudson:preview:dispose", "previews", "invoke"),

	spec("hudson:service:status", "service-local", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:start", "service-local", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:restart", "service-local", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:install", "service-local", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:update", "service-local", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:logs", "service-local", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),

	spec("hudson:service:ssh-hosts", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-assess", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-repair", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-repair-host", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-close", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-enrol", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-install", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-update", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-can-remove", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-remove", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-signin", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-callback", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-signin-cancel", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-prompt-answer", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-linger", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-linger-input", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-linger-cancel", "service-ssh", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),

	spec("hudson:updates:state", "updates", "invoke"),
	spec("hudson:updates:check", "updates", "invoke"),
	spec("hudson:updates:install", "updates", "invoke"),
	spec("hudson:updates:channel", "updates", "invoke"),

	spec("hudson:files:folder", "files", "invoke"),
	spec("hudson:files:path", "files", "invoke"),
	spec("hudson:files:reveal", "files", "invoke"),
	spec("hudson:files:save", "files", "invoke"),
	spec("hudson:files:open", "files", "invoke"),
	spec("hudson:files:thread-export", "files", "invoke", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:files:stream-open", "files", "invoke"),
	spec("hudson:files:stream-write", "files", "invoke"),
	spec("hudson:files:stream-close", "files", "invoke"),
	spec("hudson:files:stream-abort", "files", "invoke"),

	spec("hudson:app:info", "app-power-theme", "invoke"),
	spec("hudson:app:local-author", "app-power-theme", "invoke", { windowsSupported: false }),
	spec("hudson:power:awake", "app-power-theme", "invoke"),
	spec("hudson:theme:set", "app-power-theme", "invoke"),

	spec("hudson:auth:listen", "auth", "invoke"),
	spec("hudson:auth:close", "auth", "invoke"),
	spec("hudson:auth:external", "auth", "invoke"),
	spec("hudson:auth:subscribe", "auth", "invoke"),

	spec("hudson:window:state", "window", "invoke"),
	spec("hudson:window:sidebar", "window", "invoke"),
	spec("hudson:window:commands", "window", "invoke"),
	spec("hudson:window:open", "window", "invoke"),
	spec("hudson:window:quit-preferences", "window", "invoke"),
	spec("hudson:window:zoom", "window", "invoke"),
	spec("hudson:window:ahead", "window", "invoke"),
	spec("hudson:whiteboard:request", "whiteboard", "invoke"),

	spec("hudson:auth:received", "auth-events", "event"),
	spec("hudson:auth:shared", "auth-events", "event"),
	spec("hudson:auth:link", "auth-events", "event"),

	spec("hudson:window:fullscreen", "window-events", "event"),
	spec("hudson:window:command", "window-events", "event"),
	spec("hudson:whiteboard:event", "whiteboard-events", "event"),

	spec("hudson:connector:ready", "connector-events", "event"),
	spec("hudson:connector:lost", "connector-events", "event"),
	spec("hudson:connector:port", "connector-events", "event"),

	spec("hudson:updates:changed", "lifecycle-events", "event"),
	spec("hudson:notify:action", "lifecycle-events", "event"),
	spec("hudson:enrollment:progress", "lifecycle-events", "event"),
	spec("hudson:control-plane:deploy-progress", "lifecycle-events", "event"),

	spec("hudson:service:ssh-linger-output", "service-ssh-events", "event", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-progress", "service-ssh-events", "event", {
		requiresService: true,
		windowsSupported: false,
	}),
	spec("hudson:service:ssh-prompt", "service-ssh-events", "event", {
		requiresService: true,
		windowsSupported: false,
	}),
];

const CHANNEL_SPEC_MAP: ReadonlyMap<string, DesktopIpcChannelSpec> = new Map(
	DESKTOP_IPC_CHANNEL_TABLE.map((entry) => [entry.channel, entry]),
);

export function isValidDesktopIpcChannel(channel: string): channel is DesktopIpcChannel {
	return CHANNEL_SPEC_MAP.has(channel);
}

export function isDesktopIpcInvokeChannel(channel: string): channel is DesktopIpcInvokeChannel {
	const entry = CHANNEL_SPEC_MAP.get(channel);
	return entry !== undefined && entry.direction === "invoke";
}

export function isDesktopIpcEventChannel(channel: string): channel is DesktopIpcEventChannel {
	const entry = CHANNEL_SPEC_MAP.get(channel);
	return entry !== undefined && entry.direction === "event";
}

export function validateDesktopIpcChannel(
	channel: string,
	expectedDirection?: DesktopIpcDirection,
): Effect.Effect<DesktopIpcChannelSpec, PlatformError> {
	const entry = CHANNEL_SPEC_MAP.get(channel);
	if (entry === undefined) {
		return Effect.fail(
			makePlatformError("invalid_channel", `Unknown Desktop IPC channel: ${channel}`, {
				channel,
			}),
		);
	}
	if (expectedDirection !== undefined && entry.direction !== expectedDirection) {
		return Effect.fail(
			makePlatformError(
				"invalid_channel",
				`Desktop IPC channel ${channel} has direction "${entry.direction}", expected "${expectedDirection}".`,
				{ channel },
			),
		);
	}
	return Effect.succeed(entry);
}

export const DesktopCarrierSchema = Schema.Literals(["unix", "ssh", "hub"]);
export type DesktopCarrier = Schema.Schema.Type<typeof DesktopCarrierSchema>;

export function desktopSupportedCarriers(
	os: PlatformOs,
	serviceAvailable: boolean,
): readonly DesktopCarrier[] {
	if (os === "windows") return ["hub"];
	if (serviceAvailable) return ["unix", "ssh", "hub"];
	return ["unix", "hub"];
}

export interface DesktopTitleBarInset {
	readonly left: number;
	readonly right: number;
	readonly height: number;
}

export function desktopTitleBarInset(
	os: PlatformOs,
	sidebarOpen: boolean,
	fullscreen: boolean,
): DesktopTitleBarInset {
	if (os === "macos") {
		return {
			left: !sidebarOpen && !fullscreen ? DESKTOP_TITLEBAR_MAC_CLOSED_SIDEBAR_LEFT_PX : 0,
			right: 0,
			height: fullscreen ? 0 : DESKTOP_TITLEBAR_HEIGHT_PX,
		};
	}
	return {
		left: 0,
		right: DESKTOP_TITLEBAR_NON_MAC_RIGHT_PX,
		height: DESKTOP_TITLEBAR_HEIGHT_PX,
	};
}

export const DesktopDirectoryRestoreEventSchema = Schema.Struct({
	kind: Schema.Literal("restore"),
	id: Schema.String,
	head: NonNegativeInt,
	at: Schema.Number,
});
export type DesktopDirectoryRestoreEvent = Schema.Schema.Type<
	typeof DesktopDirectoryRestoreEventSchema
>;

export const DesktopDirectoryPortInboundKindSchema = Schema.Literals([
	"seed",
	"presence",
	"preferences",
	"dismiss-toast",
	"hover-toast",
	"full",
	"retry",
]);
export type DesktopDirectoryPortInboundKind = Schema.Schema.Type<
	typeof DesktopDirectoryPortInboundKindSchema
>;

export const DesktopDirectoryPortOutboundKindSchema = Schema.Literals([
	"directory",
	"status",
	"hub-status",
	"membership-fork",
	"membership-admission",
	"toast",
	"withdraw-toast",
	"notification-error",
	"restore",
]);
export type DesktopDirectoryPortOutboundKind = Schema.Schema.Type<
	typeof DesktopDirectoryPortOutboundKindSchema
>;

export const DesktopConnectorPortKindSchema = Schema.Literals([
	"directory",
	"host",
	"keeper",
	"ssh",
]);
export type DesktopConnectorPortKind = Schema.Schema.Type<typeof DesktopConnectorPortKindSchema>;

export const DesktopUtilityMainToUtilityKindSchema = Schema.Literals([
	"start",
	"hub:network",
	"hub:enrollment",
	"hub:membership-receipt",
	"ssh:routes",
	"dismiss-system",
]);
export type DesktopUtilityMainToUtilityKind = Schema.Schema.Type<
	typeof DesktopUtilityMainToUtilityKindSchema
>;

export const DesktopUtilityToMainKindSchema = Schema.Literals([
	"ready",
	"notice",
	"ssh:open",
	"ssh:dependents",
	"hub:membership-update",
]);
export type DesktopUtilityToMainKind = Schema.Schema.Type<typeof DesktopUtilityToMainKindSchema>;

export interface DesktopIpcEventMessage {
	readonly channel: DesktopIpcEventChannel;
	readonly payload: unknown;
	readonly receivedAtMs: number;
}

export interface DesktopIpcBridgeService {
	readonly bridgeVersion: typeof DESKTOP_IPC_BRIDGE_VERSION;
	readonly isAvailable: () => Effect.Effect<boolean>;
	readonly validateChannel: (
		channel: string,
		expectedDirection?: DesktopIpcDirection,
	) => Effect.Effect<DesktopIpcChannelSpec, PlatformError>;
	readonly invoke: <TResult = unknown>(
		channel: DesktopIpcInvokeChannel,
		payload?: unknown,
	) => Effect.Effect<TResult, PlatformError>;
	readonly subscribe: (
		channel: DesktopIpcEventChannel,
	) => Stream.Stream<DesktopIpcEventMessage, PlatformError>;
	readonly publishEvent: (
		channel: DesktopIpcEventChannel,
		payload: unknown,
	) => Effect.Effect<void, PlatformError>;
	readonly supportedCarriers: (
		os: PlatformOs,
		serviceAvailable: boolean,
	) => readonly DesktopCarrier[];
	readonly titleBarInset: (
		os: PlatformOs,
		sidebarOpen: boolean,
		fullscreen: boolean,
	) => DesktopTitleBarInset;
}

export class DesktopIpcBridge extends Context.Service<DesktopIpcBridge, DesktopIpcBridgeService>()(
	"@hudson/platform/DesktopIpcBridge",
) {}
