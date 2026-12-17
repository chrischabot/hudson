import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import {
	classifyActionSync,
	compileLexiconMatcher,
	computeActionDigest,
	type DeclaredEffect,
	guardMatch,
	inspectShell,
	type PaymentDecisionOptions,
	paymentDecisionKind,
} from "./classify.ts";
import {
	type CompiledDestinationMatcher,
	compileDestinationMatcher,
	type GuardScope,
	inScope,
	organisationLimitLines,
	policyFragment,
	rulePriority,
} from "./rules.ts";
import {
	type AccountHaltState,
	type ActionClass,
	type ActionDescriptor,
	type ActionPreauthorisation,
	type ActionSource,
	type CheckpointTarget,
	type ClassifiedAction,
	type CompiledProfile,
	type EffectContext,
	type GuardPattern,
	type MessageFacts,
	type MoneyAmount,
	type OrganisationLimits,
	type PolicyAgentIdentity,
	PolicyError,
	type PolicyRule,
	type PolicySnapshotAccess,
	type PolicySnapshotData,
	type PolicySnapshotGuard,
	type PolicyVerdict,
	type Preauthorisation,
	type PreflightResult,
	type Preview,
	type SendPreauthorisation,
	type ShellEnvironment,
	type ShellInspection,
	type SpendPreauthorisation,
	type ToolFacts,
	type ToolPolicy,
} from "./types.ts";

interface CompiledExceptShape {
	readonly tools: ReadonlySet<string> | null;
	readonly destMatchers: readonly CompiledDestinationMatcher[] | null;
}

interface CompiledRule {
	readonly rule: PolicyRule;
	readonly priority: number;
	readonly classes: ReadonlySet<ActionClass> | null;
	readonly amountOver: MoneyAmount | null;
	readonly destMatchers: readonly CompiledDestinationMatcher[] | null;
	readonly excepts: readonly CompiledExceptShape[] | null;
}

interface CompiledSendPreauth {
	readonly record: SendPreauthorisation;
	readonly hasExpiry: boolean;
	readonly expiresAtMs: number;
	readonly recipientMatchers: readonly CompiledDestinationMatcher[] | null;
}

interface CompiledSpendPreauth {
	readonly record: SpendPreauthorisation;
	readonly hasExpiry: boolean;
	readonly expiresAtMs: number;
	readonly merchantMatchers: readonly CompiledDestinationMatcher[] | null;
}

interface CompiledActionPreauth {
	readonly record: ActionPreauthorisation;
	readonly hasExpiry: boolean;
	readonly expiresAtMs: number;
	readonly exactPattern: string | null;
	readonly destMatcher: CompiledDestinationMatcher | null;
}

export interface PolicySnapshot {
	readonly rev: number;
	readonly agent: PolicyAgentIdentity;
	readonly access: PolicySnapshotAccess;
	readonly sandbox: CompiledProfile | null;
	readonly attached: boolean;
	readonly organisationLimits?: OrganisationLimits;
	readonly accountHalt?: AccountHaltState;
	readonly guard: PolicySnapshotGuard;
	readonly rules: readonly PolicyRule[];
	readonly preauths: readonly Preauthorisation[];
	readonly hasRules: boolean;
	readonly hasPreauths: boolean;
	readonly policyFragmentText: string;
	readonly ownerAddresses: ReadonlySet<string>;
	readonly allowedDomains: ReadonlySet<string>;
	readonly deniedDomains: ReadonlySet<string>;
	readonly lexiconMatcher: (body: string) => boolean;
	readonly rulesByTool: ReadonlyMap<string, readonly CompiledRule[]>;
	readonly wildcardRules: readonly CompiledRule[];
	readonly sendByChannel: ReadonlyMap<string, readonly CompiledSendPreauth[]>;
	readonly wildcardSendPreauths: readonly CompiledSendPreauth[];
	readonly spendPreauths: readonly CompiledSpendPreauth[];
	readonly actionByPattern: ReadonlyMap<string, readonly CompiledActionPreauth[]>;
	readonly wildcardActionPreauths: readonly CompiledActionPreauth[];
}

const EMPTY_PATTERNS: readonly GuardPattern[] = Object.freeze([]);
const EMPTY_CHECKPOINT_TARGETS: readonly CheckpointTarget[] = Object.freeze([]);
const EMPTY_TOOL_FACTS: ToolFacts = Object.freeze({});
const EMPTY_PREAUTH_IDS: readonly Preauthorisation["id"][] = Object.freeze([]);

const ALLOW_UNFLAGGED_VERDICT: PolicyVerdict = Object.freeze({
	kind: "allow",
	reason: "unflagged",
});

const ALLOW_INTERNAL_VERDICT: PolicyVerdict = Object.freeze({
	kind: "allow",
	reason: "internal",
});

const ALLOW_ZERO_PAYMENT_VERDICT: PolicyVerdict = Object.freeze({
	kind: "allow",
	reason: "zero_payment",
});

const INTERNAL_CLASSIFIED: ClassifiedAction = Object.freeze({ kind: "internal" });
const UNCLASSIFIED_ACTION: ClassifiedAction = Object.freeze({ kind: "unclassified" });

function parseExpiry(expiresAt: string | undefined): {
	readonly hasExpiry: boolean;
	readonly expiresAtMs: number;
} {
	if (expiresAt === undefined) return { hasExpiry: false, expiresAtMs: Number.POSITIVE_INFINITY };
	const parsed = Date.parse(expiresAt);
	return { hasExpiry: true, expiresAtMs: Number.isFinite(parsed) ? parsed : Number.NaN };
}

