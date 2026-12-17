import { canonicalBytes, canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import {
	type ActionDescriptor,
	type ActionPreauthorisation,
	type Attribution,
	type OrganisationLimits,
	PolicyError,
	type PolicyOrigin,
	type PolicyRule,
	type Preauthorisation,
	type RuleEffect,
	type RulePatternShape,
	type RuleScope,
	type SendPreauthorisation,
	SOURCE_BOUNDARY_RE,
	type SpendPreauthorisation,
} from "./types.ts";

export interface GuardScope {
	readonly thread: string;
	readonly project?: string;
	readonly role?: string;
	readonly now: number;
}

export const rulePriority: Readonly<Record<RuleEffect, number>> = {
	notify: 1,
	ask: 2,
	deny: 3,
};

const POLICY_FRAGMENT_HEADER =
	"Auto-confirmed unless pre-authorised: payments, external email, first message to new contacts.";

export function inScope(scope: RuleScope, active: GuardScope): boolean {
	switch (scope.kind) {
		case "account":
			return true;
		case "thread":
			return scope.thread === active.thread;
		case "project":
			return scope.project === active.project;
		case "role":
			return scope.project === active.project && scope.role === active.role;
	}
}

export function matchesDestination(pattern: string, destination: string): boolean {
	const wildcard = pattern.indexOf("*");
	if (wildcard === -1) {
		if (pattern.startsWith("email:") || pattern.startsWith("domain:")) {
			return pattern.toLowerCase() === destination.toLowerCase();
		}
		return pattern === destination;
	}
	if (pattern.startsWith("path:/") && pattern.endsWith("/**") && wildcard === pattern.length - 2) {
		const root = pattern.slice(0, -3);
		return destination === root || destination.startsWith(`${root}/`);
	}
	if (pattern.indexOf("*", wildcard + 1) !== -1) return false;
	if (pattern.startsWith("repo:") && pattern.endsWith("/*") && wildcard === pattern.length - 1) {
		const prefix = pattern.slice(0, -1);
		const name = destination.slice(prefix.length);
		return destination.startsWith(prefix) && name.length > 0 && !name.includes("/");
	}
	if (pattern.startsWith("domain:*.")) {
		const host = destination.slice("domain:".length).toLowerCase();
		const suffix = pattern.slice("domain:*".length).toLowerCase();
		return (
			destination.startsWith("domain:") && host.length > suffix.length && host.endsWith(suffix)
		);
	}
	if (pattern.startsWith("email:*@")) {
		const mailbox = destination.slice("email:".length);
		const at = mailbox.lastIndexOf("@");
		return (
			destination.startsWith("email:") &&
			at > 0 &&
			mailbox.slice(at + 1).toLowerCase() === pattern.slice("email:*@".length).toLowerCase()
		);
	}
	return false;
}

export type CompiledDestinationMatcher = (destination: string) => boolean;

export function compileDestinationMatcher(pattern: string): CompiledDestinationMatcher {
	const wildcard = pattern.indexOf("*");
	if (wildcard === -1) {
		if (pattern.startsWith("email:") || pattern.startsWith("domain:")) {
			const lower = pattern.toLowerCase();
			return (destination: string) => destination.toLowerCase() === lower;
		}
		return (destination: string) => destination === pattern;
	}
	if (pattern.startsWith("path:/") && pattern.endsWith("/**") && wildcard === pattern.length - 2) {
		const root = pattern.slice(0, -3);
		const prefix = `${root}/`;
		return (destination: string) => destination === root || destination.startsWith(prefix);
	}
	if (pattern.indexOf("*", wildcard + 1) !== -1) {
		return () => false;
	}
	if (pattern.startsWith("repo:") && pattern.endsWith("/*") && wildcard === pattern.length - 1) {
		const prefix = pattern.slice(0, -1);
		const prefixLen = prefix.length;
		return (destination: string) =>
			destination.startsWith(prefix) &&
			destination.length > prefixLen &&
			destination.indexOf("/", prefixLen) === -1;
	}
	if (pattern.startsWith("domain:*.")) {
		const suffix = pattern.slice("domain:*".length).toLowerCase();
		const suffixLen = suffix.length;
		return (destination: string) => {
			if (!destination.startsWith("domain:")) return false;
			const host = destination.slice("domain:".length).toLowerCase();
			return host.length > suffixLen && host.endsWith(suffix);
		};
	}
	if (pattern.startsWith("email:*@")) {
		const domain = pattern.slice("email:*@".length).toLowerCase();
		return (destination: string) => {
			if (!destination.startsWith("email:")) return false;
			const mailbox = destination.slice("email:".length);
			const at = mailbox.lastIndexOf("@");
			return at > 0 && mailbox.slice(at + 1).toLowerCase() === domain;
		};
	}
	return () => false;
}

export function matchesRuleShape(
	shape: RulePatternShape,
	tool: string,
	destination: string | undefined,
): boolean {
	return (
		(!shape.tools || shape.tools.includes(tool)) &&
		(!shape.destinations ||
			(destination !== undefined &&
				shape.destinations.some((pattern) => matchesDestination(pattern, destination))))
	);
}

export function validRuleDestinations(rule: PolicyRule): boolean {
	return [rule.match, ...(rule.except ?? [])].every((shape) =>
		(shape.destinations ?? []).every((pattern) => {
			if (!pattern.includes("*")) return pattern.length > 0;
			if (/^repo:github\.com\/[^/*\s]+\/\*$/u.test(pattern)) return true;
			if (/^domain:\*\.(?:[a-zA-Z0-9-]+\.)*[a-zA-Z0-9-]+$/u.test(pattern)) return true;
			if (/^email:\*@(?:[a-zA-Z0-9-]+\.)*[a-zA-Z0-9-]+$/u.test(pattern)) return true;
			return !pattern.includes("\0") && /^path:\/(?:[^*]*\/)?\*\*$/u.test(pattern);
		}),
	);
}

export interface RuleMembership {
	readonly thread: string;
	readonly project?: string;
	readonly role?: string;
}

export function scopeContains(
	outer: RuleScope,
	inner: RuleScope,
	membership?: RuleMembership,
): boolean {
	if (outer.kind === "account" || canonicalJson(outer) === canonicalJson(inner)) return true;
	if (outer.kind === "project" && inner.kind === "role") return outer.project === inner.project;
	return (
		inner.kind === "thread" &&
		membership?.thread === inner.thread &&
		inScope(outer, { ...membership, now: 0 })
	);
}

function coverageCases(before: PolicyRule, after: PolicyRule) {
	const shapes = [before.match, ...(before.except ?? []), after.match, ...(after.except ?? [])];
	const tools = new Set(shapes.flatMap((shape) => shape.tools ?? []));
	const patterns = new Set(shapes.flatMap((shape) => shape.destinations ?? []));
	const segments = new Set([...patterns].flatMap((pattern) => pattern.split(/[/:.@]/u)));
	let n = 0;
	while (segments.has(`other${n}`) || tools.has(`other${n}`)) n++;
	const other = `other${n}`;
	tools.add(other);
	const destinations = new Set<string | undefined>([undefined]);
	for (const pattern of patterns) {
		if (pattern.endsWith("/**")) destinations.add(pattern.slice(0, -3));
		destinations.add(pattern.replace(/\*+/u, other));
	}
	return { tools, destinations };
}

function coversRule(rule: PolicyRule, tool: string, destination: string | undefined): boolean {
	return (
		matchesRuleShape(rule.match, tool, destination) &&
		!rule.except?.some((shape) => matchesRuleShape(shape, tool, destination))
	);
}

export function ownerNeededForRuleChange(
	before: PolicyRule | undefined,
	after: PolicyRule | undefined,
	membership?: RuleMembership,
): boolean {
	if (!before) return false;
	if (!after) return true;
	if (before.match.classes?.length === 0) return false;
	const threshold = after.match.amountOver;
	const old = before.match.amountOver;
	const narrows =
		rulePriority[after.effect] < rulePriority[before.effect] ||
		!scopeContains(after.scope, before.scope, membership) ||
		(after.match.classes !== undefined &&
			(!before.match.classes ||
				before.match.classes.some((value) => !after.match.classes?.includes(value)))) ||
		(threshold !== undefined &&
			(!old || old.currency !== threshold.currency || threshold.minor > old.minor));
	const { tools, destinations } = coverageCases(before, after);
	for (const tool of tools) {
		for (const destination of destinations) {
			if (
				coversRule(before, tool, destination) &&
				(narrows || !coversRule(after, tool, destination))
			) {
				return true;
			}
		}
	}
	return false;
}

export function isPreauthorisationActive(record: Preauthorisation, scope: GuardScope): boolean {
	if (!Number.isFinite(scope.now)) return false;
	if (!inScope(record.scope, scope)) return false;
	if (record.expiresAt === undefined) return true;
	const expiresAtMs = Date.parse(record.expiresAt);
	return Number.isFinite(expiresAtMs) && expiresAtMs > scope.now;
}

export function matchingAction(
	records: readonly Preauthorisation[],
	scope: GuardScope,
	pattern: string,
	destination?: string,
): ActionPreauthorisation | undefined {
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (record?.kind !== "action" || !isPreauthorisationActive(record, scope)) continue;
		if (record.pattern === undefined || record.pattern === pattern) return record;
		const split = record.pattern.indexOf(" ");
		if (
			split > 0 &&
			destination &&
			record.pattern.slice(0, split) === pattern &&
			matchesDestination(record.pattern.slice(split + 1), destination as string)
		) {
			return record;
		}
	}
	return undefined;
}

export function matchingSend(
	records: readonly Preauthorisation[],
	scope: GuardScope,
	channel: string,
	destination: string,
): SendPreauthorisation | undefined {
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (
			record?.kind !== "send" ||
			!isPreauthorisationActive(record, scope) ||
			(record.channel !== undefined && record.channel !== channel)
		) {
			continue;
		}
		if (
			record.recipients === undefined ||
			record.recipients.some((pattern) => matchesDestination(pattern, destination))
		) {
			return record;
		}
	}
	return undefined;
}

export function matchingSpend(
	records: readonly Preauthorisation[],
	scope: GuardScope,
	merchant: string | undefined,
	amount: ActionDescriptor["amount"],
	used?: (record: SpendPreauthorisation) => number,
): SpendPreauthorisation | undefined {
	if (!amount?.known || !Number.isSafeInteger(amount.minor)) return undefined;
	const cost = Math.abs(amount.minor);
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (record?.kind !== "spend" || !isPreauthorisationActive(record, scope)) continue;
		if (!record.merchants?.length && !record.perAction && !record.total) continue;
		if (
			record.merchants &&
			(!merchant || !record.merchants.some((pattern) => matchesDestination(pattern, merchant)))
		) {
			continue;
		}
		if (
			record.perAction &&
			(record.perAction.currency !== amount.currency || cost > record.perAction.minor)
		) {
			continue;
		}
		if (record.total) {
			if (record.total.currency !== amount.currency || used === undefined) continue;
			const committed = used(record);
			if (
				!Number.isSafeInteger(committed) ||
				committed < 0 ||
				cost > record.total.minor - committed
			) {
				continue;
			}
		}
		return record;
	}
	return undefined;
}

export function organisationLimitLines(limits: OrganisationLimits | undefined): readonly string[] {
	const lines: string[] = [];
	if (limits?.headcount !== undefined) {
		lines.push(`Ask owner above ${limits.headcount} staff seats.`);
	}
	if (limits?.hiring === "ask") {
		lines.push("Ask owner before hiring.");
	}
	if (limits?.setupPlanReviewMinutes !== undefined) {
		lines.push(`Allow ${limits.setupPlanReviewMinutes}m owner review before applying setup plan.`);
	}
	if (limits?.projectCreation === "ask") {
		lines.push("Ask owner before creating a project.");
	}
	return lines;
}

export function policyFragment(
	rules: readonly PolicyRule[],
	preauths: readonly { readonly statement: string }[],
	organisationLimits: readonly string[],
): string {
	return [
		POLICY_FRAGMENT_HEADER,
		...rules.map((rule) => `${rule.effect}: ${rule.statement}`),
		...preauths.map((item) => `Pre-authorised: ${item.statement}`),
		...organisationLimits,
	].join("\n");
}

function generateBoundaryHex(): string {
	return hexEncode(randomBytes(8));
}

export function stampOrigin(
	attribution: Attribution,
	content: unknown,
	nowMs: number,
	boundary?: string,
): PolicyOrigin {
	if (boundary !== undefined && !SOURCE_BOUNDARY_RE.test(boundary)) {
		throw new PolicyError({
			code: "invalid_boundary",
			message: "Invalid stored source boundary",
		});
	}
	const { class: source, ...facts } = attribution;
	const receivedAt = new Date(nowMs).toISOString();
	const digest = sha256Hex(canonicalBytes(content));
	const base = {
		...facts,
		receivedAt,
		digest,
	};
	if (source === "event" || source === "web") {
		return {
			...base,
			class: source,
			boundary: boundary ?? generateBoundaryHex(),
		};
	}
	return {
		...base,
		class: source,
	};
}
