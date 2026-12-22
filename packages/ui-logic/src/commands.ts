import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";

const REWIND_SEQUENCE_WINDOW_MS = 500;
const JUMP_HINT_HOLD_MS = 200;
const IME_PROCESS_KEY_CODE = 229;

export type KeyPlatform = "mac" | "other";
type CommandSurface = "desktop" | "web";

export type CommandCategory =
	| "App"
	| "Navigation"
	| "Thread"
	| "Composer"
	| "Requests"
	| "Panels"
	| "List"
	| "Project";

type ContextKey =
	| "inputFocus"
	| "composerFocus"
	| "composerEmpty"
	| "listFocus"
	| "dockFocus"
	| "overlayOpen"
	| "threadOpen"
	| "threadRunning"
	| "inspectorOpen"
	| "projectOpen"
	| "surface.desktop"
	| "surface.web"
	| "class.compact";

export type CommandContext = Readonly<Record<ContextKey, boolean>>;

export const INITIAL_COMMAND_CONTEXT: CommandContext = Object.freeze({
	inputFocus: false,
	composerFocus: false,
	composerEmpty: true,
	listFocus: false,
	dockFocus: false,
	overlayOpen: false,
	threadOpen: false,
	threadRunning: false,
	inspectorOpen: false,
	projectOpen: false,
	"surface.desktop": false,
	"surface.web": true,
	"class.compact": false,
});

class CommandShortcutError extends Schema.TaggedError<CommandShortcutError>()(
	"CommandShortcutError",
	{
		code: Schema.Literals([
			"unknown_key",
			"unknown_modifier",
			"reserved_shortcut",
			"missing_command",
			"duplicate_command",
			"invalid_when",
		]),
		message: Schema.String,
		input: Schema.optionalKey(Schema.String),
	},
) {}

export interface CommandDefinition {
	readonly id: string;
	readonly title: string;
	readonly category: CommandCategory;
	readonly icon?: string;
	readonly keywords?: readonly string[];
	readonly when?: string;
	readonly enabled?: (context: CommandContext) => true | { readonly reason: string };
	readonly run: (context: CommandContext, args?: unknown) => Effect.Effect<void> | void;
	readonly palette?: boolean;
	readonly slash?: { readonly name: string; readonly args?: string };
}

interface KeybindingRule {
	readonly key: string;
	readonly command: string;
	readonly when?: string;
	readonly surface?: CommandSurface;
	readonly yields?: boolean;
}

type KeystrokeSpec = string | readonly string[];

interface DefaultKeybindingEntry {
	readonly id: string;
	readonly label: string;
	readonly category: CommandCategory;
	readonly desktop: KeystrokeSpec;
	readonly web?: KeystrokeSpec | false;
	readonly when?: string;
	readonly yields?: boolean;
}

interface UnboundCommandDescriptor {
	readonly id: string;
	readonly label: string;
	readonly category: CommandCategory;
	readonly nativeMenu?: boolean;
}

const WHEN_THREAD = "threadOpen && !overlayOpen";
const WHEN_COMPOSER = "composerFocus && !overlayOpen";
const WHEN_DOCK = "dockFocus && !overlayOpen";

const k = (
	id: string,
	label: string,
	category: CommandCategory,
	desktop: KeystrokeSpec,
	extra?: {
		readonly web?: KeystrokeSpec | false;
		readonly when?: string;
		readonly yields?: boolean;
	},
): DefaultKeybindingEntry => ({ id, label, category, desktop, ...extra });

