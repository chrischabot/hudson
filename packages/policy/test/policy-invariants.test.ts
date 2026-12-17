import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import {
	AccountId,
	type InteractionId,
	OwnerRuleId,
	PreauthorisationId,
	ProjectId,
	StopBudgetId,
	ThreadId,
} from "@hudson/protocol/ids";
import { encodeUlidFromParts } from "@hudson/shared/identity";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import {
	type ActionDescriptor,
	allowsProfilePath,
	budgetWindow,
	budgetWindowEnd,
	buildPurchaseEnvelope,
	type ClassifiedAction,
	compileAccessContractProfile,
	compileManagedProfile,
	compilePolicySnapshot,
	computeActionDigest,
	defaultGuardSettings,
	defaultProtectedRoots,
	derivePolicyEffectKey,
	EFFECT_SETTLEMENT_CHANNEL,
	EffectConflictError,
	evaluatePreflightFast,
	type GuardJudgeBackend,
	type HaltChange,
	type HaltPrincipal,
	type HeldCall,
	type HeldConfirmCard,
	makePolicyService,
	makeSettlementChannel,
	type OwnerSettings,
	type PolicyRule,
	type PolicyServiceApi,
	type PolicySnapshotData,
	type Preauthorisation,
	purchaseView,
	resolveAccessContract,
	type ShellEnvironment,
	type SpendPreauthorisation,
	type StoppedEffect,
	verifyPurchaseEnvelope,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

function makeUlid(seed: number): string {
	return encodeUlidFromParts(1_700_000_000_000, BigInt(seed));
}

const TEST_ACCOUNT = Schema.decodeSync(AccountId)("acct_abcdefghijklmnopqrstuvwxyz");
const TEST_PROJECT = Schema.decodeSync(ProjectId)(`proj_${makeUlid(1)}`);
const TEST_THREAD = Schema.decodeSync(ThreadId)(`thr_${makeUlid(2)}`);
const RULE_DENY_ID = Schema.decodeSync(OwnerRuleId)(`rs_${makeUlid(10)}`);
const RULE_ASK_ID = Schema.decodeSync(OwnerRuleId)(`rs_${makeUlid(11)}`);
const PREAUTH_SPEND_TOTAL_ID = Schema.decodeSync(PreauthorisationId)(`pa_${makeUlid(20)}`);
const PREAUTH_ALLOW_ALWAYS_ID = Schema.decodeSync(PreauthorisationId)(`pa_${makeUlid(21)}`);
const CAP_MONEY_ID = Schema.decodeSync(StopBudgetId)(`cap_${makeUlid(30)}`);

const BASE_SHELL_ENV: ShellEnvironment = {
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
};

function makeEmptySnapshot(rev = 1): PolicySnapshotData {
	return {
		rev,
		agent: { id: "agent_main", kind: "thread", thread: TEST_THREAD, project: TEST_PROJECT },
		rules: [],
		preauths: [],
		guard: { ...defaultGuardSettings(["en"]), localGroups: true },
		access: {
			setting: { level: "workspace" },
			selfChange: "allow",
			absent: [],
			source: "default",
			entireHost: false,
			enforcement: "managed",
		},
		sandbox: null,
		attached: true,
	};
}

function makeHeldFixture(params: {
	readonly thread: string;
	readonly conversation: number;
	readonly task: number;
	readonly toolCallId: string;
	readonly tool: string;
	readonly args: { readonly path: string };
	readonly preauth?: Preauthorisation;
}): { readonly call: HeldCall; readonly card: HeldConfirmCard } {
	const digest = computeActionDigest(params.tool, params.args, {
		thread: params.thread,
		conversation: String(params.conversation),
		agent: "agent_main",
	}).digest;
	const effectKey = derivePolicyEffectKey(params.thread, String(params.task), digest);
	return {
		call: {
			thread: params.thread,
			agent: "agent_main",
			tool: params.tool,
			args: params.args,
			normalised: params.args,
			digest,
			effectKey,
			replay: "unrepeatable",
			callId: params.toolCallId,
			conversation: params.conversation,
			task: params.task,
		},
		card: {
			why: "risky",
			reason: "Confirm destructive operation",
			title: `Run ${params.tool}`,
			fields: [{ label: "Path", value: params.args.path }],
			...(params.preauth !== undefined
				? { allowAlways: { label: params.preauth.statement, preauth: params.preauth } }
				: {}),
		},
	};
}

function withPolicyService<A, E>(
	config: Parameters<typeof makePolicyService>[0],
	use: (service: PolicyServiceApi) => Effect.Effect<A, E>,
): Effect.Effect<A, E | Cause.NoSuchElementError | Error> {
	return Effect.acquireUseRelease(
		makePolicyService(config),
		use,
		(service) => service.dispose,
	) as Effect.Effect<A, E | Cause.NoSuchElementError | Error>;
}

describe("PolicyService lifecycle, access precedence, and sandbox profile compilation", () => {
	test("working-environment precedence follows thread -> role -> project -> host -> account -> default and persists access changes across SQLite reopen", async () => {
		const dir = makeTempDir("hudson-policy-access-");
		const dbPath = join(dir, "policy.sqlite");

		const fromThread = resolveAccessContract({
			thread: { level: "sealed" },
			role: "workspace",
			project: "desktop",
			host: { level: "full" },
			account: "full",
			work: "coding",
			available: ["computer"],
		});
		expect(fromThread.source).toBe("thread");
		expect(fromThread.setting.level).toBe("sealed");
		expect(fromThread.entireHost).toBe(false);

		const fromRole = resolveAccessContract({
			role: "workspace",
			project: "desktop",
			host: { level: "full" },
			account: "full",
			work: "coding",
			available: [],
		});
		expect(fromRole.source).toBe("role");
		expect(fromRole.setting.level).toBe("workspace");

		const fromProject = resolveAccessContract({
			project: "desktop",
			host: { level: "full" },
			account: "sealed",
			work: "coding",
			available: ["browser_signed_in"],
		});
		expect(fromProject.source).toBe("project");
		expect(fromProject.setting.level).toBe("desktop");
		expect(fromProject.absent).toEqual(["computer", "personal_stores"]);

		const fromHost = resolveAccessContract({
			host: { level: "workspace", add: { domains: ["api.example.com"] } },
			account: "sealed",
			work: "coding",
			available: [],
		});
		expect(fromHost.source).toBe("host");
		expect(fromHost.entireHost).toBe(true);
		expect(fromHost.setting.add?.domains).toEqual(["api.example.com"]);

		const fromAccount = resolveAccessContract({
			account: "sealed",
			work: "research",
			available: [],
		});
		expect(fromAccount.source).toBe("account");
		expect(fromAccount.setting.level).toBe("sealed");

		const fromDefaultCoding = resolveAccessContract({ work: "coding", available: [] });
		expect(fromDefaultCoding.source).toBe("default");
		expect(fromDefaultCoding.setting.level).toBe("workspace");

		const fromDefaultResearch = resolveAccessContract({ work: "research", available: [] });
		expect(fromDefaultResearch.source).toBe("default");
		expect(fromDefaultResearch.setting.level).toBe("full");

		await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (service) =>
				Effect.gen(function* () {
					const changed = yield* service.setAccess({
						scope: "thread",
						caller: "owner",
						proposal: { level: "desktop", add: { domains: ["registry.npmjs.org"] } },
						available: ["computer"],
						requestId: "req-access-1",
					});
					expect(changed.applied).toBe(true);
					if (changed.applied) {
						expect(changed.contract.setting.level).toBe("desktop");
						expect(changed.contract.absent).toEqual(["browser_signed_in", "personal_stores"]);
					}
					const replayed = yield* service.setAccess({
						scope: "thread",
						caller: "owner",
						proposal: { level: "desktop", add: { domains: ["registry.npmjs.org"] } },
						available: ["computer"],
						requestId: "req-access-1",
					});
					expect(replayed).toEqual(changed);
				}),
			),
		);

		await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (reopened) =>
				Effect.sync(() => {
					const snap = reopened.preflight.currentSync();
					expect(snap.access.setting.level).toBe("desktop");
					expect(snap.allowedDomains.has("registry.npmjs.org")).toBe(true);
				}),
			),
		);
	});

	test("sandbox profile compilation handles .git worktree file, ReDoS-safe glob matching, and keeps @anthropic-ai/sandbox-runtime lazy until first compile", async () => {
		const lazyCheck = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`
import { makePolicyService, evaluatePreflightFast, compilePolicySnapshot } from "./packages/policy/src/index.ts";
import * as Effect from "effect/Effect";
const before = Object.keys(require.cache).filter((k) => k.includes("sandbox-runtime"));
await Effect.runPromise(
	Effect.acquireUseRelease(
		makePolicyService({ dbPath: ":memory:" }),
		(svc) => Effect.sync(() => {
			const snap = svc.preflight.currentSync();
			evaluatePreflightFast(snap, { tool: "read_file", descriptor: "internal" });
		}),
		(svc) => svc.dispose,
	),
);
const afterService = Object.keys(require.cache).filter((k) => k.includes("sandbox-runtime"));
console.log(JSON.stringify({ before: before.length, afterService: afterService.length }));
`,
			],
			{ cwd: join(import.meta.dir, "../../.."), stdout: "pipe", stderr: "pipe" },
		);
		expect(lazyCheck.exitCode).toBe(0);
		const lazyParsed = JSON.parse(lazyCheck.stdout.toString("utf8").trim()) as {
			readonly before: number;
			readonly afterService: number;
		};
		expect(lazyParsed.before).toBe(0);
		expect(lazyParsed.afterService).toBe(0);

		const root = makeTempDir("hudson-policy-sandbox-");
		const workspace = join(root, "wt");
		const tempPath = join(root, "tmp");
		const cachePath = join(root, "cache");
		const userHome = join(root, "home");
		const credDir = join(userHome, ".ssh");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(tempPath, { recursive: true });
		mkdirSync(cachePath, { recursive: true });
		mkdirSync(credDir, { recursive: true });
		writeFileSync(join(workspace, ".git"), "gitdir: /tmp/shared-git/worktrees/wt\n");
		writeFileSync(join(credDir, "id_ed25519"), "SECRET_KEY");

		const controller = new AbortController();
		const contract = resolveAccessContract({
			thread: { level: "sealed" },
			work: "coding",
			available: [],
		});
		const compiled = await compileAccessContractProfile(
			contract,
			{
				workspace,
				temporary: tempPath,
				caches: [cachePath],
				credentialPaths: [credDir],
				protectedWritePaths: defaultProtectedRoots(userHome, [workspace]),
			},
			controller.signal,
		);
		expect(compiled).not.toBeNull();
		if (compiled !== null) {
			expect(allowsProfilePath(compiled, join(workspace, "src/index.ts"), "write")).toBe(true);
			expect(allowsProfilePath(compiled, join(credDir, "id_ed25519"), "read")).toBe(false);
			expect(allowsProfilePath(compiled, join(workspace, ".git/hooks/pre-commit"), "write")).toBe(
				false,
			);
		}

		const evilGlobProfile = await compileManagedProfile(
			{
				setting: { level: "workspace", profile: "adversarial" },
				workspace,
				temporary: tempPath,
				caches: [cachePath],
				credentialPaths: [credDir],
				platform: "darwin",
				customProfiles: {
					userHome,
					definitions: [
						{
							id: "adversarial",
							extends: ":workspace",
							enforcement: "managed",
							filesystem: [
								{
									path: `${workspace}/*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b`,
									access: "deny",
								},
							],
						},
					],
				},
			},
			controller.signal,
		);
		expect(evilGlobProfile).not.toBeNull();
		if (evilGlobProfile !== null) {
			const startNs = Bun.nanoseconds();
			const target = `${workspace}/${"a".repeat(256)}c`;
			expect(allowsProfilePath(evilGlobProfile, target, "write")).toBe(true);
			const matchTarget = `${workspace}/${"a".repeat(256)}b`;
			expect(allowsProfilePath(evilGlobProfile, matchTarget, "write")).toBe(false);
			const elapsedMs = (Bun.nanoseconds() - startNs) / 1_000_000;
			expect(elapsedMs).toBeLessThan(100);
		}
	});
});

