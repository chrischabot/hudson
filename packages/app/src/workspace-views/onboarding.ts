import type * as Html from "@effect/ui/html/Html";
import { Button, ButtonGroup, Card, Switch } from "@hudson/ui";
import { OnboardingFrame, type OnboardingStepId } from "./onboarding-frame.ts";
import { OnboardingImportPanel, type OnboardingImportState } from "./onboarding-import.ts";
import {
	OnboardingAppearanceStep,
	type OnboardingConnectState,
	OnboardingConnectStep,
	OnboardingFirstSessionStep,
	OnboardingFolderStep,
} from "./onboarding-steps.ts";
import type { SettingsViewData, ThemePreference, WorkspaceViewCallbacks } from "./types.ts";

export {
	ONBOARDING_PREVIEW_SCENES,
	ONBOARDING_STEPS,
	OnboardingFrame,
	type OnboardingStepId,
	SetupPromptView,
} from "./onboarding-frame.ts";
export {
	defaultSelectedImportIds,
	OnboardingImportPanel,
	type OnboardingImportState,
} from "./onboarding-import.ts";
export {
	PairScreenView,
	roomLinkTarget,
} from "./onboarding-landing.ts";

export function WelcomeScreenView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly callbacks: WorkspaceViewCallbacks<Msg>;
		readonly settings?: Pick<SettingsViewData, "productUsage" | "productCrashes">;
	},
) {
	const usage = options.settings?.productUsage === true;
	const crashes = options.settings?.productCrashes === true;
	const change = options.callbacks.onProductTelemetryChange;
	return h.section.attr("data-slot", "welcome-screen").children(
		Card(h, {
			title: "Welcome to Hudson",
			description: "Connect a machine to start working with Hudson.",
			children: change
				? h.div.attr("data-slot", "welcome-telemetry").children(
						Switch(h, {
							checked: usage,
							label: "Share anonymous usage counts",
							description:
								"Your machines send a daily count of active installs, versions and platform. Off until you turn it on.",
							name: "telemetry.product.usage",
							onToggle: (next) => change(next, crashes),
						}),
						Switch(h, {
							checked: crashes,
							label: "Send crash reports",
							description:
								"Your machines send stack positions from Hudson's own code when it crashes, never paths, prompts or files.",
							name: "telemetry.product.crashes",
							onToggle: (next) => change(usage, next),
						}),
					)
				: null,
			footer: ButtonGroup(h, {
				ariaLabel: "Onboarding actions",
				children: [
					Button(h, {
						variant: "default",
						onPress: options.callbacks.onNavigate("/pair"),
						children: "Pair a machine",
					}),
					Button(h, {
						variant: "secondary",
						onPress: options.callbacks.onNavigate("/today"),
						children: "Open Daily Brief",
					}),
				],
			}),
		}),
	);
}
export {
	ONBOARDING_STARTERS,
	ONBOARDING_THEME_TILES,
	OnboardingAppearanceStep,
	type OnboardingConnectState,
	OnboardingConnectStep,
	OnboardingFirstSessionStep,
	OnboardingFolderStep,
} from "./onboarding-steps.ts";

export interface OnboardingWizardState {
	readonly step: OnboardingStepId;
	readonly selectedFolder: string | null;
	readonly selectedThemeId: string;
	readonly hoveredThemeId: string | null;
	readonly themePreference: ThemePreference;
	readonly examplesHidden: boolean;
	readonly activeSceneIndex: number;
	readonly connect: OnboardingConnectState;
	readonly importState: OnboardingImportState;
	readonly composerHasText: boolean;
	readonly hotkeysArmed: boolean;
}

export interface OnboardingWizardCallbacks<Msg> {
	readonly onStepBack: () => Msg;
	readonly onPickFolder: () => Msg;
	readonly onContinueFromStep: (step: OnboardingStepId) => Msg;
	readonly onSelectTheme: (themeId: string) => Msg;
	readonly onPreviewTheme: (themeId: string | null) => Msg;
	readonly onModeChange: (mode: ThemePreference) => Msg;
	readonly onToggleExamples: (hidden: boolean) => Msg;
	readonly onSelectScene: (index: number) => Msg;
	readonly onConnectAction: (action: unknown) => Msg;
	readonly onPickStarter: (prompt: string) => Msg;
	readonly onImportAction: (action: unknown) => Msg;
	readonly onSetUpLater: () => Msg;
	readonly onFinish: () => Msg;
}

