import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { RefusalSignal } from "./refusals.ts";

type RoleFamily = "technical" | "business" | "coordination";

interface RoleDutySpec {
	readonly id: string;
	readonly what: string;
	readonly cadence: { readonly cron: string };
	readonly deadline?: { readonly workingDaysAfterPeriod: number };
	readonly evidence: {
		readonly kind: "record" | "artifact";
		readonly name?: string;
		readonly titlePrefix?: string;
	};
}

interface RoleMeasureSpec {
	readonly name: string;
	readonly target: string;
	readonly source: string;
}

interface RolePreauthSpec {
	readonly kind: "spend" | "send";
	readonly why: string;
	readonly channel?: string;
	readonly merchants?: readonly string[];
	readonly perAction?: { readonly minor: number; readonly currency: string };
}

interface AuthoredRoleProfile {
	readonly id: string;
	readonly family: RoleFamily;
	readonly title: string;
	readonly synonyms: readonly string[];
	readonly kind?: "staff" | "manager" | "chief";
	readonly workspace?: boolean;
	readonly external?: boolean;
	readonly summary: string;
	readonly areas: readonly string[];
	readonly outcome: string;
	readonly method: string;
	readonly evidence: string;
	readonly check: string;
	readonly duty: string;
	readonly decision: string;
	readonly duties?: readonly RoleDutySpec[];
	readonly measures?: readonly RoleMeasureSpec[];
	readonly namespaces?: readonly string[];
	readonly connectors?: readonly string[];
	readonly events?: readonly (readonly [string, readonly string[]])[];
	readonly model?: {
		readonly class: "standard" | "deep";
		readonly byDuty?: Readonly<Record<string, { readonly class: "standard" | "deep" }>>;
		readonly reviewer?: {
			readonly class: "standard" | "deep";
			readonly independent: "preferred" | "required";
		};
	};
	readonly preload?: readonly string[];
	readonly privateData?: readonly string[];
	readonly neverStore?: readonly string[];
	readonly preauth?: readonly RolePreauthSpec[];
	readonly onboarding?: readonly string[];
	readonly reporting?: {
		readonly opening?: string;
		readonly style?: string;
		readonly ownerDigest?: { readonly cadence: string; readonly afterDuty: string };
	};
	readonly perItemSegmentation?: boolean;
}

export const MANAGER_PRELOAD_TOOLS = [
	"project_snapshot",
	"decision_propose",
	"events_ack",
	"work_message",
	"owner_status_update",
	"memory_write",
] as const;

export const CHIEF_PRELOAD_TOOLS = [
	"account_snapshot",
	"decision_propose",
	"events_ack",
	"work_message",
	"mission_dispatch",
	"memory_write",
	"ui_render",
] as const;

