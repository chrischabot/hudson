import { appendFileSync } from "node:fs";
import { join } from "node:path";

let sequence = 0;
export const submittedRoomThreads = new Set<string>();
export function recordTrace(event: string, detail: Record<string, unknown>) {
	const root = process.env.HUDSON_EXECUTIVE_TRACE_DIR;
	if (!root) return;
	if (event === "browser.submission" && typeof detail.thread === "string")
		submittedRoomThreads.add(detail.thread);
	appendFileSync(
		join(root, "events.jsonl"),
		`${JSON.stringify({
			pid: process.pid,
			sequence: ++sequence,
			at: Date.now(),
			monotonic: performance.now(),
			event,
			...detail,
		})}\n`,
		{ mode: 0o600 },
	);
}
