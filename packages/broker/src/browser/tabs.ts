import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { type BrokerFault, brokerFault, brokerPreEffectFault } from "../errors.ts";
import type { ActiveProfileLease } from "../profile-vault.ts";
import { makeRecordingOps } from "./recording.ts";
import type {
	BrowserEngineService,
	BrowserEngineState,
	BrowserRouteKind,
	BrowserTabRecord,
} from "./types.ts";
import { extractTabInfoFromSidecarOutput } from "./wire.ts";

function lookupTabByRef(
	tabs: ReadonlyMap<string, BrowserTabRecord>,
	tabRef: number | string,
): BrowserTabRecord | undefined {
	const idStr = String(tabRef);
	return (
		tabs.get(idStr) ??
		Array.from(tabs.values()).find(
			(t) => String(t.numericId) === idStr || (t.chosenId !== undefined && t.chosenId === idStr),
		)
	);
}

function computeDriverKey(route: BrowserRouteKind, threadId: string, profileName?: string): string {
	return route === "profile" && profileName
		? `driver:cdp:profile:${profileName}`
		: route === "isolated"
			? `driver:cdp:isolated:${threadId}`
			: `${route}:${threadId}`;
}

export function makeTabOps(
	state: BrowserEngineState,
	deps: {
		readonly hasConnectedLocalOwnerChrome: () => Effect.Effect<boolean>;
		readonly extensionStatus: BrowserEngineService["extensionStatus"];
	},
) {
	const {
		sidecar,
		liveView,
		profileVault,
		options,
		tabsRef,
		leasesByThreadProfileRef,
		stickyRemoteRef,
	} = state;

	const resolveRoute = (
		threadId: string,
		target: string | undefined,
		profile: string | undefined,
	): Effect.Effect<
		{
			readonly route: BrowserRouteKind;
			readonly profileName?: string;
			readonly remoteMachineId?: string;
		},
		BrokerFault
	> =>
		Effect.gen(function* () {
			if (profile || target?.startsWith("profile:")) {
				const name = profile ?? target?.slice("profile:".length) ?? "";
				return { route: "profile" as const, profileName: name };
			}
			if (target === "isolated") {
				return { route: "isolated" as const };
			}
			const localPaired = yield* deps.hasConnectedLocalOwnerChrome();
			if (target === "owner_chrome" || target === "auto" || target === undefined) {
				if (localPaired) {
					return { route: "owner_chrome" as const };
				}
				if (options?.remoteRouter) {
					const stickyKey = `${threadId}:${target ?? "auto"}`;
					const existingSticky = (yield* Ref.get(stickyRemoteRef)).get(stickyKey);
					const machine =
						existingSticky ??
						(yield* options.remoteRouter.selectOwnerMachine(threadId, target ?? "auto"));
					if (machine) {
						yield* Ref.update(stickyRemoteRef, (map) => {
							const next = new Map(map);
							next.set(stickyKey, machine);
							return next;
						});
						return { route: "remote_owner_chrome" as const, remoteMachineId: machine };
					}
				}
				if (target === "owner_chrome") {
					return yield* Effect.fail(
						brokerPreEffectFault("unavailable", { reason: "owner_chrome_not_connected" }),
					);
				}
			}
			return { route: "isolated" as const };
		});

	const ensureProfileLease = (
		profileName: string,
		threadId: string,
		callId: string,
	): Effect.Effect<ActiveProfileLease, BrokerFault> =>
		Effect.gen(function* () {
			const mapKey = `${threadId}:${profileName}`;
			const existing = (yield* Ref.get(leasesByThreadProfileRef)).get(mapKey);
			if (existing) {
				yield* existing
					.renew()
					.pipe(
						Effect.mapError((err) =>
							brokerFault(
								"conflict",
								{ reason: err.code, profile: err.profile },
								{ message: err.message },
							),
						),
					);
				return existing;
			}
			const lease = yield* profileVault
				.acquire({ profile: profileName, threadId, callId, wait: false })
				.pipe(
					Effect.mapError((err) =>
						brokerPreEffectFault(
							"conflict",
							{ reason: err.code, profile: err.profile },
							err.message,
						),
					),
				);
			yield* Ref.update(leasesByThreadProfileRef, (m) => {
				const next = new Map(m);
				next.set(mapKey, lease);
				return next;
			});
			return lease;
		});

	const requireOwnedTab: BrowserEngineService["requireOwnedTab"] = (threadId, tabRef) =>
		Effect.gen(function* () {
			const tabs = yield* Ref.get(tabsRef);
			if (tabRef !== undefined) {
				const existing = lookupTabByRef(tabs, tabRef);
				if (!existing) {
					return yield* Effect.fail(brokerPreEffectFault("not_found", { tab: String(tabRef) }));
				}
				if (existing.ownerThreadId !== threadId) {
					return yield* Effect.fail(
						brokerPreEffectFault("denied", {
							reason: "tab_owned_by_another_thread",
							tab: existing.tabId,
						}),
					);
				}
				return existing;
			}
			const owned = Array.from(tabs.values()).find((t) => t.ownerThreadId === threadId);
			if (!owned) {
				return yield* Effect.fail(
					brokerPreEffectFault("not_found", { reason: "no_active_tab", threadId }),
				);
			}
			return owned;
		});

	const openNewTabViaSidecar = (opts: {
		readonly threadId: string;
		readonly route: BrowserRouteKind;
		readonly profileName?: string;
		readonly profileDir?: string;
		readonly url?: string;
		readonly id?: string;
		readonly group?: string;
		readonly allowedOrigins?: readonly string[];
		readonly readOnly?: boolean;
		readonly keepVisible?: boolean;
		readonly keepOpen?: boolean;
		readonly browser?: string;
		readonly newWindow?: boolean;
		readonly windowOf?: number | string;
	}): Effect.Effect<BrowserTabRecord, BrokerFault> =>
		Effect.gen(function* () {
			if (opts.id !== undefined) {
				const existingTabs = yield* Ref.get(tabsRef);
				const conflicting = Array.from(existingTabs.values()).find(
					(t) =>
						t.chosenId === opts.id &&
						t.ownerThreadId !== undefined &&
						t.ownerThreadId !== opts.threadId,
				);
				if (conflicting) {
					return yield* Effect.fail(
						brokerPreEffectFault("denied", {
							reason: "tab_owned_by_another_thread",
							tab: conflicting.tabId,
						}),
					);
				}
			}
			if (opts.browser !== undefined && (opts.route === "isolated" || opts.route === "profile")) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ reason: "browser_driver_override_denied" },
						"Caller cannot override managed browser driver on isolated or profile routes",
					),
				);
			}
			const windowOfNumeric =
				opts.windowOf !== undefined
					? (yield* requireOwnedTab(opts.threadId, opts.windowOf)).numericId
					: undefined;
			const driverKey = computeDriverKey(opts.route, opts.threadId, opts.profileName);
			const tabArgs: Record<string, unknown> = {
				action: "new",
				...(opts.url !== undefined ? { url: opts.url } : {}),
				...(opts.id !== undefined ? { id: opts.id } : {}),
				...(opts.group !== undefined ? { group: opts.group } : {}),
				...(opts.allowedOrigins !== undefined ? { allowedOrigins: [...opts.allowedOrigins] } : {}),
				...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
				...(opts.keepVisible !== undefined ? { keepVisible: opts.keepVisible } : {}),
				...(opts.keepOpen !== undefined ? { keepOpen: opts.keepOpen } : {}),
				...(opts.browser !== undefined && opts.route !== "isolated" && opts.route !== "profile"
					? { browser: opts.browser }
					: {}),
				...(opts.newWindow !== undefined ? { newWindow: opts.newWindow } : {}),
				...(windowOfNumeric !== undefined ? { windowOf: windowOfNumeric } : {}),
			};
			const invoked = yield* sidecar.invokeTool({
				tool: "tabs",
				tabId: "",
				docGen: 0,
				args: tabArgs,
				route: opts.route,
				driverKey,
				...(opts.profileDir !== undefined ? { profileDir: opts.profileDir } : {}),
			});
			if (invoked.isError) {
				return yield* Effect.fail(
					brokerFault(
						"unavailable",
						{ reason: "tabs_new_failed" },
						{ message: invoked.text ?? "Browser sidecar failed to open a new tab" },
					),
				);
			}
			const info = extractTabInfoFromSidecarOutput(invoked.output);
			if (!info) {
				return yield* Effect.fail(
					brokerFault(
						"unavailable",
						{ reason: "sidecar_invalid_tab_id" },
						{ message: "Browser sidecar did not return a numeric tab id" },
					),
				);
			}
			const tabId = String(info.numericId);
			const currentTabs = yield* Ref.get(tabsRef);
			const existing = currentTabs.get(tabId);
			if (
				existing &&
				existing.ownerThreadId !== undefined &&
				existing.ownerThreadId !== opts.threadId
			) {
				return yield* Effect.fail(
					brokerPreEffectFault("denied", {
						reason: "tab_owned_by_another_thread",
						tab: existing.tabId,
					}),
				);
			}
			const now = yield* Clock.currentTimeMillis;
			const chosenId = info.chosenId ?? opts.id;
			const url = info.url ?? invoked.url ?? opts.url ?? "about:blank";
			const title = info.title ?? invoked.title ?? (url === "about:blank" ? "New Tab" : url);
			const record: BrowserTabRecord = {
				tabId,
				numericId: info.numericId,
				...(chosenId !== undefined ? { chosenId } : {}),
				driverKey,
				route: opts.route,
				...(opts.profileName !== undefined ? { profileName: opts.profileName } : {}),
				...(opts.profileDir !== undefined ? { profileDir: opts.profileDir } : {}),
				url,
				title,
				docGen: existing?.docGen ?? 1,
				ownership: opts.route === "owner_chrome" ? "borrowed" : "owned",
				ownerThreadId: opts.threadId,
				userControl: existing?.userControl ?? false,
				startedAt: existing?.startedAt ?? now,
			};
			yield* Ref.update(tabsRef, (m) => {
				const next = new Map(m);
				next.set(tabId, record);
				return next;
			});
			return record;
		});

	const ensureTab = (opts: {
		readonly threadId: string;
		readonly tabRef?: number | string;
		readonly route: BrowserRouteKind;
		readonly profileName?: string;
		readonly profileDir?: string;
		readonly url?: string;
	}): Effect.Effect<BrowserTabRecord, BrokerFault> =>
		Effect.gen(function* () {
			const tabs = yield* Ref.get(tabsRef);
			if (opts.tabRef !== undefined) {
				const existing = lookupTabByRef(tabs, opts.tabRef);
				// invariant(03-host-broker §164): never auto-register an unknown caller-supplied tab ID
				if (!existing) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"not_found",
							{ reason: "tab_not_owned_or_unknown", tab: String(opts.tabRef) },
							`Browser tab '${String(opts.tabRef)}' does not exist or is not owned by this thread`,
						),
					);
				}
				// invariant(03-host-broker §164): strictly isolate browser tabs to their owning thread
				if (existing.ownerThreadId !== undefined && existing.ownerThreadId !== opts.threadId) {
					return yield* Effect.fail(
						brokerPreEffectFault("denied", {
							reason: "tab_owned_by_another_thread",
							tab: existing.tabId,
						}),
					);
				}
				if (existing.ownerThreadId === undefined) {
					if (opts.route !== "owner_chrome") {
						return yield* Effect.fail(
							brokerPreEffectFault("denied", {
								reason: "tab_not_owned_by_thread",
								tab: existing.tabId,
							}),
						);
					}
					const claimed: BrowserTabRecord = { ...existing, ownerThreadId: opts.threadId };
					yield* Ref.update(tabsRef, (m) => {
						const next = new Map(m);
						next.set(claimed.tabId, claimed);
						return next;
					});
					return claimed;
				}
				return existing;
			}
			const expectedDriverKey = computeDriverKey(opts.route, opts.threadId, opts.profileName);
			const existingForThread = Array.from(tabs.values()).find(
				(t) =>
					t.ownerThreadId === opts.threadId &&
					t.route === opts.route &&
					t.driverKey === expectedDriverKey,
			);
			if (existingForThread) return existingForThread;

			return yield* openNewTabViaSidecar({
				threadId: opts.threadId,
				route: opts.route,
				...(opts.profileName !== undefined ? { profileName: opts.profileName } : {}),
				...(opts.profileDir !== undefined ? { profileDir: opts.profileDir } : {}),
				...(opts.url !== undefined ? { url: opts.url } : {}),
			});
		});

	const closeTabs = (tabs: readonly BrowserTabRecord[]) =>
		Effect.gen(function* () {
			const first = tabs[0];
			if (!first)
				return yield* Effect.fail(brokerPreEffectFault("invalid", { reason: "missing_tab" }));
			if (tabs.some((tab) => tab.driverKey !== first.driverKey || tab.userControl))
				return yield* Effect.fail(
					brokerPreEffectFault("conflict", { reason: "tabs_on_different_drivers_or_in_use" }),
				);
			const closed = yield* sidecar.invokeTool({
				tool: "tabs",
				tabId: "",
				docGen: 0,
				args: { action: "close", tabs: tabs.map((t) => t.numericId) },
				route: first.route,
				driverKey: first.driverKey,
				...(first.profileDir !== undefined ? { profileDir: first.profileDir } : {}),
			});
			if (closed.isError)
				return yield* Effect.fail(
					brokerFault(
						"unavailable",
						{ reason: "browser_close_failed" },
						{ message: "The browser did not close the requested tabs." },
					),
				);
		});

	const tabs: BrowserEngineService["tabs"] = (params) =>
		Effect.gen(function* () {
			const action = params.action ?? "list";
			if (action === "new") {
				const routeInfo = yield* resolveRoute(params.threadId, params.target, params.profile);
				const lease =
					routeInfo.route === "profile" && routeInfo.profileName
						? yield* ensureProfileLease(routeInfo.profileName, params.threadId, params.callId)
						: undefined;
				const tab = yield* openNewTabViaSidecar({
					threadId: params.threadId,
					route: routeInfo.route,
					...(routeInfo.profileName !== undefined ? { profileName: routeInfo.profileName } : {}),
					...(lease !== undefined ? { profileDir: lease.workingDir } : {}),
					...(params.url !== undefined ? { url: params.url } : {}),
					...(params.id !== undefined ? { id: params.id } : {}),
					...(params.group !== undefined ? { group: params.group } : {}),
					...(params.allowedOrigins !== undefined ? { allowedOrigins: params.allowedOrigins } : {}),
					...(params.readOnly !== undefined ? { readOnly: params.readOnly } : {}),
					...(params.keepVisible !== undefined ? { keepVisible: params.keepVisible } : {}),
					...(params.keepOpen !== undefined ? { keepOpen: params.keepOpen } : {}),
					...(params.browser !== undefined ? { browser: params.browser } : {}),
					...(params.newWindow !== undefined ? { newWindow: params.newWindow } : {}),
					...(params.windowOf !== undefined ? { windowOf: params.windowOf } : {}),
				});
				return {
					result: {
						state: "completed",
						content: [{ type: "text", text: JSON.stringify(tab) }],
						structured: {
							tab: tab.tabId,
							numericTab: tab.numericId,
							url: tab.url,
							docGen: tab.docGen,
							...(tab.chosenId !== undefined ? { id: tab.chosenId } : {}),
						},
						isError: false,
						untrusted: true,
					},
				};
			}
			if (action === "close") {
				const toClose =
					params.tab !== undefined ? [String(params.tab)] : (params.tabs ?? []).map(String);
				const tabsMap = yield* Ref.get(tabsRef);
				const ownedTabs: BrowserTabRecord[] = [];
				for (const id of toClose) {
					const target = lookupTabByRef(tabsMap, id);
					if (!target) {
						return yield* Effect.fail(brokerPreEffectFault("not_found", { tab: id }));
					}
					if (target.ownerThreadId !== params.threadId) {
						return yield* Effect.fail(
							brokerPreEffectFault("denied", {
								reason: "tab_owned_by_another_thread",
								tab: target.tabId,
							}),
						);
					}
					ownedTabs.push(target);
				}
				yield* closeTabs(ownedTabs);
				const ownedIds = ownedTabs.map((t) => t.tabId);
				const now = yield* Clock.currentTimeMillis;
				for (const id of ownedIds) {
					yield* Ref.update(tabsRef, (m) => {
						const next = new Map(m);
						next.delete(id);
						return next;
					});
					yield* liveView.publishControl({
						seq: now,
						tabId: id,
						kind: "tab_closed",
						timestampMs: now,
					});
				}
				return {
					result: {
						state: "completed",
						content: [{ type: "text", text: JSON.stringify({ closed: ownedIds }) }],
						structured: { closed: ownedIds },
						isError: false,
						untrusted: true,
					},
				};
			}
			const all = Array.from((yield* Ref.get(tabsRef)).values()).filter(
				(t) => t.ownerThreadId === params.threadId,
			);
			return {
				result: {
					state: "completed",
					content: [{ type: "text", text: JSON.stringify({ tabs: all }) }],
					structured: {
						tabs: all.map((t) => ({
							tab: t.tabId,
							url: t.url,
							title: t.title,
							docGen: t.docGen,
							ownership: t.ownership,
						})),
					},
					isError: false,
					untrusted: true,
				},
			};
		});

	const status: BrowserEngineService["status"] = (params) =>
		Effect.gen(function* () {
			const ext = yield* deps.extensionStatus();
			const leases = (yield* profileVault.activeLeases()).filter(
				(l) => l.ownerThread === params.threadId,
			);
			const threadTabs = Array.from((yield* Ref.get(tabsRef)).values()).filter(
				(t) => t.ownerThreadId === params.threadId,
			);
			const ver = yield* Effect.result(sidecar.version());
			return {
				result: {
					connected: ext.connected || ver._tag === "Success",
					pairingState: ext.connected ? "paired" : "unpaired",
					nextStep: ext.connected ? null : "Pair browser extension",
					tabs: threadTabs.map((t) => ({
						tab: t.tabId,
						url: t.url,
						title: t.title,
						route: t.route,
						ownership: t.ownership,
						docGen: t.docGen,
					})),
					extension: { connected: ext.connected, peers: ext.peerCount },
					leases: leases.map((l) => ({
						profile: l.profile,
						threadId: l.ownerThread,
						revision: l.revision,
						expiresAt: l.expiresAt,
					})),
				},
			};
		});

	const { handoff, demonstrate } = makeRecordingOps(state, requireOwnedTab);

	const sessions: BrowserEngineService["sessions"] = (threadId) =>
		Ref.get(tabsRef).pipe(
			Effect.map((m) => ({
				result: {
					sessions: Array.from(m.values())
						.filter((t) => t.ownerThreadId === threadId)
						.map((t) => ({
							session: t.tabId,
							profile: t.driverKey,
							url: t.url,
							startedAt: t.startedAt,
						})),
				},
			})),
		);

	const closeSession: BrowserEngineService["closeSession"] = (threadId, session) =>
		Effect.gen(function* () {
			const tab = lookupTabByRef(yield* Ref.get(tabsRef), session);
			if (tab && tab.ownerThreadId !== threadId) {
				return yield* Effect.fail(
					brokerPreEffectFault("denied", {
						reason: "tab_owned_by_another_thread",
						tab: tab.tabId,
					}),
				);
			}
			const keyToDelete = tab?.tabId ?? session;
			if (tab) yield* closeTabs([tab]);
			yield* Ref.update(tabsRef, (m) => {
				const next = new Map(m);
				next.delete(keyToDelete);
				return next;
			});
			if (tab) {
				const remainingForDriver = Array.from((yield* Ref.get(tabsRef)).values()).some(
					(t) => t.driverKey === tab.driverKey,
				);
				if (tab.profileName) {
					const key = `${threadId}:${tab.profileName}`;
					const lease = (yield* Ref.get(leasesByThreadProfileRef)).get(key);
					if (lease) {
						yield* lease
							.release({
								closeDriver: () =>
									!remainingForDriver && sidecar.disconnectDriver
										? sidecar.disconnectDriver(tab.driverKey)
										: Effect.void,
							})
							.pipe(Effect.ignore);
						yield* Ref.update(leasesByThreadProfileRef, (m) => {
							const next = new Map(m);
							next.delete(key);
							return next;
						});
					}
				} else if (!remainingForDriver && tab.route === "isolated" && sidecar.disconnectDriver) {
					yield* sidecar.disconnectDriver(tab.driverKey).pipe(Effect.ignore);
				}
			}
		});

	const getTab: BrowserEngineService["getTab"] = (tabId) =>
		Ref.get(tabsRef).pipe(Effect.map((m) => m.get(tabId)));

	const readCheckoutTab: BrowserEngineService["readCheckoutTab"] = (threadId, tabRef) =>
		Ref.get(tabsRef).pipe(
			Effect.map((m) => {
				if (tabRef !== undefined) {
					const byId = lookupTabByRef(m, tabRef);
					if (byId && byId.ownerThreadId === threadId) return byId;
					return undefined;
				}
				return Array.from(m.values()).find((t) => t.ownerThreadId === threadId);
			}),
		);

	const invokeSidecarRaw: BrowserEngineService["invokeSidecarRaw"] = (tool, tabId, args) =>
		Effect.gen(function* () {
			const tab = (yield* Ref.get(tabsRef)).get(tabId);
			const invoked = yield* sidecar.invokeTool({
				tool,
				tabId,
				docGen: tab?.docGen ?? 1,
				args,
				route: tab?.route ?? "isolated",
				...(tab?.driverKey !== undefined ? { driverKey: tab.driverKey } : {}),
				...(tab?.profileDir !== undefined ? { profileDir: tab.profileDir } : {}),
			});
			return invoked.body !== undefined
				? { output: invoked.output, body: invoked.body }
				: { output: invoked.output };
		});

	const privateFillTab: BrowserEngineService["privateFillTab"] = (req) => sidecar.privateFill(req);

	return {
		resolveRoute,
		ensureProfileLease,
		requireOwnedTab,
		openNewTabViaSidecar,
		ensureTab,
		tabs,
		status,
		handoff,
		demonstrate,
		sessions,
		closeSession,
		getTab,
		readCheckoutTab,
		invokeSidecarRaw,
		privateFillTab,
	};
}
