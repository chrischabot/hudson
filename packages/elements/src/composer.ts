import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type { AttachmentView, QueuedInput } from "@hudson/shared/conversation";
import { Badge, Button, ButtonGroup, Progress, renderIcon } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type ContextBreakdown, renderContextRing } from "./quote-selection.ts";

export interface FastReplyState<Msg> {
	readonly on: boolean;
	readonly toggle: Msg;
}

const FastReply = <Msg>(h: Html.H<Msg>, { on, toggle }: FastReplyState<Msg>) =>
	Button(h, {
		variant: "ghost",
		size: "icon",
		icon: "bolt",
		ariaLabel: "Fast reply",
		onPress: toggle,
	}).attrs({ title: "Fast reply", "aria-pressed": on ? "true" : "false" });

const AttachmentRetry = <Msg>(
	h: Html.H<Msg>,
	attachment: {
		readonly id: string;
		readonly state: string;
		readonly evicted?: boolean | undefined;
	},
	on: {
		readonly onReattachAttachment?: ((id: string) => Msg | undefined) | undefined;
		readonly onRetryAttachment?: ((id: string) => Msg | undefined) | undefined;
	},
) =>
	attachment.evicted === true
		? Button<Msg>(h, {
				variant: "outline",
				size: "sm",
				onPress: on.onReattachAttachment?.(attachment.id),
				children: "Attach again",
			})
		: attachment.state === "error"
			? Button<Msg>(h, {
					variant: "outline",
					size: "sm",
					icon: "refresh",
					onPress: on.onRetryAttachment?.(attachment.id),
					children: "Retry",
				})
			: null;

export type { ContextBreakdown };

export type ComposerWhenBusy = "steer" | "followUp";

export type CompletionTriggerKind = "mention" | "command" | "skill";

export interface CompletionTrigger {
	readonly kind: CompletionTriggerKind;
	readonly query: string;
	readonly start: number;
	readonly end: number;
}

export interface CompletionItem {
	readonly id: string;
	readonly kind: CompletionTriggerKind;
	readonly label: string;
	readonly insertText: string;
	readonly description?: string | undefined;
	readonly source?: "remote" | "local" | undefined;
}

export interface ComposerAttachment extends AttachmentView {
	readonly evicted?: boolean | undefined;
}

export type VoiceCloudConsent = "local" | "cloud-consented" | "cloud-required";

export interface VoiceDictationState {
	readonly supported: boolean;
	readonly recording: boolean;
	readonly cloudConsent: VoiceCloudConsent;
	readonly autoStopReason?: string | undefined;
	readonly remainingAutoStopMs?: number | undefined;
	readonly transcriptPreview?: string | undefined;
}

export interface ComposerKeyEventLike {
	readonly key: string;
	readonly shift?: boolean | undefined;
	readonly ctrl?: boolean | undefined;
	readonly alt?: boolean | undefined;
	readonly meta?: boolean | undefined;
	readonly composing?: boolean | undefined;
	readonly isComposing?: boolean | undefined;
	readonly keyCode?: number | undefined;
}

export type ComposerKeyAction =
	| "suppress-ime"
	| "menu-prev"
	| "menu-next"
	| "menu-accept"
	| "menu-dismiss"
	| "submit"
	| "queue"
	| "ghost-accept"
	| "newline"
	| "noop";

export function isImeKeyEvent(event: ComposerKeyEventLike): boolean {
	return (
		event.composing === true ||
		event.isComposing === true ||
		event.keyCode === 229 ||
		event.key === "Process"
	);
}

