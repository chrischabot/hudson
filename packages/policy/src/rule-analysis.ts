import { canonicalJson } from "@hudson/protocol/canonical";
import { compileDestinationMatcher, type GuardScope, inScope } from "./rules.ts";
import { compilePolicySnapshot, evaluatePreflightFast, type PolicySnapshot } from "./snapshot.ts";
import {
	ACTION_CLASSES,
	type ActionAmount,
	type ActionClass,
	type ActionDescriptor,
	defaultGuardSettings,
	type PolicyAgentIdentity,
	type PolicyRule,
	type PolicySnapshotData,
	type PolicyVerdict,
	type Preauthorisation,
	type RuleScope,
	type ToolFacts,
} from "./types.ts";

export interface RuleProbe {
	readonly tool: string;
	readonly descriptor: ActionDescriptor | undefined;
	readonly facts?: ToolFacts;
	readonly scope: GuardScope;
}

interface ReachableRule {
	readonly rule: PolicyRule;
	readonly witness: RuleProbe;
}

interface ShadowedRule {
	readonly rule: PolicyRule;
	readonly by: readonly PolicyRule[];
}

interface RuleOverride {
	readonly rule: PolicyRule;
	readonly probe: RuleProbe;
	readonly preauths: readonly Preauthorisation[];
	readonly expected: PolicyVerdict;
	readonly actual: PolicyVerdict;
}

interface OwnerRuleAnalysis {
	readonly candidates: number;
	readonly probes: number;
	readonly evaluations: number;
	readonly reachable: readonly ReachableRule[];
	readonly shadowed: readonly ShadowedRule[];
	readonly overrides: readonly RuleOverride[];
}

interface OwnerRuleAnalysisInput {
	readonly rules: readonly PolicyRule[];
	readonly preauths: readonly Preauthorisation[];
	readonly agent?: PolicyAgentIdentity;
}

interface RuleProbeSpace {
	readonly fresh: string;
	readonly tools: readonly string[];
	readonly destinations: readonly (string | undefined)[];
	readonly amounts: readonly (ActionAmount | undefined)[];
	readonly scopes: readonly GuardScope[];
	readonly times: readonly number[];
	readonly channels: readonly string[];
	readonly classes: readonly ActionClass[];
	readonly candidates: number;
}

const PROBE_CURRENCY = "XTS";
const PATTERN_CLASSES: ReadonlySet<ActionClass> = new Set(["C2", "D", "E"]);

function distinctBy<T>(items: readonly T[], key: (item: T) => string): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const item of items) {
		const id = key(item);
		if (seen.has(id)) continue;
		seen.add(id);
		out.push(item);
	}
	return out;
}

function scopeStrings(scope: RuleScope): string[] {
	switch (scope.kind) {
		case "account":
			return [];
		case "thread":
			return [scope.thread];
		case "project":
			return [scope.project];
		case "role":
			return [scope.project, scope.role];
	}
}

function preauthDestinations(record: Preauthorisation): readonly string[] {
	if (record.kind === "send") return record.recipients ?? [];
	if (record.kind === "spend") return record.merchants ?? [];
	if (record.pattern === undefined) return [];
	const split = record.pattern.indexOf(" ");
	return split > 0 ? [record.pattern.slice(split + 1)] : [];
}

function freshToken(texts: readonly string[]): string {
	const joined = texts.join("\n").toLowerCase();
	let n = 0;
	while (joined.includes(`zq${n}`)) n++;
	return `zq${n}`;
}

function destinationProbes(
	patterns: readonly string[],
	fresh: string,
): readonly (string | undefined)[] {
	const out = new Set<string | undefined>([undefined, "", fresh]);
	for (const pattern of patterns) {
		out.add(pattern);
		out.add(pattern.toUpperCase());
		out.add(pattern.toLowerCase());
		const colon = pattern.indexOf(":");
		if (colon > 0) {
			out.add(`${pattern.slice(0, colon + 1)}${pattern.slice(colon + 1).toUpperCase()}`);
			out.add(`${pattern.slice(0, colon + 1)}${fresh}`);
		}
		if (pattern.startsWith("path:/") && pattern.endsWith("/**")) {
			const root = pattern.slice(0, -3);
			out.add(root);
			out.add(`${root}/`);
			out.add(`${root}${fresh}`);
			out.add(`${root}/${fresh}`);
			out.add(`${root}/${fresh}/${fresh}`);
		} else if (pattern.startsWith("repo:") && pattern.endsWith("/*")) {
			const prefix = pattern.slice(0, -1);
			out.add(prefix);
			out.add(prefix.slice(0, -1));
			out.add(`${prefix}${fresh}`);
			out.add(`${prefix}${fresh}/${fresh}`);
		} else if (pattern.startsWith("domain:*.")) {
			const suffix = pattern.slice("domain:*".length);
			out.add(`domain:${suffix.slice(1)}`);
			out.add(`domain:${fresh}${suffix}`);
			out.add(`domain:${fresh}.${fresh}${suffix}`);
			out.add(`domain:${fresh}${suffix.toUpperCase()}`);
			out.add(`DOMAIN:${fresh}${suffix}`);
			out.add(`domain:${fresh}${suffix.slice(1)}`);
		} else if (pattern.startsWith("email:*@")) {
			const domain = pattern.slice("email:*@".length);
			out.add(`email:${fresh}@${domain}`);
			out.add(`email:${fresh}@${domain.toUpperCase()}`);
			out.add(`EMAIL:${fresh}@${domain}`);
			out.add(`email:@${domain}`);
			out.add(`email:${fresh}@${fresh}@${domain}`);
			out.add(`email:${fresh}@${fresh}.${domain}`);
		} else if (pattern.includes("*")) {
			out.add(pattern.replaceAll("*", fresh));
		} else {
			out.add(`${pattern}/${fresh}`);
		}
	}
	return [...out];
}

