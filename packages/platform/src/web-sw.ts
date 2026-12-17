import { ThreadId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ColorScheme } from "./capabilities.ts";
import { makePlatformError, type PlatformError } from "./errors.ts";

export const WEB_THEME_COLORS = {
	light: "#ffffff",
	dark: "#191919",
} as const;

const WebThemeColorSchema = Schema.Literals(["#ffffff", "#191919"]);
export type WebThemeColor = Schema.Schema.Type<typeof WebThemeColorSchema>;

export function themeColorForScheme(scheme: ColorScheme): WebThemeColor {
	return scheme === "dark" ? WEB_THEME_COLORS.dark : WEB_THEME_COLORS.light;
}

export const WEB_SHELL_CACHE_PREFIX = "hudson-shell-entry:" as const;
export const WEB_SHARE_SIGN_IN_ROUTE = "/share/sign-in" as const;
export const WEB_CHIEF_ROUTE = "/chief" as const;
export const WEB_NOTIFICATION_ACTION_MESSAGE_TYPE = "hudson:notification-action" as const;
export const WEB_DEPLOYMENT_READY_MESSAGE = "Hudson was updated. Reload to continue" as const;

const ALLOWED_SHARE_FIELDS: ReadonlySet<string> = new Set(["title", "text", "url"]);

export type ShareTargetPart =
	| {
			readonly kind: "field";
			readonly name: string;
			readonly value: string;
	  }
	| {
			readonly kind: "file";
			readonly name: string;
			readonly fileName: string;
	  };

export type ShareTargetResult =
	| {
			readonly status: 303;
			readonly location: "/share/sign-in";
			readonly diverted: true;
	  }
	| {
			readonly status: 303;
			readonly location: string;
			readonly diverted: false;
			readonly fields: {
				readonly title?: string;
				readonly text?: string;
				readonly url?: string;
			};
	  }
	| {
			readonly status: 400;
			readonly reason: "invalid_field" | "duplicate_field" | "empty_share" | "parse_error";
	  };