function isCompiledGrantActive(
	hasExpiry: boolean,
	expiresAtMs: number,
	now: number,
	nowExplicit: boolean,
): boolean {
	if (!Number.isFinite(now)) {
		if (nowExplicit) return false;
		return !hasExpiry;
	}
	if (!hasExpiry) return true;
	return Number.isFinite(expiresAtMs) && expiresAtMs > now;
}

function deepFreezeClone<T>(value: T): T {
	const cloned = structuredClone(value);
	const seen = new WeakSet<object>();
	const freeze = (node: unknown): void => {
		if (typeof node !== "object" || node === null) return;
		if (seen.has(node)) return;
		seen.add(node);
		Object.freeze(node);
		if (Array.isArray(node)) {
			for (let i = 0; i < node.length; i++) freeze(node[i]);
		} else {
			for (const val of Object.values(node)) freeze(val);
		}
	};
	freeze(cloned);
	return cloned;
}

function compileRuleEntry(rule: PolicyRule): CompiledRule {
	const match = rule.match;
	const classes = match.classes ? new Set<ActionClass>(match.classes) : null;
	const destMatchers = match.destinations
		? match.destinations.map(compileDestinationMatcher)
		: null;
	const excepts =
		rule.except && rule.except.length > 0
			? rule.except.map((shape) => ({
					tools: shape.tools ? new Set<string>(shape.tools) : null,
					destMatchers: shape.destinations
						? shape.destinations.map(compileDestinationMatcher)
						: null,
				}))
			: null;
	return {
		rule,
		priority: rulePriority[rule.effect],
		classes,
		amountOver: match.amountOver ?? null,
		destMatchers,
		excepts,
	};
}

function isPolicySnapshot(value: PolicySnapshotData | PolicySnapshot): value is PolicySnapshot {
	return "rulesByTool" in value && "lexiconMatcher" in value;
}

export function compilePolicySnapshot(input: PolicySnapshotData | PolicySnapshot): PolicySnapshot {
	if (isPolicySnapshot(input)) return input;

	const data = deepFreezeClone(input);

	const compiledRules = data.rules.map(compileRuleEntry);
	const allToolNames = new Set<string>();
	const wildcardRules: CompiledRule[] = [];
	for (const entry of compiledRules) {
		const tools = entry.rule.match.tools;
		if (!tools) {
			wildcardRules.push(entry);
		} else {
			for (const tool of tools) allToolNames.add(tool);
		}
	}

	const rulesByTool = new Map<string, readonly CompiledRule[]>();
	for (const tool of allToolNames) {
		const list: CompiledRule[] = [];
		for (const entry of compiledRules) {
			const tools = entry.rule.match.tools;
			if (!tools || tools.includes(tool)) {
				list.push(entry);
			}
		}
		rulesByTool.set(tool, list);
	}

	const sendChannels = new Set<string>();
	const compiledSends: CompiledSendPreauth[] = [];
	const spendPreauths: CompiledSpendPreauth[] = [];
	const actionPatterns = new Set<string>();
	const compiledActions: CompiledActionPreauth[] = [];

	for (const record of data.preauths) {
		const { hasExpiry, expiresAtMs } = parseExpiry(record.expiresAt);
		if (record.kind === "send") {
			if (record.channel !== undefined) sendChannels.add(record.channel);
			compiledSends.push({
				record,
				hasExpiry,
				expiresAtMs,
				recipientMatchers: record.recipients
					? record.recipients.map(compileDestinationMatcher)
					: null,
			});
		} else if (record.kind === "spend") {
			if (!record.merchants?.length && !record.perAction && !record.total) continue;
			spendPreauths.push({
				record,
				hasExpiry,
				expiresAtMs,
				merchantMatchers: record.merchants ? record.merchants.map(compileDestinationMatcher) : null,
			});
		} else {
			let exactPattern: string | null = null;
			let destMatcher: CompiledDestinationMatcher | null = null;
			if (record.pattern !== undefined) {
				const split = record.pattern.indexOf(" ");
				if (split > 0) {
					exactPattern = record.pattern.slice(0, split);
					destMatcher = compileDestinationMatcher(record.pattern.slice(split + 1));
				} else {
					exactPattern = record.pattern;
				}
				actionPatterns.add(exactPattern);
			}
			compiledActions.push({
				record,
				hasExpiry,
				expiresAtMs,
				exactPattern,
				destMatcher,
			});
		}
	}

	const wildcardSendPreauths = compiledSends.filter((item) => item.record.channel === undefined);
	const sendByChannel = new Map<string, readonly CompiledSendPreauth[]>();
	for (const channel of sendChannels) {
		sendByChannel.set(
			channel,
			compiledSends.filter(
				(item) => item.record.channel === undefined || item.record.channel === channel,
			),
		);
	}

	const wildcardActionPreauths = compiledActions.filter((item) => item.exactPattern === null);
	const actionByPattern = new Map<string, readonly CompiledActionPreauth[]>();
	for (const pattern of actionPatterns) {
		actionByPattern.set(
			pattern,
			compiledActions.filter((item) => item.exactPattern === null || item.exactPattern === pattern),
		);
	}

	const ownerAddresses = new Set<string>();
	for (const address of data.guard.ownerAddresses) {
		ownerAddresses.add(address.toLowerCase());
	}

	const allowedDomains = new Set<string>();
	const deniedDomains = new Set<string>();
	for (const domain of data.access.setting.add?.domains ?? []) {
		allowedDomains.add(domain.toLowerCase());
	}
	if (data.sandbox && "network" in data.sandbox && data.sandbox.network) {
		const net = data.sandbox.network as {
			readonly allowedDomains?: readonly string[];
			readonly deniedDomains?: readonly string[];
		};
		for (const domain of net.allowedDomains ?? []) allowedDomains.add(domain.toLowerCase());
		for (const domain of net.deniedDomains ?? []) deniedDomains.add(domain.toLowerCase());
	}

	const orgLines = organisationLimitLines(data.organisationLimits);
	const policyFragmentText = policyFragment(data.rules, data.preauths, orgLines);

	return Object.freeze({
		rev: data.rev,
		agent: data.agent,
		access: data.access,
		sandbox: data.sandbox,
		attached: data.attached,
		...(data.organisationLimits !== undefined
			? { organisationLimits: data.organisationLimits }
			: {}),
		...(data.accountHalt !== undefined ? { accountHalt: data.accountHalt } : {}),
		guard: data.guard,
		rules: data.rules,
		preauths: data.preauths,
		hasRules: compiledRules.length > 0,
		hasPreauths: data.preauths.length > 0,
		policyFragmentText,
		ownerAddresses,
		allowedDomains,
		deniedDomains,
		lexiconMatcher: compileLexiconMatcher(data.guard.lexicon),
		rulesByTool,
		wildcardRules,
		sendByChannel,
		wildcardSendPreauths,
		spendPreauths,
		actionByPattern,
		wildcardActionPreauths,
	});
}

