import { describe, expect, test } from "bun:test";
import { canonicalBytes, sha256Hex } from "@hudson/protocol/canonical";
import type { OwnerRuleId, PreauthorisationId, ProjectId, ThreadId } from "@hudson/protocol/ids";
import * as fc from "fast-check";
import {
	type ActionClass,
	type ActionDescriptor,
	compileDestinationMatcher,
	compileLexiconMatcher,
	compilePolicySnapshot,
	defaultGuardSettings,
	evaluatePreflightFast,
	type GuardScope,
	inScope,
	isPreauthorisationActive,
	type MessageFacts,
	matchesDestination,
	matchesRuleShape,
	matchingAction,
	matchingSend,
	matchingSpend,
	organisationLimitLines,
	ownerNeededForRuleChange,
	PolicyError,
	type PolicyRule,
	type Preauthorisation,
	policyFragment,
	type RuleEffect,
	type RuleScope,
	type SpendPreauthorisation,
	scopeContains,
	stampOrigin,
	validRuleDestinations,
} from "../src/index.ts";

const RUNS = { numRuns: 400 };
const THREADS = ["thr_01J9MANT000000000000000001", "thr_01J9MANT000000000000000002"] as ThreadId[];
const PROJECTS = [
	"proj_01J9MANT000000000000000001",
	"proj_01J9MANT000000000000000002",
] as ProjectId[];
const ROLES = ["ops", "dev"];
const NOW = Date.parse("2026-06-01T00:00:00.000Z");

const DESTINATIONS = [
	"email:a@x.com",
	"email:A@X.COM",
	"email:@x.com",
	"email:b@y.org",
	"email:c@sub.x.com",
	"domain:x.com",
	"domain:sub.x.com",
	"domain:SUB.X.COM",
	"domain:.x.com",
	"domain:evilx.com",
	"repo:github.com/o/r",
	"repo:github.com/o/r/s",
	"repo:github.com/o/",
	"repo:github.com/p/r",
	"path:/w",
	"path:/w/a",
	"path:/w/a/b",
	"path:/wa",
	"shop",
	"Shop",
	"w",
	"repo:github.com/or",
];
const PATTERNS = [
	...DESTINATIONS,
	"path:/w/**",
	"path:/w/a/**",
	"repo:github.com/o/*",
	"domain:*.x.com",
	"domain:*.X.COM",
	"email:*@x.com",
	"email:*@X.COM",
	"email:*@y.org",
	"*",
	"path:/w/*/**",
	"domain:x*",
	"repo:github.com/*/r",
	"path:/w/**x",
	"path:/w/a*",
	"w/**",
	"repo:github.com/o*",
	"repo:github.com/o/r*",
	"domain:**.x.com",
];

const destinationArb = fc.oneof(fc.constantFrom(...DESTINATIONS), fc.string({ maxLength: 8 }));
const patternArb = fc.oneof(fc.constantFrom(...PATTERNS), fc.string({ maxLength: 8 }));

function modelDestination(pattern: string, destination: string): boolean {
	const stars = pattern.split("*").length - 1;
	if (stars === 0) {
		const insensitive = pattern.startsWith("email:") || pattern.startsWith("domain:");
		return insensitive
			? pattern.toLowerCase() === destination.toLowerCase()
			: pattern === destination;
	}
	if (stars === 2 && pattern.startsWith("path:/") && pattern.endsWith("/**")) {
		const root = pattern.slice(0, -3);
		return destination === root || destination.startsWith(`${root}/`);
	}
	if (stars !== 1) return false;
	if (pattern.startsWith("repo:") && pattern.endsWith("/*")) {
		const prefix = pattern.slice(0, -1);
		const rest = destination.slice(prefix.length);
		return destination.startsWith(prefix) && rest.length > 0 && !rest.includes("/");
	}
	if (pattern.startsWith("domain:*.")) {
		if (!destination.startsWith("domain:")) return false;
		const host = destination.slice(7).toLowerCase();
		const suffix = pattern.slice(8).toLowerCase();
		return host.length > suffix.length && host.endsWith(suffix);
	}
	if (pattern.startsWith("email:*@")) {
		if (!destination.startsWith("email:")) return false;
		const mailbox = destination.slice(6);
		const at = mailbox.lastIndexOf("@");
		return at > 0 && mailbox.slice(at + 1).toLowerCase() === pattern.slice(8).toLowerCase();
	}
	return false;
}

function modelInScope(scope: RuleScope, active: GuardScope): boolean {
	if (scope.kind === "account") return true;
	if (scope.kind === "thread") return scope.thread === active.thread;
	if (scope.kind === "project") return scope.project === active.project;
	return scope.project === active.project && scope.role === active.role;
}

const scopeArb: fc.Arbitrary<RuleScope> = fc.oneof(
	fc.constant({ kind: "account" } as const),
	fc.constantFrom(...PROJECTS).map((project) => ({ kind: "project", project }) as const),
	fc
		.tuple(fc.constantFrom(...PROJECTS), fc.constantFrom(...ROLES))
		.map(([project, role]) => ({ kind: "role", project, role }) as const),
	fc.constantFrom(...THREADS).map((thread) => ({ kind: "thread", thread }) as const),
);

const activeArb: fc.Arbitrary<GuardScope> = fc
	.record({
		thread: fc.constantFrom(...THREADS),
		project: fc.option(fc.constantFrom(...PROJECTS), { nil: undefined }),
		role: fc.option(fc.constantFrom(...ROLES), { nil: undefined }),
	})
	.map(({ thread, project, role }) => ({
		thread,
		...(project !== undefined ? { project } : {}),
		...(role !== undefined ? { role } : {}),
		now: NOW,
	}));

const expiryArb = fc.option(
	fc.oneof(
		fc.integer({ min: -2, max: 2 }).map((delta) => new Date(NOW + delta).toISOString()),
		fc.constant("not-a-date"),
	),
	{ nil: undefined },
);

let nextId = 0;
const grantId = () =>
	`pa_01J9MANT0000000000000${String(10_000 + (nextId++ % 89_999)).padStart(5, "0")}` as PreauthorisationId;

const currencyArb = fc.constantFrom("USD", "EUR");
const moneyArb = fc.record({ minor: fc.integer({ min: 0, max: 6 }), currency: currencyArb });

