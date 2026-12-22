import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import {
	type DesktopNativeContext,
	type ElectronNotificationLike,
	fail,
	idOf,
	type NativeHandlers,
	writeFileAtomic,
} from "./native.ts";

interface NoticeTarget {
	readonly threadId: string;
	readonly itemId?: string;
}

interface Notice {
	readonly id: string;
	readonly title: string;
	readonly body?: string;
	readonly silent?: boolean;
	readonly urgency?: "low" | "normal" | "critical";
	readonly route?: string;
	readonly actions?: readonly { readonly id: string; readonly label: string }[];
	readonly reply?: boolean;
	readonly answer?: Readonly<Record<string, unknown>>;
	readonly tier?: 0 | 1 | 2 | 3 | 4;
	readonly notificationUrgency?: "fyi" | "normal" | "urgent";
	readonly focusedSessionSuppressed?: boolean;
	readonly sound?: "none" | "default" | "Glass";
	readonly blocking?: boolean;
	readonly target?: NoticeTarget;
}

function resolveNativeBadgeCount(payload: unknown): number {
	if (typeof payload === "number") {
		return Number.isFinite(payload) ? Math.max(0, Math.floor(payload)) : 0;
	}
	if (payload !== null && typeof payload === "object") {
		const record = payload as { readonly count?: unknown; readonly blockingCount?: unknown };
		const candidate =
			typeof record.blockingCount === "number" ? record.blockingCount : record.count;
		if (typeof candidate === "number" && Number.isFinite(candidate)) {
			return Math.max(0, Math.floor(candidate));
		}
	}
	return 0;
}

function shouldPresentNativeNotice(notice: Notice): boolean {
	if (notice.focusedSessionSuppressed === true) return false;
	if (notice.tier === 0 || notice.tier === 1) return false;
	if (notice.notificationUrgency === "fyi") return false;
	return true;
}

function noticeRouteOf(notice: Notice): string | undefined {
	if (notice.route !== undefined) return notice.route;
	if (notice.target?.itemId !== undefined) {
		return `/needs-you?item=${encodeURIComponent(notice.target.itemId)}`;
	}
	if (notice.target?.threadId !== undefined) {
		return `/t/${encodeURIComponent(notice.target.threadId)}`;
	}
	return undefined;
}

interface PendingAction {
	readonly notificationId: string;
	readonly action: string;
	readonly reply?: string;
	readonly answer?: Readonly<Record<string, unknown>>;
	readonly route?: string;
	readonly prefer?: string;
	readonly recipient?: string;
}

