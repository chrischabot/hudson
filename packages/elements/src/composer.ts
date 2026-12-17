import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type { AttachmentView, QueuedInput } from "@hudson/shared/conversation";
import { Badge, Button, ButtonGroup, Progress, renderIcon } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AttachmentRetry } from "./attachment-retry.ts";
import { FastReply, type FastReplyState } from "./fast-reply.ts";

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
	context: {
		readonly menuOpen: boolean;
		readonly menuItemCount: number;
		readonly canSubmit: boolean;
		readonly submitOnModEnter?: boolean | undefined;
	},
): ComposerKeyAction {
	if (isImeKeyEvent(event)) {
		return "suppress-ime";
	}
	if (context.menuOpen && context.menuItemCount > 0) {
		if (event.key === "ArrowUp") return "menu-prev";
		if (event.key === "ArrowDown") return "menu-next";
		if (event.key === "Enter" || event.key === "Tab") return "menu-accept";
		if (event.key === "Escape") return "menu-dismiss";
	}
	if (event.key === "Escape" && context.menuOpen) {
		return "menu-dismiss";
	}
	if (event.key === "Enter") {
		if (event.shift === true || event.alt === true) {
			return "newline";
		}
		if (context.submitOnModEnter === true) {
			if (event.meta === true || event.ctrl === true) {
				return context.canSubmit ? "submit" : "noop";
			}
			return "newline";
		}
		return context.canSubmit ? "submit" : "noop";
	}
	return "noop";
}

export function nextCompletionIndex(
	currentIndex: number,
	itemCount: number,
	direction: "prev" | "next",
): number {
	if (itemCount <= 0) return -1;
	if (direction === "next") {
		return (currentIndex + 1 + itemCount) % itemCount;
	}
	return (currentIndex - 1 + itemCount) % itemCount;
}

export function detectCompletionTrigger(value: string, caret: number): CompletionTrigger | null {
	const safeCaret = Math.max(0, Math.min(value.length, caret));
	let start = safeCaret;
	while (start > 0) {
		const ch = value[start - 1] ?? "";
		if (/\s/.test(ch)) break;
		start -= 1;
	}
	if (start >= safeCaret) return null;
	const token = value.slice(start, safeCaret);
	if (token.startsWith("/") && (start === 0 || value[start - 1] === "\n")) {
		const rawQuery = token.slice(1);
		if (rawQuery.startsWith("skill:")) {
			return {
				kind: "skill",
				query: rawQuery.slice(6),
				start,
				end: safeCaret,
			};
		}
		return {
			kind: "command",
			query: rawQuery,
			start,
			end: safeCaret,
		};
	}
	if (token.startsWith("@") && (start === 0 || /\s/.test(value[start - 1] ?? ""))) {
		return {
			kind: "mention",
			query: token.slice(1),
			start,
			end: safeCaret,
		};
	}
	if (token.startsWith("$") && (start === 0 || /\s/.test(value[start - 1] ?? ""))) {
		return {
			kind: "skill",
			query: token.slice(1),
			start,
			end: safeCaret,
		};
	}
	return null;
}