function matchesAnyDestination(
	matchers: readonly CompiledDestinationMatcher[],
	destination: string,
): boolean {
	for (let i = 0; i < matchers.length; i++) {
		if (matchers[i]?.(destination)) return true;
	}
	return false;
}

function matchCompiledRule(
	snapshot: PolicySnapshot,
	tool: string,
	descriptor: ActionDescriptor | undefined,
	scope: GuardScope,
): PolicyRule | undefined {
	const candidates = snapshot.rulesByTool.get(tool) ?? snapshot.wildcardRules;
	if (candidates.length === 0) return undefined;

	let strongest: PolicyRule | undefined;
	let strongestPriority = 0;
	const dest = descriptor?.destination;

	for (let i = 0; i < candidates.length; i++) {
		const entry = candidates[i];
		if (!entry) continue;
		if (strongestPriority >= entry.priority) continue;
		if (!inScope(entry.rule.scope, scope)) continue;
		if (entry.classes !== null && (!descriptor || !entry.classes.has(descriptor.class))) {
			continue;
		}
		if (entry.amountOver !== null) {
			const amt = descriptor?.amount;
			if (
				!amt?.known ||
				amt.currency !== entry.amountOver.currency ||
				amt.minor <= entry.amountOver.minor
			) {
				continue;
			}
		}
		if (entry.destMatchers !== null) {
			if (dest === undefined || !matchesAnyDestination(entry.destMatchers, dest)) continue;
		}
		if (entry.excepts !== null) {
			let excluded = false;
			for (let j = 0; j < entry.excepts.length; j++) {
				const ex = entry.excepts[j];
				if (!ex) continue;
				const toolHit = ex.tools === null || ex.tools.has(tool);
				const destHit =
					ex.destMatchers === null ||
					(dest !== undefined && matchesAnyDestination(ex.destMatchers, dest));
				if (toolHit && destHit) {
					excluded = true;
					break;
				}
			}
			if (excluded) continue;
		}
		// @guard:owner-rule-match
		strongest = entry.rule;
		strongestPriority = entry.priority;
		if (strongestPriority === 3) break;
	}
	return strongest;
}

function matchCompiledSend(
	snapshot: PolicySnapshot,
	scope: GuardScope,
	nowExplicit: boolean,
	channel: string,
	destination: string,
): SendPreauthorisation | undefined {
	const list = snapshot.sendByChannel.get(channel) ?? snapshot.wildcardSendPreauths;
	for (let i = 0; i < list.length; i++) {
		const item = list[i];
		if (!item) continue;
		if (!isCompiledGrantActive(item.hasExpiry, item.expiresAtMs, scope.now, nowExplicit)) continue;
		if (!inScope(item.record.scope, scope)) continue;
		if (
			item.recipientMatchers === null ||
			matchesAnyDestination(item.recipientMatchers, destination)
		) {
			return item.record;
		}
	}
	return undefined;
}

function matchCompiledSpend(
	snapshot: PolicySnapshot,
	scope: GuardScope,
	nowExplicit: boolean,
	merchant: string | undefined,
	amount: ActionDescriptor["amount"],
	used?: (record: SpendPreauthorisation) => number,
): SpendPreauthorisation | undefined {
	if (!amount?.known || !Number.isSafeInteger(amount.minor)) return undefined;
	const cost = Math.abs(amount.minor);
	const list = snapshot.spendPreauths;
	for (let i = 0; i < list.length; i++) {
		const item = list[i];
		if (!item) continue;
		if (!isCompiledGrantActive(item.hasExpiry, item.expiresAtMs, scope.now, nowExplicit)) continue;
		if (!inScope(item.record.scope, scope)) continue;
		if (
			item.merchantMatchers !== null &&
			(!merchant || !matchesAnyDestination(item.merchantMatchers, merchant))
		) {
			continue;
		}
		if (
			item.record.perAction !== undefined &&
			(item.record.perAction.currency !== amount.currency || cost > item.record.perAction.minor)
		) {
			continue;
		}
		if (item.record.total !== undefined) {
			if (item.record.total.currency !== amount.currency || used === undefined) continue;
			const committed = used(item.record);
			if (
				!Number.isSafeInteger(committed) ||
				committed < 0 ||
				cost > item.record.total.minor - committed
			) {
				continue;
			}
		}
		return item.record;
	}
	return undefined;
}

