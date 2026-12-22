import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import { Badge, Button, Card, renderIcon } from "@hudson/ui";

export type OnboardingStepId = "folder" | "appearance" | "connect" | "first_session";

export const ONBOARDING_STEPS: readonly {
	readonly id: OnboardingStepId;
	readonly label: string;
}[] = [
	{ id: "folder", label: "Folder" },
	{ id: "appearance", label: "Appearance" },
	{ id: "connect", label: "Connect" },
	{ id: "first_session", label: "First Session" },
];

export const ONBOARDING_PREVIEW_SCENES: readonly {
	readonly id: string;
	readonly title: string;
	readonly caption: string;
}[] = [
	{
		id: "parallel-teams",
		title: "Run many agents at once",
		caption: "Side-by-side specialist threads inside each project.",
	},
	{
		id: "background-work",
		title: "They keep working while you're away",
		caption: "Durable local execution continues across window closes.",
	},
	{
		id: "needs-you",
		title: "Only what needs you reaches you",
		caption: "Routine churn stays quiet; blocking choices queue cleanly.",
	},
	{
		id: "pull-requests",
		title: "Every change comes back as a pull request",
		caption: "Isolated worktrees, independent review, and CI status in one place.",
	},
];

export function OnboardingFrame<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly step: OnboardingStepId;
		readonly previewThemeId: string;
		readonly examplesHidden: boolean;
		readonly activeSceneIndex: number;
		readonly canGoBack: boolean;
		readonly oauthPending?: boolean;
		readonly providerNames?: readonly string[];
		readonly onBack: Msg;
		readonly onToggleExamples: (hidden: boolean) => Msg;
		readonly onSelectScene: (index: number) => Msg;
		readonly main: View.Content<Msg, never>;
	},
) {
	const sceneIdx = Math.max(
		0,
		Math.min(ONBOARDING_PREVIEW_SCENES.length - 1, options.activeSceneIndex),
	);
	const activeScene = ONBOARDING_PREVIEW_SCENES[sceneIdx] ?? ONBOARDING_PREVIEW_SCENES[0];
	const providers = options.providerNames ?? [
		"OpenAI",
		"Anthropic",
		"Google Gemini",
		"OpenRouter",
		"Ollama",
		"LM Studio",
	];
	return h.section
		.attrs({
			"data-slot": "onboarding-frame",
			"data-first-run": "true",
			"data-onboarding-takeover": "true",
			"data-pane": "takeover",
			"data-onboarding-step": options.step,
			"data-preview-theme": options.previewThemeId,
		})
		.children(
			h.header.attr("data-slot", "first-run-topbar").children(
				Button(h, {
					variant: "ghost",
					size: "sm",
					icon: "arrow-left",
					disabled: !options.canGoBack,
					onPress: options.onBack,
					children: options.oauthPending ? "Cancel & Back" : "Back",
				}).attr("data-onboarding-back", "true"),
				h.nav.attrs({ "aria-label": "Setup progress", "data-slot": "setup-trail-nav" }).children(
					h.ol.attr("data-slot", "setup-trail").children(
						ONBOARDING_STEPS.map((entry, idx) =>
							h.li
								.key(entry.id)
								.attrs({
									"data-step": entry.id,
									...(entry.id === options.step ? { "aria-current": "step" } : {}),
								})
								.children(
									idx > 0 ? h.span.attr("aria-hidden", "true").children(" › ") : null,
									h.span.children(entry.label),
								),
						),
					),
				),
				Button(h, {
					variant: "ghost",
					size: "sm",
					onPress: options.onToggleExamples(!options.examplesHidden),
					children: options.examplesHidden ? "Show examples" : "Hide examples",
				}).attr("data-onboarding-examples-toggle", "true"),
			),
			h.div.attr("data-slot", "first-run-split").children(
				h.div.attr("data-slot", "first-run-main").children(options.main),
				!options.examplesHidden && activeScene
					? h.aside
							.attrs({
								"data-slot": "first-run-how",
								"data-preview-theme": options.previewThemeId,
								"aria-label": "How Hudson works",
							})
							.children(
								Card(h, {
									title: activeScene.title,
									description: activeScene.caption,
									children: [
										h.div
											.attrs({
												"data-slot": "first-run-scene-stage",
												"data-scene": activeScene.id,
											})
											.children(
												h.div
													.attr("data-slot", "first-run-scene-badge")
													.children(
														renderIcon(h, "bolt", { size: 16 }),
														Badge(h, { variant: "secondary", children: options.previewThemeId }),
													),
											),
										h.div
											.attrs({ "data-slot": "first-run-preset-gallery", inert: "" })
											.children(
												providers.map((name) =>
													Badge(h, { variant: "outline", children: name }).key(name),
												),
											),
									],
									footer: h.div
										.attrs({ "data-slot": "first-run-scene-dots", role: "tablist" })
										.children(
											ONBOARDING_PREVIEW_SCENES.map((scene, idx) =>
												h.button
													.key(scene.id)
													.attrs({
														type: "button",
														role: "tab",
														"aria-selected": idx === sceneIdx ? "true" : "false",
														"aria-label": scene.title,
														"data-scene-dot": String(idx),
													})
													.on("click", () => options.onSelectScene(idx))
													.children(String(idx + 1)),
											),
										),
								}),
							)
					: null,
			),
		);
}

export function SetupPromptView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly reason: string;
		readonly onOpenConnect: Msg;
		readonly onOpenSettings: Msg;
		readonly onDismiss?: Msg;
	},
) {
	return h.aside.attrs({ role: "status", "data-slot": "setup-prompt" }).children(
		Card(h, {
			title: "Set up a model provider",
			description: options.reason,
			children: h.p.children(
				"Connect an API key, sign in with an account, or point Hudson to a local model server.",
			),
			footer: h.div.attr("data-slot", "drawer-row-actions").children(
				Button(h, {
					variant: "default",
					size: "sm",
					onPress: options.onOpenConnect,
					children: "Set up a provider",
				}),
				Button(h, {
					variant: "outline",
					size: "sm",
					onPress: options.onOpenSettings,
					children: "Open Settings",
				}),
				options.onDismiss
					? Button(h, {
							variant: "ghost",
							size: "sm",
							onPress: options.onDismiss,
							children: "Dismiss",
						})
					: null,
			),
		}),
	);
}