export const DEFAULT_KEYBINDINGS: readonly DefaultKeybindingEntry[] = [
	k("app.palette", "Search Hudson", "App", ["Mod+K", "Mod+Shift+P"]),
	k("app.keyboard-shortcuts", "Keyboard shortcuts", "App", "Mod+/"),
	k("app.settings", "Settings", "App", "Mod+,", { web: false }),
	k("thread.new", "New thread", "Thread", "Mod+N", { web: "Mod+Shift+O" }),
	k("thread.choose-location", "New thread in another location", "Thread", "Mod+Shift+O", {
		web: "Alt+Shift+O",
	}),
	k("app.new-window", "New window", "App", "Mod+Shift+N", { web: false }),
	k("chief.open", "Open chief", "Navigation", "Mod+."),
	k("chief.capture", "Capture to chief", "Project", "Mod+Shift+."),
	k("attention.open", "Open Needs you", "Navigation", "Mod+Shift+Y", { web: "Alt+Shift+Y" }),
	k("project.new", "New project", "Project", "Mod+Alt+N"),
	k("list.undo", "Undo last list action", "List", "Mod+Z", { when: "!inputFocus && !overlayOpen" }),
	k("app.zoom-in", "Zoom in", "App", "Mod+=", { web: false }),
	k("app.zoom-out", "Zoom out", "App", "Mod+-", { web: false }),
	k("app.zoom-reset", "Actual size", "App", "Mod+0", { web: false }),
	k("sidebar.toggle", "Toggle sidebar", "Navigation", "Mod+B", { when: "!inputFocus" }),
	k("list.toggle-order", "Toggle sidebar order", "List", "Mod+Alt+U"),
	k("app.search", "Search threads and messages", "Navigation", "Mod+Shift+F"),
	k("thread.previous", "Previous thread", "Navigation", "Mod+Shift+[", { web: "Alt+Up" }),
	k("thread.next", "Next thread", "Navigation", "Mod+Shift+]", { web: "Alt+Down" }),
	...Array.from({ length: 9 }, (_, i) =>
		k(`thread.jump.${i + 1}`, `Jump to thread ${i + 1}`, "Navigation", `Mod+${i + 1}`, {
			web: `Ctrl+Alt+${i + 1}`,
		}),
	),
	k("attention.next", "Next thread needing attention", "Navigation", "Mod+Alt+A", {
		when: "!dockFocus",
	}),
	k("app.back", "Back", "Navigation", "Mod+[", { web: false }),
	k("app.forward", "Forward", "Navigation", "Mod+]", { web: false }),
	k("focus.next", "Focus next region", "Navigation", "F6"),
	k("focus.previous", "Focus previous region", "Navigation", "Shift+F6"),
	k("composer.focus", "Focus composer", "Composer", "Mod+L", { web: "Shift+Escape" }),
	k("thread.pin", "Pin or unpin thread", "Thread", "Mod+Alt+P", { when: WHEN_THREAD }),
	k("thread.archive", "Archive thread", "Thread", "Mod+Shift+A", {
		web: "Alt+Shift+A",
		when: WHEN_THREAD,
	}),
	k("thread.copy-link", "Copy thread link", "Thread", "Mod+Alt+L", { when: WHEN_THREAD }),
	k("thread.fork", "Fork thread", "Thread", "Mod+Alt+O", { when: WHEN_THREAD }),
	k("thread.find", "Find in thread", "Thread", "Mod+F", { when: WHEN_THREAD }),
	k("thread.previous-prompt", "Previous prompt", "Thread", "Mod+Alt+Up", { when: WHEN_THREAD }),
	k("thread.next-prompt", "Next prompt", "Thread", "Mod+Alt+Down", { when: WHEN_THREAD }),
	k("composer.send", "Send message", "Composer", "Enter", { when: WHEN_COMPOSER }),
	k("composer.newline", "Insert newline", "Composer", "Shift+Enter", { when: WHEN_COMPOSER }),
	k("composer.stop", "Stop run", "Composer", "Escape", {
		when: `${WHEN_COMPOSER} && threadRunning`,
	}),
	k("composer.rewind", "Rewind conversation", "Composer", "Escape Escape", {
		when: `${WHEN_COMPOSER} && threadOpen && !threadRunning`,
	}),
	k("composer.edit-last", "Edit last message", "Composer", "Up", {
		when: `${WHEN_COMPOSER} && composerEmpty`,
	}),
	k("composer.attach", "Attach file", "Composer", "Mod+U", { when: WHEN_COMPOSER }),
	k("composer.mention", "Insert mention", "Composer", "@", { when: WHEN_COMPOSER }),
	k("composer.slash", "Insert slash command", "Composer", "/", { when: WHEN_COMPOSER }),
	k("request.focus", "Focus pending request", "Requests", "Mod+Alt+A", { when: WHEN_THREAD }),
	...Array.from({ length: 9 }, (_, i) =>
		k(`request.choose.${i + 1}`, `Choose request option ${i + 1}`, "Requests", `${i + 1}`, {
			when: WHEN_DOCK,
		}),
	),
	k("request.submit", "Submit request response", "Requests", "Enter", { when: WHEN_DOCK }),
	k("request.skip", "Skip request", "Requests", "Mod+Backspace", { when: WHEN_DOCK }),
	k("request.deny", "Deny request", "Requests", "Escape", { when: WHEN_DOCK }),
	k("panel.toggle", "Toggle inspector panel", "Panels", "Mod+Alt+B", { web: "Alt+Shift+R" }),
	k("panel.bottom.toggle", "Toggle bottom panel", "Panels", "Mod+J", { web: "Alt+Shift+J" }),
	k("panel.terminal.toggle", "Toggle terminal", "Panels", "Ctrl+`"),
	k("panel.terminal.new", "New terminal", "Panels", "Ctrl+Shift+`"),
];

export const DEBUG_THREAD_COMMAND_ID = "thread.debug" as const;

export const DEBUG_THREAD_KEYBINDING: DefaultKeybindingEntry = {
	id: DEBUG_THREAD_COMMAND_ID,
	label: "New local debug thread",
	category: "Thread",
	desktop: "Mod+Shift+D",
	web: "Alt+Shift+D",
	yields: true,
};

interface ProvisionalDebugThreadSpec {
	readonly threadId: string;
	readonly title: string;
	readonly hostId: "";
	readonly cwd: string;
	readonly warp: null;
	readonly setup: undefined;
	readonly provisional: true;
	readonly opensAtOnce: true;
}

export function createProvisionalDebugThreadSpec(
	nowMs: number,
	defaultWorkspace?: string,
): ProvisionalDebugThreadSpec {
	const d = new Date(nowMs);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	const cwd =
		defaultWorkspace && defaultWorkspace.trim().length > 0 ? defaultWorkspace.trim() : "~";
	return {
		threadId: `debug-${nowMs}`,
		title: `Debug ${hh}:${mm}`,
		hostId: "",
		cwd,
		warp: null,
		setup: undefined,
		provisional: true,
		opensAtOnce: true,
	};
}

export const UNBOUND_AND_NATIVE_COMMANDS: readonly UnboundCommandDescriptor[] = [
	{ id: "app.hold-everything", label: "Hold everything", category: "App", nativeMenu: false },
	{ id: "app.quit", label: "Quit Hudson", category: "App", nativeMenu: true },
	{ id: "app.about", label: "About Hudson", category: "App", nativeMenu: true },
	{ id: "thread.regenerate", label: "Regenerate response", category: "Thread", nativeMenu: false },
	{
		id: DEBUG_THREAD_COMMAND_ID,
		label: "New local debug thread",
		category: "Thread",
		nativeMenu: true,
	},
];

const MODIFIER_ORDER = ["ctrl", "meta", "alt", "shift"] as const;
type ModifierName = (typeof MODIFIER_ORDER)[number];

const KEY_ALIASES: Readonly<Record<string, string>> = {
	control: "ctrl",
	command: "meta",
	cmd: "meta",
	option: "alt",
	esc: "escape",
	spacebar: "space",
	left: "arrowleft",
	right: "arrowright",
	up: "arrowup",
	down: "arrowdown",
	return: "enter",
};

const RESERVED_MAC_SHORTCUTS = new Set([
	"tab",
	"shift+tab",
	"meta+q",
	"meta+h",
	"meta+tab",
	"meta+alt+h",
	"meta+alt+m",
	"meta+alt+d",
	"ctrl+meta+space",
	"meta+space",
	"meta+alt+escape",
	"ctrl+arrowup",
	"ctrl+arrowdown",
	"ctrl+arrowleft",
	"ctrl+arrowright",
]);

const RESERVED_WEB_SHORTCUTS_MAC = new Set([
	"meta+w",
	"meta+t",
	"meta+n",
	"meta+r",
	"meta+l",
	"meta+q",
	"meta+shift+t",
	"meta+shift+n",
]);

