import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import { ensureHostLayoutSync } from "@hudson/host/layout";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import {
	bpVersion,
	hubSubprotocol,
	rpVersion,
	sspMajor,
	sspMinMinor,
	sspMinor,
} from "@hudson/protocol/version";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import { openThreadJournal } from "@hudson/store/journal";
import { acquireThreadLock } from "@hudson/store/lock";
import { makeRecoveryService } from "@hudson/store/recovery";
import { openSqliteDatabase } from "@hudson/store/sqlite";

import * as Effect from "effect/Effect";
import {
	auditGlobalRing6AZeroReactClosure,
	BASELINE_CLI_ROOT_VERBS,
	CLI_EXIT_CODES,
	CLI_ROOT_SWITCHES,
	generateRing6ABaselineReceipt,
	HUDSON_CLI_PROTOCOL_SUMMARY,
	measureCliVersionLatency,
	parseCommand,
	RUNNER_MAINT_OPERATIONS,
	resolvePackagedToolboxPaths,
	runChildPipe,
	runCli,
	type runW8CrossSurfaceBenchmark,
	verifyOfflineEmptyPathPackagedSmoke,
} from "../src/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

function captureCli(
	argv: readonly string[],
	options?: {
		readonly stdin?: Uint8Array | string;
		readonly env?: NodeJS.ProcessEnv;
		readonly cwd?: string;
		readonly isTty?: boolean;
	},
): Promise<{
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly stdoutBytes: Uint8Array;
	readonly stderrBytes: Uint8Array;
}> {
	const outChunks: Uint8Array[] = [];
	const errChunks: Uint8Array[] = [];
	const encoder = new TextEncoder();

	const concat = (chunks: readonly Uint8Array[]): Uint8Array => {
		let total = 0;
		for (const c of chunks) total += c.byteLength;
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const c of chunks) {
			merged.set(c, offset);
			offset += c.byteLength;
		}
		return merged;
	};

	return runCli(argv, {
		stdin: options?.stdin ?? new Uint8Array(0),
		stdout: (chunk) => {
			outChunks.push(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
		},
		stderr: (chunk) => {
			errChunks.push(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
		},
		...(options?.env !== undefined ? { env: options.env } : {}),
		...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
		isTty: options?.isTty ?? false,
	}).then((exitCode) => {
		const stdoutBytes = concat(outChunks);
		const stderrBytes = concat(errChunks);
		const decoder = new TextDecoder();
		return {
			exitCode,
			stdout: decoder.decode(stdoutBytes),
			stderr: decoder.decode(stderrBytes),
			stdoutBytes,
			stderrBytes,
		};
	});
}

async function seedLocalThread(params: {
	readonly threadDir: string;
	readonly threadId: string;
	readonly hostId: string;
	readonly runnerInstanceId: string;
	readonly title: string;
}): Promise<void> {
	ensurePrivateDirectorySync(params.threadDir, { recursive: true });
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: params.threadDir,
					runner: {
						hostId: params.hostId,
						runnerInstanceId: params.runnerInstanceId,
						runnerVersion: "0.1.0",
					},
					create: true,
					init: {
						threadId: params.threadId,
						kind: "direct",
						lifecycle: "active",
						title: params.title,
						titleSource: "owner",
						role: "assistant",
						compactionProfile: "standard",
						accessJson: JSON.stringify({ mode: "workspace" }),
						hostId: params.hostId,
						placementEpoch: 1,
						placementState: "active",
						createdMs: 1_760_000_000_000,
						updatedMs: 1_760_000_000_000,
					},
					skipDirtyPreflight: true,
				});
				yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							headEntryId: "self",
							createdMs: 1_760_000_000_100,
							payloadJson: JSON.stringify({ role: "user", text: "Seeded user prompt" }),
						},
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "assistant",
							headEntryId: "self",
							createdMs: 1_760_000_000_200,
							payloadJson: JSON.stringify({ role: "assistant", text: "Seeded assistant reply" }),
						},
					],
					() => undefined,
				);
				yield* journal.finish;
			}),
		),
	);
}

const startupMeasurements = (report: Awaited<ReturnType<typeof measureCliVersionLatency>>) => ({
	source: [report.source.p50Ms, report.source.p95Ms],
	compiled: [report.compiled.p50Ms, report.compiled.p95Ms],
	limits: [report.p50BudgetMs, report.p95BudgetMs],
	coldClosure: report.tuiExcludedFromColdClosure,
	load: loadavg(),
});

