import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const folder = join(root, "out/mission-control/evidence");

const git = (...args: string[]) => {
	try {
		return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
	} catch {
		return "";
	}
};

interface Evidence {
	readonly run: string;
	readonly kind: "scripted" | "packaged" | "human";
	readonly cases: readonly string[];
	readonly seed?: number;
	readonly unexercised?: readonly string[];
	readonly steps: readonly {
		readonly at: string;
		readonly expected: unknown;
		readonly observed: unknown;
	}[];
}

// invariant(mission-control-journeys): a run is kept as it happened, with the build it ran on. A retry gets its own record and never replaces a failed one.
export function keepEvidence(evidence: Evidence, result: "passed" | "failed", divergence?: string) {
	mkdirSync(folder, { recursive: true });
	const at = new Date().toISOString();
	const path = join(folder, `${evidence.run}-${at.replaceAll(/[:.]/gu, "-")}.json`);
	writeFileSync(
		path,
		JSON.stringify(
			{
				...evidence,
				at,
				result,
				...(divergence ? { divergence } : {}),
				build: {
					commit: git("rev-parse", "HEAD") || "unversioned copy",
					changed: git("status", "--porcelain").split("\n").filter(Boolean).length,
					runtime: `bun ${Bun.version}`,
					platform: `${process.platform} ${process.arch}`,
				},
			},
			null,
			2,
		),
	);
	return path;
}
