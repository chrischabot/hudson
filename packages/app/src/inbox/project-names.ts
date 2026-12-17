import type { InboxCoverage } from "@hudson/protocol/ssp/inbox";
import type { HudsonAppController } from "../shell/types.ts";

export const nameProjects = (
	controller: HudsonAppController,
	{ sources }: InboxCoverage,
	signal: AbortSignal,
	updatedAt: number,
) =>
	controller.updateWorkspace((prev) => {
		const { hostId } = prev.settings;
		const found = sources.filter(
			(s) =>
				s.sourceId.startsWith("proj_") && prev.directory.projects.get(s.sourceId)?.name !== s.label,
		);
		if (signal.aborted || found.length === 0) return prev;
		const projects = new Map(prev.directory.projects);
		for (const { label, sourceId } of found)
			projects.set(sourceId, {
				projectId: sourceId,
				rev: 0,
				homeHostId: hostId,
				name: label,
				order: "",
				managerThreadId: "",
				status: "active",
				updatedAt,
			});
		return { ...prev, directory: { ...prev.directory, projects } };
	});
