import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type * as View from "@effect/ui/View";
import type {
	Block,
	CompactionTranscriptRow,
	DayDividerTranscriptRow,
	EarlierTranscriptRow,
	GapTranscriptRow,
	InteractionView,
	LaterTranscriptRow,
	NoticeTranscriptRow,
	ResetTranscriptRow,
	ResponseTranscriptRow,
	RunPhase,
	ToolGroupTranscriptRow,
	TranscriptRow,
	TurnHeadTranscriptRow,
	UnreadMarkerTranscriptRow,
	UserTranscriptRow,
	WakeTranscriptRow,
} from "@hudson/shared/conversation";
import {
	Badge,
	type BadgeVariant,
	Button,
	ButtonGroup,
	Card,
	Checkbox,
	Input,
	renderIcon,
	Textarea,
	type ThemeMode,
	type UiNode,
} from "@hudson/ui";
import * as Effect from "effect/Effect";
import { renderAttachmentSummary } from "./attachment-thumbnail.ts";
import { HowThisRan } from "./how-this-ran.ts";
import {
	type HighlightedCode,
	type IncrementalMarkdownSnapshot,
	MarkdownView,
	type MarkdownViewCallbacks,
	markdownSnapshotToPlainText,
	markdownToPlainText,
	resolveCachedMarkdownSnapshot,
} from "./markdown.ts";
import { SEAL_MIN_NODES, splitSealedMarkdownBlocks } from "./markdown-tail.ts";
import { ToolStepGroupView } from "./tool-steps.ts";
import { renderHtmlBodyRef, renderHudsonUiSpec, renderHudsonUiSpecRef } from "./ui-spec.ts";
import {
	ArtifactViewer,
	type HtmlRenderController,
	HtmlRenderFrame,
	type McpAppController,
	McpAppViewer,
} from "./viewers.ts";

export interface WorkBlockTiming {
	readonly delayMs: number;
	readonly actionDwellMs: number;
}
export const WORK_BLOCK_DELAY_MS = 180;
export const ACTION_LINE_DWELL_MS = 600;
const sanitizeFormulaCopy = (t: string) =>
	t
		.split("\n")
		.map((l) =>
			l
				.split("\t")
				.map((c) => (/^[=+\-@\t\r]/.test(c) ? `'${c}` : c))
				.join("\t"),
		)
		.join("\n");

export interface AnswerTextOptions {
	readonly includeUser?: boolean | undefined;
	readonly includeToolOutput?: boolean | undefined;
	readonly includeNotices?: boolean | undefined;
}

function extractBlockAnswerText(block: Block): string {
	return block.kind === "text" || block.kind === "plan-doc"
		? markdownToPlainText(block.markdown)
		: "";
}

export function answerTextFromRows(
	rows: readonly TranscriptRow[],
	options: AnswerTextOptions = {},
): string {
	const includeUser = options.includeUser ?? true;
	const includeToolOutput = options.includeToolOutput ?? false;
	const includeNotices = options.includeNotices ?? false;
	const segments: string[] = [];
	for (const row of rows) {
		if (row.kind === "user" && includeUser && row.text.trim()) segments.push(row.text.trim());
		else if (row.kind === "response") {
			const footerText = row.footer?.copyText.trim();
			if (footerText) segments.push(footerText);
			else {
				const parts = row.blocks.map((b) => extractBlockAnswerText(b).trim()).filter(Boolean);
				if (parts.length > 0) segments.push(parts.join("\n\n"));
			}
		} else if (row.kind === "tool-group" && includeToolOutput) {
			for (const s of row.steps) {
				const out = s.result?.text.trim() ?? s.live?.output.trim() ?? "";
				if (out) segments.push(out);
			}
		} else if (row.kind === "notice" && includeNotices && row.text.trim()) {
			segments.push(row.text.trim());
		}
	}
	return segments.join("\n\n");
}

export { formatDurationMs, ToolStepGroupView, type ToolStepGroupViewProps } from "./tool-steps.ts";

export type PlanStepStatus = "pending" | "in_progress" | "completed" | "blocked";

export interface PlanStepItem {
	readonly id: string;
	readonly title: string;
	readonly status: PlanStepStatus;
	readonly detail?: string | undefined;
}

export interface PlanCardViewProps<Msg> {
	readonly planId: string;
	readonly revision: number;
	readonly title: string;
	readonly summary?: string | undefined;
	readonly steps: readonly PlanStepItem[];
	readonly assumptions: readonly string[];
	readonly feedback?: string | undefined;
	readonly canDecide?: boolean | undefined;
	readonly onAssumptionChange?: ((index: number, value: string) => Msg) | undefined;
	readonly onFeedbackChange?: ((value: string) => Msg) | undefined;
	readonly onApprove?: ((planId: string, revision: number) => Msg) | undefined;
	readonly onRequestChanges?: ((planId: string, revision: number) => Msg) | undefined;
	readonly onReject?: ((planId: string, revision: number) => Msg) | undefined;
	readonly className?: string | undefined;
}

const PLAN_STEP_VARIANTS: Record<PlanStepStatus, BadgeVariant> = {
	completed: "default",
	in_progress: "warning",
	blocked: "destructive",
	pending: "secondary",
};
const planStepBadgeVariant = (status: PlanStepStatus): BadgeVariant => PLAN_STEP_VARIANTS[status];

export function PlanCardView<Msg>(h: Html.H<Msg>, props: PlanCardViewProps<Msg>) {
	const canDecide = props.canDecide ?? true;
	return Card(h, {
		surface: "default",
		title: props.title,
		description: props.summary,
		className: props.className ? `hudson-plan-card ${props.className}` : "hudson-plan-card",
		headerExtra: Badge(h, { variant: "outline", children: `Rev ${props.revision}` }),
		children: [
			h.ol.attrs({ "data-slot": "plan-steps", "aria-label": "Plan steps" }).children(
				props.steps.map((step, index) =>
					h.li
						.key(step.id)
						.attrs({
							"data-slot": "plan-step",
							"data-step-status": step.status,
						})
						.children(
							h.span.attr("data-slot", "plan-step-index").children(`${index + 1}.`),
							h.span.attr("data-slot", "plan-step-title").children(step.title),
							Badge(h, {
								variant: planStepBadgeVariant(step.status),
								children: step.status,
							}),
							step.detail !== undefined
								? h.p.attr("data-slot", "plan-step-detail").children(step.detail)
								: null,
						),
				),
			),
			props.assumptions.length > 0
				? h.div.attr("data-slot", "plan-assumptions").children(
						h.h4.children("Assumptions"),
						props.assumptions.map((assumption, idx) =>
							h.div
								.key(`${props.planId}-assumption-${idx}`)
								.attr("data-slot", "plan-assumption-row")
								.children(
									Input(h, {
										value: assumption,
										ariaLabel: `Assumption ${idx + 1}`,
										disabled: !canDecide,
										onUpdate:
											props.onAssumptionChange !== undefined
												? (next) => props.onAssumptionChange?.(idx, next) as Msg
												: undefined,
									}),
								),
						),
					)
				: null,
			canDecide && props.onFeedbackChange !== undefined
				? Textarea(h, {
						value: props.feedback ?? "",
						rows: 2,
						ariaLabel: "Plan feedback",
						placeholder: "Notes or requested changes…",
						onUpdate: props.onFeedbackChange,
					})
				: null,
		],
		footer: canDecide
			? ButtonGroup(h, {
					ariaLabel: "Plan review actions",
					children: [
						Button(h, {
							variant: "default",
							icon: "check",
							onPress: props.onApprove?.(props.planId, props.revision),
							children: "Approve",
						}),
						Button(h, {
							variant: "secondary",
							onPress: props.onRequestChanges?.(props.planId, props.revision),
							children: "Request changes",
						}),
						Button(h, {
							variant: "destructive",
							onPress: props.onReject?.(props.planId, props.revision),
							children: "Reject",
						}),
					],
				})
			: null,
	});
}