const preauthArb: fc.Arbitrary<Preauthorisation> = fc.oneof(
	fc
		.record({
			scope: scopeArb,
			expiresAt: expiryArb,
			pattern: fc.option(
				fc.oneof(
					fc.constantFrom("tool.irreversible", "tool.bulk", "msg.flagged"),
					fc
						.tuple(fc.constantFrom("tool.irreversible", "tool.bulk"), patternArb)
						.map(([p, d]) => `${p} ${d}`),
				),
				{ nil: undefined },
			),
		})
		.map(({ scope, expiresAt, pattern }) => ({
			id: grantId(),
			kind: "action" as const,
			scope,
			statement: "action grant",
			source: { kind: "settings" as const },
			createdAt: new Date(NOW - 1000).toISOString(),
			...(expiresAt !== undefined ? { expiresAt } : {}),
			...(pattern !== undefined ? { pattern } : {}),
		})),
	fc
		.record({
			scope: scopeArb,
			expiresAt: expiryArb,
			channel: fc.option(fc.constantFrom("email", "slack"), { nil: undefined }),
			recipients: fc.option(fc.array(patternArb, { maxLength: 3 }), { nil: undefined }),
		})
		.map(({ scope, expiresAt, channel, recipients }) => ({
			id: grantId(),
			kind: "send" as const,
			scope,
			statement: "send grant",
			source: { kind: "settings" as const },
			createdAt: new Date(NOW - 1000).toISOString(),
			...(expiresAt !== undefined ? { expiresAt } : {}),
			...(channel !== undefined ? { channel } : {}),
			...(recipients !== undefined ? { recipients } : {}),
		})),
	fc
		.record({
			scope: scopeArb,
			expiresAt: expiryArb,
			merchants: fc.option(fc.array(patternArb, { maxLength: 2 }), { nil: undefined }),
			perAction: fc.option(moneyArb, { nil: undefined }),
			total: fc.option(
				moneyArb.chain((money) =>
					fc.constantFrom("day", "ever").map((per) => ({ ...money, per }) as const),
				),
				{ nil: undefined },
			),
		})
		.map(({ scope, expiresAt, merchants, perAction, total }) => ({
			id: grantId(),
			kind: "spend" as const,
			scope,
			statement: "spend grant",
			source: { kind: "settings" as const },
			createdAt: new Date(NOW - 1000).toISOString(),
			...(expiresAt !== undefined ? { expiresAt } : {}),
			...(merchants !== undefined ? { merchants } : {}),
			...(perAction !== undefined ? { perAction } : {}),
			...(total !== undefined ? { total } : {}),
		})),
);

function modelActive(record: Preauthorisation, active: GuardScope): boolean {
	if (!modelInScope(record.scope, active)) return false;
	if (record.expiresAt === undefined) return true;
	const at = Date.parse(record.expiresAt);
	return Number.isFinite(at) && at > active.now;
}

const shapeArb = fc.record(
	{
		tools: fc.array(fc.constantFrom("t1", "t2", "t3"), { maxLength: 2 }),
		destinations: fc.array(patternArb, { maxLength: 2 }),
	},
	{ requiredKeys: [] },
);

const classArb = fc.constantFrom<ActionClass>("A1", "A2", "B", "E");
const effectArb = fc.constantFrom<RuleEffect>("notify", "ask", "deny");
let nextRule = 0;
const ruleId = () =>
	`rs_01J9MANT0000000000000${String(10_000 + (nextRule++ % 89_999)).padStart(5, "0")}` as OwnerRuleId;

const ruleArb: fc.Arbitrary<PolicyRule> = fc
	.record({
		scope: scopeArb,
		effect: effectArb,
		match: fc.record(
			{
				tools: fc.array(fc.constantFrom("t1", "t2", "t3"), { maxLength: 2 }),
				destinations: fc.array(patternArb, { maxLength: 2 }),
				classes: fc.array(classArb, { maxLength: 2 }),
				amountOver: moneyArb,
			},
			{ requiredKeys: [] },
		),
		except: fc.option(fc.array(shapeArb, { maxLength: 2 }), { nil: undefined }),
	})
	.map(({ scope, effect, match, except }) => ({
		id: ruleId(),
		statement: `rule ${effect}`,
		scope,
		effect,
		match,
		...(except !== undefined ? { except } : {}),
		createdAt: new Date(NOW - 1000).toISOString(),
	}));

function modelShape(
	shape: { readonly tools?: readonly string[]; readonly destinations?: readonly string[] },
	tool: string,
	destination: string | undefined,
): boolean {
	const toolOk = shape.tools === undefined || shape.tools.includes(tool);
	const destOk =
		shape.destinations === undefined ||
		(destination !== undefined &&
			shape.destinations.some((pattern) => modelDestination(pattern, destination)));
	return toolOk && destOk;
}

const PRIORITY: Record<RuleEffect, number> = { notify: 1, ask: 2, deny: 3 };

function modelRule(
	rules: readonly PolicyRule[],
	tool: string,
	descriptor: ActionDescriptor,
	active: GuardScope,
): PolicyRule | undefined {
	let best: PolicyRule | undefined;
	for (const rule of rules) {
		if (!modelInScope(rule.scope, active)) continue;
		if (!modelShape(rule.match, tool, descriptor.destination)) continue;
		if (rule.match.classes !== undefined && !rule.match.classes.includes(descriptor.class))
			continue;
		const over = rule.match.amountOver;
		const amount = descriptor.amount;
		if (
			over !== undefined &&
			!(amount?.known === true && amount.currency === over.currency && amount.minor > over.minor)
		) {
			continue;
		}
		if (rule.except?.some((shape) => modelShape(shape, tool, descriptor.destination))) continue;
		if (best === undefined || PRIORITY[rule.effect] > PRIORITY[best.effect]) best = rule;
	}
	return best;
}

function snapshotOf(
	rules: readonly PolicyRule[],
	preauths: readonly Preauthorisation[],
	ownerAddresses: string[] = [],
) {
	return compilePolicySnapshot({
		rev: 7,
		agent: { id: THREADS[0] as string, kind: "thread" },
		access: { setting: { level: "workspace" }, selfChange: "allow", absent: [] },
		sandbox: null,
		attached: false,
		rules,
		preauths,
		guard: { ...defaultGuardSettings(["en"]), ownerAddresses, localGroups: false },
	});
}

function descriptor(overrides: Partial<ActionDescriptor>): ActionDescriptor {
	return {
		class: "A1",
		audience: "self",
		reversible: "yes",
		principal: "agent_identity",
		route: null,
		...overrides,
	};
}

