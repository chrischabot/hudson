import type { SspResult } from "@hudson/protocol/ssp";
import type { InboxAction, InboxFilters, InboxItem, InboxTab } from "@hudson/protocol/ssp/inbox";
import { comments } from "../shared/words.ts";
import { pickedComments, questionsOf } from "./choices.ts";
import { type InboxDetail, type InboxEvent, type InboxViewData, openingDetail } from "./model.ts";

export const submission = (
	action: InboxAction,
	detail: InboxDetail,
	decline: boolean,
): {
	readonly method: string;
	readonly params: Record<string, unknown>;
	readonly words: string;
} | null => {
	if (action.kind === "decision") {
		const index = detail.choice ?? action.recommended;
		const option = index === null ? undefined : action.card.options[index];
		if (index === null || option === undefined) return null;
		return {
			method: "room.answer",
			params: {
				scope: action.scope,
				seat: action.seat,
				thread: action.seat.thread,
				reply: {
					text: option,
					displayed: [{ id: action.card.id, version: action.card.version, digest: action.digest }],
					selectedId: action.card.id,
					optionIndex: index,
				},
			},
			words: option,
		};
	}
	if (action.kind === "review") {
		const { jobId, output, source } = action;
		const verdict = output === null ? "set_aside" : "accepted";
		return {
			method: "review.resolve",
			params: { source, jobId, output, verdict },
			words: verdict === "accepted" ? "Accepted" : "Set aside",
		};
	}
	if (action.kind === "shared") {
		const { digest, review, scope } = action;
		const picked = pickedComments(action, detail);
		return picked.length === 0
			? null
			: {
					method: "shared.apply",
					params: { scope, review, digest, comments: picked, notes: [] },
					words: `Sent ${comments(picked.length)} to your agents`,
				};
	}
	if (action.kind !== "interaction") return null;
	const resolution = decline
		? action.form === "question" || action.form === "plan_review"
			? { kind: action.form, outcome: "declined" }
			: { kind: "approval", decision: "deny" }
		: action.form === "question"
			? {
					kind: "question",
					outcome: "answered",
					answers: Object.fromEntries(
						questionsOf(action).map((q) => {
							const own = detail.answers.text[q.id]?.trim();
							const selected = detail.answers.selected[q.id] ?? [];
							return [
								q.id,
								{
									...(selected.length > 0 ? { selected } : {}),
									...(own ? { text: own } : {}),
								},
							];
						}),
					),
				}
			: action.form === "plan_review"
				? {
						kind: "plan_review",
						outcome: "approve",
						planRevision: action.payload.planRevision,
					}
				: { kind: "approval", decision: "allow_once" };
	return {
		method: "interaction.answer",
		params: {
			threadId: action.threadId,
			interactionId: action.interactionId,
			revision: action.revision,
			resolution,
		},
		words: decline ? "Declined" : action.form === "question" ? "Answer sent" : "Approved",
	};
};

export const toggled = <A>(list: readonly A[] | undefined, value: A): readonly A[] =>
	list?.includes(value) ? list.filter((entry) => entry !== value) : [...(list ?? []), value];