describe("Ring 6A CLI Invariants, Runner Maintenance, Lazy TUI, Doctor, W8 & Global 0-React Closure", () => {
	test("1. Exact 44 root verbs + 3 switches parity, exit 64 on `hudson version`, and fast cold-start without loading @hudson/ui-tui", async () => {
		const siteRefUrl = pathToFileURL(resolve(REPO_ROOT, "apps/site/src/reference.ts")).href;
		const siteRef = (await import(siteRefUrl)) as {
			readonly CLI_COMMANDS: readonly { readonly name: string }[];
			readonly CLI_SWITCHES: readonly { readonly flag: string }[];
		};

		const siteVerbNames: string[] = [...siteRef.CLI_COMMANDS.map((c) => c.name)].sort();
		const cliVerbNames: string[] = [...BASELINE_CLI_ROOT_VERBS].sort();
		expect(BASELINE_CLI_ROOT_VERBS.length).toBe(44);
		expect(cliVerbNames).toEqual(siteVerbNames);

		expect(CLI_ROOT_SWITCHES).toEqual(["-h", "--help", "--version"]);
		expect([...(CLI_ROOT_SWITCHES as readonly string[])].sort()).toEqual(
			[...siteRef.CLI_SWITCHES.map((s) => s.flag)].sort(),
		);

		expect(Number(HUDSON_CLI_PROTOCOL_SUMMARY.sspMajor)).toBe(sspMajor);
		expect(Number(HUDSON_CLI_PROTOCOL_SUMMARY.sspMinor)).toBe(sspMinor);
		expect(Number(HUDSON_CLI_PROTOCOL_SUMMARY.sspMinMinor)).toBe(sspMinMinor);
		expect(HUDSON_CLI_PROTOCOL_SUMMARY.rpVersion).toBe(rpVersion);
		expect(HUDSON_CLI_PROTOCOL_SUMMARY.bpVersion).toBe(bpVersion);
		expect(HUDSON_CLI_PROTOCOL_SUMMARY.hubSubprotocol).toBe(hubSubprotocol);
		expect(CLI_EXIT_CODES.clean).toBe(processExitCodes.clean);
		expect(CLI_EXIT_CODES.usage).toBe(processExitCodes.usage);
		expect(CLI_EXIT_CODES.storageFailure).toBe(processExitCodes.storageFailure);
		expect(CLI_EXIT_CODES.threadLocked).toBe(processExitCodes.threadLocked);
		expect(CLI_EXIT_CODES.incompatible).toBe(processExitCodes.incompatible);

		const vText = await captureCli(["--version"]);
		expect(vText.exitCode).toBe(0);
		expect(vText.stdout).toContain("Hudson 0.1.0");
		expect(vText.stderr).toBe("");

		const vJson = await captureCli(["--version", "--json"]);
		expect(vJson.exitCode).toBe(0);
		const parsedV = JSON.parse(vJson.stdout) as {
			readonly version: string;
			readonly rp: string;
			readonly ssp: { readonly major: number; readonly max: number };
		};
		expect(parsedV.version).toBe("0.1.0");
		expect(parsedV.rp).toBe(rpVersion);
		expect(parsedV.ssp.major).toBe(sspMajor);
		expect(parsedV.ssp.max).toBe(sspMinor);

		const helpLong = await captureCli(["--help"]);
		expect(helpLong.exitCode).toBe(0);
		expect(helpLong.stdout).toContain("Usage: hudson");
		expect(helpLong.stdout).toContain("--version");
		expect(helpLong.stdout).toContain("tui");

		const helpShort = await captureCli(["-h"]);
		expect(helpShort.exitCode).toBe(0);
		expect(helpShort.stdout).toBe(helpLong.stdout);

		const bareVersion = await captureCli(["version"]);
		expect(bareVersion.exitCode).toBe(64);
		expect(bareVersion.stdout).toBe("");
		expect(bareVersion.stderr).toContain("hudson --version");

		const unknownVerb = await captureCli(["does-not-exist"]);
		expect(unknownVerb.exitCode).toBe(64);
		expect(unknownVerb.stderr).toContain("Unknown command");

		const unknownSwitch = await captureCli(["--bogus"]);
		expect(unknownSwitch.exitCode).toBe(64);
		expect(unknownSwitch.stderr).toContain("Unknown switch");

		const badVersionArgs = await captureCli(["--version", "--extra"]);
		expect(badVersionArgs.exitCode).toBe(64);

		const emptyArgs = await captureCli([]);
		expect(emptyArgs.exitCode).toBe(64);

		for (const verb of BASELINE_CLI_ROOT_VERBS) {
			const parsed = parseCommand([verb, "--help"]);
			expect(parsed.kind).toBe("verb");
			if (parsed.kind === "verb") {
				expect(parsed.command).toBe(verb);
			}
		}

		const tmpHome = mkdtempSync(join(tmpdir(), "hudson-cli-verbs-"));
		try {
			const env: NodeJS.ProcessEnv = { ...process.env, HUDSON_HOME: tmpHome };
			for (const verb of [
				["thread", "create", "--title", "CLI Test Thread"],
				["thread", "list"],
				["memory", "list"],
			]) {
				const refused = await captureCli([...verb, "--json"], { env });
				expect(refused.exitCode).toBe(processExitCodes.serviceUnavailable);
				expect(JSON.parse(refused.stderr).error.code).toBe("daemon_unavailable");
			}
		} finally {
			rmSync(tmpHome, { recursive: true, force: true });
		}

		const latency = await measureCliVersionLatency({ repoRoot: REPO_ROOT, runs: 50 });
		expect(latency.source.samplesMs).toHaveLength(50);
		expect(latency.compiled.samplesMs).toHaveLength(50);
		expect(latency.withinBudget, JSON.stringify(startupMeasurements(latency))).toBe(true);
		expect(latency.p50Ms).toBeLessThan(30);
		expect(latency.p95Ms).toBeLessThan(40);
		expect(latency.tuiExcludedFromColdClosure).toBe(true);
		expect(latency.coldClosureInputsCount).toBeGreaterThan(0);
		expect(latency.coldClosureInputsCount).toBeLessThanOrEqual(4);
	}, 60_000);

	test("Record exports publish the selected thread and account bytes and report write failures", async () => {
		const root = mkdtempSync(join(tmpdir(), "hudson-export-"));
		const main = resolve(REPO_ROOT, "apps/cli/src/main.ts");
		const invoke = (...args: string[]) =>
			Bun.spawnSync([process.execPath, main, ...args, "--json"], {
				cwd: root,
				env: { ...process.env, HUDSON_HOME: join(root, "home") },
			});
		const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
		try {
			const { layout } = ensureHostLayoutSync(join(root, "home"));
			await Effect.runPromise(loadOrCreateHostIdentity(layout));
			const id = "thr_01J9MANT000000000000000401";
			const other = "thr_01J9MANT000000000000000402";
			for (const [threadId, title] of [
				[id, "Archived thread"],
				[other, "Other thread"],
			] as const)
				await seedLocalThread({
					threadDir: join(layout.threadsDir, threadId),
					threadId,
					hostId: "host_aaaaaaaaaaaaaaaaaaaaaaaaaa",
					runnerInstanceId: "rnr_01J9MANT000000000000000001",
					title,
				});
			for (const target of ["account", "thread"]) {
				const args = target === "account" ? [target] : [target, id];
				const out = join(root, "nested", `${target}.json`);
				const result = invoke("export", ...args, "--out", out);
				expect(result.exitCode, result.stderr.toString()).toBe(0);
				const bytes = readFileSync(out);
				const receipt = JSON.parse(result.stdout.toString());
				expect(receipt).toMatchObject({ outPath: out, bytes: bytes.length, sha256: digest(bytes) });
				const archive = JSON.parse(bytes.toString());
				expect(archive.scope).toBe(target);
				expect(archive.schemaVersion).toBe(1);
				expect(archive.account.hostId).toStartWith("host_");
				expect(archive.threadIds).toEqual(target === "account" ? [id, other].sort() : [id]);
				const record = archive.records.find((r: { name: string }) => r.name === `threads/${id}`);
				expect(record.data.entries).toHaveLength(2);
				expect(record.data.entries[0].payload_json).toContain("Seeded user prompt");
				const content = Buffer.from(JSON.stringify(record.data));
				expect(record.sha256).toBe(digest(content));
				expect(record.bytes).toBe(content.length);
				expect(invoke("export", ...args, "--out", out).exitCode).toBe(0);
				expect(readFileSync(out).equals(bytes)).toBe(true);
				expect(invoke("export", ...args, "--out", join(out, "impossible")).exitCode).not.toBe(0);
			}
			expect(invoke("export", "thread", "../../other", "--out", "bad").exitCode).toBe(64);
			expect(invoke("export", "account", "--out").exitCode).toBe(64);
			const out = join(root, "report", "bundle.zip");
			const result = invoke("bugreport", "--out", out);
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			const bytes = readFileSync(out);
			expect(bytes.subarray(0, 2).toString()).toBe("PK");
			expect(JSON.parse(result.stdout.toString()).sha256).toBe(digest(bytes));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("2. All 13 runner --maint operations execute deterministically and child pipes preserve exact bytes & exit codes", async () => {
		expect(RUNNER_MAINT_OPERATIONS.length).toBe(13);

		const workRoot = mkdtempSync(join(tmpdir(), "hudson-runner-maint-"));
		try {
			const env: NodeJS.ProcessEnv = { ...process.env, HUDSON_HOME: workRoot };
			const { layout } = ensureHostLayoutSync(workRoot);
			const sourceHostId = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa";
			const destHostId = "host_bbbbbbbbbbbbbbbbbbbbbbbbbb";
			const runnerInstanceId = "rnr_01J9MANT000000000000000001";
			const threadId = "thr_01J9MANT000000000000000001";
			const forkThreadId = "thr_01J9MANT000000000000000002";
			const migrationId = "mig_01938c00-0000-7000-8000-000000000001";
			const exportId = "mig_01938c00-0000-7000-8000-000000000002";

			const threadDir = join(layout.threadsDir, threadId);
			await seedLocalThread({
				threadDir,
				threadId,
				hostId: sourceHostId,
				runnerInstanceId,
				title: "Original Thread Title",
			});

			const capRes = await captureCli(["runner", "--maint", "capabilities"], { env });
			expect(capRes.exitCode).toBe(0);
			const capJson = JSON.parse(capRes.stdout) as {
				readonly maintenanceOperations: readonly string[];
			};
			expect(capJson.maintenanceOperations).toEqual([...RUNNER_MAINT_OPERATIONS]);

			const checkRes = await captureCli(["runner", "--maint", "check", "--thread", threadId], {
				env,
				stdin: JSON.stringify({
					runnerInstanceId,
					hostId: sourceHostId,
					threadDir,
					placementEpoch: 1,
					mode: "maint",
					reason: "maint:check",
				}),
			});
			expect(checkRes.exitCode).toBe(0);
			const checkJson = JSON.parse(checkRes.stdout) as {
				readonly verified: boolean;
				readonly entriesCount: number;
			};
			expect(checkJson.verified).toBe(true);
			expect(checkJson.entriesCount).toBe(2);

			const patchRes = await captureCli(["runner", "--maint", "patch", "--thread", threadId], {
				env,
				stdin: JSON.stringify({
					runnerInstanceId,
					hostId: sourceHostId,
					threadDir,
					placementEpoch: 1,
					mode: "maint",
					reason: "maint:patch",
					patch: { title: "Patched Title", pinned: true },
				}),
			});
			expect(patchRes.exitCode).toBe(0);
			const patchJson = JSON.parse(patchRes.stdout) as {
				readonly title: string;
				readonly pinned: boolean;
			};
			expect(patchJson.title).toBe("Patched Title");
			expect(patchJson.pinned).toBe(true);

			const forkDir = join(layout.threadsDir, forkThreadId);
			const forkRes = await captureCli(["runner", "--maint", "fork-copy", "--thread", threadId], {
				env,
				stdin: JSON.stringify({
					runnerInstanceId,
					hostId: sourceHostId,
					threadDir,
					placementEpoch: 1,
					mode: "maint",
					reason: "maint:fork-copy",
					forkCopy: { destDir: forkDir, targetThreadId: forkThreadId, title: "Forked Copy" },
				}),
			});
			expect(forkRes.exitCode).toBe(0);
			expect((JSON.parse(forkRes.stdout) as { readonly copiedEntries: number }).copiedEntries).toBe(
				2,
			);

			const ownerJsonlRes = await captureCli(
				["runner", "--maint", "owner-export", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: sourceHostId,
						threadDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:owner-export",
						ownerExport: { spoolParent: layout.exportsDir, exportId, format: "jsonl" },
					}),
				},
			);
			expect(ownerJsonlRes.exitCode).toBe(0);
			expect(
				(JSON.parse(ownerJsonlRes.stdout) as { readonly entriesCount: number }).entriesCount,
			).toBe(2);

			const ownerArchiveRes = await captureCli(
				["runner", "--maint", "owner-export", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: sourceHostId,
						threadDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:owner-export",
						ownerExport: {
							spoolParent: layout.exportsDir,
							exportId: "mig_01938c00-0000-7000-8000-000000000003",
							format: "archive",
						},
					}),
				},
			);
			expect(ownerArchiveRes.exitCode).toBe(0);
			expect(
				(JSON.parse(ownerArchiveRes.stdout) as { readonly bytes: number }).bytes,
			).toBeGreaterThan(0);

			const snapshotPath = join(layout.movesDir, `${threadId}.snapshot`);
			const exportRes = await captureCli(["runner", "--maint", "export", "--thread", threadId], {
				env,
				stdin: JSON.stringify({
					runnerInstanceId,
					hostId: sourceHostId,
					threadDir,
					placementEpoch: 1,
					mode: "maint",
					reason: "maint:export",
					export: { outputPath: snapshotPath, migrationId, peerHostId: destHostId },
				}),
			});
			expect(exportRes.exitCode).toBe(0);
			const exportJson = JSON.parse(exportRes.stdout) as {
				readonly manifestSha256: string;
				readonly databaseSha256: string;
			};
			expect(exportJson.manifestSha256).toMatch(/^[a-f0-9]{64}$/u);

			const custodyRes = await captureCli(
				["runner", "--maint", "inspect-custody", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: sourceHostId,
						threadDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:inspect-custody",
						inspectCustody: { path: snapshotPath, sha256: exportJson.manifestSha256 },
					}),
				},
			);
			expect(custodyRes.exitCode).toBe(0);
			expect((JSON.parse(custodyRes.stdout) as { readonly valid: boolean }).valid).toBe(true);

			const stagedImportDir = join(layout.movesDir, "staged-dest", threadId);
			const importVerifyRes = await captureCli(
				["runner", "--maint", "import-verify", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: destHostId,
						threadDir: stagedImportDir,
						placementEpoch: 2,
						mode: "maint",
						reason: "maint:import-verify",
						importVerify: {
							containerPath: snapshotPath,
							expectedSourceHostId: sourceHostId,
							expectedSourcePlacementEpoch: 1,
							expectedSnapshotDigest: exportJson.databaseSha256,
						},
					}),
				},
			);
			expect(importVerifyRes.exitCode).toBe(0);
			const verifiedImport = JSON.parse(importVerifyRes.stdout) as {
				readonly verified: boolean;
				readonly sha256: string;
			};
			expect(verifiedImport.verified).toBe(true);

			const activateRes = await captureCli(
				["runner", "--maint", "activate", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: destHostId,
						threadDir: stagedImportDir,
						placementEpoch: 2,
						mode: "maint",
						reason: "maint:activate",
						activation: {
							sourceHostId,
							migrationId,
							activationIntent: `activate:${migrationId}`,
							expectedSnapshotDigest: verifiedImport.sha256,
						},
					}),
				},
			);
			expect(activateRes.exitCode).toBe(0);
			const activatedJson = JSON.parse(activateRes.stdout) as {
				readonly activated: boolean;
				readonly placementEpoch: number;
			};
			expect(activatedJson.activated).toBe(true);
			expect(activatedJson.placementEpoch).toBe(2);

			const setEpochRes = await captureCli(
				[
					"runner",
					"--maint",
					"set-epoch",
					"--thread",
					threadId,
					"--restored",
					"2026-12-03T07:00:00Z",
				],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: destHostId,
						threadDir: stagedImportDir,
						placementEpoch: 3,
						mode: "maint",
						reason: "maint:set-epoch",
						setEpoch: { targetEpoch: 3, reason: "restore-checkpoint" },
					}),
				},
			);
			expect(setEpochRes.exitCode).toBe(0);
			expect(
				(JSON.parse(setEpochRes.stdout) as { readonly placementEpoch: number }).placementEpoch,
			).toBe(3);

			const regressRes = await captureCli(
				["runner", "--maint", "set-epoch", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: destHostId,
						threadDir: stagedImportDir,
						placementEpoch: 2,
						mode: "maint",
						reason: "maint:set-epoch",
						setEpoch: { targetEpoch: 2 },
					}),
				},
			);
			expect(regressRes.exitCode).toBe(processExitCodes.incompatible);

			const releaseRes = await captureCli(["runner", "--maint", "release", "--thread", threadId], {
				env,
				stdin: JSON.stringify({
					runnerInstanceId,
					hostId: sourceHostId,
					threadDir,
					placementEpoch: 1,
					mode: "maint",
					reason: "maint:release",
					patch: {
						placement: {
							from: "here",
							to: "released",
							migrationId,
							peerHostId: destHostId,
							sha256: exportJson.databaseSha256,
						},
					},
				}),
			});
			expect(releaseRes.exitCode).toBe(0);
			expect((JSON.parse(releaseRes.stdout) as { readonly released: boolean }).released).toBe(true);

			const tombstoneRes = await captureCli(
				["runner", "--maint", "tombstone", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: sourceHostId,
						threadDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:tombstone",
						patch: {
							placement: {
								from: "released",
								to: "moved",
								migrationId,
								peerHostId: destHostId,
							},
						},
					}),
				},
			);
			expect(tombstoneRes.exitCode).toBe(0);
			expect(
				(JSON.parse(tombstoneRes.stdout) as { readonly placementState: string }).placementState,
			).toBe("moved");

			const salvageThreadId = "thr_01J9MANT000000000000000003";
			const salvageSourceDir = join(layout.threadsDir, salvageThreadId);
			const salvageSpool = join(workRoot, "salvage-spool");
			ensurePrivateDirectorySync(salvageSpool, { recursive: true });
			await seedLocalThread({
				threadDir: salvageSourceDir,
				threadId: salvageThreadId,
				hostId: sourceHostId,
				runnerInstanceId,
				title: "Quarantined Thread",
			});
			const quarantined = await Effect.runPromise(
				makeRecoveryService().quarantineDamagedThread(salvageSourceDir, layout.quarantineDir, {
					threadId: salvageThreadId,
					reason: "simulated-storage-quarantine",
				}),
			);
			const quarantinedDir = quarantined.quarantineDirectory;

			const salvageRes = await captureCli(
				["runner", "--maint", "salvage", "--thread", salvageThreadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: sourceHostId,
						threadDir: quarantinedDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:salvage",
						salvage: { spoolParent: salvageSpool },
					}),
				},
			);
			expect(salvageRes.exitCode).toBe(0);
			const salvageJson = JSON.parse(salvageRes.stdout) as {
				readonly salvaged: boolean;
				readonly recoveredEntries: number;
			};
			expect(salvageJson.salvaged).toBe(true);
			expect(salvageJson.recoveredEntries).toBe(2);

			const binaryPayload = new Uint8Array(256);
			for (let i = 0; i < 256; i += 1) binaryPayload[i] = i;

			const pipeRes = await runChildPipe({
				command: [
					"bun",
					"-e",
					"const data = new Uint8Array(await Bun.stdin.arrayBuffer()); process.stdout.write(data); process.stderr.write('ERR:42'); process.exit(42);",
				],
				stdin: binaryPayload,
			});
			expect(pipeRes.exitCode).toBe(42);
			expect(pipeRes.stdout).toEqual(binaryPayload);
			expect(new TextDecoder().decode(pipeRes.stderr)).toBe("ERR:42");

			const cliPipeRes = await captureCli(
				[
					"helper",
					"pipe",
					"bun",
					"-e",
					"const data = new Uint8Array(await Bun.stdin.arrayBuffer()); process.stdout.write(data); process.stderr.write('STDERR_OK'); process.exit(7);",
				],
				{ stdin: binaryPayload },
			);
			expect(cliPipeRes.exitCode).toBe(7);
			expect(cliPipeRes.stdoutBytes).toEqual(binaryPayload);
			expect(cliPipeRes.stderr).toBe("STDERR_OK");

			const brokerRes = await captureCli(["broker"], { env: { PATH: process.env.PATH } });
			expect(brokerRes.exitCode).toBe(78);
			expect(brokerRes.stdout).toBe("");

			const brokerBadArgs = await captureCli(["broker", "--unexpected"]);
			expect(brokerBadArgs.exitCode).toBe(64);
		} finally {
			rmSync(workRoot, { recursive: true, force: true });
		}
	});

	test("Plan 028: runner --maint enforces thread.lock, host_id, writer_epoch, PartialPrefix, and released refusal", async () => {
		const workRoot = mkdtempSync(join(tmpdir(), "hudson-cli-028-"));
		try {
			const { layout } = ensureHostLayoutSync(join(workRoot, "home"));
			const env: NodeJS.ProcessEnv = { ...process.env, HUDSON_HOME: layout.home };
			const threadId = "thr_01J9MANT000000000000000028";
			const threadDir = join(layout.threadsDir, threadId);
			const sourceHostId = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa";
			const peerHostId = "host_bbbbbbbbbbbbbbbbbbbbbbbbbb";
			const runnerInstanceId = "rnr_01J9MANT000000000000000028";
			const migrationId = "mig_01938c00-0000-7000-8000-000000000028";

			await seedLocalThread({
				threadDir,
				threadId,
				hostId: sourceHostId,
				runnerInstanceId,
				title: "Plan 028 Maint Lock Test",
			});

			const readMetaAndEvents = () =>
				Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const conn = yield* openSqliteDatabase(join(threadDir, "thread.sqlite"), "safe", {
								create: false,
							});
							const data = yield* conn.readQueryOnly((tx) => {
								const meta = tx.get<{
									readonly placement_state: string;
									readonly placement_epoch: number;
									readonly writer_epoch: number;
									readonly clean_close: number;
								}>(
									"SELECT placement_state, placement_epoch, writer_epoch, clean_close FROM thread_meta WHERE singleton = 1",
								);
								if (!meta) throw new Error("Missing thread_meta row");
								const events = tx.all<{
									readonly kind: string;
									readonly writer_epoch: number;
									readonly detail_json: string;
								}>("SELECT kind, writer_epoch, detail_json FROM thread_events ORDER BY id ASC");
								return { meta, events };
							});
							yield* conn.close;
							return data;
						}),
					),
				);

			const patchThreadId = "thr_01J9MANT000000000000000029";
			const patchThreadDir = join(layout.threadsDir, patchThreadId);
			await seedLocalThread({
				threadDir: patchThreadDir,
				threadId: patchThreadId,
				hostId: sourceHostId,
				runnerInstanceId,
				title: "Plan 028 Patch PartialPrefix Test",
			});

			const patchToMigratingForPartial = await captureCli(
				["runner", "--maint", "patch", "--thread", patchThreadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: sourceHostId,
						threadDir: patchThreadDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:patch",
						patch: {
							placement: {
								from: "active",
								to: "migrating",
								migrationId,
								peerHostId,
							},
						},
					}),
				},
			);
			expect(patchToMigratingForPartial.exitCode).toBe(0);

			const refusedPartialPatch = await captureCli(
				["runner", "--maint", "patch", "--thread", patchThreadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: sourceHostId,
						threadDir: patchThreadDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:patch",
						patch: {
							placement: {
								from: "migrating",
								to: "active",
							},
						},
					}),
				},
			);
			expect(refusedPartialPatch.exitCode).toBe(processExitCodes.incompatible);

			const patchToMigrating = await captureCli(
				["runner", "--maint", "patch", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: sourceHostId,
						threadDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:patch",
						patch: {
							placement: {
								from: "active",
								to: "migrating",
								migrationId,
								peerHostId,
							},
						},
					}),
				},
			);
			expect(patchToMigrating.exitCode).toBe(0);
			expect((await readMetaAndEvents()).meta.placement_state).toBe("migrating");

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						yield* acquireThreadLock(threadDir, {
							hostId: sourceHostId,
							runnerInstanceId: "rnr_01J9MANT000000000000000099",
							runnerVersion: "0.0.1-test",
						});
						const setEpochLocked = yield* Effect.promise(() =>
							captureCli(["runner", "--maint", "set-epoch", "--thread", threadId], {
								env,
								stdin: JSON.stringify({
									runnerInstanceId,
									hostId: sourceHostId,
									threadDir,
									placementEpoch: 1,
									mode: "maint",
									reason: "maint:set-epoch",
									setEpoch: { targetEpoch: 2 },
								}),
							}),
						);
						expect(setEpochLocked.exitCode).toBe(processExitCodes.threadLocked);

						const tombstoneLocked = yield* Effect.promise(() =>
							captureCli(["runner", "--maint", "tombstone", "--thread", threadId], {
								env,
								stdin: JSON.stringify({
									runnerInstanceId,
									hostId: sourceHostId,
									threadDir,
									placementEpoch: 1,
									mode: "maint",
									reason: "maint:tombstone",
									patch: {
										placement: {
											from: "migrating",
											to: "moved",
											migrationId,
											peerHostId,
										},
									},
								}),
							}),
						);
						expect(tombstoneLocked.exitCode).toBe(processExitCodes.threadLocked);
					}),
				),
			);

			const wrongHostTombstone = await captureCli(
				["runner", "--maint", "tombstone", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: "host_cccccccccccccccccccccccccc",
						threadDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:tombstone",
						patch: {
							placement: {
								from: "migrating",
								to: "moved",
								migrationId,
								peerHostId,
							},
						},
					}),
				},
			);
			expect(wrongHostTombstone.exitCode).toBe(processExitCodes.incompatible);

			const beforeTombstone = (await readMetaAndEvents()).meta;
			const okTombstone = await captureCli(
				["runner", "--maint", "tombstone", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: sourceHostId,
						threadDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:tombstone",
						patch: {
							placement: {
								from: "migrating",
								to: "moved",
								migrationId,
								peerHostId,
							},
						},
					}),
				},
			);
			expect(okTombstone.exitCode).toBe(0);
			const afterTombstone = await readMetaAndEvents();
			expect(afterTombstone.meta.placement_state).toBe("released");
			expect(afterTombstone.meta.writer_epoch).toBe(beforeTombstone.writer_epoch + 1);
			const releasedEvent = afterTombstone.events.findLast((ev) => ev.kind === "released");
			expect(releasedEvent?.writer_epoch).toBe(afterTombstone.meta.writer_epoch);

			const setEpochOnReleased = await captureCli(
				["runner", "--maint", "set-epoch", "--thread", threadId],
				{
					env,
					stdin: JSON.stringify({
						runnerInstanceId,
						hostId: sourceHostId,
						threadDir,
						placementEpoch: 1,
						mode: "maint",
						reason: "maint:set-epoch",
						setEpoch: { targetEpoch: 2 },
					}),
				},
			);
			expect(setEpochOnReleased.exitCode).toBe(processExitCodes.incompatible);
			const afterReleasedAttempt = await readMetaAndEvents();
			expect(afterReleasedAttempt.meta.writer_epoch).toBe(afterTombstone.meta.writer_epoch);
			expect(afterReleasedAttempt.meta.clean_close).toBe(1);
			expect(afterReleasedAttempt.events.some((ev) => ev.kind === "restore")).toBe(false);
		} finally {
			rmSync(workRoot, { recursive: true, force: true });
		}
	});

	test("3. Lazy `hudson tui` dynamically loads @hudson/ui-tui, handles resize/PTY takeover/SIGINT restoration cleanly", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "hudson-cli-tui-"));
		try {
			const dbPath = join(tmpDir, "tui.sqlite");
			const cliRes = await captureCli([
				"tui",
				"--headless",
				"--db",
				dbPath,
				"--cols",
				"120",
				"--rows",
				"36",
				"--json",
			]);
			expect(cliRes.exitCode).toBe(0);
			const parsed = JSON.parse(cliRes.stdout) as {
				readonly mode: string;
				readonly restoredPhase: string;
				readonly rawModeAfterRestore: boolean;
				readonly frameLines: number;
			};
			expect(parsed.mode).toBe("tui");
			expect(parsed.restoredPhase).toBe("restored");
			expect(parsed.rawModeAfterRestore).toBe(false);
			expect(parsed.frameLines).toBeGreaterThan(0);

			const tui = await import("@hudson/ui-tui");
			const lifecycleSummary = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const { app, io } = yield* tui.createHeadlessHudsonTuiApp({
							sqlitePath: dbPath,
							initialSize: { cols: 120, rows: 36 },
						});
						const compact = yield* app.resize(80, 24);
						const wide = yield* app.resize(160, 42);
						let suspended = false;
						let resumed = false;
						const ptyResult = yield* app.runWithPtyTakeover(Effect.succeed("pty-child-ok"), {
							onSuspendRenderer: () => {
								suspended = true;
							},
							onResumeRenderer: () => {
								resumed = true;
							},
						});
						io.emitSignal("SIGINT");
						const afterSigint = yield* app.lifecycle.current();
						return {
							compactWidthClass: compact.widthClass,
							wideWidthClass: wide.widthClass,
							suspended,
							resumed,
							ptyResult,
							phaseAfterSigint: afterSigint.phase,
							lastSignal: afterSigint.lastSignal,
							rawModeAfterSigint: io.isRawMode(),
							ptyTakeoverCount: afterSigint.ptyTakeoverCount,
						};
					}),
				),
			);

			expect(lifecycleSummary.compactWidthClass).toBe("compact");
			expect(lifecycleSummary.wideWidthClass).toBe("wide");
			expect(lifecycleSummary.suspended).toBe(true);
			expect(lifecycleSummary.resumed).toBe(true);
			expect(lifecycleSummary.ptyResult).toBe("pty-child-ok");
			expect(lifecycleSummary.phaseAfterSigint).toBe("restored");
			expect(lifecycleSummary.lastSignal).toBe("SIGINT");
			expect(lifecycleSummary.rawModeAfterSigint).toBe(false);
			expect(lifecycleSummary.ptyTakeoverCount).toBe(1);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("4. Local doctor & offline empty-PATH packaged smoke (G-04/G-05/G-06) verifies vendored toolbox and daemon continuity", async () => {
		const bundleRoot = mkdtempSync(join(tmpdir(), "hudson-pkg-"));
		const homeDir = join(bundleRoot, "home");
		const { layout } = ensureHostLayoutSync(homeDir);
		const resourcesDir = join(bundleRoot, "resources");
		const daemonPath = join(resourcesDir, "bin", "hudson-daemon");
		mkdirSync(resolve(daemonPath, ".."), { recursive: true });
		const build = Bun.spawnSync([
			process.execPath,
			"build",
			"--compile",
			"--format=esm",
			resolve(import.meta.dir, "packaged-daemon.ts"),
			"--outfile",
			daemonPath,
		]);
		if (build.exitCode !== 0) {
			rmSync(bundleRoot, { recursive: true, force: true });
			throw new Error(build.stderr.toString());
		}
		const daemon = Bun.spawn([daemonPath], {
			cwd: bundleRoot,
			env: { PATH: "", HUDSON_HOME: homeDir },
			detached: true,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		});
		const daemonErrors = new Response(daemon.stderr).text();
		try {
			const deadline = performance.now() + 20_000;
			while (!existsSync(layout.daemonJson)) {
				if (daemon.exitCode !== null) throw new Error(await daemonErrors);
				if (performance.now() > deadline) throw new Error("Daemon discovery timed out");
				await Bun.sleep(10);
			}
			expect(JSON.parse(readFileSync(layout.daemonJson, "utf8")).pid).toBe(daemon.pid);
			expect(daemon.pid).not.toBe(process.pid);
			const resolved = resolvePackagedToolboxPaths({ resourcesDir, env: { PATH: "" } });
			const rg = Bun.which("rg");
			if (!rg) throw new Error("Cannot stage the rg executable");
			mkdirSync(resolve(resolved.rgPath, ".."), { recursive: true });
			copyFileSync(rg, resolved.rgPath);
			const runtime = join(resourcesDir, "bin", "bun");
			copyFileSync(process.execPath, runtime);
			writeFileSync(
				resolved.hudsonBrowsePath,
				`#!${runtime}
const response = await fetch(process.argv[2]);
const title = /<title>([^<]+)<\\/title>/i.exec(await response.text())?.[1];
console.log(JSON.stringify({status:response.status, title}));`,
				{ mode: 0o755 },
			);
			mkdirSync(resolve(resolved.askpassPath, ".."), { recursive: true });
			writeFileSync(
				resolved.askpassPath,
				`#!${runtime}
if (process.argv[2] !== "Password for Hudson:" || !process.env.HUDSON_ASKPASS_TOKEN) process.exit(1);
console.log(process.env.HUDSON_ASKPASS_TOKEN);`,
				{ mode: 0o755 },
			);
			mkdirSync(resolve(resolved.mv3ManifestPath, ".."), { recursive: true });
			writeFileSync(
				resolved.mv3ManifestPath,
				JSON.stringify({ manifest_version: 3, name: "Hudson Browser Bridge", version: "0.1.0" }),
				"utf8",
			);
			mkdirSync(resolve(resolved.quickjsWasmPath, ".."), { recursive: true });
			const wasm = Uint8Array.fromHex(
				"0061736d010000000105016000017f030201000709010570726f626500000a06010400412a0b",
			);
			for (const path of [resolved.quickjsWasmPath, resolved.photonWasmPath]) {
				writeFileSync(path, wasm);
				const bytes = Uint8Array.from(readFileSync(path));
				expect(WebAssembly.validate(bytes)).toBe(true);
				const instance = new WebAssembly.Instance(await WebAssembly.compile(bytes));
				expect((instance.exports.probe as () => number)()).toBe(42);
			}

			const smoke = await verifyOfflineEmptyPathPackagedSmoke({
				resourcesDir,
				homeDir,
				buildId: "0.1.0",
			});
			expect(smoke.helperChecks).toEqual({ search: true, browse: true, askpass: true });
			expect(smoke.doctorReport.rows.filter((r) => r.status === "fail")).toEqual([]);
			expect(smoke.passed).toBe(true);
			expect(smoke.observedEnvPath).toBe("");
			expect(smoke.daemonContinuityVerified).toBe(true);
			expect(smoke.doctorReport.exitCode).toBe(0);

			const cliDoctor = await captureCli(["doctor", "--json"], {
				env: { PATH: "", HUDSON_HOME: homeDir, HUDSON_RESOURCES_DIR: resourcesDir },
			});
			expect(cliDoctor.exitCode).toBe(0);
			const doctorJson = JSON.parse(cliDoctor.stdout) as {
				readonly status: string;
				readonly rows: readonly { readonly code: string; readonly status: string }[];
			};
			expect(doctorJson.status).not.toBe("fail");
			expect(doctorJson.rows.filter((r) => r.status === "fail")).toEqual([]);
			expect(doctorJson.rows.some((r) => r.code === "toolbox.rg" && r.status === "ok")).toBe(true);
			expect(
				doctorJson.rows.some((r) => r.code === "toolbox.hudson_browse" && r.status === "ok"),
			).toBe(true);
			expect(
				doctorJson.rows.some((r) => r.code === "toolbox.quickjs_wasi" && r.status === "ok"),
			).toBe(true);
			expect(doctorJson.rows.some((r) => r.code === "toolbox.photon" && r.status === "ok")).toBe(
				true,
			);

			rmSync(resolved.rgPath);
			const degradedDoctor = await captureCli(["doctor", "native", "--json"], {
				env: { PATH: "", HUDSON_HOME: homeDir, HUDSON_RESOURCES_DIR: resourcesDir },
			});
			expect(degradedDoctor.exitCode).toBe(1);
		} finally {
			daemon.kill("SIGTERM");
			const timer = setTimeout(() => daemon.kill("SIGKILL"), 3000);
			try {
				expect(await daemon.exited).toBe(0);
				expect(existsSync(layout.daemonSock)).toBe(false);
				expect(existsSync(layout.daemonJson)).toBe(false);
			} finally {
				clearTimeout(timer);
				rmSync(bundleRoot, { recursive: true, force: true });
			}
		}
	}, 60_000);

	test("5. W8 (6A Scope): 2 concurrent desktop windows + hudson tui share SQLite DB with 0 duplicate outbox sends, 0 settled-row rerenders, and live convergence", async () => {
		const script =
			'import {runW8CrossSurfaceBenchmark as run} from "./apps/cli/src/index.ts";console.log(JSON.stringify(await run()))';
		const proc = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: REPO_ROOT,
			timeout: 10000,
			killSignal: "SIGKILL",
		});
		expect(proc.exitCode).toBe(0);
		const w8 = JSON.parse(proc.stdout.toString()) as Awaited<
			ReturnType<typeof runW8CrossSurfaceBenchmark>
		>;
		expect(w8.passed).toBe(true);
		expect(w8.surfaces).toEqual(["desktop-window-1", "desktop-window-2", "hudson-tui"]);
		expect(w8.enqueuedCount).toBe(3);
		expect(w8.uniqueWireSendCount).toBe(3);
		expect(w8.duplicateSendCount).toBe(0);
		expect(w8.desktopWindow2Skipped).toBe(true);
		expect(w8.initialElectionGeneration).toBe(1);
		expect(w8.maxElectionGeneration).toBeGreaterThanOrEqual(2);
		expect(w8.previousLeaderFenced).toBe(true);
		expect(w8.fencedWireSends).toBe(0);
		expect(w8.broadcastReceipts).toBe(3);
		expect(w8.tuiPid).not.toBe(process.pid);
		expect(w8.settledRowRerendersWindow1).toBe(0);
		expect(w8.settledRowRerendersWindow2).toBe(0);
		expect(w8.settledDomNodesStableWindow1).toBe(true);
		expect(w8.settledDomNodesStableWindow2).toBe(true);
		expect(w8.tuiFrameUpdated).toBe(true);
		expect(w8.tuiResizedFrameUpdated).toBe(true);
		expect(w8.allSurfacesConverged).toBe(true);

		const receipt = await generateRing6ABaselineReceipt({ repoRoot: REPO_ROOT, versionRuns: 50 });
		expect(receipt.schemaVersion).toBe(1);
		expect(receipt.ring).toBe("6A");
		expect(
			receipt.passed,
			JSON.stringify({
				...startupMeasurements(receipt.w1CliVersionLatency),
				w8: receipt.w8CrossSurface.passed,
				globalClosure: receipt.globalZeroReactClosure.passed,
			}),
		).toBe(true);
		expect(receipt.w1CliVersionLatency.withinBudget).toBe(true);
		expect(receipt.w8CrossSurface.passed).toBe(true);
		expect(receipt.globalZeroReactClosure.passed).toBe(true);
	}, 60_000);

	test("6. Global Zero-React Closure across every production app, lazy chunk, and worker in hudson-hawk", async () => {
		const closure = await auditGlobalRing6AZeroReactClosure({ repoRoot: REPO_ROOT });
		expect(closure.passed).toBe(true);
		expect(closure.targetsAudited).toBe(7);
		expect(closure.forbiddenBytes).toBe(0);
		expect(closure.violations).toEqual([]);
		for (const target of closure.results) {
			expect(target.success).toBe(true);
			expect(target.forbiddenBytes).toBe(0);
			expect(target.chunkCount).toBeGreaterThan(0);
		}
	}, 60_000);
});

