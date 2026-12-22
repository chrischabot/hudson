import {
	createAppTranslator,
	normalizeLocale,
	SUPPORTED_LOCALES,
	type SupportedLocale,
} from "@hudson/app/i18n";
import {
	createHudsonAppController,
	type HudsonAppController,
	type MountedHudsonApp,
	mountHudsonApp,
	renderHudsonAppSsr,
} from "@hudson/app/shell";
import type { MountedSortiePalette, SortieMode } from "@hudson/app/sortie/index";
import * as Effect from "effect/Effect";
import { createFleetSimulator, type FleetSimStats } from "./fleet-sim.ts";
import { type AuditedRpcRecord, createRpcAuditor, type RpcAuditor } from "./rpc-auditor.ts";
import {
	buildLabSceneWorkspace,
	getLabScene,
	LAB_SCENES,
	type LabScenePreset,
	viewportFactsForPreset,
} from "./scenes.ts";

export interface HudsonLabWindowApi {
	readonly sceneId: string;
	readonly sceneCount: number;
	readonly locale: SupportedLocale;
	readonly unanswered: readonly AuditedRpcRecord[];
	readonly calls: readonly AuditedRpcRecord[];
	readonly fleetStats: FleetSimStats;
	readonly sortieLoaded: boolean;
	readonly setScene: (sceneId: string) => Promise<void>;
	readonly stepFleet: () => FleetSimStats;
	readonly holdRpc: (method: string) => void;
	readonly releaseRpc: (method: string) => number;
	readonly openSortie: (mode?: SortieMode) => Promise<void>;
	readonly closeSortie: () => Promise<void>;
	readonly setLocale: (locale: SupportedLocale) => void;
}

interface MountedWorkbenchLab {
	readonly scene: LabScenePreset;
	readonly auditor: RpcAuditor;
	readonly controller: HudsonAppController;
	readonly mountApp: MountedHudsonApp;
	readonly labApi: HudsonLabWindowApi;
	readonly dispose: () => Promise<void>;
}

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

export async function renderLabSsr(options: {
	readonly sceneId?: string;
	readonly showHud?: boolean;
}): Promise<{
	readonly scene: LabScenePreset;
	readonly html: string;
	readonly failures: readonly unknown[];
}> {
	const scene = getLabScene(options.sceneId ?? "today-desktop-dark");
	const workspace = buildLabSceneWorkspace(scene);
	const appSsr = await Effect.runPromise(
		renderHudsonAppSsr({
			initialHref: scene.href,
			theme: scene.theme,
			viewportFacts: viewportFactsForPreset(scene.viewport),
			workspace,
		}),
	);
	const tr = createAppTranslator(scene.locale);
	const hudHtml =
		options.showHud === false
			? ""
			: `<header data-slot="workbench-lab-hud"><strong>Hudson UI Lab</strong><span>${escapeHtml(scene.id)}</span><span>${LAB_SCENES.length} scenes</span><span>${escapeHtml(tr.locale)}</span></header>`;
	const html = [
		`<div data-slot="workbench-lab" data-scene-id="${escapeHtml(scene.id)}" data-locale="${escapeHtml(tr.locale)}" dir="${scene.rtl ? "rtl" : "ltr"}">`,
		hudHtml,
		`<div data-slot="lab-app-mount">${appSsr.html}</div>`,
		'<div data-slot="lab-sortie-host"></div>',
		"</div>",
	].join("");
	return { scene, html, failures: appSsr.failures };
}

