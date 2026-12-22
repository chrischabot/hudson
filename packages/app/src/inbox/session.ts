import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import type { InboxItem, InboxTab } from "@hudson/protocol/ssp/inbox";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import {
	type Arrangement,
	armed,
	arrange,
	DISARMED,
	EMPTY_ARRANGEMENT,
	neighbour,
	presented,
	pressed,
	released,
	type SnoozeChoice,
	snoozeInstant,
	successor,
	type Trigger,
} from "@hudson/ui-logic/inbox";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { attachAgents } from "../agents/attach.ts";
import { readBriefAddress } from "../brief/model.ts";
import { attachBrief } from "../brief/session.ts";
import { planHref } from "../document/model.ts";
import { attachDocument } from "../document/session.ts";
import { sourceTarget } from "../host-screen-reads.ts";
import { attachReview } from "../review/session.ts";
import type { HudsonAppController } from "../shell/types.ts";
import { attachBoard } from "../studio/session.ts";
import { resolveWorkspaceRoute } from "../workspace-views/routes.ts";
import { createDockDetailBridge, filterChange, submission, toggled } from "./answers.ts";
import { primaryAction } from "./choices.ts";
import { answerConfirmation } from "./confirm.ts";
import { type DeviceStorage, draftKeeper, readScenario, scenarioText } from "./drafts.ts";
import { enrich } from "./enrich.ts";
import { explored } from "./explore.ts";
import { attachInboxKeys, type InboxKeys } from "./keys.ts";
import {
	besideHref,
	conversationOf,
	encodePlace,
	type InboxDetail,
	type InboxEvent,
	type InboxViewData,
	inboxHref,
	openingDetail,
	placeHref,
	revisionKey,
	tried,
} from "./model.ts";
import { nameProjects } from "./project-names.ts";
import { Refused, refusal } from "./refused.ts";
import { relatedTo } from "./related.ts";
import { replyDesk } from "./reply.ts";
import { loadInboxScreen } from "./screen.ts";

type ListResult = SspResult<"inbox.list">;
type DetailResult = SspResult<"inbox.get">;

const decoder = <M extends "inbox.list" | "inbox.get" | "inbox.updates">(method: M) =>
	Schema.decodeUnknownSync(sspMethodTable[method].result as Schema.Decoder<SspResult<M>>);
const decodeList: (value: unknown) => ListResult = decoder("inbox.list");
const decodeDetail: (value: unknown) => DetailResult = decoder("inbox.get");
const decodeUpdates = decoder("inbox.updates");

// invariant(mission-control-16): after thinking something through, or while a linked question is open, the result stays on screen. Only a plain answer moves on by itself.
const staysOn = (detail: InboxDetail | null): boolean =>
	detail !== null &&
	(tried(detail.scenario) ||
		detail.exchange.length > 0 ||
		relatedTo(detail).some(({ state }) => state === "open"));

