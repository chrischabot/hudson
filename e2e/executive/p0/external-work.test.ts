import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../driver/host.ts";
import { opsThreadId, profileId } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("supervisor executes a signed subscription external turn and settles the delivery", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint, requests } = startResponses(
		() => new Response("External subscription answer."),
	);
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);
	await host.call("thread.create", {
		threadId: opsThreadId,
		harness: "codex",
		inferenceProfileId: profileId,
	});
	const requestId = Bun.randomUUIDv7();
	await host.call(
		"thread.submit",
		{ thread: opsThreadId, text: "Verify the external turn.", receipt: "settled" },
		requestId,
	);
	await until(async () => {
		const entries = await host.call("thread.entries", {
			thread: opsThreadId,
			conversation: "active",
			bodies: "full",
		});
		return JSON.stringify(entries).includes("External subscription answer.") ? true : undefined;
	}, 30000);
	const hostLedger = new Database(join(host.home, "host.sqlite"), { readonly: true });
	const journal = new Database(join(host.home, "threads", opsThreadId, "thread.sqlite"), {
		readonly: true,
	});
	try {
		await until(async () =>
			journal
				.query(
					"SELECT 1 FROM thread_submissions WHERE request_id=? AND status='settled' AND notified_ms IS NOT NULL",
				)
				.get(requestId)
				? true
				: undefined,
		);
		expect(
			hostLedger
				.query(
					"SELECT state,json_extract(result_json,'$.result') AS admission FROM deliveries WHERE request_id=?",
				)
				.get(requestId),
		).toEqual({ state: "settled", admission: "applied" });
	} finally {
		hostLedger.close();
		journal.close();
	}
	expect(
		await readFile(
			join(host.home, "threads", opsThreadId, "workspace", "external-result.txt"),
			"utf8",
		),
	).toBe("Verified external workspace.");
	expect(requests).toHaveLength(1);
}, 45000);
