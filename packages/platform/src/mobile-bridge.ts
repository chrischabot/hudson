import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import { makePlatformError, type PlatformError } from "./errors.ts";

const MOBILE_MAX_DEEP_LINK_UTF8_BYTES = 8192 as const;
export const MOBILE_MAX_VERIFIED_NOTICE_CODE_UNITS = 2048 as const;
const MOBILE_MAX_PUSH_BODY_SCALARS = 240 as const;

const MobilePluginNameSchema = Schema.Literals(["HudsonShell", "HudsonDevice"]);
export type MobilePluginName = Schema.Schema.Type<typeof MobilePluginNameSchema>;

export const HUDSON_SHELL_PLUGIN_METHODS = [
	"openExternal",
	"saveFile",
	"tap",
	"takeDeepLink",
	"notificationPermission",
	"requestNotificationPermission",
	"openNotificationSettings",
	"showNotification",
	"withdrawNotification",
	"setBadge",
	"takeNotificationActions",
	"registerPush",
	"currentPush",
	"unregisterPush",
	"setPushPreview",
	"sharedCapture",
	"acknowledgeCapture",
	"listenForCallback",
	"receiveCallback",
	"closeCallback",
] as const;

export const HUDSON_DEVICE_PLUGIN_METHODS = [
	"state",
	"prepare",
	"commit",
	"clear",
	"publicKeys",
	"sign",
	"agreeNoise",
	"pairingWelcome",
	"validateDirectory",
	"openDirectoryKey",
	"openHostObject",
	"openAccountAttention",
	"openThreadObject",
	"rememberPushThread",
	"forgetPushThread",
] as const;

export const MOBILE_BRIDGE_METHODS = [
	...HUDSON_SHELL_PLUGIN_METHODS,
	...HUDSON_DEVICE_PLUGIN_METHODS,
] as const;

// invariant(BP05 §6.3 G-08 / M22 §4): iOS Capacitor does not register streaming file writers; callers fall back to whole-file base64 saveFile.
export const UNREGISTERED_IOS_STREAMING_FILE_WRITER_METHODS = [
	"openFileWriter",
	"writeFileChunk",
	"closeFileWriter",
	"abortFileWriter",
] as const;

const HudsonShellMethodSchema = Schema.Literals(HUDSON_SHELL_PLUGIN_METHODS);
export type HudsonShellMethod = Schema.Schema.Type<typeof HudsonShellMethodSchema>;

const HudsonDeviceMethodSchema = Schema.Literals(HUDSON_DEVICE_PLUGIN_METHODS);
export type HudsonDeviceMethod = Schema.Schema.Type<typeof HudsonDeviceMethodSchema>;

export const MobileBridgeMethodSchema = Schema.Literals(MOBILE_BRIDGE_METHODS);
export type MobileBridgeMethod = Schema.Schema.Type<typeof MobileBridgeMethodSchema>;

const MobileBridgeMethodCategorySchema = Schema.Literals([
	"external_file_haptic",
	"notification",
	"push_share",
	"auth",
	"enrollment",
	"guarded_key",
	"guarded_open_retention",
]);
type MobileBridgeMethodCategory = Schema.Schema.Type<typeof MobileBridgeMethodCategorySchema>;

export interface MobileBridgeMethodSpec {
	readonly plugin: MobilePluginName;
	readonly method: MobileBridgeMethod;
	readonly category: MobileBridgeMethodCategory;
	readonly requiresGeneration: boolean;
}

function shellSpec(
	method: HudsonShellMethod,
	category: "external_file_haptic" | "notification" | "push_share" | "auth",
): MobileBridgeMethodSpec {
	return {
		plugin: "HudsonShell",
		method,
		category,
		requiresGeneration: false,
	};
}

function deviceSpec(
	method: HudsonDeviceMethod,
	category: "enrollment" | "guarded_key" | "guarded_open_retention",
	requiresGeneration: boolean,
): MobileBridgeMethodSpec {
	return {
		plugin: "HudsonDevice",
		method,
		category,
		requiresGeneration,
	};
}