test("native CLI runner admits RP deliveries, announces the retry deadline, and sends terminal receipts", async () => {
	const { startRpSocketListener } = await import("@hudson/host/runners");
	const { recordCassette } = await import("@hudson/inference/replay");
	const { InferenceRetryDeferred } = await import("@hudson/inference/types");
	const { RP_PROTOCOL_VERSION, RpHello, RpThreadDeliverResult } = await import(
		"@hudson/protocol/rp"
	);
	const Schema = await import("effect/Schema");
	const Deferred = await import("effect/Deferred");
	const root = mkdtempSync(join(tmpdir(), "hudson-rp-work-"));
	const threadId = "thr_01J9MANT000000000000000001";
	const hostId = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa";
	const runnerInstanceId = "rnr_01J9MANT000000000000000001";
	const threadDir = join(root, threadId);
	const model = "gpt-5-mini";
	const socketPath = join(root, "runner.sock");
	const spawnSecret = crypto.randomUUID();
	const usage = {
		inputTokens: 12,
		outputTokens: 1,
		totalTokens: 13,
		cachedTokens: 0,
		reasoningTokens: 0,
		estimatedPlanCredits: 0,
		replay: true,
	};
	try {
		await seedLocalThread({
			threadDir,
			threadId,
			hostId,
			runnerInstanceId,
			title: "Socket thread",
		});
		const replayCassettePath = join(root, "turns.json");
		writeFileSync(
			replayCassettePath,
			JSON.stringify(
				recordCassette({
					cassetteId: "socket",
					mode: "ordered",
					turns: [
						{
							error: new InferenceRetryDeferred({
								reason: "transient_http",
								retryAfterMs: 250,
								partialDiscarded: false,
								retryOwner: "runner",
								message: "Synthetic backoff",
							}),
						},
						{
							events: [
								{
									_tag: "ResponseCompleted",
									responseId: "final",
									model,
									usage,
									stopReason: "stop",
									response: {
										responseId: "final",
										model,
										provider: "openai",
										usage,
										stopReason: "stop",
										text: "Answer over RP",
										toolCalls: [],
									},
								},
							],
						},
					],
				}),
			),
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const ready = yield* Deferred.make<void>();
					const armed = yield* Deferred.make<number>();
					const settled = yield* Deferred.make<unknown>();
					const listener = yield* startRpSocketListener({
						socketPath,
						onFrame: (header, _body, conn) =>
							Effect.gen(function* () {
								if (header.method === "runner.hello") {
									const hello = Schema.decodeUnknownSync(RpHello)(header.params);
									expect(hello.secret).toBe(spawnSecret);
									expect(hello.threadId).toBe(threadId);
									conn.bindRunner({
										threadId,
										runnerInstanceId,
										placementEpoch: hello.placementEpoch,
										writerEpoch: hello.writerEpoch,
										mode: "work",
									});
									return {
										rp: RP_PROTOCOL_VERSION,
										daemonInstanceId: "fixture-daemon",
										subscriptions: [],
										hold: false,
									};
								}
								if (header.method === "runner.wake") {
									const state = Schema.decodeUnknownSync(
										Schema.Struct({
											wake: Schema.Struct({
												active: Schema.Boolean,
												at: Schema.optionalKey(Schema.Int),
											}),
											shortSleep: Schema.Boolean,
										}),
									)(header.params);
									if (state.wake.at !== undefined) yield* Deferred.succeed(armed, state.wake.at);
									else yield* Deferred.succeed(ready, undefined);
								}
								if (header.method === "submission.settled")
									yield* Deferred.succeed(settled, header.params);
								return { ok: true };
							}),
					});
					const record = {
						mode: "work",
						threadDir,
						runnerInstanceId,
						hostId,
						placementEpoch: 1,
						model,
						replayCassettePath,
						socketPath,
						spawnSecret,
					};
					const proc = yield* Effect.acquireRelease(
						Effect.sync(() =>
							Bun.spawn(
								[
									process.execPath,
									join(REPO_ROOT, "apps/cli/src/main.ts"),
									"runner",
									"--thread",
									threadId,
								],
								{
									env: { PATH: process.env.PATH, HOME: root },
									stdin: new Blob([JSON.stringify(record)]),
									stdout: "pipe",
									stderr: "pipe",
								},
							),
						),
						(p) =>
							Effect.promise(async () => {
								if (p.exitCode === null) p.kill("SIGKILL");
								await p.exited;
							}),
					);
					yield* Deferred.await(ready);
					const submitted = yield* listener.callRunner(threadId, "thread.deliver", {
						deliveries: [
							{
								requestId: "wire-input",
								kind: "input",
								sender: { type: "device", id: "fixture" },
								receipt: "settled",
								payload: {
									content: [{ type: "text", text: "A request over RP" }],
									data: {},
									uploads: [],
									whenBusy: "followUp",
								},
							},
						],
					});
					const receipt = Schema.decodeUnknownSync(RpThreadDeliverResult)(submitted.result);
					expect(receipt.results[0]).toMatchObject({
						result: "applied",
						kind: "input",
						placed: "run",
					});
					const deadline = yield* Deferred.await(armed);
					expect(yield* Deferred.await(settled)).toMatchObject({
						requestId: "wire-input",
						status: "settled",
						acted: true,
					});
					expect(Date.now()).toBeGreaterThanOrEqual(deadline);
					const unload = yield* listener.callRunner(threadId, "runner.unload", {
						requestId: "unload",
						reason: "idle",
					});
					expect(unload.result).toMatchObject({ ok: true });
					const [code, stdout, stderr] = yield* Effect.promise(() =>
						Promise.all([
							proc.exited,
							new Response(proc.stdout).text(),
							new Response(proc.stderr).text(),
						]),
					);
					expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
					expect(JSON.parse(stdout)).toMatchObject({ mode: "work", lastOutcome: "done" });
				}).pipe(Effect.timeout("10 seconds")),
			),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 15000);

