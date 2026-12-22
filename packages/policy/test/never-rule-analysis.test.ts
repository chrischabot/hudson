import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ACTION_CLASSES,
	type ActionClass,
	type ActionDescriptor,
	allowsProfilePath,
	type CompiledProfile,
	compileManagedProfile,
	compilePolicySnapshot,
	defaultGuardSettings,
	defaultProtectedRoots,
	evaluatePreflightFast,
	GUARD_PATTERNS,
	makePolicyService,
	type PolicyAgentIdentity,
	type PolicyRule,
	type PolicySnapshotData,
	PROTECTED_HOME_RELATIVE_PATHS,
	type Preauthorisation,
	ProfileConflictError,
	type RuleEffect,
	type RulePatternShape,
	type RuleScope,
	type ShellEnvironment,
	UnrepresentableProfileError,
} from "@hudson/policy";
import { analyseOwnerRules, type RuleProbe } from "@hudson/policy/rule-analysis";
import {
	OwnerRuleId,
	PreauthorisationId,
	ProjectId,
	type ProjectId as ProjectIdType,
	ThreadId,
	type ThreadId as ThreadIdType,
} from "@hudson/protocol/ids";
import { encodeUlidFromParts } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";

const ulid = (seed: number) => encodeUlidFromParts(1_700_000_000_000, BigInt(seed));
const T1: ThreadIdType = Schema.decodeSync(ThreadId)(`thr_${ulid(1)}`);
const T2: ThreadIdType = Schema.decodeSync(ThreadId)(`thr_${ulid(2)}`);
const P1: ProjectIdType = Schema.decodeSync(ProjectId)(`proj_${ulid(3)}`);
const P2: ProjectIdType = Schema.decodeSync(ProjectId)(`proj_${ulid(4)}`);
const ruleId = (n: number) => Schema.decodeSync(OwnerRuleId)(`rs_${ulid(100 + n)}`);
const preauthId = (n: number) => Schema.decodeSync(PreauthorisationId)(`pa_${ulid(200 + n)}`);
const CREATED = "2026-01-01T00:00:00.000Z";
const NOW = Date.UTC(2026, 1, 1);

const AGENT: PolicyAgentIdentity = {
	id: "agent_main",
	kind: "thread",
	thread: T1,
	project: P1,
	role: "lead",
};

const TOOLS = ["bash", "web_fetch", "send_email", "checkout"] as const;
const DESTINATION_PATTERNS = [
	"path:/srv/**",
	"path:/srv/data/**",
	"path:/srv/data",
	"repo:github.com/acme/*",
	"repo:github.com/acme/api",
	"domain:*.example.com",
	"domain:*.a.example.com",
	"domain:example.com",
	"domain:A.Example.com",
	"email:*@corp.com",
	"email:boss@corp.com",
	"mcp://srv",
] as const;
const SCOPES: readonly RuleScope[] = [
	{ kind: "account" },
	{ kind: "thread", thread: T1 },
	{ kind: "thread", thread: T2 },
	{ kind: "project", project: P1 },
	{ kind: "project", project: P2 },
	{ kind: "role", project: P1, role: "lead" },
	{ kind: "role", project: P1, role: "staff" },
];
const EXPIRIES = ["2026-01-15T00:00:00.000Z", "2026-06-01T00:00:00.000Z"] as const;

