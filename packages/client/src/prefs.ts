import { makeCoalescer } from "@hudson/shared/coalesce";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { PrefsError } from "./errors.ts";
import type { AccountScopeKey, ClientPersistenceService } from "./persistence.ts";

const PREFS_COALESCE_DELAY_MS = 250;
const PREFS_COALESCE_MAX_PATHS = 1024;
const PREFS_INSPECTOR_THREAD_CAP = 200;

export type NotificationKindPolicy = "always" | "background" | "never";

interface ThreadInspectorPref {
	readonly open: boolean;
	readonly tab: string;
	readonly item?: string;
}

interface DevicePrefs {
	readonly v: 1;
	readonly theme: "light" | "dark" | "system";
	readonly reduceMotion: "system" | "on" | "off";
	readonly songEstimates: boolean;
	readonly textSize: 14 | 15 | 16 | 18;
	readonly codeSize: 12 | 13 | 14;
	readonly askBeforeRemoteImages: boolean;
	readonly conversationWidth: "focused" | "comfortable" | "wide";
	readonly sidebar: {
		readonly open: boolean;
		readonly width: number;
		readonly order: "activity" | "host";
		readonly collapsedHosts: readonly string[];
		readonly expandedProjects: readonly string[];
		readonly showArchived: boolean;
		readonly workspaceFilter: string | null;
	};
	readonly inspector: {
		readonly width: number;
		readonly open: boolean;
		readonly byThread: Readonly<Record<string, ThreadInspectorPref>>;
	};
	readonly bottom: {
		readonly open: boolean;
		readonly height: number;
	};
	readonly lastRoute: string;
	readonly lastHostId: string | null;
	readonly lastWorkspaceByHost: Readonly<Record<string, string>>;
	readonly notifications: {
		readonly enabled: boolean;
		readonly sound: boolean;
		readonly perKind: Readonly<Record<string, NotificationKindPolicy>>;
	};
	readonly onboarding: {
		readonly checklistDismissed: boolean;
		readonly done: readonly string[];
	};
	readonly hubUrl: string | null;
	readonly followUp: "steer" | "queue";
	readonly confirmQuit: boolean;
	readonly keepInMenuBar: boolean;
	readonly keepAwake: boolean;
	readonly keepCache: boolean;
	readonly productTelemetry: ProductTelemetryChoice | null;
}

interface ProductTelemetryChoice {
	readonly usage: boolean;
	readonly crashes: boolean;
	readonly hosts: readonly string[];
}

type DevicePrefsPatch = Partial<
	Omit<DevicePrefs, "sidebar" | "inspector" | "bottom" | "notifications" | "onboarding">
> & {
	readonly sidebar?: Partial<DevicePrefs["sidebar"]>;
	readonly inspector?: {
		readonly width?: number;
		readonly open?: boolean;
		readonly byThread?: Readonly<Record<string, ThreadInspectorPref | undefined>>;
	};
	readonly bottom?: Partial<DevicePrefs["bottom"]>;
	readonly notifications?: {
		readonly enabled?: boolean;
		readonly sound?: boolean;
		readonly perKind?: Readonly<Record<string, NotificationKindPolicy | undefined>>;
	};
	readonly onboarding?: Partial<DevicePrefs["onboarding"]>;
};

