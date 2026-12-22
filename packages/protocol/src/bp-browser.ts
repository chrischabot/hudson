const nativeBrowserRelayTools = ["tabs", "status", "settings", "handoff", "demonstrate"] as const;

const nativeBrowserPageTools = [
	"navigate",
	"snapshot",
	"click",
	"fill",
	"type",
	"press",
	"select",
	"hover",
	"drag",
	"scroll",
	"wait_for",
	"dialog",
	"upload",
	"eval",
	"emulate",
	"webmcp",
] as const;

const nativeBrowserCaptureTools = [
	"screenshot",
	"screenshot_diff",
	"pdf",
	"network",
	"console",
	"recording",
] as const;

const nativeBrowserScriptTools = ["execute"] as const;

export const nativeBrowserTools = [
	...nativeBrowserRelayTools,
	...nativeBrowserPageTools,
	...nativeBrowserCaptureTools,
	...nativeBrowserScriptTools,
] as const;

export type NativeBrowserToolName = (typeof nativeBrowserTools)[number];
type NativeBrowserToolCategory = "relay" | "page" | "capture" | "script";
export type NativeBrowserSurface = "plain" | "execute" | "all";

export interface NativeBrowserToolSpec {
	readonly name: NativeBrowserToolName;
	readonly category: NativeBrowserToolCategory;
	readonly agentName: string;
	readonly surfaces: readonly NativeBrowserSurface[];
}

export const nativeBrowserToolRegistry: readonly NativeBrowserToolSpec[] = Object.freeze(
	nativeBrowserTools.map((name): NativeBrowserToolSpec => {
		const category: NativeBrowserToolCategory = (
			nativeBrowserRelayTools as readonly string[]
		).includes(name)
			? "relay"
			: (nativeBrowserPageTools as readonly string[]).includes(name)
				? "page"
				: (nativeBrowserCaptureTools as readonly string[]).includes(name)
					? "capture"
					: "script";
		const surfaces: readonly NativeBrowserSurface[] =
			name === "execute"
				? ["execute", "all"]
				: name === "status" || name === "tabs"
					? ["plain", "execute", "all"]
					: ["plain", "all"];
		return Object.freeze({ name, category, agentName: `browser_${name}`, surfaces });
	}),
);