export function evaluateComposerKeydown(
	event: ComposerKeyEventLike,
	ctx: {
		readonly menuOpen: boolean;
		readonly menuItemCount: number;
		readonly canSubmit: boolean;
		readonly submitOnModEnter?: boolean | undefined;
		readonly tabToQueueEnabled?: boolean | undefined;
		readonly hasGhostSuggestion?: boolean | undefined;
	},
): ComposerKeyAction {
	if (isImeKeyEvent(event)) return "suppress-ime";
	if (ctx.menuOpen && ctx.menuItemCount > 0) {
		if (event.key === "ArrowUp") return "menu-prev";
		if (event.key === "ArrowDown") return "menu-next";
		if (event.key === "Enter" || event.key === "Tab") return "menu-accept";
		if (event.key === "Escape") return "menu-dismiss";
	}
	if (event.key === "Escape" && ctx.menuOpen) return "menu-dismiss";
	if (event.key === "Tab") {
		if (ctx.tabToQueueEnabled === true && ctx.canSubmit) return "queue";
		if (ctx.hasGhostSuggestion === true) return "ghost-accept";
	}
	if (event.key === "ArrowRight" && ctx.hasGhostSuggestion === true) return "ghost-accept";
	if (event.key !== "Enter") return "noop";
	if (event.shift === true || event.alt === true) return "newline";
	if (ctx.submitOnModEnter === true)
		return event.meta || event.ctrl ? (ctx.canSubmit ? "submit" : "noop") : "newline";
	return ctx.canSubmit ? "submit" : "noop";
}

export const nextCompletionIndex = (cur: number, len: number, dir: "prev" | "next"): number =>
	len <= 0 ? -1 : (cur + (dir === "next" ? 1 : -1) + len) % len;

export function detectCompletionTrigger(value: string, caret: number): CompletionTrigger | null {
	const safeCaret = Math.max(0, Math.min(value.length, caret));
	let start = safeCaret;
	while (start > 0 && !/\s/.test(value[start - 1] ?? "")) start -= 1;
	if (start >= safeCaret) return null;
	const token = value.slice(start, safeCaret);
	if (token.startsWith("/") && (start === 0 || value[start - 1] === "\n")) {
		const q = token.slice(1);
		return q.startsWith("skill:")
			? { kind: "skill", query: q.slice(6), start, end: safeCaret }
			: { kind: "command", query: q, start, end: safeCaret };
	}
	const spaceBefore = start === 0 || /\s/.test(value[start - 1] ?? "");
	if (spaceBefore && token.startsWith("@"))
		return { kind: "mention", query: token.slice(1), start, end: safeCaret };
	if (spaceBefore && token.startsWith("$"))
		return { kind: "skill", query: token.slice(1), start, end: safeCaret };
	return null;
}

export function filterCompletionItems(
	primaryItems: readonly CompletionItem[],
	trigger: CompletionTrigger | null,
	localFallbackItems: readonly CompletionItem[] = [],
): readonly CompletionItem[] {
	if (trigger === null) return [];
	const q = trigger.query.trim().toLowerCase();
	const scoreOf = (i: CompletionItem) => {
		if (!q) return 10;
		const l = i.label.toLowerCase();
		const t = i.insertText.toLowerCase();
		if (l === q || t === q) return 300;
		if (l.startsWith(q) || t.startsWith(q)) return 200;
		if (l.includes(q) || t.includes(q) || i.id.toLowerCase().includes(q)) return 100;
		return i.description?.toLowerCase().includes(q) ? 50 : -1;
	};
	const rank = (pool: readonly CompletionItem[]) =>
		pool
			.filter((i) =>
				trigger.kind === "command"
					? i.kind === "command" || i.kind === "skill"
					: i.kind === trigger.kind,
			)
			.map((item) => ({ item, score: scoreOf(item) }))
			.filter((e) => e.score >= 0)
			.sort((a, b) => b.score - a.score)
			.map((e) => e.item);
	const primary = rank(primaryItems);
	return primary.length > 0 ? primary : rank(localFallbackItems);
}

export function applyCompletionSelection(
	value: string,
	caret: number,
	trigger: CompletionTrigger,
	item: CompletionItem,
): { readonly value: string; readonly caret: number } {
	const safeStart = Math.max(0, Math.min(value.length, trigger.start));
	const safeEnd = Math.max(safeStart, Math.min(value.length, Math.max(trigger.end, caret)));
	const prefix = value.slice(0, safeStart);
	const suffix = value.slice(safeEnd);
	const needsTrailingSpace = suffix.length === 0 || !/^\s/.test(suffix);
	const inserted = needsTrailingSpace ? `${item.insertText} ` : item.insertText;
	const nextValue = `${prefix}${inserted}${suffix}`;
	return {
		value: nextValue,
		caret: prefix.length + inserted.length,
	};
}