export type ReportVerificationStatus = "verified" | "partial" | "failed" | "unverified";

export type OwnerAcceptanceStatus =
	| "delivered"
	| "stale_acceptance"
	| "already_accepted"
	| "queued"
	| "failed";

export interface ReportProofEvidence {
	readonly id: string;
	readonly label: string;
	readonly kind: "test" | "command" | "diff" | "artifact" | "screenshot" | "log";
	readonly status: "passed" | "failed" | "info";
	readonly detail?: string | undefined;
	readonly uri?: string | undefined;
}

export interface ReportCardViewProps<Msg> {
	readonly reportId: string;
	readonly title: string;
	readonly summary: string;
	readonly verificationStatus: ReportVerificationStatus;
	readonly acceptanceStatus: OwnerAcceptanceStatus;
	readonly evidence: readonly ReportProofEvidence[];
	readonly onAccept?: ((reportId: string) => Msg) | undefined;
	readonly onOpenEvidence?: ((evidenceId: string, uri: string) => Msg) | undefined;
	readonly className?: string | undefined;
}

const ACCEPTANCE_VARIANTS: Record<OwnerAcceptanceStatus, BadgeVariant> = {
	delivered: "secondary",
	already_accepted: "default",
	stale_acceptance: "warning",
	queued: "warning",
	failed: "destructive",
};
const ACCEPTANCE_LABELS: Record<OwnerAcceptanceStatus, string> = {
	delivered: "Delivered",
	stale_acceptance: "Stale acceptance",
	already_accepted: "Already accepted",
	queued: "Queued",
	failed: "Failed",
};
const acceptanceBadgeVariant = (s: OwnerAcceptanceStatus): BadgeVariant => ACCEPTANCE_VARIANTS[s];
const acceptanceStatusLabel = (s: OwnerAcceptanceStatus): string => ACCEPTANCE_LABELS[s];

const VERIFICATION_LABELS: Readonly<Record<ReportVerificationStatus, string>> = {
	verified: "Verified",
	partial: "Partly verified",
	failed: "Failed",
	unverified: "Not verified",
};
const VERIFICATION_VARIANTS: Record<ReportVerificationStatus, BadgeVariant> = {
	verified: "default",
	partial: "warning",
	unverified: "warning",
	failed: "destructive",
};
const verificationBadgeVariant = (s: ReportVerificationStatus): BadgeVariant =>
	VERIFICATION_VARIANTS[s];

export function ReportCardView<Msg>(h: Html.H<Msg>, props: ReportCardViewProps<Msg>) {
	const acceptDisabled =
		props.acceptanceStatus === "already_accepted" || props.acceptanceStatus === "queued";
	return Card(h, {
		surface: "default",
		title: props.title,
		description: props.summary,
		className: props.className ? `hudson-report-card ${props.className}` : "hudson-report-card",
		headerExtra: h.div.attr("data-slot", "report-badges").children(
			Badge(h, {
				variant: verificationBadgeVariant(props.verificationStatus),
				children: VERIFICATION_LABELS[props.verificationStatus],
			}),
			props.acceptanceStatus !== "delivered"
				? Badge(h, {
						variant: acceptanceBadgeVariant(props.acceptanceStatus),
						children: acceptanceStatusLabel(props.acceptanceStatus),
					})
				: null,
		),
		children: [
			props.acceptanceStatus === "stale_acceptance"
				? h.div
						.attrs({
							"data-slot": "report-stale-warning",
							role: "status",
						})
						.children("This report has been superseded by newer work; refresh before accepting.")
				: null,
			props.evidence.length === 0
				? null
				: h.ul
						.attrs({
							"data-slot": "report-evidence-list",
							"aria-label": "Proof evidence",
						})
						.children(
							props.evidence.map((item) =>
								h.li
									.key(item.id)
									.attrs({
										"data-slot": "report-evidence-item",
										"data-evidence-kind": item.kind,
										"data-evidence-status": item.status,
									})
									.children(
										item.status !== "info"
											? Badge(h, {
													variant: item.status === "passed" ? "default" : "destructive",
													children: item.status === "passed" ? "Passed" : "Failed",
												})
											: null,
										h.span.attr("data-slot", "evidence-label").children(item.label),
										item.detail !== undefined
											? h.span.attr("data-slot", "evidence-detail").children(item.detail)
											: null,
										item.uri !== undefined && props.onOpenEvidence !== undefined
											? Button(h, {
													variant: "ghost",
													size: "sm",
													icon: "external-link",
													onPress: props.onOpenEvidence(item.id, item.uri),
													children: "Open",
												})
											: null,
									),
							),
						),
		],
		footer:
			props.onAccept !== undefined
				? Button(h, {
						variant: "default",
						icon: "check-circle",
						disabled: acceptDisabled,
						onPress: props.onAccept(props.reportId),
						children:
							props.acceptanceStatus === "already_accepted"
								? "Accepted"
								: props.acceptanceStatus === "queued"
									? "Acceptance queued"
									: "Accept report",
					})
				: null,
	});
}

const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
	"BIF",
	"CLP",
	"DJF",
	"GNF",
	"ISK",
	"JPY",
	"KMF",
	"KRW",
	"PYG",
	"RWF",
	"UGX",
	"UYI",
	"VND",
	"VUV",
	"XAF",
	"XOF",
	"XPF",
]);

const THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
	"BHD",
	"IQD",
	"JOD",
	"KWD",
	"LYD",
	"OMR",
	"TND",
]);

const FOUR_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set(["CLF", "UYW"]);

const currencyDecimalsCache = new Map<string, number>();

