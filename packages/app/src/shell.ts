export { createHudsonAppController } from "./shell/controller.ts";
export { mountHudsonApp, renderHudsonAppSsr } from "./shell/mount.ts";
export { applySettingsFieldChange } from "./shell/root-handlers.ts";
export type {
	CreateHudsonAppControllerOptions,
	HudsonAppController,
	HudsonAppShellProps,
	HudsonAppSsrResult,
	MountedHudsonApp,
	ShellViewerPlacement,
} from "./shell/types.ts";
export { HudsonAppShell } from "./shell/view.ts";
export { createThreadViewData, resolveTheme } from "./shell/workspace-defaults.ts";
