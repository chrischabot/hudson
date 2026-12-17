export type ThemeMode = "light" | "dark";

interface PaletteTokens {
	readonly background: string;
	readonly foreground: string;
	readonly sidebar: string;
	readonly sidebarForeground: string;
	readonly sidebarBorder: string;
	readonly card: string;
	readonly cardForeground: string;
	readonly popover: string;
	readonly popoverForeground: string;
	readonly salver: string;
	readonly primary: string;
	readonly primaryForeground: string;
	readonly secondary: string;
	readonly secondaryForeground: string;
	readonly muted: string;
	readonly mutedForeground: string;
	readonly accent: string;
	readonly accentForeground: string;
	readonly destructive: string;
	readonly destructiveForeground: string;
	readonly border: string;
	readonly input: string;
	readonly ring: string;
	readonly brandBrass: string;
	readonly brandBrassSoft: string;
	readonly brandBaize: string;
	readonly brandBaizeSoft: string;
	readonly brandEspresso: string;
	readonly brandFoam: string;
	readonly statusSuccess: string;
	readonly statusWarning: string;
	readonly statusInfo: string;
}

export const LIGHT_TOKENS: PaletteTokens = {
	background: "#ffffff",
	foreground: "#191919",
	sidebar: "#ececec",
	sidebarForeground: "#191919",
	sidebarBorder: "#dedede",
	card: "#f8f8f8",
	cardForeground: "#191919",
	popover: "#ffffff",
	popoverForeground: "#191919",
	salver: "#ffffff",
	primary: "#191919",
	primaryForeground: "#ffffff",
	secondary: "#f3f3f3",
	secondaryForeground: "#191919",
	muted: "#f3f3f3",
	mutedForeground: "#626262",
	accent: "#e7e7e7",
	accentForeground: "#191919",
	destructive: "#a33131",
	destructiveForeground: "#ffffff",
	border: "#dedede",
	input: "#b8b8b8",
	ring: "#185eaa",
	brandBrass: "#805400",
	brandBrassSoft: "#fff5d8",
	brandBaize: "#185eaa",
	brandBaizeSoft: "#eaf2fc",
	brandEspresso: "#535353",
	brandFoam: "#f3f3f3",
	statusSuccess: "#28613c",
	statusWarning: "#805400",
	statusInfo: "#2369b4",
} as const;

export const DARK_TOKENS: PaletteTokens = {
	background: "#191919",
	foreground: "#eeeeee",
	sidebar: "#262626",
	sidebarForeground: "#eeeeee",
	sidebarBorder: "#373737",
	card: "#252525",
	cardForeground: "#eeeeee",
	popover: "#1f1f1f",
	popoverForeground: "#eeeeee",
	salver: "#1f1f1f",
	primary: "#eeeeee",
	primaryForeground: "#191919",
	secondary: "#303030",
	secondaryForeground: "#eeeeee",
	muted: "#262626",
	mutedForeground: "#b3b3b3",
	accent: "#393939",
	accentForeground: "#eeeeee",
	destructive: "#ff9898",
	destructiveForeground: "#191919",
	border: "#3d3d3d",
	input: "#585858",
	ring: "#8ebeff",
	brandBrass: "#f0c674",
	brandBrassSoft: "#382f1f",
	brandBaize: "#8ebeff",
	brandBaizeSoft: "#1f2d40",
	brandEspresso: "#bdbdbd",
	brandFoam: "#252525",
	statusSuccess: "#90c79f",
	statusWarning: "#f0c674",
	statusInfo: "#8ebeff",
} as const;

const THEME_TOKENS: Readonly<Record<ThemeMode, PaletteTokens>> = {
	light: LIGHT_TOKENS,
	dark: DARK_TOKENS,
} as const;

export const LAYOUT_TOKENS = {
	sidebarDefaultWidthPx: 274,
	sidebarMinWidthPx: 208,
	sidebarMaxWidthPx: 480,
	sidebarOverlayBreakpointPx: 848,
	compactSheetBreakpointPx: 768,
	desktopSplitBreakpointPx: 900,
	inspectorDockHidePx: 876,
	inspectorDockShowPx: 900,
	wideBreakpointPx: 1280,
	baizeBoundaryWidthPx: 2,
	codeLineHeightPx: 19,
} as const;

export function themeColorForMode(mode: ThemeMode): string {
	return THEME_TOKENS[mode].background;
}

function parseHexChannel(hex: string, offset: number): number {
	const raw = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
	return raw <= 0.03928 ? raw / 12.92 : ((raw + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
	const clean = hex.startsWith("#") ? hex.slice(1) : hex;
	const r = parseHexChannel(clean, 0);
	const g = parseHexChannel(clean, 2);
	const b = parseHexChannel(clean, 4);
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(foregroundHex: string, backgroundHex: string): number {
	const l1 = relativeLuminance(foregroundHex);
	const l2 = relativeLuminance(backgroundHex);
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}
