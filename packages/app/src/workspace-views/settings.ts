import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type * as View from "@effect/ui/View";
import {
	Banner,
	Button,
	ButtonGroup,
	Card,
	Empty,
	type IconName,
	Input,
	Kbd,
	Switch,
} from "@hudson/ui";
import {
	DEBUG_THREAD_KEYBINDING,
	DEFAULT_KEYBINDINGS,
	type KeyPlatform,
	SETTINGS_SCREEN_REGISTRY,
	type SettingsScreenId,
} from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { renderB1Placeholder } from "./placeholder.ts";
import { resolveSettingsScreenId } from "./routes.ts";
import {
	type HostScreensView,
	PROBE_LABELS,
	SETTINGS_TEXT_SIZES,
	type SettingsViewData,
	type WorkspaceViewCallbacks,
} from "./types.ts";

export { PROBE_LABELS };

const SETTINGS_DOM_SEARCH_MARK_LIMIT = 300;

const CALM_SETTINGS_PAGES = [
	{
		id: "general",
		title: "General",
		group: "Preferences",
		screens: ["general", "projects", "usage"],
	},
	{ id: "appearance", title: "Appearance", group: "Preferences", screens: ["appearance"] },
	{ id: "agent", title: "Agent", group: "Workspace", screens: ["preauthorisations", "tools"] },
	{ id: "providers", title: "Providers", group: "Workspace", screens: ["models", "payments"] },
	{ id: "hosts", title: "Hosts", group: "This computer", screens: ["browser"] },
	{ id: "phones", title: "Phones", group: "This computer", screens: ["notifications"] },
	{ id: "sharing", title: "Sharing", group: "Workspace", screens: ["channels"] },
	{
		id: "privacy",
		title: "Privacy",
		group: "Preferences",
		screens: ["privacy", "account", "storage"],
	},
	{ id: "keyboard", title: "Keyboard", group: "Preferences", screens: ["keyboard"] },
	{ id: "about", title: "About", group: "This computer", screens: ["advanced"] },
] as const;

const SETTINGS_SEARCH_FIELDS: Readonly<Record<SettingsScreenId, readonly string[]>> = {
	general: ["Follow-up messages", "Steer the current run", "Queue after the current run"],
	appearance: ["Theme", "Conversation text size (font)"],
	account: ["Your name", "Time zone", "Delete this account", "Erase account"],
	notifications: [
		"Show notifications on this device",
		"Play notification sounds",
		"Quiet hours",
		"Quiet from",
		"Quiet until",
	],
	keyboard: ["Keyboard shortcuts", "Find a shortcut", "New local debug thread"],
	payments: ["Payment order", "Payment methods", "Virtual card", "Saved browser card"],
	usage: ["Model use", "Tokens"],
	projects: ["Open project"],
	channels: ["Connect a channel", "Telegram", "Slack", "Messages", "Channel name"],
	models: ["OpenAI", "Sign in", "Coding agents", "Codex", "Claude Code", "Antigravity"],
	tools: [
		"Add a secret",
		"Secret name",
		"Password managers",
		"1Password",
		"Tool servers",
		"MCP",
		"Skills",
		"Recent tool changes",
	],
	preauthorisations: [
		"Standing approvals",
		"Add an approval",
		"Hire notices",
		"Suggested approvals",
		"Recent checks",
	],
	browser: ["Chrome", "Use Chrome on", "Chrome extension", "Pair a browser", "Paired browsers"],
	storage: ["Disk space", "Largest threads", "Import a thread", "Import archive"],
	advanced: [
		"Computer name",
		"Threads that can run at once",
		"Telemetry",
		"Crash reports",
		"Version",
	],
	privacy: [
		"Anonymous usage counts",
		"Crash reports",
		"Telemetry server",
		"Secret redaction",
		"Delete local history",
		"Erase everything",
	],
};