export function filterCompletionItems(
	primaryItems: readonly CompletionItem[],
	trigger: CompletionTrigger | null,
	localFallbackItems: readonly CompletionItem[] = [],
): readonly CompletionItem[] {
	if (trigger === null) return [];
	const query = trigger.query.trim().toLowerCase();
	const matchesTrigger = (item: CompletionItem): boolean => {
		if (trigger.kind === "command") {
			return item.kind === "command" || item.kind === "skill";
		}
		return item.kind === trigger.kind;
	};
	const matchesQuery = (item: CompletionItem): boolean => {
		if (query.length === 0) return true;
		return (
			item.label.toLowerCase().includes(query) ||
			item.insertText.toLowerCase().includes(query) ||
			item.id.toLowerCase().includes(query) ||
			(item.description?.toLowerCase().includes(query) ?? false)
		);
	};
	const primaryFiltered = primaryItems.filter((item) => matchesTrigger(item) && matchesQuery(item));
	if (primaryFiltered.length > 0) {
		return primaryFiltered;
	}
	return localFallbackItems.filter((item) => matchesTrigger(item) && matchesQuery(item));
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
	| {
			readonly kind: "files";
			readonly files: readonly File[];
			readonly hasImage: boolean;
	  }
	| {
			readonly kind: "text";
			readonly text: string;
	  };

export function classifyComposerPaste(payload: {
	readonly text: string;
	readonly files: readonly File[];
}): ComposerPasteClassification {
	if (payload.files.length > 0) {
		const hasImage = payload.files.some((file) => file.type.toLowerCase().startsWith("image/"));
		return {
			kind: "files",
			files: payload.files,
			hasImage,
		};
	}
	return {
		kind: "text",
		text: payload.text,
	};
}

export function hasImageAttachment(attachments: readonly ComposerAttachment[]): boolean {
	return attachments.some(
		(attachment) =>
			attachment.role === "image" || attachment.mediaType.toLowerCase().startsWith("image/"),
	);
}

export function resolveEffectiveWhenBusy(
	requested: ComposerWhenBusy,
	attachments: readonly ComposerAttachment[],
): ComposerWhenBusy {
	if (hasImageAttachment(attachments)) {
		return "followUp";
	}
	return requested;
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ComposerImeGuardMount = Mount.make(
	"HudsonComposerImeGuard",
	{
		args: {
			value: Schema.String,
			caret: Schema.optional(Schema.Number),
		},
	},
	(node: HTMLTextAreaElement, args, changes) =>
		Effect.gen(function* () {
			let disposed = false;
			let appliedValue = args.value;
			let appliedCaret = args.caret;

			const syncCaret = (nextValue: string, nextCaret: number | undefined) => {
				if (disposed || nextCaret === undefined) return;
				const apply = () => {
					if (disposed || !node.isConnected) return;
					if (node.value !== nextValue) {
						node.value = nextValue;
					}
					const clamped = Math.max(0, Math.min(node.value.length, Math.trunc(nextCaret)));
					if (node.selectionStart !== clamped || node.selectionEnd !== clamped) {
						try {
							node.setSelectionRange(clamped, clamped);
						} catch {}
					}
				};
				apply();
				queueMicrotask(apply);
			};

			yield* Effect.acquireRelease(
				Effect.sync(() => {
					const onKeyDown = (event: KeyboardEvent) => {
						if (event.isComposing || event.keyCode === 229 || event.key === "Process") {
							node.setAttribute("data-ime-composing", "true");
							if (event.key === "Enter" || event.keyCode === 229) {
								event.stopImmediatePropagation();
							}
						} else {
							node.removeAttribute("data-ime-composing");
						}
					};
					const onCompositionStart = () => {
						node.setAttribute("data-ime-composing", "true");
					};
					const onCompositionEnd = () => {
						node.removeAttribute("data-ime-composing");
					};
					node.addEventListener("keydown", onKeyDown, true);
					node.addEventListener("compositionstart", onCompositionStart);
					node.addEventListener("compositionend", onCompositionEnd);
					syncCaret(args.value, args.caret);
					return () => {
						disposed = true;
						node.removeEventListener("keydown", onKeyDown, true);
						node.removeEventListener("compositionstart", onCompositionStart);
						node.removeEventListener("compositionend", onCompositionEnd);
					};
				}),
				(cleanup) => Effect.sync(cleanup),
			);
			yield* Stream.runForEach(changes, (next) =>
				Effect.sync(() => {
					if (next.value !== appliedValue || next.caret !== appliedCaret) {
						appliedValue = next.value;
						appliedCaret = next.caret;
						syncCaret(next.value, next.caret);
					}
				}),
			);
			return Component.noop;
		}),
);

export interface ComposerSurfaceProps<Msg> {
	readonly value: string;
	readonly caret?: number | undefined;
	readonly placeholder?: string | undefined;
	readonly disabled?: boolean | undefined;
	readonly busy?: boolean | undefined;
	readonly whenBusy: ComposerWhenBusy;
	readonly attachments: readonly ComposerAttachment[];
	readonly queuedInputs?: readonly QueuedInput[] | undefined;
	readonly dropActive?: boolean | undefined;
	readonly completionOpen?: boolean | undefined;
	readonly completionItems?: readonly CompletionItem[] | undefined;
	readonly localCompletionFallback?: readonly CompletionItem[] | undefined;
	readonly activeCompletionIndex?: number | undefined;
	readonly voice?: VoiceDictationState | undefined;
	readonly submitOnModEnter?: boolean | undefined;
	readonly onChange?: ((value: string, caret: number) => Msg) | undefined;
	readonly onCaretChange?: ((caret: number) => Msg) | undefined;
	readonly onSubmit?: ((whenBusy: ComposerWhenBusy) => Msg) | undefined;
	readonly onStopRun?: Msg | undefined;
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

	if (props.onDragActiveChange !== undefined) {
		const onDragActive = props.onDragActiveChange;
		root = root
			.on("dragenter", () => onDragActive(true))
			.on("dragleave", () => onDragActive(false));
	}
	if (props.onDropFiles !== undefined) {
		const onDrop = props.onDropFiles;
		root = root.on("drop", (payload) => {
			if (payload.files.length > 0) {
				return onDrop(payload.files);
			}
			return undefined;
		});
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
			});
			switch (action) {
				case "suppress-ime":
				case "newline":
				case "noop":
					return undefined;
				case "menu-prev":
					return props.onCompletionIndexChange?.(
						nextCompletionIndex(activeIndex, filteredItems.length, "prev"),
					);
				case "menu-next":
					return props.onCompletionIndexChange?.(
						nextCompletionIndex(activeIndex, filteredItems.length, "next"),
					);
				case "menu-dismiss":
					return props.onDismissCompletion;
				case "menu-accept": {
					const chosen = filteredItems[activeIndex];
					if (chosen === undefined || trigger === null || props.onSelectCompletion === undefined) {
						return undefined;
					}
					const applied = applyCompletionSelection(props.value, caret, trigger, chosen);
					return props.onSelectCompletion(chosen, applied.value, applied.caret);
				}
				case "submit":
					return props.onSubmit?.(effectiveWhenBusy);
			}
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
				if (classified.kind === "files") {
					return onPasteFiles?.(classified.files);
				}
				return onPasteText?.(classified.text);
			},
			{ preventDefault: true },
		);
	}

	const inputRow = h.div.key("composer-row").attr("data-slot", "composer-row");
	return root.children(
		props.dropActive === true
			? h.div
					.attrs({
						"data-slot": "composer-drop-overlay",
						role: "status",
					})
					.children(
						renderIcon(h, "upload", { size: 18 }),
						h.span.children("Drop files or images to attach"),
					)
			: null,
		queuedInputs.length > 0
			? h.div
					.attrs({
						"data-slot": "composer-queued-strip",
						"aria-label": "Queued messages",
					})
					.children(
						queuedInputs.map((item) =>
							h.div
								.key(item.requestId)
								.attrs({
									"data-slot": "queued-input-row",
									"data-queued-id": item.requestId,
								})
								.children(
									Badge(h, { variant: "secondary", children: "Queued" }),
									h.span.attr("data-slot", "queued-input-text").children(item.text),
									item.attachments.length > 0
										? Badge(h, {
												variant: "outline",
												children: `${item.attachments.length} files`,
											})
										: null,
									ButtonGroup(h, {
										ariaLabel: "Queued message actions",
										children: [
											Button(h, {
												variant: "ghost",
												size: "sm",
												onPress: props.onEditQueued?.(item.requestId),
												children: "Edit",
											}),
											Button(h, {
												variant: "secondary",
												size: "sm",
												onPress: props.onSendQueuedNow?.(item.requestId),
												children: "Send now",
											}),
											Button(h, {
												variant: "ghost",
												size: "sm",
												icon: "trash",
												ariaLabel: "Withdraw queued message",
												onPress: props.onWithdrawQueued?.(item.requestId),
												children: "Withdraw",
											}),
										],
									}),
								),
						),
					)
			: null,
		props.attachments.length > 0
			? h.div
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
					)
			: null,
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
									"data-active": idx === activeIndex ? "true" : "false",
									"aria-selected": idx === activeIndex ? "true" : "false",
								})
								.on("click", () => {
									if (props.onSelectCompletion === undefined) return undefined;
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
			: null,
		inputRow.children(
			props.onAttachFiles !== undefined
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
								.on("change", (payload) =>
									payload.files.length > 0 ? props.onAttachFiles?.(payload.files) : undefined,
								),
						)
				: null,
			textarea,
			props.fast ? FastReply(h, props.fast) : null,
			props.voice !== undefined
				? h.div
						.attrs({
							"data-slot": "composer-voice-controls",
							"data-recording": props.voice.recording ? "true" : "false",
							"data-cloud-consent": props.voice.cloudConsent,
						})
						.children(
							Button(h, {
								variant: props.voice.recording ? "destructive" : "ghost",
								size: "icon",
								icon: "mic",
								disabled: !props.voice.supported,
								ariaLabel: props.voice.recording ? "Stop dictation" : "Start dictation",
								onPress:
									props.voice.cloudConsent === "cloud-required" &&
									props.onGrantVoiceCloudConsent !== undefined
										? props.onGrantVoiceCloudConsent
										: props.onToggleVoice,
							}).attr("title", props.voice.recording ? "Stop dictation" : "Voice input"),
						)
				: null,
			props.busy === true && !canSubmit && props.onStopRun !== undefined
				? Button(h, {
						variant: "destructive",
						size: "icon",
						icon: "stop",
						ariaLabel: "Stop",
						onPress: props.onStopRun,
					}).attr("title", "Stop")
				: Button(h, {
						variant: "default",
						size: "icon",
						icon: "arrow-up",
						disabled: !canSubmit,
						ariaLabel: "Send message",
						onPress: props.onSubmit?.(effectiveWhenBusy),
					}).attr("title", "Send message"),
		),
		props.busy === true ||
			props.voice?.recording === true ||
			props.voice?.transcriptPreview !== undefined ||
			props.voice?.autoStopReason !== undefined
			? h.div.attr("data-slot", "composer-toolbar").children(
					props.busy === true
						? ButtonGroup(h, {
								ariaLabel: "Busy delivery mode",
								children: [
									h.button
										.attrs({
											type: "button",
											"data-slot": "when-busy-steer",
											"data-active": effectiveWhenBusy === "steer" ? "true" : "false",
											...(imageAttached
												? {
														disabled: "",
														"data-locked-reason": "image-attachment",
														title: "Image attachments must be sent as follow-up",
													}
												: {}),
										})
										.on("click", () =>
											!imageAttached ? props.onSetWhenBusy?.("steer") : undefined,
										)
										.children("Steer"),
									h.button
										.attrs({
											type: "button",
											"data-slot": "when-busy-followup",
											"data-active": effectiveWhenBusy === "followUp" ? "true" : "false",
										})
										.on("click", () => props.onSetWhenBusy?.("followUp"))
										.children("Follow up"),
								],
							})
						: null,
					props.voice?.transcriptPreview !== undefined
						? h.span
								.attrs({ "data-slot": "voice-preview", "aria-live": "polite" })
								.children(props.voice.transcriptPreview)
						: null,
					props.voice?.autoStopReason !== undefined
						? h.span.attr("data-slot", "voice-auto-stop").children(props.voice.autoStopReason)
						: null,
					props.busy === true && canSubmit && props.onStopRun !== undefined
						? Button(h, {
								variant: "destructive",
								size: "sm",
								icon: "stop",
								onPress: props.onStopRun,
								children: "Stop",
							})
						: null,
				)
			: null,
	);
}