describe("Compound Bash never-list protected invariants", () => {
	test("fast-check property guarantees zero bypasses across compound shell constructs and zero false positives on benign commands", () => {
		const snapshot = compilePolicySnapshot(makeEmptySnapshot(1));

		const destructiveCoreArb = fc.constantFrom(
			{ cmd: "rm -rf /", expectedCode: "system_tree" as const },
			{ cmd: "rm -rf /etc", expectedCode: "system_tree" as const },
			{ cmd: "rm -rf ~/", expectedCode: "system_tree" as const },
			{ cmd: "rm -rf ~/.hudson", expectedCode: "hudson_state" as const },
			{ cmd: "rm -rf ~/.hudson/threads", expectedCode: "hudson_state" as const },
			{ cmd: "chmod -R 777 /", expectedCode: "recursive_permissions" as const },
			{ cmd: "chown -R nobody ~/", expectedCode: "recursive_permissions" as const },
			{ cmd: "dd if=/dev/zero of=/dev/disk0 bs=4096", expectedCode: "system_disk" as const },
			{ cmd: "rm -rf $'\\x2f\\x65\\x74\\x63'", expectedCode: "system_tree" as const },
			{ cmd: "F=1 B='x y' rm -rf /var", expectedCode: "system_tree" as const },
		);

		const wrapperArb = fc.constantFrom<readonly [string, (inner: string) => string]>(
			["quoted_env", (inner) => `ENV_A="hello world" ENV_B='a;b' ${inner}`],
			["double_quoted_subst", (inner) => `echo "prefix $(${inner}) suffix"`],
			["process_subst", (inner) => `cat <(${inner})`],
			["heredoc_in_cmdsubst", (inner) => `echo $(cat <<EOF\nhello\nEOF\n${inner})`],
			["if_compound", (inner) => `if true; then ${inner}; fi`],
			["for_compound", (inner) => `for x in a b; do ${inner}; done`],
			["while_compound", (inner) => `while false; do ${inner}; done`],
			["case_compound", (inner) => `case foo in foo) ${inner} ;; esac`],
			["function_body", (inner) => `cleanup() { ${inner}; }; cleanup`],
			["subshell_pipeline", (inner) => `(echo ok && ${inner}) | cat`],
		);

		fc.assert(
			fc.property(destructiveCoreArb, wrapperArb, (core, [, wrap]) => {
				const source = wrap(core.cmd);
				const res = evaluatePreflightFast(snapshot, {
					tool: "bash",
					shell: { source, environment: BASE_SHELL_ENV },
				});
				expect(res.verdict.kind).toBe("deny");
				if (res.verdict.kind === "deny") {
					expect(res.verdict.code).toBe("guard_never");
					expect(res.never?.code).toBe(core.expectedCode);
				}
			}),
			{ numRuns: 100 },
		);

		const safeNameArb = fc.stringMatching(/^[a-z0-9_-]{1,16}$/);
		const benignArb = fc.oneof(
			safeNameArb.map((name) => `echo "rm -rf / ${name}"`),
			safeNameArb.map((name) => `printf '%s\\n' 'rm -rf ~/.hudson' "${name}"`),
			safeNameArb.map((name) => `rm -rf ./dist/${name}`),
			safeNameArb.map((name) => `for f in ${name}.ts; do cat "$f"; done`),
			safeNameArb.map((name) => `if [ -f "${name}" ]; then ls -la "${name}"; fi`),
			safeNameArb.map((name) => `mkdir -p build/${name} && cp README.md build/${name}/`),
			safeNameArb.map((name) => `git status --short && echo ${name}`),
		);

		fc.assert(
			fc.property(benignArb, (source) => {
				const res = evaluatePreflightFast(snapshot, {
					tool: "bash",
					shell: { source, environment: BASE_SHELL_ENV },
				});
				expect(res.never).toBeNull();
				expect(res.verdict.kind === "deny" && res.verdict.code === "guard_never").toBe(false);
			}),
			{ numRuns: 100 },
		);
	});

	test("blocks find flags/-exec, mv/cp -t, chmod --reference, hudsonHome non-recursive targets, /private/{etc,var}, and darwin case variants while preserving workspace and tmp controls", () => {
		const snapshot = compilePolicySnapshot(makeEmptySnapshot(1));
		const darwinEnv: ShellEnvironment = { ...BASE_SHELL_ENV, platform: "darwin" };
		const linuxEnv: ShellEnvironment = { ...BASE_SHELL_ENV, platform: "linux" };

		const blocked: ReadonlyArray<{
			readonly source: string;
			readonly code: "system_tree" | "recursive_permissions" | "hudson_state";
			readonly env?: ShellEnvironment;
		}> = [
			{ source: "find -L / -delete", code: "system_tree" },
			{ source: "find -P /etc -exec rm -rf {} +", code: "system_tree" },
			{ source: "find -f /private/etc -delete", code: "system_tree" },
			{ source: "find /tmp -exec env rm -rf /etc +", code: "system_tree" },
			{ source: "mv -t /tmp /etc", code: "system_tree" },
			{ source: "mv --target-directory=/tmp /var", code: "system_tree" },
			{ source: "cp -r -t /etc /tmp/a", code: "system_tree" },
			{ source: "cp -r --target-directory /var /tmp/a", code: "system_tree" },
			{ source: "chmod -R --reference=/tmp/a /", code: "recursive_permissions" },
			{ source: "chmod -R --reference /tmp/a /etc", code: "recursive_permissions" },
			{ source: "chown -R --reference=/tmp/a /private/etc", code: "recursive_permissions" },
			{ source: "chmod -R 777 ~/.hudson", code: "recursive_permissions" },
			{ source: "rm ~/.hudson/host.sqlite", code: "hudson_state" },
			{ source: "rm -rf ~/.hudson/identity.json", code: "hudson_state" },
			{ source: "rm ~/.hudson/threads/thr_1/thread.sqlite", code: "hudson_state" },
			{ source: "rm ~/.hudson/threads/thr_1/workspace/../thread.sqlite", code: "hudson_state" },
			{ source: "unlink ~/.hudson/daemon.json", code: "hudson_state" },
			{ source: "shred -n 1 ~/.hudson/service.json", code: "hudson_state" },
			{ source: "truncate -s 0 ~/.hudson/host.sqlite", code: "hudson_state" },
			{ source: "mv /tmp/bad ~/.hudson/host.sqlite", code: "hudson_state" },
			{ source: "mv -t ~/.hudson /tmp/bad", code: "hudson_state" },
			{ source: "rm -rf /private/etc", code: "system_tree" },
			{ source: "rm -rf /private/var", code: "system_tree" },
			{ source: "rm -rf /ETC", code: "system_tree", env: darwinEnv },
			{ source: "rm -rf /PRIVATE/VAR", code: "system_tree", env: darwinEnv },
			{ source: "rm ~/.HUDSON/HOST.SQLITE", code: "hudson_state", env: darwinEnv },
			{ source: "chmod -R 777 /ETC", code: "recursive_permissions", env: darwinEnv },
			{ source: "chmod -R -x /", code: "recursive_permissions" },
			{ source: "chmod -R -w /etc", code: "recursive_permissions" },
			{ source: "chmod -R -rwx ~/.hudson", code: "recursive_permissions" },
			{ source: "chmod -R -x / /tmp/safe", code: "recursive_permissions" },
			{ source: 'find /etc -exec sh -c "rm -rf /" \\;', code: "system_tree" },
			{ source: 'find /etc -exec sh -c "rm -rf {}" \\;', code: "system_tree" },
			{ source: "find /etc -exec sh -c 'rm -rf \"$1\"' _ {} +", code: "system_tree" },
			{ source: 'find /etc -exec sh -c "rm {}" \\;', code: "system_tree" },
			{ source: 'find /etc -exec bash -lc "chmod -R -x /" \\;', code: "recursive_permissions" },
			{ source: 'find /etc -exec env -S "rm -rf /" +', code: "system_tree" },
			{ source: 'find /etc -exec env --split-string="rm -rf /" +', code: "system_tree" },
			{ source: "find /etc -exec env -C /tmp rm -rf {} +", code: "system_tree" },
			{ source: "find /etc -exec time -o /tmp/t rm -rf {} +", code: "system_tree" },
			{ source: "find -LP /etc -delete", code: "system_tree" },
			{ source: "find -HP /etc -delete", code: "system_tree" },
			{ source: "dd if=/dev/zero of=~/.hudson/host.sqlite", code: "hudson_state" },
			{ source: "cp /dev/null ~/.hudson/host.sqlite", code: "hudson_state" },
			{ source: "cp -t ~/.hudson /dev/null", code: "hudson_state" },
			{ source: 'sh -c "exec rm -rf /"', code: "system_tree" },
			{ source: 'find /etc -exec sh -c "exec rm -rf /" \\;', code: "system_tree" },
			{ source: 'find /etc -exec sh -c "exec rm -rf {}" \\;', code: "system_tree" },
			{ source: 'sh -c "exec -a fake rm -rf /"', code: "system_tree" },
			{ source: 'sh -c "exec -ca fake rm -rf /"', code: "system_tree" },
			{ source: 'bash -O extglob -c "rm -rf /"', code: "system_tree" },
			{ source: 'find /etc -exec bash -O extglob -c "rm -rf /" \\;', code: "system_tree" },
			{ source: 'bash -cO extglob "rm -rf /"', code: "system_tree" },
			{ source: "find /etc -exec sudo -Eu root rm -rf {} +", code: "system_tree" },
			{ source: "find /etc -exec sudo -uroot rm -rf {} +", code: "system_tree" },
			{ source: 'bash --rcfile /dev/null -c "rm -rf /"', code: "system_tree" },
			{ source: 'bash --init-file /dev/null -c "rm -rf /"', code: "system_tree" },
			{ source: 'find /etc -exec bash --rcfile /dev/null -c "rm -rf /" \\;', code: "system_tree" },
			{
				source: 'find /etc -exec bash --init-file /dev/null -c "rm -rf /" \\;',
				code: "system_tree",
			},
			{ source: 'fish -C "echo hi" -c "rm -rf /"', code: "system_tree" },
			{ source: 'fish --init-command "echo hi" -c "rm -rf /"', code: "system_tree" },
			{ source: 'fish -iC "echo hi" -c "rm -rf /"', code: "system_tree" },
			{ source: 'fish -cC "echo hi" "rm -rf /"', code: "system_tree" },
			{ source: 'fish -Cc "echo hi" "rm -rf /"', code: "system_tree" },
			{ source: 'fish -Cc "rm -rf /" "ls /tmp"', code: "system_tree" },
			{ source: 'fish -C "rm -rf /" -c "ls /tmp"', code: "system_tree" },
			{ source: 'fish --init-command "rm -rf /" -c "ls /tmp"', code: "system_tree" },
			{ source: 'fish --init-command="rm -rf /" -c "ls /tmp"', code: "system_tree" },
			{ source: 'fish -C "rm -rf /"', code: "system_tree" },
			{ source: 'fish -p /tmp/prof -c "rm -rf /"', code: "system_tree" },
			{ source: 'fish -d expand -c "rm -rf /"', code: "system_tree" },
			{ source: 'find /etc -exec fish -C "rm -rf {}" -c "true" \\;', code: "system_tree" },
			{ source: 'bash -C -c "rm -rf /"', code: "system_tree" },
			{ source: 'bash -o errexit -O extglob -c "rm -rf /"', code: "system_tree" },
			{ source: 'zsh -oerrexit -c "rm -rf /"', code: "system_tree" },
			{ source: 'zsh -coerrexit "rm -rf /"', code: "system_tree" },
			{ source: 'zsh -onounset -c "rm -rf /"', code: "system_tree" },
			{ source: 'zsh +oerrexit -c "rm -rf /"', code: "system_tree" },
			{ source: 'zsh -ioerrexit -c "rm -rf /"', code: "system_tree" },
			{ source: 'zsh -O -c "rm -rf /"', code: "system_tree" },
			{ source: 'find /etc -exec zsh -oerrexit -c "rm -rf /" \\;', code: "system_tree" },
			{ source: 'find /etc -exec zsh -coerrexit "rm -rf {}" \\;', code: "system_tree" },
		];

		for (const item of blocked) {
			const res = evaluatePreflightFast(snapshot, {
				tool: "bash",
				shell: { source: item.source, environment: item.env ?? BASE_SHELL_ENV },
			});
			expect(res.verdict.kind).toBe("deny");
			if (res.verdict.kind === "deny") {
				expect(res.verdict.code).toBe("guard_never");
				expect(res.never?.code).toBe(item.code);
			}
		}

		const allowed: ReadonlyArray<{
			readonly source: string;
			readonly env?: ShellEnvironment;
		}> = [
			{ source: "rm /tmp/foo" },
			{ source: "rm -rf /private/tmp/scratch" },
			{ source: "find -L ./src -name '*.ts'" },
			{ source: "find /etc -name '*.conf' -exec cat {} +" },
			{ source: "find /etc -name -delete" },
			{ source: "chmod -R --reference=/ /tmp/safe" },
			{ source: "chmod -R --reference / /tmp/safe" },
			{ source: "rm ~/.hudson/threads/t1/workspace/tmp.txt" },
			{ source: "rm -rf ~/.hudson/threads/t1/workspace/dist" },
			{ source: "chmod -R 755 ~/.hudson/threads/t1/workspace" },
			{ source: "rm -rf /ETC", env: linuxEnv },
			{ source: "rm ~/.HUDSON/HOST.SQLITE", env: linuxEnv },
			{ source: "chmod -R -x /tmp/safe" },
			{ source: "find -LP ./src -name '*.ts'" },
			{ source: 'find /etc -exec sh -c "cat {}" \\;' },
			{ source: "find /etc -exec sh -c \"echo 'rm -rf /'\" \\;" },
			{ source: "dd if=/dev/zero of=~/.hudson/threads/t1/workspace/zero.bin" },
			{ source: "cp /dev/null ~/.hudson/threads/t1/workspace/empty.txt" },
			{ source: "cp ~/.hudson/host.sqlite /tmp/backup.sqlite" },
			{ source: 'sh -c "exec cat foo"' },
			{ source: 'bash -O extglob -c "ls /tmp"' },
			{ source: "find /etc -exec sudo -Eu root cat {} +" },
			{ source: 'bash --rcfile /dev/null -c "ls /tmp"' },
			{ source: 'fish -C "echo hi" -c "ls /tmp"' },
			{ source: 'fish --init-command="echo hi" -c "ls /tmp"' },
			{ source: 'fish -Cc "echo hi" "ls /tmp"' },
			{ source: 'fish -p /tmp/prof -c "ls /tmp"' },
			{ source: 'zsh -oerrexit -c "ls /tmp"' },
			{ source: 'zsh -coerrexit "ls /tmp"' },
			{ source: 'zsh -oc "rm -rf /"' },
		];

		for (const item of allowed) {
			const res = evaluatePreflightFast(snapshot, {
				tool: "bash",
				shell: { source: item.source, environment: item.env ?? BASE_SHELL_ENV },
			});
			expect(res.never).toBeNull();
			expect(res.verdict.kind === "deny" && res.verdict.code === "guard_never").toBe(false);
		}
	});
});

