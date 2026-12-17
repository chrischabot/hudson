import {
	resolveWebPushClick,
	WEB_NOTIFICATION_ACTION_MESSAGE_TYPE,
	type WebPushClickDecision,
	type WebPushClickInput,
	type WebWindowClientInfo,
} from "@hudson/platform/web-sw";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export { WEB_NOTIFICATION_ACTION_MESSAGE_TYPE };

const WebPushPayloadSchema = Schema.Struct({
	kind: Schema.optional(Schema.Literals(["show", "withdraw", "badge"])),
	id: Schema.optional(Schema.String),
	title: Schema.optional(Schema.String),
	body: Schema.optional(Schema.String),
	tag: Schema.optional(Schema.String),
	silent: Schema.optional(Schema.Boolean),
	route: Schema.optional(Schema.String),
	threadId: Schema.optional(Schema.String),
	withdrawTag: Schema.optional(Schema.String),
	badgeCount: Schema.optional(Schema.Number),
	expiresAt: Schema.optional(Schema.Number),
});

const decodeWebPushPayload = Schema.decodeUnknownOption(WebPushPayloadSchema);

export interface WebWorkerNotificationLike {
	readonly data?: unknown;
	readonly tag?: string;
	readonly close: () => void;
}

export interface WebWorkerWindowClientLike {
	readonly id: string;
	readonly focused: boolean;
	readonly navigate: (url: string) => Promise<WebWorkerWindowClientLike | null>;
	readonly focus: () => Promise<WebWorkerWindowClientLike | undefined>;
	readonly postMessage: (message: unknown) => void;
}

interface WebWorkerRegistrationLike {
	readonly showNotification: (
		title: string,
		options?: {
			readonly body?: string;
			readonly tag?: string;
			readonly silent?: boolean;
			readonly data?: Readonly<Record<string, unknown>>;
		},
	) => Promise<void>;
	readonly getNotifications: (filter?: {
		readonly tag?: string;
	}) => Promise<readonly WebWorkerNotificationLike[]>;
}

export interface WebWorkerClientsLike {
	readonly matchAll: (options?: {
		readonly type?: "window" | "worker" | "sharedworker" | "all";
		readonly includeUncontrolled?: boolean;
	}) => Promise<readonly WebWorkerWindowClientLike[]>;
	readonly openWindow: (url: string) => Promise<WebWorkerWindowClientLike | null>;
}

interface WebWorkerNavigatorLike {
	readonly setAppBadge?: (count?: number) => Promise<void>;
	readonly clearAppBadge?: () => Promise<void>;
}

interface WebPushEventDataLike {
	readonly json: () => unknown;
}

export interface WebPushEventLike {
	readonly data: WebPushEventDataLike | null;
	readonly waitUntil: (promise: Promise<unknown>) => void;
}

export interface WebNotificationClickEventLike {
	readonly notification: WebWorkerNotificationLike;
	readonly action?: string;
	readonly reply?: string;
	readonly waitUntil: (promise: Promise<unknown>) => void;
}

export interface WebPushWorkerScopeLike {
	readonly location: { readonly origin: string };
	readonly registration: WebWorkerRegistrationLike;
	readonly clients: WebWorkerClientsLike;
	readonly navigator?: WebWorkerNavigatorLike;
	readonly addEventListener: {
		(type: "push", listener: (event: WebPushEventLike) => void): void;
		(type: "notificationclick", listener: (event: WebNotificationClickEventLike) => void): void;
	};
}

export function resolveWebPushClickRoute(input: WebPushClickInput): WebPushClickDecision {
	return resolveWebPushClick(input);
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Readonly<Record<string, unknown>>)
		: null;
}

