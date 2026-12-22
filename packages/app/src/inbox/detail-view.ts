import type * as Html from "@effect/ui/html/Html";
import { asSentence } from "@hudson/protocol/decision-view";
import { renderIcon } from "@hudson/ui";
import { clockLabel, isThreadAlwaysAllowed } from "@hudson/ui-logic/inbox";
import { attachments } from "./attachments.ts";
import { choices, otherAnswers, primaryAction, sharedHold } from "./choices.ts";
import { comparison } from "./comparison.ts";
import { evidenceRow } from "./evidence.ts";
import { settledView } from "./instruction.ts";
import type { InboxDetail, InboxViewData } from "./model.ts";
import { progressView } from "./progress.ts";
import { exchangeView, relatedView } from "./related.ts";
import {
	type Emit,
	historyButtons,
	iconButton,
	levelName,
	priorityBars,
	sourceMark,
} from "./rows.ts";

const SEND_TEXT: Readonly<Record<InboxDetail["send"], string | null>> = {
	idle: null,
	sending: "Saving your answer…",
	checking: "Checking whether it went through…",
	failed: null,
	changed: null,
};

function ApprovalReceiptCard<Msg>(h: Html.H<Msg>, detail: InboxDetail) {
	const { action, item } = detail;
	if (item === null || action === null) return null;
	if (action.kind !== "decision" && action.kind !== "interaction") return null;
	const rows: (readonly [string, string])[] = [
		["Request", item.ask],
		["Where", item.projectName ?? item.subject],
	];
	const technical: (readonly [string, string])[] = [];
	let policyLabel = "Allowed once only";
	let threadAlways = false;
	if (action.kind === "decision" && action.card.approval) {
		const { terms } = action.card.approval;
		const effect = terms.action;
		rows.push(["Operation", effect.op]);
		if ("recipient" in effect) rows.push(["Goes to", effect.recipient]);
		if (effect.op === "spend")
			rows.push([
				"Amount",
				new Intl.NumberFormat(undefined, { style: "currency", currency: effect.currency }).format(
					effect.amountMinor / 100,
				),
			]);
		if ("connector" in effect && effect.connector) rows.push(["Affects", effect.connector.target]);
		rows.push(["Expires", new Date(terms.expiresMs).toLocaleString()]);
		const reason =
			effect.op === "spend" || effect.op === "disclose" || effect.op === "delete_resource"
				? effect.op
				: "external";
		threadAlways = isThreadAlwaysAllowed(reason);
		policyLabel = threadAlways
			? "Can allow for this thread"
			: "Allowed once only (thread-wide grant prohibited)";
		technical.push(
			["Effect key", terms.effectKey],
			["Thread", terms.thread],
			["Generation", String(terms.generation)],
			["Terms digest", action.digest],
		);
	} else if (action.kind === "interaction") {
		const reason =
			typeof action.payload.reason === "string"
				? action.payload.reason
				: action.form === "approval"
					? "shell"
					: "external";
		threadAlways = action.form === "approval" && isThreadAlwaysAllowed(reason);
		policyLabel = threadAlways ? "Always allow in this thread available" : "Allowed once only";
		technical.push(
			["Interaction", action.interactionId],
			["Thread", action.threadId],
			["Revision", String(action.revision)],
		);
	}
	return h.section
		.attrs({
			"data-slot": "inbox-scope",
			"data-approval-receipt": "true",
			"data-thread-always": threadAlways ? "true" : "false",
			"aria-labelledby": "inbox-scope-title",
		})
		.children(
			h.div
				.attr("data-slot", "approval-receipt-header")
				.style({
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "8px",
				})
				.children(
					h.h3
						.attrs({ id: "inbox-scope-title", tabindex: "-1" })
						.children("Check this before it happens"),
					h.span
						.attrs({ "data-slot": "approval-policy-badge" })
						.style({
							fontSize: "12px",
							padding: "2px 8px",
							borderRadius: "999px",
							background: "var(--mc-hover)",
						})
						.children(policyLabel),
				),
			h.dl.children(rows.flatMap(([term, value]) => [h.dt.children(term), h.dd.children(value)])),
			technical.length > 0
				? h.details
						.attrs({ "data-slot": "approval-technical-details" })
						.style({ marginTop: "8px", fontSize: "13px", color: "var(--mc-quiet)" })
						.children(
							h.summary.children("Technical provenance"),
							h.dl.children(
								technical.flatMap(([term, value]) => [h.dt.children(term), h.dd.children(value)]),
							),
						)
				: null,
		);
}