const RESERVED_WEB_SHORTCUTS_OTHER = new Set([
	"ctrl+w",
	"ctrl+t",
	"ctrl+n",
	"ctrl+r",
	"ctrl+l",
	"ctrl+shift+t",
	"ctrl+shift+n",
]);

const PUNCTUATION_BY_CODE: Readonly<Record<string, string>> = {
	Backquote: "`",
	Minus: "-",
	Equal: "=",
	BracketLeft: "[",
	BracketRight: "]",
	Backslash: "\\",
	Semicolon: ";",
	Quote: "'",
	Comma: ",",
	Period: ".",
	Slash: "/",
};

function shortcutKey(raw: string): string {
	if (raw === " ") return "space";
	const lower = raw.toLowerCase();
	return KEY_ALIASES[lower] ?? lower;
}

function normalizeShortcut(source: string, platform: KeyPlatform): string {
	const parts = source.trim().toLowerCase().split("+").map(shortcutKey);
	const key = parts.pop();
	if (
		!key ||
		!/^(?:[^\s+]|f(?:[1-9]|1\d|2[0-4])|enter|escape|tab|space|backspace|delete|insert|home|end|pageup|pagedown|arrow(?:up|down|left|right)|contextmenu)$/u.test(
			key,
		)
	) {
		throw new CommandShortcutError({
			code: "unknown_key",
			message: `Unknown shortcut key: ${source}`,
			input: source,
		});
	}
	const modifiers = new Set<ModifierName>();
	for (const part of parts) {
		const mod = part === "mod" ? (platform === "mac" ? "meta" : "ctrl") : part;
		const found = MODIFIER_ORDER.find((m) => m === mod);
		if (!found) {
			throw new CommandShortcutError({
				code: "unknown_modifier",
				message: `Unknown shortcut modifier: ${part}`,
				input: source,
			});
		}
		modifiers.add(found);
	}
	return [...MODIFIER_ORDER.filter((m) => modifiers.has(m)), key].join("+");
}

export function isReservedShortcut(
	normalized: string,
	platform: KeyPlatform,
	surface: CommandSurface = "desktop",
): boolean {
	if (normalized === "tab" || normalized === "shift+tab") return true;
	if (platform === "mac" && RESERVED_MAC_SHORTCUTS.has(normalized)) return true;
	if (surface === "web") {
		return platform === "mac"
			? RESERVED_WEB_SHORTCUTS_MAC.has(normalized)
			: RESERVED_WEB_SHORTCUTS_OTHER.has(normalized);
	}
	return false;
}

export function validateShortcut(
	key: string,
	platform: KeyPlatform,
	surface: CommandSurface = "desktop",
): string {
	const normalized = normalizeShortcut(key, platform);
	if (isReservedShortcut(normalized, platform, surface)) {
		throw new CommandShortcutError({
			code: "reserved_shortcut",
			message: `Reserved shortcut: ${key}`,
			input: key,
		});
	}
	return normalized;
}

function normalizeKeybinding(
	key: string,
	platform: KeyPlatform,
	surface: CommandSurface = "desktop",
): string {
	const strokes = key.trim().split(/\s+/u).filter(Boolean);
	if (strokes.length === 0) {
		throw new CommandShortcutError({
			code: "unknown_key",
			message: "Empty keybinding",
			input: key,
		});
	}
	return strokes.map((s) => validateShortcut(s, platform, surface)).join(" ");
}

export function defaultKeybindings(platform: KeyPlatform): readonly KeybindingRule[] {
	const rules: KeybindingRule[] = [];
	const pushRule = (
		spec: KeystrokeSpec,
		command: string,
		surface: CommandSurface | undefined,
		when: string | undefined,
		yields?: boolean,
	) => {
		const list = typeof spec === "string" ? [spec] : spec;
		for (const key of list) {
			normalizeKeybinding(key, platform, surface ?? "desktop");
			rules.push({
				key,
				command,
				...(surface !== undefined ? { surface } : {}),
				...(when !== undefined ? { when } : {}),
				...(yields ? { yields: true } : {}),
			});
		}
	};
	for (const entry of [...DEFAULT_KEYBINDINGS, DEBUG_THREAD_KEYBINDING]) {
		if (entry.id === "thread.cycle-detail") {
			pushRule(
				platform === "mac" ? "Ctrl+O" : "Ctrl+Alt+O",
				entry.id,
				undefined,
				platform === "mac" ? WHEN_THREAD : `${WHEN_THREAD} && !listFocus`,
			);
			continue;
		}
		pushRule(
			entry.desktop,
			entry.id,
			entry.web === undefined ? undefined : "desktop",
			entry.when,
			entry.yields,
		);
		if (entry.web) pushRule(entry.web, entry.id, "web", entry.when, entry.yields);
	}
	return rules;
}

type WhenPredicate = (context: CommandContext) => boolean;

function isKnownContextKey(key: string): key is ContextKey {
	return Object.hasOwn(INITIAL_COMMAND_CONTEXT, key);
}

export function parseWhen(source: string | undefined): WhenPredicate {
	if (source === undefined || source.trim().length === 0) return () => true;
	const tokens = source.match(/&&|\|\||[!()]|[a-zA-Z][a-zA-Z0-9.]*|[^\s]/gu) ?? [];
	let index = 0;

	const parseUnary = (): WhenPredicate => {
		const token = tokens[index++];
		if (token === "!") {
			const inner = parseUnary();
			return (ctx) => !inner(ctx);
		}
		if (token === "(") {
			const inner = parseOr();
			if (tokens[index++] !== ")") {
				throw new CommandShortcutError({
					code: "invalid_when",
					message: "Missing closing parenthesis in when expression",
					input: source,
				});
			}
			return inner;
		}
		if (!token || !isKnownContextKey(token)) {
			throw new CommandShortcutError({
				code: "invalid_when",
				message: `Unknown context key: ${token ?? "end of expression"}`,
				input: source,
			});
		}
		return (ctx) => ctx[token];
	};

	const parseAnd = (): WhenPredicate => {
		const terms = [parseUnary()];
		while (tokens[index] === "&&") {
			index++;
			terms.push(parseUnary());
		}
		return (ctx) => terms.every((term) => term(ctx));
	};

	const parseOr = (): WhenPredicate => {
		const terms = [parseAnd()];
		while (tokens[index] === "||") {
			index++;
			terms.push(parseAnd());
		}
		return (ctx) => terms.some((term) => term(ctx));
	};

	const predicate = parseOr();
	if (index !== tokens.length) {
		throw new CommandShortcutError({
			code: "invalid_when",
			message: `Unexpected token in when expression: ${tokens[index]}`,
			input: source,
		});
	}
	return predicate;
}