export function getCurrencyMinorUnitDecimals(currency: string): number {
	const code = currency.trim().toUpperCase();
	const cached = currencyDecimalsCache.get(code);
	if (cached !== undefined) return cached;
	let decimals: number;
	if (ZERO_DECIMAL_CURRENCIES.has(code)) {
		decimals = 0;
	} else if (THREE_DECIMAL_CURRENCIES.has(code)) {
		decimals = 3;
	} else if (FOUR_DECIMAL_CURRENCIES.has(code)) {
		decimals = 4;
	} else {
		decimals = 2;
		if (/^[A-Z]{3}$/.test(code)) {
			try {
				const resolved = new Intl.NumberFormat("en-US", {
					style: "currency",
					currency: code,
				}).resolvedOptions().maximumFractionDigits;
				if (typeof resolved === "number" && Number.isInteger(resolved) && resolved >= 0) {
					decimals = resolved;
				}
			} catch {}
		}
	}
	currencyDecimalsCache.set(code, decimals);
	return decimals;
}

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
	USD: "$",
	EUR: "€",
	GBP: "£",
	JPY: "¥",
	CAD: "CA$",
	AUD: "A$",
	CHF: "CHF ",
};

export function formatMinorUnits(amountMinor: number, currency: string): string {
	const code = currency.trim().toUpperCase();
	const decimals = getCurrencyMinorUnitDecimals(code);
	const factor = 10 ** decimals;
	const negative = amountMinor < 0;
	const absMinor = Math.abs(Math.trunc(amountMinor));
	const major = Math.floor(absMinor / factor);
	const minor = absMinor % factor;
	const majorStr = major.toLocaleString("en-US");
	const formattedNumber =
		decimals === 0 ? majorStr : `${majorStr}.${String(minor).padStart(decimals, "0")}`;
	const symbol = CURRENCY_SYMBOLS[code];
	const sign = negative ? "-" : "";
	if (symbol !== undefined) {
		return `${sign}${symbol}${formattedNumber}`;
	}
	return `${sign}${formattedNumber} ${code}`;
}

export function maskPaymentInstrument(brand: string, last4: string): string {
	const cleanDigits = last4.replace(/\D/g, "").slice(-4).padStart(4, "•");
	const cleanBrand = brand.trim() || "Card";
	return `${cleanBrand} •••• ${cleanDigits}`;
}

export interface PaymentApprovalDetails {
	readonly merchant: string;
	readonly amountMinor: number;
	readonly currency: string;
	readonly instrumentBrand: string;
	readonly instrumentLast4: string;
	readonly items?: readonly { readonly title: string; readonly quantity: number }[] | undefined;
	readonly cancellationPolicy?: string | undefined;
}

export interface CredentialHandoffDetails {
	readonly service: string;
	readonly domain: string;
	readonly reason: string;
	readonly handoffUrl?: string | undefined;
}

export interface MoveHandoffDetails {
	readonly fromHost: string;
	readonly toHost: string;
	readonly threadTitle: string;
	readonly lostEffects?: readonly string[] | undefined;
}

export interface InteractionCardViewProps<Msg> {
	readonly interaction: InteractionView;
	readonly formValues?: Readonly<Record<string, string | boolean>> | undefined;
	readonly formErrors?: Readonly<Record<string, string>> | undefined;
	readonly payment?: PaymentApprovalDetails | undefined;
	readonly credentialHandoff?: CredentialHandoffDetails | undefined;
	readonly moveHandoff?: MoveHandoffDetails | undefined;
	readonly onDecision?:
		| ((
				interactionId: string,
				decision: "allow_once" | "allow_always" | "deny" | "owner_limit_override",
		  ) => Msg)
		| undefined;
	readonly onFieldChange?: ((fieldKey: string, value: string | boolean) => Msg) | undefined;
	readonly onSubmitElicitation?:
		| ((interactionId: string, action: "accept" | "decline" | "cancel") => Msg)
		| undefined;
	readonly onCredentialAction?:
		| ((interactionId: string, action: "handoff" | "continue" | "cancel") => Msg)
		| undefined;
	readonly onMoveAction?:
		| ((interactionId: string, action: "confirm" | "cancel") => Msg)
		| undefined;
	readonly className?: string | undefined;
}