function decodeSafeOnce(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

const WEB_LOOPBACK_AUTH_CALLBACK_RE =
	/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?\/auth\/callback\b/i;
const WEB_HUDSON_AUTH_CALLBACK_RE = /hudson:\/\/auth-callback\b/i;

function looksLikeOAuthCallback(text: string): boolean {
	const decoded = decodeSafeOnce(text);
	if (WEB_HUDSON_AUTH_CALLBACK_RE.test(decoded) || WEB_LOOPBACK_AUTH_CALLBACK_RE.test(decoded)) {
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
	if (
		lowered.includes("redirect_uri=") &&
		(lowered.includes("code=") || lowered.includes("state="))
	) {
		return true;
	}
	return false;
}

export function evaluateShareTargetParts(parts: readonly ShareTargetPart[]): ShareTargetResult {
	const retained = new Map<"title" | "text" | "url", string>();

	// invariant(BP05 §6.2 / M22 §3 share-target.ts): iterate parts in exact arrival order and divert files or OAuth callbacks BEFORE checking field names.
	for (const part of parts) {
		if (part.kind === "file") {
			return {
				status: 303,
				location: WEB_SHARE_SIGN_IN_ROUTE,
				diverted: true,
			};
		}
		if (looksLikeOAuthCallback(part.value)) {
			return {
				status: 303,
				location: WEB_SHARE_SIGN_IN_ROUTE,
				diverted: true,
			};
		}
		if (!ALLOWED_SHARE_FIELDS.has(part.name)) {
			return { status: 400, reason: "invalid_field" };
		}
		const trimmed = part.value.trim();
		if (trimmed.length === 0) {
			continue;
		}
		const key = part.name as "title" | "text" | "url";
		if (retained.has(key)) {
			return { status: 400, reason: "duplicate_field" };
		}
		retained.set(key, trimmed);
	}

	if (retained.size === 0) {
		return { status: 400, reason: "empty_share" };
	}

	const params = new URLSearchParams();
	const title = retained.get("title");
	const text = retained.get("text");
	const url = retained.get("url");
	if (title !== undefined) params.set("title", title);
	if (text !== undefined) params.set("text", text);
	if (url !== undefined) params.set("url", url);

	return {
		status: 303,
		location: `${WEB_CHIEF_ROUTE}?${params.toString()}`,
		diverted: false,
		fields: {
			...(title !== undefined ? { title } : {}),
			...(text !== undefined ? { text } : {}),
			...(url !== undefined ? { url } : {}),
		},
	};
}

const PUSH_ROUTE_PATTERNS: readonly RegExp[] = [
	/^\/t\/thr_[A-Za-z0-9_-]+(?:\/.*)?$/,
	/^\/p\/proj_[A-Za-z0-9_-]+(?:\/.*)?$/,
	/^\/hosts\/host_[A-Za-z0-9_-]+(?:\/.*)?$/,
	/^\/needs-you(?:\/.*)?$/,
	/^\/chief(?:\/.*)?$/,
	/^\/settings\/account(?:\/.*)?$/,
];

const isValidFallbackThreadId = Schema.is(ThreadId);

function validateWebPushRoute(
	rawRoute: string,
	appOrigin: string,
	notificationId: string,
): string | null {
	let originUrl: URL;
	let parsed: URL;
	try {
		originUrl = new URL(appOrigin);
		parsed = new URL(rawRoute, originUrl);
	} catch {
		return null;
	}
	if (parsed.origin !== originUrl.origin) {
		return null;
	}
	const allowed = PUSH_ROUTE_PATTERNS.some((pattern) => pattern.test(parsed.pathname));
	if (!allowed) {
		return null;
	}
	parsed.searchParams.set("n", notificationId);
	return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export interface WebWindowClientInfo {
	readonly id: string;
	readonly focused: boolean;
}

export interface WebPushClickInput {
	readonly appOrigin: string;
	readonly notificationId?: string;
	readonly route?: string;
	readonly threadId?: string;
	readonly action?: string;
	readonly reply?: string;
	readonly clients: readonly WebWindowClientInfo[];
}

export type WebPushClickDecision =
	| {
			readonly kind: "ignore";
			readonly closeNotificationFirst: true;
	  }
	| {
			readonly kind: "suppress_invalid_route";
			readonly closeNotificationFirst: true;
	  }
	| {
			readonly kind: "navigate_and_focus";
			readonly closeNotificationFirst: true;
			readonly targetClientId: string;
			readonly url: string;
	  }
	| {
			readonly kind: "open_window";
			readonly closeNotificationFirst: true;
			readonly url: string;
	  }
	| {
			readonly kind: "post_action";
			readonly closeNotificationFirst: true;
			readonly targetClientId: string;
			readonly message: {
				readonly type: typeof WEB_NOTIFICATION_ACTION_MESSAGE_TYPE;
				readonly notificationId: string;
				readonly action: string;
				readonly reply?: string;
			};
	  };

function selectPreferredClient(
	clients: readonly WebWindowClientInfo[],
): WebWindowClientInfo | undefined {
	return clients.find((client) => client.focused) ?? clients[0];
}

export function resolveWebPushClick(input: WebPushClickInput): WebPushClickDecision {
	if (typeof input.notificationId !== "string" || input.notificationId.trim().length === 0) {
		return { kind: "ignore", closeNotificationFirst: true };
	}
	const notificationId = input.notificationId;
	const preferredClient = selectPreferredClient(input.clients);

	if (typeof input.route === "string") {
		const validated = validateWebPushRoute(input.route, input.appOrigin, notificationId);
		if (validated === null) {
			return { kind: "suppress_invalid_route", closeNotificationFirst: true };
		}
		if (preferredClient !== undefined) {
			return {
				kind: "navigate_and_focus",
				closeNotificationFirst: true,
				targetClientId: preferredClient.id,
				url: validated,
			};
		}
		return {
			kind: "open_window",
			closeNotificationFirst: true,
			url: validated,
		};
	}

	if (preferredClient !== undefined) {
		const action = input.action !== undefined && input.action.length > 0 ? input.action : "open";
		return {
			kind: "post_action",
			closeNotificationFirst: true,
			targetClientId: preferredClient.id,
			message: {
				type: WEB_NOTIFICATION_ACTION_MESSAGE_TYPE,
				notificationId,
				action,
				...(input.reply !== undefined ? { reply: input.reply } : {}),
			},
		};
	}

	const fallbackUrl =
		typeof input.threadId === "string" && isValidFallbackThreadId(input.threadId)
			? `/t/${input.threadId}`
			: "/needs-you";
	return {
		kind: "open_window",
		closeNotificationFirst: true,
		url: fallbackUrl,
	};
}

const DeploymentNoticeStatusSchema = Schema.Literals(["idle", "saving", "ready", "save_failed"]);
type DeploymentNoticeStatus = Schema.Schema.Type<typeof DeploymentNoticeStatusSchema>;

export interface DeploymentNoticeState {
	readonly status: DeploymentNoticeStatus;
	readonly message?: string;
	readonly reason?: string;
	readonly error?: string;
	readonly detectedAtMs?: number;
	readonly canReload: boolean;
}

const STALE_CHUNK_PATTERNS: readonly RegExp[] = [
	/vite:preloaderror/i,
	/failed to fetch dynamically imported module/i,
	/importing a module script failed/i,
	/error loading dynamically imported module/i,
	/loading (?:css )?chunk/i,
	/chunkloaderror/i,
];

export function isStaleChunkError(error: unknown): boolean {
	const text =
		typeof error === "string"
			? error
			: error instanceof Error
				? `${error.name}: ${error.message}`
				: typeof error === "object" && error !== null && "message" in error
					? String((error as { readonly message?: unknown }).message ?? "")
					: "";
	return STALE_CHUNK_PATTERNS.some((pattern) => pattern.test(text));
}

export interface ShellCacheActivationPlan {
	readonly entryPath: string;
	readonly cacheName: string;
	readonly cachesToDelete: readonly string[];
	readonly interceptFetchPaths: readonly [typeof WEB_SHARE_SIGN_IN_ROUTE];
	readonly generalOfflineNavigationFallback: false;
}

function hasControlCharacters(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export function planShellCacheActivation(
	entryPath: string,
	existingCacheNames: readonly string[],
): Effect.Effect<ShellCacheActivationPlan, PlatformError> {
	const trimmed = entryPath.trim();
	if (
		!trimmed.startsWith("/assets/") ||
		trimmed.includes("..") ||
		trimmed.includes("\\") ||
		hasControlCharacters(trimmed)
	) {
		return Effect.fail(
			makePlatformError(
				"storage_failed",
				`Invalid shell entry path "${entryPath}"; expected a same-origin /assets/ path.`,
			),
		);
	}
	const cacheName = `${WEB_SHELL_CACHE_PREFIX}${trimmed}`;
	const cachesToDelete = existingCacheNames.filter(
		(name) => name.startsWith(WEB_SHELL_CACHE_PREFIX) && name !== cacheName,
	);
	return Effect.succeed({
		entryPath: trimmed,
		cacheName,
		cachesToDelete,
		interceptFetchPaths: [WEB_SHARE_SIGN_IN_ROUTE],
		generalOfflineNavigationFallback: false,
	});
}

export interface WebServiceWorkerPlatformService {
	readonly deploymentNotice: SubscriptionRef.SubscriptionRef<DeploymentNoticeState>;
	readonly themeColor: SubscriptionRef.SubscriptionRef<WebThemeColor>;
	readonly syncThemeColor: (scheme: ColorScheme) => Effect.Effect<WebThemeColor>;
	readonly handleShareTarget: (
		parts: readonly ShareTargetPart[],
	) => Effect.Effect<ShareTargetResult>;
	readonly handlePushClick: (input: WebPushClickInput) => Effect.Effect<WebPushClickDecision>;
	readonly reportVersionSkew: (
		reason: string,
		drain: () => Effect.Effect<void, PlatformError>,
	) => Effect.Effect<DeploymentNoticeState>;
	readonly confirmReload: () => Effect.Effect<boolean, PlatformError>;
	readonly dismissDeploymentNotice: () => Effect.Effect<void>;
	readonly activateShellCache: (
		entryPath: string,
		existingCacheNames: readonly string[],
	) => Effect.Effect<ShellCacheActivationPlan, PlatformError>;
}

export class WebServiceWorkerPlatform extends Context.Service<
	WebServiceWorkerPlatform,
	WebServiceWorkerPlatformService
>()("@hudson/platform/WebServiceWorkerPlatform") {}

interface WebServiceWorkerDriver {
	readonly applyThemeColorMeta?: (color: WebThemeColor) => Effect.Effect<void>;
	readonly triggerReload?: () => Effect.Effect<void, PlatformError>;
	readonly onShareTarget?: (result: ShareTargetResult) => Effect.Effect<void>;
	readonly onPushClick?: (decision: WebPushClickDecision) => Effect.Effect<void>;
	readonly onDeploymentState?: (state: DeploymentNoticeState) => Effect.Effect<void>;
	readonly onShellCacheActivated?: (plan: ShellCacheActivationPlan) => Effect.Effect<void>;
}

export function createWebServiceWorkerPlatform(
	driver: WebServiceWorkerDriver = {},
	initialScheme: ColorScheme = "light",
): Effect.Effect<WebServiceWorkerPlatformService> {
	return Effect.gen(function* () {
		const noticeRef = yield* SubscriptionRef.make<DeploymentNoticeState>({
			status: "idle",
			canReload: false,
		});
		const themeColorRef = yield* SubscriptionRef.make<WebThemeColor>(
			themeColorForScheme(initialScheme),
		);
		const drainTrackerRef = yield* Ref.make<{
			readonly activeDrains: number;
			readonly failedError: string | null;
		}>({
			activeDrains: 0,
			failedError: null,
		});

		const publishNotice = (next: DeploymentNoticeState): Effect.Effect<DeploymentNoticeState> =>
			Effect.gen(function* () {
				yield* SubscriptionRef.set(noticeRef, next);
				if (driver.onDeploymentState !== undefined) {
					yield* driver.onDeploymentState(next);
				}
				return next;
			});

		return {
			deploymentNotice: noticeRef,
			themeColor: themeColorRef,
			syncThemeColor: (scheme) =>
				Effect.gen(function* () {
					const color = themeColorForScheme(scheme);
					yield* SubscriptionRef.set(themeColorRef, color);
					if (driver.applyThemeColorMeta !== undefined) {
						yield* driver.applyThemeColorMeta(color);
					}
					return color;
				}),
			handleShareTarget: (parts) =>
				Effect.gen(function* () {
					const result = evaluateShareTargetParts(parts);
					if (driver.onShareTarget !== undefined) {
						yield* driver.onShareTarget(result);
					}
					return result;
				}),
			handlePushClick: (input) =>
				Effect.gen(function* () {
					const decision = resolveWebPushClick(input);
					if (driver.onPushClick !== undefined) {
						yield* driver.onPushClick(decision);
					}
					return decision;
				}),
			reportVersionSkew: (reason, drain) =>
				Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						const detectedAtMs = yield* Clock.currentTimeMillis;
						yield* Ref.update(drainTrackerRef, (prev) => ({
							activeDrains: prev.activeDrains + 1,
							failedError: prev.activeDrains === 0 ? null : prev.failedError,
						}));
						const savingState: DeploymentNoticeState = {
							status: "saving",
							reason,
							detectedAtMs,
							canReload: false,
						};
						yield* publishNotice(savingState);
						const exit = yield* Effect.exit(restore(drain()));
						if (exit._tag === "Success") {
							const tracker = yield* Ref.updateAndGet(drainTrackerRef, (prev) => ({
								activeDrains: Math.max(0, prev.activeDrains - 1),
								failedError: prev.failedError,
							}));
							if (tracker.activeDrains > 0) {
								return yield* SubscriptionRef.get(noticeRef);
							}
							if (tracker.failedError !== null) {
								return yield* publishNotice({
									status: "save_failed",
									reason,
									detectedAtMs,
									error: tracker.failedError,
									canReload: false,
								});
							}
							return yield* publishNotice({
								status: "ready",
								message: WEB_DEPLOYMENT_READY_MESSAGE,
								reason,
								detectedAtMs,
								canReload: true,
							});
						}
						const errorMessage =
							exit.cause.reasons.length > 0
								? String(exit.cause)
								: "Failed to save work before reload.";
						const tracker = yield* Ref.updateAndGet(drainTrackerRef, (prev) => ({
							activeDrains: Math.max(0, prev.activeDrains - 1),
							failedError: prev.failedError ?? errorMessage,
						}));
						if (tracker.activeDrains > 0) {
							return yield* publishNotice({
								status: "saving",
								reason,
								detectedAtMs,
								error: tracker.failedError ?? errorMessage,
								canReload: false,
							});
						}
						return yield* publishNotice({
							status: "save_failed",
							reason,
							detectedAtMs,
							error: tracker.failedError ?? errorMessage,
							canReload: false,
						});
					}),
				),
			confirmReload: () =>
				Effect.gen(function* () {
					const tracker = yield* Ref.get(drainTrackerRef);
					const current = yield* SubscriptionRef.get(noticeRef);
					// invariant(BP05 §6.2 DeploymentNotice): reload is permitted ONLY after durable drain succeeds and the owner confirms.
					if (tracker.activeDrains > 0 || current.status !== "ready" || !current.canReload) {
						return yield* Effect.fail(
							makePlatformError(
								"unavailable",
								"Cannot reload before unsent work has been safely drained.",
							),
						);
					}
					if (driver.triggerReload !== undefined) {
						yield* driver.triggerReload();
					}
					return true;
				}),
			dismissDeploymentNotice: () =>
				Effect.gen(function* () {
					const tracker = yield* Ref.get(drainTrackerRef);
					if (tracker.activeDrains > 0) {
						return;
					}
					yield* publishNotice({
						status: "idle",
						canReload: false,
					});
				}),
			activateShellCache: (entryPath, existingCacheNames) =>
				Effect.gen(function* () {
					const plan = yield* planShellCacheActivation(entryPath, existingCacheNames);
					if (driver.onShellCacheActivated !== undefined) {
						yield* driver.onShellCacheActivated(plan);
					}
					return plan;
				}),
		};
	});
}
