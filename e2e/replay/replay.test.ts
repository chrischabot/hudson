import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRedactor } from "@hudson/telemetry/redact";
import {
	decodeSessionTrace,
	type InProcessDaemon,
	replayTrace,
	startInProcessDaemon,
} from "./session-trace.ts";

const TRACE_DIR = join(import.meta.dir, "traces");
const traceFiles = readdirSync(TRACE_DIR)
	.filter((name) => name.endsWith(".json"))
	.sort();

const daemons: InProcessDaemon[] = [];
afterAll(async () => {
	for (const daemon of daemons.splice(0)) await daemon.stop();
});

describe("recorded SSP sessions replay identically against a fresh host", () => {
	test("the committed trace set is present", () => {
		expect(traceFiles.length).toBeGreaterThanOrEqual(3);
	});

	for (const file of traceFiles) {
		test(file.replace(/\.json$/u, ""), async () => {
			const raw = readFileSync(join(TRACE_DIR, file), "utf8");
			expect(createRedactor().containsCredentialPattern(raw)).toBe(false);
			const trace = decodeSessionTrace(JSON.parse(raw));
			const daemon = await startInProcessDaemon();
			daemons.push(daemon);
			const outcome = await replayTrace(trace, daemon);
			if (outcome.mismatch) {
				throw new Error(
					[
						`${trace.scenario} diverged at frame ${outcome.mismatch.index}`,
						`expected: ${outcome.mismatch.expected.join("\n          ")}`,
						`actual:   ${outcome.mismatch.actual.join("\n          ")}`,
						`Re-record with: bun e2e/replay/record.ts --scenario ${trace.scenario}`,
					].join("\n"),
				);
			}
			expect(outcome.contractDrift).toEqual([]);
			expect(outcome.frames).toBe(trace.frames.length);
		}, 60_000);
	}
});
