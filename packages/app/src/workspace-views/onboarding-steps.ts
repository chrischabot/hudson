import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import { Banner, Button, ButtonGroup, Card, Input, Kbd, Switch } from "@hudson/ui";
import type { ThemePreference } from "./types.ts";

interface OnboardingThemeTile {
	readonly id: string;
	readonly label: string;
	readonly swatchBg: string;
	readonly swatchSidebar: string;
	readonly swatchAccent: string;
}

export const ONBOARDING_THEME_TILES: readonly OnboardingThemeTile[] = [
	{
		id: "mac",
		label: "Mac",
		swatchBg: "#1e1f22",
		swatchSidebar: "#26282c",
		swatchAccent: "#4c8dff",
	},
	{
		id: "hudson",
		label: "Hudson",
		swatchBg: "#191919",
		swatchSidebar: "#262626",
		swatchAccent: "#f0c674",
	},
	{
		id: "sakura",
		label: "Sakura",
		swatchBg: "#211920",
		swatchSidebar: "#2b202a",
		swatchAccent: "#f48fb1",
	},
	{
		id: "clearwater",
		label: "Clearwater",
		swatchBg: "#142026",
		swatchSidebar: "#1b2a31",
		swatchAccent: "#4dd0e1",
	},
	{
		id: "sortie",
		label: "Sortie",
		swatchBg: "#11161b",
		swatchSidebar: "#171e25",
		swatchAccent: "#38bdf8",
	},
];

export const ONBOARDING_STARTERS: readonly {
	readonly keyHint: "1" | "2" | "3";
	readonly title: string;
	readonly note: string;
	readonly prompt: string;
}[] = [
	{
		keyHint: "1",
		title: "Explain how this project is organised",
		note: "Asks for no edits.",
		prompt: "Explain how this project is organised, including its main entrypoints and tests.",
	},
	{
		keyHint: "2",
		title: "Find and fix a failing test",
		note: "Bounded verification loop.",
		prompt: "Run the test suite, identify a failing or flaky test if any, and propose a fix.",
	},
	{
		keyHint: "3",
		title: "Review my uncommitted changes",
		note: "Asks for no edits.",
		prompt: "Review my uncommitted git changes and highlight any risks or missing edge cases.",
	},
];

export function OnboardingFolderStep<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly selectedFolder: string | null;
		readonly onPickFolder: Msg;
		readonly onContinue: Msg;
	},
) {
	const hasFolder = Boolean(options.selectedFolder && options.selectedFolder.trim().length > 0);
	return Card(h, {
		title: "Hudson",
		description:
			"Each task runs as a thread inside your project folder and asks whenever a decision needs you.",
		children: [
			Button(h, {
				variant: hasFolder ? "outline" : "default",
				icon: "folder",
				onPress: options.onPickFolder,
				children: hasFolder ? "Choose another folder…" : "Open a project folder…",
			}).attr("data-onboarding-pick-folder", "true"),
			hasFolder
				? h.p
						.attrs({ "data-slot": "onboarding-folder-path", role: "status" })
						.children(options.selectedFolder ?? "")
				: null,
		],
		footer: hasFolder
			? Button(h, {
					variant: "default",
					onPress: options.onContinue,
					children: "Continue",
				}).attrs({ "data-slot": "first-run-primary-cta", "data-onboarding-continue": "folder" })
			: null,
	});
}

export function OnboardingAppearanceStep<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly selectedThemeId: string;
		readonly themePreference: ThemePreference;
		readonly onSelectTheme: (themeId: string) => Msg;
		readonly onPreviewTheme: (themeId: string | null) => Msg;
		readonly onModeChange: (mode: ThemePreference) => Msg;
		readonly onContinue: Msg;
	},
) {
	return Card(h, {
		title: "Appearance",
		description: "Hover any theme to preview it across the whole window before continuing.",
		children: [
			h.div
				.attrs({
					role: "radiogroup",
					"aria-label": "Theme palette",
					"data-slot": "theme-picker-grid",
				})
				.children(
					ONBOARDING_THEME_TILES.map((tile) => {
						const selected = options.selectedThemeId === tile.id;
						return h.button
							.key(tile.id)
							.attrs({
								type: "button",
								role: "radio",
								"aria-checked": selected ? "true" : "false",
								"data-theme-tile": tile.id,
								"data-slot": "theme-swatch",
							})
							.on("pointerenter", () => options.onPreviewTheme(tile.id))
							.on("focus", () => options.onPreviewTheme(tile.id))
							.on("pointerleave", () => options.onPreviewTheme(null))
							.on("blur", () => options.onPreviewTheme(null))
							.on("click", () => options.onSelectTheme(tile.id))
							.children(
								h.span
									.attrs({
										"data-slot": "theme-swatch-mini",
										style: `background:${tile.swatchBg};border-color:${tile.swatchAccent}`,
										"aria-hidden": "true",
									})
									.children(
										h.span.attrs({
											style: `background:${tile.swatchSidebar};display:inline-block;width:30%;height:100%`,
										}),
									),
								h.span.children(tile.label),
							);
					}),
				),
			ButtonGroup(h, {
				ariaLabel: "Color mode",
				children: (
					[
						["light", "Light"],
						["dark", "Dark"],
						["system", "System"],
					] as const
				).map(([mode, label]) =>
					Button(h, {
						variant: options.themePreference === mode ? "default" : "outline",
						size: "sm",
						onPress: options.onModeChange(mode),
						children: label,
					}),
				),
			}),
		],
		footer: Button(h, {
			variant: "default",
			onPress: options.onContinue,
			children: "Continue",
		}).attrs({ "data-slot": "first-run-primary-cta", "data-onboarding-continue": "appearance" }),
	});
}