export function makeNotifyHandlers(
	ctx: DesktopNativeContext & { readonly openRoute: (route: string) => Effect.Effect<void> },
): NativeHandlers {
	const journalPath = join(ctx.userData, "notification-answers.json");
	const live = new Map<
		string,
		{ readonly notice: ElectronNotificationLike; readonly windowId?: string }
	>();
	const ready: string[] = [];
	let pending: PendingAction[] = existsSync(journalPath)
		? (
				JSON.parse(readFileSync(journalPath, "utf8")) as {
					readonly v: 1;
					readonly answers: PendingAction[];
				}
			).answers.map(({ recipient: _recipient, ...action }) => action)
		: [];
	const persist = () =>
		writeFileAtomic(
			journalPath,
			new TextEncoder().encode(JSON.stringify({ v: 1, answers: pending.filter((a) => a.answer) })),
		);
	const deliver = () => {
		for (const [index, action] of pending.entries()) {
			if (action.recipient !== undefined) continue;
			const recipient =
				action.prefer !== undefined && ready.includes(action.prefer) ? action.prefer : ready.at(-1);
			if (recipient === undefined) continue;
			pending[index] = { ...action, recipient };
			const { prefer: _prefer, ...event } = action;
			Effect.runFork(ctx.emit("hudson:notify:action", event, recipient));
		}
		pending = pending.filter(
			(action) => action.answer !== undefined || action.recipient === undefined,
		);
		persist();
	};
	const press = (notice: Notice, action: string, reply?: string) => {
		const prefer = live.get(notice.id)?.windowId;
		const route = noticeRouteOf(notice);
		pending.push({
			...(prefer !== undefined ? { prefer } : {}),
			notificationId: notice.id,
			action,
			...(reply !== undefined ? { reply } : {}),
			...(notice.answer !== undefined ? { answer: notice.answer } : {}),
			...(route !== undefined ? { route } : {}),
		});
		persist();
		deliver();
	};
	ctx.onWindowClosed((windowId) => {
		ready.splice(0, ready.length, ...ready.filter((id) => id !== windowId));
		pending = pending.map(({ recipient, ...action }) =>
			recipient === undefined || recipient === windowId ? action : { ...action, recipient },
		);
		deliver();
	});
	return {
		"hudson:notify:show": (payload, sender) => {
			const notice = payload as Notice;
			if (!shouldPresentNativeNotice(notice)) {
				return Effect.succeed(undefined);
			}
			if (!ctx.electron.notifications.isSupported())
				return fail("hudson:notify:show", "This system does not support notifications.");
			return Effect.sync(() => {
				live.get(notice.id)?.notice.close();
				const actions = ctx.os === "macos" ? (notice.actions ?? []) : [];
				const urgent = notice.notificationUrgency === "urgent" || notice.urgency === "critical";
				const silent = urgent ? false : notice.sound === "none" ? true : notice.silent === true;
				const urgency = urgent ? "critical" : notice.urgency;
				const native = ctx.electron.notifications.create({
					title: notice.title,
					...(notice.body !== undefined ? { body: notice.body } : {}),
					silent,
					...(urgency !== undefined ? { urgency } : {}),
					actions: actions.map((action) => ({ type: "button", text: action.label })),
					...(ctx.os === "macos" && notice.reply === true ? { hasReply: true } : {}),
				});
				native.on("click", () => press(notice, "open"));
				native.on("action", ((_event: unknown, index: number) =>
					press(notice, actions[index]?.id ?? "open")) as never);
				native.on("reply", ((_event: unknown, reply: string) =>
					press(notice, "reply", reply)) as never);
				native.on("close", () => {
					if (live.get(notice.id)?.notice === native) live.delete(notice.id);
				});
				live.set(notice.id, {
					notice: native,
					...(sender.windowId !== undefined ? { windowId: sender.windowId } : {}),
				});
				native.show();
				return undefined;
			});
		},
		"hudson:notify:badge": (payload) =>
			Effect.sync(() => {
				ctx.electron.app.setBadgeCount(resolveNativeBadgeCount(payload));
				return undefined;
			}),
		"hudson:notify:subscribe": (_payload, sender) =>
			Effect.sync(() => {
				if (sender.windowId !== undefined && !ready.includes(sender.windowId))
					ready.push(sender.windowId);
				deliver();
				return undefined;
			}),
		"hudson:notify:clear": (payload) =>
			Effect.sync(() => {
				if (typeof payload === "string" && payload.length > 0) {
					live.get(payload)?.notice.close();
					live.delete(payload);
					pending = pending.filter((action) => action.notificationId !== payload);
					persist();
					return undefined;
				}
				for (const entry of live.values()) entry.notice.close();
				live.clear();
				pending = [];
				persist();
				return undefined;
			}),
		"hudson:notify:owns": (payload, sender) =>
			Effect.succeed(
				pending.some(
					(action) =>
						action.notificationId === idOf(payload) && action.recipient === sender.windowId,
				),
			),
		"hudson:notify:finish": (payload, sender) => {
			const input = payload as { readonly id: string; readonly review: boolean };
			const action = pending.find(
				(entry) => entry.notificationId === input.id && entry.recipient === sender.windowId,
			);
			if (action === undefined)
				return fail("hudson:notify:finish", "This window does not hold that notification answer.");
			pending = pending.filter((entry) => entry !== action);
			persist();
			return input.review && action.route !== undefined
				? Effect.as(ctx.openRoute(action.route), undefined)
				: Effect.succeed(undefined);
		},
	};
}
