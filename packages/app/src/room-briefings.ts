import type { OwnerRoomStorage } from "@hudson/client";
import { briefingReports } from "./briefing-reports.ts";
import type { RegisterRoomAction } from "./room-inspections.ts";
import type { AppWorkspaceData } from "./workspace-views.ts";

const READ_LIMIT = 300;

export function followRoomBriefings(input: {
	readonly fetchRoom: (path: string, init: RequestInit) => Promise<Response>;
	readonly storage: OwnerRoomStorage;
	readonly scopeKey: string;
	readonly signal: AbortSignal;
	readonly update: (updater: (prev: AppWorkspaceData) => AppWorkspaceData) => void;
	readonly serial: (task: () => Promise<void>, onError: () => void) => () => Promise<void>;
	readonly registerAction: RegisterRoomAction;
}) {
	const { fetchRoom, storage, signal, update } = input;
	const readKey = `hudson:read-briefings:${input.scopeKey}`;
	const stored = (): string[] => {
		try {
			const parsed: unknown = JSON.parse(storage.get(readKey) ?? "[]");
			return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
		} catch {
			return [];
		}
	};
	const markRead = (pick: (prev: AppWorkspaceData) => readonly string[]) =>
		update((prev) => {
			const readBriefings = [...new Set([...stored(), ...pick(prev)])].slice(-READ_LIMIT);
			storage.set(readKey, JSON.stringify(readBriefings));
			return { ...prev, project: { ...prev.project, readBriefings } };
		});
	input.registerAction("briefing-read", ({ value }) => markRead(() => [value]));
	input.registerAction("briefing-read-all", () =>
		markRead((prev) => prev.project.reports.map((report) => report.reportId)),
	);
	let seq = -1;
	update((prev) => ({ ...prev, project: { ...prev.project, readBriefings: stored() } }));
	return input.serial(
		async () => {
			for (;;) {
				const response = await fetchRoom(`/room/project?after=${seq}`, {
					signal: AbortSignal.any([signal, AbortSignal.timeout(11000)]),
				});
				if (response.status === 204) {
					update((prev) =>
						prev.project.briefingError === undefined
							? prev
							: { ...prev, project: { ...prev.project, briefingError: undefined } },
					);
					return;
				}
				if (!response.ok)
					throw new Error(`Project briefing refresh failed (HTTP ${response.status})`);
				const feed = briefingReports(await response.json());
				const restart = seq < 0 || feed.seq < seq;
				update((prev) => ({
					...prev,
					project: {
						...prev.project,
						projectId: feed.projectId,
						briefingError: undefined,
						reports: [
							...(restart
								? []
								: prev.project.reports.filter(
										(r) => !feed.reports.some((incoming) => incoming.reportId === r.reportId),
									)),
							...feed.reports,
						].slice(-100),
					},
				}));
				seq = feed.seq;
			}
		},
		() =>
			update((prev) => ({
				...prev,
				project: {
					...prev.project,
					briefingError: "The briefing did not load. It refreshes when something changes.",
				},
			})),
	);
}