test("assigned_staff fails closed to DENIED_MOUNT after 3 mid-flight policy.snapshot.changed invalidations and recovers cleanly", async () => {
	const { Database } = await import("bun:sqlite");
	const { startRpSocketListener } = await import("@hudson/host/runners");
	const { recordCassette } = await import("@hudson/inference/replay");
	const { RP_PROTOCOL_VERSION, RpHello, RpThreadDeliverResult } = await import(
		"@hudson/protocol/rp"
	);
	const Schema = await import("effect/Schema");
	const Deferred = await import("effect/Deferred");
	const root = mkdtempSync(join(tmpdir(), "hudson-rp-exhaust-"));
	const threadId = "thr_01J9MANT000000000000000002";
	const hostId = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa";
	const runnerInstanceId = "rnr_01J9MANT000000000000000002";
	const threadDir = join(root, threadId);
	const model = "gpt-5-mini";
	const socketPath = join(root, "runner.sock");
	const spawnSecret = crypto.randomUUID();
	const usage = {
		inputTokens: 12,
		outputTokens: 1,
		totalTokens: 13,
		cachedTokens: 0,
		reasoningTokens: 0,
		estimatedPlanCredits: 0,
		replay: true,
	};
	try {
		await seedLocalThread({
			threadDir,
			threadId,
			hostId,
			runnerInstanceId,
			title: "Exhaustion thread",
		});
		const replayCassettePath = join(root, "turns.json");
		writeFileSync(
			replayCassettePath,
			JSON.stringify(
				recordCassette({
					cassetteId: "exhaust",
					mode: "ordered",
					turns: [
						{
							events: [
								{
									_tag: "ResponseCompleted",
									responseId: "recovered",
									model,
									usage,
									stopReason: "stop",
									response: {
										responseId: "recovered",
										model,
										provider: "openai",
										usage,
										stopReason: "stop",
										text: "Recovered mount",
										toolCalls: [],
									},
								},
							],
						},
					],
				}),
			),
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const ready = yield* Deferred.make<void>();
					const held = yield* Deferred.make<number>();
					const settled = yield* Deferred.make<unknown>();
					let readyDone = false;
					let sawHold = false;
					let invalidating = true;
					let mountCalls = 0;
					const listener = yield* startRpSocketListener({
						socketPath,
						onFrame: (header, _body, conn) =>
							Effect.gen(function* () {
								if (header.method === "runner.hello") {
									const hello = Schema.decodeUnknownSync(RpHello)(header.params);
									conn.bindRunner({
										threadId,
										runnerInstanceId,
										placementEpoch: hello.placementEpoch,
										writerEpoch: hello.writerEpoch,
										mode: "work",
									});
									return {
										rp: RP_PROTOCOL_VERSION,
										daemonInstanceId: "fixture-daemon",
										subscriptions: [],
										hold: false,
									};
								}
								if (header.method === "policy.snapshot.get") {
									return {
										rev: 1,
										agent: { id: threadId, kind: "staff", thread: threadId },
										rules: [],
										preauths: [],
										guard: {
											thresholds: {
												asked: 0.5,
												scopeFit: 0.5,
												regret: 0.5,
												messageRegret: 0.5,
												asWritten: 0.5,
											},
											lexicon: [],
											ownerAddresses: [],
											localGroups: false,
										},
										access: { setting: "workspace", selfChange: "allow", absent: [] },
										sandbox: null,
										attached: false,
									};
								}
								if (header.method === "mission.tool") {
									const params = header.params as { tool?: unknown };
									if (params.tool === "principal_mount") {
										mountCalls += 1;
										if (invalidating) {
											yield* conn.call("policy.snapshot.changed", {});
											return {
												role: "assigned_staff",
												names: ["read", "apply_patch"],
												generation: 1,
												watermark: 0,
												turnHeld: false,
											};
										}
										return {
											role: "assigned_staff",
											names: ["read"],
											generation: 1,
											watermark: 0,
											turnHeld: false,
										};
									}
								}
								if (header.method === "runner.wake") {
									const state = Schema.decodeUnknownSync(
										Schema.Struct({
											wake: Schema.Struct({
												active: Schema.Boolean,
												at: Schema.optionalKey(Schema.Int),
											}),
											shortSleep: Schema.Boolean,
										}),
									)(header.params);
									if (state.wake.at !== undefined && !sawHold) {
										sawHold = true;
										invalidating = false;
										yield* Deferred.succeed(held, mountCalls).pipe(Effect.ignore);
									} else if (state.wake.at === undefined && !readyDone) {
										readyDone = true;
										yield* Deferred.succeed(ready, undefined).pipe(Effect.ignore);
									}
								}
								if (header.method === "submission.settled")
									yield* Deferred.succeed(settled, header.params).pipe(Effect.ignore);
								return { ok: true };
							}),
					});
					const record = {
						mode: "work",
						executiveRole: "assigned_staff",
						threadDir,
						runnerInstanceId,
						hostId,
						placementEpoch: 1,
						model,
						replayCassettePath,
						socketPath,
						spawnSecret,
					};
					const proc = yield* Effect.acquireRelease(
						Effect.sync(() =>
							Bun.spawn(
								[
									process.execPath,
									join(REPO_ROOT, "apps/cli/src/main.ts"),
									"runner",
									"--thread",
									threadId,
								],
								{
									env: { PATH: process.env.PATH, HOME: root },
									stdin: new Blob([JSON.stringify(record)]),
									stdout: "pipe",
									stderr: "pipe",
								},
							),
						),
						(p) =>
							Effect.promise(async () => {
								if (p.exitCode === null) p.kill("SIGKILL");
								await p.exited;
							}),
					);
					yield* Deferred.await(ready);
					const submitted = yield* listener.callRunner(threadId, "thread.deliver", {
						deliveries: [
							{
								requestId: "exhaust-launch",
								kind: "message",
								sender: { type: "service", id: "fixture" },
								receipt: "settled",
								payload: {
									content: [{ type: "text", text: "Verify fail-closed mount" }],
									data: {
										missionId: "01J9MANT000000000000000700",
										generation: 1,
										kind: "launch",
										runId: "run_exhaust",
									},
									uploads: [],
									whenBusy: "followUp",
								},
							},
						],
					});
					const receipt = Schema.decodeUnknownSync(RpThreadDeliverResult)(submitted.result);
					expect(receipt.results[0]).toMatchObject({ result: "applied", placed: "run" });
					const callsAtHold = yield* Deferred.await(held);
					expect(callsAtHold).toBeGreaterThanOrEqual(15);
					expect(callsAtHold % 3).toBe(0);
					const readPrefixTools = () => {
						const db = new Database(join(threadDir, "thread.sqlite"), { readonly: true });
						try {
							const row = db
								.query<{ tools_bytes: Uint8Array }, []>(
									"SELECT tools_bytes FROM thread_prefix_epochs ORDER BY prefix_epoch DESC LIMIT 1",
								)
								.get();
							const entries = db
								.query<{ n: number }, []>(
									"SELECT COUNT(*) AS n FROM thread_entries WHERE kind='assistant'",
								)
								.get();
							const decoded = row ? new TextDecoder().decode(row.tools_bytes) : "[]";
							const tools = (JSON.parse(decoded) as Array<{ name: string }>).map((t) => t.name);
							return {
								tools,
								assistantCount: entries?.n ?? 0,
							};
						} finally {
							db.close();
						}
					};
					const heldSnapshot = readPrefixTools();
					expect(heldSnapshot.tools).toEqual([]);
					expect(heldSnapshot.assistantCount).toBe(1);
					expect(yield* Deferred.await(settled)).toMatchObject({
						requestId: "exhaust-launch",
						status: "settled",
						acted: true,
					});
					expect(mountCalls).toBeGreaterThan(callsAtHold);
					const recoveredSnapshot = readPrefixTools();
					expect(recoveredSnapshot.tools).toContain("read");
					expect(recoveredSnapshot.tools).not.toContain("apply_patch");
					const unload = yield* listener.callRunner(threadId, "runner.unload", {
						requestId: "unload",
						reason: "idle",
					});
					expect(unload.result).toMatchObject({ ok: true });
					const [code, stdout, stderr] = yield* Effect.promise(() =>
						Promise.all([
							proc.exited,
							new Response(proc.stdout).text(),
							new Response(proc.stderr).text(),
						]),
					);
					expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
					expect(JSON.parse(stdout)).toMatchObject({ mode: "work", lastOutcome: "done" });
				}).pipe(Effect.timeout("20 seconds")),
			),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 25000);