export type ComposerPasteClassification =
	| { readonly kind: "files"; readonly files: readonly File[]; readonly hasImage: boolean }
	| { readonly kind: "text"; readonly text: string };

export function classifyComposerPaste(payload: {
	readonly text: string;
	readonly files: readonly File[];
}): ComposerPasteClassification {
	return payload.files.length > 0
		? {
				kind: "files",
				files: payload.files,
				hasImage: payload.files.some((f) => f.type.toLowerCase().startsWith("image/")),
			}
		: { kind: "text", text: payload.text };
}

export const hasImageAttachment = (attachments: readonly ComposerAttachment[]): boolean =>
	attachments.some((a) => a.role === "image" || a.mediaType.toLowerCase().startsWith("image/"));

export const resolveEffectiveWhenBusy = (
	requested: ComposerWhenBusy,
	attachments: readonly ComposerAttachment[],
): ComposerWhenBusy => (hasImageAttachment(attachments) ? "followUp" : requested);

export const formatBytes = (bytes: number): string =>
	!Number.isFinite(bytes) || bytes < 0
		? "0 B"
		: bytes < 1024
			? `${Math.round(bytes)} B`
			: bytes < 1048576
				? `${(bytes / 1024).toFixed(1)} KB`
				: `${(bytes / 1048576).toFixed(1)} MB`;

export const ComposerImeGuardMount = Mount.make(
	"HudsonComposerImeGuard",
	{ args: { value: Schema.String, caret: Schema.optional(Schema.Number) } },
	(node: HTMLTextAreaElement, args, changes) =>
		Effect.gen(function* () {
			let disposed = false;
			let appliedValue = args.value;
			let appliedCaret = args.caret;
			const setIme = (on: boolean) =>
				on
					? node.setAttribute("data-ime-composing", "true")
					: node.removeAttribute("data-ime-composing");
			const syncCaret = (v: string, nextCaret: number | undefined) => {
				if (disposed) return;
				const apply = () => {
					if (disposed || !node.isConnected) return;
					if (node.value !== v) node.value = v;
					if (nextCaret === undefined) return;
					const c = Math.max(0, Math.min(node.value.length, Math.trunc(nextCaret)));
					if (node.selectionStart !== c || node.selectionEnd !== c)
						try {
							node.setSelectionRange(c, c);
						} catch {}
				};
				apply();
				queueMicrotask(apply);
			};
			const abort = new AbortController();
			const opt = { signal: abort.signal };
			node.addEventListener(
				"keydown",
				(e: KeyboardEvent) => {
					const ime = isImeKeyEvent(e);
					setIme(ime);
					if (ime && (e.key === "Enter" || e.keyCode === 229)) e.stopImmediatePropagation();
				},
				{ capture: true, signal: abort.signal },
			);
			node.addEventListener("compositionstart", () => setIme(true), opt);
			node.addEventListener("compositionend", () => setIme(false), opt);
			syncCaret(args.value, args.caret);
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					disposed = true;
					abort.abort();
				}),
			);
			yield* Stream.runForEach(changes, (n) =>
				Effect.sync(() => {
					if (n.value === appliedValue && n.caret === appliedCaret) return;
					appliedValue = n.value;
					appliedCaret = n.caret;
					syncCaret(n.value, n.caret);
				}),
			);
			return Component.noop;
		}),
);