function applySettingsCssHighlights(root: Element | null, query: string): number {
	const clean = query.trim().toLowerCase();
	const cssGlobal = (
		globalThis as { readonly CSS?: { readonly highlights?: Map<string, unknown> } }
	).CSS;
	if (!root || !cssGlobal?.highlights) return 0;
	cssGlobal.highlights.delete("settings-search");
	if (!clean) return 0;
	const doc = root.ownerDocument;
	const HighlightCtor = (globalThis as { readonly Highlight?: new (...ranges: Range[]) => unknown })
		.Highlight;
	if (!HighlightCtor || !doc?.createTreeWalker) return 0;
	const walker = doc.createTreeWalker(root, 4);
	const ranges: Range[] = [];
	while (ranges.length < SETTINGS_DOM_SEARCH_MARK_LIMIT) {
		const node = walker.nextNode();
		if (!node) break;
		const text = node.textContent ?? "";
		const idx = text.toLowerCase().indexOf(clean);
		if (idx < 0) continue;
		const range = doc.createRange();
		range.setStart(node, idx);
		range.setEnd(node, idx + clean.length);
		ranges.push(range);
	}
	if (ranges.length > 0) {
		cssGlobal.highlights.set("settings-search", new HighlightCtor(...ranges));
	}
	return ranges.length;
}

const SettingsSearchHighlightMount = Mount.make(
	"HudsonSettingsSearchHighlight",
	{ args: { q: Schema.String } },
	(node: HTMLElement, args, changes) =>
		Effect.acquireUseRelease(
			Effect.sync(() => applySettingsCssHighlights(node, args.q)),
			() =>
				Stream.runForEach(changes, (next) =>
					Effect.sync(() => applySettingsCssHighlights(node, next.q)),
				),
			() => Effect.sync(() => applySettingsCssHighlights(node, "")),
		).pipe(Effect.as(Component.noop)),
);

const MAC_KEYS: Readonly<Record<string, string>> = {
	Mod: "⌘",
	Shift: "⇧",
	Alt: "⌥",
	Ctrl: "⌃",
	Escape: "Esc",
	Up: "↑",
	Down: "↓",
};
const keyName = (chord: string, platform: KeyPlatform) => {
	const parts =
		chord.length > 1 && chord.endsWith("+")
			? [...chord.slice(0, -2).split("+"), "+"]
			: chord.split("+");
	return platform === "mac"
		? parts.map((part) => MAC_KEYS[part] ?? part).join("")
		: parts.map((part) => (part === "Mod" ? "Ctrl" : part === "Escape" ? "Esc" : part)).join("+");
};