function matchCompiledAction(
	snapshot: PolicySnapshot,
	scope: GuardScope,
	nowExplicit: boolean,
	pattern: string,
	destination: string | undefined,
): ActionPreauthorisation | undefined {
	const list = snapshot.actionByPattern.get(pattern) ?? snapshot.wildcardActionPreauths;
	for (let i = 0; i < list.length; i++) {
		const item = list[i];
		if (!item) continue;
		if (!isCompiledGrantActive(item.hasExpiry, item.expiresAtMs, scope.now, nowExplicit)) continue;
		if (!inScope(item.record.scope, scope)) continue;
		if (item.destMatcher === null) return item.record;
		if (destination && item.destMatcher(destination as string)) return item.record;
	}
	return undefined;
}

export interface PreflightInput {
	readonly tool: string;
	readonly descriptor?: ActionDescriptor | "internal" | null;
	readonly classified?: ClassifiedAction;
	readonly source?: ActionSource;
	readonly effect?: DeclaredEffect<unknown>;
	readonly args?: unknown;
	readonly ctx?: EffectContext;
	readonly policy?: Pick<ToolPolicy, "normalise" | "preview">;
	readonly preview?: Preview;
	readonly facts?: ToolFacts;
	readonly shell?: {
		readonly source: string;
		readonly environment: ShellEnvironment;
	};
	readonly environment?: Pick<ShellEnvironment, "hudsonHome" | "home" | "cwd" | "realPaths"> & {
		readonly mounts?: readonly string[];
	};
	readonly message?: MessageFacts;
	readonly payment?: PaymentDecisionOptions;
	readonly scope?: GuardScope;
	readonly now?: number;
	readonly computeDigest?: boolean;
	readonly conversation?: string;
}

function resolveScope(
	snapshot: PolicySnapshot,
	input: PreflightInput,
): { readonly scope: GuardScope; readonly nowExplicit: boolean } {
	if (input.scope !== undefined) {
		return { scope: input.scope, nowExplicit: true };
	}
	const nowExplicit = input.now !== undefined;
	return {
		scope: {
			thread: input.ctx?.thread ?? snapshot.agent.thread ?? "",
			...(input.ctx?.project !== undefined
				? { project: input.ctx.project }
				: snapshot.agent.project !== undefined
					? { project: snapshot.agent.project }
					: {}),
			...(snapshot.agent.role !== undefined ? { role: snapshot.agent.role } : {}),
			now: nowExplicit ? (input.now as number) : Number.NaN,
		},
		nowExplicit,
	};
}

function buildMessageFacts(
	input: PreflightInput,
	descriptor: ActionDescriptor | undefined,
): MessageFacts {
	if (input.message !== undefined) {
		const count = Math.max(input.message.count ?? 0, descriptor?.count ?? 0);
		return count > (input.message.count ?? 0) ? { ...input.message, count } : input.message;
	}
	let preview = input.preview;
	if (preview === undefined && descriptor !== undefined && input.policy !== undefined) {
		try {
			preview = input.policy.preview(input.args, descriptor);
		} catch {
			preview = undefined;
		}
	}
	return {
		channel: descriptor?.contact?.platform ?? descriptor?.route ?? "unknown",
		channelKind: descriptor?.channelKind ?? "messenger",
		body: preview?.payload?.kind === "text" ? preview.payload.body : "",
		...(preview?.payload?.truncated ? { truncated: true } : {}),
		...(descriptor?.count !== undefined ? { count: descriptor.count } : {}),
		recipients: descriptor?.destination
			? [
					{
						destination: descriptor.destination,
						...(descriptor.contact !== undefined ? { contact: descriptor.contact } : {}),
					},
				]
			: [],
	};
}

function unavailableResult(
	snapshotRev: number,
	classified: ClassifiedAction,
	step: string,
	reason: string,
): PreflightResult {
	return {
		verdict: { kind: "unavailable", reason, step },
		snapshotRev,
		classified,
		never: null,
		patterns: EMPTY_PATTERNS,
		checkpoint: false,
		checkpointTargets: EMPTY_CHECKPOINT_TARGETS,
		requiresWordingCheck: false,
		evaluatedPath: "fast_unavailable",
	};
}

