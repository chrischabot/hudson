import { notifyLazyChunkReady } from "./viewer.ts";

function createLazySlot<T>(load: () => Promise<T>): () => T | undefined {
	let mod: T | undefined;
	let pending: Promise<unknown> | undefined;
	return () => {
		if (!mod && !pending) {
			pending = load()
				.then((loaded) => {
					mod = loaded;
					notifyLazyChunkReady();
				})
				.catch(() => {
					pending = undefined;
				});
		}
		return mod;
	};
}

let executiveMod: typeof import("./executive.ts") | undefined;
let executivePending: Promise<typeof import("./executive.ts")> | undefined;

export function loadExecutiveScreen(): Promise<typeof import("./executive.ts")> {
	if (executiveMod) return Promise.resolve(executiveMod);
	if (!executivePending) {
		executivePending = import("./executive.ts")
			.then((m) => {
				executiveMod = m;
				notifyLazyChunkReady();
				return m;
			})
			.catch((err) => {
				executivePending = undefined;
				throw err;
			});
	}
	return executivePending;
}

export const getExecutiveMod = () => executiveMod;
export const getDailyMod = createLazySlot(() => import("../daily.ts"));
export const getAnalyticsMod = createLazySlot(() => import("../analytics.ts"));
export const getProjectsMod = createLazySlot(() => import("./projects.ts"));
export const getOnboardingMod = createLazySlot(() => import("./onboarding.ts"));
export const getSimulatorMod = createLazySlot(() => import("../simulator/pane.ts"));
export const getTeamSharingMod = createLazySlot(() => import("../team-sharing/view.ts"));
export const getMemoryInspectorMod = createLazySlot(() => import("../memory-inspector/view.ts"));
export const getPrsMod = createLazySlot(() => import("./prs.ts"));
export const getHostsMod = createLazySlot(() => import("./hosts.ts"));
export const getSettingsMod = createLazySlot(() => import("./settings.ts"));
