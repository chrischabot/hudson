import { expect, test } from "bun:test";
import { runFullW8 } from "../bench/ring6b/full-w8.ts";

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