export function OnboardingWizardView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly state: OnboardingWizardState;
		readonly callbacks: OnboardingWizardCallbacks<Msg>;
	},
) {
	const { state, callbacks } = options;
	const previewTheme = state.hoveredThemeId ?? state.selectedThemeId;
	const main = (() => {
		switch (state.step) {
			case "folder":
				return OnboardingFolderStep(h, {
					selectedFolder: state.selectedFolder,
					onPickFolder: callbacks.onPickFolder(),
					onContinue: callbacks.onContinueFromStep("folder"),
				});
			case "appearance":
				return OnboardingAppearanceStep(h, {
					selectedThemeId: state.selectedThemeId,
					themePreference: state.themePreference,
					onSelectTheme: callbacks.onSelectTheme,
					onPreviewTheme: callbacks.onPreviewTheme,
					onModeChange: callbacks.onModeChange,
					onContinue: callbacks.onContinueFromStep("appearance"),
				});
			case "connect":
				return OnboardingConnectStep(h, {
					state: state.connect,
					onOpenCustomProviders: (open) => callbacks.onConnectAction({ kind: "custom_open", open }),
					onSearchPresets: (query) => callbacks.onConnectAction({ kind: "search", query }),
					onSelectPreset: (presetId) => callbacks.onConnectAction({ kind: "preset", presetId }),
					onApiKeyChange: (apiKey) => callbacks.onConnectAction({ kind: "api_key", apiKey }),
					onBaseUrlChange: (baseUrl) => callbacks.onConnectAction({ kind: "base_url", baseUrl }),
					onValidateAndSave: callbacks.onConnectAction({ kind: "validate" }),
					onSaveAnyway: callbacks.onConnectAction({ kind: "save_anyway" }),
					onStartOAuth: callbacks.onConnectAction({ kind: "oauth_start" }),
					onCancelOAuth: callbacks.onConnectAction({ kind: "oauth_cancel" }),
					onDataSharingToggle: (accepted) =>
						callbacks.onConnectAction({ kind: "data_sharing", accepted }),
					onContinue: callbacks.onContinueFromStep("connect"),
					onSetUpLater: callbacks.onSetUpLater(),
				});
			case "first_session":
				return OnboardingFirstSessionStep(h, {
					folderLabel: state.selectedFolder ?? "",
					composerHasText: state.composerHasText,
					hotkeysArmed: state.hotkeysArmed,
					onPickStarter: callbacks.onPickStarter,
					onFinish: callbacks.onFinish(),
					importPanel: OnboardingImportPanel(h, {
						state: state.importState,
						onToggleCandidate: (clientThreadId, checked) =>
							callbacks.onImportAction({ kind: "toggle", clientThreadId, checked }),
						onToggleShowAll: (showAll) => callbacks.onImportAction({ kind: "show_all", showAll }),
						onStartImport: (items) => callbacks.onImportAction({ kind: "start", items }),
						onCursorQueryChange: (query) =>
							callbacks.onImportAction({ kind: "cursor_query", query }),
						onCursorPageChange: (page) => callbacks.onImportAction({ kind: "cursor_page", page }),
					}),
				});
		}
	})();

	return OnboardingFrame(h, {
		step: state.step,
		previewThemeId: previewTheme,
		examplesHidden: state.examplesHidden,
		activeSceneIndex: state.activeSceneIndex,
		canGoBack: state.step !== "folder",
		...(state.connect.oauthPending !== undefined
			? { oauthPending: state.connect.oauthPending }
			: {}),
		onBack: callbacks.onStepBack(),
		onToggleExamples: callbacks.onToggleExamples,
		onSelectScene: callbacks.onSelectScene,
		main,
	});
}
