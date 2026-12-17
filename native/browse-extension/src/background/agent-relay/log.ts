// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay/log.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export type AgentRelayLogEntry = {
	t: number;
	event: string;
	[field: string]: string | number | boolean | undefined;
};

const KEY = "agentRelayLog";
const LIMIT = 500;
const FLUSH_DELAY = 1_000;

export function createAgentRelayLog() {
	let entries: AgentRelayLogEntry[] = [];
	let flush: ReturnType<typeof setTimeout> | undefined;
	const loaded = chrome.storage.session
		.get(KEY)
		.then((stored) => {
			const previous = (stored[KEY] ?? []) as AgentRelayLogEntry[];
			entries = [...previous, ...entries].slice(-LIMIT);
		})
		.catch(() => undefined);

	const persist = () => {
		flush = undefined;
		void chrome.storage.session.set({ [KEY]: entries }).catch(() => undefined);
	};

	return {
		add(event: string, fields: Omit<AgentRelayLogEntry, "t" | "event"> = {}) {
			const entry: AgentRelayLogEntry = { t: Date.now(), event };
			for (const [key, value] of Object.entries(fields))
				if (value !== undefined) entry[key] = value;
			entries.push(entry);
			if (entries.length > LIMIT) entries.splice(0, entries.length - LIMIT);
			if (flush === undefined) flush = setTimeout(persist, FLUSH_DELAY);
		},
		async entries() {
			await loaded;
			return entries.slice();
		},
	};
}

export function formatAgentRelayLog(entries: AgentRelayLogEntry[]) {
	return entries
		.map(({ t, event, ...fields }) =>
			[
				new Date(t).toISOString(),
				event,
				...Object.entries(fields).map(([key, value]) =>
					typeof value === "string" && /[\s"=]/.test(value)
						? `${key}=${JSON.stringify(value)}`
						: `${key}=${value}`,
				),
			].join(" "),
		)
		.join("\n");
}