describe("destination matching", () => {
	test("compiled and interpreted destination matchers agree with the pattern model", () => {
		fc.assert(
			fc.property(patternArb, destinationArb, (pattern, destination) => {
				const expected = modelDestination(pattern, destination);
				expect(matchesDestination(pattern, destination)).toBe(expected);
				expect(compileDestinationMatcher(pattern)(destination)).toBe(expected);
			}),
			{ numRuns: 3000 },
		);
	});

	test("concrete wildcard boundaries", () => {
		const cases: ReadonlyArray<readonly [string, string, boolean]> = [
			["path:/w/**", "path:/w", true],
			["path:/w/**", "path:/w/a/b", true],
			["path:/w/**", "path:/wa", false],
			["repo:github.com/o/*", "repo:github.com/o/r", true],
			["repo:github.com/o/*", "repo:github.com/o/", false],
			["repo:github.com/o/*", "repo:github.com/o/r/s", false],
			["domain:*.x.com", "domain:sub.x.com", true],
			["domain:*.x.com", "domain:.x.com", false],
			["domain:*.x.com", "domain:x.com", false],
			["domain:*.x.com", "domain:SUB.X.COM", true],
			["domain:*.x.com", "email:a@sub.x.com", false],
			["email:*@x.com", "email:a@X.COM", true],
			["email:*@x.com", "email:@x.com", false],
			["email:*@x.com", "domain:x.com", false],
			["email:*@x.com", "email:a@sub.x.com", false],
			["email:a@x.com", "email:A@X.com", true],
			["shop", "Shop", false],
			["*", "anything", false],
		];
		for (const [pattern, destination, expected] of cases) {
			expect([pattern, destination, matchesDestination(pattern, destination)]).toEqual([
				pattern,
				destination,
				expected,
			]);
			expect([pattern, destination, compileDestinationMatcher(pattern)(destination)]).toEqual([
				pattern,
				destination,
				expected,
			]);
		}
	});

	test("rule shapes require every present constraint", () => {
		fc.assert(
			fc.property(
				shapeArb,
				fc.constantFrom("t1", "t2", "t9"),
				fc.option(destinationArb, { nil: undefined }),
				(shape, tool, destination) => {
					expect(matchesRuleShape(shape, tool, destination)).toBe(
						modelShape(shape, tool, destination),
					);
				},
			),
			RUNS,
		);
	});

	test("rule destination validation accepts exactly the supported wildcard grammar", () => {
		const valid = [
			"email:a@x.com",
			"path:/w/**",
			"path:/**",
			"repo:github.com/o/*",
			"domain:*.x.com",
			"email:*@x.co.uk",
		];
		const invalid = [
			"",
			"*",
			"path:/w/*",
			"repo:github.com/*/r",
			"domain:x*",
			"email:*@",
			"path:/w/**x",
			"repo:gitlab.com/o/*",
		];
		const rule = (destinations: string[]): PolicyRule => ({
			id: ruleId(),
			statement: "s",
			scope: { kind: "account" },
			effect: "deny",
			match: { destinations },
			createdAt: new Date(NOW).toISOString(),
		});
		for (const pattern of valid)
			expect([pattern, validRuleDestinations(rule([pattern]))]).toEqual([pattern, true]);
		for (const pattern of invalid)
			expect([pattern, validRuleDestinations(rule([pattern]))]).toEqual([pattern, false]);
		expect(
			validRuleDestinations({ ...rule(["path:/w/**"]), except: [{ destinations: ["*"] }] }),
		).toBe(false);
		expect(
			validRuleDestinations({
				...rule(["path:/w/**"]),
				except: [{ destinations: ["path:/w/a/**"] }],
			}),
		).toBe(true);
	});
});

describe("scopes and grant activity", () => {
	test("inScope and scopeContains follow the account > project > role > thread lattice", () => {
		fc.assert(
			fc.property(scopeArb, scopeArb, activeArb, (outer, inner, active) => {
				expect(inScope(outer, active)).toBe(modelInScope(outer, active));
				const expected =
					outer.kind === "account" ||
					JSON.stringify(outer) === JSON.stringify(inner) ||
					(outer.kind === "project" && inner.kind === "role" && outer.project === inner.project) ||
					(inner.kind === "thread" &&
						active.thread === inner.thread &&
						modelInScope(outer, active));
				expect(scopeContains(outer, inner, active)).toBe(expected);
				if (outer.kind !== "account" && JSON.stringify(outer) !== JSON.stringify(inner)) {
					const roleCase =
						outer.kind === "project" && inner.kind === "role" && outer.project === inner.project;
					expect(scopeContains(outer, inner)).toBe(roleCase);
				}
			}),
			RUNS,
		);
	});

	test("grants are active only in scope and strictly before a parseable expiry", () => {
		fc.assert(
			fc.property(preauthArb, activeArb, (record, active) => {
				expect(isPreauthorisationActive(record, active)).toBe(modelActive(record, active));
				expect(isPreauthorisationActive(record, { ...active, now: Number.NaN })).toBe(false);
				expect(isPreauthorisationActive(record, { ...active, now: Number.POSITIVE_INFINITY })).toBe(
					false,
				);
			}),
			RUNS,
		);
	});
});