export interface ComposerSurfaceProps<Msg> {
	readonly value: string;
	readonly caret?: number | undefined;
	readonly placeholder?: string | undefined;
	readonly ghostSuggestion?: string | undefined;
	readonly disabled?: boolean | undefined;
	readonly busy?: boolean | undefined;
	readonly whenBusy: ComposerWhenBusy;
	readonly tabToQueueEnabled?: boolean | undefined;
	readonly attachments: readonly ComposerAttachment[];
	readonly queuedInputs?: readonly QueuedInput[] | undefined;
	readonly dropActive?: boolean | undefined;
	readonly completionOpen?: boolean | undefined;
	readonly completionItems?: readonly CompletionItem[] | undefined;
	readonly localCompletionFallback?: readonly CompletionItem[] | undefined;
	readonly activeCompletionIndex?: number | undefined;
	readonly voice?: VoiceDictationState | undefined;
	readonly contextBreakdown?: ContextBreakdown | undefined;
	readonly contextPopoverOpen?: boolean | undefined;
	readonly killConfirmOpen?: boolean | undefined;
	readonly runningThreadCount?: number | undefined;
	readonly submitOnModEnter?: boolean | undefined;
	readonly onChange?: ((value: string, caret: number) => Msg) | undefined;
	readonly onCaretChange?: ((caret: number) => Msg) | undefined;
	readonly onSubmit?: ((whenBusy: ComposerWhenBusy) => Msg) | undefined;
	readonly onQueueTurn?: Msg | undefined;
	readonly onAcceptGhost?: Msg | undefined;
	readonly onStopRun?: Msg | undefined;
	readonly onRequestKill?: Msg | undefined;
	readonly onConfirmKill?: Msg | undefined;
	readonly onCancelKill?: Msg | undefined;
	readonly onStopAll?: Msg | undefined;
	readonly onToggleContextPopover?: Msg | undefined;
	readonly onSetWhenBusy?: ((mode: ComposerWhenBusy) => Msg) | undefined;
	readonly onPasteText?: ((text: string) => Msg) | undefined;
	readonly onPasteFiles?: ((files: readonly File[]) => Msg | undefined) | undefined;
	readonly onDropFiles?: ((files: readonly File[]) => Msg | undefined) | undefined;
	readonly onAttachFiles?: ((files: readonly File[]) => Msg | undefined) | undefined;
	readonly onDragActiveChange?: ((active: boolean) => Msg | undefined) | undefined;
	readonly onSelectCompletion?:
		| ((item: CompletionItem, nextValue: string, nextCaret: number) => Msg)
		| undefined;
	readonly onCompletionIndexChange?: ((index: number) => Msg | undefined) | undefined;
	readonly onDismissCompletion?: Msg | undefined;
	readonly onRetryAttachment?: ((attachmentId: string) => Msg | undefined) | undefined;
	readonly onReattachAttachment?: ((attachmentId: string) => Msg) | undefined;
	readonly fast?: FastReplyState<Msg> | undefined;
	readonly onRemoveAttachment?: ((attachmentId: string) => Msg | undefined) | undefined;
	readonly onEditQueued?: ((queuedId: string) => Msg) | undefined;
	readonly onWithdrawQueued?: ((queuedId: string) => Msg) | undefined;
	readonly onSendQueuedNow?: ((queuedId: string) => Msg) | undefined;
	readonly onToggleVoice?: Msg | undefined;
	readonly onGrantVoiceCloudConsent?: Msg | undefined;
	readonly className?: string | undefined;
}