const tidy = (filters: InboxFilters): InboxFilters =>
	Object.fromEntries(
		Object.entries(filters).filter(
			([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0),
		),
	);

const LIST_FILTERS = ["projects", "actors", "harnesses", "kinds"] as const;

export function filterChange(filters: InboxFilters, name: string, value: string): InboxFilters {
	if (name === "unseen" || name === "snoozed")
		return tidy({ ...filters, [name]: filters[name] === true ? undefined : true });
	if (name === "levels") {
		const level = ([1, 2, 3, 4] as const).find((candidate) => String(candidate) === value);
		return level === undefined
			? filters
			: tidy({ ...filters, levels: toggled(filters.levels, level) });
	}
	const list = LIST_FILTERS.find((candidate) => candidate === name);
	return list === undefined
		? filters
		: tidy({ ...filters, [list]: toggled<string>(filters[list], value) });
}

export function answered(
	{ selected, text }: InboxDetail["answers"],
	{ id = "", index, kind, value = "" }: InboxEvent,
): InboxDetail["answers"] {
	return kind === "answer-text"
		? { selected, text: { ...text, [id]: value } }
		: {
				text,
				selected: { ...selected, [id]: index === 1 ? toggled(selected[id], value) : [value] },
			};
}

function hydratedDetailFromResult(
	itemId: string,
	result: SspResult<"inbox.get">,
): InboxDetail | null {
	if (result.item === null) return null;
	const base = openingDetail(itemId, result.item, result.draft?.text ?? "");
	return {
		...base,
		status: "ready",
		item: result.item,
		body: result.body,
		evidence: result.evidence,
		proposal: result.proposal,
		instruction: result.instruction,
		action: result.action,
		sourceHref: result.sourceHref,
		managerHref: result.managerHref,
		change: result.change,
		shared: result.shared,
		team: result.team,
		plan: result.plan,
		...(result.artifacts.length > 0 ? { artifacts: result.artifacts } : {}),
		watching: result.watch !== null,
	};
}

function resolveDockAnswerAction(
	target: InboxDetail,
	event: InboxEvent,
):
	| { readonly kind: "decision"; readonly index: number; readonly consequential: boolean }
	| {
			readonly kind: "question";
			readonly answers: InboxDetail["answers"];
			readonly submit: boolean;
	  }
	| null {
	const raw = event.index ?? Number(event.value);
	const optionIndex = Number.isInteger(raw) && raw >= 0 ? raw : -1;
	if (target.action?.kind === "decision") {
		if (optionIndex < 0 || optionIndex >= target.action.card.options.length) return null;
		return {
			kind: "decision",
			index: optionIndex,
			consequential: target.action.consequential,
		};
	}
	if (target.action?.kind === "interaction" && target.action.form === "question") {
		const questions = questionsOf(target.action);
		const first = questions[0];
		if (!first) return null;
		const label =
			optionIndex >= 0
				? (first.options?.[optionIndex]?.label ?? event.value ?? "")
				: (event.value ?? "");
		if (!label) return null;
		return {
			kind: "question",
			answers: answered(target.answers, { kind: "answer", id: first.id, value: label }),
			submit: questions.length === 1,
		};
	}
	return null;
}

export function createDockDetailBridge(deps: {
	readonly patch: (change: Partial<InboxViewData>) => void;
	readonly query: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly decodeDetail: (value: unknown) => SspResult<"inbox.get">;
	readonly patchDetail: (id: string, change: Partial<InboxDetail>) => void;
	readonly navigate: (href: string) => unknown;
	readonly itemHref: (tab: InboxTab, itemId?: string) => string;
	readonly submit: (d: InboxDetail) => Promise<unknown>;
	readonly focusScope: () => unknown;
	readonly onPresented: () => void;
}) {
	const cachedDetails = new Map<string, InboxDetail>();
	const cacheDetail = (d: InboxDetail | null) => {
		if (!d) return;
		cachedDetails.set(d.itemId, d);
		deps.patch({ cachedDetails: Object.fromEntries(cachedDetails) });
	};
	const fetchDetail = async (id: string) =>
		hydratedDetailFromResult(id, deps.decodeDetail(await deps.query("inbox.get", { itemId: id })));
	return {
		cacheDetail,
		prefetchNeeds: (items: readonly InboxItem[]) => {
			for (const entry of items.filter((i) => i.tab === "needs_you").slice(0, 4)) {
				const cached = cachedDetails.get(entry.itemId);
				if (cached?.item?.revision === entry.revision && cached.action !== null) continue;
				void fetchDetail(entry.itemId)
					.then(cacheDetail)
					.catch(() => undefined);
			}
		},
		dispatch: (event: InboxEvent, detail: InboxDetail | null, tab: InboxTab) =>
			dispatchDockChoiceOrAnswer({
				...deps,
				event,
				detail,
				tab,
				getCached: (id) => cachedDetails.get(id),
				cache: cacheDetail,
				fetchDetail,
			}),
	};
}

async function dispatchDockChoiceOrAnswer(ctx: {
	readonly event: InboxEvent;
	readonly detail: InboxDetail | null;
	readonly tab: "needs_you" | "in_progress" | "closed";
	readonly getCached: (id: string) => InboxDetail | undefined;
	readonly cache: (d: InboxDetail | null) => void;
	readonly fetchDetail: (id: string) => Promise<InboxDetail | null>;
	readonly patchDetail: (id: string, change: Partial<InboxDetail>) => void;
	readonly navigate: (href: string) => unknown;
	readonly itemHref: (tab: "needs_you" | "in_progress" | "closed", itemId?: string) => string;
	readonly submit: (d: InboxDetail) => Promise<unknown>;
	readonly focusScope: () => unknown;
	readonly onPresented: () => void;
}): Promise<void> {
	const { event, detail } = ctx;
	if (event.kind === "choose") {
		const idx = event.index ?? Number(event.value);
		if (!Number.isInteger(idx) || idx < 0) return;
		if (detail && (!event.id || detail.itemId === event.id)) {
			ctx.patchDetail(detail.itemId, { choice: idx, scopeOpen: false, message: null });
			ctx.onPresented();
			return;
		}
		if (!event.id) return;
		const target = ctx.getCached(event.id) ?? (await ctx.fetchDetail(event.id));
		if (target?.action?.kind !== "decision") return;
		ctx.cache({ ...target, choice: idx });
		if (!target.action.consequential) {
			await ctx.submit({ ...target, choice: idx });
			return;
		}
		await ctx.navigate(ctx.itemHref(ctx.tab, target.itemId));
		ctx.patchDetail(target.itemId, { choice: idx, scopeOpen: true, panel: "none" });
		ctx.focusScope();
		return;
	}
	if (!event.id) return;
	if (detail && (event.kind === "answer-text" || detail.itemId !== event.id)) {
		ctx.patchDetail(detail.itemId, { answers: answered(detail.answers, event) });
		ctx.onPresented();
		return;
	}
	const target =
		(detail?.itemId === event.id ? detail : ctx.getCached(event.id)) ??
		(await ctx.fetchDetail(event.id));
	if (!target) return;
	if (event.kind === "answer" && target.itemId === event.id) {
		const resolved = resolveDockAnswerAction(target, event);
		if (resolved?.kind === "decision") {
			if (!resolved.consequential) {
				await ctx.submit({ ...target, choice: resolved.index });
				return;
			}
			if (detail?.itemId !== target.itemId)
				await ctx.navigate(ctx.itemHref(ctx.tab, target.itemId));
			ctx.patchDetail(target.itemId, { choice: resolved.index, scopeOpen: true, panel: "none" });
			ctx.focusScope();
			return;
		}
		if (resolved?.kind === "question") {
			const updated = { ...target, answers: resolved.answers };
			ctx.cache(updated);
			ctx.patchDetail(target.itemId, { answers: resolved.answers });
			if (resolved.submit) await ctx.submit(updated);
			return;
		}
	}
	if (detail) {
		ctx.patchDetail(detail.itemId, { answers: answered(detail.answers, event) });
		ctx.onPresented();
	}
}