export function evaluatePreflightFast(
	snapshot: PolicySnapshot,
	input: PreflightInput,
): PreflightResult {
	// invariant(03-effect-architecture/01 §Access 2-3): purely synchronous local snapshot evaluation with zero I/O or fiber allocation
	let classified: ClassifiedAction;
	if (input.classified !== undefined) {
		classified = input.classified;
	} else if (input.descriptor === "internal") {
		classified = INTERNAL_CLASSIFIED;
	} else if (input.descriptor !== undefined && input.descriptor !== null) {
		classified = { kind: "described", descriptor: input.descriptor };
	} else if (input.source !== undefined && input.ctx !== undefined) {
		classified = classifyActionSync({
			source: input.source,
			...(input.effect !== undefined ? { effect: input.effect } : {}),
			args: input.args,
			ctx: input.ctx,
		});
	} else {
		classified = UNCLASSIFIED_ACTION;
	}

	let actionDigest: string | undefined;
	if (input.computeDigest === true) {
		try {
			let digestArgs = input.args ?? null;
			if (input.policy !== undefined && input.ctx !== undefined) {
				const normalised = input.policy.normalise(input.args, input.ctx);
				if (
					(typeof normalised === "object" || typeof normalised === "function") &&
					normalised !== null &&
					"then" in normalised &&
					typeof (normalised as { readonly then?: unknown }).then === "function"
				) {
					(normalised as PromiseLike<unknown>).then(undefined, () => undefined);
					return unavailableResult(
						snapshot.rev,
						classified,
						"digest",
						"Async policy.normalise cannot run on synchronous preflight path",
					);
				}
				if (normalised !== undefined) {
					digestArgs = normalised;
				}
			}
			actionDigest = computeActionDigest(input.tool, digestArgs, {
				thread: input.ctx?.thread ?? snapshot.agent.thread ?? "",
				conversation: input.conversation ?? "1",
				agent: input.ctx?.agent ?? snapshot.agent.id,
			}).digest;
		} catch (error) {
			return unavailableResult(
				snapshot.rev,
				classified,
				"digest",
				error instanceof Error ? error.message : "Failed to compute canonical action digest",
			);
		}
	}

	const described = classified.kind === "described" ? classified.descriptor : undefined;
	const facts = input.facts ?? EMPTY_TOOL_FACTS;

	let shellInspection: ShellInspection | undefined;
	if (input.shell !== undefined) {
		try {
			shellInspection = inspectShell(input.shell.source, input.shell.environment);
		} catch (error) {
			return unavailableResult(
				snapshot.rev,
				classified,
				"never",
				error instanceof Error ? error.message : "Shell preflight inspection failed",
			);
		}
		if (shellInspection.never !== null) {
			return {
				verdict: {
					kind: "deny",
					code: "guard_never",
					reason: shellInspection.never.reason,
					never: shellInspection.never,
					alertSeverity: shellInspection.never.severity,
				},
				snapshotRev: snapshot.rev,
				...(actionDigest !== undefined ? { actionDigest } : {}),
				classified,
				never: shellInspection.never,
				patterns: shellInspection.patterns,
				checkpoint: shellInspection.checkpoint,
				checkpointTargets: shellInspection.checkpointTargets,
				requiresWordingCheck: false,
				evaluatedPath: "fast_never",
			};
		}
	}

	const toolPattern = guardMatch(facts, described);
	const shellPatterns = shellInspection?.patterns;
	const hasShellPatterns = shellPatterns !== undefined && shellPatterns.length > 0;
	const checkpoint = shellInspection ? shellInspection.checkpoint : false;
	const checkpointTargets = shellInspection
		? shellInspection.checkpointTargets
		: EMPTY_CHECKPOINT_TARGETS;

	if (!snapshot.hasRules && toolPattern === undefined && !hasShellPatterns) {
		if (classified.kind === "internal" && !checkpoint) {
			return {
				verdict: ALLOW_INTERNAL_VERDICT,
				snapshotRev: snapshot.rev,
				...(actionDigest !== undefined ? { actionDigest } : {}),
				classified,
				never: null,
				patterns: EMPTY_PATTERNS,
				checkpoint: false,
				checkpointTargets: EMPTY_CHECKPOINT_TARGETS,
				requiresWordingCheck: false,
				evaluatedPath: "fast_internal",
			};
		}
		return {
			verdict: checkpoint
				? {
						kind: "allow",
						reason: "unflagged",
						checkpoint: true,
						checkpointTargets,
						preauths: EMPTY_PREAUTH_IDS,
					}
				: ALLOW_UNFLAGGED_VERDICT,
			snapshotRev: snapshot.rev,
			...(actionDigest !== undefined ? { actionDigest } : {}),
			classified,
			never: null,
			patterns: EMPTY_PATTERNS,
			checkpoint,
			checkpointTargets,
			requiresWordingCheck: false,
			evaluatedPath: shellInspection !== undefined ? "fast_shell" : "fast_unflagged",
		};
	}

	const { scope, nowExplicit } = resolveScope(snapshot, input);

	let notifyRule: PolicyRule | undefined;
	if (snapshot.hasRules) {
		const matchedRule = matchCompiledRule(snapshot, input.tool, described, scope);
		if (matchedRule !== undefined) {
			if (matchedRule.effect === "deny") {
				return {
					verdict: {
						kind: "deny",
						code: "owner_rule",
						reason: matchedRule.statement,
						rule: matchedRule,
					},
					snapshotRev: snapshot.rev,
					...(actionDigest !== undefined ? { actionDigest } : {}),
					classified,
					never: null,
					rule: matchedRule,
					patterns: shellPatterns ?? EMPTY_PATTERNS,
					checkpoint,
					checkpointTargets,
					requiresWordingCheck: false,
					evaluatedPath: "fast_rule",
				};
			}
			if (matchedRule.effect === "ask") {
				return {
					verdict: {
						kind: "ask",
						reason: "owner_rule",
						rule: matchedRule,
					},
					snapshotRev: snapshot.rev,
					...(actionDigest !== undefined ? { actionDigest } : {}),
					classified,
					never: null,
					rule: matchedRule,
					patterns: shellPatterns ?? EMPTY_PATTERNS,
					checkpoint,
					checkpointTargets,
					requiresWordingCheck: false,
					evaluatedPath: "fast_rule",
				};
			}
			notifyRule = matchedRule;
		}
	}

	if (toolPattern === undefined && !hasShellPatterns) {
		if (notifyRule !== undefined) {
			return {
				verdict: {
					kind: "allow",
					reason: "notify_rule",
					rule: notifyRule,
					notifyRule,
					...(checkpoint ? { checkpoint, checkpointTargets } : {}),
				},
				snapshotRev: snapshot.rev,
				...(actionDigest !== undefined ? { actionDigest } : {}),
				classified,
				never: null,
				rule: notifyRule,
				patterns: EMPTY_PATTERNS,
				checkpoint,
				checkpointTargets,
				requiresWordingCheck: false,
				evaluatedPath: "fast_rule",
			};
		}
		if (classified.kind === "internal" && !checkpoint) {
			return {
				verdict: ALLOW_INTERNAL_VERDICT,
				snapshotRev: snapshot.rev,
				...(actionDigest !== undefined ? { actionDigest } : {}),
				classified,
				never: null,
				patterns: EMPTY_PATTERNS,
				checkpoint: false,
				checkpointTargets: EMPTY_CHECKPOINT_TARGETS,
				requiresWordingCheck: false,
				evaluatedPath: "fast_internal",
			};
		}
		return {
			verdict: checkpoint
				? {
						kind: "allow",
						reason: "unflagged",
						checkpoint: true,
						checkpointTargets,
						preauths: EMPTY_PREAUTH_IDS,
					}
				: ALLOW_UNFLAGGED_VERDICT,
			snapshotRev: snapshot.rev,
			...(actionDigest !== undefined ? { actionDigest } : {}),
			classified,
			never: null,
			patterns: EMPTY_PATTERNS,
			checkpoint,
			checkpointTargets,
			requiresWordingCheck: false,
			evaluatedPath: shellInspection !== undefined ? "fast_shell" : "fast_unflagged",
		};
	}

	const patterns = new Set<GuardPattern>(shellPatterns);
	if (toolPattern !== undefined) patterns.add(toolPattern);

	const coveredPreauths: (readonly [GuardPattern, Preauthorisation["id"]])[] = [];
	const preauthIds: Preauthorisation["id"][] = [];
	const addPreauth = (pattern: GuardPattern, id: Preauthorisation["id"]) => {
		coveredPreauths.push([pattern, id]);
		if (!preauthIds.includes(id)) preauthIds.push(id);
	};

	const hadPay = patterns.has("pay");
	const hadPayApi = patterns.has("pay.api");
	const hadCheckout = patterns.has("web.submit") && facts.page === "checkout";
	const isMoney = hadPay || hadPayApi || hadCheckout;
	let requiresSpendLedger = false;
	let zeroPayment = false;

	if (isMoney) {
		patterns.delete("pay");
		patterns.delete("pay.api");
		patterns.delete("web.submit");

		const moneyPattern: GuardPattern = hadPay ? "pay" : hadPayApi ? "pay.api" : "web.submit";
		const amount = described?.amount ?? input.payment?.amount;
		const merchant = described?.destination ?? input.payment?.merchant;
		const expected = input.payment?.expectedAmount;
		if (paymentDecisionKind(amount !== undefined ? { amount } : described) === "zero") {
			if (
				expected !== undefined &&
				amount !== undefined &&
				(expected.currency !== amount.currency || expected.minor !== amount.minor)
			) {
				return {
					verdict: { kind: "ask", reason: "wrong_quote", pattern: moneyPattern },
					snapshotRev: snapshot.rev,
					...(actionDigest !== undefined ? { actionDigest } : {}),
					classified,
					never: null,
					...(notifyRule !== undefined ? { rule: notifyRule } : {}),
					patterns: [moneyPattern],
					requiresSpendLedger: true,
					checkpoint,
					checkpointTargets,
					requiresWordingCheck: false,
					evaluatedPath: "fast_payment",
				};
			}
			zeroPayment = true;
		} else {
			requiresSpendLedger = true;
			if (
				expected !== undefined &&
				amount?.known &&
				(expected.currency !== amount.currency || expected.minor !== amount.minor)
			) {
				return {
					verdict: { kind: "ask", reason: "wrong_quote", pattern: moneyPattern },
					snapshotRev: snapshot.rev,
					...(actionDigest !== undefined ? { actionDigest } : {}),
					classified,
					never: null,
					...(notifyRule !== undefined ? { rule: notifyRule } : {}),
					patterns: [moneyPattern],
					requiresSpendLedger: true,
					checkpoint,
					checkpointTargets,
					requiresWordingCheck: false,
					evaluatedPath: "fast_payment",
				};
			}
			const spendGrant =
				amount?.known && Number.isSafeInteger(amount.minor) && snapshot.hasPreauths
					? matchCompiledSpend(snapshot, scope, nowExplicit, merchant, amount, input.payment?.used)
					: undefined;
			if (spendGrant !== undefined) {
				addPreauth(moneyPattern, spendGrant.id);
			} else {
				const askReason =
					hadPay && (!amount?.known || !Number.isSafeInteger(amount.minor))
						? "unknown_amount"
						: "payment";
				return {
					verdict: { kind: "ask", reason: askReason, pattern: moneyPattern },
					snapshotRev: snapshot.rev,
					...(actionDigest !== undefined ? { actionDigest } : {}),
					classified,
					never: null,
					...(notifyRule !== undefined ? { rule: notifyRule } : {}),
					patterns: [moneyPattern],
					requiresSpendLedger: true,
					checkpoint,
					checkpointTargets,
					requiresWordingCheck: false,
					evaluatedPath: "fast_payment",
				};
			}
		}
	}

	let requiresWordingCheck = false;
	const isMessageReview =
		patterns.has("msg.person") || (patterns.has("web.submit") && facts.page === "compose");
	if (isMessageReview) {
		const msgFacts = buildMessageFacts(input, described);
		patterns.delete("msg.person");
		patterns.delete("web.submit");

		if (msgFacts.channelKind === "public") {
			patterns.add("msg.flagged");
		} else {
			const recipients = msgFacts.recipients;
			for (let i = 0; i < recipients.length; i++) {
				const recipient = recipients[i];
				if (!recipient) continue;
				if (
					recipient.owner ||
					msgFacts.channelKind === "owner" ||
					msgFacts.channelKind === "workplace" ||
					snapshot.ownerAddresses.has(recipient.destination.toLowerCase()) ||
					(recipient.contact !== undefined &&
						snapshot.ownerAddresses.has(recipient.contact.recipient.toLowerCase()))
				) {
					continue;
				}
				if (msgFacts.channelKind === "messenger" && recipient.contact?.known) continue;
				const grant = snapshot.hasPreauths
					? matchCompiledSend(snapshot, scope, nowExplicit, msgFacts.channel, recipient.destination)
					: undefined;
				if (grant !== undefined) {
					addPreauth("msg.person", grant.id);
					continue;
				}
				return {
					verdict: {
						kind: "ask",
						reason: msgFacts.channelKind === "email" ? "email" : "new_contact",
						recipient,
						pattern: "msg.person",
					},
					snapshotRev: snapshot.rev,
					...(actionDigest !== undefined ? { actionDigest } : {}),
					classified,
					never: null,
					...(notifyRule !== undefined ? { rule: notifyRule } : {}),
					patterns: ["msg.person"],
					...(coveredPreauths.length > 0 ? { coveredPreauths } : {}),
					...(requiresSpendLedger ? { requiresSpendLedger: true } : {}),
					checkpoint,
					checkpointTargets,
					requiresWordingCheck: false,
					evaluatedPath: "fast_message",
				};
			}
			if (
				recipients.length === 0 &&
				(msgFacts.channelKind === "email" || msgFacts.channelKind === "messenger")
			) {
				return {
					verdict: {
						kind: "ask",
						reason: msgFacts.channelKind === "email" ? "email" : "new_contact",
						pattern: "msg.person",
					},
					snapshotRev: snapshot.rev,
					...(actionDigest !== undefined ? { actionDigest } : {}),
					classified,
					never: null,
					...(notifyRule !== undefined ? { rule: notifyRule } : {}),
					patterns: ["msg.person"],
					...(coveredPreauths.length > 0 ? { coveredPreauths } : {}),
					...(requiresSpendLedger ? { requiresSpendLedger: true } : {}),
					checkpoint,
					checkpointTargets,
					requiresWordingCheck: false,
					evaluatedPath: "fast_message",
				};
			}
			const flagged =
				Boolean(msgFacts.truncated) ||
				Math.max(msgFacts.count ?? 0, recipients.length) > 20 ||
				snapshot.lexiconMatcher(msgFacts.body);
			if (flagged) {
				patterns.add("msg.flagged");
			} else if (msgFacts.body.trim().length > 0) {
				requiresWordingCheck = true;
			}
		}
	}

	const pending: GuardPattern[] = [];
	if (patterns.size > 0) {
		const dest = described?.destination;
		for (const pattern of patterns) {
			const grant = snapshot.hasPreauths
				? matchCompiledAction(snapshot, scope, nowExplicit, pattern, dest)
				: undefined;
			if (grant !== undefined) {
				addPreauth(pattern, grant.id);
			} else {
				pending.push(pattern);
			}
		}
	}

	if (pending.length > 0) {
		return {
			verdict: {
				kind: "judge",
				patterns: pending,
				...(preauthIds.length > 0 ? { preauths: preauthIds } : {}),
				...(checkpoint ? { checkpoint, checkpointTargets } : {}),
				...(notifyRule !== undefined ? { notifyRule } : {}),
			},
			snapshotRev: snapshot.rev,
			...(actionDigest !== undefined ? { actionDigest } : {}),
			classified,
			never: null,
			...(notifyRule !== undefined ? { rule: notifyRule } : {}),
			patterns: pending,
			...(coveredPreauths.length > 0 ? { coveredPreauths } : {}),
			...(requiresSpendLedger ? { requiresSpendLedger: true } : {}),
			checkpoint,
			checkpointTargets,
			requiresWordingCheck,
			evaluatedPath: isMessageReview
				? "fast_message"
				: hasShellPatterns
					? "fast_shell"
					: "fast_tool_pattern",
		};
	}

	if (preauthIds.length > 0) {
		return {
			verdict: {
				kind: "allow",
				reason: "preauth",
				preauths: preauthIds,
				...(checkpoint ? { checkpoint, checkpointTargets } : {}),
				...(notifyRule !== undefined ? { notifyRule } : {}),
			},
			snapshotRev: snapshot.rev,
			...(actionDigest !== undefined ? { actionDigest } : {}),
			classified,
			never: null,
			...(notifyRule !== undefined ? { rule: notifyRule } : {}),
			patterns: EMPTY_PATTERNS,
			...(coveredPreauths.length > 0 ? { coveredPreauths } : {}),
			...(requiresSpendLedger ? { requiresSpendLedger: true } : {}),
			checkpoint,
			checkpointTargets,
			requiresWordingCheck,
			evaluatedPath: isMoney
				? "fast_payment"
				: isMessageReview
					? "fast_message"
					: hasShellPatterns
						? "fast_shell"
						: "fast_tool_pattern",
		};
	}

	if (zeroPayment) {
		return {
			verdict:
				notifyRule !== undefined
					? {
							kind: "allow",
							reason: "zero_payment",
							notifyRule,
							...(checkpoint ? { checkpoint, checkpointTargets } : {}),
						}
					: checkpoint
						? { kind: "allow", reason: "zero_payment", checkpoint, checkpointTargets }
						: ALLOW_ZERO_PAYMENT_VERDICT,
			snapshotRev: snapshot.rev,
			...(actionDigest !== undefined ? { actionDigest } : {}),
			classified,
			never: null,
			...(notifyRule !== undefined ? { rule: notifyRule } : {}),
			patterns: EMPTY_PATTERNS,
			checkpoint,
			checkpointTargets,
			requiresWordingCheck,
			evaluatedPath: "fast_payment",
		};
	}

	if (notifyRule !== undefined) {
		return {
			verdict: {
				kind: "allow",
				reason: "notify_rule",
				rule: notifyRule,
				notifyRule,
				...(checkpoint ? { checkpoint, checkpointTargets } : {}),
			},
			snapshotRev: snapshot.rev,
			...(actionDigest !== undefined ? { actionDigest } : {}),
			classified,
			never: null,
			rule: notifyRule,
			patterns: EMPTY_PATTERNS,
			checkpoint,
			checkpointTargets,
			requiresWordingCheck,
			evaluatedPath: isMessageReview ? "fast_message" : "fast_rule",
		};
	}

	return {
		verdict: checkpoint
			? {
					kind: "allow",
					reason: "unflagged",
					checkpoint: true,
					checkpointTargets,
					preauths: EMPTY_PREAUTH_IDS,
				}
			: ALLOW_UNFLAGGED_VERDICT,
		snapshotRev: snapshot.rev,
		...(actionDigest !== undefined ? { actionDigest } : {}),
		classified,
		never: null,
		patterns: EMPTY_PATTERNS,
		checkpoint,
		checkpointTargets,
		requiresWordingCheck,
		evaluatedPath: isMessageReview
			? "fast_message"
			: shellInspection !== undefined
				? "fast_shell"
				: "fast_unflagged",
	};
}

