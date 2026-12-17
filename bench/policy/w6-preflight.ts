import { heapStats } from "bun:jsc";
import * as Schema from "effect/Schema";
import {
	compilePolicySnapshot,
	defaultGuardSettings,
	evaluatePreflightFast,
	type PolicyRule,
	type PolicySnapshotData,
	type Preauthorisation,
	type PreflightInput,
	type ShellEnvironment,
} from "../../packages/policy/src/index.ts";
import {
	OwnerRuleId,
	PreauthorisationId,
	ProjectId,
	ThreadId,
} from "../../packages/protocol/src/ids.ts";

function makeUlid(seed: number): string {
	const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
	let value = BigInt(seed) + 1n;
	let out = "01J1";
	while (out.length < 26) {
		out += alphabet[Number(value % 32n)] ?? "0";
		value = value * 19n + 23n;
	}
	return out.slice(0, 26);
}

const PROJECT_ID = Schema.decodeSync(ProjectId)(`proj_${makeUlid(1)}`);
const THREAD_ID = Schema.decodeSync(ThreadId)(`thr_${makeUlid(2)}`);
const CREATED_AT = "2026-12-01T00:00:00.000Z";
const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");

const SHELL_ENV: ShellEnvironment = {
	cwd: "/workspace/hudson",
	workspace: "/workspace/hudson",
	home: "/Users/owner",
	hudsonHome: "/Users/owner/.hudson",
	temp: "/tmp",
	caches: ["/tmp/cache"],
	mounts: ["/Volumes/Archive"],
	systemDevices: ["/dev/disk0", "/dev/sda"],
	host: "owner",
	access: "workspace",
};

function buildRealisticRules(): readonly PolicyRule[] {
	const rules: PolicyRule[] = [];
	const toolNames = [
		"deploy_prod",
		"delete_bucket",
		"send_email",
		"post_social",
		"transfer_funds",
		"modify_dns",
		"rotate_secret",
		"drop_table",
		"publish_pkg",
		"revoke_token",
	];
	for (let i = 0; i < 20; i++) {
		const id = Schema.decodeSync(OwnerRuleId)(`rs_${makeUlid(100 + i)}`);
		const tool = toolNames[i % toolNames.length] ?? "deploy_prod";
		rules.push({
			id,
			statement: `Policy guard rule ${i + 1} for ${tool}`,
			scope: i % 3 === 0 ? { kind: "account" } : { kind: "project", project: PROJECT_ID },
			match: {
				tools: [tool],
				destinations: [`*.svc-${i % 5}.example.com`],
				...(i % 4 === 0 ? { classes: ["D", "E"] as const } : {}),
			},
			effect: i % 5 === 0 ? "deny" : i % 2 === 0 ? "ask" : "notify",
			createdAt: CREATED_AT,
		});
	}
	return rules;
}

function buildRealisticPreauths(): readonly Preauthorisation[] {
	const preauths: Preauthorisation[] = [];
	for (let i = 0; i < 10; i++) {
		const id = Schema.decodeSync(PreauthorisationId)(`pa_${makeUlid(200 + i)}`);
		if (i < 4) {
			preauths.push({
				id,
				kind: "send",
				scope: { kind: "project", project: PROJECT_ID },
				statement: `Allow team updates on channel ${i}`,
				channel: `slack-ch-${i}`,
				recipients: [`team-${i}@example.com`, `*.team-${i}.example.com`],
				source: { kind: "settings" },
				createdAt: CREATED_AT,
			});
		} else if (i < 7) {
			preauths.push({
				id,
				kind: "spend",
				scope: { kind: "account" },
				statement: `Allow cloud compute vendor ${i}`,
				merchants: [`vendor-${i}.example.com`],
				perAction: { minor: 5_000, currency: "USD" },
				source: { kind: "settings" },
				createdAt: CREATED_AT,
			});
		} else {
			preauths.push({
				id,
				kind: "action",
				scope: { kind: "thread", thread: THREAD_ID },
				statement: `Allow staging deployment ${i}`,
				pattern: `tool.irreversible staging-${i}.example.com`,
				source: { kind: "settings" },
				createdAt: CREATED_AT,
			});
		}
	}
	return preauths;
}