type FocusRegionId = "toast" | "sidebar" | "content" | "composer" | "inspector" | "bottom";

const FOCUS_REGION_ORDER: readonly FocusRegionId[] = [
	"toast",
	"sidebar",
	"content",
	"composer",
	"inspector",
	"bottom",
];

export function cycleFocusRegion(options: {
	readonly mountedRegions: ReadonlySet<FocusRegionId>;
	readonly hasActionableToast: boolean;
	readonly currentRegion: FocusRegionId | null;
	readonly direction: 1 | -1;
}): FocusRegionId | null {
	const visible = FOCUS_REGION_ORDER.filter((region) => {
		if (!options.mountedRegions.has(region)) return false;
		if (region === "toast" && !options.hasActionableToast) return false;
		return true;
	});
	if (visible.length === 0) return null;
	const currentIdx = options.currentRegion ? visible.indexOf(options.currentRegion) : -1;
	if (currentIdx < 0) {
		return options.direction > 0 ? (visible[0] ?? null) : (visible[visible.length - 1] ?? null);
	}
	return visible[(currentIdx + options.direction + visible.length) % visible.length] ?? null;
}

export interface HostKeyEvent {
	readonly key: string;
	readonly code?: string;
	readonly keyCode?: number;
	readonly ctrlKey?: boolean;
	readonly metaKey?: boolean;
	readonly altKey?: boolean;
	readonly shiftKey?: boolean;
	readonly repeat?: boolean;
	readonly isComposing?: boolean;
	readonly altGraph?: boolean;
	readonly defaultPrevented?: boolean;
	readonly targetId?: string;
	readonly editableTarget?: boolean;
	readonly recordingShortcut?: boolean;
}

function keyEventToToken(event: HostKeyEvent): string | undefined {
	let key = shortcutKey(event.key);
	if (
		(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) &&
		event.code &&
		PUNCTUATION_BY_CODE[event.code]
	) {
		key = PUNCTUATION_BY_CODE[event.code] ?? key;
	}
	if (event.altKey && event.code && (key.length > 1 || /[^a-z0-9]/u.test(key))) {
		if (/^Key[A-Z]$/u.test(event.code)) key = event.code.slice(3).toLowerCase();
		if (/^Digit[0-9]$/u.test(event.code)) key = event.code.slice(5);
	}
	if (!key || ["meta", "alt", "shift", "ctrl", "dead", "process", "unidentified"].includes(key)) {
		return undefined;
	}
	return [
		event.ctrlKey ? "Ctrl" : "",
		event.metaKey ? "Meta" : "",
		event.altKey ? "Alt" : "",
		event.shiftKey ? "Shift" : "",
		key,
	]
		.filter(Boolean)
		.join("+");
}

interface CompiledBinding {
	readonly rule: KeybindingRule;
	readonly key: string;
	readonly test: WhenPredicate;
}

interface CommandRegistrySnapshot {
	readonly commands: readonly CommandDefinition[];
	readonly ownerRules: readonly KeybindingRule[];
	readonly invalidRules: readonly { readonly rule: KeybindingRule; readonly reason: string }[];
	readonly desktop: readonly KeybindingRule[];
	readonly web: readonly KeybindingRule[];
}

export type KeyDispatchOutcome =
	| { readonly kind: "ignored"; readonly reason: string }
	| { readonly kind: "prefix_pending"; readonly prefix: string }
	| { readonly kind: "matched"; readonly commandId: string; readonly keystroke: string }
	| { readonly kind: "unmatched"; readonly keystroke: string };

function surfaceMatchesRule(rule: KeybindingRule, ctx: CommandContext): boolean {
	if (!rule.surface) return true;
	return rule.surface === "desktop" ? ctx["surface.desktop"] : ctx["surface.web"];
}