export interface OnboardingConnectState {
	readonly settledEnvLabels: readonly string[];
	readonly customProvidersOpen: boolean;
	readonly presetSearch: string;
	readonly selectedPresetId: string;
	readonly apiKeyDraft: string;
	readonly baseUrlDraft: string;
	readonly validating: boolean;
	readonly validationError?: string | undefined;
	readonly focusField?: "keyField" | "urlField" | null | undefined;
	readonly allowSaveAnyway?: boolean;
	readonly oauthPending?: boolean;
	readonly dataSharingRequired?: boolean;
	readonly dataSharingAccepted?: boolean;
	readonly connectivityNotice?: string | undefined;
}

const CONNECT_PRESET_CHOICES = [
	{ id: "chatgpt", label: "Sign in with OpenAI", group: "Account", keyUrl: "" },
	{
		id: "openai",
		label: "OpenAI API",
		group: "API key",
		keyUrl: "https://platform.openai.com/api-keys",
	},
	{
		id: "anthropic",
		label: "Anthropic",
		group: "API key",
		keyUrl: "https://console.anthropic.com/settings/keys",
	},
	{
		id: "google",
		label: "Google Gemini",
		group: "API key",
		keyUrl: "https://aistudio.google.com/apikey",
	},
	{ id: "openrouter", label: "OpenRouter", group: "API key", keyUrl: "https://openrouter.ai/keys" },
	{ id: "ollama", label: "Ollama (local)", group: "Local", keyUrl: "" },
	{ id: "lmstudio", label: "LM Studio (local)", group: "Local", keyUrl: "" },
	{ id: "custom", label: "Custom compatible server", group: "Other", keyUrl: "" },
] as const;