function amountProbes(
	rules: readonly PolicyRule[],
	preauths: readonly Preauthorisation[],
): readonly (ActionAmount | undefined)[] {
	const bounds = new Map<string, Set<number>>();
	const note = (currency: string, minor: number) => {
		const set = bounds.get(currency) ?? new Set<number>([0]);
		set.add(minor);
		bounds.set(currency, set);
	};
	for (const rule of rules) {
		if (rule.match.amountOver) note(rule.match.amountOver.currency, rule.match.amountOver.minor);
	}
	for (const record of preauths) {
		if (record.kind !== "spend") continue;
		if (record.perAction) note(record.perAction.currency, record.perAction.minor);
		if (record.total) note(record.total.currency, record.total.minor);
	}
	if (bounds.size === 0) note(PROBE_CURRENCY, 0);
	const out: (ActionAmount | undefined)[] = [undefined];
	for (const [currency, values] of bounds) {
		out.push({ minor: 1, currency, known: false });
		const minors = new Set<number>();
		for (const value of values) {
			minors.add(value);
			minors.add(value + 1);
			minors.add(-(value + 1));
		}
		for (const minor of [...minors].sort((a, b) => a - b)) {
			out.push({ minor, currency, known: true });
		}
	}
	const other = bounds.has(PROBE_CURRENCY) ? "XXX" : PROBE_CURRENCY;
	out.push({ minor: Number.MAX_SAFE_INTEGER, currency: other, known: true });
	return out;
}