export class CommandRegistry {
	readonly platform: KeyPlatform;
	readonly #commands = new Map<
		string,
		{ readonly command: CommandDefinition; readonly when: WhenPredicate }
	>();
	readonly #defaults: readonly CompiledBinding[];
	#owner: CompiledBinding[] = [];
	#ownerRules: KeybindingRule[] = [];
	#invalidRules: { readonly rule: KeybindingRule; readonly reason: string }[] = [];
	#pendingPrefix: {
		readonly key: string;
		readonly atMs: number;
		readonly targetId: string;
	} | null = null;

	constructor(
		platform: KeyPlatform,
		defaults: readonly KeybindingRule[] = defaultKeybindings(platform),
	) {
		this.platform = platform;
		this.#defaults = defaults.map((rule) => this.#compile(rule));
	}

	#compile(rule: KeybindingRule): CompiledBinding {
		if (!rule.command || rule.command === "-") {
			throw new CommandShortcutError({
				code: "missing_command",
				message: "A binding needs a command",
				input: rule.key,
			});
		}
		const validationSurface: CommandSurface = rule.surface === "desktop" ? "desktop" : "web";
		return {
			key: normalizeKeybinding(rule.key, this.platform, validationSurface),
			rule,
			test: parseWhen(rule.when),
		};
	}

	register(command: CommandDefinition): () => void {
		if (!command.id || command.id.startsWith("-") || this.#commands.has(command.id)) {
			throw new CommandShortcutError({
				code: "duplicate_command",
				message: `Invalid or duplicate command: ${command.id}`,
				input: command.id,
			});
		}
		this.#commands.set(command.id, { command, when: parseWhen(command.when) });
		return () => {
			if (this.#commands.get(command.id)?.command === command) {
				this.#commands.delete(command.id);
			}
		};
	}

	get commands(): readonly CommandDefinition[] {
		return Array.from(this.#commands.values(), (entry) => entry.command);
	}

	get ownerRules(): readonly KeybindingRule[] {
		return this.#ownerRules;
	}

	get invalidRules(): readonly { readonly rule: KeybindingRule; readonly reason: string }[] {
		return this.#invalidRules;
	}

	setOwnerRules(rules: readonly KeybindingRule[]): void {
		this.#ownerRules = rules.map((r) => ({ ...r }));
		this.#owner = [];
		this.#invalidRules = [];
		for (const rule of this.#ownerRules) {
			try {
				this.#owner.push(this.#compile(rule));
			} catch (err) {
				this.#invalidRules.push({
					rule,
					reason: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	snapshot(): CommandRegistrySnapshot {
		return {
			commands: this.commands,
			ownerRules: this.ownerRules,
			invalidRules: this.#invalidRules,
			desktop: this.#effective(
				{ ...INITIAL_COMMAND_CONTEXT, "surface.desktop": true, "surface.web": false },
				true,
			).map((b) => b.rule),
			web: this.#effective(INITIAL_COMMAND_CONTEXT, true).map((b) => b.rule),
		};
	}

	availability(id: string, ctx: CommandContext): true | { readonly reason: string } | undefined {
		const entry = this.#commands.get(id);
		if (!entry?.when(ctx)) return undefined;
		return entry.command.enabled ? entry.command.enabled(ctx) : true;
	}

	command(id: string): CommandDefinition | undefined {
		return this.#commands.get(id)?.command;
	}

	#effective(ctx: CommandContext, showInactive = false): readonly CompiledBinding[] {
		const isWebOnly = ctx["surface.web"] && !ctx["surface.desktop"];
		const active = (binding: CompiledBinding) =>
			surfaceMatchesRule(binding.rule, ctx) &&
			(!isWebOnly ||
				!binding.key
					.split(" ")
					.some((stroke) => isReservedShortcut(stroke, this.platform, "web"))) &&
			(showInactive || binding.test(ctx));
		const removals = this.#owner.filter(
			(entry) => entry.rule.command.startsWith("-") && active(entry),
		);
		const ownerActive = this.#owner.filter(
			(entry) => !entry.rule.command.startsWith("-") && active(entry),
		);
		return [
			...this.#defaults.filter(
				(item) =>
					active(item) &&
					!(item.rule.yields === true && ownerActive.some((r) => r.key === item.key)) &&
					!removals.some(
						(r) =>
							r.key === item.key &&
							r.rule.command.slice(1) === item.rule.command &&
							(!showInactive || !r.rule.when || r.rule.when === item.rule.when),
					),
			),
			...ownerActive,
		];
	}

	bindings(id: string, ctx: CommandContext): readonly KeybindingRule[] {
		return this.#effective(ctx, true)
			.filter((b) => b.rule.command === id)
			.map((b) => b.rule);
	}

	conflicts(key: string, id: string, ctx: CommandContext): readonly KeybindingRule[] {
		const surface: CommandSurface = ctx["surface.desktop"] ? "desktop" : "web";
		const normalized = normalizeKeybinding(key, this.platform, surface);
		return this.#effective(ctx, true)
			.filter((b) => b.key === normalized && b.rule.command !== id)
			.map((b) => b.rule);
	}

	resolve(key: string, ctx: CommandContext): CommandDefinition | undefined {
		const effective = this.#effective(ctx);
		for (let i = effective.length - 1; i >= 0; i--) {
			const binding = effective[i];
			if (!binding || binding.key !== key) continue;
			if (this.availability(binding.rule.command, ctx) === true) {
				return this.command(binding.rule.command);
			}
		}
		return undefined;
	}

	hasPrefix(key: string, ctx: CommandContext): boolean {
		return this.#effective(ctx).some(
			(binding) =>
				binding.key.startsWith(`${key} `) && this.availability(binding.rule.command, ctx) === true,
		);
	}

	dispatchKeyEvent(
		event: HostKeyEvent,
		ctx: CommandContext,
		nowMs: number,
		editor = false,
	): KeyDispatchOutcome {
		if (event.recordingShortcut) {
			return { kind: "ignored", reason: "recording_shortcut" };
		}
		if (
			event.defaultPrevented ||
			event.isComposing ||
			event.keyCode === IME_PROCESS_KEY_CODE ||
			event.altGraph
		) {
			this.#pendingPrefix = null;
			return { kind: "ignored", reason: "ime_or_altgraph" };
		}
		const typingPrefix =
			editor &&
			!event.ctrlKey &&
			!event.metaKey &&
			!event.altKey &&
			(event.key === "@" || event.key === "/");
		const source = typingPrefix ? event.key : keyEventToToken(event);
		if (!source) {
			return { kind: "ignored", reason: "modifier_only" };
		}
		const effectiveCtx: CommandContext = {
			...ctx,
			inputFocus: event.editableTarget ?? ctx.inputFocus,
		};
		let normalized: string;
		try {
			normalized = normalizeShortcut(source, this.platform);
		} catch {
			this.#pendingPrefix = null;
			return { kind: "ignored", reason: "invalid_keystroke" };
		}
		const targetId = event.targetId ?? "";
		const prefix = this.#pendingPrefix;
		this.#pendingPrefix = null;

		const sequence =
			prefix !== null &&
			prefix.targetId === targetId &&
			nowMs - prefix.atMs <= REWIND_SEQUENCE_WINDOW_MS
				? `${prefix.key} ${normalized}`
				: undefined;

		const matchedCommand =
			(sequence !== undefined ? this.resolve(sequence, effectiveCtx) : undefined) ??
			this.resolve(normalized, effectiveCtx);

		if (!matchedCommand) {
			if (!event.repeat && this.hasPrefix(normalized, effectiveCtx)) {
				this.#pendingPrefix = { key: normalized, atMs: nowMs, targetId };
				return { kind: "prefix_pending", prefix: normalized };
			}
			return { kind: "unmatched", keystroke: normalized };
		}
		if (editor && matchedCommand.category !== "Composer") {
			return { kind: "ignored", reason: "non_composer_in_editor" };
		}
		if (event.repeat && !matchedCommand.id.startsWith("list.")) {
			return { kind: "ignored", reason: "key_repeat" };
		}
		return {
			kind: "matched",
			commandId: matchedCommand.id,
			keystroke:
				sequence !== undefined && this.resolve(sequence, effectiveCtx)?.id === matchedCommand.id
					? sequence
					: normalized,
		};
	}

	clearPendingPrefix(): void {
		this.#pendingPrefix = null;
	}
}

