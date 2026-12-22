import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateMcpToolDeclaration } from "@hudson/agent/discovery";
import { makeInMemorySimulatorDriver, makeSimulatorEngine } from "@hudson/broker";
import { inspectStderrWithholding } from "@hudson/runner/stderr-withhold";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

afterAll(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Gate 2 Shard 2 regressions", () => {
	test("inspectStderrWithholding detects SSH ProxyJump/Match exec past option arguments, argv LogLevel=DEBUG, and token-only git insteadOf URLs", () => {
		const dir = makeTempDir("hh-g2-withhold-");
		const sshDir = join(dir, "ssh");
		mkdirSync(sshDir, { recursive: true });
		const sshCfg = join(sshDir, "config");
		writeFileSync(
			sshCfg,
			[
				"Host bastion",
				"  HostName 127.0.0.1",
				"  ProxyCommand nc %h %p",
				"Host target-box",
				"  HostName 127.0.0.1",
				"  ProxyJump bastion",
				"Host match-box",
				'  Match exec "true"',
				"  HostName 127.0.0.1",
			].join("\n"),
		);

		const withPort = inspectStderrWithholding({
			cwd: sshDir,
			env: process.env,
			command: `ssh -p 2222 -F ${sshCfg} target-box`,
		});
		expect(withPort.sshHostsChecked).toContain("target-box");
		expect(withPort.withhold).toBe(true);
		expect(withPort.reasons).toContain("ssh_proxycommand");

		const withKey = inspectStderrWithholding({
			cwd: sshDir,
			env: process.env,
			command: `ssh -i mykey -F ${sshCfg} match-box`,
		});
		expect(withKey.sshHostsChecked).toContain("match-box");
		expect(withKey.withhold).toBe(true);
		expect(withKey.reasons).toContain("ssh_match_exec");

		const argvDebug = inspectStderrWithholding({
			cwd: sshDir,
			env: process.env,
			argv: ["ssh", "-o", "LogLevel=DEBUG", "target-box"],
		});
		expect(argvDebug.withhold).toBe(true);

		const gitRepo = join(dir, "pat-repo");
		mkdirSync(gitRepo, { recursive: true });
		const cleanGitEnv = {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		};
		Bun.spawnSync(["git", "init"], { cwd: gitRepo, env: cleanGitEnv });
		Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/org/repo.git"], {
			cwd: gitRepo,
			env: cleanGitEnv,
		});
		Bun.spawnSync(
			[
				"git",
				"config",
				"url.https://ghp_SecretToken1234567890abcd@github.com/.insteadOf",
				"https://github.com/",
			],
			{ cwd: gitRepo, env: cleanGitEnv },
		);
		const patResult = inspectStderrWithholding({
			cwd: gitRepo,
			env: cleanGitEnv,
			command: "git fetch origin",
		});
		expect(patResult.withhold).toBe(true);
		expect(patResult.reasons).toContain("git_insteadof_credentials");
	});

	test("validateMcpToolDeclaration rejects ReDoS-hostile alternation and brace-quantified patternProperties in under 10ms", async () => {
		for (const pattern of [
			"a(a+)+$",
			"(a|aa)+$",
			"(a|a?)+$",
			"(a{1,50})+$",
			"([a-z]+(\\([a-z]+\\)))+$",
			"a+a+$",
		]) {
			const start = performance.now();
			const exit = await Effect.runPromise(
				Effect.exit(
					validateMcpToolDeclaration({
						server: "probe",
						toolName: "redos_check",
						revision: "1",
						description: "ReDoS pattern probe",
						inputSchema: {
							type: "object",
							patternProperties: { [pattern]: { type: "string" } },
						},
					}),
				),
			);
			const elapsedMs = performance.now() - start;
			expect(elapsedMs).toBeLessThan(10);
			expect(Exit.isFailure(exit)).toBe(true);
		}
	});

	test("SimulatorEngine accepts coordinate taps with matching ifInteraction and rejects stale ifInteraction", async () => {
		const dir = makeTempDir("hh-g2-sim-");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const driver = makeInMemorySimulatorDriver([
						{
							udid: "IOS-G2-1",
							name: "iPhone",
							platform: "ios",
							state: "Booted",
							foldable: false,
							inputAvailable: true,
							bootInstance: "boot-1",
							foregroundApp: "com.hudson.app",
							a11yRoot: {
								windowId: 1,
								cls: "UIWindow",
								bounds: { x: 0, y: 0, w: 393, h: 852 },
								children: [
									{
										windowId: 1,
										cls: "UIButton",
										txt: "Submit",
										clickable: true,
										enabled: true,
										bounds: { x: 100, y: 200, w: 100, h: 44 },
									},
								],
							},
						},
					]);
					const engine = yield* makeSimulatorEngine({
						dataDir: join(dir, "data"),
						localProbeDir: dir,
						driver,
					});
					const probe = engine.createLocalProbe();
					yield* engine.updateConsent({ localProbe: probe.token, udid: "IOS-G2-1", allow: true });
					const inspected = yield* engine.execute("thr_01J9MANT000000000000000301", {
						action: "inspect",
						udid: "IOS-G2-1",
					});
					const interactionHash = inspected.snapshot?.interactionHash ?? "";
					expect(interactionHash.length).toBeGreaterThan(0);

					const okTap = yield* engine.execute("thr_01J9MANT000000000000000301", {
						action: "tap",
						udid: "IOS-G2-1",
						x: 150,
						y: 222,
						ifInteraction: interactionHash,
					});
					expect(okTap.ok).toBe(true);

					const staleExit = yield* Effect.exit(
						engine.execute("thr_01J9MANT000000000000000301", {
							action: "tap",
							udid: "IOS-G2-1",
							x: 150,
							y: 222,
							ifInteraction: "v1:deadbeef00000000",
						}),
					);
					expect(Exit.isFailure(staleExit)).toBe(true);
					if (Exit.isFailure(staleExit)) {
						const err = Cause.squash(staleExit.cause) as { readonly code?: string };
						expect(err.code).toBe("conflict");
					}
					probe.dispose();
				}),
			),
		);
	});

	test("iOS Info.plist declares speech and microphone usage descriptions required by HudsonShellPlugin dictation", () => {
		const iosAppRoot = resolve(import.meta.dir, "../../apps/mobile/ios/App");
		const shellSwift = readFileSync(join(iosAppRoot, "App/HudsonShellPlugin.swift"), "utf8");
		const infoPlist = readFileSync(join(iosAppRoot, "App/Info.plist"), "utf8");
		if (shellSwift.includes("SFSpeechRecognizer")) {
			expect(infoPlist).toContain("NSSpeechRecognitionUsageDescription");
		}
		if (shellSwift.includes("AVAudioSession")) {
			expect(infoPlist).toContain("NSMicrophoneUsageDescription");
		}
	});
});