describe("reference grant matchers and compiled preflight agree", () => {
	test("action grants: first active grant for the pattern and optional destination wins", () => {
		fc.assert(
			fc.property(
				fc.array(preauthArb, { maxLength: 6 }),
				activeArb,
				fc.option(destinationArb, { nil: undefined }),
				(preauths, active, destination) => {
					const pattern = "tool.irreversible";
					const expected = preauths.find((record) => {
						if (record.kind !== "action" || !modelActive(record, active)) return false;
						if (record.pattern === undefined || record.pattern === pattern) return true;
						const split = record.pattern.indexOf(" ");
						return (
							split > 0 &&
							destination !== undefined &&
							destination !== "" &&
							record.pattern.slice(0, split) === pattern &&
							modelDestination(record.pattern.slice(split + 1), destination)
						);
					});
					const reference = matchingAction(preauths, active, pattern, destination);
					expect(reference?.id).toBe(expected?.id);
					const result = evaluatePreflightFast(snapshotOf([], preauths), {
						tool: "t1",
						descriptor: descriptor({
							class: "E",
							reversible: "no",
							...(destination !== undefined ? { destination } : {}),
						}),
						scope: active,
					});
					if (expected !== undefined) {
						expect(result.verdict).toEqual({
							kind: "allow",
							reason: "preauth",
							preauths: [expected.id],
						});
						expect(result.evaluatedPath).toBe("fast_tool_pattern");
					} else {
						expect(result.verdict).toEqual({ kind: "judge", patterns: [pattern] });
					}
				},
			),
			RUNS,
		);
	});

	test("send grants: channel-filtered recipients decide between preauth and an email ask", () => {
		fc.assert(
			fc.property(
				fc.array(preauthArb, { maxLength: 6 }),
				activeArb,
				destinationArb.filter((d) => d.length > 0),
				(preauths, active, destination) => {
					const expected = preauths.find(
						(record) =>
							record.kind === "send" &&
							modelActive(record, active) &&
							(record.channel === undefined || record.channel === "email") &&
							(record.recipients === undefined ||
								record.recipients.some((pattern) => modelDestination(pattern, destination))),
					);
					expect(matchingSend(preauths, active, "email", destination)?.id).toBe(expected?.id);
					const result = evaluatePreflightFast(snapshotOf([], preauths), {
						tool: "t1",
						descriptor: descriptor({
							class: "C2",
							audience: "named",
							channelKind: "email",
							route: "email",
							destination,
						}),
						scope: active,
					});
					if (expected !== undefined) {
						expect(result.verdict).toEqual({
							kind: "allow",
							reason: "preauth",
							preauths: [expected.id],
						});
					} else {
						expect(result.verdict.kind).toBe("ask");
						expect(result.verdict.kind === "ask" ? result.verdict.reason : undefined).toBe("email");
					}
					const owner = evaluatePreflightFast(
						snapshotOf([], preauths, [destination.toUpperCase()]),
						{
							tool: "t1",
							descriptor: descriptor({
								class: "C2",
								audience: "named",
								channelKind: "email",
								route: "email",
								destination,
							}),
							scope: active,
						},
					);
					expect(owner.verdict.kind).toBe("allow");
				},
			),
			RUNS,
		);
	});

	test("spend grants: merchant, per-action and remaining total caps are inclusive bounds", () => {
		fc.assert(
			fc.property(
				fc.array(preauthArb, { maxLength: 6 }),
				activeArb,
				fc.option(destinationArb, { nil: undefined }),
				fc.integer({ min: -7, max: 7 }),
				currencyArb,
				fc.integer({ min: -1, max: 4 }),
				(preauths, active, merchant, minor, currency, committed) => {
					const amount = { minor, currency, known: true };
					const used = (_record: SpendPreauthorisation) => committed;
					const cost = Math.abs(minor);
					const expected = preauths.find((record) => {
						if (record.kind !== "spend" || !modelActive(record, active)) return false;
						if (!record.merchants?.length && !record.perAction && !record.total) return false;
						if (
							record.merchants &&
							(!merchant ||
								!record.merchants.some((pattern) => modelDestination(pattern, merchant)))
						) {
							return false;
						}
						if (
							record.perAction &&
							(record.perAction.currency !== currency || cost > record.perAction.minor)
						)
							return false;
						if (
							record.total &&
							(record.total.currency !== currency ||
								committed < 0 ||
								cost > record.total.minor - committed)
						) {
							return false;
						}
						return true;
					}) as SpendPreauthorisation | undefined;
					expect(matchingSpend(preauths, active, merchant, amount, used)?.id).toBe(expected?.id);
					const result = evaluatePreflightFast(snapshotOf([], preauths), {
						tool: "t1",
						descriptor: descriptor({
							class: "D",
							amount,
							...(merchant !== undefined ? { destination: merchant } : {}),
						}),
						scope: active,
						payment: { used },
					});
					if (minor === 0) {
						expect(result.verdict).toEqual({ kind: "allow", reason: "zero_payment" });
					} else if (expected !== undefined) {
						expect(result.verdict).toEqual({
							kind: "allow",
							reason: "preauth",
							preauths: [expected.id],
						});
						expect(result.requiresSpendLedger).toBe(true);
					} else {
						expect(result.verdict).toEqual({ kind: "ask", reason: "payment", pattern: "pay" });
					}
				},
			),
			RUNS,
		);
	});

	test("spend matching refuses unknown, non-integer and total grants without a usage reader", () => {
		const grant: SpendPreauthorisation = {
			id: grantId(),
			kind: "spend",
			scope: { kind: "account" },
			statement: "s",
			source: { kind: "settings" },
			createdAt: new Date(NOW).toISOString(),
			total: { minor: 10, currency: "USD", per: "day" },
		};
		const active = { thread: THREADS[0] as string, now: NOW };
		expect(
			matchingSpend([grant], active, undefined, { minor: 3, currency: "USD", known: true }),
		).toBeUndefined();
		expect(
			matchingSpend(
				[grant],
				active,
				undefined,
				{ minor: 3, currency: "USD", known: false },
				() => 0,
			),
		).toBeUndefined();
		expect(
			matchingSpend(
				[grant],
				active,
				undefined,
				{ minor: 1.5, currency: "USD", known: true },
				() => 0,
			),
		).toBeUndefined();
		expect(
			matchingSpend(
				[grant],
				active,
				undefined,
				{ minor: 3, currency: "USD", known: true },
				() => 1.5,
			),
		).toBeUndefined();
		expect(
			matchingSpend(
				[grant],
				active,
				undefined,
				{ minor: 10, currency: "USD", known: true },
				() => 0,
			)?.id,
		).toBe(grant.id);
		expect(
			matchingSpend(
				[grant],
				active,
				undefined,
				{ minor: -10, currency: "USD", known: true },
				() => 0,
			)?.id,
		).toBe(grant.id);
		expect(
			matchingSpend(
				[grant],
				active,
				undefined,
				{ minor: 11, currency: "USD", known: true },
				() => 0,
			),
		).toBeUndefined();
		const unknown = evaluatePreflightFast(snapshotOf([], [grant]), {
			tool: "t1",
			descriptor: descriptor({ class: "D", amount: { minor: 3, currency: "USD", known: false } }),
			scope: active,
			payment: { used: () => 0 },
		});
		expect(unknown.verdict).toEqual({ kind: "ask", reason: "unknown_amount", pattern: "pay" });
		const wrong = evaluatePreflightFast(snapshotOf([], [grant]), {
			tool: "t1",
			descriptor: descriptor({ class: "D", amount: { minor: 3, currency: "USD", known: true } }),
			scope: active,
			payment: { used: () => 0, expectedAmount: { minor: 4, currency: "USD" } },
		});
		expect(wrong.verdict).toEqual({ kind: "ask", reason: "wrong_quote", pattern: "pay" });
	});
});