function scopeReview<Msg>(h: Html.H<Msg>, detail: InboxDetail) {
	if (!detail.scopeOpen) return null;
	return ApprovalReceiptCard(h, detail);
}

function changedNotice<Msg>(h: Html.H<Msg>, detail: InboxDetail, emit: Emit<Msg>) {
	const { item, previous } = detail;
	if (previous === null || item === null) return null;
	return h.div.attrs({ "data-slot": "inbox-changed", role: "alert" }).children(
		h.strong.children("This changed since you opened it."),
		previous.ask !== item.ask ? h.p.children(h.s.children(previous.ask), " ", item.ask) : null,
		h.button
			.attrs({ type: "button", "data-slot": "inbox-link", "data-inbox-focus": "changes" })
			.on("click", () => emit({ kind: "review-changes" }))
			.children("I’ve read the change"),
	);
}

const SNOOZES = [
	["1h", "In an hour"],
	["evening", "This evening"],
	["tomorrow", "Tomorrow morning"],
	["monday", "Monday"],
] as const;

// invariant(mission-control-14): the actions of a request appear together, once its answers are known. If Reply came first, the answers would slide in under a pointer already on its way to it.
function dock<Msg>(h: Html.H<Msg>, detail: InboxDetail, emit: Emit<Msg>) {
	const { item } = detail;
	if (item === null || (item.tab === "needs_you" && detail.status === "loading")) return null;
	const primary = detail.previous === null ? primaryAction(detail) : null;
	const busy = detail.send === "sending" || detail.send === "checking";
	const destination =
		item.kind === "decision" || item.projectId !== null
			? item.projectId === null
				? "Chief"
				: "your product manager"
			: item.actor.name;
	const declines =
		detail.action?.kind === "interaction" && detail.scopeOpen && detail.previous === null;
	if (detail.panel === "reply")
		return h.form
			.attrs({ "data-slot": "inbox-reply", "aria-label": `Reply to ${destination}` })
			.on("submit", () => emit({ kind: "reply-send" }), { preventDefault: true })
			.children(
				h.textarea
					.attrs({
						rows: "3",
						"data-inbox-focus": "reply",
						"aria-label": `Reply to ${destination}`,
						placeholder: `Reply to ${destination}…`,
					})
					.value(detail.reply)
					.on("input", ({ value }) => emit({ kind: "reply-text", value })),
				h.div.children(
					h.small
						.attr("role", "status")
						.children(
							detail.replyState === "sending"
								? "Sending…"
								: detail.replyState === "checking"
									? "Checking whether it was sent…"
									: detail.replyState === "failed"
										? "Not sent. Your words are still here."
										: detail.unsaved
											? "Not saved yet. Keep this window open."
											: "Only you can see this until you send it.",
						),
					h.button
						.attrs({ type: "button", "data-slot": "inbox-link" })
						.on("click", () => emit({ kind: "panel", value: "none" }))
						.children("Close"),
					h.button
						.attrs({
							type: "submit",
							"data-slot": "inbox-send",
							...(detail.reply.trim() === "" || detail.replyState === "sending"
								? { disabled: "" }
								: {}),
						})
						.children(`Send to ${destination}`),
				),
			);
	return h.div
		.attrs({ "data-slot": "inbox-dock", role: "group", "aria-label": "Actions" })
		.children(
			primary !== null
				? h.button
						.key(`primary-${item.itemId}-${item.revision}`)
						.attrs({
							type: "button",
							"data-slot": "inbox-primary",
							"data-inbox-focus": "primary",
							"aria-description": `${item.ask} ${item.projectName ?? ""}`.trim(),
							...(primary.enabled && !busy ? {} : { disabled: "" }),
						})
						.on("click", () =>
							emit({
								kind: primary.event,
								id: primary.stage ?? item.itemId,
								index: item.revision,
							}),
						)
						.children(
							h.span.children(busy ? "Saving…" : primary.label),
							h.kbd.attr("aria-hidden", "true").children(renderIcon(h, "return", { size: 13 })),
						)
				: null,
			otherAnswers(h, detail, busy, emit),
			declines
				? h.button
						.attrs({
							type: "button",
							"data-slot": "inbox-decline",
							...(busy ? { disabled: "" } : {}),
						})
						.on("click", () => emit({ kind: "decline", id: item.itemId, index: item.revision }))
						.children("Decline")
				: null,
			item.tab === "in_progress"
				? h.button
						.attrs({ type: "button", "data-slot": "inbox-reply-pill" })
						.on("click", () => emit({ kind: "panel", value: "reply" }))
						.children(
							"Reply…",
							h.kbd.attrs({ "data-slot": "inbox-key", "aria-hidden": "true" }).children("R"),
						)
				: detail.managerHref !== null || item.actor.threadId !== null
					? iconButton(h, {
							icon: "thread",
							label: `Reply to ${destination} (R)`,
							slot: "inbox-dock-button",
							onPress: emit({ kind: "panel", value: "reply" }),
						})
					: null,
			item.tab === "needs_you"
				? h.span.attr("data-slot", "inbox-dock-tools").children(
						item.snoozedUntil !== null
							? h.button
									.attrs({ type: "button", "data-slot": "inbox-link" })
									.on("click", () => emit({ kind: "wake" }))
									.children("Wake now")
							: iconButton(h, {
									icon: "clock",
									label: "Snooze",
									slot: "inbox-dock-button",
									expanded: detail.panel === "snooze",
									onPress: emit({
										kind: "panel",
										value: detail.panel === "snooze" ? "none" : "snooze",
									}),
								}),
					)
				: null,
			detail.panel === "snooze"
				? h.div
						.attrs({ "data-slot": "inbox-menu", role: "group", "aria-label": "Snooze until" })
						.children(
							SNOOZES.map(([value, label]) =>
								h.button
									.attrs({ type: "button" })
									.on("click", () => emit({ kind: "snooze", value }))
									.children(label),
							),
						)
				: null,
		);
}