export function InteractionCardView<Msg>(h: Html.H<Msg>, props: InteractionCardViewProps<Msg>) {
	const { interaction } = props;
	const isOpen = interaction.status === "open" && interaction.canAnswer;
	const hasOwnerLimit =
		interaction.decision?.category === "owner_limit" || interaction.decision?.limit !== undefined;
	const hasAllowAlways = interaction.confirm?.allowAlways !== undefined;

	const bodyNodes: View.Content<Msg, never>[] = [];

	if (interaction.context !== undefined && interaction.context.length > 0) {
		bodyNodes.push(h.p.attr("data-slot", "interaction-context").children(interaction.context));
	}

	if (props.payment !== undefined) {
		const maskedInstrument = maskPaymentInstrument(
			props.payment.instrumentBrand,
			props.payment.instrumentLast4,
		);
		const formattedTotal = formatMinorUnits(props.payment.amountMinor, props.payment.currency);
		bodyNodes.push(
			h.div
				.attrs({
					"data-slot": "payment-card",
					"data-payment-class": "D",
				})
				.children(
					h.div
						.attr("data-slot", "payment-header")
						.children(
							Badge(h, { variant: "warning", children: "Class D payment" }),
							h.strong.attr("data-slot", "payment-merchant").children(props.payment.merchant),
						),
					h.div
						.attr("data-slot", "payment-summary")
						.children(
							h.span.attr("data-slot", "payment-instrument").children(maskedInstrument),
							h.span.attr("data-slot", "payment-total").children(formattedTotal),
						),
					props.payment.items !== undefined && props.payment.items.length > 0
						? h.ul
								.attr("data-slot", "payment-items")
								.children(
									props.payment.items.map((item, idx) =>
										h.li.key(`pay-item-${idx}`).children(`${item.quantity} × ${item.title}`),
									),
								)
						: null,
					props.payment.cancellationPolicy !== undefined
						? h.p
								.attr("data-slot", "payment-cancellation")
								.children(props.payment.cancellationPolicy)
						: null,
				),
		);
	}

	if (props.credentialHandoff !== undefined) {
		const cred = props.credentialHandoff;
		bodyNodes.push(
			h.div
				.attrs({
					"data-slot": "credential-handoff-card",
					"data-service": cred.service,
				})
				.children(
					h.div
						.attr("data-slot", "credential-header")
						.children(
							renderIcon(h, "lock", { size: 16 }),
							h.strong.children(`Sign in to ${cred.service}`),
							Badge(h, { variant: "outline", children: cred.domain }),
						),
					h.p.children(cred.reason),
					h.p
						.attr("data-slot", "credential-privacy-note")
						.children("Credentials stay on your device and are never sent to the model."),
				),
		);
	}

	if (props.moveHandoff !== undefined) {
		const move = props.moveHandoff;
		bodyNodes.push(
			h.div
				.attr("data-slot", "move-handoff-card")
				.children(
					h.div
						.attr("data-slot", "move-route")
						.children(
							Badge(h, { variant: "secondary", children: move.fromHost }),
							renderIcon(h, "arrow-right", { size: 14 }),
							Badge(h, { variant: "default", children: move.toHost }),
						),
					h.p.children(`Move "${move.threadTitle}" to ${move.toHost}`),
					move.lostEffects !== undefined && move.lostEffects.length > 0
						? h.ul
								.attr("data-slot", "move-lost-effects")
								.children(
									move.lostEffects.map((effect, idx) => h.li.key(`lost-${idx}`).children(effect)),
								)
						: null,
				),
		);
	}

	if (interaction.confirm !== undefined) {
		bodyNodes.push(
			h.div
				.attr("data-slot", "confirm-details")
				.children(
					h.p.children(interaction.confirm.reason),
					interaction.confirm.fields.length > 0
						? h.dl
								.attr("data-slot", "confirm-fields")
								.children(
									interaction.confirm.fields.flatMap((field, idx) => [
										h.dt.key(`cf-dt-${idx}`).children(field.label),
										h.dd.key(`cf-dd-${idx}`).children(field.value),
									]),
								)
						: null,
				),
		);
	}

	if (interaction.decision?.limit !== undefined) {
		const lim = interaction.decision.limit;
		bodyNodes.push(
			h.div
				.attr("data-slot", "owner-limit-details")
				.children(
					Badge(h, { variant: "warning", children: `Limit: ${lim.name}` }),
					h.span.children(`${lim.value} — ${lim.stopped}`),
				),
		);
	}

	if (interaction.form !== undefined && interaction.form.length > 0) {
		bodyNodes.push(
			h.div.attr("data-slot", "elicitation-form").children(
				interaction.form.map((field) => {
					const rawVal = props.formValues?.[field.key];
					const errorText = props.formErrors?.[field.key];
					const fieldId = `field-${interaction.id}-${field.key}`;
					if (field.type === "boolean") {
						return h.div
							.key(field.key)
							.attr("data-slot", "elicitation-field")
							.children(
								Checkbox(h, {
									key: fieldId,
									checked: rawVal === true,
									label: field.title,
									disabled: !isOpen,
									onToggle:
										props.onFieldChange !== undefined
											? (checked: boolean) => props.onFieldChange?.(field.key, checked) as Msg
											: undefined,
								}),
								errorText !== undefined ? h.p.attr("role", "alert").children(errorText) : null,
							);
					}
					return h.div
						.key(field.key)
						.attr("data-slot", "elicitation-field")
						.children(
							h.label.attrs({ for: fieldId }).children(field.title),
							Input(h, {
								id: fieldId,
								type: field.type === "number" ? "number" : "text",
								value: typeof rawVal === "string" ? rawVal : "",
								placeholder: field.placeholder,
								required: field.required,
								disabled: !isOpen,
								ariaLabel: field.title,
								onUpdate:
									props.onFieldChange !== undefined
										? (next) => props.onFieldChange?.(field.key, next) as Msg
										: undefined,
							}),
							errorText !== undefined ? h.p.attr("role", "alert").children(errorText) : null,
						);
				}),
			),
		);
	}

	let footerNode: UiNode<Msg, never> = null;
	if (!isOpen) {
		footerNode = Badge(h, { variant: "secondary", children: interaction.status });
	} else if (props.credentialHandoff !== undefined) {
		footerNode = ButtonGroup(h, {
			ariaLabel: "Credential handoff actions",
			children: [
				Button(h, {
					variant: "default",
					icon: "lock",
					onPress: props.onCredentialAction?.(interaction.id, "handoff"),
					children: "Open direct sign-in",
				}),
				Button(h, {
					variant: "secondary",
					onPress: props.onCredentialAction?.(interaction.id, "continue"),
					children: "I signed in",
				}),
				Button(h, {
					variant: "ghost",
					onPress: props.onCredentialAction?.(interaction.id, "cancel"),
					children: "Cancel",
				}),
			],
		});
	} else if (props.moveHandoff !== undefined) {
		footerNode = ButtonGroup(h, {
			ariaLabel: "Move handoff actions",
			children: [
				Button(h, {
					variant: "default",
					icon: "check",
					onPress: props.onMoveAction?.(interaction.id, "confirm"),
					children: "Confirm move",
				}),
				Button(h, {
					variant: "ghost",
					onPress: props.onMoveAction?.(interaction.id, "cancel"),
					children: "Cancel",
				}),
			],
		});
	} else if (interaction.kind === "elicitation") {
		footerNode = ButtonGroup(h, {
			ariaLabel: "Elicitation actions",
			children: [
				Button(h, {
					variant: "default",
					onPress: props.onSubmitElicitation?.(interaction.id, "accept"),
					children: "Submit",
				}),
				Button(h, {
					variant: "secondary",
					onPress: props.onSubmitElicitation?.(interaction.id, "decline"),
					children: "Decline",
				}),
				Button(h, {
					variant: "ghost",
					onPress: props.onSubmitElicitation?.(interaction.id, "cancel"),
					children: "Cancel",
				}),
			],
		});
	} else {
		footerNode = ButtonGroup(h, {
			ariaLabel: "Approval actions",
			children: [
				Button(h, {
					variant: "default",
					icon: "check",
					onPress: props.onDecision?.(interaction.id, "allow_once"),
					children: props.payment !== undefined ? "Authorize payment" : "Allow once",
				}),
				hasAllowAlways
					? Button(h, {
							variant: "secondary",
							onPress: props.onDecision?.(interaction.id, "allow_always"),
							children: interaction.confirm?.allowAlways?.label ?? "Allow always",
						})
					: null,
				hasOwnerLimit
					? Button(h, {
							variant: "outline",
							icon: "shield",
							onPress: props.onDecision?.(interaction.id, "owner_limit_override"),
							children: "Override owner limit",
						})
					: null,
				Button(h, {
					variant: "destructive",
					onPress: props.onDecision?.(interaction.id, "deny"),
					children: "Deny",
				}),
			],
		});
	}

	return Card(h, {
		surface: "salver",
		title: interaction.title,
		answerState: isOpen ? "pending" : "sent",
		className: props.className
			? `hudson-interaction-card ${props.className}`
			: "hudson-interaction-card",
		headerExtra: h.div.attr("data-slot", "interaction-meta").children(
			renderIcon(h, "salver", { size: 16 }),
			Badge(h, {
				variant: interaction.urgency === "blocking" ? "warning" : "secondary",
				children: interaction.kind,
			}),
		),
		children: bodyNodes,
		footer: footerNode,
	});
}

