import { Database } from "bun:sqlite";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type startHost, until } from "../executive/driver/host.ts";

export const holdForRestart = (marker: string) =>
	`n=0; until [ -f "${marker}.release" ]; do n=$((n+1)); [ "$n" -lt 900 ] || exit 1; sleep 0.1; done`;

export async function reattachCommand(
	host: Awaited<ReturnType<typeof startHost>>,
	threadId: string,
	marker: string,
) {
	const journal = new Database(join(host.home, "threads", threadId, "thread.sqlite"), {
		readonly: true,
	});
	try {
		await until(async () =>
			journal.query("SELECT 1 FROM thread_events WHERE kind = 'command_running'").get()
				? true
				: undefined,
		);
		const runner = (await host.call("thread.get", { threadId })).activeRunner as { pid: number };
		process.kill(runner.pid, "SIGKILL");
		await until(
			async () =>
				journal
					.query(
						"SELECT 1 FROM thread_events WHERE kind = 'command_reconciled' AND json_extract(detail_json, '$.reason') = 'reattached'",
					)
					.get()
					? true
					: undefined,
			45000,
		);
		const current = (await host.call("thread.get", { threadId })).activeRunner as { pid: number };
		if (!current || current.pid === runner.pid)
			throw new Error("Expected a replacement runner after SIGKILL.");
	} finally {
		journal.close();
		await writeFile(`${marker}.release`, "");
	}
}