function ownerRuleProbeSpace(input: OwnerRuleAnalysisInput): RuleProbeSpace {
	const { rules, preauths } = input;
	const shapes = rules.flatMap((rule) => [rule.match, ...(rule.except ?? [])]);
	const patterns = [
		...shapes.flatMap((shape) => shape.destinations ?? []),
		...preauths.flatMap(preauthDestinations),
	];
	const scopes = [...rules.map((rule) => rule.scope), ...preauths.map((record) => record.scope)];
	const channels = preauths.flatMap((record) =>
		record.kind === "send" && record.channel !== undefined ? [record.channel] : [],
	);
	const toolNames = shapes.flatMap((shape) => shape.tools ?? []);
	const fresh = freshToken([
		...toolNames,
		...patterns,
		...channels,
		...scopes.flatMap(scopeStrings),
		...preauths.flatMap((record) =>
			record.kind === "action" && record.pattern !== undefined ? [record.pattern] : [],
		),
	]);

	const threads = new Set<string>([`thr_${fresh}`]);
	const projects = new Set<string | undefined>([undefined, `proj_${fresh}`]);
	const roles = new Set<string | undefined>([undefined, fresh]);
	if (input.agent?.thread !== undefined) threads.add(input.agent.thread);
	if (input.agent?.project !== undefined) projects.add(input.agent.project);
	if (input.agent?.role !== undefined) roles.add(input.agent.role);
	for (const scope of scopes) {
		if (scope.kind === "thread") threads.add(scope.thread);
		if (scope.kind === "project" || scope.kind === "role") projects.add(scope.project);
		if (scope.kind === "role") roles.add(scope.role);
	}

	const expiries = new Set<number>();
	for (const record of preauths) {
		if (record.expiresAt === undefined) continue;
		const at = Date.parse(record.expiresAt);
		if (Number.isFinite(at)) expiries.add(at);
	}
	const earliest = expiries.size > 0 ? Math.min(...expiries) : Date.UTC(2026, 0, 1);
	const times = new Set<number>([earliest - 1]);
	for (const at of expiries) {
		times.add(at - 1);
		times.add(at);
	}

	const guardScopes: GuardScope[] = [];
	const now = earliest - 1;
	for (const thread of threads) {
		for (const project of projects) {
			for (const role of project === undefined ? [undefined] : roles) {
				guardScopes.push({
					thread,
					...(project !== undefined ? { project } : {}),
					...(role !== undefined ? { role } : {}),
					now,
				});
			}
		}
	}

	const destinationMatchers = [...new Set(patterns)].map(compileDestinationMatcher);
	const destinationCandidates = destinationProbes([...new Set(patterns)], fresh);
	const destinations = distinctBy(destinationCandidates, (destination) =>
		destination === undefined
			? "u"
			: destinationMatchers.map((matches) => (matches(destination) ? 1 : 0)).join(""),
	);

	const thresholds = rules.flatMap((rule) =>
		rule.match.amountOver ? [rule.match.amountOver] : [],
	);
	const spendBounds = preauths.flatMap((record) =>
		record.kind === "spend"
			? [...(record.perAction ? [record.perAction] : []), ...(record.total ? [record.total] : [])]
			: [],
	);
	const amountCandidates = amountProbes(rules, preauths);
	const amounts = distinctBy(amountCandidates, (amount) =>
		amount === undefined
			? "u"
			: JSON.stringify([
					amount.known,
					amount.minor === 0,
					Number.isSafeInteger(amount.minor),
					[...new Set([...thresholds, ...spendBounds].map((bound) => bound.currency))].map(
						(currency) => amount.currency === currency,
					),
					thresholds.map(
						(bound) => amount.currency === bound.currency && amount.minor > bound.minor,
					),
					spendBounds.map(
						(bound) => amount.currency === bound.currency && Math.abs(amount.minor) > bound.minor,
					),
				]),
	);

	const distinctScopes = distinctBy(scopes, (scope) => JSON.stringify(scope));
	const scopeCandidates = guardScopes;
	const reducedScopes = distinctBy(scopeCandidates, (scope) =>
		distinctScopes.map((ruleScope) => (inScope(ruleScope, scope) ? 1 : 0)).join(""),
	);

	const toolShapes = shapes.filter((shape) => shape.tools !== undefined);
	const toolCandidates = [...new Set([...toolNames, fresh])];
	const tools = distinctBy(toolCandidates, (tool) =>
		toolShapes.map((shape) => (shape.tools?.includes(tool) ? 1 : 0)).join(""),
	);

	const classRules = rules.filter((rule) => rule.match.classes !== undefined);
	const classes = distinctBy(
		ACTION_CLASSES,
		(actionClass) =>
			`${PATTERN_CLASSES.has(actionClass) ? actionClass : "-"}${classRules
				.map((rule) => (rule.match.classes?.includes(actionClass) ? 1 : 0))
				.join("")}`,
	);

	return {
		fresh,
		tools,
		destinations,
		amounts,
		scopes: reducedScopes,
		times: [...times].sort((a, b) => a - b),
		channels: [...new Set([...channels, "unknown", fresh])],
		classes,
		candidates:
			toolCandidates.length *
			scopeCandidates.length *
			(1 + ACTION_CLASSES.length * destinationCandidates.length * amountCandidates.length),
	};
}

function baseDescriptor(
	actionClass: ActionClass,
	destination: string | undefined,
	amount: ActionAmount | undefined,
): ActionDescriptor {
	return {
		class: actionClass,
		audience: "self",
		reversible: "yes",
		principal: "agent_identity",
		route: null,
		...(destination !== undefined ? { destination } : {}),
		...(amount !== undefined ? { amount } : {}),
	};
}

function* ruleProbes(space: RuleProbeSpace): Generator<RuleProbe> {
	for (const scope of space.scopes) {
		for (const tool of space.tools) {
			yield { tool, descriptor: undefined, scope };
			for (const actionClass of space.classes) {
				for (const destination of space.destinations) {
					for (const amount of space.amounts) {
						yield { tool, descriptor: baseDescriptor(actionClass, destination, amount), scope };
					}
				}
			}
		}
	}
}

function patternVariants(probe: RuleProbe, space: RuleProbeSpace): readonly RuleProbe[] {
	const descriptor = probe.descriptor;
	const out: RuleProbe[] = [probe, { ...probe, facts: { productionWrite: true } }];
	if (descriptor === undefined) return out;
	out.push(
		{ ...probe, descriptor: { ...descriptor, productionWrite: true } },
		{ ...probe, descriptor: { ...descriptor, count: 25 } },
		{ ...probe, descriptor: { ...descriptor, route: "browser" }, facts: { page: "checkout" } },
		{ ...probe, descriptor: { ...descriptor, route: "browser" }, facts: { page: "compose" } },
	);
	if (descriptor.class === "E") {
		out.push({ ...probe, descriptor: { ...descriptor, reversible: "no" } });
	}
	if (descriptor.class === "C2") {
		out.push({ ...probe, descriptor: { ...descriptor, audience: "public", principal: "owner" } });
		for (const channel of space.channels) {
			for (const channelKind of ["email", "messenger", "public"] as const) {
				out.push({
					...probe,
					descriptor: {
						...descriptor,
						audience: "named",
						channelKind,
						...(descriptor.destination !== undefined
							? {
									contact: {
										platform: channel,
										recipient: descriptor.destination,
										known: false,
										evidence: "none" as const,
									},
								}
							: {}),
					},
				});
			}
		}
	}
	return out;
}