const MOBILE_BRIDGE_METHOD_TABLE: readonly MobileBridgeMethodSpec[] = [
	shellSpec("openExternal", "external_file_haptic"),
	shellSpec("saveFile", "external_file_haptic"),
	shellSpec("tap", "external_file_haptic"),
	shellSpec("takeDeepLink", "external_file_haptic"),

	shellSpec("notificationPermission", "notification"),
	shellSpec("requestNotificationPermission", "notification"),
	shellSpec("openNotificationSettings", "notification"),
	shellSpec("showNotification", "notification"),
	shellSpec("withdrawNotification", "notification"),
	shellSpec("setBadge", "notification"),
	shellSpec("takeNotificationActions", "notification"),

	shellSpec("registerPush", "push_share"),
	shellSpec("currentPush", "push_share"),
	shellSpec("unregisterPush", "push_share"),
	shellSpec("setPushPreview", "push_share"),
	shellSpec("sharedCapture", "push_share"),
	shellSpec("acknowledgeCapture", "push_share"),

	shellSpec("listenForCallback", "auth"),
	shellSpec("receiveCallback", "auth"),
	shellSpec("closeCallback", "auth"),

	deviceSpec("state", "enrollment", false),
	deviceSpec("prepare", "enrollment", false),
	deviceSpec("commit", "enrollment", true),
	deviceSpec("clear", "enrollment", true),

	deviceSpec("publicKeys", "guarded_key", true),
	deviceSpec("sign", "guarded_key", true),
	deviceSpec("agreeNoise", "guarded_key", true),
	deviceSpec("pairingWelcome", "guarded_key", true),
	deviceSpec("validateDirectory", "guarded_key", true),
	deviceSpec("openDirectoryKey", "guarded_key", true),

	deviceSpec("openHostObject", "guarded_open_retention", true),
	deviceSpec("openAccountAttention", "guarded_open_retention", true),
	deviceSpec("openThreadObject", "guarded_open_retention", true),
	deviceSpec("rememberPushThread", "guarded_open_retention", true),
	deviceSpec("forgetPushThread", "guarded_open_retention", true),
];

const METHOD_SPEC_MAP: ReadonlyMap<string, MobileBridgeMethodSpec> = new Map(
	MOBILE_BRIDGE_METHOD_TABLE.map((entry) => [entry.method, entry]),
);

const UNREGISTERED_WRITER_SET: ReadonlySet<string> = new Set(
	UNREGISTERED_IOS_STREAMING_FILE_WRITER_METHODS,
);

export function isValidMobileBridgeMethod(method: string): method is MobileBridgeMethod {
	return METHOD_SPEC_MAP.has(method);
}

export function validateMobileBridgeMethod(
	method: string,
	expectedPlugin?: MobilePluginName,
): Effect.Effect<MobileBridgeMethodSpec, PlatformError> {
	if (UNREGISTERED_WRITER_SET.has(method)) {
		return Effect.fail(
			makePlatformError(
				"unsupported",
				`Mobile streaming file writer "${method}" is not registered on iOS (G-08); use whole-file base64 saveFile.`,
				{ channel: method },
			),
		);
	}
	const entry = METHOD_SPEC_MAP.get(method);
	if (entry === undefined) {
		return Effect.fail(
			makePlatformError("invalid_channel", `Unknown iOS Capacitor bridge method: ${method}`, {
				channel: method,
			}),
		);
	}
	if (expectedPlugin !== undefined && entry.plugin !== expectedPlugin) {
		return Effect.fail(
			makePlatformError(
				"invalid_channel",
				`Method "${method}" belongs to ${entry.plugin}, not ${expectedPlugin}.`,
				{ channel: method },
			),
		);
	}
	return Effect.succeed(entry);
}

export const MOBILE_SHELL_LISTENER_EVENTS = [
	"deepLink",
	"notificationAction",
	"sharedCapture",
] as const;
const MobileShellListenerEventSchema = Schema.Literals(MOBILE_SHELL_LISTENER_EVENTS);
export type MobileShellListenerEvent = Schema.Schema.Type<typeof MobileShellListenerEventSchema>;

export const MOBILE_COLD_START_EVENT_KINDS = [
	"local_open",
	"remote_open",
	"remote_verified_answer",
] as const;

const VerifiedRemoteNoticeSchema = Schema.Struct({
	account: Schema.String,
	plaintext: Schema.String,
});

const MobileLocalOpenEventSchema = Schema.Struct({
	kind: Schema.Literal("local_open"),
	notificationId: Schema.String,
	action: Schema.String,
	requestId: Schema.String,
	reply: Schema.optionalKey(Schema.String),
});

