import type {
	SortieGovernorSnapshot,
	SortieGovernorTier,
	SortieHexLine,
	SortieHostNode,
	SortieMode,
} from "./types.ts";

export const SORTIE_TARGET_HZ = 11 as const;
export const SORTIE_TIER1_INTERVAL_MS = Math.round(1000 / SORTIE_TARGET_HZ);
export const SORTIE_TIER2_INTERVAL_MS = 182 as const;
export const SORTIE_TIER3_INTERVAL_MS = 500 as const;

const TIER1_BUDGET_MS = 16.7;
const TIER2_BUDGET_MS = 33.4;
const RECOVERY_STREAK_THRESHOLD = 6;
const MAX_HEX_HISTORY = 24;

export interface FrameGovernorController {
	readonly snapshot: () => SortieGovernorSnapshot;
	readonly recordFrame: (
		frameDurationMs: number,
		opts: { readonly mode: SortieMode; readonly hidden: boolean; readonly reducedMotion: boolean },
	) => SortieGovernorSnapshot;
	readonly reset: () => SortieGovernorSnapshot;
}

function tierParams(tier: SortieGovernorTier): {
	readonly targetHz: number;
	readonly intervalMs: number;
} {
	switch (tier) {
		case "tier1-11hz":
			return { targetHz: SORTIE_TARGET_HZ, intervalMs: SORTIE_TIER1_INTERVAL_MS };
		case "tier2-throttled":
			return { targetHz: 5.5, intervalMs: SORTIE_TIER2_INTERVAL_MS };
		case "tier3-minimal":
			return { targetHz: 2, intervalMs: SORTIE_TIER3_INTERVAL_MS };
	}
}

export function createFrameGovernor(
	initialTier: SortieGovernorTier = "tier1-11hz",
): FrameGovernorController {
	let tier: SortieGovernorTier = initialTier;
	let lastFrameMs = 0;
	let droppedFrames = 0;
	let recoveryStreak = 0;

	const buildSnapshot = (): SortieGovernorSnapshot => {
		const params = tierParams(tier);
		return {
			tier,
			targetHz: params.targetHz,
			intervalMs: params.intervalMs,
			lastFrameMs,
			droppedFrames,
			recoveryStreak,
		};
	};

	return {
		snapshot: buildSnapshot,
		recordFrame: (frameDurationMs, opts) => {
			lastFrameMs = Math.max(0, Number.isFinite(frameDurationMs) ? frameDurationMs : 0);
			if (opts.hidden || opts.reducedMotion || opts.mode === "calm") {
				tier = "tier3-minimal";
				recoveryStreak = 0;
				return buildSnapshot();
			}
			if (lastFrameMs > TIER2_BUDGET_MS) {
				droppedFrames += 1;
				recoveryStreak = 0;
				tier = "tier3-minimal";
				return buildSnapshot();
			}
			if (lastFrameMs > TIER1_BUDGET_MS) {
				droppedFrames += 1;
				recoveryStreak = 0;
				if (tier === "tier1-11hz") tier = "tier2-throttled";
				return buildSnapshot();
			}
			recoveryStreak += 1;
			if (recoveryStreak >= RECOVERY_STREAK_THRESHOLD) {
				recoveryStreak = 0;
				if (tier === "tier3-minimal") tier = "tier2-throttled";
				else if (tier === "tier2-throttled") tier = "tier1-11hz";
			}
			return buildSnapshot();
		},
		reset: () => {
			tier = initialTier;
			lastFrameMs = 0;
			droppedFrames = 0;
			recoveryStreak = 0;
			return buildSnapshot();
		},
	};
}

function toHexByte(n: number): string {
	return (n & 0xff).toString(16).padStart(2, "0");
}

export function generateHexTelemetryLine(
	seq: number,
	nodes: readonly SortieHostNode[],
	timestampMs: number,
	tier: SortieGovernorTier,
): SortieHexLine {
	const bytes: number[] = [];
	const node = nodes.length > 0 ? nodes[seq % nodes.length] : undefined;
	const activeThreads = node?.activeThreads ?? 0;
	const rtt = Math.min(255, Math.max(0, Math.round(node?.rttMs ?? 255)));
	const statusByte =
		node?.status === "running"
			? 0x41
			: node?.status === "waiting"
				? 0x57
				: node?.status === "failed"
					? 0x45
					: node?.status === "offline"
						? 0x30
						: 0x49;
	let seed = (seq * 0x9e3779b1 + (timestampMs & 0xffff)) >>> 0;
	for (let i = 0; i < 8; i += 1) {
		if (i === 0) bytes.push(seq & 0xff);
		else if (i === 1) bytes.push(statusByte);
		else if (i === 2) bytes.push(activeThreads & 0xff);
		else if (i === 3) bytes.push(rtt);
		else {
			seed = (Math.imul(seed ^ (seed >>> 15), 0x85ebca6b) + i) >>> 0;
			bytes.push((seed >>> 16) & 0xff);
		}
	}
	const hexAddr = `0x${((seq * 16) & 0xffff).toString(16).padStart(4, "0")}`;
	const payloadHex = bytes.map(toHexByte).join(" ");
	const label = node?.hostId ?? "fleet";
	const ascii = `${label.slice(0, 6).padEnd(6, ".")} ${String.fromCharCode(statusByte)}${String(activeThreads).padStart(2, "0")}`;
	return { seq, timestampMs, hexAddr, payloadHex, ascii, tier };
}

export function appendHexLine(
	history: readonly SortieHexLine[],
	next: SortieHexLine,
): readonly SortieHexLine[] {
	const merged = [...history, next];
	return merged.length > MAX_HEX_HISTORY ? merged.slice(merged.length - MAX_HEX_HISTORY) : merged;
}