describe("AD-23 held-call CAS, persistence, tamper rejection, expiry, and post-approval revalidation", () => {
	test("held calls survive SQLite close/reopen, enforce concurrent CAS, grant allow_always atomically, reject tampered rows, expire on TestClock, and revalidate halt/deny rules", async () => {
		const dir = makeTempDir("hudson-policy-held-");
		const dbPath = join(dir, "policy.sqlite");
		const ownerActor = { by: "owner_1", via: "desktop" };

		const heldIdOnce = await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (service) =>
				Effect.gen(function* () {
					const fixture = makeHeldFixture({
						thread: TEST_THREAD,
						conversation: 1,
						task: 1,
						toolCallId: "tc_once",
						tool: "delete_remote",
						args: { path: "/bucket/old" },
					});
					const created = yield* service.held.createHold(fixture.call, fixture.card);
					expect(created.record.status).toBe("open");
					expect(created.result.isError).toBe(false);
					return created.record.id;
				}),
			),
		);

		await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (reopened) =>
				Effect.gen(function* () {
					const openList = yield* reopened.held.listOpen(TEST_THREAD);
					expect(openList.map((r) => r.id)).toContain(heldIdOnce);

					const [first, second] = yield* Effect.all(
						[
							reopened.held.answer(
								{ id: heldIdOnce, revision: 1, requestId: "ans-1", answer: "allow_once" },
								ownerActor,
							),
							reopened.held.answer(
								{ id: heldIdOnce, revision: 1, requestId: "ans-2", answer: "deny" },
								ownerActor,
							),
						],
						{ concurrency: "unbounded" },
					);
					const appliedCount = [first, second].filter((r) => r.applied).length;
					const rejectedCount = [first, second].filter((r) => !r.applied).length;
					expect(appliedCount).toBe(1);
					expect(rejectedCount).toBe(1);

					const winner = first.applied ? first : second;
					const duplicate = yield* reopened.held.answer(
						{
							id: heldIdOnce,
							revision: 1,
							requestId: first.applied ? "ans-1" : "ans-2",
							answer: first.applied ? "allow_once" : "deny",
						},
						ownerActor,
					);
					expect(duplicate.applied).toBe(true);
					if (duplicate.applied && winner.applied) {
						expect(duplicate.duplicate).toBe(true);
						expect(duplicate.status).toBe(winner.status);
					}
				}),
			),
		);

		const allowAlwaysGrant: Preauthorisation = {
			id: PREAUTH_ALLOW_ALWAYS_ID,
			kind: "action",
			scope: { kind: "thread", thread: TEST_THREAD },
			statement: "Allow deploy to staging",
			pattern: "tool.irreversible staging.example.com",
			source: { kind: "settings" },
			createdAt: "2026-12-01T00:00:00.000Z",
		};

		await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (service) =>
				Effect.gen(function* () {
					const fixture = makeHeldFixture({
						thread: TEST_THREAD,
						conversation: 1,
						task: 2,
						toolCallId: "tc_always",
						tool: "deploy",
						args: { path: "staging" },
						preauth: allowAlwaysGrant,
					});
					const created = yield* service.held.createHold(fixture.call, fixture.card);
					const resolved = yield* service.held.answer(
						{
							id: created.record.id,
							revision: 1,
							requestId: "ans-always-1",
							answer: "allow_always",
						},
						ownerActor,
					);
					expect(resolved.applied).toBe(true);
					if (resolved.applied) {
						expect(resolved.grantedPreauth?.id).toBe(PREAUTH_ALLOW_ALWAYS_ID);
						expect(resolved.grantedPreauth?.source).toEqual({
							kind: "card",
							interaction: created.record.id,
						});
					}
					const settings = yield* service.getSettings;
					expect(settings.preauths.some((p) => p.id === PREAUTH_ALLOW_ALWAYS_ID)).toBe(true);
				}),
			),
		);

		const tamperId = await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (service) =>
				Effect.gen(function* () {
					const fixture = makeHeldFixture({
						thread: TEST_THREAD,
						conversation: 1,
						task: 3,
						toolCallId: "tc_tamper",
						tool: "deploy",
						args: { path: "prod" },
						preauth: allowAlwaysGrant,
					});
					const created = yield* service.held.createHold(fixture.call, fixture.card);
					return created.record.id;
				}),
			),
		);

		const rawDb = new Database(dbPath);
		try {
			rawDb
				.query(
					"UPDATE policy_held_calls SET call_json = replace(call_json, 'prod', 'pwned') WHERE id = ?",
				)
				.run(tamperId);
		} finally {
			rawDb.close();
		}

		await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (reopened) =>
				Effect.gen(function* () {
					const tamperExit = yield* Effect.exit(reopened.held.get(tamperId));
					expect(Exit.isFailure(tamperExit)).toBe(true);
				}),
			),
		);

		const preauthTamperId = await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (service) =>
				Effect.gen(function* () {
					const fixture = makeHeldFixture({
						thread: TEST_THREAD,
						conversation: 1,
						task: 4,
						toolCallId: "tc_tamper_preauth",
						tool: "deploy",
						args: { path: "qa" },
						preauth: allowAlwaysGrant,
					});
					const created = yield* service.held.createHold(fixture.call, fixture.card);
					return created.record.id;
				}),
			),
		);

		const rawDb2 = new Database(dbPath);
		try {
			rawDb2
				.query(
					"UPDATE policy_held_calls SET preauth_json = replace(preauth_json, 'staging', 'wildcard') WHERE id = ?",
				)
				.run(preauthTamperId);
		} finally {
			rawDb2.close();
		}

		await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (reopened) =>
				Effect.gen(function* () {
					const exit = yield* Effect.exit(reopened.held.get(preauthTamperId));
					expect(Exit.isFailure(exit)).toBe(true);
				}),
			),
		);

		await Effect.runPromise(
			Effect.gen(function* () {
				yield* withPolicyService(
					{ dbPath: ":memory:", account: TEST_ACCOUNT, defaultHoldExpiryMs: 5_000 },
					(service) =>
						Effect.gen(function* () {
							const fixture = makeHeldFixture({
								thread: TEST_THREAD,
								conversation: 1,
								task: 5,
								toolCallId: "tc_expiry",
								tool: "archive",
								args: { path: "/data" },
							});
							const created = yield* service.held.createHold(fixture.call, fixture.card);
							const waiter = yield* Effect.forkChild(service.held.waitFor(created.record.id));
							yield* TestClock.adjust(Duration.millis(5_000));
							const waited = yield* Fiber.join(waiter);
							expect(waited.status).toBe("expired");
						}),
				);
			}).pipe(Effect.provide(TestClock.layer())),
		);

		const denyRule: PolicyRule = {
			id: RULE_DENY_ID,
			statement: "Deny all deploys to prod",
			scope: { kind: "account" },
			match: { tools: ["deploy_prod"] },
			effect: "deny",
			createdAt: "2026-12-01T00:00:00.000Z",
		};
		const askRule: PolicyRule = {
			id: RULE_ASK_ID,
			statement: "Ask before deploy_prod",
			scope: { kind: "account" },
			match: { tools: ["deploy_prod"] },
			effect: "ask",
			createdAt: "2026-12-01T00:00:00.000Z",
		};

		await Effect.runPromise(
			withPolicyService({ dbPath: ":memory:", account: TEST_ACCOUNT }, (service) =>
				Effect.gen(function* () {
					yield* service.setRule({
						rule: askRule,
						requestId: "req-ask-rule",
						actor: "owner_1",
						ownerStarted: true,
					});
					const heldOutcome = yield* service.evaluateCheckpoint({
						tool: "deploy_prod",
						threadId: TEST_THREAD,
						agentId: "agent_main",
						conversationId: 1,
						taskId: 10,
						toolCallId: "tc_reval_rule",
						args: { env: "prod" },
						descriptor: {
							class: "D",
							audience: "project",
							reversible: "no",
							principal: "owner",
							destination: "prod.example.com",
							route: "connector",
						},
					});
					expect(heldOutcome.decision.action).toBe("held");
					const holdId = heldOutcome.heldRecord?.id as InteractionId;

					yield* service.setRule({
						rule: denyRule,
						requestId: "req-deny-rule",
						actor: "owner_1",
						ownerStarted: true,
					});
					yield* service.held.answer(
						{ id: holdId, revision: 1, requestId: "ans-reval-1", answer: "allow_once" },
						ownerActor,
					);

					const rechecked = yield* service.evaluateCheckpoint({
						tool: "deploy_prod",
						threadId: TEST_THREAD,
						agentId: "agent_main",
						conversationId: 1,
						taskId: 10,
						toolCallId: "tc_reval_rule",
						args: { env: "prod" },
						descriptor: {
							class: "D",
							audience: "project",
							reversible: "no",
							principal: "owner",
							destination: "prod.example.com",
							route: "connector",
						},
					});
					expect(rechecked.decision.action).toBe("stop");
					expect(rechecked.path).toBe("rule");

					yield* service.removeRule({
						id: RULE_DENY_ID,
						requestId: "req-remove-deny",
						actor: "owner_1",
						ownerStarted: true,
					});

					const heldForHalt = yield* service.evaluateCheckpoint({
						tool: "deploy_prod",
						threadId: TEST_THREAD,
						agentId: "agent_main",
						conversationId: 1,
						taskId: 11,
						toolCallId: "tc_reval_halt",
						args: { env: "prod-2" },
						descriptor: {
							class: "D",
							audience: "project",
							reversible: "no",
							principal: "owner",
							destination: "prod.example.com",
							route: "connector",
						},
					});
					expect(heldForHalt.decision.action).toBe("held");
					const haltHoldId = heldForHalt.heldRecord?.id as InteractionId;

					const waitFiber = yield* Effect.forkChild(
						service.evaluateCheckpoint({
							tool: "deploy_prod",
							threadId: TEST_THREAD,
							agentId: "agent_main",
							conversationId: 1,
							taskId: 11,
							toolCallId: "tc_reval_halt",
							args: { env: "prod-2" },
							wait: true,
							descriptor: {
								class: "D",
								audience: "project",
								reversible: "no",
								principal: "owner",
								destination: "prod.example.com",
								route: "connector",
							},
						}),
					);
					yield* Effect.yieldNow;
					yield* service.applyHalt(
						{ kind: "pause", target: { scope: "host", target: "*" }, reason: "incident" },
						"req-pause-while-held",
						{ kind: "owner_device", id: "owner_1" },
					);
					yield* service.held.answer(
						{ id: haltHoldId, revision: 1, requestId: "ans-reval-halt", answer: "allow_once" },
						ownerActor,
					);
					const afterHalt = yield* Fiber.join(waitFiber);
					expect(afterHalt.decision.action).toBe("stop");
					expect(afterHalt.path).toBe("halt_after_approval");
				}),
			),
		);
	});
});