test("runner.unload returns busy mid-turn and invalidates mount cache cleanly when idle", async () => {
	const { startRpSocketListener } = await import("@hudson/host/runners");
	const { recordCassette } = await import("@hudson/inference/replay");
	const { RP_PROTOCOL_VERSION, RpHello, RpThreadDeliverResult } = await import(
		"@hudson/protocol/rp"
	);
	const Schema = await import("effect/Schema");
	const Deferred = await import("effect/Deferred");
	const Exit = await import("effect/Exit");
	const root = mkdtempSync(join(tmpdir(), "hudson-rp-unload-"));
	const threadId = "thr_01J9MANT000000000000000003";
	const hostId = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa";
	const runnerInstanceId = "rnr_01J9MANT000000000000000003";
	const threadDir = join(root, threadId);
	const model = "gpt-5-mini";
	const socketPath = join(root, "runner.sock");
	const spawnSecret = crypto.randomUUID();
	const usage = {
		inputTokens: 12,
		outputTokens: 1,
		totalTokens: 13,
		cachedTokens: 0,
		reasoningTokens: 0,
		estimatedPlanCredits: 0,
		replay: true,
	};
	try {
		await seedLocalThread({
			threadDir,
			threadId,
			hostId,
			runnerInstanceId,
			title: "Unload thread",
		});
		const replayCassettePath = join(root, "turns.json");
		writeFileSync(
			replayCassettePath,
			JSON.stringify(
				recordCassette({
					cassetteId: "unload",
					mode: "ordered",
					turns: [
						{
							events: [
								{
									_tag: "ResponseCompleted",
									responseId: "done",
									model,
									usage,
									stopReason: "stop",
									response: {
										responseId: "done",
										model,
										provider: "openai",
										usage,
										stopReason: "stop",
										text: "Unload test settled",
										toolCalls: [],
									},
								},
							],
						},
					],
				}),
			),
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const ready = yield* Deferred.make<void>();
					const settled = yield* Deferred.make<unknown>();
					let readyDone = false;
					let mountCalls = 0;
					let busyReply: unknown;
					const listener = yield* startRpSocketListener({
						socketPath,
						onFrame: (header, _body, conn) =>
							Effect.gen(function* () {
								if (header.method === "runner.hello") {
									const hello = Schema.decodeUnknownSync(RpHello)(header.params);
									conn.bindRunner({
										threadId,
										runnerInstanceId,
										placementEpoch: hello.placementEpoch,
										writerEpoch: hello.writerEpoch,
										mode: "work",
									});
									return {
										rp: RP_PROTOCOL_VERSION,
										daemonInstanceId: "fixture-daemon",
										subscriptions: [],
										hold: false,
									};
								}
								if (header.method === "policy.snapshot.get") {
									return {
										rev: 1,
										agent: { id: threadId, kind: "staff", thread: threadId },
										rules: [],
										preauths: [],
										guard: {
											thresholds: {
												asked: 0.5,
												scopeFit: 0.5,
												regret: 0.5,
												messageRegret: 0.5,
												asWritten: 0.5,
											},
											lexicon: [],
											ownerAddresses: [],
											localGroups: false,
										},
										access: { setting: "workspace", selfChange: "allow", absent: [] },
										sandbox: null,
										attached: false,
									};
								}
								if (header.method === "mission.tool") {
									const params = header.params as { tool?: unknown };
									if (params.tool === "principal_mount") {
										mountCalls += 1;
										if (mountCalls === 1) {
											const reply = yield* conn.call("runner.unload", {
												requestId: "unload-busy",
												reason: "idle",
											});
											busyReply = reply.result;
										}
										return {
											role: "assigned_staff",
											names: ["read"],
											generation: 1,
											watermark: 0,
											turnHeld: false,
										};
									}
								}
								if (header.method === "runner.wake") {
									const state = Schema.decodeUnknownSync(
										Schema.Struct({
											wake: Schema.Struct({
												active: Schema.Boolean,
												at: Schema.optionalKey(Schema.Int),
											}),
											shortSleep: Schema.Boolean,
										}),
									)(header.params);
									if (state.wake.at === undefined && !readyDone) {
										readyDone = true;
										yield* Deferred.succeed(ready, undefined).pipe(Effect.ignore);
									}
								}
								if (header.method === "submission.settled")
									yield* Deferred.succeed(settled, header.params).pipe(Effect.ignore);
								return { ok: true };
							}),
					});
					const record = {
						mode: "work",
						executiveRole: "assigned_staff",
						threadDir,
						runnerInstanceId,
						hostId,
						placementEpoch: 1,
						model,
						replayCassettePath,
						socketPath,
						spawnSecret,
					};
					const proc = yield* Effect.acquireRelease(
						Effect.sync(() =>
							Bun.spawn(
								[
									process.execPath,
									join(REPO_ROOT, "apps/cli/src/main.ts"),
									"runner",
									"--thread",
									threadId,
								],
								{
									env: { PATH: process.env.PATH, HOME: root },
									stdin: new Blob([JSON.stringify(record)]),
									stdout: "pipe",
									stderr: "pipe",
								},
							),
						),
						(p) =>
							Effect.promise(async () => {
								if (p.exitCode === null) p.kill("SIGKILL");
								await p.exited;
							}),
					);
					yield* Deferred.await(ready);
					const submitted = yield* listener.callRunner(threadId, "thread.deliver", {
						deliveries: [
							{
								requestId: "unload-launch",
								kind: "message",
								sender: { type: "service", id: "fixture" },
								receipt: "settled",
								payload: {
									content: [{ type: "text", text: "Check mid-turn unload" }],
									data: {
										missionId: "01J9MANT000000000000000704",
										generation: 1,
										kind: "launch",
										runId: "run_unload",
									},
									uploads: [],
									whenBusy: "followUp",
								},
							},
						],
					});
					const receipt = Schema.decodeUnknownSync(RpThreadDeliverResult)(submitted.result);
					expect(receipt.results[0]).toMatchObject({ result: "applied", placed: "run" });
					expect(yield* Deferred.await(settled)).toMatchObject({
						requestId: "unload-launch",
						status: "settled",
						acted: true,
					});
					expect(busyReply).toMatchObject({ busy: true });
					const unload = yield* listener.callRunner(threadId, "runner.unload", {
						requestId: "unload-idle",
						reason: "idle",
					});
					expect(unload.result).toMatchObject({ ok: true });
					const followUp = yield* Effect.exit(
						listener.callRunner(threadId, "thread.deliver", {
							deliveries: [
								{
									requestId: "after-unload",
									kind: "input",
									sender: { type: "device", id: "fixture" },
									receipt: "settled",
									payload: {
										content: [{ type: "text", text: "Should fail" }],
										data: {},
										uploads: [],
										whenBusy: "followUp",
									},
								},
							],
						}),
					);
					expect(Exit.isFailure(followUp)).toBe(true);
					const [code, stdout, stderr] = yield* Effect.promise(() =>
						Promise.all([
							proc.exited,
							new Response(proc.stdout).text(),
							new Response(proc.stderr).text(),
						]),
					);
					expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
					expect(JSON.parse(stdout)).toMatchObject({ mode: "work", lastOutcome: "done" });
				}).pipe(Effect.timeout("10 seconds")),
			),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 15000);