function buildSnapshot() {
	const data: PolicySnapshotData = {
		rev: 42,
		agent: { id: "agent_bench", kind: "thread", thread: THREAD_ID, project: PROJECT_ID },
		rules: buildRealisticRules(),
		preauths: buildRealisticPreauths(),
		guard: { ...defaultGuardSettings(["en"]), localGroups: true },
		access: {
			setting: { level: "workspace", add: { domains: ["api.github.com", "registry.npmjs.org"] } },
			selfChange: "allow",
			absent: [],
			source: "project",
			entireHost: false,
			enforcement: "managed",
		},
		sandbox: null,
		attached: true,
	};
	return compilePolicySnapshot(data);
}

function percentile(sorted: Float64Array, p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
	return sorted[idx] ?? 0;
}

function countPromiseAllocations(run: () => void): number {
	Bun.gc(true);
	const before = heapStats().objectTypeCounts.Promise ?? 0;
	run();
	const after = heapStats().objectTypeCounts.Promise ?? 0;
	return Math.max(0, after - before);
}

function buildUnflaggedToolInputs(count: number): readonly PreflightInput[] {
	const tools = ["read_file", "grep", "list_dir", "stat_file", "edit_file"];
	const inputs: PreflightInput[] = [];
	for (let i = 0; i < count; i++) {
		inputs.push({
			tool: tools[i % tools.length] ?? "read_file",
			descriptor: "internal",
			now: NOW_MS,
		});
	}
	return inputs;
}

function buildMixedDayInputs(count: number): {
	readonly inputs: readonly PreflightInput[];
	readonly isShell: readonly boolean[];
} {
	const mediumScript = [
		"set -euo pipefail",
		"mkdir -p ./dist/reports",
		...Array.from(
			{ length: 24 },
			(_, idx) => `echo "checking module_${idx} in ./packages/core/src/mod_${idx}.ts" >/dev/null`,
		),
		"git status --short && bun test --dry-run ./packages/policy/test",
	].join("\n");

	const shellTemplates = [
		"git status --short && git diff --stat",
		"ls -la packages/policy/src && wc -l packages/policy/src/*.ts",
		'for f in a b c; do echo "$f"; done',
		"mkdir -p build/out && cp package.json build/out/package.json",
		mediumScript,
	];

	const inputs: PreflightInput[] = [];
	const isShell: boolean[] = [];
	for (let i = 0; i < count; i++) {
		if (i % 4 === 0) {
			const source = shellTemplates[i % shellTemplates.length] ?? "git status";
			inputs.push({
				tool: "bash",
				shell: { source, environment: SHELL_ENV },
				now: NOW_MS,
			});
			isShell.push(true);
		} else {
			inputs.push({
				tool: i % 3 === 0 ? "edit_file" : "read_file",
				descriptor: "internal",
				now: NOW_MS,
			});
			isShell.push(false);
		}
	}
	return { inputs, isShell };
}