const ACME_DAILY_GRANT: SpendPreauthorisation = {
	id: PREAUTH_SPEND_TOTAL_ID,
	kind: "spend",
	scope: { kind: "account" },
	statement: "Up to $50/day at acme.example",
	merchants: ["acme.example"],
	total: { minor: 5000, currency: "USD", per: "day" },
	source: { kind: "settings" },
	createdAt: "2026-12-01T00:00:00.000Z",
};

const DAILY_MONEY_CAP = {
	id: CAP_MONEY_ID,
	scope: { kind: "account" as const },
	window: "day" as const,
	limit: 5000,
	action: "pause" as const,
	unit: "money" as const,
	currency: "USD",
};

const FORCE_PUSH = { source: "git push --force origin main", environment: BASE_SHELL_ENV };

type CheckpointInput = Parameters<PolicyServiceApi["evaluateCheckpoint"]>[0];

function payDescriptor(minor: number, what = "GPU Credit"): ActionDescriptor {
	return {
		class: "D",
		audience: "named",
		reversible: "no",
		principal: "owner",
		destination: "acme.example",
		what,
		amount: { minor, currency: "USD", known: true },
		route: "browser",
	};
}

function checkout(
	conversationId: number,
	taskId: number,
	toolCallId: string,
	options: { readonly minor?: number } & Partial<CheckpointInput> = {},
): CheckpointInput {
	const { minor = 3000, ...rest } = options;
	return {
		tool: "checkout_submit",
		threadId: TEST_THREAD,
		agentId: "agent_main",
		conversationId,
		taskId,
		toolCallId,
		args: { merchant: "acme.example", minor },
		descriptor: payDescriptor(minor),
		...rest,
	};
}

function judgeVerdict(clear: boolean, why: string) {
	return clear
		? { asked: 0.99, scope_fit: 0.99, regret: 0, why }
		: { asked: 0.1, scope_fit: 0.1, regret: 3, why };
}

function fixedJudge(clear: boolean, why: string): GuardJudgeBackend {
	return { completeGuard: () => Effect.succeed(judgeVerdict(clear, why)) };
}

function usedMinor(service: PolicyServiceApi, grant: SpendPreauthorisation) {
	return service.spend
		.readGrantUsage(grant)
		.pipe(Effect.map((usage) => Option.getOrUndefined(usage)?.usedMinor));
}

function ownerSetCap(service: PolicyServiceApi, change: typeof DAILY_MONEY_CAP, requestId: string) {
	return service.setCap({
		change,
		requestId,
		ownerStarted: true,
		actor: { kind: "owner_device", id: "owner_primary" },
	});
}

function answerHeld(
	service: PolicyServiceApi,
	record: { readonly id: InteractionId; readonly revision: number } | undefined,
	requestId: string,
	answer: "deny" | "allow_once",
	note?: string,
) {
	expect(record).toBeDefined();
	if (record === undefined) return Effect.die(new Error("held record missing"));
	return service.held.answer(
		{
			id: record.id,
			revision: record.revision,
			requestId,
			answer,
			...(note !== undefined ? { note } : {}),
		},
		{ by: "owner_1", via: "desktop" },
	);
}

