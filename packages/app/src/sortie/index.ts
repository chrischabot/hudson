export {
	clampLinearToMinus9Dbfs,
	createSortieAudioSynth,
	SORTIE_CEILING_DBFS,
	SORTIE_CEILING_LINEAR,
	type SortieAudioSynth,
} from "./audio-synth.ts";
export {
	appendHexLine,
	createFrameGovernor,
	type FrameGovernorController,
	generateHexTelemetryLine,
	SORTIE_TARGET_HZ,
	SORTIE_TIER1_INTERVAL_MS,
	SORTIE_TIER2_INTERVAL_MS,
	SORTIE_TIER3_INTERVAL_MS,
} from "./frame-governor.ts";
export { type ProjectedGlobePoint, projectGlobePoint, renderFleetGlobe } from "./globe.ts";
export type {
	SortieAudioSnapshot,
	SortieGovernorSnapshot,
	SortieGovernorTier,
	SortieHexLine,
	SortieHostNode,
	SortieMode,
	SortieNodeStatus,
	SortiePaletteState,
	SortieRouteArc,
} from "./types.ts";
export {
	createSortieState,
	DEFAULT_SORTIE_ARCS,
	DEFAULT_SORTIE_NODES,
	type MountedSortiePalette,
	mountSortiePalette,
	reduceSortiePaletteState,
	SortiePaletteView,
} from "./view.ts";