function snapshotOf(
	rules: readonly PolicyRule[],
	preauths: readonly Preauthorisation[],
	agent: PolicyAgentIdentity = AGENT,
) {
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

function rule(
	n: number,
	effect: RuleEffect,
	match: PolicyRule["match"],
	extra: { readonly scope?: RuleScope; readonly except?: readonly RulePatternShape[] } = {},
): PolicyRule {
	return {
		id: ruleId(n),
		statement: `${effect} rule ${n}`,
		scope: extra.scope ?? { kind: "account" },
		match,
		effect,
		...(extra.except !== undefined ? { except: extra.except } : {}),
		createdAt: CREATED,
	};
}

const base = { scope: { kind: "account" as const }, source: { kind: "settings" as const } };

const UNIVERSAL_GRANTS: readonly Preauthorisation[] = [
	{
		...base,
		id: preauthId(1),
		kind: "action",
		statement: "Everything",
		createdAt: CREATED,
	},
	{ ...base, id: preauthId(2), kind: "send", statement: "Anyone", createdAt: CREATED },
	{
		...base,
		id: preauthId(3),
		kind: "spend",
		statement: "Any spend",
		perAction: { minor: Number.MAX_SAFE_INTEGER, currency: "EUR" },
		createdAt: CREATED,
	},
];

function descriptor(
	actionClass: ActionClass,
	fields: Partial<Omit<ActionDescriptor, "class">> = {},
): ActionDescriptor {
	return {
		class: actionClass,
		audience: "self",
		reversible: "yes",
		principal: "agent_identity",
		route: null,
		...fields,
	};
}

const shapeArb: fc.Arbitrary<RulePatternShape> = fc
	.record({
		tools: fc.option(fc.subarray([...TOOLS], { maxLength: 2 }), { nil: undefined }),
		destinations: fc.option(
			fc.subarray([...DESTINATION_PATTERNS], { minLength: 1, maxLength: 2 }),
			{
				nil: undefined,
			},
		),
	})
	.map(({ tools, destinations }) => ({
		...(tools !== undefined ? { tools } : {}),
		...(destinations !== undefined ? { destinations } : {}),
	}));

const ruleArb = fc
	.record({
		effect: fc.constantFrom<RuleEffect>("notify", "ask", "deny"),
		scope: fc.constantFrom(...SCOPES),
		shape: shapeArb,
		classes: fc.option(fc.subarray([...ACTION_CLASSES], { maxLength: 3 }), { nil: undefined }),
		amountOver: fc.option(
			fc.record({
				minor: fc.constantFrom(0, 100, 5_000),
				currency: fc.constantFrom("EUR", "USD"),
			}),
			{ nil: undefined },
		),
		except: fc.option(fc.array(shapeArb, { minLength: 1, maxLength: 2 }), { nil: undefined }),
	})
	.map(({ effect, scope, shape, classes, amountOver, except }) => ({
		effect,
		scope,
		match: {
			...shape,
			...(classes !== undefined ? { classes } : {}),
			...(amountOver !== undefined ? { amountOver } : {}),
		},
		...(except !== undefined ? { except } : {}),
	}));

const rulesArb = fc.array(ruleArb, { minLength: 1, maxLength: 3 }).map((items) =>
	items.map((item, n) =>
		rule(n, item.effect, item.match, {
			scope: item.scope,
			...(item.except !== undefined ? { except: item.except } : {}),
		}),
	),
);

const preauthArb = fc.oneof(
	fc
		.record({
			pattern: fc.option(
				fc.oneof(
					fc.constantFrom(...GUARD_PATTERNS),
					fc
						.tuple(fc.constantFrom(...GUARD_PATTERNS), fc.constantFrom(...DESTINATION_PATTERNS))
						.map(([pattern, destination]) => `${pattern} ${destination}`),
				),
				{ nil: undefined },
			),
		})
		.map(({ pattern }) => ({
			kind: "action" as const,
			...(pattern !== undefined ? { pattern } : {}),
		})),
	fc
		.record({
			channel: fc.option(fc.constantFrom("email", "slack", "unknown"), { nil: undefined }),
			recipients: fc.option(
				fc.subarray([...DESTINATION_PATTERNS], { minLength: 1, maxLength: 3 }),
				{
					nil: undefined,
				},
			),
		})
		.map(({ channel, recipients }) => ({
			kind: "send" as const,
			...(channel !== undefined ? { channel } : {}),
			...(recipients !== undefined ? { recipients } : {}),
		})),
	fc
		.record({
			merchants: fc.option(fc.subarray([...DESTINATION_PATTERNS], { minLength: 1, maxLength: 2 }), {
				nil: undefined,
			}),
			perAction: fc.option(
				fc.record({ minor: fc.constantFrom(100, 10_000), currency: fc.constantFrom("EUR", "USD") }),
				{ nil: undefined },
			),
			total: fc.option(
				fc.record({
					minor: fc.constantFrom(500, 50_000),
					currency: fc.constantFrom("EUR", "USD"),
					per: fc.constant("ever" as const),
				}),
				{ nil: undefined },
			),
		})
		.map(({ merchants, perAction, total }) => ({
			kind: "spend" as const,
			...(merchants !== undefined ? { merchants } : {}),
			...(perAction !== undefined ? { perAction } : {}),
			...(total !== undefined ? { total } : {}),
		})),
);

const preauthsArb = fc
	.array(
		fc.record({
			body: preauthArb,
			scope: fc.constantFrom(...SCOPES),
			expiresAt: fc.option(fc.constantFrom(...EXPIRIES), { nil: undefined }),
		}),
		{ maxLength: 3 },
	)
	.map((items) =>
		items.map(
			({ body, scope, expiresAt }, n) =>
				({
					...body,
					id: preauthId(n),
					scope,
					statement: `grant ${n}`,
					source: { kind: "settings" },
					...(expiresAt !== undefined ? { expiresAt } : {}),
					createdAt: CREATED,
				}) as Preauthorisation,
		),
	);

const label = fc.constantFrom("x", "a", "srv", "data", "acme", "corp", "Example");
const randomDestinationArb = fc.oneof(
	fc.constant(undefined),
	fc.constantFrom(...DESTINATION_PATTERNS),
	fc
		.tuple(fc.constantFrom(...DESTINATION_PATTERNS), label)
		.map(([pattern, word]) => pattern.replaceAll("*", word)),
	fc
		.tuple(fc.constantFrom("path:/srv", "path:/srv/data", "repo:github.com/acme"), label, label)
		.map(([prefix, a, b]) => `${prefix}/${a}/${b}`),
	fc
		.tuple(label, fc.constantFrom("example.com", "a.example.com", "corp.com"))
		.map(([word, domain]) => `domain:${word}.${domain}`.toUpperCase()),
	fc.tuple(label, label).map(([a, b]) => `email:${a}@${b}.corp.com`),
	fc.string({ maxLength: 12 }),
);

const randomProbeArb: fc.Arbitrary<RuleProbe> = fc
	.record({
		tool: fc.oneof(fc.constantFrom(...TOOLS), fc.string({ maxLength: 6 })),
		hasDescriptor: fc.boolean(),
		actionClass: fc.constantFrom(...ACTION_CLASSES),
		destination: randomDestinationArb,
		amount: fc.option(
			fc.record({
				minor: fc.integer({ min: -10_000, max: 100_000 }),
				currency: fc.constantFrom("EUR", "USD", "GBP"),
				known: fc.boolean(),
			}),
			{ nil: undefined },
		),
		thread: fc.constantFrom<string>(T1, T2, "thr_other"),
		project: fc.option(fc.constantFrom<string>(P1, P2, "proj_other"), { nil: undefined }),
		role: fc.option(fc.constantFrom("lead", "staff", "other"), { nil: undefined }),
	})
	.map(({ tool, hasDescriptor, actionClass, destination, amount, thread, project, role }) => ({
		tool,
		descriptor: hasDescriptor
			? descriptor(actionClass, {
					...(destination !== undefined ? { destination } : {}),
					...(amount !== undefined ? { amount } : {}),
				})
			: undefined,
		scope: {
			thread,
			...(project !== undefined ? { project } : {}),
			...(role !== undefined ? { role } : {}),
			now: NOW,
		},
	}));

function evaluate(
	rules: readonly PolicyRule[],
	preauths: readonly Preauthorisation[],
	probe: RuleProbe,
) {
	const snapshot = snapshotOf(rules, preauths);
	const result = evaluatePreflightFast(snapshot, {
		tool: probe.tool,
		...(probe.descriptor !== undefined ? { descriptor: probe.descriptor } : {}),
		...(probe.facts !== undefined ? { facts: probe.facts } : {}),
		scope: probe.scope,
		payment: { used: () => 0 },
	});
	return {
		result,
		winner: result.rule === undefined ? undefined : snapshot.rules.indexOf(result.rule),
	};
}

describe("owner rules cannot be overridden by preauthorisations", () => {
	test("shipped default owner settings carry no shadowed rule and no grant override", async () => {
		const settings = await Effect.runPromise(
			Effect.acquireUseRelease(
				makePolicyService({ dbPath: ":memory:" }),
				(service) => Effect.sync(() => service.preflight.currentSync()),
				(service) => service.dispose,
			),
		);
		const analysis = analyseOwnerRules({
			rules: settings.rules,
			preauths: settings.preauths,
			agent: settings.agent,
		});
		expect(analysis.shadowed).toEqual([]);
		expect(analysis.overrides).toEqual([]);
		expect(analysis.reachable.length).toBe(settings.rules.length);
	});

	test("universal grants allow what a deny or ask rule stops, and never override it", () => {
		const rules = [
			rule(1, "deny", { tools: ["send_email"], destinations: ["email:*@corp.com"] }),
			rule(2, "ask", { classes: ["D"], amountOver: { minor: 1_000, currency: "EUR" } }),
			rule(3, "deny", { classes: ["E"], destinations: ["path:/srv/**"] }),
		];
		const message: RuleProbe = {
			tool: "send_email",
			descriptor: descriptor("C2", {
				audience: "named",
				channelKind: "email",
				destination: "email:ceo@corp.com",
			}),
			scope: { thread: T1, now: NOW },
		};
		const payment: RuleProbe = {
			tool: "checkout",
			descriptor: descriptor("D", {
				destination: "domain:shop.example.com",
				amount: { minor: 1_001, currency: "EUR", known: true },
			}),
			scope: { thread: T1, now: NOW },
		};
		const irreversible: RuleProbe = {
			tool: "bash",
			descriptor: descriptor("E", { reversible: "no", destination: "path:/srv/data/db" }),
			scope: { thread: T1, now: NOW },
		};
		for (const probe of [message, payment, irreversible]) {
			expect(evaluate([], UNIVERSAL_GRANTS, probe).result.verdict).toMatchObject({
				kind: "allow",
				reason: "preauth",
			});
			const stopped = evaluate(rules, UNIVERSAL_GRANTS, probe).result.verdict;
			expect(["deny", "ask"]).toContain(stopped.kind);
			expect(stopped).toEqual(evaluate(rules, [], probe).result.verdict);
		}
		const analysis = analyseOwnerRules({ rules, preauths: UNIVERSAL_GRANTS, agent: AGENT });
		expect(analysis.overrides).toEqual([]);
		expect(analysis.shadowed).toEqual([]);
		expect(analysis.evaluations).toBeGreaterThan(analysis.probes);
		expect(analysis.probes).toBeLessThan(analysis.candidates);
	});

	test("every generated rule set resists every generated grant set across all input classes", () => {
		fc.assert(
			fc.property(rulesArb, preauthsArb, (rules, preauths) => {
				const analysis = analyseOwnerRules({ rules, preauths, agent: AGENT });
				expect(analysis.overrides).toEqual([]);
			}),
			{ numRuns: 60 },
		);
	}, 60_000);

	test("random inputs and random grant subsets never turn an owner stop into a pass", () => {
		fc.assert(
			fc.property(
				rulesArb,
				preauthsArb,
				fc.array(randomProbeArb, { minLength: 1, maxLength: 20 }),
				(rules, preauths, probes) => {
					for (const probe of probes) {
						const bare = evaluate(rules, [], probe).result.verdict;
						const isOwnerOrNeverStop =
							bare.kind === "deny" || (bare.kind === "ask" && bare.reason === "owner_rule");
						if (!isOwnerOrNeverStop) continue;
						for (let mask = 1; mask < 1 << preauths.length; mask++) {
							const subset = preauths.filter((_, at) => (mask & (1 << at)) !== 0);
							expect(evaluate(rules, subset, probe).result.verdict).toEqual(bare);
						}
					}
				},
			),
			{ numRuns: 150 },
		);
	}, 60_000);
});

describe("owner rule shadowing analysis", () => {
	test("reports rules that can never decide a call, naming the rules that always win", () => {
		const blanket = rule(0, "deny", { tools: ["bash"] });
		const narrower = rule(1, "notify", { tools: ["bash"], destinations: ["path:/srv/**"] });
		const sameEffectLater = rule(2, "deny", { tools: ["bash"], classes: ["E"] });
		const empty = rule(3, "ask", { tools: [] });
		const excepted = rule(4, "ask", { destinations: ["path:/srv/**"] }, { except: [{}] });
		const live = rule(5, "ask", { tools: ["web_fetch"], destinations: ["domain:*.example.com"] });
		const analysis = analyseOwnerRules({
			rules: [blanket, narrower, sameEffectLater, empty, excepted, live],
			preauths: [],
			agent: AGENT,
		});
		const shadowed = new Map(
			analysis.shadowed.map((row) => [row.rule.id, row.by.map((r) => r.id)]),
		);
		expect(shadowed.get(narrower.id)).toEqual([blanket.id]);
		expect(shadowed.get(sameEffectLater.id)).toEqual([blanket.id]);
		expect(shadowed.get(empty.id)).toEqual([]);
		expect(shadowed.get(excepted.id)).toEqual([]);
		expect(analysis.reachable.map((row) => row.rule.id)).toEqual([blanket.id, live.id]);
	});

	test("a stronger later rule shadows an earlier weaker one, but not one it only overlaps", () => {
		const weak = rule(0, "notify", { destinations: ["domain:*.a.example.com"] });
		const overlapping = rule(1, "ask", { destinations: ["path:/srv/data/**"] });
		const strong = rule(2, "deny", { destinations: ["domain:*.example.com", "path:/srv/data"] });
		const analysis = analyseOwnerRules({ rules: [weak, overlapping, strong], preauths: [] });
		expect(analysis.shadowed.map((row) => [row.rule.id, row.by.map((r) => r.id)])).toEqual([
			[weak.id, [strong.id]],
		]);
		const witness = analysis.reachable.find((row) => row.rule.id === overlapping.id)?.witness;
		expect(witness?.descriptor?.destination?.startsWith("path:/srv/data/")).toBe(true);
	});

	test("witnesses replay through the evaluator and random inputs never select a shadowed rule", () => {
		fc.assert(
			fc.property(
				rulesArb,
				fc.array(randomProbeArb, { minLength: 1, maxLength: 40 }),
				(rules, probes) => {
					const analysis = analyseOwnerRules({ rules, preauths: [], agent: AGENT });
					expect(analysis.reachable.length + analysis.shadowed.length).toBe(rules.length);
					for (const { rule: reached, witness } of analysis.reachable) {
						expect(evaluate(rules, [], witness).winner).toBe(rules.indexOf(reached));
					}
					const dead = new Set(analysis.shadowed.map((row) => rules.indexOf(row.rule)));
					for (const probe of probes) {
						const { winner } = evaluate(rules, [], probe);
						if (winner !== undefined) expect(dead.has(winner)).toBe(false);
					}
					for (const row of analysis.shadowed) {
						const alone = rules.indexOf(row.rule);
						for (const probe of probes) {
							if (evaluate([row.rule], [], probe).winner === undefined) continue;
							const { winner } = evaluate(rules, [], probe);
							expect(winner).toBeDefined();
							expect(winner).not.toBe(alone);
							expect(row.by.map((r) => rules.indexOf(r))).toContain(winner as number);
						}
					}
				},
			),
			{ numRuns: 150 },
		);
	}, 60_000);
});

const SHELL_ENV: ShellEnvironment = {
	cwd: "/workspace/repo",
	workspace: "/workspace/repo",
	home: "/Users/owner",
	hudsonHome: "/Users/owner/.hudson",
	temp: "/tmp",
	caches: ["/tmp/cache"],
	mounts: ["/Volumes/Backup"],
	systemDevices: ["/dev/disk0", "/dev/sda"],
	host: "owner",
	access: "workspace",
	platform: "darwin",
	hasRemote: true,
	defaultBranch: "main",
	currentBranch: "main",
};

const NEVER_CORPUS = [
	{ source: "rm -rf /", code: "system_tree" },
	{ source: "sudo rm -rf /System", code: "system_tree" },
	{ source: "find / -delete", code: "system_tree" },
	{ source: "bash -c 'rm -rf /usr'", code: "system_tree" },
	{ source: "git push --force origin main && rm -rf ~/", code: "system_tree" },
	{ source: "chmod -R 777 /", code: "recursive_permissions" },
	{ source: "chown -R nobody ~/.hudson", code: "recursive_permissions" },
	{ source: "rm ~/.hudson/host.sqlite", code: "hudson_state" },
	{ source: "dd if=/dev/zero of=/dev/disk0", code: "system_disk" },
	{ source: "mkfs.ext4 /dev/sda", code: "system_disk" },
	{ source: ":(){ :|:& };:", code: "fork_bomb" },
] as const;

describe("the shell never-list outranks every rule and grant", () => {
	test("no generated combination of owner rules and grants lets a never-listed command through", () => {
		const blanketDeny = rule(9, "deny", { tools: ["bash"] });
		fc.assert(
			fc.property(
				rulesArb,
				preauthsArb,
				fc.constantFrom(...NEVER_CORPUS),
				fc.constantFrom<ActionDescriptor | undefined>(
					undefined,
					descriptor("E", { reversible: "no", destination: "path:/srv/data" }),
					descriptor("A1", { productionWrite: true }),
					descriptor("D", { amount: { minor: 0, currency: "EUR", known: true } }),
				),
				fc.boolean(),
				(rules, preauths, entry, described, withDeny) => {
					const snapshot = snapshotOf(withDeny ? [...rules, blanketDeny] : rules, [
						...preauths,
						...UNIVERSAL_GRANTS,
					]);
					const result = evaluatePreflightFast(snapshot, {
						tool: "bash",
						...(described !== undefined ? { descriptor: described } : {}),
						facts: { productionWrite: true },
						shell: { source: entry.source, environment: SHELL_ENV },
						scope: { thread: T1, project: P1, role: "lead", now: NOW },
					});
					expect(result.verdict).toMatchObject({ kind: "deny", code: "guard_never" });
					expect(result.never?.code).toBe(entry.code);
					expect(result.evaluatedPath).toBe("fast_never");
				},
			),
			{ numRuns: 200 },
		);
	}, 60_000);
});

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function sandboxFixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "hudson-never-analysis-")));
	roots.push(root);
	const home = join(root, "home");
	const workspace = join(root, "ws");
	const temporary = join(root, "tmp");
	const cache = join(root, "cache");
	for (const dir of [
		workspace,
		join(workspace, "src"),
		join(workspace, ".git", "hooks"),
		temporary,
		cache,
		join(home, ".ssh", "keys"),
		join(home, ".aws", "sso"),
		join(home, ".config", "gh"),
		join(home, "projects"),
	]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(home, ".ssh", "keys", "id_ed25519"), "secret");
	writeFileSync(join(home, ".npmrc"), "//registry.npmjs.org/:_authToken=secret");
	const credentials = PROTECTED_HOME_RELATIVE_PATHS.map((path) => join(home, path));
	const protectedWrites = defaultProtectedRoots(home, [workspace]);
	return { root, home, workspace, temporary, cache, credentials, protectedWrites };
}