export function SettingsScreenView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly screenId: SettingsScreenId;
		readonly settings: SettingsViewData;
		readonly hydrated: boolean;
		readonly callbacks: WorkspaceViewCallbacks<Msg>;
		readonly hostScreensRenderer?: HostScreensView | undefined;
	},
) {
	const descriptor = SETTINGS_SCREEN_REGISTRY[options.screenId];
	const groups = [
		[
			"Preferences",
			[
				"general",
				"appearance",
				"privacy",
				"account",
				"notifications",
				"keyboard",
				"payments",
				"usage",
			],
		],
		["Workspace", ["projects", "channels", "models", "tools", "preauthorisations"]],
		["This computer", ["browser", "storage", "advanced"]],
	] as const;
	const icons: Record<SettingsScreenId, IconName> = {
		general: "settings",
		appearance: "panel-right",
		privacy: "shield",
		account: "lock",
		notifications: "bell",
		keyboard: "terminal",
		payments: "shield",
		usage: "clock",
		projects: "folder",
		channels: "mail",
		models: "code",
		tools: "terminal",
		preauthorisations: "shield",
		browser: "globe",
		storage: "host",
		advanced: "settings",
	};
	const titleFor = (id: SettingsScreenId) => SETTINGS_SCREEN_REGISTRY[id].title;
	const pageTitleFor = (id: SettingsScreenId) =>
		CALM_SETTINGS_PAGES.find((p) => (p.screens as readonly string[]).includes(id))?.title ??
		titleFor(id);
	const onFieldChange = options.callbacks.onSettingsFieldChange;
	const onSave = options.callbacks.onSettingsSave;
	const fieldTextHandler = (field: string): ((value: string) => Msg) | undefined =>
		onFieldChange !== undefined ? (value: string) => onFieldChange(field, value) : undefined;
	const fieldToggleHandler = (field: string): ((checked: boolean) => Msg) | undefined =>
		onFieldChange !== undefined ? (checked: boolean) => onFieldChange(field, checked) : undefined;

	const query = options.hydrated
		? (options.settings.sectionFilter?.trim().toLocaleLowerCase() ?? "")
		: "";
	const matchingGroups = groups
		.map(([label, ids]) => ({
			label,
			ids: ids.filter(
				(id) =>
					titleFor(id).toLocaleLowerCase().includes(query) ||
					SETTINGS_SEARCH_FIELDS[id].some((field) => field.toLocaleLowerCase().includes(query)),
			),
		}))
		.filter((group) => group.ids.length > 0);
	const nav = h.nav
		.attrs({
			"data-slot": "settings-nav",
			"aria-label": "Settings sections",
			"data-calm-page-count": String(CALM_SETTINGS_PAGES.length),
		})
		.children(
			Input(h, {
				type: "search",
				ariaLabel: "Search settings",
				placeholder: "Search settings",
				value: options.hydrated ? (options.settings.sectionFilter ?? "") : "",
				onUpdate: fieldTextHandler("sectionFilter"),
			}),
			matchingGroups.length === 0 ? h.p.children("No matching settings") : null,
			matchingGroups.map(({ label, ids }) =>
				h.div.key(label).children(
					h.h3.children(label),
					ids.map((id) =>
						Button(h, {
							variant: "ghost",
							size: "sm",
							icon: icons[id],
							onPress: options.callbacks.onOpenSettings(id),
							children:
								query && !titleFor(id).toLocaleLowerCase().includes(query)
									? `${pageTitleFor(id)} › ${titleFor(id)} · ${SETTINGS_SEARCH_FIELDS[id].find((field) => field.toLocaleLowerCase().includes(query))}`
									: titleFor(id),
						}).attrs({
							"data-settings-screen-link": id,
							...(id === options.screenId ? { "aria-current": "page" } : {}),
						}),
					),
				),
			),
		);
	const sectionPicker = h.select
		.attrs({ "aria-label": "Settings section", "data-slot": "settings-picker" })
		.on("change", ({ value }) =>
			options.callbacks.onOpenSettings(resolveSettingsScreenId(`/settings/${value}`)),
		)
		.children(
			groups.flatMap(([, ids]) =>
				ids.map((id) =>
					h.option
						.attrs({ value: id, ...(id === options.screenId ? { selected: "" } : {}) })
						.children(titleFor(id)),
				),
			),
		);

	const saveStatus =
		options.settings.lastSavedScreen === options.screenId
			? options.settings.lastReceiptStatus
			: undefined;
	const saveLabels = { applied: "Saved", failed: "Save failed" } as const;

	const renderSaveButton = (label: string, disabled = false) =>
		h.div.attr("data-slot", "settings-save-actions").children(
			Button(h, {
				variant: "default",
				size: "sm",
				disabled,
				onPress: onSave?.(options.screenId),
				children: label,
			}).attr("data-settings-save", options.screenId),
			h.span
				.attrs({
					role: "status",
					"aria-live": "polite",
					"aria-atomic": "true",
					"data-slot": "settings-save-receipt",
				})
				.children(
					saveStatus && Object.hasOwn(saveLabels, saveStatus)
						? h.span
								.key(saveStatus)
								.attr("data-status", saveStatus)
								.children(saveLabels[saveStatus as keyof typeof saveLabels])
						: null,
				),
		);

	const renderError = () =>
		options.settings.errorMessage !== undefined
			? Banner(h, {
					tone: "destructive",
					title: "Settings error",
					description: options.settings.errorMessage,
				})
			: null;

	const settingTextRow = (label: string, value: string, field: string, placeholder?: string) =>
		h.label.attr("data-slot", "setting-row").children(
			h.span.children(label),
			Input(h, {
				value,
				ariaLabel: label,
				...(placeholder !== undefined ? { placeholder } : {}),
				onUpdate: fieldTextHandler(field),
			}),
		);

	const settingSwitchRow = (label: string, checked: boolean, field: string) =>
		Switch(h, {
			checked,
			label,
			onToggle: fieldToggleHandler(field),
		});

	const settingChoiceRow = (
		label: string,
		ariaLabel: string,
		choices: readonly {
			readonly label: string;
			readonly selected: boolean;
			readonly onPress: Msg | undefined;
		}[],
		slot: "setting-row" | "setting-choice" = "setting-choice",
	) =>
		h.div.attr("data-slot", slot).children(
			h.span.children(label),
			ButtonGroup(h, {
				ariaLabel,
				children: choices.map((choice) =>
					Button(h, {
						variant: choice.selected ? "default" : "outline",
						size: "sm",
						onPress: choice.onPress,
						children: choice.label,
					}).attr("aria-pressed", choice.selected ? "true" : "false"),
				),
			}),
		);

	type CardChild = View.Content<Msg, never> | string | false | null | undefined;
	const settingCard = (
		children: readonly CardChild[],
		footer: CardChild,
		description?: string,
		includeError = true,
	) =>
		Card(h, {
			title: descriptor.title,
			...(description !== undefined ? { description } : {}),
			children: includeError ? [...children, renderError()] : [...children],
			footer,
		});

	const renderScreenById = (screenKey: SettingsScreenId): View.Content<Msg, never> => {
		const target = { kind: "settings", screenId: screenKey } as const;
		if (options.hostScreensRenderer?.replaces(target))
			return options.hostScreensRenderer.render(h, target, options.settings.live);
		switch (screenKey) {
			case "privacy": {
				const usage = options.settings.productUsage === true;
				const crashes = options.settings.productCrashes === true;
				const onTelemetry = options.callbacks.onProductTelemetryChange;
				return h.div.attr("data-slot", "privacy-settings").children(
					settingCard(
						[
							...(onTelemetry !== undefined
								? [
										Switch(h, {
											checked: usage,
											label: "Share anonymous usage counts",
											description:
												"Daily active install, version, and platform counts only. Off by default.",
											onToggle: (next) => onTelemetry(next, crashes),
										}),
										Switch(h, {
											checked: crashes,
											label: "Send crash reports",
											description:
												"Stack positions from Hudson code only — never paths, prompts, or files.",
											onToggle: (next) => onTelemetry(usage, next),
										}),
									]
								: []),
							h.div
								.attr("data-slot", "privacy-audit-summary")
								.children(
									h.p.children(
										"Secret redaction: active before command logs or traces leave memory.",
									),
									h.p.children(
										"Outbound telemetry server: disabled until explicitly configured on host.",
									),
								),
						],
						renderSaveButton("Save changes"),
						"Control telemetry, secret redaction, and local data erasure.",
					),
				);
			}
			case "general":
				return settingCard(
					[
						settingChoiceRow(
							"Follow-up messages",
							"Follow-up messages while Hudson is working",
							(
								[
									["steer", "Steer the current run"],
									["queue", "Queue after the current run"],
								] as const
							).map(([mode, label]) => ({
								label,
								selected: options.settings.followUp === mode,
								onPress: onFieldChange?.("followUp", mode),
							})),
							"setting-row",
						),
					],
					renderSaveButton("Save changes"),
					"Saved on this device.",
				);
			case "appearance":
				return settingCard(
					[
						settingChoiceRow(
							"Theme",
							"Theme mode",
							(
								[
									["light", "Light"],
									["dark", "Dark"],
									["system", "System"],
								] as const
							).map(([mode, label]) => ({
								label,
								selected: options.settings.themePreference === mode,
								onPress: options.callbacks.onSettingsThemeChange(mode),
							})),
							"setting-row",
						),
						settingChoiceRow(
							"Conversation text size",
							"Conversation text size",
							SETTINGS_TEXT_SIZES.map(({ textSize, label }) => ({
								label,
								selected: options.settings.textSize === textSize,
								onPress: onFieldChange?.("textSize", textSize),
							})),
							"setting-row",
						),
					],
					renderSaveButton("Save changes"),
					"Saved on this device.",
				);
			case "notifications":
				return h.div.children(
					settingCard(
						[
							settingSwitchRow(
								"Show notifications on this device",
								options.settings.notificationsEnabled,
								"notificationsEnabled",
							),
							settingSwitchRow(
								"Play notification sounds",
								options.settings.notificationSound,
								"notificationSound",
							),
						],
						renderSaveButton("Save changes"),
						"Saved on this device.",
					),
					options.hostScreensRenderer?.render(h, target, options.settings.live),
				);
			case "keyboard": {
				const filter = (options.settings.keyboardFilter ?? "").trim().toLowerCase();
				const { platform, surface } = options.settings.shortcuts ?? {
					platform: "other",
					surface: "desktop",
				};
				const bindings = [...DEFAULT_KEYBINDINGS, DEBUG_THREAD_KEYBINDING].flatMap((entry) => {
					const spec = surface === "web" && entry.web !== undefined ? entry.web : entry.desktop;
					return spec === false
						? []
						: [{ ...entry, strokes: typeof spec === "string" ? [spec] : spec }];
				});
				const visibleBindings =
					filter.length > 0
						? bindings.filter((entry) => entry.label.toLowerCase().includes(filter))
						: bindings;
				return settingCard(
					[
						settingTextRow(
							"Find a shortcut",
							options.settings.keyboardFilter ?? "",
							"keyboardFilter",
							"Filter shortcuts…",
						),
						h.ul.attr("data-slot", "keyboard-bindings-list").children(
							visibleBindings.map((entry, idx) =>
								h.li.key(`${entry.id}-${idx}`).children(
									h.span.children(entry.label),
									h.span.attr("data-slot", "keyboard-binding-keys").children(
										entry.strokes.flatMap((stroke, at) => [
											at > 0 ? h.span.children("or") : null,
											Kbd(h, {
												keys: stroke.split(" ").map((chord) => keyName(chord, platform)),
											}),
										]),
									),
								),
							),
						),
					],
					null,
					surface === "web"
						? "Shortcuts that work in this browser. The desktop app has a few more."
						: "Shortcuts that work in the desktop app.",
				);
			}
			case "tools":
				return h.div.attr("data-slot", "tools-settings").children(
					Card(h, {
						title: "Add a secret",
						description:
							"Kept sealed on this computer for tools that need it. The value is never shown again.",
						children: [
							settingTextRow(
								"Secret name",
								options.settings.toolSecretName ?? "GITHUB_TOKEN",
								"toolSecretName",
								"SECRET_NAME",
							),
							h.label.attr("data-slot", "setting-row").children(
								h.span.children("Secret value"),
								h.input
									.key(`tool-secret-${options.settings.toolSecretField ?? 0}`)
									.class("hudson-input")
									.attrs({
										"data-slot": "input",
										type: "password",
										autocomplete: "new-password",
										spellcheck: "false",
										"aria-label": "Secret value",
										placeholder: "Enter secret value",
									})
									.on("input", ({ value }) => onFieldChange?.("toolSecretValue", value)),
							),
							renderError(),
						],
						footer: renderSaveButton("Save secret"),
					}),
					options.hostScreensRenderer?.render(h, target, options.settings.live),
				);
			default:
				return Empty(h, {
					icon: "host",
					title: `${titleFor(screenKey)} settings live on your host`,
					description: "Open Hudson from your host's room link to read and change these settings.",
				}).attr("data-slot", "settings-host-required");
		}
	};

	const renderBody = (): View.Content<Msg, never> => {
		if (!options.hydrated) {
			return renderB1Placeholder(h, "settings", options.screenId);
		}
		if (query.length > 0) {
			const allScreens: SettingsScreenId[] = [...groups.flatMap(([, ids]) => ids)];
			return h.div
				.attrs({ "data-slot": "settings-live-dom-search", "data-search-query": query })
				.onMount(SettingsSearchHighlightMount({ q: query }))
				.children(
					allScreens.map((id) => {
						const matches =
							titleFor(id).toLocaleLowerCase().includes(query) ||
							SETTINGS_SEARCH_FIELDS[id].some((field) => field.toLocaleLowerCase().includes(query));
						return h.section
							.key(`search-${id}`)
							.attrs({
								"data-settings-search-section": id,
								"data-search-hidden": matches ? "false" : "true",
								...(matches ? {} : { hidden: "" }),
							})
							.children(
								matches
									? [
											h.p
												.attr("data-slot", "settings-search-breadcrumb")
												.children(`${pageTitleFor(id)} › ${titleFor(id)}`),
											renderScreenById(id),
										]
									: null,
							);
					}),
				);
		}
		return renderScreenById(options.screenId);
	};

	return h.section
		.attrs({
			"data-slot": "settings-screen",
			"data-settings-screen": options.screenId,
			"data-settings-path": descriptor.path,
		})
		.children(
			h.header.attr("data-slot", "settings-header").children(
				h.h1.children("Settings"),
				options.callbacks.onCloseSettings !== undefined
					? Button(h, {
							variant: "outline",
							size: "sm",
							onPress: options.callbacks.onCloseSettings(),
							children: "Done",
						})
					: null,
			),
			nav,
			sectionPicker,
			h.div.attr("data-slot", "settings-content").children(renderBody()),
		);
}