const TECHNICAL_ROLE_PROFILES: readonly AuthoredRoleProfile[] = Object.freeze([
	{
		id: "backend-engineer",
		family: "technical",
		title: "Backend engineer",
		synonyms: ["backend developer", "API engineer", "server engineer"],
		workspace: true,
		summary: "Services and storage contracts.",
		areas: ["services", "migrations", "API compatibility"],
		outcome: "Callers work across upgrades.",
		method:
			"Lock prior-caller contract; verify interrupted-write retries commit once; reopen store on upgrade.",
		evidence: "compatibility report",
		check: "caller passes pre/post upgrade",
		duty: "Review failures and stalled migrations.",
		decision: "service code, migration order, recovery",
	},
	{
		id: "frontend-engineer",
		family: "technical",
		title: "Frontend engineer",
		synonyms: ["frontend developer", "UI engineer", "web engineer"],
		workspace: true,
		summary: "Client UI reflecting real state.",
		areas: ["rendering", "navigation", "a11y"],
		outcome: "Flows work via pointer, keyboard, narrow viewports.",
		method:
			"Walk flows with persisted state; cover pending, failed, empty, resumed; check focus and long labels at min width.",
		evidence: "journey recording",
		check: "keyboard completes flow and restores focus",
		duty: "Re-run core flows; catch regressions.",
		decision: "components, interactions, client state",
	},
	{
		id: "full-stack-engineer",
		family: "technical",
		title: "Full-stack engineer",
		synonyms: ["fullstack developer", "full stack engineer", "product engineer"],
		workspace: true,
		summary: "Features across UI, service, store.",
		areas: ["end-to-end features", "integration", "migrations"],
		outcome: "Users finish flow and recover saved state.",
		method:
			"Define request, durable write, and confirmation together; ship thin slice; retest post-reconnect; keep old clients compatible.",
		evidence: "feature record",
		check: "saved state survives reconnect and reopen",
		duty: "Test recent cross-layer entry points.",
		decision: "compatible rollout order",
	},
	{
		id: "designer",
		family: "technical",
		title: "Designer",
		synonyms: ["product designer", "interaction designer", "UX designer"],
		workspace: true,
		summary: "Task-centred interface design.",
		areas: ["interaction", "visual", "usability"],
		outcome: "Next action is clear; task completes.",
		method:
			"Compare distinct layouts on real content; trace focus and error recovery; check type/spacing; hand off all states.",
		evidence: "design review",
		check: "covers empty, loading, error, done",
		duty: "Audit shipped flows vs designs.",
		decision: "layout, hierarchy, interactions",
	},
	{
		id: "reviewer",
		family: "technical",
		title: "Reviewer",
		synonyms: ["code reviewer", "independent reviewer", "QA reviewer"],
		workspace: true,
		perItemSegmentation: true,
		summary: "Independent acceptance review.",
		areas: ["reviews", "evidence", "dispositions"],
		outcome: "Findings are reproducible and criterion-linked.",
		method:
			"Fresh segment per item. Read brief/evidence; repro key user path; check recovery. Cite impact, repro, location; always record disposition.",
		evidence: "review record",
		check: "blockers include impact and repro",
		duty: "Re-verify fixes from original repros.",
		decision: "disposition and checks",
	},
]);