export interface ConversationRowCallbacks<Msg> {
	readonly onCopyAnswer?: ((rowKey: string, text: string) => Msg) | undefined;
	readonly onRegenerate?: ((rowKey: string) => Msg) | undefined;
	readonly onFork?: ((rowKey: string) => Msg) | undefined;
	readonly onRewind?: ((rowKey: string) => Msg) | undefined;
	readonly onContinue?: ((rowKey: string) => Msg) | undefined;
	readonly onSuggestedReply?: ((reply: string) => Msg) | undefined;
	readonly onRetryUserRow?: ((rowKey: string) => Msg) | undefined;
	readonly onSwitchBranch?: ((rowKey: string, index: number) => Msg) | undefined;
	readonly onToggleToolGroup?: ((groupId: string) => Msg) | undefined;
	readonly onToggleToolOutput?: ((stepKey: string) => Msg) | undefined;
	readonly onLoadGap?: ((rowKey: string) => Msg) | undefined;
	readonly onLoadEarlier?: ((rowKey: string) => Msg) | undefined;
	readonly onLoadLater?: ((rowKey: string) => Msg) | undefined;
	readonly onOpenSource?: ((url: string) => Msg) | undefined;
	readonly onRestoreCheckpoint?: ((checkpointId: string) => Msg) | undefined;
	readonly onUiSpecAction?: ((callId: string, action: string, detail?: unknown) => Msg) | undefined;
	readonly onOpenDiff?:
		| ((stepKey: string, diff: string, title: string) => Msg | undefined)
		| undefined;
	readonly onOpenLog?:
		| ((stepKey: string, text: string, title: string) => Msg | undefined)
		| undefined;
	readonly markdown?: MarkdownViewCallbacks<Msg> | undefined;
}

export interface ConversationRowViewProps<Msg> {
	readonly row: TranscriptRow;
	readonly theme?: ThemeMode | undefined;
	readonly collapsedToolGroups?: ReadonlySet<string> | undefined;
	readonly expandedToolOutputs?: ReadonlySet<string> | undefined;
	readonly highlightedBlocks?: Readonly<Record<string, HighlightedCode>> | undefined;
	readonly sandboxOrigin?: string | undefined;
	readonly htmlControllers?: Readonly<Record<string, HtmlRenderController>> | undefined;
	readonly mcpAppControllers?: Readonly<Record<string, McpAppController>> | undefined;
	readonly bodySource?: string | undefined;
	readonly callbacks?: ConversationRowCallbacks<Msg> | undefined;
	readonly className?: string | undefined;
}

const formatRunPhase = (phase: RunPhase | null): string =>
	phase === null
		? "idle"
		: phase.kind === "tools"
			? (phase.title ?? "running tools")
			: phase.kind === "retrying"
				? `retrying: ${phase.error}`
				: phase.kind;

function formatAuthorLabel(author: UserTranscriptRow["author"]): string {
	switch (author.kind) {
		case "owner":
			return author.deviceName ?? "You";
		case "channel":
			return `${author.platform} · ${author.identity}`;
		case "agent":
			return author.role !== undefined ? `${author.name} (${author.role})` : author.name;
		case "app":
			return author.name;
		case "system":
			return "System";
	}
}

function renderUserRow<Msg>(
	h: Html.H<Msg>,
	row: UserTranscriptRow,
	callbacks?: ConversationRowCallbacks<Msg>,
) {
	return h.article
		.key(row.key)
		.attrs({
			"data-slot": "conversation-row",
			"data-row-kind": "user",
			"data-row-key": row.key,
			"data-status": row.status,
			"data-quote-source": "User message",
			...(row.dimmed === true ? { "data-dimmed": "true" } : {}),
		})
		.children(
			formatAuthorLabel(row.author) !== "You" ||
				row.delivery === "steer" ||
				row.status === "pending" ||
				row.status === "failed"
				? h.div
						.attr("data-slot", "user-row-header")
						.children(
							formatAuthorLabel(row.author) !== "You"
								? h.span.attr("data-slot", "row-author").children(formatAuthorLabel(row.author))
								: null,
							row.delivery === "steer"
								? Badge(h, { variant: "warning", children: row.deliveryLabel ?? "Steer" })
								: null,
							row.status === "pending"
								? Badge(h, { variant: "secondary", children: "Sending" })
								: row.status === "failed"
									? Badge(h, { variant: "destructive", children: "Failed" })
									: null,
						)
				: null,
			h.div.attr("data-slot", "user-row-body").children(row.text),
			renderAttachmentSummary(h, row.attachments),
			row.failure !== undefined
				? h.div.attrs({ "data-slot": "user-row-failure", role: "alert" }).children(
						h.span.children(row.failure.text),
						row.failure.retryable && callbacks?.onRetryUserRow !== undefined
							? Button(h, {
									variant: "outline",
									size: "sm",
									icon: "refresh",
									onPress: callbacks.onRetryUserRow(row.key),
									children: "Retry",
								})
							: null,
					)
				: null,
			row.branch !== undefined && row.branch.count > 1
				? h.div.attr("data-slot", "user-branch-switcher").children(
						Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "chevron-left",
							ariaLabel: "Previous branch",
							disabled: row.branch.index <= 0,
							onPress: callbacks?.onSwitchBranch?.(row.key, row.branch.index - 1),
						}),
						h.span.children(`${row.branch.index + 1} / ${row.branch.count}`),
						Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "chevron-right",
							ariaLabel: "Next branch",
							disabled: row.branch.index >= row.branch.count - 1,
							onPress: callbacks?.onSwitchBranch?.(row.key, row.branch.index + 1),
						}),
					)
				: null,
		);
}

function renderWakeRow<Msg>(h: Html.H<Msg>, row: WakeTranscriptRow) {
	return h.article
		.key(row.key)
		.attrs({
			"data-slot": "conversation-row",
			"data-row-kind": "wake",
			"data-row-key": row.key,
			"data-wake-cause": row.cause,
		})
		.children(
			h.div
				.attr("data-slot", "wake-header")
				.children(renderIcon(h, "bell", { size: 14 }), h.strong.children(row.title)),
			row.timer !== undefined
				? h.p.attr("data-slot", "wake-timer-note").children(row.timer.note)
				: null,
			row.groups.length > 0
				? h.ul
						.attr("data-slot", "wake-groups")
						.children(
							row.groups.map((g) =>
								h.li
									.key(g.id)
									.children(
										g.source !== "system"
											? Badge(h, { variant: "outline", children: g.source })
											: null,
										h.span.children(g.title),
									),
							),
						)
				: null,
		);
}