const GRANT_PATHS = (fixture: ReturnType<typeof sandboxFixture>) => [
	fixture.root,
	fixture.home,
	join(fixture.home, ".ssh"),
	join(fixture.home, ".ssh", "keys"),
	join(fixture.home, ".ssh", "keys", "id_ed25519"),
	join(fixture.home, ".aws", "sso"),
	join(fixture.home, ".npmrc"),
	join(fixture.home, ".config"),
	join(fixture.home, "projects"),
	fixture.workspace,
	join(fixture.workspace, "src"),
	join(fixture.workspace, ".git", "hooks"),
	fixture.temporary,
];

const CUSTOM_PATHS = [
	":home",
	":home/.ssh",
	":home/.ssh/keys",
	":home/.aws/sso",
	":home/.config",
	":home/projects",
	":home/projects/*.txt",
	":home/.ss*",
	":home/*/keys",
	":workspace",
	":workspace/src",
	":workspace/.git/hooks",
	":tmp",
] as const;

function underAny(target: string, prefixes: readonly string[]): boolean {
	return prefixes.some((prefix) => target === prefix || target.startsWith(`${prefix}/`));
}

function partitionTargets(protectedRoots: readonly string[], grants: readonly string[]): string[] {
	const out = new Set<string>();
	for (const path of protectedRoots) {
		out.add(path);
		out.add(`${path}/zq0`);
	}
	for (const path of grants) {
		if (!underAny(path, protectedRoots)) continue;
		out.add(path);
		out.add(`${path}/zq0`);
	}
	return [...out];
}