export function ComposerSurface<Msg>(h: Html.H<Msg>, props: ComposerSurfaceProps<Msg>) {
	const caret = props.caret ?? props.value.length;
	const trigger = detectCompletionTrigger(props.value, caret);
	const filteredItems = filterCompletionItems(
		props.completionItems ?? [],
		trigger,
		props.localCompletionFallback ?? [],
	);
	const menuOpen = (props.completionOpen ?? trigger !== null) && filteredItems.length > 0;
	const activeIndex =
		filteredItems.length > 0
			? Math.max(0, Math.min(filteredItems.length - 1, props.activeCompletionIndex ?? 0))
			: -1;
	const imageAttached = hasImageAttachment(props.attachments);
	const effectiveWhenBusy = resolveEffectiveWhenBusy(props.whenBusy, props.attachments);
	const canSubmit =
		props.disabled !== true && (props.value.trim().length > 0 || props.attachments.length > 0);
	const queuedInputs = props.queuedInputs ?? [];

	let root = h.section
		.class("hudson-composer", props.className)
		.attrs({
			"data-slot": "composer",
			"data-busy": props.busy === true ? "true" : "false",
			"data-when-busy": effectiveWhenBusy,
			"data-drop-active": props.dropActive === true ? "true" : "false",
			...(imageAttached ? { "data-image-locked-followup": "true" } : {}),
		})
		.dropTarget({ accepts: ["Files", "text/plain"] });

	if (props.onDragActiveChange) {
		const onDragActive = props.onDragActiveChange;
		root = root
			.on("dragenter", () => onDragActive(true))
			.on("dragleave", () => onDragActive(false));
	}
	if (props.onDropFiles) {
		const onDrop = props.onDropFiles;
		root = root.on("drop", (payload) =>
			payload.files.length > 0 ? onDrop(payload.files) : undefined,
		);
	}

	let textarea = h.textarea
		.class("hudson-composer-input")
		.attrs({
			"data-slot": "composer-textarea",
			"aria-label": "Message composer",
			"aria-autocomplete": menuOpen ? "list" : "none",
			"aria-expanded": menuOpen ? "true" : "false",
			rows: "1",
			...(props.placeholder !== undefined ? { placeholder: props.placeholder } : {}),
			...(props.disabled === true ? { disabled: "" } : {}),
		})
		.value(props.value)
		.onMount(ComposerImeGuardMount({ value: props.value, caret: props.caret }));

	if (props.onChange !== undefined) {
		const onChange = props.onChange;
		textarea = textarea.on("input", (payload) =>
			onChange(payload.value, payload.selectionStart ?? payload.value.length),
		);
	}
	if (props.onCaretChange !== undefined) {
		const onCaret = props.onCaretChange;
		textarea = textarea.on("selectionchange", (payload) =>
			payload.selectionStart !== null ? onCaret(payload.selectionStart) : undefined,
		);
	}
	textarea = textarea.on(
		"keydown",
		(payload) => {
			const action = evaluateComposerKeydown(payload, {
				menuOpen,
				menuItemCount: filteredItems.length,
				canSubmit: props.disabled !== true,
				submitOnModEnter: props.submitOnModEnter,
				tabToQueueEnabled: props.tabToQueueEnabled,
				hasGhostSuggestion: Boolean(props.ghostSuggestion && props.value.length === 0),
			});
			if (action === "menu-prev")
				return props.onCompletionIndexChange?.(
					nextCompletionIndex(activeIndex, filteredItems.length, "prev"),
				);
			if (action === "menu-next")
				return props.onCompletionIndexChange?.(
					nextCompletionIndex(activeIndex, filteredItems.length, "next"),
				);
			if (action === "menu-dismiss") return props.onDismissCompletion;
			if (action === "menu-accept") {
				const chosen = filteredItems[activeIndex];
				if (!chosen || !trigger || !props.onSelectCompletion) return undefined;
				const applied = applyCompletionSelection(props.value, caret, trigger, chosen);
				return props.onSelectCompletion(chosen, applied.value, applied.caret);
			}
			if (action === "queue")
				return canSubmit ? (props.onQueueTurn ?? props.onSubmit?.("followUp")) : undefined;
			if (action === "ghost-accept") return props.onAcceptGhost;
			if (action === "submit") return props.onSubmit?.(effectiveWhenBusy);
			return undefined;
		},
		{ preventDefault: true },
	);

	if (props.onPasteFiles !== undefined || props.onPasteText !== undefined) {
		const onPasteFiles = props.onPasteFiles;
		const onPasteText = props.onPasteText;
		textarea = textarea.on(
			"paste",
			(payload) => {
				const classified = classifyComposerPaste(payload);
				return classified.kind === "files"
					? onPasteFiles?.(classified.files)
					: onPasteText?.(classified.text);
			},
			{ preventDefault: true },
		);
	}

	const qBtn = (
		variant: "ghost" | "secondary" | "destructive" | "outline",
		children: string,
		onPress?: Msg,
		extra?: { readonly icon?: "trash" | "stop"; readonly ariaLabel?: string },
	) => Button(h, { variant, size: "sm", ...extra, onPress, children });
	const queuedStrip =
		queuedInputs.length === 0
			? null
			: h.div
					.attrs({ "data-slot": "composer-queued-strip", "aria-label": "Queued messages" })
					.children(
						queuedInputs.map((item) =>
							h.div
								.key(item.requestId)
								.attrs({
									"data-slot": "queued-input-row",
									"data-after-turn-row": "true",
									"data-queued-id": item.requestId,
								})
								.children(
									Badge(h, { variant: "secondary", children: "Queued" }),
									h.span.attr("data-slot", "queued-input-text").children(item.text),
									item.attachments.length > 0
										? Badge(h, { variant: "outline", children: `${item.attachments.length} files` })
										: null,
									ButtonGroup(h, {
										ariaLabel: "Queued message actions",
										children: [
											qBtn("ghost", "Edit", props.onEditQueued?.(item.requestId)),
											qBtn("secondary", "Send now", props.onSendQueuedNow?.(item.requestId)),
											qBtn("ghost", "Withdraw", props.onWithdrawQueued?.(item.requestId), {
												icon: "trash",
												ariaLabel: "Withdraw queued message",
											}),
										],
									}),
								),
						),
					);
	const attTray =
		props.attachments.length === 0
			? null
			: h.div
					.attrs({
						"data-slot": "composer-attachment-tray",
						role: "list",
						"aria-label": "Attachments",
					})
					.children(
						props.attachments.map((att) =>
							h.div
								.key(att.id)
								.attrs({
									role: "listitem",
									"data-slot": "attachment-chip",
									"data-attachment-id": att.id,
									"data-attachment-role": att.role,
									"data-attachment-state": att.state,
									...(att.evicted === true ? { "data-evicted": "true" } : {}),
								})
								.children(
									renderIcon(h, "file", { size: 14 }),
									h.span.attr("data-slot", "attachment-name").children(att.name),
									h.span.attr("data-slot", "attachment-size").children(formatBytes(att.size)),
									att.state === "error" && att.error !== undefined
										? h.span
												.attrs({ "data-slot": "attachment-error", role: "alert" })
												.children(att.error)
										: null,
									att.state === "uploading" || att.state === "processing"
										? Progress(h, {
												value: Math.round((att.progress ?? 0) * 100),
												max: 100,
												label: `Uploading ${att.name}`,
											})
										: null,
									AttachmentRetry<Msg>(h, att, props),
									Button(h, {
										variant: "ghost",
										size: "icon",
										icon: "close",
										ariaLabel: `Remove ${att.name}`,
										onPress: props.onRemoveAttachment?.(att.id),
									}),
								),
						),
					);
	const completionMenu =
		menuOpen && trigger !== null
			? h.ul
					.attrs({
						role: "listbox",
						"data-slot": "composer-completion-menu",
						"data-trigger-kind": trigger.kind,
						"aria-label": `${trigger.kind} completions`,
					})
					.children(
						filteredItems.map((item, idx) =>
							h.li
								.key(item.id)
								.attrs({
									role: "option",
									"aria-label":
										item.description !== undefined
											? `${item.label}, ${item.description}`
											: item.label,
									"data-slot": "composer-completion-item",
									"data-active": String(idx === activeIndex),
									"aria-selected": `${idx === activeIndex}`,
								})
								.on("click", () => {
									if (!props.onSelectCompletion) return undefined;
									const applied = applyCompletionSelection(props.value, caret, trigger, item);
									return props.onSelectCompletion(item, applied.value, applied.caret);
								})
								.children(
									h.span.attr("data-slot", "completion-label").children(item.label),
									item.description !== undefined
										? h.span.attr("data-slot", "completion-description").children(item.description)
										: null,
									item.source === "local"
										? Badge(h, { variant: "outline", children: "local" })
										: null,
								),
						),
					)
			: null;
	const attachLabel = props.onAttachFiles
		? h.label
				.class("hudson-composer-attach")
				.attrs({ "data-slot": "composer-attach", title: "Attach files" })
				.children(
					renderIcon(h, "plus", { size: 16 }),
					h.input
						.attrs({
							type: "file",
							multiple: "",
							"aria-label": "Attach files",
							"data-slot": "composer-attach-input",
							style: "position:absolute;width:1px;height:1px;opacity:0;overflow:hidden",
							...(props.disabled === true ? { disabled: "" } : {}),
						})
						.on("change", (p) => (p.files.length > 0 ? props.onAttachFiles?.(p.files) : undefined)),
				)
		: null;
	const v = props.voice;
	const voiceCtrl = v
		? h.div
				.attrs({
					"data-slot": "composer-voice-controls",
					"data-recording": String(v.recording),
					"data-cloud-consent": v.cloudConsent,
				})
				.children(
					Button(h, {
						variant: v.recording ? "destructive" : "ghost",
						size: "icon",
						icon: "mic",
						disabled: !v.supported,
						ariaLabel: v.recording ? "Stop dictation" : "Start dictation",
						onPress:
							v.cloudConsent === "cloud-required" && props.onGrantVoiceCloudConsent
								? props.onGrantVoiceCloudConsent
								: props.onToggleVoice,
					}).attr("title", v.recording ? "Stop dictation" : "Voice input"),
				)
		: null;
	const canStopPrimary = props.busy === true && !canSubmit && props.onStopRun !== undefined;
	const primaryBtn = Button(
		h,
		canStopPrimary
			? {
					variant: "destructive",
					size: "icon",
					icon: "stop",
					ariaLabel: "Stop",
					onPress: props.onStopRun,
				}
			: {
					variant: "default",
					size: "icon",
					icon: "arrow-up",
					disabled: !canSubmit,
					ariaLabel: "Send message",
					onPress: props.onSubmit?.(effectiveWhenBusy),
				},
	).attr("title", canStopPrimary ? "Stop" : "Send message");
	const showToolbar =
		props.busy === true ||
		v?.recording === true ||
		v?.transcriptPreview !== undefined ||
		v?.autoStopReason !== undefined ||
		props.contextBreakdown !== undefined;
	const stopTiers =
		props.busy === true && props.onStopRun !== undefined
			? h.div
					.attr("data-slot", "composer-stop-tiers")
					.children(
						canSubmit ? qBtn("destructive", "Stop", props.onStopRun, { icon: "stop" }) : null,
						props.killConfirmOpen
							? [
									qBtn("destructive", "Confirm Kill", props.onConfirmKill),
									qBtn("ghost", "Cancel", props.onCancelKill),
								]
							: props.onRequestKill
								? qBtn("outline", "Kill…", props.onRequestKill)
								: null,
						(props.runningThreadCount ?? 0) > 1 && props.onStopAll
							? qBtn("destructive", `Stop All (${props.runningThreadCount})`, props.onStopAll)
							: null,
					)
			: null;
	const busyBtn = (mode: ComposerWhenBusy, label: string, locked: boolean) =>
		h.button
			.attrs({
				type: "button",
				"data-slot": mode === "steer" ? "when-busy-steer" : "when-busy-followup",
				"data-active": String(effectiveWhenBusy === mode),
				...(locked ? { disabled: "", "data-locked-reason": "image-attachment" } : {}),
			})
			.on("click", () => (!locked ? props.onSetWhenBusy?.(mode) : undefined))
			.children(label);
	const toolbar = showToolbar
		? h.div.attr("data-slot", "composer-toolbar").children(
				props.busy === true
					? ButtonGroup(h, {
							ariaLabel: "Busy delivery mode",
							children: [
								busyBtn("steer", "Steer", imageAttached),
								busyBtn("followUp", "Follow up", false),
							],
						})
					: null,
				props.ghostSuggestion && props.value.length === 0
					? h.span
							.attr("data-slot", "composer-ghost-hint")
							.children(`Tab / →: ${props.ghostSuggestion}`)
					: null,
				v?.transcriptPreview !== undefined
					? h.span
							.attrs({ "data-slot": "voice-preview", "aria-live": "polite" })
							.children(v.transcriptPreview)
					: null,
				v?.autoStopReason !== undefined
					? h.span.attr("data-slot", "voice-auto-stop").children(v.autoStopReason)
					: null,
				stopTiers,
			)
		: null;
	const dropOverlay = props.dropActive
		? h.div
				.attrs({ "data-slot": "composer-drop-overlay", role: "status" })
				.children(
					renderIcon(h, "upload", { size: 18 }),
					h.span.children("Drop files or images to attach"),
				)
		: null;
	const ring = props.contextBreakdown
		? renderContextRing(
				h,
				props.contextBreakdown,
				props.contextPopoverOpen === true,
				props.onToggleContextPopover,
			)
		: null;
	return root.children(
		dropOverlay,
		queuedStrip,
		attTray,
		completionMenu,
		h.div
			.key("composer-row")
			.attr("data-slot", "composer-row")
			.children(
				attachLabel,
				textarea,
				props.fast ? FastReply(h, props.fast) : null,
				ring,
				voiceCtrl,
				primaryBtn,
			),
		toolbar,
	);
}