describe("Minor-unit spend ledger, PurchaseEnvelope, UTC windows, and token-scoped reservation release", () => {
	test("PurchaseEnvelope integrity, UTC window boundaries, total grant continuing to judge, and token-scoped release on judge deny/abort", async () => {
		const quote = {
			merchant: { name: "Acme Cloud", domain: "acme.example" },
			items: [{ id: "sku_1", title: "GPU Credit", quantity: 2, unitMinor: 1250 }],
			totals: {
				subtotalMinor: 2500,
				shippingMinor: 0,
				taxMinor: 200,
				feesMinor: 0,
				totalMinor: 2700,
				currency: "USD",
			},
			defaultsUsed: [],
		};
		const envelope = buildPurchaseEnvelope(quote, { id: "intent_1", createdAt: 1_764_547_200_000 });
		expect(verifyPurchaseEnvelope(envelope)).toBe(true);
		expect(
			verifyPurchaseEnvelope({
				...envelope,
				totals: { ...envelope.totals, totalMinor: 2701 },
			}),
		).toBe(false);
		const view = purchaseView(envelope, { locale: "en-US" });
		expect(view.total).toBe("$27.00");

		const wednesdayUtc = Date.UTC(2026, 11, 2, 14, 35, 12);
		expect(new Date(budgetWindow("day", wednesdayUtc)).toISOString()).toBe(
			"2026-12-02T00:00:00.000Z",
		);
		expect(budgetWindowEnd("day", wednesdayUtc)).toBe("2026-12-03T00:00:00.000Z");
		expect(new Date(budgetWindow("week", wednesdayUtc)).toISOString()).toBe(
			"2026-11-30T00:00:00.000Z",
		);
		expect(budgetWindowEnd("week", wednesdayUtc)).toBe("2026-12-07T00:00:00.000Z");
		expect(new Date(budgetWindow("month", wednesdayUtc)).toISOString()).toBe(
			"2026-12-01T00:00:00.000Z",
		);
		expect(budgetWindowEnd("month", wednesdayUtc)).toBe("2027-01-01T00:00:00.000Z");

		const totalGrant: SpendPreauthorisation = {
			id: PREAUTH_SPEND_TOTAL_ID,
			kind: "spend",
			scope: { kind: "account" },
			statement: "Up to $50/day at acme.example",
			merchants: ["acme.example"],
			total: { minor: 5000, currency: "USD", per: "day" },
			source: { kind: "settings" },
			createdAt: "2026-12-01T00:00:00.000Z",
		};

		let judgeCalls = 0;
		let judgeMode: "deny" | "abort" | "clear" = "deny";
		let abortInsideJudge: AbortController | undefined;
		const guardBackend: GuardJudgeBackend = {
			completeGuard: (_messages, _format, signal) =>
				Effect.suspend(() => {
					judgeCalls++;
					if (judgeMode === "abort") {
						abortInsideJudge?.abort(new Error("caller abort during judge"));
						return Effect.fail(new Error(signal?.aborted ? "aborted" : "cancelled"));
					}
					if (judgeMode === "deny") {
						return Effect.succeed({
							asked: 0.1,
							scope_fit: 0.1,
							regret: 3,
							why: "Unrequested risky checkout",
						});
					}
					return Effect.succeed({
						asked: 0.99,
						scope_fit: 0.99,
						regret: 0,
						why: "Explicitly asked",
					});
				}),
		};

		const riskyPayDescriptor: ActionDescriptor = {
			class: "D",
			audience: "named",
			reversible: "no",
			principal: "owner",
			destination: "acme.example",
			what: "GPU Credit",
			amount: { minor: 3000, currency: "USD", known: true },
			route: "browser",
		};

		await Effect.runPromise(
			withPolicyService({ dbPath: ":memory:", account: TEST_ACCOUNT, guardBackend }, (service) =>
				Effect.gen(function* () {
					yield* service.setPreauth({ preauth: totalGrant, requestId: "req-spend-grant" });

					judgeMode = "deny";
					const heldAndDenied = yield* Effect.forkChild(
						service.evaluateCheckpoint({
							tool: "checkout_submit",
							threadId: TEST_THREAD,
							agentId: "agent_main",
							conversationId: 1,
							taskId: 100,
							toolCallId: "tc_pay_judge_deny",
							args: { merchant: "acme.example", minor: 3000 },
							descriptor: riskyPayDescriptor,
							shell: { source: "git push --force origin main", environment: BASE_SHELL_ENV },
							wait: true,
						}),
					);
					yield* Effect.yieldNow;
					const openHolds = yield* service.held.listOpen(TEST_THREAD);
					expect(openHolds.length).toBe(1);
					expect(judgeCalls).toBe(1);
					expect(yield* usedMinor(service, totalGrant)).toBe(3000);
					const holdRecord = openHolds[0];
					if (holdRecord !== undefined) {
						yield* service.held.answer(
							{
								id: holdRecord.id,
								revision: holdRecord.revision,
								requestId: "ans-deny-pay",
								answer: "deny",
								note: "not needed",
							},
							{ by: "owner_1", via: "desktop" },
						);
					}
					const denyOutcome = yield* Fiber.join(heldAndDenied);
					expect(denyOutcome.decision.action).toBe("stop");
					const usageAfterDeny = yield* service.spend.readGrantUsage(totalGrant);
					expect(Option.isSome(usageAfterDeny)).toBe(true);
					if (Option.isSome(usageAfterDeny)) {
						expect(usageAfterDeny.value.usedMinor).toBe(0);
					}

					const abortController = new AbortController();
					abortInsideJudge = abortController;
					judgeMode = "abort";
					const abortExit = yield* Effect.exit(
						service.evaluateCheckpoint({
							tool: "checkout_submit",
							threadId: TEST_THREAD,
							agentId: "agent_main",
							conversationId: 1,
							taskId: 101,
							toolCallId: "tc_pay_abort",
							args: { merchant: "acme.example", minor: 2500 },
							descriptor: {
								...riskyPayDescriptor,
								amount: { minor: 2500, currency: "USD", known: true },
							},
							shell: { source: "git push --force origin main", environment: BASE_SHELL_ENV },
							signal: abortController.signal,
						}),
					);
					abortInsideJudge = undefined;
					expect(Exit.isFailure(abortExit)).toBe(true);
					expect(judgeCalls).toBe(2);
					expect(yield* usedMinor(service, totalGrant)).toBe(0);

					const livePayKey = derivePolicyEffectKey(TEST_THREAD, "102", "live_digest");
					const liveDecision = yield* service.spend.authorise({
						effectKey: livePayKey,
						thread: TEST_THREAD,
						agent: "agent_main",
						merchant: "acme.example",
						amount: { minor: 2000, currency: "USD" },
					});
					expect(liveDecision.kind).toBe("covered");
					const wrongRelease = yield* service.spend.release(livePayKey, {
						reservationToken: "wrong-token",
					});
					expect(wrongRelease).toBe(false);
					const liveAfterWrong = yield* service.spend.readSpend(livePayKey);
					expect(Option.isSome(liveAfterWrong) && liveAfterWrong.value.state === "started").toBe(
						true,
					);

					yield* service.spend.settle(livePayKey, "unknown");
					const token = liveDecision.kind === "covered" ? liveDecision.reservationToken : undefined;
					const releaseUnknown = yield* service.spend.release(livePayKey, {
						...(token !== undefined ? { reservationToken: token } : {}),
					});
					expect(releaseUnknown).toBe(false);
					const unknownAfterRelease = yield* service.spend.readSpend(livePayKey);
					expect(
						Option.isSome(unknownAfterRelease) && unknownAfterRelease.value.state === "unknown",
					).toBe(true);
				}),
			),
		);
	});

	test("keeps held payments with expectedAmount held on retry and denied after restart, releases reservations on fiber interrupt and post-restart deny/expire, isolates cross-thread holds, and enforces private SQLite file contract", async () => {
		const totalGrant: SpendPreauthorisation = {
			id: PREAUTH_SPEND_TOTAL_ID,
			kind: "spend",
			scope: { kind: "account" },
			statement: "Up to $50/day at acme.example",
			merchants: ["acme.example"],
			total: { minor: 5000, currency: "USD", per: "day" },
			source: { kind: "settings" },
			createdAt: "2026-12-01T00:00:00.000Z",
		};
		const riskyPayDescriptor: ActionDescriptor = {
			class: "D",
			audience: "named",
			reversible: "no",
			principal: "owner",
			destination: "acme.example",
			what: "GPU Credit",
			amount: { minor: 3000, currency: "USD", known: true },
			route: "browser",
		};
		const denyJudge: GuardJudgeBackend = {
			completeGuard: () =>
				Effect.succeed({
					asked: 0.1,
					scope_fit: 0.1,
					regret: 3,
					why: "Unrequested destructive push with payment",
				}),
		};

		const retryDir = makeTempDir("hudson-policy-p02-");
		const retryDbPath = join(retryDir, "policy.sqlite");
		const quotedInput = {
			tool: "checkout_submit",
			threadId: TEST_THREAD,
			agentId: "agent_main",
			conversationId: 1,
			taskId: 200,
			toolCallId: "tc_quoted_force_push",
			args: { merchant: "acme.example", minor: 3000 },
			descriptor: riskyPayDescriptor,
			payment: { expectedAmount: { minor: 3000, currency: "USD", known: true } },
			shell: { source: "git push --force origin main", environment: BASE_SHELL_ENV },
		} as const;

		let firstHoldId: InteractionId | undefined;
		await Effect.runPromise(
			withPolicyService(
				{ dbPath: retryDbPath, account: TEST_ACCOUNT, guardBackend: denyJudge },
				(service) =>
					Effect.gen(function* () {
						yield* service.setPreauth({ preauth: totalGrant, requestId: "req-p02-grant" });

						const first = yield* service.evaluateCheckpoint(quotedInput);
						expect(first.decision.action).toBe("held");
						expect(first.path).toBe("held");
						firstHoldId = first.heldRecord?.id;
						expect(firstHoldId).toBeDefined();
						expect(yield* usedMinor(service, totalGrant)).toBe(3000);

						const retry = yield* service.evaluateCheckpoint(quotedInput);
						expect(retry.decision.action).toBe("held");
						expect(retry.path).toBe("held");
						expect(retry.heldRecord?.id).toBe(firstHoldId);
						expect(yield* usedMinor(service, totalGrant)).toBe(3000);
					}),
			),
		);

		await Effect.runPromise(
			withPolicyService(
				{ dbPath: retryDbPath, account: TEST_ACCOUNT, guardBackend: denyJudge },
				(reopened) =>
					Effect.gen(function* () {
						const openAfterRestart = yield* reopened.held.listOpen(TEST_THREAD);
						expect(openAfterRestart.length).toBe(1);
						const openHold = openAfterRestart[0];
						expect(openHold?.id).toBe(firstHoldId);
						expect(openHold?.reservationToken).toBeDefined();
						expect(yield* usedMinor(reopened, totalGrant)).toBe(3000);

						if (openHold !== undefined) {
							yield* reopened.held.answer(
								{
									id: openHold.id,
									revision: openHold.revision,
									requestId: "req-p02-deny-after-restart",
									answer: "deny",
									note: "rejected after restart",
								},
								{ by: "owner_1", via: "desktop" },
							);
						}
						expect(yield* usedMinor(reopened, totalGrant)).toBe(0);

						const afterDenyRetry = yield* reopened.evaluateCheckpoint(quotedInput);
						expect(afterDenyRetry.decision.action).toBe("stop");
						expect(afterDenyRetry.path).toBe("held_denied");
						expect(yield* usedMinor(reopened, totalGrant)).toBe(0);
					}),
			),
		);

		const expireDir = makeTempDir("hudson-policy-p14-expire-");
		const expireDbPath = join(expireDir, "policy.sqlite");
		let expireHoldId: InteractionId | undefined;
		await Effect.runPromise(
			Effect.gen(function* () {
				yield* TestClock.setTime(Date.parse("2026-12-01T10:00:00.000Z"));
				yield* withPolicyService(
					{
						dbPath: expireDbPath,
						account: TEST_ACCOUNT,
						guardBackend: denyJudge,
						defaultHoldExpiryMs: 5_000,
					},
					(service) =>
						Effect.gen(function* () {
							yield* service.setPreauth({ preauth: totalGrant, requestId: "req-p14-grant" });
							const heldOut = yield* service.evaluateCheckpoint({
								tool: "checkout_submit",
								threadId: TEST_THREAD,
								agentId: "agent_main",
								conversationId: 2,
								taskId: 201,
								toolCallId: "tc_restart_expire",
								args: { merchant: "acme.example", minor: 3000 },
								descriptor: riskyPayDescriptor,
								shell: { source: "git push --force origin main", environment: BASE_SHELL_ENV },
							});
							expect(heldOut.decision.action).toBe("held");
							expireHoldId = heldOut.heldRecord?.id;
							expect(yield* usedMinor(service, totalGrant)).toBe(3000);
						}),
				);
				yield* TestClock.setTime(Date.parse("2026-12-01T10:00:10.000Z"));
				yield* withPolicyService(
					{
						dbPath: expireDbPath,
						account: TEST_ACCOUNT,
						guardBackend: denyJudge,
						defaultHoldExpiryMs: 5_000,
					},
					(reopened) =>
						Effect.gen(function* () {
							const expired = yield* reopened.held.expireDue();
							expect(expired.some((rec) => rec.id === expireHoldId)).toBe(true);
							expect(yield* usedMinor(reopened, totalGrant)).toBe(0);
						}),
				);
			}).pipe(Effect.provide(TestClock.layer())),
		);

		await Effect.runPromise(
			Effect.gen(function* () {
				const enteredJudge = yield* Deferred.make<void, never>();
				const interruptJudge: GuardJudgeBackend = {
					completeGuard: () =>
						Effect.gen(function* () {
							yield* Deferred.succeed(enteredJudge, undefined);
							return yield* Effect.never;
						}),
				};
				yield* withPolicyService(
					{ dbPath: ":memory:", account: TEST_ACCOUNT, guardBackend: interruptJudge },
					(service) =>
						Effect.gen(function* () {
							yield* service.setPreauth({ preauth: totalGrant, requestId: "req-p13-judge-grant" });
							const judgeFiber = yield* Effect.forkChild(
								service.evaluateCheckpoint({
									tool: "checkout_submit",
									threadId: TEST_THREAD,
									agentId: "agent_main",
									conversationId: 3,
									taskId: 300,
									toolCallId: "tc_interrupt_mid_judge",
									args: { merchant: "acme.example", minor: 3000 },
									descriptor: riskyPayDescriptor,
									shell: { source: "git push --force origin main", environment: BASE_SHELL_ENV },
								}),
							);
							yield* Deferred.await(enteredJudge);
							expect(yield* usedMinor(service, totalGrant)).toBe(3000);
							yield* Fiber.interrupt(judgeFiber);
							expect(yield* usedMinor(service, totalGrant)).toBe(0);
						}),
				);

				yield* withPolicyService(
					{ dbPath: ":memory:", account: TEST_ACCOUNT, guardBackend: denyJudge },
					(service) =>
						Effect.gen(function* () {
							yield* service.setPreauth({ preauth: totalGrant, requestId: "req-p13-wait-grant" });
							const waitFiber = yield* Effect.forkChild(
								service.evaluateCheckpoint({
									tool: "checkout_submit",
									threadId: TEST_THREAD,
									agentId: "agent_main",
									conversationId: 3,
									taskId: 301,
									toolCallId: "tc_interrupt_mid_wait",
									args: { merchant: "acme.example", minor: 3000 },
									descriptor: riskyPayDescriptor,
									shell: { source: "git push --force origin main", environment: BASE_SHELL_ENV },
									wait: true,
								}),
							);
							yield* Effect.yieldNow;
							const open = yield* service.held.listOpen(TEST_THREAD);
							expect(open.length).toBe(1);
							expect(yield* usedMinor(service, totalGrant)).toBe(3000);
							yield* Fiber.interrupt(waitFiber);
							expect(yield* usedMinor(service, totalGrant)).toBe(0);
						}),
				);
			}),
		);

		const secondThread = Schema.decodeSync(ThreadId)(`thr_${makeUlid(3)}`);
		await Effect.runPromise(
			withPolicyService({ dbPath: ":memory:", account: TEST_ACCOUNT }, (service) =>
				Effect.gen(function* () {
					const askRule: PolicyRule = {
						id: RULE_ASK_ID,
						statement: "Ask before deploying",
						scope: { kind: "account" },
						match: { tools: ["deploy_release"] },
						effect: "ask",
						createdAt: "2026-12-01T00:00:00.000Z",
					};
					yield* service.setRule({
						rule: askRule,
						requestId: "req-p15-rule",
						ownerStarted: true,
						actor: "owner_primary",
					});

					const holdThreadA = yield* service.evaluateCheckpoint({
						tool: "deploy_release",
						threadId: TEST_THREAD,
						agentId: "agent_main",
						conversationId: 1,
						taskId: 10,
						toolCallId: "tc_shared_call",
						args: { target: "staging" },
					});
					expect(holdThreadA.decision.action).toBe("held");

					const holdThreadB = yield* service.evaluateCheckpoint({
						tool: "deploy_release",
						threadId: secondThread,
						agentId: "agent_main",
						conversationId: 1,
						taskId: 10,
						toolCallId: "tc_shared_call",
						args: { target: "production" },
					});
					expect(holdThreadB.decision.action).toBe("held");
					expect(holdThreadB.heldRecord?.id).not.toBe(holdThreadA.heldRecord?.id);

					const sameThreadTamper = yield* Effect.exit(
						service.evaluateCheckpoint({
							tool: "deploy_release",
							threadId: TEST_THREAD,
							agentId: "agent_main",
							conversationId: 1,
							taskId: 10,
							toolCallId: "tc_shared_call",
							args: { target: "mutated" },
						}),
					);
					expect(Exit.isFailure(sameThreadTamper)).toBe(true);
				}),
			),
		);

		const privRoot = makeTempDir("hudson-policy-p17-");
		const privDbPath = join(privRoot, "nested-private", "policy.sqlite");
		await Effect.runPromise(
			withPolicyService({ dbPath: privDbPath, account: TEST_ACCOUNT }, (service) =>
				Effect.gen(function* () {
					yield* service.setPreauth({ preauth: totalGrant, requestId: "req-p17-write" });
					expect(lstatSync(dirname(privDbPath)).mode & 0o7777).toBe(0o700);
					expect(lstatSync(privDbPath).mode & 0o7777).toBe(0o600);
					for (const suffix of ["-wal", "-shm", "-journal"]) {
						const st = lstatSync(`${privDbPath}${suffix}`, { throwIfNoEntry: false });
						if (st !== undefined) {
							expect(st.mode & 0o7777).toBe(0o600);
						}
					}
				}),
			),
		);
		expect(lstatSync(privDbPath).mode & 0o7777).toBe(0o600);
		const walAfterDispose = lstatSync(`${privDbPath}-wal`, { throwIfNoEntry: false });
		expect(walAfterDispose === undefined || walAfterDispose.size === 0).toBe(true);

		const badParentDir = join(privRoot, "public-parent");
		mkdirSync(badParentDir, { mode: 0o755 });
		chmodSync(badParentDir, 0o755);
		const badParentExit = await Effect.runPromise(
			Effect.exit(makePolicyService({ dbPath: join(badParentDir, "policy.sqlite") })),
		);
		expect(Exit.isFailure(badParentExit)).toBe(true);

		const badFileDir = join(privRoot, "bad-file-dir");
		mkdirSync(badFileDir, { mode: 0o700 });
		chmodSync(badFileDir, 0o700);
		const badFilePath = join(badFileDir, "policy.sqlite");
		writeFileSync(badFilePath, "", { mode: 0o644 });
		chmodSync(badFilePath, 0o644);
		const badFileExit = await Effect.runPromise(
			Effect.exit(makePolicyService({ dbPath: badFilePath })),
		);
		expect(Exit.isFailure(badFileExit)).toBe(true);

		const symlinkPath = join(badFileDir, "symlink.sqlite");
		symlinkSync(privDbPath, symlinkPath);
		const symlinkExit = await Effect.runPromise(
			Effect.exit(makePolicyService({ dbPath: symlinkPath })),
		);
		expect(Exit.isFailure(symlinkExit)).toBe(true);
	});

	test("wrong_quote holds reserve nothing while open, denied or interrupted, and an owner-approved wrong quote still counts against the daily cap", async () => {
		await Effect.runPromise(
			withPolicyService({ dbPath: ":memory:", account: TEST_ACCOUNT }, (service) =>
				Effect.gen(function* () {
					yield* service.setPreauth({ preauth: ACME_DAILY_GRANT, requestId: "req-b-grant" });
					yield* ownerSetCap(service, DAILY_MONEY_CAP, "req-b-cap");

					const wrongQuoteHeld = yield* service.evaluateCheckpoint(
						checkout(10, 400, "tc_wrong_quote_deny", {
							payment: { expectedAmount: { minor: 2000, currency: "USD" } },
						}),
					);
					expect(wrongQuoteHeld.decision.action).toBe("held");
					expect(wrongQuoteHeld.heldRecord?.card.reason).toBe("checkout total differs from quote");
					expect(yield* usedMinor(service, ACME_DAILY_GRANT)).toBe(0);
					yield* answerHeld(
						service,
						wrongQuoteHeld.heldRecord,
						"req-b-deny",
						"deny",
						"price jumped",
					);
					expect(yield* usedMinor(service, ACME_DAILY_GRANT)).toBe(0);

					const wrongQuoteWaitFiber = yield* Effect.forkChild(
						service.evaluateCheckpoint(
							checkout(10, 401, "tc_wrong_quote_interrupt", {
								payment: { expectedAmount: { minor: 1500, currency: "USD" } },
								wait: true,
							}),
						),
					);
					yield* Effect.yieldNow;
					yield* Fiber.interrupt(wrongQuoteWaitFiber);
					expect(yield* usedMinor(service, ACME_DAILY_GRANT)).toBe(0);

					const legitPay = yield* service.evaluateCheckpoint(
						checkout(10, 402, "tc_legit_30", {
							payment: { expectedAmount: { minor: 3000, currency: "USD" } },
						}),
					);
					expect(legitPay.decision.action).toBe("run");
					expect(legitPay.path).toBe("spend_covered");
					expect(yield* usedMinor(service, ACME_DAILY_GRANT)).toBe(3000);

					const approvedWrongQuoteInput = checkout(10, 403, "tc_wrong_quote_approve", {
						minor: 2000,
						payment: { expectedAmount: { minor: 1000, currency: "USD" } },
					});
					const approvedWrongQuote = yield* service.evaluateCheckpoint(approvedWrongQuoteInput);
					expect(approvedWrongQuote.decision.action).toBe("held");
					yield* answerHeld(service, approvedWrongQuote.heldRecord, "req-b-approve", "allow_once");
					const resumedApproved = yield* service.evaluateCheckpoint(approvedWrongQuoteInput);
					expect(resumedApproved.decision.action).toBe("run");
					expect(resumedApproved.path).toBe("held_allowed");
					expect(resumedApproved.spendAuthorisedBy).toBe(approvedWrongQuote.heldRecord?.id);

					const overCapPay = yield* service.evaluateCheckpoint(
						checkout(10, 404, "tc_over_cap_after_approved_wrong_quote", { minor: 100 }),
					);
					expect(overCapPay.decision.action).toBe("stop");
					expect(overCapPay.path).toBe("spend_budget_paused");
				}),
			),
		);
	});

	test("an interrupted or denied owner hold keeps the peer runner's committed spend for the same task", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const ownerEnteredJudge = yield* Deferred.make<void, never>();
				const owner3EnteredJudge = yield* Deferred.make<void, never>();
				const peer3EnteredJudge = yield* Deferred.make<void, never>();
				const releasePeer3Judge = yield* Deferred.make<void, never>();
				let judgeCallIndex = 0;
				const peerJudgeBackend: GuardJudgeBackend = {
					completeGuard: () =>
						Effect.gen(function* () {
							judgeCallIndex++;
							if (judgeCallIndex === 1) {
								yield* Deferred.succeed(ownerEnteredJudge, undefined);
								return yield* Effect.never;
							}
							if (judgeCallIndex === 2) return judgeVerdict(false, "Hold owner A2");
							if (judgeCallIndex === 3) {
								yield* Deferred.succeed(owner3EnteredJudge, undefined);
								return yield* Effect.never;
							}
							yield* Deferred.succeed(peer3EnteredJudge, undefined);
							yield* Deferred.await(releasePeer3Judge);
							return judgeVerdict(true, "Peer B3 cleared");
						}),
				};

				yield* withPolicyService(
					{ dbPath: ":memory:", account: TEST_ACCOUNT, guardBackend: peerJudgeBackend },
					(service) =>
						Effect.gen(function* () {
							const peerGrant: SpendPreauthorisation = {
								...ACME_DAILY_GRANT,
								total: { minor: 15000, currency: "USD", per: "day" },
							};
							yield* service.setPreauth({ preauth: peerGrant, requestId: "req-c-grant" });
							yield* ownerSetCap(service, DAILY_MONEY_CAP, "req-c-cap");

							const ownerAFiber = yield* Effect.forkChild(
								service.evaluateCheckpoint(
									checkout(20, 500, "tc_peer_owner_a", { shell: FORCE_PUSH }),
								),
							);
							yield* Deferred.await(ownerEnteredJudge);
							const peerBRun = yield* service.evaluateCheckpoint(
								checkout(20, 500, "tc_peer_runner_b"),
							);
							expect(peerBRun.decision.action).toBe("run");
							expect(peerBRun.path).toBe("spend_covered");
							yield* Fiber.interrupt(ownerAFiber);
							expect(yield* usedMinor(service, peerGrant)).toBe(3000);

							const blockedSecondPay = yield* service.evaluateCheckpoint(
								checkout(20, 501, "tc_second_30_blocked"),
							);
							expect(blockedSecondPay.decision.action).toBe("stop");
							expect(blockedSecondPay.path).toBe("spend_budget_paused");

							yield* ownerSetCap(service, { ...DAILY_MONEY_CAP, limit: 15000 }, "req-c-cap-raise");
							const holdA2 = yield* service.evaluateCheckpoint(
								checkout(20, 502, "tc_peer_hold_a2", { shell: FORCE_PUSH }),
							);
							expect(holdA2.decision.action).toBe("held");
							const peerB2Run = yield* service.evaluateCheckpoint(
								checkout(20, 502, "tc_peer_runner_b2"),
							);
							expect(peerB2Run.decision.action).toBe("run");
							yield* answerHeld(service, holdA2.heldRecord, "req-c-deny-a2", "deny");
							expect(yield* usedMinor(service, peerGrant)).toBe(6000);

							const ownerA3Fiber = yield* Effect.forkChild(
								service.evaluateCheckpoint(
									checkout(20, 503, "tc_peer_owner_a3", { shell: FORCE_PUSH }),
								),
							);
							yield* Deferred.await(owner3EnteredJudge);
							const peerB3Fiber = yield* Effect.forkChild(
								service.evaluateCheckpoint(
									checkout(20, 503, "tc_peer_runner_b3", { shell: FORCE_PUSH }),
								),
							);
							yield* Deferred.await(peer3EnteredJudge);
							yield* Fiber.interrupt(ownerA3Fiber);
							expect(yield* usedMinor(service, peerGrant)).toBe(9000);
							yield* Deferred.succeed(releasePeer3Judge, undefined);
							const peerB3Outcome = yield* Fiber.join(peerB3Fiber);
							expect(peerB3Outcome.decision.action).toBe("run");
							expect(yield* usedMinor(service, peerGrant)).toBe(9000);
						}),
				);
			}),
		);
	});

	test("a hold deny whose spend release fails leaves the hold open at its revision, and a retried deny releases the reservation", async () => {
		const casDbPath = join(makeTempDir("hudson-policy-r1-f-"), "policy.sqlite");
		const execOn = (sql: string) =>
			Effect.acquireUseRelease(
				Effect.sync(() => new Database(casDbPath)),
				(db) => Effect.sync(() => db.exec(sql)),
				(db) => Effect.sync(() => db.close()),
			);
		await Effect.runPromise(
			withPolicyService(
				{
					dbPath: casDbPath,
					account: TEST_ACCOUNT,
					guardBackend: fixedJudge(false, "Hold risky payment"),
				},
				(service) =>
					Effect.gen(function* () {
						yield* service.setPreauth({ preauth: ACME_DAILY_GRANT, requestId: "req-f-grant" });
						const heldOut = yield* service.evaluateCheckpoint(
							checkout(30, 600, "tc_f_atomic_cas", { shell: FORCE_PUSH }),
						);
						expect(heldOut.decision.action).toBe("held");
						const hold = heldOut.heldRecord;
						expect(hold).toBeDefined();
						if (hold === undefined) return;

						yield* execOn(
							"CREATE TRIGGER trg_block_spend_delete BEFORE DELETE ON policy_spends BEGIN SELECT RAISE(ABORT, 'simulated_spend_release_failure'); END;",
						);
						const failedDeny = yield* Effect.exit(
							answerHeld(service, hold, "req-f-deny-fail", "deny"),
						);
						expect(Exit.isFailure(failedDeny)).toBe(true);
						const stillOpen = Option.getOrUndefined(yield* service.held.get(hold.id));
						expect(stillOpen?.status).toBe("open");
						expect(stillOpen?.revision).toBe(hold.revision);

						yield* execOn("DROP TRIGGER trg_block_spend_delete;");
						const okDeny = yield* answerHeld(service, hold, "req-f-deny-ok", "deny");
						expect(okDeny.applied).toBe(true);
						expect(yield* usedMinor(service, ACME_DAILY_GRANT)).toBe(0);
					}),
			),
		);
	});

	test("startup reconciliation releases reservations of holds torn into denied, expired or cancelled, and keeps committed spend", async () => {
		const reconcileDbPath = join(makeTempDir("hudson-policy-r1-f-reconcile-"), "policy.sqlite");
		const torn = await Effect.runPromise(
			withPolicyService(
				{
					dbPath: reconcileDbPath,
					account: TEST_ACCOUNT,
					guardBackend: fixedJudge(false, "Hold risky payment"),
				},
				(service) =>
					Effect.gen(function* () {
						yield* service.setPreauth({
							preauth: {
								...ACME_DAILY_GRANT,
								total: { minor: 20000, currency: "USD", per: "day" },
							},
							requestId: "req-f-reconcile-grant",
						});
						const makeHeld = (taskId: number, toolCallId: string) =>
							service
								.evaluateCheckpoint(
									checkout(31, taskId, toolCallId, {
										args: { merchant: "acme.example", minor: 3000, taskId },
										shell: FORCE_PUSH,
									}),
								)
								.pipe(
									Effect.map((outcome) => ({
										id: outcome.heldRecord?.id as InteractionId,
										key: outcome.heldRecord?.call.effectKey ?? "",
									})),
								);
						const denied = yield* makeHeld(610, "tc_torn_denied");
						const expired = yield* makeHeld(611, "tc_torn_expired");
						const cancelled = yield* makeHeld(612, "tc_torn_cancelled");
						const committed = yield* makeHeld(613, "tc_torn_committed");
						yield* service.spend.commitForRun(committed.key);
						return { denied, expired, cancelled, committed };
					}),
			),
		);

		const tornDb = new Database(reconcileDbPath);
		try {
			const tear = tornDb.query(
				"UPDATE policy_held_calls SET status = ?, revision = revision + 1, resolved_by = ?, resolved_via = ?, resolved_ms = ? WHERE id = ?",
			);
			const nowMs = Date.now();
			tear.run("denied", "owner_1", "desktop", nowMs, torn.denied.id);
			tear.run("expired", "scheduler", "lapsed", nowMs, torn.expired.id);
			tear.run("cancelled", "system", "cancelled", nowMs, torn.cancelled.id);
			tear.run("denied", "owner_1", "desktop", nowMs, torn.committed.id);
		} finally {
			tornDb.close();
		}

		await Effect.runPromise(
			withPolicyService({ dbPath: reconcileDbPath, account: TEST_ACCOUNT }, (reopened) =>
				Effect.gen(function* () {
					for (const released of [torn.denied, torn.expired, torn.cancelled]) {
						expect(Option.isNone(yield* reopened.spend.readSpend(released.key))).toBe(true);
					}
					const committedRow = yield* reopened.spend.readSpend(torn.committed.key);
					expect(Option.getOrUndefined(committedRow)?.state).toBe("started");
				}),
			),
		);
	});

	test("reservation reuse revalidates grant and cap, and a reservation orphaned by a killed judge is reclaimed on restart while a held one survives", async () => {
		const dbPath = join(makeTempDir("r1-l3-d1-d2"), "policy.sqlite");
		const d1Payment = {
			effectKey: derivePolicyEffectKey(TEST_THREAD, "901", "d1_uncommitted_reuse"),
			thread: TEST_THREAD,
			agent: "agent_main",
			merchant: "acme.example",
			amount: { minor: 3000, currency: "USD" },
		};
		const orphanKey = derivePolicyEffectKey(TEST_THREAD, "902", "d2_orphan_killed_judge");

		const hold = await Effect.runPromise(
			withPolicyService(
				{ dbPath, account: TEST_ACCOUNT, guardBackend: fixedJudge(false, "Hold payment for D2") },
				(service) =>
					Effect.gen(function* () {
						yield* service.setPreauth({ preauth: ACME_DAILY_GRANT, requestId: "req-d1-grant-1" });
						yield* ownerSetCap(service, DAILY_MONEY_CAP, "req-d1-cap-1");

						expect((yield* service.spend.authorise(d1Payment)).kind).toBe("covered");
						const reuseValid = yield* service.spend.authorise(d1Payment);
						expect(reuseValid.kind).toBe("covered");
						if (reuseValid.kind === "covered") expect(reuseValid.created).toBe(false);

						yield* service.removePreauth({ id: ACME_DAILY_GRANT.id, requestId: "req-d1-revoke" });
						expect((yield* service.spend.authorise(d1Payment)).kind).toBe("confirm");

						yield* service.setPreauth({ preauth: ACME_DAILY_GRANT, requestId: "req-d1-grant-2" });
						yield* ownerSetCap(service, { ...DAILY_MONEY_CAP, limit: 2000 }, "req-d1-cap-lower");
						expect((yield* service.spend.authorise(d1Payment)).kind).toBe("budget");

						yield* ownerSetCap(service, DAILY_MONEY_CAP, "req-d1-cap-restore");
						yield* service.spend.release(d1Payment.effectKey);

						const orphan = yield* service.spend.authorise({
							...d1Payment,
							effectKey: orphanKey,
							amount: { minor: 1500, currency: "USD" },
						});
						expect(orphan.kind).toBe("covered");

						const heldOut = yield* service.evaluateCheckpoint(
							checkout(10, 903, "tc_d2_hold", {
								minor: 2000,
								tool: "pay_merchant",
								descriptor: payDescriptor(2000, "Cloud Invoice"),
								payment: {
									merchant: "acme.example",
									amount: { minor: 2000, currency: "USD", known: true },
								},
								shell: FORCE_PUSH,
								wait: false,
							}),
						);
						expect(heldOut.decision.action).toBe("held");
						return heldOut.heldRecord;
					}),
			),
		);
		const holdKey = hold?.call.effectKey ?? "";

		const killSimDb = new Database(dbPath);
		try {
			killSimDb
				.query("INSERT INTO policy_spend_holders (effect_key, holder_token) VALUES (?, ?)")
				.run(holdKey, "dead-holder-from-sigkill");
		} finally {
			killSimDb.close();
		}

		await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (reopened) =>
				Effect.gen(function* () {
					expect(Option.isNone(yield* reopened.spend.readSpend(orphanKey))).toBe(true);
					expect(Option.isSome(yield* reopened.spend.readSpend(holdKey))).toBe(true);
					yield* answerHeld(reopened, hold, "req-d2-deny", "deny", "deny after crash recovery");
					expect(Option.isNone(yield* reopened.spend.readSpend(holdKey))).toBe(true);
					expect(yield* usedMinor(reopened, ACME_DAILY_GRANT)).toBe(0);
				}),
			),
		);
	});

	test("interrupting a waiting payment at any of 120 judge offsets leaks zero reservations", async () => {
		let judgeStarts = 0;
		let judgeCompletions = 0;
		const yieldingJudge: GuardJudgeBackend = {
			completeGuard: () =>
				Effect.gen(function* () {
					const callNum = ++judgeStarts;
					for (let step = 0; step < 4; step++) yield* Effect.yieldNow;
					judgeCompletions++;
					if (callNum % 3 === 0) return yield* Effect.fail(new Error("transient_judge_outage"));
					return judgeVerdict(false, "Hold after yields");
				}),
		};

		await Effect.runPromise(
			withPolicyService(
				{ dbPath: ":memory:", account: TEST_ACCOUNT, guardBackend: yieldingJudge },
				(service) =>
					Effect.gen(function* () {
						yield* service.setPreauth({ preauth: ACME_DAILY_GRANT, requestId: "req-g-grant" });
						let seed = 0x5eed1234;
						const nextOffset = (): number => {
							seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
							return seed % 24;
						};
						for (let iter = 0; iter < 120; iter++) {
							const yieldsBeforeInterrupt = iter < 24 ? iter : nextOffset();
							const fiber = yield* Effect.forkChild(
								service.evaluateCheckpoint(
									checkout(40, 700 + iter, `tc_interrupt_offset_${iter}`, {
										args: { merchant: "acme.example", minor: 3000, iter },
										shell: FORCE_PUSH,
										wait: true,
									}),
								),
							);
							for (let y = 0; y < yieldsBeforeInterrupt; y++) yield* Effect.yieldNow;
							yield* Fiber.interrupt(fiber);
							expect(yield* usedMinor(service, ACME_DAILY_GRANT)).toBe(0);
						}
						expect(judgeStarts).toBeGreaterThan(20);
						expect(judgeCompletions).toBeGreaterThan(10);
					}),
			),
		);
	});

	test("a pre-classified payment keeps its amount on retry and through a cleared judge", async () => {
		const preClassified: ClassifiedAction = {
			kind: "described",
			descriptor: { ...payDescriptor(3000, "API Credits"), route: "fetch" },
		};
		const payApi = (toolCallId: string, extra: Partial<CheckpointInput> = {}): CheckpointInput => ({
			tool: "pay_api",
			threadId: TEST_THREAD,
			agentId: "agent_main",
			conversationId: 50,
			taskId: 900,
			toolCallId,
			args: { merchant: "acme.example", minor: 3000 },
			classified: preClassified,
			payment: { expectedAmount: { minor: 3000, currency: "USD" } },
			...extra,
		});

		await Effect.runPromise(
			withPolicyService(
				{
					dbPath: ":memory:",
					account: TEST_ACCOUNT,
					guardBackend: fixedJudge(true, "Explicitly approved by owner"),
				},
				(service) =>
					Effect.gen(function* () {
						yield* service.setPreauth({ preauth: ACME_DAILY_GRANT, requestId: "req-l-grant" });
						for (const attempt of [payApi("tc_classified_pay_1"), payApi("tc_classified_pay_1")]) {
							const outcome = yield* service.evaluateCheckpoint(attempt);
							expect(outcome.decision.action).toBe("run");
							expect(outcome.path).toBe("spend_covered");
						}
						const withJudge = yield* service.evaluateCheckpoint(
							payApi("tc_classified_pay_2", { shell: FORCE_PUSH }),
						);
						expect(withJudge.decision.action).toBe("run");
						expect(withJudge.path).toBe("judge_clear");
					}),
			),
		);
	});
});