export interface InboxPeekTailState {
	readonly open: boolean;
	readonly threadId?: string | undefined;
	readonly title?: string | undefined;
	readonly lines: readonly { readonly role: string; readonly text: string }[];
}

export function inboxDetailView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly data: InboxViewData;
		readonly detail: InboxDetail;
		readonly emit: Emit<Msg>;
		readonly hideHeader?: boolean;
		readonly explained?: ReadonlySet<string>;
		readonly onExplain?: (itemId: string) => Msg;
		readonly peekTail?: InboxPeekTailState | undefined;
		readonly onPeekTail?: ((threadId: string | null) => Msg) | undefined;
	},
) {
	const { data, detail, emit } = options;
	const { item } = detail;
	const explainAsked =
		item !== null &&
		(options.explained?.has(item.itemId) === true ||
			detail.panel === "why" ||
			detail.exchange.some((entry) => entry.answer === null));
	const explainButton =
		item !== null && item.tab === "needs_you"
			? h.button
					.attrs({
						type: "button",
						"data-slot": "inbox-explain",
						"data-asked": explainAsked ? "true" : "false",
						...(explainAsked || detail.send === "sending" || detail.send === "checking"
							? { disabled: "" }
							: {}),
					})
					.style({
						height: "30px",
						padding: "0 10px",
						borderRadius: "15px",
						border: "1px solid var(--mc-line)",
						background: "var(--mc-paper)",
						color: "var(--mc-ink)",
						fontSize: "13px",
						fontWeight: "500",
						whiteSpace: "nowrap",
						flex: "none",
					})
					.on("click", () =>
						options.onExplain
							? options.onExplain(item.itemId)
							: emit({ kind: "panel", value: "why" }),
					)
					.children(explainAsked ? "Asked" : "Explain")
			: null;
	const crumb =
		item?.tab === "in_progress" ? "In progress" : item?.tab === "closed" ? "Closed" : "Inbox";
	const header = h.header.attrs({ "data-slot": "inbox-header", "data-detail": "true" }).children(
		data.beside === null ? historyButtons(h, data, emit) : null,
		data.beside !== null
			? null
			: h.nav.attr("aria-label", "Breadcrumb").children(
					h.button
						.attrs({ type: "button", "data-slot": "inbox-crumb" })
						.on("click", () => emit({ kind: "close" }))
						.children(crumb),
				),
		data.handed !== null
			? h.button
					.attrs({ type: "button", "data-slot": "inbox-handed" })
					.on("click", () => emit({ kind: "open", id: data.handed?.itemId ?? "" }))
					.children(renderIcon(h, "check", { size: 14 }), data.handed.text)
			: null,
		h.div.attr("data-slot", "inbox-header-actions").children(
			explainButton,
			options.onPeekTail && item?.actor.threadId
				? h.button
						.attrs({
							type: "button",
							"data-slot": "inbox-peek-button",
							"aria-expanded": options.peekTail?.open ? "true" : "false",
						})
						.on("click", () =>
							options.onPeekTail?.(options.peekTail?.open ? null : (item.actor.threadId ?? null)),
						)
						.children("Peek chat tail")
				: null,
			item?.tab === "needs_you" && data.beside === null
				? [
						iconButton(h, {
							icon: "chevron-up",
							label: "Previous item",
							disabled: data.shown[0]?.itemId === item.itemId,
							onPress: emit({ kind: "step", index: -1 }),
						}),
						iconButton(h, {
							icon: "chevron-down",
							label: "Next item",
							disabled: data.shown.at(-1)?.itemId === item.itemId,
							onPress: emit({ kind: "step", index: 1 }),
						}),
					]
				: null,
			item?.kind === "failure" && item.tab === "needs_you"
				? iconButton(h, {
						icon: "double-check",
						label: "Set aside",
						round: true,
						onPress: emit({ kind: "dismiss" }),
					})
				: null,
			item !== null
				? iconButton(h, {
						icon: "more-horizontal",
						label: "More",
						round: true,
						expanded: detail.panel === "more",
						onPress: emit({ kind: "panel", value: detail.panel === "more" ? "none" : "more" }),
					})
				: null,
			data.beside === null
				? null
				: iconButton(h, {
						icon: "close",
						label: "Close the question",
						round: true,
						onPress: emit({ kind: "close" }),
					}),
			detail.panel === "more" && item !== null
				? h.div.attrs({ "data-slot": "inbox-menu", role: "group", "aria-label": "More" }).children(
						item.tab === "needs_you"
							? h.button
									.attrs({ type: "button" })
									.on("click", () => emit({ kind: "panel", value: "why" }))
									.children("Why is this here?")
							: null,
						detail.sourceHref !== null && data.beside === null
							? h.button
									.attrs({ type: "button" })
									.on("click", () => emit({ kind: "source", id: item.itemId }))
									.children("Open the conversation")
							: null,
						item.tab !== "closed" && !detail.watching
							? h.button
									.attrs({ type: "button" })
									.on("click", () => emit({ kind: "watch" }))
									.children("Tell me when this finishes")
							: null,
					)
				: null,
		),
	);
	if (item === null)
		return h.div.attr("data-slot", "inbox-detail").children(
			header,
			h.div.attr("data-slot", "inbox-empty").children(
				h.h2.children(
					detail.status === "unavailable"
						? "This is no longer available"
						: detail.status === "failed"
							? "Couldn’t open this"
							: "Opening…",
				),
				detail.status === "failed"
					? h.button
							.attrs({ type: "button", "data-slot": "inbox-link" })
							.on("click", () => emit({ kind: "open", id: detail.itemId }))
							.children("Retry")
					: null,
			),
		);
	const told = new Set(detail.proposal?.outcomes.map((outcome) => outcome.blocked));
	const first = detail.evidence.filter(
		(e) =>
			!told.has(asSentence(e.label, e.detail)) &&
			(e.kind === "exception" ||
				e.state === "failed" ||
				e.state === "stale" ||
				(e.state === "missing" && e.kind !== "result")),
	);
	const compared =
		item.tab === "needs_you"
			? comparison(h, detail, data.nowMs, emit)
			: { above: null, below: null };
	const held = item.tab === "needs_you" ? sharedHold(detail) : null;
	const doubt = item.tab === "needs_you" ? detail.proposal?.doubt : null;
	const waiting = item.tab === "needs_you" ? detail.proposal?.waiting : null;
	const shown = new Set(detail.artifacts.map((artifact) => artifact.digest));
	const rest = detail.evidence.filter(
		(e) => !first.includes(e) && (e.detail !== "" || !shown.has(e.digest ?? "")),
	);
	const status = detail.message ?? SEND_TEXT[detail.send];
	const bare =
		item.kind === "mission" &&
		item.tab === "in_progress" &&
		detail.body.length + detail.evidence.length + detail.artifacts.length === 0;
	const sent = item.tab === "in_progress" ? detail.change : null;
	return h.div.attr("data-slot", "inbox-detail").children(
		options.hideHeader ? null : header,
		h.div.attrs({ "data-slot": "inbox-detail-scroll" }).children(
			h.article
				.key(item.itemId)
				.attr("data-slot", "inbox-article")
				.children(
					h.h1.attrs({ tabindex: "-1", "data-inbox-focus": "title" }).children(item.subject),
					h.div.attr("data-slot", "inbox-chips").children(
						item.tab === "needs_you" && item.priority.level > 2
							? h.button
									.attrs({
										type: "button",
										"aria-expanded": detail.panel === "why" ? "true" : "false",
										"aria-label": `${levelName(item.priority)} priority. Why this first?`,
										title: "Why this first?",
									})
									.on("click", () =>
										emit({ kind: "panel", value: detail.panel === "why" ? "none" : "why" }),
									)
									.children(priorityBars(h, item.priority), levelName(item.priority))
							: item.tab === "needs_you" || item.status === "In progress"
								? null
								: h.span.children(renderIcon(h, "clock", { size: 14 }), item.status),
					),
					detail.panel === "why"
						? h.p.attrs({ "data-slot": "inbox-why", role: "status" }).children(item.priority.reason)
						: null,
					changedNotice(h, detail, emit),
					h.div.attrs({ "data-slot": "inbox-card", "data-bare": bare ? "true" : "false" }).children(
						h.div.attr("data-slot", "inbox-byline").children(
							sent
								? sourceMark(h, { ...item.actor, kind: "person", name: "You" }, 28)
								: h.button
										.attrs({
											type: "button",
											"data-slot": "inbox-source",
											"aria-label": `Open the conversation with ${item.actor.name}`,
										})
										.on("click", () => emit({ kind: "source", id: item.itemId }))
										.children(sourceMark(h, item.actor, 28)),
							sent
								? [
										h.strong.children("You"),
										h.span.children(
											`sent ${sent.changes.length === 1 ? "1 change" : `${sent.changes.length} changes`} to your agents`,
										),
									]
								: h.strong.children(item.actor.name),
							h.time
								.attr("datetime", new Date(sent?.sentAt ?? item.updatedAt).toISOString())
								.children(clockLabel(sent?.sentAt ?? item.updatedAt, data.nowMs)),
							item.projectName !== null && item.projectName !== item.subject
								? h.small.children(item.projectName)
								: null,
						),
						item.ask !== item.subject && !(item.kind === "mission" && item.tab === "in_progress")
							? h.h2.attr("data-slot", "inbox-question").children(item.ask)
							: null,
						first.length > 0 || doubt || held
							? h.ul.attr("data-slot", "inbox-evidence").children(
									held
										? h.li
												.key("held")
												.attrs({
													id: "answers-held",
													"data-slot": "inbox-evidence-row",
													"data-state": "missing",
												})
												.children(renderIcon(h, "warning", { size: 17 }), h.strong.children(held))
										: null,
									doubt
										? h.li
												.key("doubt")
												.attrs({ "data-slot": "inbox-evidence-row", "data-state": "doubt" })
												.children(renderIcon(h, "warning", { size: 17 }), h.p.children(doubt))
										: null,
									first.map((entry) => evidenceRow(h, entry, data.nowMs)),
								)
							: null,
						settledView(h, detail, emit),
						detail.body.map((text, index) => h.p.key(String(index)).children(text)),
						attachments(h, detail, emit),
						compared.above,
						item.tab === "needs_you" ? choices(h, detail, emit) : null,
						compared.below,
						waiting
							? h.p
									.attr("data-slot", "inbox-cost")
									.children(renderIcon(h, "clock", { size: 15 }), waiting)
							: null,
						rest.length > 0
							? [
									h.button
										.attrs({
											type: "button",
											"data-slot": "inbox-disclosure",
											"aria-expanded": detail.evidenceOpen ? "true" : "false",
										})
										.on("click", () => emit({ kind: "evidence" }))
										.children(
											renderIcon(h, detail.evidenceOpen ? "chevron-down" : "chevron-right", {
												size: 14,
											}),
											detail.evidenceOpen ? "Hide the proof" : "Show the proof",
										),
									detail.evidenceOpen
										? h.ul
												.attr("data-slot", "inbox-evidence")
												.children(rest.map((entry) => evidenceRow(h, entry, data.nowMs)))
										: null,
								]
							: null,
						scopeReview(h, detail),
						options.hideHeader && explainButton
							? h.div.style({ marginTop: "12px" }).children(explainButton)
							: null,
					),
					exchangeView(h, detail),
					relatedView(h, detail, emit),
					item.kind === "decision" && detail.plan === null
						? null
						: progressView(h, detail, data, emit),
					status !== null
						? h.p
								.attrs({ "data-slot": "inbox-receipt", role: "status", "data-state": detail.send })
								.children(status)
						: null,
					options.peekTail?.open
						? h.aside
								.attrs({
									"data-slot": "inbox-peek-tail",
									role: "region",
									"aria-label": options.peekTail.title ?? "Chat tail",
								})
								.children(
									h.div.attr("data-slot", "inbox-peek-header").children(
										h.strong.children(options.peekTail.title ?? "Recent conversation"),
										options.onPeekTail
											? h.button
													.attrs({ type: "button", "data-slot": "inbox-link" })
													.on("click", () => options.onPeekTail?.(null))
													.children("Hide")
											: null,
									),
									options.peekTail.lines.length === 0
										? h.p.attr("data-slot", "inbox-peek-empty").children("No recent messages yet.")
										: h.ul.attr("data-slot", "inbox-peek-lines").children(
												options.peekTail.lines.map((line, i) =>
													h.li
														.key(String(i))
														.attr("data-role", line.role)
														.children(
															h.strong.children(`${line.role}: `),
															h.span.children(line.text),
														),
												),
											),
								)
						: null,
				),
		),
		dock(h, detail, emit),
	);
}

export function InboxBesideView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly data: InboxViewData;
		readonly detail: InboxDetail;
		readonly emit: Emit<Msg>;
	},
) {
	return h.aside
		.attrs({
			"data-slot": "inbox-screen",
			"data-beside": "true",
			"aria-label": options.detail.item?.subject ?? "Question",
		})
		.children(inboxDetailView(h, options));
}