function main(): void {
	const snapshot = buildSnapshot();

	const fixture1Inputs = buildUnflaggedToolInputs(5_000);
	const fixture2 = buildMixedDayInputs(2_000);

	for (let round = 0; round < 3; round++) {
		for (let i = 0; i < fixture1Inputs.length; i++) {
			evaluatePreflightFast(snapshot, fixture1Inputs[i] as PreflightInput);
		}
		for (let i = 0; i < fixture2.inputs.length; i++) {
			evaluatePreflightFast(snapshot, fixture2.inputs[i] as PreflightInput);
		}
	}

	Bun.gc(true);
	const f1LatenciesUs = new Float64Array(fixture1Inputs.length);
	let f1Thenables = 0;
	for (let i = 0; i < fixture1Inputs.length; i++) {
		const input = fixture1Inputs[i] as PreflightInput;
		const t0 = Bun.nanoseconds();
		const res = evaluatePreflightFast(snapshot, input);
		const t1 = Bun.nanoseconds();
		f1LatenciesUs[i] = (t1 - t0) / 1_000;
		if ("then" in res) f1Thenables++;
	}
	const f1Sorted = Float64Array.from(f1LatenciesUs).sort();
	const f1P50Us = percentile(f1Sorted, 0.5);
	const f1P99Us = percentile(f1Sorted, 0.99);
	const f1PromiseAllocs =
		f1Thenables +
		countPromiseAllocations(() => {
			for (let i = 0; i < fixture1Inputs.length; i++) {
				evaluatePreflightFast(snapshot, fixture1Inputs[i] as PreflightInput);
			}
		});

	Bun.gc(true);
	const f2ToolLatencies: number[] = [];
	const f2ShellLatencies: number[] = [];
	let f2Thenables = 0;
	for (let i = 0; i < fixture2.inputs.length; i++) {
		const input = fixture2.inputs[i] as PreflightInput;
		const t0 = Bun.nanoseconds();
		const res = evaluatePreflightFast(snapshot, input);
		const t1 = Bun.nanoseconds();
		const us = (t1 - t0) / 1_000;
		if (fixture2.isShell[i]) {
			f2ShellLatencies.push(us);
		} else {
			f2ToolLatencies.push(us);
		}
		if ("then" in res) f2Thenables++;
	}
	const f2ToolSorted = Float64Array.from(f2ToolLatencies).sort();
	const f2ShellSorted = Float64Array.from(f2ShellLatencies).sort();
	const f2ToolP50Us = percentile(f2ToolSorted, 0.5);
	const f2ToolP99Us = percentile(f2ToolSorted, 0.99);
	const f2ShellP50Us = percentile(f2ShellSorted, 0.5);
	const f2ShellP99Us = percentile(f2ShellSorted, 0.99);
	const f2PromiseAllocs =
		f2Thenables +
		countPromiseAllocations(() => {
			for (let i = 0; i < fixture2.inputs.length; i++) {
				evaluatePreflightFast(snapshot, fixture2.inputs[i] as PreflightInput);
			}
		});

	const fixture1Pass = f1P50Us <= 1.292 && f1P99Us <= 15 && f1PromiseAllocs === 0;
	const fixture2Pass = f2ToolP99Us < 25 && f2ShellP99Us < 75 && f2PromiseAllocs === 0;
	const allPassed = fixture1Pass && fixture2Pass;

	const summary = {
		benchmark: "w6-preflight",
		rules: snapshot.rules.length,
		preauths: snapshot.preauths.length,
		fixture1_unflagged_5000: {
			calls: fixture1Inputs.length,
			p50Us: Number(f1P50Us.toFixed(3)),
			p99Us: Number(f1P99Us.toFixed(3)),
			promiseAllocations: f1PromiseAllocs,
			budgets: { p50UsMax: 1.292, p99UsMax: 15, promiseAllocationsMax: 0 },
			passed: fixture1Pass,
		},
		fixture2_mixed_2000: {
			calls: fixture2.inputs.length,
			toolCalls: f2ToolLatencies.length,
			shellCalls: f2ShellLatencies.length,
			toolP50Us: Number(f2ToolP50Us.toFixed(3)),
			toolP99Us: Number(f2ToolP99Us.toFixed(3)),
			shellP50Us: Number(f2ShellP50Us.toFixed(3)),
			shellP99Us: Number(f2ShellP99Us.toFixed(3)),
			promiseAllocations: f2PromiseAllocs,
			budgets: { toolP99UsLt: 25, shellP99UsLt: 75, promiseAllocationsMax: 0 },
			passed: fixture2Pass,
		},
		allPassed,
	};

	console.log(JSON.stringify(summary, null, 2));
	if (!allPassed) {
		process.exit(1);
	}
}

main();