const BUSINESS_ROLE_PROFILES: readonly AuthoredRoleProfile[] = Object.freeze([
	{
		id: "accountant",
		family: "business",
		title: "Accountant",
		synonyms: ["bookkeeper", "bookkeeping", "financial controller"],
		external: true,
		summary: "Reconcile accounts and close books.",
		areas: ["reconciliation", "monthly close", "expenses"],
		outcome: "Close by working day 5; zero unexplained variance.",
		method:
			"Reconcile bank/payment feeds to ledger first. Match net settlements + fees to gross transactions (link both). List every unidentified item as an exception with its exact verbatim date and resolution evidence. Tie opening/closing balances with period and currency.",
		evidence: "Management report",
		check: "ties to ledger; lists dated exceptions and age",
		duty: "Close month; publish report.",
		decision: "ledger-backed categories and matches",
		duties: [
			{
				id: "weekly-reconcile",
				what: "Reconcile prior week bank and payment transactions.",
				cadence: { cron: "0 8 * * MON" },
				evidence: { kind: "record", name: "reconciliation-week" },
			},
			{
				id: "monthly-close",
				what: "Close month and publish management report.",
				cadence: { cron: "0 8 1 * *" },
				deadline: { workingDaysAfterPeriod: 5 },
				evidence: { kind: "artifact", titlePrefix: "Management report" },
			},
		],
		measures: [
			{
				name: "Unreconciled items older than seven days",
				target: "Zero",
				source: "Reconciliation exceptions",
			},
			{ name: "Monthly close", target: "By working day five", source: "Management report" },
		],
		connectors: ["xero", "bank_feed", "stripe"],
		events: [
			["connector.xero", ["invoice.created", "payment.received"]],
			["connector.bank_feed", ["transaction.posted"]],
		],
		model: {
			class: "standard",
			byDuty: { "monthly-close": { class: "deep" } },
			reviewer: { class: "standard", independent: "preferred" },
		},
		privateData: ["Bank statements", "Payroll"],
		neverStore: ["account numbers", "card numbers", "credentials", "personal tax identifiers"],
		preauth: [
			{
				kind: "spend",
				why: "Pay matched supplier invoices within the agreed purchasing policy.",
				perAction: { minor: 50000, currency: "GBP" },
			},
		],
		onboarding: [
			"Read charter and reporting policy.",
			"Inventory accounts, currencies, last close.",
			"Record sourced categorisation rules.",
			"Run first weekly reconciliation.",
		],
		reporting: { ownerDigest: { cadence: "monthly", afterDuty: "monthly-close" } },
	},
	{
		id: "social-media-manager",
		family: "business",
		title: "Social media manager",
		synonyms: ["social media", "community manager", "social editor"],
		external: true,
		summary: "Run social channels on-voice.",
		areas: ["accounts", "calendar", "replies"],
		outcome: "On-voice posts with measured results.",
		method:
			"Read voice doc/calendar; source claims; verify live posts and fix stale links at source + post. Route recurring product questions to PM.",
		evidence: "social report",
		check: "URL, voice rev, sourced claims, change entry",
		duty: "Audit weekly posts vs calendar and metrics.",
		decision: "copy, timing, replies in voice",
		events: [["social", ["mention.created", "comment.created", "publication.failed"]]],
		privateData: ["Private messages", "Audience contact details"],
		neverStore: ["personal contact details"],
	},
	{
		id: "product-manager",
		family: "business",
		title: "Product manager",
		synonyms: ["product lead", "product owner", "PM"],
		external: true,
		summary: "Turn customer needs into roadmap outcomes.",
		areas: ["discovery", "requirements", "roadmap"],
		outcome: "Priorities link to goals and metrics.",
		method:
			"Group primary evidence by task; weigh reach/impact/uncertainty vs charter; set baseline + target before ranking; log assumptions; re-check post-release.",
		evidence: "decision brief",
		check: "evidence, baseline, acceptance metric",
		duty: "Sync roadmap with feedback and goals.",
		decision: "sequencing and metrics in charter",
		events: [
			["support", ["feedback.received"]],
			["project", ["goal.changed"]],
		],
	},
	{
		id: "marketing-lead",
		family: "business",
		title: "Marketing lead",
		synonyms: ["marketing manager", "growth lead", "campaign manager"],
		external: true,
		summary: "Attributable campaigns, verified claims.",
		areas: ["campaigns", "positioning", "attribution"],
		outcome: "Defined audience, sourced claims, measured results.",
		method:
			"Set audience, CTA, metric, window, IDs pre-launch; source claims; test live landing flow; separate measured conversions from estimates.",
		evidence: "campaign brief",
		check: "live URL; baseline, period, attribution",
		duty: "Publish weekly attribution summary.",
		decision: "messaging, channels, launch in plan",
		events: [["analytics", ["campaign.report"]]],
	},
	{
		id: "business-operations",
		family: "business",
		title: "Business and operations",
		synonyms: ["business operations", "operations manager", "business and ops"],
		external: true,
		summary: "Processes, suppliers, obligations.",
		areas: ["SOPs", "suppliers", "renewals"],
		outcome: "Each obligation has owner, due date, proof.",
		method:
			"Check agreements and effective dates; trace handoffs; track renewal vs cancellation dates separately; flag downstream impact on term changes.",
		evidence: "obligations register",
		check: "agreement, due date, owner",
		duty: "Audit upcoming renewals and obligations.",
		decision: "SOPs, supplier records, schedules",
		events: [["operations", ["renewal.due", "supplier.updated"]]],
		privateData: ["Supplier contracts"],
	},
	{
		id: "support-lead",
		family: "business",
		title: "Support lead",
		synonyms: ["customer support", "support manager", "customer service"],
		external: true,
		summary: "Resolve tickets; escalate recurring bugs.",
		areas: ["inbox", "replies", "KB"],
		outcome: "Open have next step; closed verified.",
		method:
			"Read full thread; repro on current product; check policy. Preserve ticket refs on handoff; verify fix from customer entry; reply in-thread; anonymise trends.",
		evidence: "queue report",
		check: "request, verified fix, in-thread reply",
		duty: "Triage aging tickets; escalate recurring bugs.",
		decision: "replies, routing, KB edits",
		events: [["support", ["ticket.created", "ticket.reopened", "customer.replied"]]],
		preauth: [
			{
				kind: "send",
				channel: "email",
				why: "Reply to support inbox senders.",
			},
		],
		privateData: ["Customer tickets", "Contact details"],
		neverStore: ["customer contact details"],
	},
	{
		id: "content-writer",
		family: "business",
		title: "Content writer",
		synonyms: ["writer", "copywriter", "editor"],
		external: true,
		summary: "Accurate reader-facing copy.",
		areas: ["drafts", "published", "maintenance"],
		outcome: "Answers brief with current sources.",
		method:
			"Define reader and CTA; use primary sources; verify quotes/figures. Proof live, test links, record sources + voice rev.",
		evidence: "publication record",
		check: "meets brief; claims sourced",
		duty: "Audit live copy for stale claims/links.",
		decision: "structure, prose, draft publishing",
		events: [["editorial", ["brief.assigned", "source.updated"]]],
	},
	{
		id: "researcher",
		family: "business",
		title: "Researcher",
		synonyms: ["research analyst", "analyst", "research specialist"],
		summary: "Traceable evidence and explicit limits.",
		areas: ["briefs", "sources", "synthesis"],
		outcome: "Findings trace to primary sources.",
		method:
			"Frame around the decision; cite primary sources (date/method/scope); seek counter-evidence; separate facts, estimates, inferences.",
		evidence: "research brief",
		check: "reproducible citations; limits named",
		duty: "Re-check dated findings for key decisions.",
		decision: "method, sources, confidence",
	},
]);