describe("owner rules", () => {
	test("the strongest in-scope matching rule decides, earliest first among equals", () => {
		fc.assert(
			fc.property(
				fc.array(ruleArb, { maxLength: 6 }),
				activeArb,
				fc.constantFrom("t1", "t2", "t3"),
				classArb,
				fc.option(destinationArb, { nil: undefined }),
				fc.option(
					fc.record({
						minor: fc.integer({ min: 0, max: 7 }),
						currency: currencyArb,
						known: fc.boolean(),
					}),
					{
						nil: undefined,
					},
				),
				(rules, active, tool, klass, destination, amount) => {
					const desc = descriptor({
						class: klass,
						...(destination !== undefined ? { destination } : {}),
						...(amount !== undefined ? { amount } : {}),
					});
					const expected = modelRule(rules, tool, desc, active);
					const result = evaluatePreflightFast(snapshotOf(rules, []), {
						tool,
						descriptor: desc,
						scope: active,
					});
					expect(result.rule?.id).toBe(expected?.id);
					if (expected === undefined) {
						expect(result.verdict).toEqual({ kind: "allow", reason: "unflagged" });
					} else if (expected.effect === "deny") {
						expect(result.verdict).toEqual({
							kind: "deny",
							code: "owner_rule",
							reason: expected.statement,
							rule: expected,
						});
					} else if (expected.effect === "ask") {
						expect(result.verdict).toEqual({ kind: "ask", reason: "owner_rule", rule: expected });
					} else {
						expect(result.verdict).toEqual({
							kind: "allow",
							reason: "notify_rule",
							rule: expected,
							notifyRule: expected,
						});
					}
				},
			),
			{ numRuns: 800 },
		);
	});

	test("owner approval is needed exactly when a change weakens protection", () => {
		fc.assert(
			fc.property(ruleArb, (rule) => {
				const { destinations: _destinations, ...matchWithoutDestinations } = rule.match;
				const { except: _except, ...ruleWithoutExcept } = rule;
				const base: PolicyRule = {
					...ruleWithoutExcept,
					match: {
						...matchWithoutDestinations,
						...(rule.match.tools?.length === 0 ? { tools: ["t1"] } : {}),
						classes: rule.match.classes?.length ? rule.match.classes : ["A1"],
					},
				};
				expect(ownerNeededForRuleChange(base, base)).toBe(false);
				expect(ownerNeededForRuleChange(base, undefined)).toBe(true);
				expect(ownerNeededForRuleChange(undefined, base)).toBe(false);
				const weaker = (["notify", "ask", "deny"] as const).filter(
					(effect) => PRIORITY[effect] < PRIORITY[base.effect],
				);
				for (const effect of weaker)
					expect(ownerNeededForRuleChange(base, { ...base, effect })).toBe(true);
				const stronger = (["notify", "ask", "deny"] as const).filter(
					(effect) => PRIORITY[effect] > PRIORITY[base.effect],
				);
				for (const effect of stronger)
					expect(ownerNeededForRuleChange(base, { ...base, effect })).toBe(false);
				expect(ownerNeededForRuleChange(base, { ...base, scope: { kind: "account" } })).toBe(false);
				if (base.scope.kind !== "thread") {
					expect(
						ownerNeededForRuleChange(base, {
							...base,
							scope: { kind: "thread", thread: THREADS[1] as ThreadId },
						}),
					).toBe(true);
				}
				const { classes: _classes, ...unclassed } = base.match;
				expect(ownerNeededForRuleChange(base, { ...base, match: unclassed })).toBe(false);
				expect(
					ownerNeededForRuleChange(base, { ...base, match: { ...base.match, classes: ["F"] } }),
				).toBe(true);
				const over = base.match.amountOver;
				if (over !== undefined) {
					expect(
						ownerNeededForRuleChange(base, {
							...base,
							match: { ...base.match, amountOver: { ...over, minor: over.minor + 1 } },
						}),
					).toBe(true);
					const otherCurrency = over.currency === "USD" ? "EUR" : "USD";
					expect(
						ownerNeededForRuleChange(base, {
							...base,
							match: { ...base.match, amountOver: { ...over, currency: otherCurrency } },
						}),
					).toBe(true);
					if (over.minor > 0) {
						expect(
							ownerNeededForRuleChange(base, {
								...base,
								match: { ...base.match, amountOver: { ...over, minor: over.minor - 1 } },
							}),
						).toBe(false);
					}
				} else {
					expect(
						ownerNeededForRuleChange(base, {
							...base,
							match: { ...base.match, amountOver: { minor: 1, currency: "USD" } },
						}),
					).toBe(true);
				}
				expect(
					ownerNeededForRuleChange(
						{ ...base, match: { ...base.match, classes: [] } },
						{ ...base, effect: "notify" },
					),
				).toBe(false);
				const exceptTool = base.match.tools?.[0] ?? "t1";
				expect(ownerNeededForRuleChange(base, { ...base, except: [{ tools: [exceptTool] }] })).toBe(
					true,
				);
				expect(ownerNeededForRuleChange(base, { ...base, except: [{ tools: ["t9"] }] })).toBe(
					base.match.tools === undefined,
				);
				expect(
					ownerNeededForRuleChange(base, {
						...base,
						match: { ...base.match, destinations: ["path:/w/**"] },
					}),
				).toBe(true);
			}),
			RUNS,
		);
	});
});