interface JumpHintControllerService {
	readonly visible: SubscriptionRef.SubscriptionRef<boolean>;
	readonly onModifierDown: (isComposing?: boolean) => Effect.Effect<void>;
	readonly onModifierUpOrOtherKey: () => Effect.Effect<void>;
}

export function createJumpHintController(): Effect.Effect<
	JumpHintControllerService,
	never,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const visible = yield* SubscriptionRef.make(false);
		const timerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
		const runScope = yield* Effect.scope;

		const clear = Effect.gen(function* () {
			const prev = yield* Ref.getAndSet(timerFiberRef, null);
			if (prev) {
				yield* Fiber.interrupt(prev);
			}
			yield* SubscriptionRef.set(visible, false);
		});

		yield* Effect.addFinalizer(() => clear);

		return {
			visible,
			onModifierDown: (isComposing = false) =>
				Effect.gen(function* () {
					if (isComposing) {
						yield* clear;
						return;
					}
					const existing = yield* Ref.get(timerFiberRef);
					if (existing) return;
					const fiber = yield* Effect.forkIn(
						Effect.sleep(Duration.millis(JUMP_HINT_HOLD_MS)).pipe(
							Effect.andThen(SubscriptionRef.set(visible, true)),
						),
						runScope,
					);
					yield* Ref.set(timerFiberRef, fiber);
				}),
			onModifierUpOrOtherKey: () => clear,
		};
	});
}

export class CommandRegistryService extends Context.Service<
	CommandRegistryService,
	CommandRegistry
>()("@hudson/ui-logic/CommandRegistry") {}

type PaletteKind = "command" | "thread" | "host" | "project" | "role" | "message";

export interface PaletteItem {
	readonly kind: PaletteKind;
	readonly id: string;
	readonly title: string;
	readonly context?: string;
	readonly host?: string;
	readonly keywords?: readonly string[];
	readonly shortcut?: string;
	readonly disabledReason?: string;
}

interface PaletteUse {
	readonly count: number;
	readonly lastPickedAt: number;
}

type PaletteHistory = ReadonlyMap<string, PaletteUse>;

interface PaletteGroup {
	readonly kind: PaletteKind;
	readonly items: readonly PaletteItem[];
}

export interface PaletteAsyncSource {
	readonly name: string;
	readonly search: (
		query: string,
		threadId: string,
		signal: AbortSignal,
	) => Effect.Effect<readonly PaletteItem[], unknown>;
	readonly retry?: (
		query: string,
		threadId: string,
		signal: AbortSignal,
	) => Effect.Effect<readonly PaletteItem[], unknown>;
}

type PaletteSourceStatus =
	| { readonly status: "idle"; readonly items: readonly PaletteItem[] }
	| { readonly status: "pending"; readonly items: readonly PaletteItem[] }
	| { readonly status: "ready"; readonly items: readonly PaletteItem[] }
	| { readonly status: "error"; readonly message: string; readonly items: readonly PaletteItem[] };

export interface CommandPaletteState {
	readonly open: boolean;
	readonly input: string;
	readonly threadId: string | null;
	readonly filter: PaletteKind | "all";
	readonly originFocusId: string | null;
	readonly groups: readonly PaletteGroup[];
	readonly sources: Readonly<Record<string, PaletteSourceStatus>>;
	readonly pending: boolean;
}

function paletteKey(item: Pick<PaletteItem, "kind" | "id">): string {
	return `${item.kind}:${item.id}`;
}

function recordPalettePick(
	history: PaletteHistory,
	item: PaletteItem,
	atMs: number,
): PaletteHistory {
	const key = paletteKey(item);
	const next = new Map(history);
	const prior = next.get(key);
	next.set(key, { count: (prior?.count ?? 0) + 1, lastPickedAt: atMs });
	return next;
}

function normalizeSearchText(raw: string): string {
	return raw
		.normalize("NFKD")
		.replace(/\p{Diacritic}/gu, "")
		.toLowerCase()
		.trim();
}

function matchSearchTerm(term: string, target: string): number {
	if (!term || !target) return 0;
	if (target === term) return 100;
	if (target.startsWith(term)) return 80;
	const wordBoundaryIdx = target.indexOf(` ${term}`);
	if (wordBoundaryIdx >= 0) return 60;
	const substringIdx = target.indexOf(term);
	if (substringIdx >= 0) return 40;
	let ti = 0;
	for (let i = 0; i < target.length && ti < term.length; i++) {
		if (target[i] === term[ti]) ti++;
	}
	return ti === term.length ? 20 : 0;
}

function scorePaletteItem(terms: readonly string[], item: PaletteItem): number {
	const title = normalizeSearchText(item.title);
	const metadata = normalizeSearchText(
		[item.context, item.host, ...(item.keywords ?? [])].filter(Boolean).join(" "),
	);
	let total = 0;
	for (const term of terms) {
		const part = Math.max(matchSearchTerm(term, title), matchSearchTerm(term, metadata) * 0.65);
		if (part === 0) return 0;
		total += part;
	}
	return total;
}

function paletteQuery(input: string): {
	readonly commandsOnly: boolean;
	readonly text: string;
} {
	const trimmed = input.trim();
	return {
		commandsOnly: trimmed.startsWith(">"),
		text: trimmed.replace(/^>\s*/u, ""),
	};
}

const PALETTE_KIND_ORDER: readonly PaletteKind[] = [
	"command",
	"thread",
	"host",
	"project",
	"role",
	"message",
];

