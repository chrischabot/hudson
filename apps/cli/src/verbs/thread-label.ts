const KIND_LABELS: Readonly<Record<string, string>> = {
	chief: "Chief",
	staff: "Chief's staff",
	project: "Project manager",
	ops: "Project operations",
	errand: "Errand",
	mission: "Mission",
};

export const threadLabel = (thread: {
	readonly title?: unknown;
	readonly kind?: unknown;
}): string => {
	const title = typeof thread.title === "string" ? thread.title.trim() : "";
	if (title) return title;
	return (
		(typeof thread.kind === "string" ? KIND_LABELS[thread.kind] : undefined) ?? "Untitled thread"
	);
};