export function attachInbox(options: {
	readonly win: Window;
	readonly doc: Document;
	readonly controller: HudsonAppController;
	readonly post: (path: string, body: unknown) => Promise<Response>;
	readonly storage: DeviceStorage;
	readonly viewer: string;
	readonly signal: AbortSignal;
}) {
	const { controller, doc, post, signal, storage, win } = options;
	loadInboxScreen(doc);
	let arrangement: Arrangement = EMPTY_ARRANGEMENT;
	let known = new Map<string, InboxItem>();
	let live = new Set<string>();
	let trigger: Trigger = DISARMED;
	let pointerInside = false;
	let cursor: string | undefined;
	let lastHref = "";
	let wasClear: boolean | undefined;
	let returnTo: string | null = null;
	let restoring: string | null = null;
	let keys: InboxKeys = { held: () => false };

	const now = () => Effect.runSync(Clock.currentTimeMillis);
	const view = () => controller.getState().workspace.inbox;
	const patch = (
		change: Partial<InboxViewData> | ((data: InboxViewData) => Partial<InboxViewData>),
	) => {
		if (signal.aborted) return;
		controller.updateWorkspace((prev) => ({
			...prev,
			inbox: {
				...prev.inbox,
				nowMs: now(),
				...(typeof change === "function" ? change(prev.inbox) : change),
			},
		}));
	};
	const patchDetail = (
		itemId: string,
		change: Partial<InboxDetail> | ((detail: InboxDetail) => Partial<InboxDetail>),
	) =>
		patch(({ detail }) =>
			detail?.itemId === itemId
				? {
						detail: {
							...detail,
							...(typeof change === "function" ? change(detail) : change),
						},
					}
				: {},
		);
	const send = async (path: string, body: unknown): Promise<unknown> => {
		const response = await post(path, body);
		const reply = (await response.json().catch(() => ({}))) as {
			result?: unknown;
			code?: string;
			error?: string;
		};
		if (!response.ok) throw new Refused(reply.code ?? "unavailable", reply.error ?? "");
		return reply.result;
	};
	const query = (method: string, params: Record<string, unknown>) =>
		send("/room/query", { method, params });
	const mutate = (
		method: string,
		params: Record<string, unknown>,
		requestId: string = mintUuidv7Sync(),
	) => send("/room/mutate", { requestId, method, params });
	const hrefNow = () => controller.getState().history.current.parsed.href;
	const itemHref = (tab: InboxTab, itemId?: string) =>
		view().beside === null ? inboxHref(tab, itemId) : besideHref(hrefNow(), itemId ?? null);
	const navigate = (href: string, replace = false) =>
		void Effect.runPromise(replace ? controller.redirect(href) : controller.navigate(href));

	const engaged = () => {
		const { detail, filtersOpen } = view();
		return (
			detail !== null ||
			filtersOpen ||
			pointerInside ||
			doc.activeElement?.closest?.('[data-slot="inbox-rows"]') != null
		);
	};
	const project = () => {
		const shown = arrangement.shown.flatMap((id) => {
			const item = known.get(id);
			return item ? [item] : [];
		});
		return {
			shown,
			settled: new Set(arrangement.shown.filter((id) => !live.has(id))),
			waiting: arrangement.waiting.length,
			urgent:
				arrangement.waiting
					.flatMap((id) => known.get(id) ?? [])
					.find((item) => item.priority.level === 4) ?? null,
		};
	};
	const listParams = (data: InboxViewData) => ({
		tab: data.tab,
		filters: data.filters,
		...(data.order === null ? {} : { order: data.order }),
	});
	let generation = 0;
	const load = async (reset = false) => {
		const ticket = ++generation;
		const data = view();
		if (reset) {
			arrangement = EMPTY_ARRANGEMENT;
			known = new Map();
			live = new Set();
			patch({ ...project(), status: "loading" });
		}
		try {
			const list = decodeList(await query("inbox.list", listParams(data)));
			if (ticket !== generation || signal.aborted) return;
			const ids = list.items.map((item) => item.itemId);
			for (const item of list.items) known.set(item.itemId, item);
			live = new Set(ids);
			arrangement = arrange(arrangement, ids, engaged());
			cursor = list.nextCursor;
			const clear =
				list.accountNeedsYou === 0 &&
				list.unseenUpdates === 0 &&
				list.snoozed === 0 &&
				list.coverage.complete;
			const before = view();
			const arrived = list.accountNeedsYou - before.accountNeedsYou;
			patch({
				...project(),
				connected: true,
				status: "ready",
				counts: list.counts,
				accountNeedsYou: list.accountNeedsYou,
				snoozed: list.snoozed,
				nextSnoozeAt: list.nextSnoozeAt,
				coverage: list.coverage,
				more: list.nextCursor !== undefined,
				leadingUpdate: list.leadingUpdate,
				unseenUpdates: list.unseenUpdates,
				leading: list.leading,
				developments: list.developments,
				celebrate: clear && (wasClear === false || (wasClear === true && before.celebrate)),
				announcement: clear
					? wasClear === false
						? "You’re all caught up."
						: before.announcement
					: before.connected && arrived > 0
						? `${list.accountNeedsYou} waiting for you.`
						: before.announcement,
			});
			wasClear = clear;
			nameProjects(controller, list.coverage, signal, now());
			if (restoring !== null) focusRow(restoring);
			confirmation.again();
			if (view().updates !== null) await loadUpdates();
			if (view().completed !== null) await loadCompleted();
			dockBridge.prefetchNeeds(list.items);
		} catch {
			if (ticket === generation) patch({ connected: true, status: "failed" });
		}
	};
	const loadUpdates = async () => {
		const { updates } = decodeUpdates(await query("inbox.updates", { limit: 100 }));
		patch({ updates });
	};
	const loadCompleted = async () => {
		const { filters } = view();
		const list = decodeList(await query("inbox.list", { tab: "closed", filters, limit: 20 }));
		for (const item of list.items) known.set(item.itemId, item);
		patch({ completed: list.items });
	};

	const drafts = draftKeeper({
		win,
		storage,
		viewer: options.viewer,
		save: (draft) => mutate("inbox.draft", { ...draft }),
		unsaved: (itemId, unsaved) => patchDetail(itemId, { unsaved }),
	});
	// invariant(mission-control-05): each conversation has its own room and its own storage, so an unsent reply reaches the host before the page moves there.
	const leaveFor = (href: string) =>
		Promise.race([drafts.flush(), new Promise((resolve) => win.setTimeout(resolve, 1_500))]).then(
			() => navigate(href),
		);
	const sendKey = (key: string) => `hudson:inbox-send:${options.viewer}:${key}`;
	const ready = (detail: InboxDetail | null): string | null => {
		if (detail?.item == null || detail.previous !== null || detail.send !== "idle") return null;
		return primaryAction(detail)?.enabled ? revisionKey(detail.item) : null;
	};
	const settleFocus = (preferred: string) =>
		win.requestAnimationFrame(() => {
			if (signal.aborted) return;
			const find = (name: string) =>
				doc.querySelector<HTMLElement>(`[data-inbox-focus="${name}"]:not(:disabled)`);
			(find(preferred) ?? find("title"))?.focus({ preventScroll: true });
		});
	const openDetail = async (itemId: string) => {
		const kept = drafts.local(itemId);
		const detail = openingDetail(itemId, known.get(itemId) ?? null, kept?.text ?? "");
		patch({ detail: { ...detail, scenario: readScenario(kept?.scenario) ?? detail.scenario } });
		await readDetail(itemId, true);
	};
	const readDetail = async (itemId: string, opening: boolean) => {
		try {
			const result = decodeDetail(await query("inbox.get", { itemId }));
			const before = view().detail;
			if (before?.itemId !== itemId) return;
			if (result.item === null) return patchDetail(itemId, { status: "unavailable", item: null });
			const { item } = result;
			known.set(item.itemId, item);
			if (item.itemId !== itemId) return navigate(itemHref(item.tab, item.itemId), true);
			const local = drafts.local(itemId);
			const held = result.draft?.text ?? "";
			const adopt = opening && local?.synced !== false && before.reply === (local?.text ?? "");
			if (adopt) drafts.keep(itemId, held, result.draft?.scenario ?? "", true);
			else if (opening) void drafts.sync(itemId).catch(() => undefined);
			const scenario = adopt ? readScenario(result.draft?.scenario) : undefined;
			const changed = !opening && before.item !== null && before.item.revision !== item.revision;
			const moved = changed && before.item?.tab === "needs_you";
			const handled = moved && item.tab === "closed" && before.send === "idle";
			patchDetail(itemId, {
				status: "ready",
				item,
				body: result.body,
				evidence: result.evidence,
				proposal: result.proposal,
				instruction: result.instruction,
				...(scenario ? { scenario } : {}),
				action: result.action,
				sourceHref: result.sourceHref,
				managerHref: result.managerHref,
				change: result.change,
				shared: result.shared,
				team: result.team,
				plan: result.plan,
				...(result.artifacts.length > 0 ? { artifacts: result.artifacts } : {}),
				watching: result.watch !== null,
				...(adopt && held !== before.reply
					? { reply: held, panel: held === "" ? "none" : "reply" }
					: {}),
				...(moved && !handled && before.send === "idle"
					? { previous: before.previous ?? before.item, choice: null, scopeOpen: false }
					: {}),
				...(handled ? { message: `Already handled. ${item.disposition ?? ""}`.trim() } : {}),
			});
			const nextDetail = view().detail;
			if (nextDetail?.itemId === itemId) dockBridge.cacheDetail(nextDetail);
			trigger = presented(trigger, ready(nextDetail));
			void enrich({ view, patchDetail, query, post }, itemId).catch(() => undefined);
			void converse(itemId);
			if (opening) {
				settleFocus(view().detail?.panel === "reply" ? "reply" : "primary");
				if (!primaryAction(view().detail ?? before)) patch({ announcement: item.ask });
			}
			if (item.unseen && doc.visibilityState === "visible")
				await mutate("inbox.mark", { itemId: item.itemId, revision: item.revision, mark: "seen" })
					.then(() => known.set(item.itemId, { ...item, unseen: false }))
					.catch(() => undefined);
		} catch {
			patchDetail(itemId, { status: "failed" });
		}
	};

	const { converse, reply } = replyDesk({ view, patchDetail, query, mutate, drafts, storage, win });

	const eligible = (id: string) => live.has(id) && known.get(id)?.tab === "needs_you";
	const advance = (fromId: string, text: string) => {
		live.delete(fromId);
		const next = successor(arrangement.shown, fromId, eligible);
		patch({ handed: { itemId: fromId, text } });
		if (view().detail?.itemId !== fromId) return;
		if (view().beside !== null) return navigate(itemHref("needs_you"));
		if (next !== undefined) return navigate(inboxHref("needs_you", next), true);
		returnTo = null;
		navigate(inboxHref("needs_you"), true);
	};

	const onPresented = () => {
		trigger = presented(trigger, ready(view().detail));
	};
	const confirmation = answerConfirmation({ query, view, patchDetail, settled: onPresented });
	// invariant(mission-control-05): every answer keeps one stored request ID per exact revision and choice, so a lost reply is reconciled against the host before anything is sent again.
	const submit = async (detail: InboxDetail, decline = false) => {
		const { action, item } = detail;
		if (action === null || item === null) return;
		if (action.kind === "open") return navigate(action.href);
		if (action.kind === "interaction" && (action.form === "form" || action.form === "secret"))
			return detail.sourceHref === null ? undefined : navigate(detail.sourceHref);
		const call = submission(action, detail, decline);
		if (call === null) return;
		if (!win.navigator.onLine)
			return patchDetail(item.itemId, {
				message: "You’re offline. Reconnect and choose again. Nothing was sent.",
			});
		const key = sendKey(`${revisionKey(item)}:${call.words}`);
		const requestId = storage.get(key) ?? mintUuidv7Sync();
		storage.set(key, requestId);
		patchDetail(item.itemId, { send: "sending", message: null });
		const finish = async () => {
			storage.remove(key);
			known.set(item.itemId, { ...item, tab: "closed", status: call.words });
			if (view().beside !== null || staysOn(view().detail)) {
				live.delete(item.itemId);
				void load();
				await readDetail(item.itemId, false);
				patchDetail(item.itemId, { send: "idle", scopeOpen: false });
				return settleFocus("title");
			}
			advance(item.itemId, `${item.subject} · ${call.words}`);
			return void load();
		};
		try {
			const result = (await mutate(call.method, call.params, requestId)) as { kind?: string };
			if (call.method === "room.answer" && result.kind !== "answered") {
				storage.remove(key);
				patchDetail(item.itemId, { send: "idle", previous: item, choice: null });
				return await readDetail(item.itemId, false);
			}
			await finish();
		} catch (error) {
			if (error instanceof Refused && error.code === "conflict") {
				storage.remove(key);
				patchDetail(item.itemId, { send: "idle" });
				return await readDetail(item.itemId, false);
			}
			await confirmation.check(item, finish);
		}
	};

	const mark = async (item: InboxItem, kind: string, extra: Record<string, unknown> = {}) => {
		await mutate("inbox.mark", {
			itemId: item.itemId,
			revision: item.revision,
			mark: kind,
			...extra,
		});
	};
	const focusScope = () =>
		win.requestAnimationFrame(() => doc.getElementById("inbox-scope-title")?.focus());
	const dockBridge = createDockDetailBridge({
		patch,
		query,
		decodeDetail,
		patchDetail,
		navigate,
		itemHref,
		submit,
		focusScope,
		onPresented,
	});
	const handle = async (event: InboxEvent): Promise<void> => {
		const data = view();
		const { detail } = data;
		const item = detail?.item ?? null;
		switch (event.kind) {
			case "open":
				if (!event.id) return;
				returnTo = event.id;
				if (detail?.itemId === event.id) return openDetail(event.id);
				return navigate(itemHref(data.tab, event.id));
			case "beside":
				return event.id ? navigate(besideHref(hrefNow(), event.id)) : undefined;
			case "back":
				return void Effect.runPromise(controller.back());
			case "forward":
				return void Effect.runPromise(controller.forward());
			case "close":
				return navigate(itemHref(data.tab));
			case "source": {
				const source = known.get(event.id ?? "") ?? item;
				if (source === null) return;
				const href = conversationOf(source, detail?.sourceHref ?? null);
				if (href === undefined) return;
				const from = encodePlace({
					tab: data.tab,
					itemId: source.itemId,
					open: detail !== null,
				});
				const about =
					source.kind === "decision" ? `&item=${encodeURIComponent(source.itemId)}` : "";
				return leaveFor(`${href}?from=${encodeURIComponent(from)}${about}`);
			}
			case "brief":
				return brief.handle(event);
			case "board":
				return board.handle(event);
			case "document":
			case "instruction":
				return plan.handle(event);
			case "member": {
				if (!event.id || item === null) return;
				const from = encodePlace({ tab: data.tab, itemId: item.itemId, open: true });
				return leaveFor(`/t/${encodeURIComponent(event.id)}?from=${encodeURIComponent(from)}`);
			}
			case "agents":
				return agents.handle({
					name: event.id ?? "",
					...(event.value === undefined ? {} : { value: event.value }),
				});
			case "team":
				if (detail !== null) await agents.openStage(detail, event.id ?? "");
				return;
			case "review":
				return review.handle({
					name: event.id ?? "",
					...(event.value === undefined ? {} : { value: event.value }),
				});
			case "shared":
				return detail && event.value
					? patchDetail(detail.itemId, { left: toggled(detail.left, event.value) })
					: undefined;
			case "tab":
				return navigate(inboxHref((event.value ?? "needs_you") as InboxTab));
			case "order":
				patch({ order: event.value === "ranked" ? null : (event.value as "newest") });
				return load(true);
			case "filters":
				return patch({ filtersOpen: !data.filtersOpen });
			case "filter":
				patch({ filters: filterChange(data.filters, event.id ?? "", event.value ?? "") });
				return load(true);
			case "clear-filters":
				patch({ filters: {}, order: null });
				return load(true);
			case "show-waiting":
				arrangement = EMPTY_ARRANGEMENT;
				return load();
			case "retry":
				return load();
			case "more-rows": {
				if (cursor === undefined) return;
				const page = decodeList(await query("inbox.list", { ...listParams(data), cursor }));
				for (const entry of page.items) {
					known.set(entry.itemId, entry);
					live.add(entry.itemId);
				}
				arrangement = {
					...arrangement,
					shown: [...new Set([...arrangement.shown, ...page.items.map((i) => i.itemId)])],
				};
				cursor = page.nextCursor;
				return patch({ ...project(), more: cursor !== undefined });
			}
			case "step": {
				if (!detail) return;
				const next = neighbour(
					arrangement.shown,
					detail.itemId,
					event.index === -1 ? -1 : 1,
					(id) => live.has(id),
				);
				return next === undefined ? undefined : navigate(inboxHref(data.tab, next), true);
			}
			case "scope":
			case "primary":
			case "decline": {
				if (!detail || !item || event.id !== item.itemId || event.index !== item.revision) return;
				if (event.kind !== "decline" && !armed(trigger, revisionKey(item))) return;
				trigger = pressed(keys.held());
				if (event.kind === "scope") {
					patchDetail(item.itemId, { scopeOpen: true });
					focusScope();
					return;
				}
				return submit(detail, event.kind === "decline");
			}
			case "pick": {
				if (detail?.action?.kind !== "decision" || item === null) return;
				if (event.index === undefined || event.value !== String(item.revision)) return;
				const picked = { ...detail, choice: event.index };
				if (!detail.action.consequential) return submit(picked);
				patchDetail(item.itemId, { choice: event.index, scopeOpen: true, panel: "none" });
				trigger = pressed(keys.held());
				focusScope();
				return;
			}
			case "choose":
			case "answer":
			case "answer-text":
				return dockBridge.dispatch(event, detail, data.tab);
			case "try":
			case "try-time":
			case "try-reset":
			case "detach": {
				const scenario = detail && explored(detail, event);
				if (!scenario) return;
				drafts.write(detail.itemId, { scenario: scenarioText(scenario) });
				return patchDetail(detail.itemId, { scenario });
			}
			case "panel":
				if (!detail) return;
				patchDetail(detail.itemId, { panel: (event.value ?? "none") as InboxDetail["panel"] });
				return void settleFocus(event.value === "reply" ? "reply" : "primary");
			case "reply-text": {
				if (!detail) return;
				const words = event.value ?? "";
				drafts.write(detail.itemId, { text: words });
				return patchDetail(detail.itemId, { reply: words, replyState: "idle" });
			}
			case "reply-send":
				return detail ? reply(detail) : undefined;
			case "evidence":
				return detail
					? patchDetail(detail.itemId, { evidenceOpen: !detail.evidenceOpen })
					: undefined;
			case "review-changes":
				if (!detail) return;
				patchDetail(detail.itemId, { previous: null });
				onPresented();
				return void settleFocus("primary");
			case "snooze":
			case "wake":
			case "dismiss": {
				if (!item) return;
				const until = snoozeInstant((event.value ?? "1h") as SnoozeChoice, now());
				await mark(item, event.kind, event.kind === "snooze" ? { until } : {});
				if (event.kind === "wake") {
					await load();
					return readDetail(item.itemId, false);
				}
				advance(
					item.itemId,
					event.kind === "snooze"
						? `${item.subject} · back ${new Date(until).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`
						: `${item.subject} · set aside`,
				);
				return load();
			}
			case "watch":
				if (!item) return;
				await mutate("inbox.watch", {
					action: "create",
					itemId: item.itemId,
					condition: "finishes",
				});
				return patchDetail(item.itemId, {
					watching: true,
					panel: "none",
					message: `I’ll tell you when “${item.subject}” finishes.`,
				});
			case "updates":
				return data.updates === null ? loadUpdates() : patch({ updates: null });
			case "read-update":
				if (!event.id || event.index === undefined) return;
				await mutate("inbox.mark", { itemId: event.id, revision: event.index, mark: "seen" });
				return load();
			case "unmute":
				if (!event.id || !event.value) return;
				await mutate("events.rule.remove", { target: sourceTarget(event.value), ruleId: event.id });
				return load();
			case "completed":
				return data.completed === null ? loadCompleted() : patch({ completed: null });
			case "toggle-master-detail":
				return patch((cur) => ({ masterDetail: cur.masterDetail !== true }));
		}
	};

	const focusRow = (target: string) =>
		win.requestAnimationFrame(() => {
			const row = doc.querySelector<HTMLElement>(
				`[data-slot="inbox-row"][data-item-id="${CSS.escape(target)}"] [data-slot="inbox-subject"]`,
			);
			(
				row ??
				doc.querySelector<HTMLElement>('[data-slot="inbox-subject"]') ??
				doc.querySelector<HTMLElement>('[data-slot="inbox-tab"][aria-selected="true"]')
			)?.focus({ preventScroll: row === null });
			restoring = null;
		});
	const follow = () => {
		const { current, entries, index } = controller.getState().history;
		const { parsed } = current;
		const canBack = index > 0;
		const canForward = index < entries.length - 1;
		if (canBack !== view().canBack || canForward !== view().canForward)
			patch({ canBack, canForward });
		if (parsed.href === lastHref) return;
		lastHref = parsed.href;
		const route = resolveWorkspaceRoute(parsed);
		const beside = route.kind === "needs-you" ? null : (parsed.rawSearch.item ?? null);
		if (beside !== view().beside) patch({ beside });
		board.follow(route.kind === "thread" && !route.isNew ? route.threadId : null);
		plan.follow(
			route.kind !== "needs-you" && beside === null && parsed.rawSearch.plan
				? (controller.getState().workspace.project.roomBinding?.scope ?? null)
				: null,
		);
		brief.follow(
			route.kind === "needs-you" && route.itemId === undefined
				? readBriefAddress(parsed.rawSearch)
				: null,
		);
		if (route.kind !== "needs-you") {
			if (beside === null) patch({ detail: null });
			else if (view().detail?.itemId !== beside) void openDetail(beside);
			return;
		}
		const raw = parsed.rawSearch.tab;
		const tab: InboxTab = raw === "in_progress" || raw === "closed" ? raw : "needs_you";
		const open = view().detail?.itemId;
		if (tab !== view().tab) {
			patch({ tab });
			void load(true);
		}
		if (route.itemId !== undefined) {
			if (route.itemId !== open) void openDetail(route.itemId);
			return;
		}
		const { focus } = parsed.rawSearch;
		if (open === undefined) {
			if (focus) {
				restoring = focus;
				void load();
			}
			return;
		}
		patch({ detail: null });
		arrangement = EMPTY_ARRANGEMENT;
		restoring = returnTo ?? open;
		void load();
	};

	const run = (event: InboxEvent) =>
		void handle(event).catch(() => {
			const message = "That didn’t go through. Nothing was changed.";
			patch(({ detail }) => ({
				...(detail === null ? { announcement: message } : { detail: { ...detail, message } }),
			}));
		});
	keys = attachInboxKeys({
		doc,
		win,
		signal,
		view,
		active: () =>
			!review.covering() &&
			controller.getState().workspace.picker === null &&
			resolveWorkspaceRoute(controller.getState().history.current.parsed).kind === "needs-you",
		ready: () => ready(view().detail),
		handle: run,
		navigate,
		closeBeside: () => {
			if (view().beside === null) return false;
			run({ kind: "close" });
			return true;
		},
		placeToReturn: () => {
			const { from } = controller.getState().history.current.parsed.rawSearch;
			return from ? placeHref(from) : undefined;
		},
		letGo: () => {
			trigger = released(ready(view().detail));
		},
		pointer: (inside) => {
			pointerInside = inside;
		},
		closeScope: (itemId) => {
			patchDetail(itemId, { scopeOpen: false });
			trigger = presented(trigger, ready(view().detail));
			settleFocus("primary");
		},
		onPlan: () => {
			const detailItem = view().detail?.item;
			if (detailItem) run({ kind: "panel", id: detailItem.itemId, value: "plan" });
		},
		onExplain: (id) => id && run({ kind: "panel", id, value: "why" }),
		onSkip: (id) => id && run({ kind: "dismiss", id }),
	});
	const refresh = async () => {
		await load();
		const { detail } = view();
		if (detail !== null && detail.status !== "loading" && detail.send !== "sending")
			await readDetail(detail.itemId, false);
		await Promise.all([brief.refresh(), board.refresh(), plan.refresh(), review.refresh()]);
	};
	const desk = { win, doc, signal, view, patch, query, mutate, post, drafts };
	const common = { win, doc, controller, query, mutate, signal };
	const board = attachBoard(desk);
	const plan = attachDocument({
		...desk,
		refusal,
		changed: refresh,
		show: (scope) => navigate(planHref(hrefNow(), scope)),
		review: (value) => review.handle({ name: "open", value }),
	});
	const brief = attachBrief({
		...desk,
		navigate,
		now,
		mint: mintUuidv7Sync,
		refusal,
		leaveFor: (href) => void leaveFor(href),
		review: (value) => review.handle({ name: "open", value }),
	});
	const agents = attachAgents({
		...common,
		settings: () => void Effect.runPromise(controller.openSettings("models")),
		changed: async () => {
			const before = view().detail;
			await refresh();
			if (before?.item?.tab === "needs_you" && !eligible(before.itemId))
				advance(before.itemId, `${before.item?.subject} · Agent chosen`);
		},
		detail: () => view().detail,
	});
	const review = attachReview({
		...common,
		post,
		storage,
		viewer: options.viewer,
		now,
		codeOf: (error) => (error instanceof Refused ? error.code : undefined),
		go: navigate,
		back: () => void Effect.runPromise(controller.back()),
		changed: () => void load(),
	});
	doc.addEventListener("visibilitychange", drafts.flush, { signal });
	win.addEventListener("pagehide", drafts.flush, { signal });
	const unsubscribe = controller.subscribe(follow);
	signal.addEventListener("abort", unsubscribe, { once: true });
	follow();

	return { refresh, handle: run };
}