export function paletteGroups(options: {
	readonly input: string;
	readonly items: readonly PaletteItem[];
	readonly history: PaletteHistory;
	readonly threadId?: string | null;
}): readonly PaletteGroup[] {
	const { text, commandsOnly } = paletteQuery(options.input);
	const terms = normalizeSearchText(text).split(/\s+/u).filter(Boolean);
	const seen = new Set<string>();
	const ranked: {
		readonly item: PaletteItem;
		readonly match: number;
		readonly count: number;
		readonly last: number;
	}[] = [];

	for (const item of options.items) {
		const key = paletteKey(item);
		if (
			seen.has(key) ||
			(commandsOnly && item.kind !== "command") ||
			(item.kind === "message" && !options.threadId)
		) {
			continue;
		}
		seen.add(key);
		const usage = options.history.get(key);
		if (
			terms.length === 0 &&
			!commandsOnly &&
			(!usage || (item.kind !== "thread" && item.kind !== "command"))
		) {
			continue;
		}
		const match = terms.length > 0 ? scorePaletteItem(terms, item) : 1;
		if (match <= 0) continue;
		ranked.push({
			item,
			match,
			count: usage?.count ?? 0,
			last: usage?.lastPickedAt ?? 0,
		});
	}

	ranked.sort((a, b) => {
		if (a.item.kind !== b.item.kind) return a.item.kind.localeCompare(b.item.kind);
		const relevance = b.match - a.match;
		if (relevance !== 0) return relevance;
		const recent = b.last - a.last;
		const frequent = b.count - a.count;
		if (terms.length === 0 && a.item.kind === "thread" && b.item.kind === "thread") {
			return recent || a.item.id.localeCompare(b.item.id);
		}
		return (
			frequent ||
			recent ||
			a.item.title.localeCompare(b.item.title) ||
			paletteKey(a.item).localeCompare(paletteKey(b.item))
		);
	});

	const grouped = new Map<PaletteKind, PaletteItem[]>();
	for (const entry of ranked) {
		const bucket = grouped.get(entry.item.kind);
		if (bucket) bucket.push(entry.item);
		else grouped.set(entry.item.kind, [entry.item]);
	}

	const out: PaletteGroup[] = [];
	for (const kind of PALETTE_KIND_ORDER) {
		const items = grouped.get(kind);
		if (items && items.length > 0) {
			out.push({ kind, items });
		}
	}
	return out;
}

export interface CommandPaletteEngineService {
	readonly state: SubscriptionRef.SubscriptionRef<CommandPaletteState>;
	readonly open: (options: {
		readonly threadId?: string | null;
		readonly originFocusId?: string | null;
		readonly initialInput?: string;
	}) => Effect.Effect<CommandPaletteState>;
	readonly close: (options?: {
		readonly isComposing?: boolean;
		readonly keyCode?: number;
		readonly isOriginAvailable?: (id: string) => boolean;
	}) => Effect.Effect<{ readonly closed: boolean; readonly focusTargetId: string | null }>;
	readonly setInput: (input: string) => Effect.Effect<CommandPaletteState>;
	readonly setScope: (threadId: string | null) => Effect.Effect<CommandPaletteState>;
	readonly setFilter: (filter: PaletteKind | "all") => Effect.Effect<CommandPaletteState>;
	readonly setStaticItems: (items: readonly PaletteItem[]) => Effect.Effect<CommandPaletteState>;
	readonly retrySource: (sourceName: string) => Effect.Effect<void>;
	readonly recordPick: (
		item: PaletteItem,
		options?: { readonly isComposing?: boolean; readonly keyCode?: number },
	) => Effect.Effect<boolean>;
}

export class CommandPaletteEngine extends Context.Service<
	CommandPaletteEngine,
	CommandPaletteEngineService
>()("@hudson/ui-logic/CommandPaletteEngine") {}