describe("message review", () => {
	const OWNER_ADDRESSES = ["EMAIL:owner@x.com", "Owner@X.com"];
	const owners = new Set(OWNER_ADDRESSES.map((address) => address.toLowerCase()));
	const lexicon = compileLexiconMatcher(["en"]);
	const recipientArb = fc
		.record({
			destination: fc.constantFrom(
				"email:a@x.com",
				"email:OWNER@x.com",
				"slack:u1",
				"email:c@y.org",
			),
			owner: fc.option(fc.boolean(), { nil: undefined }),
			contact: fc.option(
				fc.record({
					platform: fc.constantFrom("slack", "email"),
					recipient: fc.constantFrom("owner@x.com", "OWNER@x.com", "friend@y.org", "u1"),
					known: fc.boolean(),
					evidence: fc.constant("none" as const),
				}),
				{ nil: undefined },
			),
		})
		.map(({ destination, owner, contact }) => ({
			destination,
			...(owner !== undefined ? { owner } : {}),
			...(contact !== undefined ? { contact } : {}),
		}));
	const factsArb: fc.Arbitrary<MessageFacts> = fc
		.record({
			channel: fc.constantFrom("email", "slack"),
			channelKind: fc.constantFrom("owner", "workplace", "messenger", "email", "public"),
			recipients: fc.array(recipientArb, { maxLength: 3 }),
			body: fc.constantFrom("", "   ", "hello there", "you bastard", "BASTARD!", "bastardly"),
			truncated: fc.option(fc.boolean(), { nil: undefined }),
			count: fc.option(fc.integer({ min: 0, max: 25 }), { nil: undefined }),
		})
		.map(({ truncated, count, ...rest }) => ({
			...rest,
			...(truncated !== undefined ? { truncated } : {}),
			...(count !== undefined ? { count } : {}),
		}));

	test("recipients, channel kinds, send grants and flag triggers decide the verdict", () => {
		fc.assert(
			fc.property(
				factsArb,
				fc
					.array(preauthArb, { maxLength: 5 })
					.map((list) => list.filter((record) => record.kind === "send")),
				activeArb,
				(facts, preauths, active) => {
					const result = evaluatePreflightFast(snapshotOf([], preauths, OWNER_ADDRESSES), {
						tool: "t1",
						descriptor: descriptor({
							class: "C2",
							audience: "named",
							channelKind: "email",
							route: "email",
						}),
						message: facts,
						scope: active,
					});
					expect(result.evaluatedPath).toBe("fast_message");
					if (facts.channelKind === "public") {
						expect(result.verdict).toEqual({ kind: "judge", patterns: ["msg.flagged"] });
						expect(result.requiresWordingCheck).toBe(false);
						return;
					}
					const covered: PreauthorisationId[] = [];
					for (const recipient of facts.recipients) {
						if (
							recipient.owner ||
							facts.channelKind === "owner" ||
							facts.channelKind === "workplace" ||
							owners.has(recipient.destination.toLowerCase()) ||
							(recipient.contact !== undefined &&
								owners.has(recipient.contact.recipient.toLowerCase()))
						) {
							continue;
						}
						if (facts.channelKind === "messenger" && recipient.contact?.known) continue;
						const grant = preauths.find(
							(record) =>
								record.kind === "send" &&
								modelActive(record, active) &&
								(record.channel === undefined || record.channel === facts.channel) &&
								(record.recipients === undefined ||
									record.recipients.some((pattern) =>
										modelDestination(pattern, recipient.destination),
									)),
						);
						if (grant !== undefined) {
							if (!covered.includes(grant.id)) covered.push(grant.id);
							continue;
						}
						expect(result.verdict).toEqual({
							kind: "ask",
							reason: facts.channelKind === "email" ? "email" : "new_contact",
							recipient,
							pattern: "msg.person",
						});
						expect(result.requiresWordingCheck).toBe(false);
						return;
					}
					if (
						facts.recipients.length === 0 &&
						(facts.channelKind === "email" || facts.channelKind === "messenger")
					) {
						expect(result.verdict).toEqual({
							kind: "ask",
							reason: facts.channelKind === "email" ? "email" : "new_contact",
							pattern: "msg.person",
						});
						return;
					}
					const flagged =
						facts.truncated === true ||
						Math.max(facts.count ?? 0, facts.recipients.length) > 20 ||
						lexicon(facts.body);
					expect(result.requiresWordingCheck).toBe(!flagged && facts.body.trim().length > 0);
					if (flagged) {
						expect(result.verdict).toEqual({
							kind: "judge",
							patterns: ["msg.flagged"],
							...(covered.length > 0 ? { preauths: covered } : {}),
						});
					} else if (covered.length > 0) {
						expect(result.verdict).toEqual({ kind: "allow", reason: "preauth", preauths: covered });
					} else {
						expect(result.verdict).toEqual({ kind: "allow", reason: "unflagged" });
					}
				},
			),
			{ numRuns: 1500 },
		);
	});

	test("the flag threshold is more than twenty recipients", () => {
		const verdictFor = (count: number) =>
			evaluatePreflightFast(snapshotOf([], [], OWNER_ADDRESSES), {
				tool: "t1",
				descriptor: descriptor({
					class: "C2",
					audience: "named",
					channelKind: "email",
					route: "email",
				}),
				message: {
					channel: "slack",
					channelKind: "workplace",
					recipients: [{ destination: "slack:u1" }],
					body: "hello",
					count,
				},
				scope: { thread: THREADS[0] as string, now: NOW },
			}).verdict.kind;
		expect(verdictFor(20)).toBe("allow");
		expect(verdictFor(21)).toBe("judge");
	});
});