function snapshotFor(
	rules: readonly PolicyRule[],
	preauths: readonly Preauthorisation[],
	agent: PolicyAgentIdentity,
): PolicySnapshot {
	const data: PolicySnapshotData = {
		rev: 1,
		agent,
		rules,
		preauths,
		guard: { ...defaultGuardSettings(["en"]), localGroups: true },
		access: {
			setting: { level: "workspace" },
			selfChange: "fixed",
			absent: [],
			source: "default",
			entireHost: false,
			enforcement: "managed",
		},
		sandbox: null,
		attached: true,
	};
	return compilePolicySnapshot(data);
}

function evaluateProbe(snapshot: PolicySnapshot, probe: RuleProbe, now: number) {
	return evaluatePreflightFast(snapshot, {
		tool: probe.tool,
		...(probe.descriptor !== undefined ? { descriptor: probe.descriptor } : {}),
		...(probe.facts !== undefined ? { facts: probe.facts } : {}),
		scope: { ...probe.scope, now },
		payment: { used: () => 0 },
	});
}

function isOwnerStop(verdict: PolicyVerdict): boolean {
	return (
		(verdict.kind === "deny" && verdict.code === "owner_rule") ||
		(verdict.kind === "ask" && verdict.reason === "owner_rule")
	);
}

export function analyseOwnerRules(input: OwnerRuleAnalysisInput): OwnerRuleAnalysis {
	const agent: PolicyAgentIdentity = input.agent ?? { id: "rule_analysis", kind: "thread" };
	const space = ownerRuleProbeSpace(input);
	const rulesOnly = snapshotFor(input.rules, [], agent);
	const preauthSets: (readonly Preauthorisation[])[] =
		input.preauths.length === 0
			? []
			: [input.preauths, ...(input.preauths.length > 1 ? input.preauths.map((one) => [one]) : [])];
	const granted = preauthSets.map((set) => ({
		set,
		snapshot: snapshotFor(input.rules, set, agent),
	}));
	const now = space.times[0] ?? 0;

	const witnesses = new Map<number, RuleProbe>();
	const winners: (number | undefined)[] = [];
	const probes: RuleProbe[] = [];
	const overrides: RuleOverride[] = [];
	let evaluations = 0;

	for (const probe of ruleProbes(space)) {
		const result = evaluateProbe(rulesOnly, probe, now);
		evaluations++;
		const index = result.rule === undefined ? -1 : rulesOnly.rules.indexOf(result.rule);
		probes.push(probe);
		winners.push(index >= 0 ? index : undefined);
		if (index >= 0 && !witnesses.has(index)) witnesses.set(index, probe);
		if (granted.length === 0 || !isOwnerStop(result.verdict)) continue;
		for (const variant of patternVariants(probe, space)) {
			for (const time of space.times) {
				const expected = evaluateProbe(rulesOnly, variant, time);
				evaluations++;
				if (!isOwnerStop(expected.verdict)) continue;
				const expectedJson = canonicalJson(expected.verdict);
				for (const { set, snapshot } of granted) {
					const actual = evaluateProbe(snapshot, variant, time);
					evaluations++;
					if (canonicalJson(actual.verdict) !== expectedJson) {
						overrides.push({
							rule: input.rules[index] as PolicyRule,
							probe: { ...variant, scope: { ...variant.scope, now: time } },
							preauths: set,
							expected: expected.verdict,
							actual: actual.verdict,
						});
					}
				}
			}
		}
	}

	const reachable: ReachableRule[] = [];
	const shadowed: ShadowedRule[] = [];
	input.rules.forEach((rule, index) => {
		const witness = witnesses.get(index);
		if (witness !== undefined) {
			reachable.push({ rule, witness });
			return;
		}
		const alone = snapshotFor([rule], [], agent);
		const by = new Set<number>();
		probes.forEach((probe, at) => {
			const result = evaluateProbe(alone, probe, now);
			evaluations++;
			const winner = winners[at];
			if (result.rule !== undefined && winner !== undefined) by.add(winner);
		});
		shadowed.push({
			rule,
			by: [...by].sort((a, b) => a - b).map((at) => input.rules[at] as PolicyRule),
		});
	});

	return {
		candidates: space.candidates,
		probes: probes.length,
		evaluations,
		reachable,
		shadowed,
		overrides,
	};
}