export function createCommandPaletteEngine(options?: {
	readonly staticItems?: readonly PaletteItem[];
	readonly sources?: readonly PaletteAsyncSource[];
	readonly initialHistory?: PaletteHistory;
}): Effect.Effect<CommandPaletteEngineService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const sources = options?.sources ?? [];
		const staticItemsRef = yield* Ref.make<readonly PaletteItem[]>(options?.staticItems ?? []);
		const historyRef = yield* Ref.make<PaletteHistory>(options?.initialHistory ?? new Map());
		const generationRef = yield* Ref.make(0);
		const activeSearchesRef = yield* Ref.make<
			Map<
				string,
				{ readonly controller: AbortController; readonly fiber: Fiber.Fiber<void, never> }
			>
		>(new Map());
		const runScope = yield* Effect.scope;

		const emptySourceMap = (): Record<string, PaletteSourceStatus> => {
			const map: Record<string, PaletteSourceStatus> = {};
			for (const src of sources) {
				map[src.name] = { status: "idle", items: [] };
			}
			return map;
		};

		const initialState: CommandPaletteState = {
			open: false,
			input: "",
			threadId: null,
			filter: "all",
			originFocusId: null,
			groups: [],
			sources: emptySourceMap(),
			pending: false,
		};
		const state = yield* SubscriptionRef.make(initialState);

		const cancelAllSearches = Effect.gen(function* () {
			const active = yield* Ref.getAndSet(activeSearchesRef, new Map());
			for (const entry of active.values()) {
				entry.controller.abort(new Error("palette search superseded"));
				yield* Fiber.interrupt(entry.fiber);
			}
		});
		yield* Effect.addFinalizer(() => cancelAllSearches);

		const recomputeGroups = (current: CommandPaletteState): Effect.Effect<CommandPaletteState> =>
			Effect.gen(function* () {
				const staticItems = yield* Ref.get(staticItemsRef);
				const history = yield* Ref.get(historyRef);
				const baseGroups = paletteGroups({
					input: current.input,
					items: staticItems,
					history,
					threadId: current.threadId,
				});
				const seen = new Set<string>();
				const mutableGroups: { readonly kind: PaletteKind; readonly items: PaletteItem[] }[] =
					baseGroups.map((g) => {
						for (const item of g.items) seen.add(paletteKey(item));
						return { kind: g.kind, items: [...g.items] };
					});
				const { text, commandsOnly } = paletteQuery(current.input);
				if (text.length > 0 && !commandsOnly && current.threadId) {
					for (const srcStatus of Object.values(current.sources)) {
						if (srcStatus.status !== "ready") continue;
						for (const item of srcStatus.items) {
							const key = paletteKey(item);
							if (seen.has(key)) continue;
							seen.add(key);
							const existing = mutableGroups.find((g) => g.kind === item.kind);
							if (existing) existing.items.push(item);
							else mutableGroups.push({ kind: item.kind, items: [item] });
						}
					}
				}
				const filtered =
					current.filter === "all"
						? mutableGroups
						: mutableGroups.filter((g) => g.kind === current.filter);
				const pending = Object.values(current.sources).some((s) => s.status === "pending");
				return {
					...current,
					groups: filtered,
					pending,
				};
			});

		const runSingleSource = (
			src: PaletteAsyncSource,
			query: string,
			threadId: string,
			gen: number,
			isRetry: boolean,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				const existingMap = yield* Ref.get(activeSearchesRef);
				const prev = existingMap.get(src.name);
				if (prev) {
					prev.controller.abort(new Error("palette source retry"));
					yield* Fiber.interrupt(prev.fiber);
				}

				yield* SubscriptionRef.updateEffect(state, (cur) =>
					recomputeGroups({
						...cur,
						sources: {
							...cur.sources,
							[src.name]: { status: "pending", items: [] },
						},
					}),
				);

				const controller = new AbortController();
				const fiber = yield* Effect.forkIn(
					Effect.gen(function* () {
						const fn = isRetry && src.retry ? src.retry : src.search;
						const exit = yield* Effect.exit(fn(query, threadId, controller.signal));
						const currentGen = yield* Ref.get(generationRef);
						if (controller.signal.aborted || currentGen !== gen) {
							return;
						}
						if (Exit.isSuccess(exit)) {
							yield* SubscriptionRef.updateEffect(state, (cur) =>
								recomputeGroups({
									...cur,
									sources: {
										...cur.sources,
										[src.name]: { status: "ready", items: exit.value },
									},
								}),
							);
						} else {
							yield* SubscriptionRef.updateEffect(state, (cur) =>
								recomputeGroups({
									...cur,
									sources: {
										...cur.sources,
										[src.name]: {
											status: "error",
											message: `Couldn't search ${src.name}`,
											items: [],
										},
									},
								}),
							);
						}
					}),
					runScope,
				);

				yield* Ref.update(activeSearchesRef, (m) => {
					const next = new Map(m);
					next.set(src.name, { controller, fiber });
					return next;
				});
			});

		const triggerSourcesForState = (nextInput: string, nextThreadId: string | null) =>
			Effect.gen(function* () {
				yield* cancelAllSearches;
				const gen = yield* Ref.updateAndGet(generationRef, (n) => n + 1);
				const { text, commandsOnly } = paletteQuery(nextInput);
				const shouldSearch =
					text.length > 0 && !commandsOnly && nextThreadId !== null && sources.length > 0;
				const resetSources = emptySourceMap();
				const updated = yield* SubscriptionRef.updateAndGetEffect(state, (cur) =>
					recomputeGroups({
						...cur,
						input: nextInput,
						threadId: nextThreadId,
						sources: resetSources,
					}),
				);
				if (shouldSearch && nextThreadId) {
					for (const src of sources) {
						yield* runSingleSource(src, text, nextThreadId, gen, false);
					}
					return yield* SubscriptionRef.get(state);
				}
				return updated;
			});

		return {
			state,
			open: (opts) =>
				Effect.gen(function* () {
					const cur = yield* SubscriptionRef.get(state);
					const nextInput = opts.initialInput ?? "";
					const nextThreadId = opts.threadId !== undefined ? opts.threadId : cur.threadId;
					yield* SubscriptionRef.update(state, (prev) => ({
						...prev,
						open: true,
						originFocusId: opts.originFocusId ?? prev.originFocusId,
					}));
					return yield* triggerSourcesForState(nextInput, nextThreadId);
				}),
			close: (opts) =>
				Effect.gen(function* () {
					if (opts?.isComposing || opts?.keyCode === IME_PROCESS_KEY_CODE) {
						return { closed: false, focusTargetId: null };
					}
					yield* cancelAllSearches;
					yield* Ref.update(generationRef, (n) => n + 1);
					const prev = yield* SubscriptionRef.get(state);
					const isOriginAvailable = opts?.isOriginAvailable ?? (() => true);
					const focusTargetId =
						prev.originFocusId && isOriginAvailable(prev.originFocusId)
							? prev.originFocusId
							: "main";
					yield* SubscriptionRef.set(state, {
						...prev,
						open: false,
						input: "",
						sources: emptySourceMap(),
						pending: false,
					});
					return { closed: true, focusTargetId };
				}),
			setInput: (input) =>
				Effect.gen(function* () {
					const cur = yield* SubscriptionRef.get(state);
					return yield* triggerSourcesForState(input, cur.threadId);
				}),
			setScope: (threadId) =>
				Effect.gen(function* () {
					const cur = yield* SubscriptionRef.get(state);
					return yield* triggerSourcesForState(cur.input, threadId);
				}),
			setFilter: (filter) =>
				SubscriptionRef.updateAndGetEffect(state, (cur) => recomputeGroups({ ...cur, filter })),
			setStaticItems: (items) =>
				Effect.gen(function* () {
					yield* Ref.set(staticItemsRef, items);
					return yield* SubscriptionRef.updateAndGetEffect(state, recomputeGroups);
				}),
			retrySource: (sourceName) =>
				Effect.gen(function* () {
					const src = sources.find((s) => s.name === sourceName);
					if (!src) return;
					const cur = yield* SubscriptionRef.get(state);
					const { text, commandsOnly } = paletteQuery(cur.input);
					if (!text || commandsOnly || !cur.threadId) return;
					const gen = yield* Ref.get(generationRef);
					yield* runSingleSource(src, text, cur.threadId, gen, true);
				}),
			recordPick: (item, opts) =>
				Effect.gen(function* () {
					if (opts?.isComposing || opts?.keyCode === IME_PROCESS_KEY_CODE || item.disabledReason) {
						return false;
					}
					const now = yield* Clock.currentTimeMillis;
					yield* Ref.update(historyRef, (h) => recordPalettePick(h, item, now));
					yield* SubscriptionRef.updateEffect(state, recomputeGroups);
					return true;
				}),
		};
	});
}