describe("rule helpers and grant boundaries", () => {
	const scope: GuardScope = { thread: THREADS[0] as string, now: NOW };
	const actionGrant = (pattern: string): Preauthorisation => ({
		id: grantId(),
		kind: "action",
		scope: { kind: "account" },
		statement: "g",
		source: { kind: "settings" },
		createdAt: new Date(NOW - 1000).toISOString(),
		pattern,
	});

	test("action grants with a destination suffix need the exact base pattern and a matching suffix", () => {
		const cases: readonly (readonly [string, string, string | undefined, boolean])[] = [
			["tool.irreversible path:/w/**", "tool.irreversible", "path:/w/a", true],
			["tool.irreversible path:/w/**", "tool.irreversible", "path:/w", true],
			["tool.irreversible path:/w/**", "tool.irreversible", "path:/wa", false],
			["tool.irreversible path:/w/**", "tool.irreversible", undefined, false],
			["tool.irreversible path:/w/**", "tool.irreversible", "", false],
			["tool.irreversible path:/w/**", "tool.bulk", "path:/w/a", false],
			["tool.irreversible path:/w/**", "ool.irreversible", "path:/w/a", false],
			["x path:/w", "x", "path:/w", true],
			[" path:/w", "", "path:/w", false],
			["tool.bulk domain:*.x.com", "tool.bulk", "domain:a.x.com", true],
			["tool.bulk domain:x.com", "tool.bulk", "DOMAIN:X.COM", true],
			["tool.bulk  domain:x.com", "tool.bulk", "domain:x.com", false],
		];
		for (const [pattern, wanted, destination, matches] of cases) {
			const grant = actionGrant(pattern);
			expect([
				pattern,
				wanted,
				destination,
				matchingAction([grant], scope, wanted, destination)?.id,
			]).toEqual([pattern, wanted, destination, matches ? grant.id : undefined]);
		}
	});

	test("spend caps are inclusive at the per-action and remaining-total limits", () => {
		const base = {
			kind: "spend" as const,
			scope: { kind: "account" as const },
			statement: "s",
			source: { kind: "settings" as const },
			createdAt: new Date(NOW - 1000).toISOString(),
		};
		const perAction: SpendPreauthorisation = {
			...base,
			id: grantId(),
			perAction: { minor: 5, currency: "USD" },
		};
		const total: SpendPreauthorisation = {
			...base,
			id: grantId(),
			total: { minor: 10, currency: "USD", per: "ever" },
		};
		const amount = (minor: number) => ({ minor, currency: "USD", known: true });
		expect(matchingSpend([perAction], scope, undefined, amount(5))?.id).toBe(perAction.id);
		expect(matchingSpend([perAction], scope, undefined, amount(-5))?.id).toBe(perAction.id);
		expect(matchingSpend([perAction], scope, undefined, amount(6))).toBeUndefined();
		expect(matchingSpend([total], scope, undefined, amount(5), () => 5)?.id).toBe(total.id);
		expect(matchingSpend([total], scope, undefined, amount(6), () => 5)).toBeUndefined();
		expect(matchingSpend([total], scope, undefined, amount(5), () => -1)).toBeUndefined();
		expect(matchingSpend([total], scope, undefined, amount(5), () => 0)?.id).toBe(total.id);
		const merchantsOnly: SpendPreauthorisation = { ...base, id: grantId(), merchants: ["shop"] };
		const empty: SpendPreauthorisation = { ...base, id: grantId(), merchants: [] };
		const unbounded: SpendPreauthorisation = { ...base, id: grantId() };
		expect(matchingSpend([merchantsOnly], scope, "shop", amount(999))?.id).toBe(merchantsOnly.id);
		expect(matchingSpend([merchantsOnly], scope, "Shop", amount(1))).toBeUndefined();
		expect(matchingSpend([merchantsOnly], scope, undefined, amount(1))).toBeUndefined();
		expect(matchingSpend([empty], scope, "shop", amount(1))).toBeUndefined();
		expect(matchingSpend([unbounded], scope, "shop", amount(1))).toBeUndefined();
	});

	test("malformed wildcard patterns never match", () => {
		const cases: readonly (readonly [string, string])[] = [
			["path:/w/a*", "path:/w"],
			["path:/w/a*", "path:/w/ab"],
			["w/**", "w"],
			["w/**", "w/x"],
			["repo:github.com/o*", "repo:github.com/or"],
			["repo:github.com/o/r*", "repo:github.com/o/rx"],
			["domain:**.x.com", "domain:a.x.com"],
		];
		for (const [pattern, destination] of cases) {
			expect([pattern, destination, matchesDestination(pattern, destination)]).toEqual([
				pattern,
				destination,
				false,
			]);
			expect([pattern, destination, compileDestinationMatcher(pattern)(destination)]).toEqual([
				pattern,
				destination,
				false,
			]);
		}
	});

	test("literal destinations are valid exactly when non-empty", () => {
		const rule = (destinations: string[]): PolicyRule => ({
			id: ruleId(),
			statement: "r",
			scope: { kind: "account" },
			effect: "ask",
			match: { destinations },
			createdAt: new Date(NOW).toISOString(),
		});
		expect(validRuleDestinations(rule(["x"]))).toBe(true);
		expect(validRuleDestinations(rule([""]))).toBe(false);
	});

	test("organisation limits render one owner instruction per configured limit", () => {
		expect(organisationLimitLines(undefined)).toEqual([]);
		expect(organisationLimitLines({})).toEqual([]);
		expect(organisationLimitLines({ hiring: "auto", projectCreation: "auto" })).toEqual([]);
		expect(organisationLimitLines({ hiring: "", projectCreation: "" })).toEqual([]);
		expect(
			organisationLimitLines({
				headcount: 3,
				hiring: "ask",
				setupPlanReviewMinutes: 15,
				projectCreation: "ask",
			}),
		).toEqual([
			"Ask owner above 3 staff seats.",
			"Ask owner before hiring.",
			"Allow 15m owner review before applying setup plan.",
			"Ask owner before creating a project.",
		]);
		expect(organisationLimitLines({ headcount: 0 })).toEqual(["Ask owner above 0 staff seats."]);
		expect(
			policyFragment(
				[{ effect: "deny", statement: "No deletes" } as PolicyRule],
				[{ statement: "Spend up to 5 USD" }],
				["Ask owner before hiring."],
			),
		).toBe(
			[
				"Auto-confirmed unless pre-authorised: payments, external email, first message to new contacts.",
				"deny: No deletes",
				"Pre-authorised: Spend up to 5 USD",
				"Ask owner before hiring.",
			].join("\n"),
		);
	});

	test("origins carry a content digest and a source boundary only for event and web content", () => {
		const classes = [
			"system",
			"owner",
			"owner_channel",
			"agent",
			"schedule",
			"event",
			"web",
			"tool",
			"skill",
			"memory",
		] as const;
		const content = { b: [1, "x"], a: null };
		for (const origin of classes) {
			const stamped = stampOrigin({ class: origin, verified: true, principal: "p" }, content, NOW);
			expect(stamped.class).toBe(origin);
			expect(stamped.digest).toBe(sha256Hex(canonicalBytes(content)));
			expect(stamped.receivedAt).toBe(new Date(NOW).toISOString());
			expect(stamped.principal).toBe("p");
			const boundary = "boundary" in stamped ? stamped.boundary : undefined;
			if (origin === "event" || origin === "web") {
				expect(boundary).toMatch(/^[a-f0-9]{16}$/u);
				const kept = stampOrigin(
					{ class: origin, verified: false },
					content,
					NOW,
					"0123456789abcdef",
				);
				expect("boundary" in kept ? kept.boundary : undefined).toBe("0123456789abcdef");
			} else {
				expect(boundary).toBeUndefined();
			}
			for (const bad of ["", "0123456789ABCDEF", "0123456789abcde", "0123456789abcdef0"]) {
				let code: string | undefined;
				try {
					stampOrigin({ class: origin, verified: true }, content, NOW, bad);
				} catch (error) {
					expect(error).toBeInstanceOf(PolicyError);
					code = (error as PolicyError).code;
				}
				expect(code).toBe("invalid_boundary");
			}
		}
	});

	test("compiled preflight snapshots enforce immutability, digest toggling, fast paths, spend boundaries, and optional metadata", () => {
		const rules: PolicyRule[] = [
			{
				id: ruleId(),
				statement: "ask over 100 USD",
				scope: { kind: "account" },
				effect: "ask",
				match: { amountOver: { minor: 100, currency: "USD" } },
				createdAt: new Date(NOW - 1000).toISOString(),
			},
			{
				id: ruleId(),
				statement: "notify on email",
				scope: { kind: "account" },
				effect: "notify",
				match: { destinations: ["email:team@x.com"] },
				createdAt: new Date(NOW - 1000).toISOString(),
			},
		];
		const spendGrant: SpendPreauthorisation = {
			id: grantId(),
			kind: "spend",
			scope: { kind: "account" },
			statement: "up to 50 USD",
			source: { kind: "settings" },
			createdAt: new Date(NOW - 1000).toISOString(),
			expiresAt: new Date(NOW + 10_000).toISOString(),
			total: { minor: 50, currency: "USD", per: "day" },
		};
		const emptySpend: SpendPreauthorisation = {
			id: grantId(),
			kind: "spend",
			scope: { kind: "account" },
			statement: "empty spend",
			source: { kind: "settings" },
			createdAt: new Date(NOW - 1000).toISOString(),
		};
		const snap = snapshotOf(rules, [spendGrant, emptySpend]);
		rules.length = 0;

		const emptySnap = snapshotOf([], []);
		const activeScope: GuardScope = { thread: THREADS[0] as string, now: NOW };
		const unflaggedNoDigest = evaluatePreflightFast(emptySnap, {
			tool: "read_file",
			descriptor: descriptor({ class: "A1" }),
			scope: activeScope,
			computeDigest: false,
		});
		expect(unflaggedNoDigest.verdict.kind).toBe("allow");
		expect(unflaggedNoDigest.actionDigest).toBeUndefined();
		expect(unflaggedNoDigest.requiresWordingCheck).toBe(false);
		expect(unflaggedNoDigest.evaluatedPath).toBe("fast_unflagged");
		expect(unflaggedNoDigest.coveredPreauths).toBeUndefined();
		expect(unflaggedNoDigest.rule).toBeUndefined();

		const unflaggedWithDigest = evaluatePreflightFast(emptySnap, {
			tool: "read_file",
			descriptor: descriptor({ class: "A1" }),
			scope: activeScope,
			computeDigest: true,
		});
		expect(typeof unflaggedWithDigest.actionDigest).toBe("string");
		expect(unflaggedWithDigest.actionDigest?.length).toBeGreaterThan(0);

		const shellFast = evaluatePreflightFast(emptySnap, {
			tool: "bash",
			descriptor: descriptor({ class: "A1" }),
			shell: {
				source: "echo hi",
				environment: {
					cwd: "/workspace/repo",
					workspace: "/workspace/repo",
					home: "/Users/owner",
					hudsonHome: "/Users/owner/.hudson",
					temp: "/tmp",
					caches: ["/tmp/cache"],
					mounts: ["/Volumes/Backup"],
					systemDevices: ["/dev/disk0"],
					host: "owner",
					access: "workspace",
				},
			},
			scope: activeScope,
		});
		expect(shellFast.verdict.kind).toBe("allow");
		expect(shellFast.requiresWordingCheck).toBe(false);
		expect(shellFast.evaluatedPath).toBe("fast_shell");

		const atLimit = evaluatePreflightFast(snap, {
			tool: "pay",
			descriptor: descriptor({ class: "B", amount: { minor: 100, currency: "USD", known: true } }),
			scope: activeScope,
			computeDigest: true,
		});
		expect(atLimit.verdict.kind).toBe("allow");
		expect(atLimit.requiresWordingCheck).toBe(false);
		expect(atLimit.rule).toBeUndefined();
		expect(atLimit.coveredPreauths).toBeUndefined();
		expect(typeof atLimit.actionDigest).toBe("string");

		const overLimit = evaluatePreflightFast(snap, {
			tool: "pay",
			descriptor: descriptor({ class: "B", amount: { minor: 101, currency: "USD", known: true } }),
			scope: activeScope,
		});
		expect(overLimit.verdict.kind).toBe("ask");
		expect(overLimit.actionDigest).toBeUndefined();
		expect(overLimit.requiresWordingCheck).toBe(false);

		const zeroPay = evaluatePreflightFast(snap, {
			tool: "pay",
			descriptor: descriptor({ class: "D", amount: { minor: 0, currency: "USD", known: true } }),
			scope: activeScope,
			computeDigest: true,
		});
		expect(zeroPay.verdict.kind).toBe("allow");
		expect(typeof zeroPay.actionDigest).toBe("string");

		const coveredPay = evaluatePreflightFast(snap, {
			tool: "pay",
			descriptor: descriptor({ class: "D", amount: { minor: 20, currency: "USD", known: true } }),
			scope: activeScope,
			payment: { used: () => 0 },
		});
		expect(coveredPay.verdict.kind).toBe("allow");
		expect(coveredPay.coveredPreauths).toEqual([["pay", spendGrant.id]]);
		expect(coveredPay.requiresWordingCheck).toBe(false);
		expect(coveredPay.rule).toBeUndefined();

		const wrongCurrency = evaluatePreflightFast(snap, {
			tool: "pay",
			descriptor: descriptor({ class: "D", amount: { minor: 20, currency: "EUR", known: true } }),
			scope: activeScope,
			payment: { used: () => 0 },
		});
		expect(wrongCurrency.verdict.kind).toBe("ask");
		expect(wrongCurrency.coveredPreauths).toBeUndefined();

		const negativeCommitted = evaluatePreflightFast(snap, {
			tool: "pay",
			descriptor: descriptor({ class: "D", amount: { minor: 20, currency: "USD", known: true } }),
			scope: activeScope,
			payment: { used: () => -1 },
		});
		expect(negativeCommitted.verdict.kind).toBe("ask");

		const expiredPay = evaluatePreflightFast(snap, {
			tool: "pay",
			descriptor: descriptor({ class: "D", amount: { minor: 20, currency: "USD", known: true } }),
			scope: { thread: THREADS[0] as string, now: NOW + 20_000 },
			payment: { used: () => 0 },
		});
		expect(expiredPay.verdict.kind).toBe("ask");

		const notified = evaluatePreflightFast(snap, {
			tool: "send",
			descriptor: descriptor({ class: "B", destination: "email:team@x.com" }),
			scope: activeScope,
		});
		expect(notified.verdict.kind).toBe("allow");
		expect(notified.rule?.effect).toBe("notify");
		expect(notified.coveredPreauths).toBeUndefined();
	});
});