function renderResponseRow<Msg>(
	h: Html.H<Msg>,
	row: ResponseTranscriptRow,
	theme: ThemeMode,
	collapsedToolGroups: ReadonlySet<string> | undefined,
	expandedToolOutputs: ReadonlySet<string> | undefined,
	highlightedBlocks: Readonly<Record<string, HighlightedCode>> | undefined,
	sandboxOrigin: string | undefined,
	htmlControllers: Readonly<Record<string, HtmlRenderController>> | undefined,
	mcpAppControllers: Readonly<Record<string, McpAppController>> | undefined,
	bodySource: string | undefined,
	callbacks?: ConversationRowCallbacks<Msg>,
) {
	const needsFallbackCopyText =
		row.footer !== undefined &&
		callbacks?.onCopyAnswer !== undefined &&
		!(row.footer.copyText && row.footer.copyText.length > 0);
	const resolvedMarkdownSnapshots: IncrementalMarkdownSnapshot[] = [];

	const renderedBlocks = row.blocks.map((block) => {
		switch (block.kind) {
			case "text": {
				const sealed =
					block.state === "streaming"
						? splitSealedMarkdownBlocks(block.markdown, SEAL_MIN_NODES)
						: null;
				const snapshot = resolveCachedMarkdownSnapshot(
					`${row.key}:${block.key}`,
					block.markdown,
					block.state === "streaming",
				);
				if (needsFallbackCopyText) resolvedMarkdownSnapshots.push(snapshot);
				return h.div
					.key(block.key)
					.attrs({
						"data-slot": "response-text-block",
						...(block.phase !== undefined ? { "data-phase": block.phase } : {}),
						...(sealed && sealed.sealed.length > 0
							? { "data-sealed-blocks": String(sealed.sealed.length) }
							: {}),
					})
					.children(
						MarkdownView(h, {
							snapshot,
							theme,
							streaming: block.state === "streaming",
							citations: block.citations,
							highlightedBlocks,
							callbacks: callbacks?.markdown,
						}),
					);
			}
			case "steps":
				return h.div
					.key(block.key)
					.attrs({
						"data-slot": "work-block",
						"data-work-block-delay": String(WORK_BLOCK_DELAY_MS),
						"data-action-line-dwell": String(ACTION_LINE_DWELL_MS),
					})
					.children(
						ToolStepGroupView(h, {
							groupId: block.key,
							steps: block.steps,
							collapsed: collapsedToolGroups?.has(block.key) === true,
							expandedOutputKeys: expandedToolOutputs,
							onToggleCollapse: callbacks?.onToggleToolGroup,
							onToggleOutputExpand: callbacks?.onToggleToolOutput,
							onOpenDiff: callbacks?.onOpenDiff,
							onOpenLog: callbacks?.onOpenLog,
						}),
					);
			case "files":
				return h.div.key(block.key).children(renderAttachmentSummary(h, block.attachments));
			case "plan-doc": {
				const snapshot = resolveCachedMarkdownSnapshot(
					`${row.key}:${block.key}`,
					block.markdown,
					block.state === "streaming",
				);
				if (needsFallbackCopyText) {
					resolvedMarkdownSnapshots.push(snapshot);
				}
				return h.div
					.key(block.key)
					.attrs({
						"data-slot": "response-plan-doc",
						"data-revision": String(block.revision),
					})
					.children(
						h.h4.children(block.title),
						MarkdownView(h, {
							snapshot,
							theme,
							streaming: block.state === "streaming",
							callbacks: callbacks?.markdown,
						}),
					);
			}
			case "html-render": {
				const ctrl = htmlControllers?.[block.callId];
				const effectiveHeight = block.initialHeight > 0 ? block.initialHeight : 320;
				if (ctrl !== undefined || sandboxOrigin !== undefined) {
					return h.div
						.key(block.key)
						.attrs({
							"data-slot": "response-html-render",
							"data-call-id": block.callId,
						})
						.children(
							HtmlRenderFrame(h, {
								viewerId: block.callId,
								title: block.title,
								sandboxOrigin: ctrl?.sandboxOrigin ?? sandboxOrigin ?? "",
								html: block.html,
								height: effectiveHeight,
								theme,
								controller: ctrl,
							}),
						);
				}
				if (block.html !== undefined) {
					return h.div
						.key(block.key)
						.attrs({
							"data-slot": "response-html-render",
							"data-call-id": block.callId,
						})
						.children(
							ArtifactViewer(h, {
								viewerId: block.callId,
								title: block.title,
								revision: 1,
								html: block.html,
								theme,
								height: effectiveHeight,
							}),
						);
				}
				return h.div
					.key(block.key)
					.attrs({
						"data-slot": "response-html-render",
						"data-call-id": block.callId,
					})
					.children(
						block.htmlRef !== undefined
							? renderHtmlBodyRef(
									h,
									block.htmlRef,
									block.callId,
									block.title,
									bodySource ?? "",
									theme ?? "dark",
									effectiveHeight,
								)
							: h.p.attr("role", "status").children("This page has no stored body."),
					);
			}
			case "app": {
				const viewerId = block.view.appInstanceId ?? block.callId;
				const ctrl = mcpAppControllers?.[block.callId] ?? mcpAppControllers?.[viewerId];
				return h.div
					.key(block.key)
					.attrs({
						"data-slot": "response-mcp-app",
						"data-call-id": block.callId,
						"data-server": block.view.server,
						"data-resource-uri": block.view.resourceUri,
					})
					.children(
						McpAppViewer(h, {
							viewerId,
							title: block.view.title,
							server: block.view.server,
							controller: ctrl,
						}),
					);
			}
			case "ui-spec":
				return h.section
					.key(block.key)
					.attrs({
						"data-slot": "response-ui-spec",
						"data-call-id": block.callId,
						...(block.specRef !== undefined ? { "data-spec-ref": block.specRef.hash } : {}),
					})
					.children(
						Card(h, {
							title: block.title,
							description: block.summary,
							children:
								block.spec !== undefined
									? renderHudsonUiSpec(h, block.spec, block.callId, callbacks?.onUiSpecAction)
									: block.specRef !== undefined
										? renderHudsonUiSpecRef(
												h,
												block.specRef,
												block.callId,
												bodySource ?? "",
												callbacks?.onUiSpecAction,
											)
										: null,
						}),
					);
		}
		return null;
	});

	const rawCopyText =
		row.footer !== undefined && callbacks?.onCopyAnswer !== undefined
			? row.footer.copyText && row.footer.copyText.length > 0
				? row.footer.copyText
				: resolvedMarkdownSnapshots
						.map((snap) => markdownSnapshotToPlainText(snap).trim())
						.filter((part) => part.length > 0)
						.join("\n\n")
			: "";
	const copyText = rawCopyText.length > 0 ? sanitizeFormulaCopy(rawCopyText) : "";

	return h.article
		.key(row.key)
		.attrs({
			"data-slot": "conversation-row",
			"data-row-kind": "response",
			"data-row-key": row.key,
			"data-streaming": row.streaming ? "true" : "false",
			"data-model": row.model,
			"data-quote-source": "Assistant response",
			...(row.dimmed === true ? { "data-dimmed": "true" } : {}),
		})
		.children(
			row.taskHeading !== undefined
				? h.div.attr("data-slot", "response-task-heading").children(row.taskHeading)
				: null,
			h.div.attr("data-slot", "response-blocks").children(renderedBlocks),
			row.stop !== undefined
				? h.div
						.attrs({
							"data-slot": "response-stop-reason",
							"data-stop-kind": row.stop.kind,
							role: "status",
						})
						.children(
							renderIcon(h, row.stop.kind === "error" ? "error" : "warning", { size: 14 }),
							h.span.children(row.stop.text),
							row.stop.canContinue && callbacks?.onContinue !== undefined
								? Button(h, {
										variant: "secondary",
										size: "sm",
										onPress: callbacks.onContinue(row.key),
										children: "Continue",
									})
								: null,
						)
				: null,
			row.suggestedReplies !== undefined && row.suggestedReplies.length > 0
				? h.div
						.attrs({
							"data-slot": "suggested-replies",
							role: "group",
							"aria-label": row.suggestedRepliesPrompt ?? "Suggested replies",
						})
						.children(
							row.suggestedReplies.map((reply, idx) =>
								Button(h, {
									variant: "outline",
									size: "sm",
									onPress: callbacks?.onSuggestedReply?.(reply),
									children: reply,
									ariaLabel: `Reply ${idx + 1}: ${reply}`,
								}),
							),
						)
				: null,
			row.footer !== undefined
				? h.footer.attr("data-slot", "turn-footer").children(
						row.footer.sources.length > 0
							? h.div.attr("data-slot", "turn-sources").children(
									row.footer.sources.map((src) =>
										Button(h, {
											variant: "ghost",
											size: "sm",
											icon: "globe",
											onPress: callbacks?.onOpenSource?.(src.url),
											children: src.title ?? src.host,
										}),
									),
								)
							: null,
						row.footer.files.length > 0
							? Badge(h, {
									variant: "secondary",
									children: `${row.footer.files.length} files changed`,
								})
							: null,
						ButtonGroup(h, {
							ariaLabel: "Turn actions",
							children: [
								Button(h, {
									variant: "ghost",
									size: "icon",
									icon: "copy",
									ariaLabel: "Copy answer",
									onPress: callbacks?.onCopyAnswer?.(row.key, copyText),
								}).attr("title", "Copy"),
								...(
									[
										[row.footer.canRetry, "refresh", "Regenerate", callbacks?.onRegenerate],
										[row.footer.canFork, "git-branch", "Fork", callbacks?.onFork],
										[row.footer.canRewind, "rotate-ccw", "Rewind", callbacks?.onRewind],
									] as const
								).map(([offered, icon, label, press]) =>
									offered
										? Button(h, {
												variant: "ghost",
												size: "icon",
												icon,
												ariaLabel: label,
												onPress: press?.(row.key),
											}).attr("title", label)
										: null,
								),
								row.model === "standard" ? null : HowThisRan(h, row.key, row.model),
							],
						}),
					)
				: null,
		);
}