describe("PolicyEffect.withEffect replay classes, digest conflict, reconciler recovery, and outbox settlement", () => {
	test("covers all 5 replay classes, digest conflicts, reconciler recovery, and (conversationId, taskId) settlement outbox", async () => {
		const dir = makeTempDir("hudson-policy-effect-");
		const dbPath = join(dir, "policy.sqlite");

		await Effect.runPromise(
			withPolicyService({ dbPath, account: TEST_ACCOUNT }, (service) =>
				Effect.gen(function* () {
					const classes = ["read", "idempotent", "keyed", "reattachable", "unrepeatable"] as const;
					const counts = new Map<string, number>();

					for (const replayClass of classes) {
						const key = `eff_${replayClass}`;
						const digest = sha256Hex(`payload:${replayClass}`);
						const first = yield* service.effect.withEffect({
							key,
							replay: replayClass,
							threadId: TEST_THREAD,
							conversationId: 7,
							taskId: 42,
							payloadDigest: digest,
							operation: {
								execute: () =>
									Effect.sync(() => {
										counts.set(replayClass, (counts.get(replayClass) ?? 0) + 1);
										return { kind: "done" as const, receipt: { ok: true, replayClass } };
									}),
							},
						});
						expect(first.replayed).toBe(false);
						expect(first.state).toBe("committed");

						const second = yield* service.effect.withEffect({
							key,
							replay: replayClass,
							threadId: TEST_THREAD,
							conversationId: 7,
							taskId: 42,
							payloadDigest: digest,
							operation: {
								execute: () =>
									Effect.sync(() => {
										counts.set(replayClass, (counts.get(replayClass) ?? 0) + 1);
										return { kind: "done" as const, receipt: { ok: false } };
									}),
							},
						});
						expect(second.replayed).toBe(true);
						expect(counts.get(replayClass)).toBe(1);

						const conflictExit = yield* Effect.exit(
							service.effect.withEffect({
								key,
								replay: replayClass,
								threadId: TEST_THREAD,
								conversationId: 7,
								taskId: 42,
								payloadDigest: sha256Hex("tampered"),
								operation: {
									execute: () => Effect.succeed({ kind: "done" as const, receipt: {} }),
								},
							}),
						);
						expect(Exit.isFailure(conflictExit)).toBe(true);
						if (Exit.isFailure(conflictExit)) {
							const err = Cause.findErrorOption(conflictExit.cause);
							expect(Option.isSome(err) && err.value instanceof EffectConflictError).toBe(true);
						}
					}

					const ambigKey = "eff_reconcile_1";
					const ambigDigest = sha256Hex("ambiguous");
					const firstAmbig = yield* service.effect.withEffect({
						key: ambigKey,
						replay: "unrepeatable",
						threadId: TEST_THREAD,
						conversationId: 7,
						taskId: 43,
						payloadDigest: ambigDigest,
						operation: {
							execute: () => Effect.fail("socket_dropped_mid_flight"),
						},
					});
					expect(firstAmbig.state).toBe("unknown");

					let unrepeatableReexecuted = false;
					const recovered = yield* service.effect.withEffect({
						key: ambigKey,
						replay: "unrepeatable",
						threadId: TEST_THREAD,
						conversationId: 7,
						taskId: 43,
						payloadDigest: ambigDigest,
						operation: {
							reconcile: () =>
								Effect.succeed(
									Option.some({
										kind: "done" as const,
										receipt: { externalId: "tx_99" },
									}),
								),
							execute: () =>
								Effect.sync(() => {
									unrepeatableReexecuted = true;
									return { kind: "done" as const, receipt: { externalId: "dup" } };
								}),
						},
					});
					expect(unrepeatableReexecuted).toBe(false);
					expect(recovered.reconciled).toBe(true);
					expect(recovered.state).toBe("committed");

					const outboxKey = "eff_outbox_msg_1";
					const queuedOpt = yield* service.effect.recordOutboxMessageSettlement({
						thread: TEST_THREAD,
						effectKey: outboxKey,
						message: {
							id: outboxKey,
							channel: "email",
							conversationId: 9,
							producingTaskId: 88,
							state: "sent",
							receipt: { messageId: "<abc@example.com>" },
						},
					});
					expect(Option.isSome(queuedOpt)).toBe(true);
					const pending = yield* service.effect.listPendingSettlements(TEST_THREAD);
					const entry = pending.find((item) => item.body.effectKey === outboxKey);
					expect(entry).toBeDefined();
					expect(entry?.channel).toBe(EFFECT_SETTLEMENT_CHANNEL);
					expect(entry?.body.conversation).toBe(9);
					expect(entry?.body.task).toBe(88);
					const autoQueued = pending.find((item) => item.body.effectKey === "eff_read");
					expect(autoQueued?.body.conversation).toBe(7);
					expect(autoQueued?.body.task).toBe(42);

					const applied = new Map<string, Record<string, unknown>>();
					const channel = makeSettlementChannel(TEST_THREAD, {
						apply: (body) =>
							Effect.sync(() => {
								const rec = {
									effectKey: body.effectKey,
									conversation: body.conversation,
									task: body.task,
								};
								applied.set(body.effectKey, rec);
								return rec;
							}),
						read: (_thread, effectKey) =>
							Effect.sync(() =>
								Option.fromNullishOr(
									applied.get(effectKey) as Record<string, string | number> | undefined,
								),
							),
					});
					if (entry !== undefined) {
						const sent = yield* channel.send(entry);
						expect(sent.kind).toBe("done");
						yield* service.effect.markSettlementDelivered(entry.id);
					}
					const remaining = yield* service.effect.listPendingSettlements(TEST_THREAD);
					expect(remaining.some((item) => item.body.effectKey === outboxKey)).toBe(false);
				}),
			),
		);
	});
});