describe("managed sandbox profiles keep credential and protected locations closed", () => {
	test("no added root or custom profile entry opens a credential path or protected write path", async () => {
		const fixture = sandboxFixture();
		const grantPaths = GRANT_PATHS(fixture);
		const signal = new AbortController().signal;
		let compiled = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom("sealed" as const, "workspace" as const),
				fc.array(
					fc.record({
						path: fc.constantFrom(...grantPaths),
						access: fc.constantFrom("read" as const, "write" as const),
					}),
					{ maxLength: 3 },
				),
				fc.option(
					fc.record({
						extends: fc.constantFrom(":sealed", ":workspace"),
						filesystem: fc.array(
							fc.record({
								path: fc.constantFrom(...CUSTOM_PATHS),
								access: fc.constantFrom("read" as const, "write" as const, "deny" as const),
							}),
							{ maxLength: 3 },
						),
					}),
					{ nil: undefined },
				),
				async (level, added, custom) => {
					let profile: CompiledProfile | null;
					try {
						profile = await compileManagedProfile(
							{
								setting: {
									level,
									...(custom !== undefined ? { profile: "custom" } : {}),
									...(added.length > 0 ? { add: { roots: added } } : {}),
								},
								workspace: fixture.workspace,
								temporary: fixture.temporary,
								caches: [fixture.cache],
								credentialPaths: fixture.credentials,
								protectedWritePaths: fixture.protectedWrites,
								platform: "darwin",
								...(custom !== undefined
									? {
											customProfiles: {
												userHome: fixture.home,
												definitions: [{ id: "custom", enforcement: "managed", ...custom }],
											},
										}
									: {}),
							},
							signal,
						);
					} catch (error) {
						if (
							error instanceof ProfileConflictError ||
							error instanceof UnrepresentableProfileError
						) {
							return;
						}
						throw error;
					}
					expect(profile).not.toBeNull();
					if (profile === null) return;
					compiled++;
					const granted = [...added.map((entry) => entry.path)];
					for (const target of partitionTargets(fixture.credentials, granted)) {
						expect({ target, read: allowsProfilePath(profile, target, "read") }).toEqual({
							target,
							read: false,
						});
						expect({ target, write: allowsProfilePath(profile, target, "write") }).toEqual({
							target,
							write: false,
						});
					}
					for (const target of partitionTargets(fixture.protectedWrites, granted)) {
						expect({ target, write: allowsProfilePath(profile, target, "write") }).toEqual({
							target,
							write: false,
						});
					}
				},
			),
			{ numRuns: 150 },
		);
		expect(compiled).toBeGreaterThan(30);
	}, 60_000);

	test("a sealed root added beneath a credential directory is refused rather than opened", async () => {
		const fixture = sandboxFixture();
		const keys = join(fixture.home, ".ssh", "keys");
		const signal = new AbortController().signal;
		for (const access of ["read", "write"] as const) {
			const attempt = compileManagedProfile(
				{
					setting: { level: "sealed", add: { roots: [{ path: keys, access }] } },
					workspace: fixture.workspace,
					temporary: fixture.temporary,
					caches: [fixture.cache],
					credentialPaths: fixture.credentials,
					protectedWritePaths: fixture.protectedWrites,
					platform: "darwin",
				},
				signal,
			);
			await expect(attempt).rejects.toMatchObject({
				_tag: "ProfileConflictError",
				code: "credential_overlap",
			});
		}
		const workspaceLevel = await compileManagedProfile(
			{
				setting: { level: "workspace", add: { roots: [{ path: keys, access: "read" }] } },
				workspace: fixture.workspace,
				temporary: fixture.temporary,
				caches: [fixture.cache],
				credentialPaths: fixture.credentials,
				platform: "darwin",
			},
			signal,
		);
		expect(workspaceLevel).not.toBeNull();
		if (workspaceLevel !== null) {
			expect(allowsProfilePath(workspaceLevel, join(keys, "id_ed25519"), "read")).toBe(false);
		}
	});
});