function defaultDevicePrefs(): DevicePrefs {
	return {
		v: 1,
		theme: "system",
		reduceMotion: "system",
		songEstimates: true,
		textSize: 16,
		codeSize: 13,
		askBeforeRemoteImages: false,
		conversationWidth: "comfortable",
		sidebar: {
			open: true,
			width: 274,
			order: "activity",
			collapsedHosts: [],
			expandedProjects: [],
			showArchived: false,
			workspaceFilter: null,
		},
		inspector: {
			width: 540,
			open: false,
			byThread: {},
		},
		bottom: {
			open: false,
			height: 280,
		},
		lastRoute: "/",
		lastHostId: null,
		lastWorkspaceByHost: {},
		notifications: {
			enabled: true,
			sound: true,
			perKind: {},
		},
		onboarding: {
			checklistDismissed: false,
			done: [],
		},
		hubUrl: null,
		followUp: "steer",
		confirmQuit: true,
		keepInMenuBar: true,
		keepAwake: false,
		keepCache: true,
		productTelemetry: null,
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function capThreadInspectorMap(
	raw: Record<string, ThreadInspectorPref>,
): Record<string, ThreadInspectorPref> {
	const entries = Object.entries(raw);
	if (entries.length <= PREFS_INSPECTOR_THREAD_CAP) return raw;
	return Object.fromEntries(entries.slice(-PREFS_INSPECTOR_THREAD_CAP));
}

function normalizeDevicePrefs(input: unknown): DevicePrefs {
	const defaults = defaultDevicePrefs();
	if (!isPlainRecord(input)) return defaults;

	// invariant(BP05-2.2): loose versioned schema migrates older stored prefs cleanly without dropping valid fields
	const migrated: Record<string, unknown> = { ...input };
	if (migrated.v === undefined || migrated.v === 0) {
		if (typeof migrated.darkMode === "boolean" && migrated.theme === undefined) {
			migrated.theme = migrated.darkMode ? "dark" : "light";
		}
		migrated.v = 1;
	}

	const theme =
		migrated.theme === "light" || migrated.theme === "dark" || migrated.theme === "system"
			? migrated.theme
			: defaults.theme;
	const reduceMotion =
		migrated.reduceMotion === "system" ||
		migrated.reduceMotion === "on" ||
		migrated.reduceMotion === "off"
			? migrated.reduceMotion
			: defaults.reduceMotion;
	const textSize =
		migrated.textSize === 14 ||
		migrated.textSize === 15 ||
		migrated.textSize === 16 ||
		migrated.textSize === 18
			? migrated.textSize
			: defaults.textSize;
	const codeSize =
		migrated.codeSize === 12 || migrated.codeSize === 13 || migrated.codeSize === 14
			? migrated.codeSize
			: defaults.codeSize;
	const conversationWidth =
		migrated.conversationWidth === "focused" ||
		migrated.conversationWidth === "comfortable" ||
		migrated.conversationWidth === "wide"
			? migrated.conversationWidth
			: defaults.conversationWidth;

	const rawSidebar = isPlainRecord(migrated.sidebar) ? migrated.sidebar : {};
	const sidebarWidth =
		typeof rawSidebar.width === "number" &&
		Number.isFinite(rawSidebar.width) &&
		rawSidebar.width >= 208 &&
		rawSidebar.width <= 480
			? rawSidebar.width
			: defaults.sidebar.width;

	const rawInspector = isPlainRecord(migrated.inspector) ? migrated.inspector : {};
	const rawByThread = isPlainRecord(rawInspector.byThread) ? rawInspector.byThread : {};
	const parsedByThread: Record<string, ThreadInspectorPref> = {};
	for (const [threadId, entry] of Object.entries(rawByThread)) {
		if (isPlainRecord(entry) && typeof entry.open === "boolean" && typeof entry.tab === "string") {
			parsedByThread[threadId] = {
				open: entry.open,
				tab: entry.tab,
				...(typeof entry.item === "string" ? { item: entry.item } : {}),
			};
		}
	}

	const rawBottom = isPlainRecord(migrated.bottom) ? migrated.bottom : {};
	const rawNotifications = isPlainRecord(migrated.notifications) ? migrated.notifications : {};
	const rawPerKind = isPlainRecord(rawNotifications.perKind) ? rawNotifications.perKind : {};
	const parsedPerKind: Record<string, NotificationKindPolicy> = {};
	for (const [kind, policy] of Object.entries(rawPerKind)) {
		if (policy === "always" || policy === "background" || policy === "never") {
			parsedPerKind[kind] = policy;
		}
	}

	const rawOnboarding = isPlainRecord(migrated.onboarding) ? migrated.onboarding : {};
	const rawWorkspaces = isPlainRecord(migrated.lastWorkspaceByHost)
		? migrated.lastWorkspaceByHost
		: {};
	const parsedWorkspaces: Record<string, string> = {};
	for (const [hostId, path] of Object.entries(rawWorkspaces)) {
		if (typeof path === "string") parsedWorkspaces[hostId] = path;
	}

	return {
		v: 1,
		theme,
		reduceMotion,
		songEstimates:
			typeof migrated.songEstimates === "boolean" ? migrated.songEstimates : defaults.songEstimates,
		textSize,
		codeSize,
		askBeforeRemoteImages:
			typeof migrated.askBeforeRemoteImages === "boolean"
				? migrated.askBeforeRemoteImages
				: defaults.askBeforeRemoteImages,
		conversationWidth,
		sidebar: {
			open: typeof rawSidebar.open === "boolean" ? rawSidebar.open : defaults.sidebar.open,
			width: sidebarWidth,
			order:
				rawSidebar.order === "activity" || rawSidebar.order === "host"
					? rawSidebar.order
					: defaults.sidebar.order,
			collapsedHosts: Array.isArray(rawSidebar.collapsedHosts)
				? rawSidebar.collapsedHosts.filter((x): x is string => typeof x === "string")
				: defaults.sidebar.collapsedHosts,
			expandedProjects: Array.isArray(rawSidebar.expandedProjects)
				? rawSidebar.expandedProjects.filter((x): x is string => typeof x === "string")
				: defaults.sidebar.expandedProjects,
			showArchived:
				typeof rawSidebar.showArchived === "boolean"
					? rawSidebar.showArchived
					: defaults.sidebar.showArchived,
			workspaceFilter:
				typeof rawSidebar.workspaceFilter === "string" || rawSidebar.workspaceFilter === null
					? rawSidebar.workspaceFilter
					: defaults.sidebar.workspaceFilter,
		},
		inspector: {
			width:
				typeof rawInspector.width === "number" &&
				Number.isFinite(rawInspector.width) &&
				rawInspector.width >= 360
					? rawInspector.width
					: defaults.inspector.width,
			open: typeof rawInspector.open === "boolean" ? rawInspector.open : defaults.inspector.open,
			byThread: capThreadInspectorMap(parsedByThread),
		},
		bottom: {
			open: typeof rawBottom.open === "boolean" ? rawBottom.open : defaults.bottom.open,
			height:
				typeof rawBottom.height === "number" &&
				Number.isFinite(rawBottom.height) &&
				rawBottom.height >= 120
					? rawBottom.height
					: defaults.bottom.height,
		},
		lastRoute: typeof migrated.lastRoute === "string" ? migrated.lastRoute : defaults.lastRoute,
		lastHostId:
			typeof migrated.lastHostId === "string" || migrated.lastHostId === null
				? migrated.lastHostId
				: defaults.lastHostId,
		lastWorkspaceByHost: parsedWorkspaces,
		notifications: {
			enabled:
				typeof rawNotifications.enabled === "boolean"
					? rawNotifications.enabled
					: defaults.notifications.enabled,
			sound:
				typeof rawNotifications.sound === "boolean"
					? rawNotifications.sound
					: defaults.notifications.sound,
			perKind: parsedPerKind,
		},
		onboarding: {
			checklistDismissed:
				typeof rawOnboarding.checklistDismissed === "boolean"
					? rawOnboarding.checklistDismissed
					: defaults.onboarding.checklistDismissed,
			done: Array.isArray(rawOnboarding.done)
				? rawOnboarding.done.filter((x): x is string => typeof x === "string")
				: defaults.onboarding.done,
		},
		hubUrl:
			typeof migrated.hubUrl === "string" || migrated.hubUrl === null
				? migrated.hubUrl
				: defaults.hubUrl,
		followUp:
			migrated.followUp === "steer" || migrated.followUp === "queue"
				? migrated.followUp
				: defaults.followUp,
		confirmQuit:
			typeof migrated.confirmQuit === "boolean" ? migrated.confirmQuit : defaults.confirmQuit,
		keepInMenuBar:
			typeof migrated.keepInMenuBar === "boolean" ? migrated.keepInMenuBar : defaults.keepInMenuBar,
		keepAwake: typeof migrated.keepAwake === "boolean" ? migrated.keepAwake : defaults.keepAwake,
		keepCache: typeof migrated.keepCache === "boolean" ? migrated.keepCache : defaults.keepCache,
		productTelemetry: normalizeProductTelemetry(migrated.productTelemetry),
	};
}

function normalizeProductTelemetry(raw: unknown): ProductTelemetryChoice | null {
	if (!isPlainRecord(raw)) return null;
	return {
		usage: raw.usage === true,
		crashes: raw.crashes === true,
		hosts: Array.isArray(raw.hosts)
			? raw.hosts.filter((x): x is string => typeof x === "string").slice(-256)
			: [],
	};
}

type PathTuple = readonly [string, string?, string?];

interface PendingPathEdit {
	readonly path: PathTuple;
	readonly value: unknown;
	readonly order: number;
}

function applyPathEdits(
	base: DevicePrefs,
	edits: ReadonlyMap<string, PendingPathEdit>,
): DevicePrefs {
	const clone: Record<string, unknown> = {
		...base,
		sidebar: { ...base.sidebar },
		inspector: { ...base.inspector, byThread: { ...base.inspector.byThread } },
		bottom: { ...base.bottom },
		notifications: { ...base.notifications, perKind: { ...base.notifications.perKind } },
		onboarding: { ...base.onboarding },
	};

	const ordered = Array.from(edits.values()).sort((a, b) => a.order - b.order);
	for (const {
		path: [top, mid, leaf],
		value,
	} of ordered) {
		if (mid === undefined) {
			clone[top] = value;
			continue;
		}
		const section = clone[top];
		if (!isPlainRecord(section)) continue;
		if (leaf === undefined) {
			clone[top] = { ...section, [mid]: value };
			continue;
		}
		const nestedMap = section[mid];
		const entries = Object.entries(isPlainRecord(nestedMap) ? nestedMap : {}).filter(
			([k]) => k !== leaf,
		);
		if (value !== undefined) {
			entries.push([leaf, value]);
		}
		clone[top] = { ...section, [mid]: Object.fromEntries(entries) };
	}
	return normalizeDevicePrefs(clone);
}

function extractPatchEdits(
	patch: DevicePrefsPatch,
	nextOrder: () => number,
): Map<string, PendingPathEdit> {
	const edits = new Map<string, PendingPathEdit>();
	const add = (path: PathTuple, value: unknown) => {
		edits.set(JSON.stringify(path), { path, value, order: nextOrder() });
	};
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		if (
			(key === "sidebar" ||
				key === "inspector" ||
				key === "bottom" ||
				key === "notifications" ||
				key === "onboarding") &&
			isPlainRecord(value)
		) {
			for (const [field, fieldVal] of Object.entries(value)) {
				if (key === "notifications" && field === "perKind" && isPlainRecord(fieldVal)) {
					for (const [kind, policy] of Object.entries(fieldVal)) {
						add([key, field, kind], policy);
					}
				} else if (key === "inspector" && field === "byThread" && isPlainRecord(fieldVal)) {
					for (const [threadId, panel] of Object.entries(fieldVal)) {
						add([key, field, threadId], panel);
					}
				} else if (fieldVal !== undefined) {
					add([key, field], fieldVal);
				}
			}
		} else {
			add([key], value);
		}
	}
	return edits;
}

export interface DevicePrefsApi {
	readonly prefs: SubscriptionRef.SubscriptionRef<DevicePrefs>;
	readonly update: (patch: DevicePrefsPatch) => Effect.Effect<DevicePrefs>;
	readonly save: (patch: DevicePrefsPatch) => Effect.Effect<DevicePrefs, PrefsError>;
	readonly flush: () => Effect.Effect<DevicePrefs, PrefsError>;
	readonly refresh: () => Effect.Effect<DevicePrefs, PrefsError>;
	readonly pendingCount: () => Effect.Effect<number>;
}

export class DevicePrefsService extends Context.Service<DevicePrefsService, DevicePrefsApi>()(
	"@hudson/client/DevicePrefsService",
) {}

export function createDevicePrefsService(
	scope: AccountScopeKey,
	persistence: ClientPersistenceService,
): Effect.Effect<DevicePrefsApi, PrefsError, Scope.Scope> {
	return Effect.gen(function* () {
		const readStored = (): Effect.Effect<DevicePrefs, PrefsError> =>
			persistence.getPrefsRaw(scope).pipe(
				Effect.mapError((e) => new PrefsError({ code: "decode_failed", message: e.message })),
				Effect.map((raw) => {
					if (raw === null) return defaultDevicePrefs();
					try {
						return normalizeDevicePrefs(JSON.parse(raw));
					} catch {
						return defaultDevicePrefs();
					}
				}),
			);

		const initial = yield* readStored();
		const prefs = yield* SubscriptionRef.make(initial);
		const pending = new Map<string, PendingPathEdit>();
		const lock = yield* Semaphore.make(1);
		let order = 0;

		const commit = (edits: ReadonlyMap<string, PendingPathEdit>) =>
			Effect.gen(function* () {
				const stored = yield* readStored();
				// invariant(BP05-2.2): rebase pending path edits onto current storage before committing
				const merged = applyPathEdits(stored, edits);
				yield* persistence
					.putPrefsRaw(scope, JSON.stringify(merged))
					.pipe(
						Effect.mapError((e) => new PrefsError({ code: "write_failed", message: e.message })),
					);
				for (const [key, edit] of edits) {
					if (pending.get(key) === edit) pending.delete(key);
				}
				yield* SubscriptionRef.set(prefs, applyPathEdits(merged, pending));
			});

		const writer = yield* makeCoalescer<string, PendingPathEdit, PrefsError>({
			maxKeys: PREFS_COALESCE_MAX_PATHS,
			intervalMs: PREFS_COALESCE_DELAY_MS,
			write: commit,
			onError: () => Effect.void,
		});

		const stage = (patch: DevicePrefsPatch) =>
			Effect.gen(function* () {
				const edits = extractPatchEdits(patch, () => {
					order += 1;
					return order;
				});
				for (const [key, edit] of edits) {
					pending.set(key, edit);
					if (!(yield* writer.set(key, edit).pipe(Effect.orDie))) {
						yield* writer.flush();
						yield* writer.set(key, edit).pipe(Effect.orDie);
					}
				}
				return edits;
			});

		const flush = (): Effect.Effect<DevicePrefs, PrefsError> =>
			lock.withPermits(1)(
				Effect.gen(function* () {
					if (pending.size === 0) {
						const stored = yield* readStored();
						yield* SubscriptionRef.set(prefs, stored);
						return stored;
					}
					yield* writer.flush();
					return yield* SubscriptionRef.get(prefs);
				}),
			);

		const service: DevicePrefsApi = {
			prefs,
			update: (patch) =>
				lock.withPermits(1)(
					Effect.gen(function* () {
						const edits = yield* stage(patch);
						const nextPrefs = applyPathEdits(yield* SubscriptionRef.get(prefs), edits);
						yield* SubscriptionRef.set(prefs, nextPrefs);
						return nextPrefs;
					}).pipe(Effect.catch(() => SubscriptionRef.get(prefs))),
				),
			save: (patch) =>
				lock.withPermits(1)(
					Effect.gen(function* () {
						yield* stage(patch);
						yield* writer.flush();
						return yield* SubscriptionRef.get(prefs);
					}),
				),
			flush,
			refresh: () =>
				lock.withPermits(1)(
					Effect.gen(function* () {
						const rebased = applyPathEdits(yield* readStored(), pending);
						yield* SubscriptionRef.set(prefs, rebased);
						return rebased;
					}),
				),
			pendingCount: () => writer.pendingSize(),
		};
		return service;
	});
}