test("assigned_staff reuses a single runner across generations and same-generation missions without stale principalGeneration", async () => {
	const { Database } = await import("bun:sqlite");
	const { startRpSocketListener } = await import("@hudson/host/runners");
	const { recordCassette } = await import("@hudson/inference/replay");
	const { RP_PROTOCOL_VERSION, RpHello, RpThreadDeliverResult } = await import(
		"@hudson/protocol/rp"
	);
	const Schema = await import("effect/Schema");
	const Deferred = await import("effect/Deferred");
	const root = mkdtempSync(join(tmpdir(), "hudson-rp-reuse-"));
	const threadId = "thr_01J9MANT000000000000000004";
	const hostId = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa";
	const runnerInstanceId = "rnr_01J9MANT000000000000000004";
	const threadDir = join(root, threadId);
	const model = "gpt-5-mini";
	const socketPath = join(root, "runner.sock");
	const spawnSecret = crypto.randomUUID();
	const usage = {
		inputTokens: 12,
		outputTokens: 1,
		totalTokens: 13,
		cachedTokens: 0,
		reasoningTokens: 0,
		estimatedPlanCredits: 0,
		replay: true,
	};
	const candidateArgs = JSON.stringify({
		source: {
			sourceHome: "proj_01J9MANT000000000000000020",
			threadId,
			entryId: 1,
			entryDigest: "a".repeat(64),
			start: 0,
			end: 10,
		},
	});
	const makeToolTurn = (callId: string) => ({
		events: [
			{
				_tag: "ToolCallStart" as const,
				callId,
				name: "strategic_candidate",
				outputIndex: 0,
			},
			{
				_tag: "ToolCallDone" as const,
				callId,
				name: "strategic_candidate",
				argumentsJson: candidateArgs,
				outputIndex: 0,
			},
			{
				_tag: "ResponseCompleted" as const,
				responseId: `${callId}-res`,
				model,
				usage,
				stopReason: "tool_calls" as const,
				response: {
					responseId: `${callId}-res`,
					model,
					provider: "openai" as const,
					usage,
					stopReason: "tool_calls" as const,
					text: "",
					toolCalls: [
						{
							callId,
							name: "strategic_candidate",
							argumentsJson: candidateArgs,
						},
					],
				},
			},
		],
	});
	const makeFinalTurn = (id: string, text: string) => ({
		events: [
			{
				_tag: "ResponseCompleted" as const,
				responseId: id,
				model,
				usage,
				stopReason: "stop" as const,
				response: {
					responseId: id,
					model,
					provider: "openai" as const,
					usage,
					stopReason: "stop" as const,
					text,
					toolCalls: [],
				},
			},
		],
	});
	try {
		await seedLocalThread({
			threadDir,
			threadId,
			hostId,
			runnerInstanceId,
			title: "Standing reuse thread",
		});
		const replayCassettePath = join(root, "turns.json");
		writeFileSync(
			replayCassettePath,
			JSON.stringify(
				recordCassette({
					cassetteId: "standing-reuse",
					mode: "ordered",
					turns: [
						makeToolTurn("sc-1"),
						makeFinalTurn("done-1", "Launch 1 settled"),
						makeToolTurn("sc-2"),
						makeFinalTurn("done-2", "Launch 2 settled"),
						makeToolTurn("sc-3"),
						makeFinalTurn("done-3", "Launch 3 settled"),
					],
				}),
			),
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const ready = yield* Deferred.make<void>();
					const heldGen2 = yield* Deferred.make<void>();
					const settled1 = yield* Deferred.make<unknown>();
					const settled2 = yield* Deferred.make<unknown>();
					const settled3 = yield* Deferred.make<unknown>();
					let readyDone = false;
					let phase = 1;
					let rejectGen1InPhase2 = true;
					const mountCallsByPhase: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
					const candidateCalls: Array<{
						missionId?: unknown;
						generation?: unknown;
						runId?: unknown;
						principalGeneration?: unknown;
					}> = [];
					const listener = yield* startRpSocketListener({
						socketPath,
						onFrame: (header, _body, conn) =>
							Effect.gen(function* () {
								if (header.method === "runner.hello") {
									const hello = Schema.decodeUnknownSync(RpHello)(header.params);
									conn.bindRunner({
										threadId,
										runnerInstanceId,
										placementEpoch: hello.placementEpoch,
										writerEpoch: hello.writerEpoch,
										mode: "work",
									});
									return {
										rp: RP_PROTOCOL_VERSION,
										daemonInstanceId: "fixture-daemon",
										subscriptions: [],
										hold: false,
									};
								}
								if (header.method === "policy.snapshot.get") {
									return {
										rev: 1,
										agent: { id: threadId, kind: "staff", thread: threadId },
										rules: [],
										preauths: [],
										guard: {
											thresholds: {
												asked: 0.5,
												scopeFit: 0.5,
												regret: 0.5,
												messageRegret: 0.5,
												asWritten: 0.5,
											},
											lexicon: [],
											ownerAddresses: [],
											localGroups: false,
										},
										access: { setting: "workspace", selfChange: "allow", absent: [] },
										sandbox: null,
										attached: false,
									};
								}
								if (header.method === "mission.tool") {
									const params = header.params as {
										tool?: unknown;
										missionId?: unknown;
										generation?: unknown;
										runId?: unknown;
										principalGeneration?: unknown;
									};
									if (params.tool === "principal_mount") {
										mountCallsByPhase[phase] = (mountCallsByPhase[phase] ?? 0) + 1;
										if (phase === 1) {
											return {
												role: "assigned_staff",
												names: ["read", "apply_patch", "strategic_candidate"],
												generation: 1,
												watermark: 0,
												turnHeld: false,
											};
										}
										if (phase === 2 && rejectGen1InPhase2) {
											return {
												role: "assigned_staff",
												names: ["read", "apply_patch", "strategic_candidate"],
												generation: 1,
												watermark: 0,
												turnHeld: false,
											};
										}
										return {
											role: "assigned_staff",
											names: ["read", "strategic_candidate"],
											generation: 2,
											watermark: 0,
											turnHeld: false,
										};
									}
									if (params.tool === "strategic_candidate") {
										candidateCalls.push({
											missionId: params.missionId,
											generation: params.generation,
											runId: params.runId,
											principalGeneration: params.principalGeneration,
										});
										return { candidate: `cand-${phase}` };
									}
								}
								if (header.method === "runner.wake") {
									const state = Schema.decodeUnknownSync(
										Schema.Struct({
											wake: Schema.Struct({
												active: Schema.Boolean,
												at: Schema.optionalKey(Schema.Int),
											}),
											shortSleep: Schema.Boolean,
										}),
									)(header.params);
									if (state.wake.at !== undefined && phase === 2 && rejectGen1InPhase2) {
										rejectGen1InPhase2 = false;
										yield* Deferred.succeed(heldGen2, undefined).pipe(Effect.ignore);
									} else if (state.wake.at === undefined && !readyDone) {
										readyDone = true;
										yield* Deferred.succeed(ready, undefined).pipe(Effect.ignore);
									}
								}
								if (header.method === "submission.settled") {
									const reqId = (header.params as { requestId?: string }).requestId;
									if (reqId === "launch-1")
										yield* Deferred.succeed(settled1, header.params).pipe(Effect.ignore);
									if (reqId === "launch-2")
										yield* Deferred.succeed(settled2, header.params).pipe(Effect.ignore);
									if (reqId === "launch-3")
										yield* Deferred.succeed(settled3, header.params).pipe(Effect.ignore);
								}
								return { ok: true };
							}),
					});
					const record = {
						mode: "work",
						executiveRole: "assigned_staff",
						threadDir,
						runnerInstanceId,
						hostId,
						placementEpoch: 1,
						model,
						replayCassettePath,
						socketPath,
						spawnSecret,
					};
					const proc = yield* Effect.acquireRelease(
						Effect.sync(() =>
							Bun.spawn(
								[
									process.execPath,
									join(REPO_ROOT, "apps/cli/src/main.ts"),
									"runner",
									"--thread",
									threadId,
								],
								{
									env: { PATH: process.env.PATH, HOME: root },
									stdin: new Blob([JSON.stringify(record)]),
									stdout: "pipe",
									stderr: "pipe",
								},
							),
						),
						(p) =>
							Effect.promise(async () => {
								if (p.exitCode === null) p.kill("SIGKILL");
								await p.exited;
							}),
					);
					const readLatestTools = () => {
						const db = new Database(join(threadDir, "thread.sqlite"), { readonly: true });
						try {
							const row = db
								.query<{ tools_bytes: Uint8Array }, []>(
									"SELECT tools_bytes FROM thread_prefix_epochs ORDER BY prefix_epoch DESC LIMIT 1",
								)
								.get();
							const decoded = row ? new TextDecoder().decode(row.tools_bytes) : "[]";
							return (JSON.parse(decoded) as Array<{ name: string }>).map((t) => t.name);
						} finally {
							db.close();
						}
					};
					const deliverLaunch = (
						requestId: string,
						missionId: string,
						generation: number,
						runId: string,
					) =>
						listener.callRunner(threadId, "thread.deliver", {
							deliveries: [
								{
									requestId,
									kind: "message",
									sender: { type: "service", id: "fixture" },
									receipt: "settled",
									payload: {
										content: [{ type: "text", text: `Run ${requestId}` }],
										data: { missionId, generation, kind: "launch", runId },
										uploads: [],
										whenBusy: "followUp",
									},
								},
							],
						});
					yield* Deferred.await(ready);
					const r1 = yield* deliverLaunch("launch-1", "01J9MANT000000000000000701", 1, "run_g1");
					expect(
						Schema.decodeUnknownSync(RpThreadDeliverResult)(r1.result).results[0],
					).toMatchObject({ result: "applied", placed: "run" });
					expect(yield* Deferred.await(settled1)).toMatchObject({
						requestId: "launch-1",
						status: "settled",
						acted: true,
					});
					expect(candidateCalls[0]).toEqual({
						missionId: "01J9MANT000000000000000701",
						generation: 1,
						runId: "run_g1",
						principalGeneration: 1,
					});
					expect(readLatestTools()).toContain("apply_patch");

					phase = 2;
					const r2 = yield* deliverLaunch("launch-2", "01J9MANT000000000000000702", 2, "run_g2");
					expect(
						Schema.decodeUnknownSync(RpThreadDeliverResult)(r2.result).results[0],
					).toMatchObject({ result: "applied", placed: "run" });
					yield* Deferred.await(heldGen2);
					expect(yield* Deferred.await(settled2)).toMatchObject({
						requestId: "launch-2",
						status: "settled",
						acted: true,
					});
					expect(candidateCalls[1]).toEqual({
						missionId: "01J9MANT000000000000000702",
						generation: 2,
						runId: "run_g2",
						principalGeneration: 2,
					});
					const tools2 = readLatestTools();
					expect(tools2).toContain("strategic_candidate");
					expect(tools2).not.toContain("apply_patch");

					phase = 3;
					const r3 = yield* deliverLaunch("launch-3", "01J9MANT000000000000000703", 2, "run_g3");
					expect(
						Schema.decodeUnknownSync(RpThreadDeliverResult)(r3.result).results[0],
					).toMatchObject({ result: "applied", placed: "run" });
					expect(yield* Deferred.await(settled3)).toMatchObject({
						requestId: "launch-3",
						status: "settled",
						acted: true,
					});
					expect(mountCallsByPhase[3]).toBeGreaterThan(0);
					expect(candidateCalls[2]).toEqual({
						missionId: "01J9MANT000000000000000703",
						generation: 2,
						runId: "run_g3",
						principalGeneration: 2,
					});

					const unload = yield* listener.callRunner(threadId, "runner.unload", {
						requestId: "unload",
						reason: "idle",
					});
					expect(unload.result).toMatchObject({ ok: true });
					const [code, stdout, stderr] = yield* Effect.promise(() =>
						Promise.all([
							proc.exited,
							new Response(proc.stdout).text(),
							new Response(proc.stderr).text(),
						]),
					);
					expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
					expect(JSON.parse(stdout)).toMatchObject({ mode: "work", lastOutcome: "done" });
				}).pipe(Effect.timeout("20 seconds")),
			),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 25000);