async function mountWorkbenchLab(
	container: HTMLElement,
	options?: {
		readonly initialSceneId?: string;
		readonly showHud?: boolean;
		readonly targetWindow?: Window;
		readonly onSceneChange?: (sceneId: string) => void;
	},
): Promise<MountedWorkbenchLab> {
	const doc = container.ownerDocument;
	const win =
		options?.targetWindow ??
		doc.defaultView ??
		(typeof globalThis.window !== "undefined" ? globalThis.window : undefined);

	let currentScene = getLabScene(options?.initialSceneId ?? "today-desktop-dark");
	let currentLocale: SupportedLocale = currentScene.locale;
	const showHud = options?.showHud !== false;

	const auditor = createRpcAuditor();
	const fleetSim = createFleetSimulator({ threadCount: 120, seed: 42 });
	let fleetStats = fleetSim.snapshot().stats;

	container.replaceChildren();
	const wrapper = doc.createElement("div");
	wrapper.setAttribute("data-slot", "workbench-lab");
	wrapper.setAttribute("data-scene-id", currentScene.id);
	wrapper.setAttribute("data-locale", currentLocale);
	wrapper.setAttribute("dir", currentScene.rtl ? "rtl" : "ltr");
	wrapper.style.display = "grid";
	wrapper.style.gridTemplateRows = showHud ? "auto minmax(0, 1fr)" : "minmax(0, 1fr)";
	wrapper.style.height = "100vh";
	wrapper.style.width = "100%";

	const appMountEl = doc.createElement("div");
	appMountEl.setAttribute("data-slot", "lab-app-mount");
	appMountEl.style.minHeight = "0";
	appMountEl.style.overflow = "hidden";

	const sortieHostEl = doc.createElement("div");
	sortieHostEl.setAttribute("data-slot", "lab-sortie-host");

	let mountedSortie: MountedSortiePalette | null = null;
	let currentController: HudsonAppController;
	let currentAppMount: MountedHudsonApp;

	const hudMetricsEl = doc.createElement("span");
	hudMetricsEl.setAttribute("data-slot", "lab-hud-metrics");
	const sceneSelect = doc.createElement("select");
	sceneSelect.setAttribute("aria-label", "Lab scene");
	sceneSelect.setAttribute("data-slot", "lab-scene-select");
	const localeSelect = doc.createElement("select");
	localeSelect.setAttribute("aria-label", "Lab locale");
	localeSelect.setAttribute("data-slot", "lab-locale-select");

	const updateHud = () => {
		const tr = createAppTranslator(currentLocale);
		hudMetricsEl.textContent = `${LAB_SCENES.length} scenes · ${tr.t("unansweredRpcLabel", { count: auditor.getUnanswered().length })} · ${fleetStats.threadCount} threads`;
		wrapper.setAttribute("data-scene-id", currentScene.id);
		wrapper.setAttribute("data-locale", currentLocale);
		wrapper.setAttribute("dir", currentScene.rtl ? "rtl" : "ltr");
		doc.documentElement.setAttribute("data-theme", currentScene.theme);
		doc.documentElement.setAttribute("lang", currentLocale);
		sceneSelect.value = currentScene.id;
		localeSelect.value = currentLocale;
	};

	const mountSceneIntoApp = async (scene: LabScenePreset) => {
		const workspace = buildLabSceneWorkspace(scene);
		const controller = await Effect.runPromise(
			createHudsonAppController({
				initialHref: scene.href,
				ssrMode: false,
				syncBrowserHistory: false,
				rootDocument: doc,
				viewportFacts: viewportFactsForPreset(scene.viewport),
				theme: scene.theme,
				workspace,
				hostQueryCall: auditor.hostQueryCall,
			}),
		);
		const appMount = await Effect.runPromise(
			mountHudsonApp(appMountEl, {
				controller,
				rootDocument: doc,
				initialHref: scene.href,
				theme: scene.theme,
				viewportFacts: viewportFactsForPreset(scene.viewport),
				workspace,
				hostQueryCall: auditor.hostQueryCall,
			}),
		);
		return { controller, appMount };
	};

	const openSortie = async (mode: SortieMode = "full") => {
		if (mountedSortie) {
			await Effect.runPromise(mountedSortie.dispose());
			mountedSortie = null;
		}
		const mod = await import("@hudson/app/sortie/index");
		mountedSortie = await Effect.runPromise(
			mod.mountSortiePalette(sortieHostEl, {
				mode,
				locale: currentLocale,
				staticRender: !showHud,
				onClose: () => {
					void closeSortie();
				},
			}),
		);
	};

	const closeSortie = async () => {
		if (!mountedSortie) return;
		const prev = mountedSortie;
		mountedSortie = null;
		await Effect.runPromise(prev.dispose());
		sortieHostEl.replaceChildren();
	};

	const setScene = async (sceneId: string) => {
		const next = getLabScene(sceneId);
		currentScene = next;
		currentLocale = next.locale;
		await closeSortie();
		await Effect.runPromise(currentAppMount.dispose());
		appMountEl.replaceChildren();
		const mounted = await mountSceneIntoApp(next);
		currentController = mounted.controller;
		currentAppMount = mounted.appMount;
		options?.onSceneChange?.(next.id);
		if (next.openSortie) {
			await openSortie("full");
		}
		updateHud();
	};

	if (showHud) {
		const hud = doc.createElement("header");
		hud.setAttribute("data-slot", "workbench-lab-hud");
		hud.style.display = "flex";
		hud.style.alignItems = "center";
		hud.style.gap = "8px";
		hud.style.padding = "6px 12px";
		hud.style.borderBottom = "1px solid var(--border, #3d3d3d)";
		hud.style.background = "var(--sidebar, #262626)";
		hud.style.color = "var(--foreground, #eeeeee)";
		hud.style.fontSize = "12px";

		const titleEl = doc.createElement("strong");
		titleEl.textContent = "Hudson UI Lab";

		for (const s of LAB_SCENES) {
			const opt = doc.createElement("option");
			opt.value = s.id;
			opt.textContent = `[${s.category}] ${s.title}`;
			sceneSelect.append(opt);
		}
		sceneSelect.addEventListener("change", () => {
			void setScene(sceneSelect.value);
		});

		for (const loc of SUPPORTED_LOCALES) {
			const opt = doc.createElement("option");
			opt.value = loc;
			opt.textContent = loc;
			localeSelect.append(opt);
		}
		localeSelect.addEventListener("change", () => {
			currentLocale = normalizeLocale(localeSelect.value);
			updateHud();
		});

		const fleetBtn = doc.createElement("button");
		fleetBtn.type = "button";
		fleetBtn.setAttribute("data-slot", "lab-fleet-step");
		fleetBtn.textContent = "Step Fleet (120)";
		fleetBtn.addEventListener("click", () => {
			fleetStats = fleetSim.step();
			const snap = fleetSim.snapshot();
			currentController.updateWorkspace((prev) => ({
				...prev,
				nowMs: snap.nowMs,
				directory: snap.directory,
				reachByHost: snap.reachByHost,
			}));
			updateHud();
		});

		const sortieBtn = doc.createElement("button");
		sortieBtn.type = "button";
		sortieBtn.setAttribute("data-slot", "lab-open-sortie");
		sortieBtn.textContent = "Sortie";
		sortieBtn.addEventListener("click", () => {
			if (mountedSortie) void closeSortie();
			else void openSortie("full");
		});

		hud.append(titleEl, sceneSelect, localeSelect, fleetBtn, sortieBtn, hudMetricsEl);
		wrapper.append(hud);
	}

	wrapper.append(appMountEl, sortieHostEl);
	container.append(wrapper);

	const initialMounted = await mountSceneIntoApp(currentScene);
	currentController = initialMounted.controller;
	currentAppMount = initialMounted.appMount;
	if (currentScene.openSortie) {
		await openSortie("full");
	}
	updateHud();

	const labApi: HudsonLabWindowApi = {
		get sceneId() {
			return currentScene.id;
		},
		get sceneCount() {
			return LAB_SCENES.length;
		},
		get locale() {
			return currentLocale;
		},
		get unanswered() {
			return auditor.getUnanswered();
		},
		get calls() {
			return auditor.getRecords();
		},
		get fleetStats() {
			return fleetStats;
		},
		get sortieLoaded() {
			return mountedSortie !== null;
		},
		setScene,
		stepFleet: () => {
			fleetStats = fleetSim.step();
			updateHud();
			return fleetStats;
		},
		holdRpc: (method) => auditor.holdMethod(method),
		releaseRpc: (method) => auditor.releaseMethod(method),
		openSortie,
		closeSortie,
		setLocale: (loc) => {
			currentLocale = normalizeLocale(loc);
			updateHud();
		},
	};

	if (win) {
		Object.assign(win, { __hudsonLab: labApi });
	}

	return {
		get scene() {
			return currentScene;
		},
		auditor,
		get controller() {
			return currentController;
		},
		get mountApp() {
			return currentAppMount;
		},
		labApi,
		dispose: async () => {
			await closeSortie();
			await Effect.runPromise(currentAppMount.dispose());
			if (win) {
				Reflect.deleteProperty(win, "__hudsonLab");
			}
		},
	};
}

async function bootLabBrowser(): Promise<void> {
	const container = document.getElementById("lab-root");
	if (container === null) return;
	const params = new URLSearchParams(window.location.search);
	const pathScene = window.location.pathname.replace(/^\/lab\/?/u, "").split("/")[0] ?? "";
	const initialSceneId = pathScene || params.get("scene") || "today-desktop-dark";
	const showHud = params.get("hud") !== "0";
	const mounted = await mountWorkbenchLab(container, {
		initialSceneId,
		showHud,
		targetWindow: window,
		onSceneChange: (sceneId) => {
			const next = `/lab/${encodeURIComponent(sceneId)}${window.location.search}`;
			if (`${window.location.pathname}${window.location.search}` !== next) {
				window.history.pushState(null, "", next);
			}
		},
	});
	container.dataset.hydrated = "true";
	window.addEventListener("beforeunload", () => {
		void mounted.dispose();
	});
}

if (typeof document !== "undefined" && document.getElementById("lab-root") !== null) {
	void bootLabBrowser();
}
