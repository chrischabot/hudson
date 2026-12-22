import {
	PR_FRESHNESS_GUARD_MS,
	type PrCheckLogLine,
	type PrCheckLogParams,
	type PrCheckLogResult,
	type PrDashboardItem,
	type PrDashboardParams,
	type PrDashboardResult,
	type PrMergeMethod,
	type PrMergeParams,
	type PrMergeResult,
} from "@hudson/protocol/ssp/pr-dashboard";

interface PrWorkbenchState {
	readonly dashboard: PrDashboardResult | null;
	readonly selectedPrUrl: string | null;
	readonly activeCheckName: string | null;
	readonly checkLog: PrCheckLogResult | null;
	readonly logQuery: string;
	readonly mergeMethod: PrMergeMethod;
	readonly merging: boolean;
	readonly mergeResult: PrMergeResult | null;
	readonly error: string | null;
	readonly nowMs: number;
}

export interface PrWorkbenchTransport {
	readonly fetchDashboard: (params: PrDashboardParams) => Promise<PrDashboardResult>;
	readonly fetchCheckLog: (params: PrCheckLogParams) => Promise<PrCheckLogResult | null>;
	readonly mergePr: (params: PrMergeParams) => Promise<PrMergeResult>;
}

export interface PrWorkbenchController {
	readonly getState: () => PrWorkbenchState;
	readonly getSelectedPr: () => PrDashboardItem | null;
	readonly getFilteredLogLines: () => readonly PrCheckLogLine[];
	readonly refresh: (params?: PrDashboardParams) => Promise<PrDashboardResult | null>;
	readonly selectPr: (prUrl: string | null) => void;
	readonly openCheckLog: (
		prUrl: string,
		checkName: string,
		query?: string,
	) => Promise<PrCheckLogResult | null>;
	readonly setLogQuery: (query: string) => readonly PrCheckLogLine[];
	readonly setMergeMethod: (method: PrMergeMethod) => void;
	readonly mergeSelected: (nowMsOverride?: number) => Promise<PrMergeResult | null>;
}

function createPrWorkbenchState(nowMs = 0): PrWorkbenchState {
	return {
		dashboard: null,
		selectedPrUrl: null,
		activeCheckName: null,
		checkLog: null,
		logQuery: "",
		mergeMethod: "squash",
		merging: false,
		mergeResult: null,
		error: null,
		nowMs,
	};
}

export function isPrChecksFresh(checkedAtMs: number, nowMs: number): boolean {
	if (nowMs < checkedAtMs) return true;
	return nowMs - checkedAtMs <= PR_FRESHNESS_GUARD_MS;
}

export function filterCheckLogLines(
	lines: readonly PrCheckLogLine[],
	query: string,
): readonly PrCheckLogLine[] {
	const needle = query.trim().toLowerCase();
	if (needle.length === 0) return lines;
	return lines
		.filter((line) => line.text.toLowerCase().includes(needle))
		.map((line) => ({ ...line, matched: true }));
}

export function createPrWorkbenchController(
	transport: PrWorkbenchTransport,
	options: {
		readonly nowMs?: () => number;
		readonly onStateChange?: (state: PrWorkbenchState) => void;
	} = {},
): PrWorkbenchController {
	const clock = options.nowMs ?? (() => Date.now());
	let state = createPrWorkbenchState(clock());

	const update = (next: PrWorkbenchState) => {
		state = next;
		options.onStateChange?.(state);
	};

	const getSelectedPr = (): PrDashboardItem | null => {
		if (!state.dashboard || !state.selectedPrUrl) return null;
		return state.dashboard.prs.find((entry) => entry.prUrl === state.selectedPrUrl) ?? null;
	};

	return {
		getState: () => state,
		getSelectedPr,
		getFilteredLogLines: () =>
			state.checkLog ? filterCheckLogLines(state.checkLog.lines, state.logQuery) : [],
		refresh: async (params = {}) => {
			try {
				const dashboard = await transport.fetchDashboard(params);
				update({
					...state,
					dashboard,
					nowMs: clock(),
					error: null,
				});
				return dashboard;
			} catch (err) {
				update({
					...state,
					nowMs: clock(),
					error: err instanceof Error ? err.message : "Failed to load PR dashboard",
				});
				return null;
			}
		},
		selectPr: (prUrl) => {
			update({
				...state,
				selectedPrUrl: prUrl,
				activeCheckName: null,
				checkLog: null,
				logQuery: "",
				mergeResult: null,
				error: null,
			});
		},
		openCheckLog: async (prUrl, checkName, query) => {
			try {
				const checkLog = await transport.fetchCheckLog({
					prUrl,
					checkName,
					...(query !== undefined ? { query } : {}),
				});
				update({
					...state,
					selectedPrUrl: prUrl,
					activeCheckName: checkName,
					checkLog,
					logQuery: query ?? "",
					nowMs: clock(),
					error: checkLog === null ? "Check log unavailable" : null,
				});
				return checkLog;
			} catch (err) {
				update({
					...state,
					nowMs: clock(),
					error: err instanceof Error ? err.message : "Failed to load check log",
				});
				return null;
			}
		},
		setLogQuery: (query) => {
			update({ ...state, logQuery: query });
			return state.checkLog ? filterCheckLogLines(state.checkLog.lines, query) : [];
		},
		setMergeMethod: (method) => {
			update({ ...state, mergeMethod: method });
		},
		mergeSelected: async (nowMsOverride) => {
			const pr = getSelectedPr();
			if (!pr) return null;
			const nowMs = nowMsOverride ?? clock();
			if (!isPrChecksFresh(pr.checkedAtMs, nowMs)) {
				const staleResult: PrMergeResult = {
					prUrl: pr.prUrl,
					status: "stale_checks",
					method: state.mergeMethod,
					message: "Check results are older than 10 minutes; refresh before merging.",
					checkedAtMs: pr.checkedAtMs,
				};
				update({ ...state, nowMs, mergeResult: staleResult });
				return staleResult;
			}
			update({ ...state, nowMs, merging: true, error: null });
			try {
				const mergeResult = await transport.mergePr({
					prUrl: pr.prUrl,
					method: state.mergeMethod,
					headRefOid: pr.headRefOid,
					lastCheckedAtMs: pr.checkedAtMs,
				});
				update({ ...state, merging: false, mergeResult, nowMs: clock() });
				if (mergeResult.status === "merged") {
					const dashboard = await transport.fetchDashboard({});
					update({ ...state, dashboard, selectedPrUrl: null, nowMs: clock() });
				}
				return mergeResult;
			} catch (err) {
				update({
					...state,
					merging: false,
					nowMs: clock(),
					error: err instanceof Error ? err.message : "PR merge failed",
				});
				return null;
			}
		},
	};
}
