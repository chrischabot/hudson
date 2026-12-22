import type { SharedView } from "@hudson/protocol/shared-ops";
import type { TeamPlan } from "@hudson/protocol/ssp/agents";
import type {
	Development,
	InboxAction,
	InboxCoverage,
	InboxEvidence,
	InboxFilters,
	InboxInstruction,
	InboxItem,
	InboxMember,
	InboxOrder,
	InboxProposal,
	InboxTab,
	InboxUpdate,
} from "@hudson/protocol/ssp/inbox";
import type { ArtifactRef, ReviewJob } from "@hudson/protocol/ssp/review";
import * as Schema from "effect/Schema";
import { type BriefView, briefHref, decodeBrief } from "../brief/model.ts";
import type { DocumentView } from "../document/model.ts";
import type { BoardView } from "../studio/model.ts";
import type { ActivityLine } from "./activity.ts";

type SendState = "idle" | "sending" | "checking" | "failed" | "changed";

export interface InboxScenario {
	readonly revision: number;
	readonly numbers: Readonly<Record<string, number | null>>;
	readonly time: { readonly from: number; readonly until: number } | null;
	readonly detached: readonly string[];
}

export interface InboxExchange {
	readonly key: string;
	readonly asked: string;
	readonly answer: string | null;
	readonly at: number;
	readonly earlier: boolean;
}

interface InboxAnswerDraft {
	readonly selected: Readonly<Record<string, readonly string[]>>;
	readonly text: Readonly<Record<string, string>>;
}

export interface InboxDetail {
	readonly itemId: string;
	readonly status: "loading" | "ready" | "unavailable" | "failed";
	readonly item: InboxItem | null;
	readonly body: readonly string[];
	readonly evidence: readonly InboxEvidence[];
	readonly proposal: InboxProposal | null;
	readonly instruction: InboxInstruction | null;
	readonly scenario: InboxScenario;
	readonly exchange: readonly InboxExchange[];
	readonly action: InboxAction | null;
	readonly sourceHref: string | null;
	readonly managerHref: string | null;
	readonly watching: boolean;
	readonly previous: InboxItem | null;
	readonly choice: number | null;
	readonly answers: InboxAnswerDraft;
	readonly scopeOpen: boolean;
	readonly panel: "none" | "reply" | "snooze" | "more" | "why" | "answers";
	readonly reply: string;
	readonly replyState: SendState;
	readonly unsaved: boolean;
	readonly send: SendState;
	readonly message: string | null;
	readonly evidenceOpen: boolean;
	readonly artifacts: readonly ArtifactRef[];
	readonly posters: Readonly<Record<string, string | null>>;
	readonly change: ReviewJob | null;
	readonly shared: SharedView | null;
	readonly left: readonly string[];
	readonly team: readonly InboxMember[];
	readonly plan: TeamPlan | null;
	readonly activity: readonly ActivityLine[];
}

export interface InboxViewData {
	readonly connected: boolean;
	readonly canBack: boolean;
	readonly canForward: boolean;
	readonly status: "loading" | "ready" | "failed";
	readonly nowMs: number;
	readonly tab: InboxTab;
	readonly order: InboxOrder | null;
	readonly filters: InboxFilters;
	readonly filtersOpen: boolean;
	readonly shown: readonly InboxItem[];
	readonly settled: ReadonlySet<string>;
	readonly waiting: number;
	readonly urgent: InboxItem | null;
	readonly counts: {
		readonly needsYou: number;
		readonly inProgress: number;
		readonly closed: number;
	};
	readonly accountNeedsYou: number;
	readonly snoozed: number;
	readonly nextSnoozeAt: number | null;
	readonly coverage: InboxCoverage | null;
	readonly more: boolean;
	readonly leadingUpdate: InboxUpdate | null;
	readonly unseenUpdates: number;
	readonly updates: readonly InboxUpdate[] | null;
	readonly completed: readonly InboxItem[] | null;
	readonly leading: Development | null;
	readonly developments: number;
	readonly brief: BriefView | null;
	readonly board: BoardView | null;
	readonly document: DocumentView | null;
	readonly detail: InboxDetail | null;
	readonly masterDetail?: boolean;
	readonly cachedDetails?: Readonly<Record<string, InboxDetail>> | undefined;
	readonly beside: string | null;
	readonly handed: { readonly itemId: string; readonly text: string } | null;
	readonly celebrate: boolean;
	readonly announcement: string;
}