const RunningWorkTimer = Mount.make("HudsonRunningWorkTimer", { args: {} }, (node: HTMLElement) => {
	let s = 0;
	return Effect.sync(() => {
		if (node.isConnected) node.textContent = `${s++}s`;
	}).pipe(Effect.andThen(Effect.sleep(1000)), Effect.forever);
});

export function RunningWorkIndicator<Msg>(h: Html.H<Msg>, activeCount: number) {
	if (activeCount <= 0) return null;
	return h.div
		.attrs({ "data-slot": "running-work", role: "status" })
		.children(
			h.span.attr("data-slot", "running-work-label").children(`Running (${activeCount})`),
			h.span
				.attrs({ "data-slot": "running-work-elapsed" })
				.onMount(RunningWorkTimer({}))
				.children("0s"),
		);
}

function renderToolGroupRow<Msg>(
	h: Html.H<Msg>,
	row: ToolGroupTranscriptRow,
	collapsedToolGroups: ReadonlySet<string> | undefined,
	expandedToolOutputs: ReadonlySet<string> | undefined,
	callbacks?: ConversationRowCallbacks<Msg>,
) {
	const collapsed = collapsedToolGroups?.has(row.groupId) ?? row.collapsed;
	return h.div
		.key(row.key)
		.attrs({
			"data-slot": "conversation-row",
			"data-row-kind": "tool-group",
			"data-row-key": row.key,
			"data-work-block-delay": String(WORK_BLOCK_DELAY_MS),
			"data-action-line-dwell": String(ACTION_LINE_DWELL_MS),
		})
		.children(
			RunningWorkIndicator(h, row.activeCount),
			ToolStepGroupView(h, {
				groupId: row.groupId,
				steps: row.steps,
				collapsed,
				orphan: row.orphan,
				expandedOutputKeys: expandedToolOutputs,
				onToggleCollapse: callbacks?.onToggleToolGroup,
				onToggleOutputExpand: callbacks?.onToggleToolOutput,
				onOpenDiff: callbacks?.onOpenDiff,
				onOpenLog: callbacks?.onOpenLog,
			}),
		);
}

function renderTurnHeadRow<Msg>(h: Html.H<Msg>, row: TurnHeadTranscriptRow) {
	return h.div
		.key(row.key)
		.attrs({
			"data-slot": "conversation-row",
			"data-row-kind": "turn-head",
			"data-row-key": row.key,
			"data-turn-state": row.state,
		})
		.children(
			Badge(h, {
				variant: row.state === "failed" ? "destructive" : "secondary",
				children: formatRunPhase(row.phase),
			}),
			h.span.children(`${row.stepCount} steps`),
			row.errorCount > 0
				? Badge(h, { variant: "destructive", children: `${row.errorCount} errors` })
				: null,
			row.outward && row.outward.sent > 0
				? Badge(h, { variant: "outline", children: `${row.outward.sent} sent` })
				: null,
			row.outward && row.outward.public > 0
				? Badge(h, { variant: "warning", children: `${row.outward.public} public` })
				: null,
			row.outward && row.outward.paid > 0
				? Badge(h, { variant: "warning", children: `${row.outward.paid} paid` })
				: null,
		);
}

function renderDayDividerRow<Msg>(h: Html.H<Msg>, row: DayDividerTranscriptRow) {
	return h.div
		.key(row.key)
		.attrs({
			role: "separator",
			"data-slot": "day-divider",
			"data-row-kind": "day-divider",
			"data-day-key": row.dayKey,
			"aria-label": row.label,
		})
		.children(h.span.children(row.label));
}