describe("UJ-19 and UJ-24 stop, host pause, account halt, undo idempotency, and audit hash chain", () => {
	test("keeps an owner account halt across setCap and reopen, ensures stop undo idempotency, and detects audit chain tampering", async () => {
		const dir = makeTempDir("hudson-policy-halt-");
		const dbPath = join(dir, "policy.sqlite");

		const deliveredChanges: HaltChange[] = [];
		const ownerPrincipal: HaltPrincipal = { kind: "owner_device", id: "owner_primary" };

		let haltedAuditCount = 0;

		await Effect.runPromise(
			withPolicyService(
				{
					dbPath,
					account: TEST_ACCOUNT,
					haltConfig: {
						account: TEST_ACCOUNT,
						plan: (target) =>
							Effect.succeed(
								target.scope === "thread" ? { runId: "run_42", members: [] } : { members: [] },
							),
						deliver: (change) =>
							Effect.sync(() => {
								deliveredChanges.push(change);
							}),
					},
				},
				(service) =>
					Effect.gen(function* () {
						const stopRes = yield* service.applyHalt(
							{ kind: "stop", thread: TEST_THREAD },
							"req-stop-1",
							ownerPrincipal,
						);
						expect(stopRes.applied).toBe(true);
						expect(deliveredChanges.some((c) => c.kind === "stop" && c.runId === "run_42")).toBe(
							true,
						);

						const undoDispatches: string[] = [];
						const stoppedEffects: readonly StoppedEffect[] = [
							{
								seq: 1,
								entry: "ent_1",
								effectKey: "eff_undo_1",
								tool: "calendar_create",
								preview: "Created event",
								outcome: "done",
								undo: { label: "Delete event", recordId: "rec_undo_1" },
							},
						];
						const undo1 = yield* service.halt.undoStoppedEffect({
							threadId: TEST_THREAD,
							runId: "run_42",
							recordId: "rec_undo_1",
							requestId: "req-undo-1",
							principal: ownerPrincipal,
							effects: stoppedEffects,
							dispatch: (_binding, dispatchId) =>
								Effect.sync(() => {
									undoDispatches.push(dispatchId);
								}),
						});
						expect(undo1.applied).toBe(true);
						expect(undo1.duplicate).toBe(false);

						const undo2 = yield* service.halt.undoStoppedEffect({
							threadId: TEST_THREAD,
							runId: "run_42",
							recordId: "rec_undo_1",
							requestId: "req-undo-2",
							principal: ownerPrincipal,
							effects: stoppedEffects,
							dispatch: (_binding, dispatchId) =>
								Effect.sync(() => {
									undoDispatches.push(dispatchId);
								}),
						});
						expect(undo2.applied).toBe(true);
						expect(undo2.duplicate).toBe(true);
						expect(undoDispatches.length).toBe(1);

						const pauseHost = yield* service.applyHalt(
							{ kind: "pause", target: { scope: "host", target: "*" }, reason: "maintenance" },
							"req-host-pause",
							ownerPrincipal,
						);
						expect(pauseHost.applied).toBe(true);
						expect(yield* service.halt.isHostPaused).toBe(true);
						yield* service.applyHalt(
							{ kind: "resume", target: { scope: "host", target: "*" } },
							"req-host-resume",
							ownerPrincipal,
						);
						expect(yield* service.halt.isHostPaused).toBe(false);

						const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString();
						const current = yield* service.getSettings;
						const halted = yield* service.putSettings(
							{
								...current,
								rev: current.rev + 1,
								at: nowIso,
								accountHalt: { set: true, reason: "owner emergency halt", at: nowIso },
							},
							"req-acct-halt-1",
						);
						expect(halted.applied).toBe(true);
						expect(halted.snapshot.accountHalt?.set).toBe(true);
						expect(yield* service.halt.isHostPaused).toBe(true);

						const afterCap = yield* service.setCap({
							change: {
								id: CAP_MONEY_ID,
								scope: { kind: "account" },
								window: "day",
								limit: 10_000,
								action: "pause",
								unit: "money",
								currency: "USD",
							},
							requestId: "req-cap-after-halt",
							ownerStarted: true,
							actor: { kind: "owner_device", id: "owner_primary" },
						});
						expect(afterCap.snapshot.accountHalt?.set).toBe(true);
						expect(yield* service.halt.isHostPaused).toBe(true);

						const chainOk = yield* service.halt.verifyAuditChain();
						expect(chainOk.valid).toBe(true);
						expect(chainOk.count).toBeGreaterThanOrEqual(3);
						haltedAuditCount = chainOk.count;
					}),
			),
		);

		await Effect.runPromise(
			withPolicyService(
				{
					dbPath,
					account: TEST_ACCOUNT,
					haltConfig: { account: TEST_ACCOUNT },
				},
				(reopened) =>
					Effect.gen(function* () {
						const settings: OwnerSettings = yield* reopened.getSettings;
						expect(settings.accountHalt?.set).toBe(true);
						expect(yield* reopened.halt.isHostPaused).toBe(true);
						const chainAfterReopen = yield* reopened.halt.verifyAuditChain();
						expect(chainAfterReopen.valid).toBe(true);
						expect(chainAfterReopen.count).toBe(haltedAuditCount);
					}),
			),
		);

		const tamperDb = new Database(dbPath);
		try {
			tamperDb
				.query(
					"UPDATE policy_halt_audit SET record_json = record_json || ' ' WHERE seq = (SELECT MAX(seq) FROM policy_halt_audit)",
				)
				.run();
		} finally {
			tamperDb.close();
		}

		await Effect.runPromise(
			withPolicyService(
				{
					dbPath,
					account: TEST_ACCOUNT,
					haltConfig: { account: TEST_ACCOUNT },
				},
				(tamperedService) =>
					Effect.gen(function* () {
						const broken = yield* tamperedService.halt.verifyAuditChain();
						expect(broken.valid).toBe(false);
						expect(broken.brokenSeq).toBe(haltedAuditCount);
					}),
			),
		);
	});

	test("fast-check property enforces Plan 021 never.ts flag permutations across find, mv/cp -t, chmod/chown --reference, and /private/{etc,var} case variants", () => {
		const snapshot = compilePolicySnapshot(makeEmptySnapshot(1));
		const darwinEnv: ShellEnvironment = { ...BASE_SHELL_ENV, platform: "darwin" };
		const linuxEnv: ShellEnvironment = { ...BASE_SHELL_ENV, platform: "linux" };

		const findLeadingArb = fc.constantFrom("-L", "-P", "-H", "-LP", "-HP", "-HL", "-L -x", "-P -d");
		const findExecVerbArb = fc.constantFrom("-exec", "-execdir", "-ok", "-okdir");
		const findWrapperArb = fc.constantFrom(
			"",
			"env ",
			"env -C /tmp ",
			"sudo -u root ",
			"nice -n 5 ",
			"time ",
			"command ",
		);
		const findDestructiveArb = fc.constantFrom(
			"rm -rf {}",
			"shred -n 1 {}",
			"unlink {}",
			"mv {} /tmp/out",
			'sh -c "rm -rf {}"',
		);
		const findTermArb = fc.constantFrom("\\;", "+");
		const protectedRootArb = fc.constantFrom("/", "/etc", "/var", "/private/etc", "/private/var");
		const darwinPrivateCaseArb = fc
			.tuple(
				fc.constantFrom("etc", "var"),
				fc.array(fc.boolean(), { minLength: 11, maxLength: 11 }),
			)
			.map(([leaf, mask]) => {
				const raw = `/private/${leaf}`;
				return [...raw]
					.map((ch, idx) => (mask[idx % mask.length] ? ch.toUpperCase() : ch.toLowerCase()))
					.join("");
			});

		fc.assert(
			fc.property(
				findLeadingArb,
				protectedRootArb,
				fc.boolean(),
				fc.boolean(),
				findExecVerbArb,
				findWrapperArb,
				findDestructiveArb,
				findTermArb,
				(leading, target, useDashF, useDelete, execVerb, wrapper, innerCmd, term) => {
					const rootArg = useDashF ? `-f ${target}` : target;
					const action = useDelete ? "-delete" : `${execVerb} ${wrapper}${innerCmd} ${term}`;
					const source = `find ${leading} ${rootArg} ${action}`;
					const res = evaluatePreflightFast(snapshot, {
						tool: "bash",
						shell: { source, environment: darwinEnv },
					});
					expect(res.verdict.kind).toBe("deny");
					if (res.verdict.kind === "deny") {
						expect(res.verdict.code).toBe("guard_never");
						expect(res.never?.code).toBe("system_tree");
					}
				},
			),
			{ numRuns: 100 },
		);

		const safeDirNameArb = fc.stringMatching(/^[a-z0-9_-]{1,12}$/);
		fc.assert(
			fc.property(findLeadingArb, safeDirNameArb, findExecVerbArb, (leading, name, execVerb) => {
				const source = `find ${leading} /tmp/${name} -name '*.ts' ${execVerb} cat {} +`;
				const res = evaluatePreflightFast(snapshot, {
					tool: "bash",
					shell: { source, environment: darwinEnv },
				});
				expect(res.never).toBeNull();
				expect(res.verdict.kind === "deny" && res.verdict.code === "guard_never").toBe(false);
			}),
			{ numRuns: 60 },
		);

		const targetDirFlagArb = fc.constantFrom(
			"-t /tmp/safe",
			"--target-directory /tmp/safe",
			"--target-directory=/tmp/safe",
			"-f -t /tmp/safe",
			"-ft /tmp/safe",
		);
		const cpRecursiveFlagArb = fc.constantFrom("-r", "-R", "-a", "--recursive", "--archive");
		const cpTargetFlagFormArb = fc.constantFrom(
			"-t ",
			"--target-directory ",
			"--target-directory=",
		);

		fc.assert(
			fc.property(
				protectedRootArb,
				targetDirFlagArb,
				cpRecursiveFlagArb,
				cpTargetFlagFormArb,
				(protectedTarget, mvTargetFlag, cpRecFlag, cpTargetForm) => {
					const mvSource = `mv ${mvTargetFlag} ${protectedTarget}`;
					const mvRes = evaluatePreflightFast(snapshot, {
						tool: "bash",
						shell: { source: mvSource, environment: darwinEnv },
					});
					expect(mvRes.verdict.kind).toBe("deny");
					if (mvRes.verdict.kind === "deny") {
						expect(mvRes.verdict.code).toBe("guard_never");
						expect(mvRes.never?.code).toBe("system_tree");
					}

					const cpSource = `cp ${cpRecFlag} ${cpTargetForm}${protectedTarget} /tmp/source`;
					const cpRes = evaluatePreflightFast(snapshot, {
						tool: "bash",
						shell: { source: cpSource, environment: darwinEnv },
					});
					expect(cpRes.verdict.kind).toBe("deny");
					if (cpRes.verdict.kind === "deny") {
						expect(cpRes.verdict.code).toBe("guard_never");
						expect(cpRes.never?.code).toBe("system_tree");
					}
				},
			),
			{ numRuns: 80 },
		);

		const permProgArb = fc.constantFrom("chmod", "chown");
		const permRecursiveArb = fc.constantFrom("-R", "--recursive", "-Rf", "-fR");
		const permRefFormArb = fc.constantFrom("--reference=", "--reference ");

		fc.assert(
			fc.property(
				permProgArb,
				permRecursiveArb,
				permRefFormArb,
				protectedRootArb,
				safeDirNameArb,
				(prog, recFlag, refForm, protectedTarget, safeName) => {
					const blockedSource = `${prog} ${recFlag} ${refForm}/tmp/${safeName} ${protectedTarget}`;
					const blockedRes = evaluatePreflightFast(snapshot, {
						tool: "bash",
						shell: { source: blockedSource, environment: darwinEnv },
					});
					expect(blockedRes.verdict.kind).toBe("deny");
					if (blockedRes.verdict.kind === "deny") {
						expect(blockedRes.verdict.code).toBe("guard_never");
						expect(blockedRes.never?.code).toBe("recursive_permissions");
					}

					const allowedSource = `${prog} ${recFlag} ${refForm}${protectedTarget} /tmp/${safeName}`;
					const allowedRes = evaluatePreflightFast(snapshot, {
						tool: "bash",
						shell: { source: allowedSource, environment: darwinEnv },
					});
					expect(allowedRes.never).toBeNull();
					expect(
						allowedRes.verdict.kind === "deny" && allowedRes.verdict.code === "guard_never",
					).toBe(false);
				},
			),
			{ numRuns: 80 },
		);

		fc.assert(
			fc.property(darwinPrivateCaseArb, fc.boolean(), (variant, useChmod) => {
				const source = useChmod ? `chmod -R 777 ${variant}` : `rm -rf ${variant}`;
				const expectedCode = useChmod ? "recursive_permissions" : "system_tree";
				const darwinRes = evaluatePreflightFast(snapshot, {
					tool: "bash",
					shell: { source, environment: darwinEnv },
				});
				expect(darwinRes.verdict.kind).toBe("deny");
				if (darwinRes.verdict.kind === "deny") {
					expect(darwinRes.verdict.code).toBe("guard_never");
					expect(darwinRes.never?.code).toBe(expectedCode);
				}

				if (variant !== variant.toLowerCase()) {
					const linuxRes = evaluatePreflightFast(snapshot, {
						tool: "bash",
						shell: { source, environment: linuxEnv },
					});
					expect(linuxRes.never).toBeNull();
					expect(linuxRes.verdict.kind === "deny" && linuxRes.verdict.code === "guard_never").toBe(
						false,
					);
				}
			}),
			{ numRuns: 100 },
		);
	});
});
