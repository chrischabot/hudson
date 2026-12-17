import { expect, test } from "bun:test";
import { runFullW8 } from "../bench/ring6b/full-w8.ts";
import { withTempDirectory } from "../bench/ring6b/harness.ts";
import { decisionTable, runHeadToHead, writeHeadToHead } from "../bench/ring6b/head-to-head.ts";
import { evaluatePromotion, type PackagedRun } from "../bench/ring6b/promotion.ts";

test("three live surfaces render every committed prefix across a fenced SQLite handoff", async () => {
	const w8 = await runFullW8();
	const prefixes = [
		"Three",
		"Three surfaces",
		"Three surfaces share",
		"Three surfaces share one",
		"Three surfaces share one live",
		"Three surfaces share one live thread.",
	];
	expect(w8.frames.map((frame) => frame.seq)).toEqual([2, 3, 4, 5, 6, 7]);
	expect(w8.frames.map((frame) => frame.expected)).toEqual(prefixes);
	for (const [index, frame] of w8.frames.entries()) {
		expect(Object.keys(frame.surfaces)).toEqual(["desktopA", "desktopB", "tui"]);
		for (const surface of Object.values(frame.surfaces)) expect(surface.text).toBe(prefixes[index]);
	}
	expect(new Set([process.pid, w8.tuiPid]).size).toBe(2);
	expect(w8.initialElectionGeneration).toBe(1);
	expect(w8.successorElectionGeneration).toBeGreaterThanOrEqual(2);
	expect(w8.maxElectionGeneration).toBeGreaterThanOrEqual(w8.successorElectionGeneration);
	expect(w8.previousLeaderFenced).toBe(true);
	expect(w8.uniqueWireSends).toBe(3);
	expect(w8.duplicateSendCount).toBe(0);
	for (const result of Object.values(w8.settled))
		expect(result).toEqual({ count: 2, stable: true, rerenders: 0 });
	expect(w8.tuiExit).toBe(0);
}, 90000);

test("standalone Full W8 closes its resources and returns control within 45 seconds", async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			'import {runFullW8} from "./bench/ring6b/full-w8.ts"; const report = await runFullW8(); console.log(report.frames.at(-1).expected);',
		],
		{
			cwd: `${import.meta.dir}/..`,
			env: process.env,
			timeout: 45000,
			killSignal: "SIGKILL",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(err).toBe("");
	expect(code).toBe(0);
	expect(out.trim()).toBe("Three surfaces share one live thread.");
}, 50000);

test("Electron renderer workloads, shell closures, and packaged run qualification feed the ADR-E08 decision", async () => {
	const report = await runHeadToHead();
	await withTempDirectory(async (dir) => {
		await writeHeadToHead(report, dir);
		const receipt = Bun.file(`${dir}/head-to-head.json`),
			table = Bun.file(`${dir}/decision.md`);
		expect(await receipt.json()).toEqual(report);
		const markdown = await table.text();
		expect(markdown).toContain("ADR-E08 decisions");
		const json = await receipt.text();
		await writeHeadToHead(report, dir);
		expect(await receipt.text()).toBe(json);
		expect(await table.text()).toBe(markdown);
	});
	expect(report.baseline.platform).toBe("darwin-arm64");
	expect(report.baseline.compiled.runs).toBe(50);
	expect(report.cli.compiled.runs).toBe(50);
	const electron = report.rendererWorkloads.electron;
	expect(electron.W1.rendererMountMs.count).toBe(2);
	expect(electron.W2.tokenLatency.count).toBe(200);
	expect(electron.W2.liveTailUpdateObserved).toBe(true);
	expect(electron.W2.settledRowRerendersDuringStream).toBe(0);
	expect(electron.W7.pierreDiff50Files.details.filesRendered).toBe(50);
	expect(electron.W7.teardown50xLeakCheck.cycles).toBe(50);
	expect(electron.W7.teardown50xLeakCheck.completedPdfRenders).toBe(50);
	expect(electron.W8).toMatchObject({
		tokens: 6,
		wireSends: 3,
		duplicateSends: 0,
		previousLeaderFenced: true,
		finalText: "Three surfaces share one live thread.",
	});
	expect(report.decisions.map((d) => d.platform)).toEqual([
		"darwin-arm64",
		"darwin-x64",
		"linux-arm64",
		"linux-x64",
		"win32-x64",
	]);
	for (const decision of report.decisions) {
		expect(decision.selectedShell).toBe("ring6a-thin-electron");
		expect(decision.deploymentMode).toBe(
			decision.platform === "win32-x64" ? "remote-shell" : "local-daemon",
		);
		expect(decision.packagedEvidenceStatus).toBe("hardware-required");
		expect(decision.missingEvidence.length).toBeGreaterThan(0);
		expect(decisionTable(report)).toContain(`| ${decision.platform} |`);
	}
	const lockedElectronSha = "a".repeat(64);
	const fullParity: Record<string, boolean> = {
		"xterm-webgl": true,
		"xterm-canvas-fallback": true,
		"canvas-2d": true,
		"pierre-diffs": true,
		pdfjs: true,
		"mcp-sandbox": true,
		"oauth-loopback": true,
		"interactive-passkey": true,
		"native-menu": true,
		"notification-delivery": true,
		"installed-update": true,
		"installed-rollback": true,
		"local-daemon-sidecar": true,
	};
	const qualifiedRuns: PackagedRun[] = (["W1", "W2", "W7", "W8"] as const).map((workload) => ({
		platform: "darwin-arm64",
		shell: "electron",
		workload,
		machine: "mac-studio-m3",
		binarySha256: lockedElectronSha,
		daemonSha256: "b".repeat(64),
		workbenchSha256: "c".repeat(64),
		datasetSha256: "d".repeat(64),
		outcomeSha256: "e".repeat(64),
		memoryMetric: "footprint",
		wholeTreeIncludingHelpersAndDaemon: true,
		visiblePackaged: true,
		treeBytes: 180_000_000,
		inputToPaintMs: 42,
		streamP95Ms: 8.5,
		parity: fullParity,
	}));
	const qualified = evaluatePromotion("darwin-arm64", qualifiedRuns, lockedElectronSha);
	expect(qualified.selectedShell).toBe("ring6a-thin-electron");
	expect(qualified.packagedEvidenceStatus).toBe("qualified");
	expect(qualified.missingEvidence).toEqual([]);
	const mismatched = evaluatePromotion("darwin-arm64", qualifiedRuns, "f".repeat(64));
	expect(mismatched.packagedEvidenceStatus).toBe("hardware-required");
	expect(mismatched.missingEvidence.length).toBeGreaterThan(0);
	expect(report.closure.passed).toBe(true);
	expect(report.closure.forbiddenBytes).toBe(0);
	expect(report.closure.targetsAudited).toBe(10);
	expect(report.closure.results.every((r) => r.success && r.chunkCount > 0)).toBe(true);
}, 600000);