function deliverWebPushPayload(
	scope: Pick<WebPushWorkerScopeLike, "registration" | "navigator">,
	rawPayload: unknown,
	routeFor?: (threadId: string) => string,
): Effect.Effect<void> {
	return Effect.gen(function* () {
		const decoded = decodeWebPushPayload(rawPayload);
		if (decoded._tag === "None") {
			return;
		}
		const payload = decoded.value;
		const nowMs = yield* Clock.currentTimeMillis;

		if (typeof payload.badgeCount === "number" && Number.isFinite(payload.badgeCount)) {
			const count = Math.max(0, Math.floor(payload.badgeCount));
			yield* Effect.tryPromise({
				try: async () => {
					if (count > 0) {
						await scope.navigator?.setAppBadge?.(count);
					} else {
						await scope.navigator?.clearAppBadge?.();
					}
				},
				catch: () => undefined,
			}).pipe(Effect.ignore);
		}

		const withdrawTag =
			payload.withdrawTag ?? (payload.kind === "withdraw" ? payload.tag : undefined);
		if (withdrawTag !== undefined && withdrawTag.length > 0) {
			yield* Effect.tryPromise({
				try: async () => {
					const openNotifications = await scope.registration.getNotifications({ tag: withdrawTag });
					for (const notification of openNotifications) {
						notification.close();
					}
				},
				catch: () => undefined,
			}).pipe(Effect.ignore);
		}

		if (payload.kind === "withdraw" || payload.kind === "badge") {
			return;
		}

		if (payload.expiresAt !== undefined && payload.expiresAt <= nowMs) {
			return;
		}

		if (payload.id === undefined || payload.id.trim().length === 0) {
			return;
		}
		if (payload.title === undefined || payload.title.trim().length === 0) {
			return;
		}

		const data: Record<string, unknown> = {
			notificationId: payload.id,
		};
		const route =
			payload.route ?? (payload.threadId !== undefined ? routeFor?.(payload.threadId) : undefined);
		if (route !== undefined) {
			data.route = route;
		}
		if (payload.threadId !== undefined) {
			data.threadId = payload.threadId;
		}

		yield* Effect.tryPromise({
			try: () =>
				scope.registration.showNotification(payload.title as string, {
					...(payload.body !== undefined && payload.body.length > 0 ? { body: payload.body } : {}),
					...(payload.tag !== undefined && payload.tag.length > 0 ? { tag: payload.tag } : {}),
					...(payload.silent !== undefined ? { silent: payload.silent } : {}),
					data,
				}),
			catch: () => undefined,
		}).pipe(Effect.ignore);
	});
}

function applyWebPushClickDecision(
	scope: Pick<WebPushWorkerScopeLike, "location" | "clients">,
	event: WebNotificationClickEventLike,
): Effect.Effect<WebPushClickDecision> {
	return Effect.gen(function* () {
		// invariant(BP05 §6.2 / M22 push.ts): always close the clicked notification before navigating or dispatching actions.
		event.notification.close();

		const data = asRecord(event.notification.data);
		const notificationId =
			data !== null && typeof data.notificationId === "string" ? data.notificationId : undefined;
		const route = data !== null && typeof data.route === "string" ? data.route : undefined;
		const threadId = data !== null && typeof data.threadId === "string" ? data.threadId : undefined;

		const windowClients = yield* Effect.tryPromise({
			try: () => scope.clients.matchAll({ type: "window" }),
			catch: () => [] as readonly WebWorkerWindowClientLike[],
		}).pipe(Effect.catch(() => Effect.succeed([] as readonly WebWorkerWindowClientLike[])));

		const clientInfos: readonly WebWindowClientInfo[] = windowClients.map((client) => ({
			id: client.id,
			focused: client.focused,
		}));

		const decision = resolveWebPushClickRoute({
			appOrigin: scope.location.origin,
			...(notificationId !== undefined ? { notificationId } : {}),
			...(route !== undefined ? { route } : {}),
			...(threadId !== undefined ? { threadId } : {}),
			...(typeof event.action === "string" && event.action.length > 0
				? { action: event.action }
				: {}),
			...(typeof event.reply === "string" ? { reply: event.reply } : {}),
			clients: clientInfos,
		});

		if (decision.kind === "ignore" || decision.kind === "suppress_invalid_route") {
			return decision;
		}

		if (decision.kind === "open_window") {
			const targetUrl = new URL(decision.url, scope.location.origin).href;
			yield* Effect.tryPromise({
				try: () => scope.clients.openWindow(targetUrl),
				catch: () => null,
			}).pipe(Effect.ignore);
			return decision;
		}

		const targetClient = windowClients.find((client) => client.id === decision.targetClientId);
		if (targetClient === undefined) {
			return decision;
		}

		if (decision.kind === "navigate_and_focus") {
			const targetUrl = new URL(decision.url, scope.location.origin).href;
			yield* Effect.tryPromise({
				try: async () => {
					const navigated = await targetClient.navigate(targetUrl);
					await (navigated ?? targetClient).focus();
				},
				catch: () => undefined,
			}).pipe(Effect.ignore);
			return decision;
		}

		yield* Effect.tryPromise({
			try: async () => {
				await targetClient.focus();
				targetClient.postMessage(decision.message);
			},
			catch: () => undefined,
		}).pipe(Effect.ignore);
		return decision;
	});
}

export function installWebPushHandlers(
	scope: WebPushWorkerScopeLike,
	routeFor?: (threadId: string) => string,
): void {
	scope.addEventListener("push", (event) => {
		if (event.data === null) {
			return;
		}
		let parsed: unknown;
		try {
			parsed = event.data.json();
		} catch {
			return;
		}
		event.waitUntil(Effect.runPromise(deliverWebPushPayload(scope, parsed, routeFor)));
	});

	scope.addEventListener("notificationclick", (event) => {
		event.waitUntil(Effect.runPromise(applyWebPushClickDecision(scope, event)));
	});
}