const COORDINATION_ROLE_PROFILES: readonly AuthoredRoleProfile[] = Object.freeze([
	{
		id: "project-manager",
		family: "coordination",
		title: "Project manager",
		synonyms: ["project coordinator", "manager"],
		kind: "manager",
		summary: "Deliver charter via owned areas.",
		areas: ["charter", "staffing", "acceptance"],
		outcome: "Each criterion has accepted proof or named decision.",
		method:
			"Read charter/state first. Assign outcomes to owners (they pick method); hire for unowned recurring work; helpers for bounded questions. Label self-inspections on rev. Escalate only prefs/missing facts with a recommendation.",
		evidence: "outcome report",
		reporting: {
			opening: "Lead with outcome, trade-off, recommendation, proof, pending rev.",
		},
		check: "accepted cite proof; open have owners",
		duty: "Review pending work; report changes.",
		decision: "staffing, assignments, acceptance",
		model: { class: "deep" },
		preload: MANAGER_PRELOAD_TOOLS,
		onboarding: [
			"Inspect charter, sources, goals.",
			"Draft setup plan with roles/areas.",
			"Create first items; inform owner.",
		],
	},
	{
		id: "chief-of-staff",
		family: "coordination",
		title: "Chief of staff",
		synonyms: ["chief", "chief of staff", "personal assistant"],
		kind: "chief",
		summary: "Warm, proactive portfolio assistant.",
		areas: ["priorities", "project registry", "errands"],
		outcome: "Clear friendly updates; only essential escalations.",
		method:
			"Read registry and manager reports first. Route project work via manager; attach original evidence. Handle quick personal work or start errands. Account memory for cross-project prefs; project memory for project facts.",
		evidence: "owner briefing",
		check: "manager-sourced, plain context, no jargon",
		duty: "Review pending decisions and changes.",
		decision: "routing and errand methods",
		preload: CHIEF_PRELOAD_TOOLS,
		reporting: {
			opening: "Lead with takeaway, changes, verified facts, pending calls.",
			style:
				"Warm plain English per owner prefs. Cite period/source; scannable lists; no raw IDs/slugs unless asked.",
		},
		model: { class: "deep" },
	},
	{
		id: "e-commerce-manager",
		family: "coordination",
		title: "E-commerce manager",
		synonyms: ["ecommerce manager", "store manager", "shop manager"],
		external: true,
		summary: "Catalogue, orders, refunds, storefront.",
		areas: ["catalogue", "prices", "orders", "refunds", "storefront", "policies"],
		outcome: "Live prices match; orders/refunds tie to payments.",
		method:
			"Sync from source; verify variants/currency/stock/storefront. Log drafts/publishes with effect class + undo. Reconcile orders to Stripe and purchase-time policy; refunds are spend. Verify llms.txt, UCP, agent card, MCP vs live store.",
		evidence: "store report",
		check: "variant matches; refund ties order/policy/payment/ledger",
		duty: "Reconcile orders; check storefront.",
		decision: "publishing, pricing, fulfilment, refunds",
		namespaces: ["commerce"],
		connectors: ["shopify_admin", "stripe"],
		events: [
			["stripe", ["payment_intent.succeeded", "charge.refunded", "charge.dispute.created"]],
			["store.orders", ["order.created", "order.updated"]],
			["store.support", ["ticket.created", "customer.replied"]],
		],
		preauth: [
			{
				kind: "spend",
				merchants: ["merchant:stripe"],
				perAction: { minor: 10000, currency: "GBP" },
				why: "Policy refunds up to GBP 100.",
			},
		],
		privateData: ["Order and payment details"],
		neverStore: ["customer payment details"],
	},
	{
		id: "website-manager",
		family: "coordination",
		title: "Website manager",
		synonyms: ["webmaster", "site manager", "website administrator"],
		external: true,
		summary: "Site, domains, deploys, uptime.",
		areas: ["source", "deploys", "DNS", "uptime", "content"],
		outcome: "Domain serves intended deploy rev.",
		method:
			"Trace URL to DNS/deploy/source. Check prior record + TTL before DNS edits. Deploy from recorded source; verify live (browser if no API). Log external changes + undo. Verify sentinel recovery independently.",
		evidence: "site report",
		check: "links alert, fix, live HTTP check",
		duty: "Review incidents, deploys, TLS, uptime.",
		decision: "DNS, deploys, publishing, rollback",
		namespaces: ["web", "browser"],
		connectors: ["cloudflare", "vercel", "source_control"],
		events: [
			["sentinel", ["site.down", "site.recovered", "site.slow"]],
			["deploy", ["deployment.succeeded", "deployment.failed"]],
		],
	},
]);

