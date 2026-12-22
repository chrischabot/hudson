import type { SupportedLocale } from "../i18n.ts";

export type SortieMode = "full" | "calm";

export type SortieGovernorTier = "tier1-11hz" | "tier2-throttled" | "tier3-minimal";

export type SortieNodeStatus = "running" | "waiting" | "idle" | "failed" | "offline";

export interface SortieHostNode {
	readonly hostId: string;
	readonly label: string;
	readonly region: string;
	readonly latDeg: number;
	readonly lonDeg: number;
	readonly status: SortieNodeStatus;
	readonly activeThreads: number;
	readonly rttMs: number | null;
}

export interface SortieRouteArc {
	readonly id: string;
	readonly fromHostId: string;
	readonly toHostId: string;
	readonly carrier: "lan" | "rtc" | "hub";
	readonly active: boolean;
}

export interface SortieHexLine {
	readonly seq: number;
	readonly timestampMs: number;
	readonly hexAddr: string;
	readonly payloadHex: string;
	readonly ascii: string;
	readonly tier: SortieGovernorTier;
}

export interface SortieGovernorSnapshot {
	readonly tier: SortieGovernorTier;
	readonly targetHz: number;
	readonly intervalMs: number;
	readonly lastFrameMs: number;
	readonly droppedFrames: number;
	readonly recoveryStreak: number;
}

export interface SortieAudioSnapshot {
	readonly available: boolean;
	readonly enabled: boolean;
	readonly muted: boolean;
	readonly ceilingDbfs: number;
	readonly ceilingLinear: number;
	readonly activeGainLinear: number;
	readonly voicesTriggered: number;
}

export interface SortiePaletteState {
	readonly open: boolean;
	readonly mode: SortieMode;
	readonly locale: SupportedLocale;
	readonly yawRad: number;
	readonly pitchRad: number;
	readonly selectedHostId: string | null;
	readonly nodes: readonly SortieHostNode[];
	readonly arcs: readonly SortieRouteArc[];
	readonly hexLines: readonly SortieHexLine[];
	readonly governor: SortieGovernorSnapshot;
	readonly audio: SortieAudioSnapshot;
}
