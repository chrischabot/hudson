export const platforms = [
	"darwin-arm64",
	"darwin-x64",
	"linux-arm64",
	"linux-x64",
	"win32-x64",
] as const;
export type Platform = (typeof platforms)[number];
const workloads = ["W1", "W2", "W7", "W8"] as const;
const parity = [
	"xterm-webgl",
	"xterm-canvas-fallback",
	"canvas-2d",
	"pierre-diffs",
	"pdfjs",
	"mcp-sandbox",
	"oauth-loopback",
	"interactive-passkey",
	"native-menu",
	"notification-delivery",
	"installed-update",
	"installed-rollback",
] as const;

export interface PackagedRun {
	platform: Platform;
	shell: "electron";
	workload: (typeof workloads)[number];
	machine: string;
	binarySha256: string;
	daemonSha256: string;
	workbenchSha256: string;
	datasetSha256: string;
	outcomeSha256: string;
	memoryMetric: "footprint" | "pss" | "private-working-set";
	wholeTreeIncludingHelpersAndDaemon: boolean;
	visiblePackaged: boolean;
	treeBytes: number;
	inputToPaintMs: number;
	streamP95Ms: number;
	parity: Readonly<Record<string, boolean>>;
}

const digest = /^[a-f0-9]{64}$/u;

function matchedRun(run: PackagedRun, lockedSha: string | undefined) {
	const metric = run.platform.startsWith("darwin")
		? "footprint"
		: run.platform.startsWith("linux")
			? "pss"
			: "private-working-set";
	const keys = ["daemonSha256", "workbenchSha256", "datasetSha256", "outcomeSha256"] as const;
	return (
		run.shell === "electron" &&
		run.binarySha256 === lockedSha &&
		digest.test(run.binarySha256) &&
		run.machine.length > 0 &&
		keys.every((k) => digest.test(run[k])) &&
		run.visiblePackaged &&
		run.wholeTreeIncludingHelpersAndDaemon &&
		run.memoryMetric === metric &&
		(["treeBytes", "inputToPaintMs", "streamP95Ms"] as const).every(
			(k) => Number.isFinite(run[k]) && run[k] > 0,
		)
	);
}

export function evaluatePromotion(
	platform: Platform,
	runs: readonly PackagedRun[],
	lockedElectronSha?: string,
	localFindings: readonly string[] = [],
) {
	const reasons = new Set<string>(localFindings);
	const required: readonly string[] = [
		...parity,
		platform === "win32-x64" ? "windows-remote-shell" : "local-daemon-sidecar",
	];
	const binaries = new Set<string>(),
		machines = new Set<string>(),
		daemons = new Set<string>(),
		workbenches = new Set<string>();
	for (const workload of workloads) {
		const matching = runs.filter(
			(r) => r.platform === platform && r.workload === workload && r.shell === "electron",
		);
		const run = matching[0];
		if (matching.length !== 1 || !run) {
			reasons.add(`${workload} matched packaged Electron run missing`);
			continue;
		}
		if (!matchedRun(run, lockedElectronSha))
			reasons.add(`${workload} whole-tree, launch or streaming evidence unqualified`);
		binaries.add(run.binarySha256);
		machines.add(run.machine);
		daemons.add(run.daemonSha256);
		workbenches.add(run.workbenchSha256);
		for (const area of required) if (run.parity[area] !== true) reasons.add(area);
	}
	if ([binaries, machines, daemons, workbenches].some((s) => s.size > 1))
		reasons.add("Hardware or artifacts changed across workloads");
	return {
		platform,
		selectedShell: "ring6a-thin-electron" as const,
		deploymentMode:
			platform === "win32-x64" ? ("remote-shell" as const) : ("local-daemon" as const),
		packagedEvidenceStatus:
			reasons.size === 0 ? ("qualified" as const) : ("hardware-required" as const),
		missingEvidence: [...reasons],
	};
}