export interface PolicyPreflightService {
	readonly ref: Ref.Ref<PolicySnapshot>;
	readonly current: Effect.Effect<PolicySnapshot>;
	readonly currentSync: () => PolicySnapshot;
	readonly swap: (next: PolicySnapshotData | PolicySnapshot) => Effect.Effect<PolicySnapshot>;
	readonly trySwap: (
		next: PolicySnapshotData | PolicySnapshot,
	) => Effect.Effect<PolicySnapshot, PolicyError>;
	readonly update: (
		f: (current: PolicySnapshot) => PolicySnapshotData | PolicySnapshot,
	) => Effect.Effect<PolicySnapshot>;
	readonly evaluate: (input: PreflightInput) => Effect.Effect<PreflightResult>;
	readonly evaluateSync: (input: PreflightInput) => PreflightResult;
	readonly policyFragment: Effect.Effect<string>;
}

export class PolicyPreflight extends Context.Service<PolicyPreflight, PolicyPreflightService>()(
	"@hudson/policy/PolicyPreflight",
) {}

export function makePolicyPreflight(
	initial: PolicySnapshotData | PolicySnapshot,
): Effect.Effect<PolicyPreflightService> {
	return Effect.gen(function* () {
		let latest = compilePolicySnapshot(initial);
		const ref = yield* Ref.make(latest);
		return {
			ref,
			current: Ref.get(ref),
			currentSync: () => latest,
			swap: (next) =>
				Effect.suspend(() => {
					const compiled = compilePolicySnapshot(next);
					return Ref.modify(ref, (cur) => {
						if (compiled.rev < cur.rev) {
							return [cur, cur] as const;
						}
						latest = compiled;
						return [compiled, compiled] as const;
					});
				}),
			trySwap: (next) =>
				Effect.suspend(() => {
					const compiled = compilePolicySnapshot(next);
					return Ref.modify(ref, (cur): readonly [boolean, PolicySnapshot] => {
						if (compiled.rev < cur.rev) {
							return [false, cur];
						}
						latest = compiled;
						return [true, compiled];
					}).pipe(
						Effect.flatMap((applied) =>
							applied
								? Effect.succeed(compiled)
								: Effect.fail(
										new PolicyError({
											code: "stale_snapshot",
											message: `Snapshot revision ${compiled.rev} is older than current revision ${latest.rev}`,
										}),
									),
						),
					);
				}),
			update: (f) =>
				Effect.suspend(() =>
					Ref.modify(ref, (cur) => {
						const compiled = compilePolicySnapshot(f(cur));
						if (compiled.rev < cur.rev) {
							return [cur, cur] as const;
						}
						latest = compiled;
						return [compiled, compiled] as const;
					}),
				),
			evaluate: (input) =>
				Ref.get(ref).pipe(Effect.map((snapshot) => evaluatePreflightFast(snapshot, input))),
			evaluateSync: (input) => evaluatePreflightFast(latest, input),
			policyFragment: Ref.get(ref).pipe(Effect.map((snapshot) => snapshot.policyFragmentText)),
		};
	});
}

export function makePolicyPreflightLayer(
	initial: PolicySnapshotData | PolicySnapshot,
): Layer.Layer<PolicyPreflight> {
	return Layer.effect(PolicyPreflight, makePolicyPreflight(initial));
}