const MobileRemoteOpenEventSchema = Schema.Struct({
	kind: Schema.Literal("remote_open"),
	notificationId: Schema.String,
	action: Schema.String,
	threadId: Schema.String,
	deepLinkUrl: Schema.String,
	interactionId: Schema.optionalKey(Schema.String),
});

const MobileRemoteVerifiedAnswerEventSchema = Schema.Struct({
	kind: Schema.Literal("remote_verified_answer"),
	notificationId: Schema.String,
	action: Schema.String,
	reply: Schema.optionalKey(Schema.String),
	verifiedNotice: VerifiedRemoteNoticeSchema,
});
export type MobileRemoteVerifiedAnswerEvent = Schema.Schema.Type<
	typeof MobileRemoteVerifiedAnswerEventSchema
>;

const MobileColdStartEventSchema = Schema.Union([
	MobileLocalOpenEventSchema,
	MobileRemoteOpenEventSchema,
	MobileRemoteVerifiedAnswerEventSchema,
]);
export type MobileColdStartEvent = Schema.Schema.Type<typeof MobileColdStartEventSchema>;

export function validateMobileColdStartEvent(
	event: MobileColdStartEvent,
): Effect.Effect<MobileColdStartEvent, PlatformError> {
	if (event.notificationId.trim().length === 0 || event.action.trim().length === 0) {
		return Effect.fail(
			makePlatformError(
				"bridge_failed",
				"Cold-start event requires non-empty notificationId and action.",
			),
		);
	}
	if (event.kind === "remote_verified_answer") {
		if (event.verifiedNotice.account.trim().length === 0) {
			return Effect.fail(
				makePlatformError("bridge_failed", "Verified remote notice requires non-empty account."),
			);
		}
		if (event.verifiedNotice.plaintext.length > MOBILE_MAX_VERIFIED_NOTICE_CODE_UNITS) {
			return Effect.fail(
				makePlatformError(
					"bridge_failed",
					`Verified remote notice plaintext exceeds ${MOBILE_MAX_VERIFIED_NOTICE_CODE_UNITS} JS code units.`,
				),
			);
		}
	}
	if (event.kind === "remote_open") {
		const encodedBytes = new TextEncoder().encode(event.deepLinkUrl).byteLength;
		if (
			!event.deepLinkUrl.startsWith("hudson://") ||
			encodedBytes > MOBILE_MAX_DEEP_LINK_UTF8_BYTES
		) {
			return Effect.fail(
				makePlatformError(
					"bridge_failed",
					"Remote open event requires a hudson:// deep link within 8192 UTF-8 bytes.",
				),
			);
		}
	}
	return Effect.succeed(event);
}

export const MOBILE_IOS_EXTENSIONS = ["SignInShare", "NotificationService"] as const;

const MobilePushPreviewLevelSchema = Schema.Literals(["private", "title", "full"]);
export type MobilePushPreviewLevel = Schema.Schema.Type<typeof MobilePushPreviewLevelSchema>;

export type MobileShareExtensionClassification =
	| { readonly route: "sign_in_callback"; readonly diverted: true }
	| { readonly route: "shared_capture"; readonly diverted: false; readonly text: string }
	| { readonly route: "ignore"; readonly diverted: false };