export const EMPTY_INBOX: InboxViewData = {
	connected: false,
	canBack: false,
	canForward: false,
	status: "loading",
	nowMs: 0,
	tab: "needs_you",
	order: null,
	filters: {},
	filtersOpen: false,
	shown: [],
	settled: new Set(),
	waiting: 0,
	urgent: null,
	counts: { needsYou: 0, inProgress: 0, closed: 0 },
	accountNeedsYou: 0,
	snoozed: 0,
	nextSnoozeAt: null,
	coverage: null,
	more: false,
	leadingUpdate: null,
	unseenUpdates: 0,
	updates: null,
	completed: null,
	leading: null,
	developments: 0,
	brief: null,
	board: null,
	document: null,
	detail: null,
	beside: null,
	handed: null,
	celebrate: false,
	announcement: "",
};

export const InboxEvent = Schema.Struct({
	kind: Schema.Literals([
		"open",
		"source",
		"close",
		"back",
		"forward",
		"tab",
		"order",
		"filters",
		"filter",
		"clear-filters",
		"show-waiting",
		"retry",
		"more-rows",
		"step",
		"primary",
		"choose",
		"pick",
		"answer",
		"answer-text",
		"decline",
		"scope",
		"panel",
		"reply-text",
		"reply-send",
		"snooze",
		"wake",
		"dismiss",
		"evidence",
		"watch",
		"updates",
		"read-update",
		"unmute",
		"completed",
		"toggle-master-detail",
		"review-changes",
		"try",
		"try-time",
		"try-reset",
		"detach",
		"beside",
		"review",
		"agents",
		"team",
		"member",
		"brief",
		"board",
		"document",
		"instruction",
		"shared",
	]),
	id: Schema.optionalKey(Schema.String),
	value: Schema.optionalKey(Schema.String),
	index: Schema.optionalKey(Schema.Int),
});
export type InboxEvent = typeof InboxEvent.Type;

export const untried = (revision: number): InboxScenario => ({
	revision,
	numbers: {},
	time: null,
	detached: [],
});

export const tried = ({ detached, numbers, time }: InboxScenario): boolean =>
	time !== null || detached.length > 0 || Object.keys(numbers).length > 0;

export const openingDetail = (
	itemId: string,
	item: InboxItem | null,
	reply: string,
): InboxDetail => ({
	itemId,
	status: "loading",
	item,
	body: [],
	evidence: [],
	proposal: null,
	instruction: null,
	scenario: untried(item?.revision ?? 0),
	exchange: [],
	action: null,
	sourceHref: null,
	managerHref: null,
	watching: false,
	previous: null,
	choice: null,
	answers: { selected: {}, text: {} },
	scopeOpen: false,
	panel: reply === "" ? "none" : "reply",
	reply,
	replyState: "idle",
	unsaved: false,
	send: "idle",
	message: null,
	evidenceOpen: false,
	artifacts: [],
	posters: {},
	change: null,
	shared: null,
	left: [],
	team: [],
	plan: null,
	activity: [],
});

interface InboxPlace {
	readonly tab: InboxTab;
	readonly itemId: string;
	readonly open: boolean;
}

export const encodePlace = (place: InboxPlace): string =>
	`${place.open ? "item" : "list"}~${place.tab}~${place.itemId}`;

export const placeHref = (from: string): string => {
	const brief = decodeBrief(from);
	if (brief) return briefHref(brief);
	const [view, tab = "", ...id] = from.split("~");
	const known = tab === "in_progress" || tab === "closed" ? tab : "needs_you";
	const itemId = id.join("~");
	return view === "item" ? inboxHref(known, itemId) : inboxHref(known, undefined, itemId);
};

export const inboxHref = (tab: InboxTab, itemId?: string, focus?: string): string => {
	const params = new URLSearchParams();
	if (tab !== "needs_you") params.set("tab", tab);
	if (itemId !== undefined) params.set("item", itemId);
	if (focus) params.set("focus", focus);
	const query = params.toString();
	return query ? `/needs-you?${query}` : "/needs-you";
};

export const besideHref = (href: string, itemId: string | null): string => {
	const url = new URL(href, "http://hudson.invalid");
	if (itemId === null) url.searchParams.delete("item");
	else url.searchParams.set("item", itemId);
	return `${url.pathname}${url.search}`;
};

export const conversationOf = (
	{ actor, projectId }: InboxItem,
	sourceHref: string | null,
): string | undefined =>
	actor.kind === "manager" && projectId !== null
		? `/p/${encodeURIComponent(projectId)}`
		: actor.kind === "chief"
			? "/chief"
			: actor.threadId !== null
				? `/t/${encodeURIComponent(actor.threadId)}`
				: sourceHref?.split(/[?#]/u)[0];

export const revisionKey = (item: { readonly itemId: string; readonly revision: number }) =>
	`${item.itemId}@${item.revision}`;