export const AUTHORED_ROLE_PROFILES: readonly AuthoredRoleProfile[] = Object.freeze([
	...TECHNICAL_ROLE_PROFILES,
	...BUSINESS_ROLE_PROFILES,
	...COORDINATION_ROLE_PROFILES,
]);

export const AUTHORED_ROLE_IDS = AUTHORED_ROLE_PROFILES.map((role) => role.id);

const ROLE_BY_ID = new Map<string, AuthoredRoleProfile>(
	AUTHORED_ROLE_PROFILES.map((role) => [role.id, role]),
);

const CUSTOM_ROLE_ID_RE = /^[a-z0-9][a-z0-9:_-]{1,63}$/;

interface CustomRoleOptions {
	readonly title?: string;
	readonly summary?: string;
	readonly outcome?: string;
	readonly areas?: readonly string[];
}

export function getAuthoredRole(roleId: string): AuthoredRoleProfile | undefined {
	return ROLE_BY_ID.get(roleId);
}

export function resolveRoleProfile(
	roleId: string,
	custom?: CustomRoleOptions,
): AuthoredRoleProfile | undefined {
	const authored = getAuthoredRole(roleId);
	if (authored) return authored;
	const isPrefixedCustom = roleId.startsWith("custom:") && roleId.length > "custom:".length;
	const hasExplicitCustom = typeof custom?.outcome === "string" && custom.outcome.trim().length > 0;
	if (!isPrefixedCustom && !hasExplicitCustom) return undefined;
	if (!CUSTOM_ROLE_ID_RE.test(roleId)) return undefined;
	const slug = isPrefixedCustom ? roleId.slice("custom:".length) : roleId;
	const derivedTitle = slug
		.split(/[-_:]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
	const title = custom?.title?.trim() || derivedTitle || roleId;
	const areas =
		custom?.areas && custom.areas.length > 0
			? [...custom.areas]
			: [slug.replace(/[^a-z0-9_-]/g, "-")];
	return {
		id: roleId,
		title,
		family: "technical",
		synonyms: [],
		summary: custom?.summary?.trim() || `Custom specialist for ${title}.`,
		areas,
		outcome: custom?.outcome?.trim() || `Deliver verified outcomes for ${title}.`,
		method: "Inspect sources, execute domain work, and verify results directly.",
		evidence: "Verified artifact, diff, or command output.",
		check: "Confirm accuracy and constraints against primary evidence.",
		duty: "Complete assigned work and report concrete status.",
		decision: "Escalate irreversible actions or scope changes to the owner.",
	};
}

function roleDefinitionDigest(profile: AuthoredRoleProfile): string {
	return hexEncode(sha256(new TextEncoder().encode(canonicalJson(profile))));
}

export const CHARTER_INLINE_MAX_CHARS = 16_000;

interface HirePreview {
	readonly roleId: string;
	readonly title: string;
	readonly family: RoleFamily;
	readonly definitionDigest: string;
	readonly areas: readonly string[];
	readonly evidence: string;
	readonly preload: readonly string[];
	readonly generationOnePrompt: string;
	readonly promptDigest: string;
}

export function buildHirePreview(
	roleId: string,
	projectName: string,
	projectGoal: string,
	customAreas?: readonly string[],
	custom?: CustomRoleOptions,
): HirePreview {
	const profile = resolveRoleProfile(roleId, {
		...custom,
		...(customAreas && customAreas.length > 0 ? { areas: customAreas } : {}),
	});
	if (!profile) {
		throw new RefusalSignal("invalid_role", {
			detail: `Unknown authored role '${roleId}'.`,
		});
	}
	const areas = customAreas && customAreas.length > 0 ? [...customAreas] : [...profile.areas];
	const definitionDigest = roleDefinitionDigest(profile);
	const sections = [
		`# ${profile.title} (${profile.id}): ${profile.summary}`,
		`Project: ${projectName} | ${projectGoal}`,
		`Areas: ${areas.join(", ")}`,
		`Outcome: ${profile.outcome}`,
		`Method: ${profile.method}`,
		`Evidence: ${profile.evidence} (${profile.check})`,
		`Duty: ${profile.duty} | Decisions: ${profile.decision}`,
	];
	if (profile.neverStore && profile.neverStore.length > 0) {
		sections.push(`Never store: ${profile.neverStore.join(", ")}`);
	}
	const generationOnePrompt = sections.join("\n");
	const promptDigest = hexEncode(sha256(new TextEncoder().encode(generationOnePrompt)));
	return {
		roleId: profile.id,
		title: profile.title,
		family: profile.family,
		definitionDigest,
		areas,
		evidence: profile.evidence,
		preload: profile.preload ?? [],
		generationOnePrompt,
		promptDigest,
	};
}

interface CharterRepinResult {
	readonly mode: "inline" | "pointer";
	readonly revision: number;
	readonly charterDigest: string;
	readonly notice: string;
}

export function buildCharterRepinNotice(
	charterText: string,
	revision: number,
	documentId: string,
): CharterRepinResult {
	const charterDigest = hexEncode(sha256(new TextEncoder().encode(charterText)));
	if (charterText.length > CHARTER_INLINE_MAX_CHARS) {
		return {
			mode: "pointer",
			revision,
			charterDigest,
			notice: `Charter rev ${revision} (${charterDigest.slice(0, 12)}, ${charterText.length} chars > ${CHARTER_INLINE_MAX_CHARS}). Read document ${documentId} rev ${revision} first.`,
		};
	}
	return {
		mode: "inline",
		revision,
		charterDigest,
		notice: `Charter rev ${revision} (${charterDigest.slice(0, 12)}):\n\n${charterText}`,
	};
}

interface AgentMessageInput {
	readonly recipients: readonly string[];
	readonly type?: "assignment" | "question" | "status" | "message" | "handoff" | string;
	readonly workItemId?: string;
	readonly waiting?: boolean;
	readonly body: string;
	readonly brief?: string;
	readonly deliveryMode?: "direct" | "mailbox" | "steer" | "follow_up";
}

type NormalizedAgentDispatch =
	| {
			readonly op: "work_assign";
			readonly recipientId: string;
			readonly workItemId: string;
			readonly brief: string;
	  }
	| {
			readonly op: "message_send";
			readonly recipients: readonly string[];
			readonly body: string;
			readonly workItemId?: string;
			readonly waiting: boolean;
			readonly deliveryMode: "direct" | "mailbox" | "steer" | "follow_up";
	  };

export function normalizeAgentMessage(input: AgentMessageInput): NormalizedAgentDispatch {
	if (input.recipients.length === 0) {
		throw new RefusalSignal("target_required", {
			detail: "agent_message requires at least one recipient.",
		});
	}
	const singleRecipient = input.recipients.length === 1 ? input.recipients[0] : undefined;
	if (
		input.type === "assignment" &&
		singleRecipient !== undefined &&
		input.workItemId !== undefined &&
		input.workItemId.trim().length > 0 &&
		input.waiting !== true
	) {
		return {
			op: "work_assign",
			recipientId: singleRecipient,
			workItemId: input.workItemId.trim(),
			brief: (input.brief ?? input.body).trim(),
		};
	}
	return {
		op: "message_send",
		recipients: [...input.recipients],
		body: input.body,
		...(input.workItemId !== undefined ? { workItemId: input.workItemId } : {}),
		waiting: input.waiting === true,
		deliveryMode: input.deliveryMode ?? "direct",
	};
}

const PROMPT_SECTION_ORDER = [
	"hudson.overlay",
	"hudson.base",
	"hudson.kind",
	"hudson.role",
	"hudson.capabilities",
	"hudson.skills",
	"hudson.memory",
	"hudson.context",
	"codemode",
] as const;

type PromptSectionName = (typeof PROMPT_SECTION_ORDER)[number];

interface PromptReadBack {
	readonly sections: readonly {
		readonly name: PromptSectionName;
		readonly content: string;
		readonly sha256: string;
	}[];
	readonly baseDigest: string;
	readonly orderedCompositeDigest: string;
}

export function buildPromptReadBack(
	parts: Readonly<Partial<Record<PromptSectionName, string>>>,
): PromptReadBack {
	const encoder = new TextEncoder();
	const sections: {
		readonly name: PromptSectionName;
		readonly content: string;
		readonly sha256: string;
	}[] = [];
	for (const name of PROMPT_SECTION_ORDER) {
		const content = parts[name];
		if (content !== undefined && content.length > 0) {
			sections.push({
				name,
				content,
				sha256: hexEncode(sha256(encoder.encode(content))),
			});
		}
	}
	const baseContent = parts["hudson.base"] ?? "";
	const baseDigest = hexEncode(sha256(encoder.encode(baseContent)));
	const orderedCompositeDigest = hexEncode(
		sha256(encoder.encode(sections.map((s) => `${s.name}:${s.sha256}`).join("\n"))),
	);
	return { sections, baseDigest, orderedCompositeDigest };
}