function decodeOnceSafe(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

const MOBILE_LOOPBACK_AUTH_CALLBACK_RE =
	/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?\/auth\/callback\b/i;
const MOBILE_HUDSON_AUTH_CALLBACK_RE = /hudson:\/\/auth-callback\b/i;

function containsMobileSignInCallback(rawText: string): boolean {
	const decoded = decodeOnceSafe(rawText);
	if (
		MOBILE_HUDSON_AUTH_CALLBACK_RE.test(decoded) ||
		MOBILE_LOOPBACK_AUTH_CALLBACK_RE.test(decoded)
	) {
		return true;
	}
	const lowered = decoded.toLowerCase();
	if (
		lowered.includes("/auth/callback") &&
		(lowered.includes("code=") || lowered.includes("error="))
	) {
		return true;
	}
	if (
		(lowered.includes("127.0.0.1") || lowered.includes("localhost") || lowered.includes("[::1]")) &&
		lowered.includes("state=") &&
		(lowered.includes("code=") || lowered.includes("error="))
	) {
		return true;
	}
	return false;
}

export function classifyMobileShareExtensionInput(input: {
	readonly url?: string;
	readonly text?: string;
}): MobileShareExtensionClassification {
	const candidate = (input.url ?? input.text ?? "").trim();
	if (candidate.length === 0) {
		return { route: "ignore", diverted: false };
	}
	// invariant(M22 §3 SharedCapture): callback-looking text diverts to expiring SharedSignIn and never enters the Chief capture inbox.
	if (containsMobileSignInCallback(candidate)) {
		return { route: "sign_in_callback", diverted: true };
	}
	return { route: "shared_capture", diverted: false, text: candidate };
}

export interface MobileNotificationExtensionInput {
	readonly fallbackTitle: string;
	readonly fallbackBody: string;
	readonly previewLevel: MobilePushPreviewLevel;
	readonly expired: boolean;
	readonly timeWillExpire: boolean;
	readonly decrypted?: {
		readonly threadId: string;
		readonly threadTitle?: string;
		readonly title: string;
		readonly body: string;
		readonly permitsAllowOnce: boolean;
		readonly permitsDeny: boolean;
	};
}

export interface MobileNotificationExtensionOutput {
	readonly title: string;
	readonly body: string;
	readonly threadId?: string;
	readonly categoryId: "HUDSON_APPROVAL" | null;
	readonly usedFallback: boolean;
}

export function resolveNotificationServiceExtension(
	input: MobileNotificationExtensionInput,
): MobileNotificationExtensionOutput {
	if (input.timeWillExpire || input.expired || input.decrypted === undefined) {
		return {
			title: input.fallbackTitle,
			body: input.fallbackBody,
			categoryId: null,
			usedFallback: true,
		};
	}
	const { decrypted } = input;
	const bodyScalars = Array.from(decrypted.body).length;
	if (bodyScalars > MOBILE_MAX_PUSH_BODY_SCALARS) {
		return {
			title: input.fallbackTitle,
			body: input.fallbackBody,
			categoryId: null,
			usedFallback: true,
		};
	}
	const categoryId = decrypted.permitsAllowOnce && decrypted.permitsDeny ? "HUDSON_APPROVAL" : null;
	if (input.previewLevel === "private") {
		return {
			title: input.fallbackTitle,
			body: input.fallbackBody,
			threadId: decrypted.threadId,
			categoryId,
			usedFallback: false,
		};
	}
	if (input.previewLevel === "title") {
		const storedTitle = decrypted.threadTitle?.trim() ?? "";
		if (storedTitle.length === 0) {
			return {
				title: input.fallbackTitle,
				body: input.fallbackBody,
				threadId: decrypted.threadId,
				categoryId,
				usedFallback: true,
			};
		}
		return {
			title: decrypted.threadTitle ?? input.fallbackTitle,
			body: "",
			threadId: decrypted.threadId,
			categoryId,
			usedFallback: false,
		};
	}
	return {
		title: decrypted.title,
		body: decrypted.body,
		threadId: decrypted.threadId,
		categoryId,
		usedFallback: false,
	};
}

export interface MobileBridgeService {
	readonly isAvailable: () => Effect.Effect<boolean>;
	readonly validateMethod: (
		method: string,
		expectedPlugin?: MobilePluginName,
	) => Effect.Effect<MobileBridgeMethodSpec, PlatformError>;
	readonly invoke: <TResult = unknown>(
		plugin: MobilePluginName,
		method: MobileBridgeMethod,
		params?: Readonly<Record<string, unknown>>,
	) => Effect.Effect<TResult, PlatformError>;
	readonly registerColdStartListeners: () => Effect.Effect<void>;
	readonly areColdStartListenersRegistered: () => Effect.Effect<boolean>;
	readonly drainColdStartEvents: () => Effect.Effect<
		readonly MobileColdStartEvent[],
		PlatformError
	>;
	readonly enqueueColdStartEvent: (
		event: MobileColdStartEvent,
	) => Effect.Effect<void, PlatformError>;
	readonly coldStartEvents: Stream.Stream<MobileColdStartEvent>;
	readonly classifyShareExtension: (input: {
		readonly url?: string;
		readonly text?: string;
	}) => MobileShareExtensionClassification;
	readonly projectNotificationExtension: (
		input: MobileNotificationExtensionInput,
	) => MobileNotificationExtensionOutput;
}

export class MobileBridge extends Context.Service<MobileBridge, MobileBridgeService>()(
	"@hudson/platform/MobileBridge",
) {}