test("hudson daemon run redacts ownerToken and home paths in connector coverage report failed stderr diagnostics", async () => {
	const { createServer } = await import("node:net");
	const { openOwnerSocket } = await import("@hudson/client/owner-socket");
	const { decodeEnvelope } = await import("@hudson/protocol/codec");
	const { encodeFramedEnvelope, FrameDecoder } = await import("@hudson/protocol/frame");
	const { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } = await import(
		"@hudson/protocol/ssp"
	);

	const root = mkdtempSync(join(tmpdir(), "hh-cli-d-"));
	const userHome = join(root, "user-home");
	const hudHome = join(root, "hudson");
	const fakeSock = join(root, "fake.sock");
	mkdirSync(userHome, { recursive: true, mode: 0o700 });
	ensureHostLayoutSync(hudHome);

	const connectorServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			return Response.json({ state: "stale", reason: "OAuth refresh failed" }, { status: 503 });
		},
	});

	const sentinelHomePath = "/Users/testowner";
	let daemonProc: ReturnType<typeof Bun.spawn> | undefined;
	let fakeSspServer: ReturnType<typeof createServer> | undefined;
	try {
		const accountId = `acct_${"e".repeat(26)}`;
		writeFileSync(
			join(hudHome, "executive-connectors.json"),
			JSON.stringify([
				{
					scope: accountId,
					domain: "calendar",
					baseURL: connectorServer.url.origin,
					audience: ["owner", "chief"],
				},
			]),
			{ mode: 0o600 },
		);

		daemonProc = Bun.spawn(
			[
				process.execPath,
				resolve(REPO_ROOT, "apps/cli/src/main.ts"),
				"daemon",
				"run",
				"--home",
				hudHome,
				"--json",
			],
			{
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					HOME: userHome,
					HUDSON_HOME: hudHome,
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);

		const pumpStream = (stream: ReadableStream<Uint8Array>) => {
			let text = "";
			const waiters = new Set<() => void>();
			const notify = () => {
				for (const wake of waiters) wake();
			};
			void (async () => {
				const reader = stream.getReader();
				const decoder = new TextDecoder();
				try {
					while (true) {
						const next = await reader.read();
						if (next.done) break;
						text += decoder.decode(next.value, { stream: true });
						notify();
					}
					text += decoder.decode();
					notify();
				} catch {
					notify();
				} finally {
					reader.releaseLock();
				}
			})();
			return {
				text: () => text,
				waitFor: async (predicate: (acc: string) => boolean, timeoutMs: number) => {
					const deadline = performance.now() + timeoutMs;
					while (!predicate(text)) {
						const remaining = deadline - performance.now();
						if (remaining <= 0) {
							throw new Error(`Timed out waiting for stream condition; collected: ${text}`);
						}
						await new Promise<void>((resolveWait) => {
							const timer = setTimeout(
								() => {
									waiters.delete(onWake);
									resolveWait();
								},
								Math.min(remaining, 250),
							);
							const onWake = () => {
								clearTimeout(timer);
								waiters.delete(onWake);
								resolveWait();
							};
							waiters.add(onWake);
						});
					}
					return text;
				},
			};
		};

		const stdoutStream = daemonProc.stdout;
		const stderrStream = daemonProc.stderr;
		if (!stdoutStream || typeof stdoutStream === "number") {
			throw new Error("Expected piped stdout");
		}
		if (!stderrStream || typeof stderrStream === "number") {
			throw new Error("Expected piped stderr");
		}
		const stdoutPump = pumpStream(stdoutStream);
		const stderrPump = pumpStream(stderrStream);

		await stdoutPump.waitFor((text) => text.includes('"started":true'), 15_000);
		const daemonJsonPath = join(hudHome, "daemon.json");
		const discovery = JSON.parse(readFileSync(daemonJsonPath, "utf8")) as {
			readonly hostId: string;
			readonly ownerSock: string;
			readonly ownerToken: string;
		};
		expect(discovery.ownerToken.length).toBeGreaterThan(8);

		fakeSspServer = createServer((socket) => {
			const decoder = new FrameDecoder();
			socket.on("data", (chunk) => {
				decoder.push(Uint8Array.from(chunk), (raw) => {
					const header = decodeEnvelope(raw).header;
					if (header.t === "hello") {
						socket.write(
							encodeFramedEnvelope({
								t: "hello.ack",
								protocol: SSP_PROTOCOL_MAJOR,
								minor: SSP_PROTOCOL_MINOR,
								features: [],
								compression: null,
								calls: 16,
								limits: sspSessionDefaults.limits,
								epoch: "AAAAAAAAAAAAAAAAAAAAAA",
								skewMs: 0,
								warnClock: false,
								tokenIssuanceAllowed: true,
								browserFrameBytes: true,
							}),
						);
						return;
					}
					if (header.t === "call") {
						socket.write(
							encodeFramedEnvelope({
								t: "res",
								id: header.id,
								ok: false,
								error: {
									code: "internal",
									message: `token=${discovery.ownerToken} path=${sentinelHomePath}/.hudson/secret-config.json`,
								},
							}),
						);
					}
				});
			});
		});
		await new Promise<void>((resolveListen, rejectListen) => {
			fakeSspServer?.once("error", rejectListen);
			fakeSspServer?.listen(fakeSock, () => resolveListen());
		});

		const realCall = openOwnerSocket({
			ownerSock: discovery.ownerSock,
			ownerToken: discovery.ownerToken,
		});
		await realCall("project.op", {
			projectId: accountId,
			op: "account_init",
			args: {
				chiefThreadId: "thr_01J9MANT000000000000000999",
				ownerName: "Owner",
				timezone: "UTC",
			},
		});
		writeFileSync(daemonJsonPath, JSON.stringify({ ...discovery, ownerSock: fakeSock }), {
			mode: 0o600,
		});

		const readRes = await realCall("project.op", {
			projectId: accountId,
			op: "connector_read",
			args: { domain: "calendar", query: "standup" },
		});
		expect((readRes.result as { readonly state: string }).state).toBe("stale");

		const errText = await stderrPump.waitFor(
			(text) => text.includes("connector coverage report failed:"),
			10_000,
		);
		expect(errText).toContain("connector coverage report failed:");
		expect(errText).toContain("[REDACTED]");
		expect(errText).toContain("~/.hudson/secret-config.json");
		expect(errText).not.toContain(discovery.ownerToken);
		expect(errText).not.toContain(sentinelHomePath);
	} finally {
		if (daemonProc && daemonProc.exitCode === null) {
			daemonProc.kill("SIGTERM");
			await Promise.race([
				daemonProc.exited,
				Bun.sleep(3000).then(() => {
					if (daemonProc && daemonProc.exitCode === null) daemonProc.kill("SIGKILL");
				}),
			]);
		}
		fakeSspServer?.close();
		connectorServer.stop(true);
		rmSync(root, { recursive: true, force: true });
	}
}, 25_000);