export function OnboardingConnectStep<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly state: OnboardingConnectState;
		readonly onOpenCustomProviders: (open: boolean) => Msg;
		readonly onSearchPresets: (query: string) => Msg;
		readonly onSelectPreset: (presetId: string) => Msg;
		readonly onApiKeyChange: (key: string) => Msg;
		readonly onBaseUrlChange: (url: string) => Msg;
		readonly onValidateAndSave: Msg;
		readonly onSaveAnyway: Msg;
		readonly onStartOAuth: Msg;
		readonly onCancelOAuth: Msg;
		readonly onDataSharingToggle: (accepted: boolean) => Msg;
		readonly onContinue: Msg;
		readonly onSetUpLater: Msg;
	},
) {
	const { state } = options;
	const filter = state.presetSearch.trim().toLowerCase();
	const presets = filter
		? CONNECT_PRESET_CHOICES.filter(
				(p) => p.label.toLowerCase().includes(filter) || p.group.toLowerCase().includes(filter),
			)
		: CONNECT_PRESET_CHOICES;
	const activePreset =
		CONNECT_PRESET_CHOICES.find((p) => p.id === state.selectedPresetId) ??
		CONNECT_PRESET_CHOICES[1];
	const sharingGateBlocked =
		state.dataSharingRequired === true && state.dataSharingAccepted !== true;

	return Card(h, {
		title: "Connect a model provider",
		description:
			state.settledEnvLabels.length > 0
				? `Detected ${state.settledEnvLabels.join(", ")} in your environment.`
				: "Sign in with an account, paste an API key, or connect a local server.",
		children: [
			state.settledEnvLabels.length > 0
				? Banner(h, {
						tone: "info",
						title: "Environment keys settled",
						description: `${state.settledEnvLabels.join(", ")} ready with zero manual setup.`,
					})
				: null,
			state.connectivityNotice
				? h.p
						.attrs({ role: "status", "data-slot": "connect-notice" })
						.children(state.connectivityNotice)
				: null,
			state.dataSharingRequired
				? h.div.attr("data-slot", "data-sharing-gate").children(
						Switch(h, {
							checked: state.dataSharingAccepted === true,
							label: "Accept provider trace sharing terms",
							description:
								"Required for the selected free launch plan before starting your first session.",
							onToggle: options.onDataSharingToggle,
						}),
					)
				: null,
			h.div.attr("data-slot", "drawer-row-actions").children(
				state.oauthPending
					? Button(h, {
							variant: "destructive",
							size: "sm",
							onPress: options.onCancelOAuth,
							children: "Cancel sign-in",
						}).attr("data-onboarding-oauth-cancel", "true")
					: Button(h, {
							variant: "default",
							size: "sm",
							onPress: options.onStartOAuth,
							children: "Sign in with OpenAI",
						}).attr("data-onboarding-oauth-start", "true"),
				Button(h, {
					variant: "outline",
					size: "sm",
					onPress: options.onOpenCustomProviders(!state.customProvidersOpen),
					children: "Use your own providers",
				}).attr("data-onboarding-own-providers", "true"),
			),
			state.customProvidersOpen
				? h.section
						.attrs({ "data-slot": "add-provider-panel", "aria-label": "Add provider" })
						.children(
							Input(h, {
								type: "search",
								ariaLabel: "Filter providers",
								placeholder: "Filter providers…",
								value: state.presetSearch,
								onUpdate: options.onSearchPresets,
							}),
							h.div.attr("data-slot", "provider-preset-list").children(
								presets.map((p) =>
									Button(h, {
										variant: p.id === state.selectedPresetId ? "default" : "ghost",
										size: "sm",
										onPress: options.onSelectPreset(p.id),
										children: p.label,
									}).attrs({ key: p.id, "data-provider-preset": p.id }),
								),
							),
							activePreset.group === "API key" || activePreset.id === "custom"
								? h.label.attr("data-slot", "setting-row").children(
										h.span.children("API key"),
										h.input
											.class("hudson-input")
											.attrs({
												type: "password",
												"data-slot": "input",
												"data-provider-field": "keyField",
												...(state.focusField === "keyField" ? { "data-error-focus": "true" } : {}),
												autocomplete: "off",
												value: state.apiKeyDraft,
												placeholder: "Paste API key",
											})
											.on("input", ({ value }) => options.onApiKeyChange(value)),
										activePreset.keyUrl
											? h.a
													.attrs({
														href: activePreset.keyUrl,
														target: "_blank",
														rel: "noopener noreferrer",
													})
													.children("Where do I get a key?")
											: null,
									)
								: null,
							h.details.attr("data-slot", "provider-advanced").children(
								h.summary.children("Advanced"),
								Input(h, {
									ariaLabel: "Base URL",
									placeholder: "https://api.example.com",
									value: state.baseUrlDraft,
									onUpdate: options.onBaseUrlChange,
								}).attrs({
									"data-provider-field": "urlField",
									...(state.focusField === "urlField" ? { "data-error-focus": "true" } : {}),
								}),
							),
							h.div.attr("data-slot", "drawer-row-actions").children(
								Button(h, {
									variant: "default",
									size: "sm",
									disabled: state.validating,
									onPress: options.onValidateAndSave,
									children: state.validating
										? "Checking…"
										: activePreset.group === "Local"
											? "Connect"
											: "Verify & Save",
								}).attr("data-provider-validate-save", "true"),
								state.allowSaveAnyway && state.validationError
									? Button(h, {
											variant: "outline",
											size: "sm",
											onPress: options.onSaveAnyway,
											children: "Save anyway",
										}).attr("data-provider-save-anyway", "true")
									: null,
							),
						)
				: null,
			state.validationError
				? Banner(h, {
						tone: "destructive",
						title: "Connection check failed",
						description: state.validationError,
					}).attr("data-provider-validation-error", state.focusField ?? "none")
				: null,
		],
		footer: h.div.attr("data-slot", "drawer-row-actions").children(
			Button(h, {
				variant: "ghost",
				size: "sm",
				onPress: options.onSetUpLater,
				children: "Set up later",
			}).attr("data-onboarding-skip", "true"),
			Button(h, {
				variant: "default",
				disabled: sharingGateBlocked,
				onPress: options.onContinue,
				children: "Continue",
			}).attrs({ "data-slot": "first-run-primary-cta", "data-onboarding-continue": "connect" }),
		),
	});
}

export function OnboardingFirstSessionStep<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly folderLabel: string;
		readonly composerHasText: boolean;
		readonly hotkeysArmed: boolean;
		readonly onPickStarter: (prompt: string) => Msg;
		readonly onFinish: Msg;
		readonly importPanel?: View.Content<Msg, never> | null;
	},
) {
	return Card(h, {
		title: "First session",
		description: `This session works in ${options.folderLabel || "your selected folder"}.`,
		children: [
			h.div.attr("data-slot", "thread-starters").children(
				ONBOARDING_STARTERS.map((starter) =>
					h.button
						.key(starter.keyHint)
						.attrs({
							type: "button",
							"data-slot": "starter-chip",
							"data-starter-key": starter.keyHint,
							...(options.composerHasText ? { "data-composer-occupied": "true" } : {}),
						})
						.on("click", () => options.onPickStarter(starter.prompt))
						.children(
							options.hotkeysArmed ? Kbd(h, { keys: [starter.keyHint] }) : null,
							h.strong.children(starter.title),
							h.span.children(starter.note),
						),
				),
			),
			options.importPanel ?? null,
		],
		footer: Button(h, {
			variant: "default",
			onPress: options.onFinish,
			children: "Open Hudson",
		}).attrs({ "data-slot": "first-run-primary-cta", "data-onboarding-finish": "true" }),
	});
}