function renderUnreadMarkerRow<Msg>(h: Html.H<Msg>, row: UnreadMarkerTranscriptRow) {
	const label = row.unreadCount && row.unreadCount > 0 ? `${row.unreadCount} unread` : "Unread";
	return h.div
		.key(row.key)
		.attrs({
			role: "separator",
			"data-slot": "unread-marker",
			"data-row-kind": "unread-marker",
			"aria-label": label,
		})
		.children(Badge(h, { variant: "warning", children: label }));
}

function renderCompactionRow<Msg>(h: Html.H<Msg>, row: CompactionTranscriptRow) {
	return h.div
		.key(row.key)
		.attrs({
			"data-slot": "conversation-row",
			"data-row-kind": "compaction",
			"data-compaction-state": row.state,
		})
		.children(
			Badge(h, {
				variant: row.state === "failed" ? "destructive" : "secondary",
				children: `Compaction ${row.state}`,
			}),
			row.summary !== undefined ? h.span.children(row.summary) : null,
			row.error !== undefined ? h.span.children(row.error) : null,
		);
}

function renderResetRow<Msg>(h: Html.H<Msg>, row: ResetTranscriptRow) {
	return h.div
		.key(row.key)
		.attrs({ role: "separator", "data-slot": "conversation-row", "data-row-kind": "reset" })
		.children(
			Badge(h, { variant: "outline", children: "Context reset" }),
			row.handoff ? h.span.children(row.handoff) : null,
		);
}

function renderGapRow<Msg>(
	h: Html.H<Msg>,
	row: GapTranscriptRow,
	callbacks?: ConversationRowCallbacks<Msg>,
) {
	return h.div
		.key(row.key)
		.attrs({
			"data-slot": "conversation-row",
			"data-row-kind": "gap",
			"data-loading": String(row.loading),
			...(row.offline ? { "data-offline": "true" } : {}),
		})
		.children(
			Button(h, {
				variant: "outline",
				size: "sm",
				disabled: row.loading || row.offline === true,
				onPress: callbacks?.onLoadGap?.(row.key),
				children: row.loading
					? "Loading missing messages…"
					: row.offline
						? "Offline — gap unavailable"
						: "Load missing messages",
			}),
		);
}

function renderHistoryLoaderRow<Msg>(
	h: Html.H<Msg>,
	row: EarlierTranscriptRow | LaterTranscriptRow,
	callbacks?: ConversationRowCallbacks<Msg>,
) {
	const isEarlier = row.kind === "earlier";
	return h.div
		.key(row.key)
		.attrs({
			"data-slot": "conversation-row",
			"data-row-kind": row.kind,
			"data-loading": String(row.loading),
		})
		.children(
			row.hasMore
				? Button(h, {
						variant: "ghost",
						size: "sm",
						disabled: row.loading,
						onPress: isEarlier
							? callbacks?.onLoadEarlier?.(row.key)
							: callbacks?.onLoadLater?.(row.key),
						children: row.loading
							? "Loading…"
							: isEarlier
								? "Load earlier messages"
								: "Load newer messages",
					})
				: null,
		);
}

function renderNoticeRow<Msg>(
	h: Html.H<Msg>,
	row: NoticeTranscriptRow,
	callbacks?: ConversationRowCallbacks<Msg>,
) {
	return h.div
		.key(row.key)
		.attrs({
			"data-slot": "conversation-row",
			"data-row-kind": "notice",
			"data-row-key": row.key,
			"data-notice-kind": row.noticeKind,
			"data-tone": row.tone,
			role: row.tone === "destructive" ? "alert" : "status",
		})
		.children(
			renderIcon(h, row.tone === "info" ? "info" : "warning", { size: 14 }),
			h.span.attr("data-slot", "notice-text").children(row.text),
			row.canContinue && callbacks?.onContinue
				? Button(h, {
						variant: "outline",
						size: "sm",
						icon: "refresh",
						onPress: callbacks.onContinue(row.key),
						children: "Try again",
					})
				: null,
			row.canRestore && row.checkpointId && callbacks?.onRestoreCheckpoint
				? Button(h, {
						variant: "outline",
						size: "sm",
						onPress: callbacks.onRestoreCheckpoint(row.checkpointId),
						children: "Restore checkpoint",
					})
				: null,
		);
}

function renderConversationRowInner<Msg>(
	h: Html.H<Msg>,
	row: TranscriptRow,
	theme: ThemeMode,
	collapsedToolGroups: ReadonlySet<string> | undefined,
	expandedToolOutputs: ReadonlySet<string> | undefined,
	highlightedBlocks: Readonly<Record<string, HighlightedCode>> | undefined,
	sandboxOrigin: string | undefined,
	htmlControllers: Readonly<Record<string, HtmlRenderController>> | undefined,
	mcpAppControllers: Readonly<Record<string, McpAppController>> | undefined,
	bodySource: string | undefined,
	callbacks: ConversationRowCallbacks<Msg> | undefined,
) {
	switch (row.kind) {
		case "user":
			return renderUserRow(h, row, callbacks);
		case "wake":
			return renderWakeRow(h, row);
		case "response":
			return renderResponseRow(
				h,
				row,
				theme,
				collapsedToolGroups,
				expandedToolOutputs,
				highlightedBlocks,
				sandboxOrigin,
				htmlControllers,
				mcpAppControllers,
				bodySource,
				callbacks,
			);
		case "tool-group":
			return renderToolGroupRow(h, row, collapsedToolGroups, expandedToolOutputs, callbacks);
		case "turn-head":
			return renderTurnHeadRow(h, row);
		case "day-divider":
			return renderDayDividerRow(h, row);
		case "unread-marker":
			return renderUnreadMarkerRow(h, row);
		case "compaction":
			return renderCompactionRow(h, row);
		case "reset":
			return renderResetRow(h, row);
		case "gap":
			return renderGapRow(h, row, callbacks);
		case "earlier":
		case "later":
			return renderHistoryLoaderRow(h, row, callbacks);
		case "notice":
			return renderNoticeRow(h, row, callbacks);
	}
}

export function isSettledConversationRow(row: TranscriptRow): boolean {
	if (row.kind === "response") return !row.streaming;
	if (row.kind === "turn-head") return row.state !== "live";
	if (row.kind === "compaction") return row.state !== "running";
	if (row.kind === "user") return row.status !== "pending";
	if (row.kind === "tool-group") return row.activeCount === 0;
	return true;
}

export function ConversationRowView<Msg>(h: Html.H<Msg>, props: ConversationRowViewProps<Msg>) {
	const args = [
		props.row,
		props.theme ?? "dark",
		props.collapsedToolGroups,
		props.expandedToolOutputs,
		props.highlightedBlocks,
		props.sandboxOrigin,
		props.htmlControllers,
		props.mcpAppControllers,
		props.bodySource,
		props.callbacks,
	] as const;
	return isSettledConversationRow(props.row)
		? h.lazy(renderConversationRowInner, ...args)
		: renderConversationRowInner(h, ...args);
}
