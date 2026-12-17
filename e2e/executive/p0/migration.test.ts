import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { initializeThreadDatabaseV1 } from "@hudson/store/schema-v1";
import { applyAndVerifyPragmas } from "@hudson/store/sqlite";
import { startHost, until } from "../driver/host.ts";
import { startResponses } from "../fixtures/responses.ts";

test("the daemon opens fresh and populated v1 threads, migrates a bound checkpoint once and rebuilds an unbound prefix", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint, requests } = startResponses(() => "Confirmed migration.");
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);
	const profile = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
	const send = async (thread: string, text: string) => {
		const n = requests.length;
		await host.call("thread.submit", { thread, text });
		await until(async () => {
			const r = await host
				.call("thread.entries", { thread, conversation: "active", bodies: "full" })
				.catch(async (e) => {
					const t = await host.call("thread.get", { threadId: thread });
					throw new Error(
						JSON.stringify({
							thread,
							text,
							state: t.thread && (t.thread as { lifecycle: string }).lifecycle,
							exits: await readFile(join(host.home, "child-exits.jsonl"), "utf8").catch(() => ""),
						}),
						{ cause: e },
					);
				});
			return requests.slice(n).some((request) => request.includes(text)) &&
				JSON.stringify(r).includes("Confirmed migration.")
				? true
				: undefined;
		});
		const recorded = requests.slice(n).find((request) => request.includes(text));
		if (recorded === undefined) throw new Error(`Missing recorded request at index ${n}`);
		return recorded;
	};
	const fresh = "thr_01J9MANT000000000000000066";
	await host.call("thread.create", { threadId: fresh, inferenceProfileId: profile });
	await send(fresh, "Open fresh.");
	const path = (id: string) => join(host.home, "threads", id, "thread.sqlite");
	const reference = new Database(path(fresh), { readonly: true });
	const source = reference
		.query<{ tools_bytes: Uint8Array }, []>("SELECT tools_bytes FROM thread_prefix_epochs")
		.get();
	reference.close();
	if (!source) throw new Error("Fresh turn has no T2 prefix.");
	for (const bound of [true, false]) {
		const thread = bound ? "thr_01J9MANT000000000000000067" : "thr_01J9MANT000000000000000068";
		await host.call("thread.create", { threadId: thread, inferenceProfileId: profile });
		const file = path(thread),
			db = new Database(file, { create: true });
		try {
			await chmod(file, 0o600);
			applyAndVerifyPragmas(db, "safe");
			initializeThreadDatabaseV1(db, {
				threadId: thread,
				hostId: host.hostId,
				placementEpoch: 1,
				createdMs: Date.now(),
				kind: "direct",
				role: "assistant",
				compactionProfile: "assistant",
				accessJson: "{}",
				inferenceProfileId: profile,
			});
			db.run(
				"INSERT INTO thread_entries(id,conversation_id,commit_seq,kind,created_ms,payload_json,search_text) VALUES(1,1,1,'user',1,?,?)",
				[JSON.stringify({ text: "Original v1 request." }), "Original v1 request."],
			);
			db.run("UPDATE thread_meta SET next_record_id=10,next_commit_seq=10");
			const prefix = {
				prefix_epoch: 1,
				host_id: host.hostId,
				...(bound
					? {
							placement_epoch: 1,
							audience_digest: sha256Hex(canonicalJson([thread, "{}", "assistant", null, null])),
						}
					: {}),
				tools: JSON.parse(new TextDecoder().decode(source.tools_bytes)),
			};
			for (const [i, kind, doc] of [
				[2, "hudson.prompt_prefix", prefix],
				[
					3,
					"hudson.hard_checkpoint",
					{
						cut_entry_id: 1,
						checkpoint_text: "Bound checkpoint v1.",
						envelope: "Bound checkpoint v1.",
						written_at_iso: "2026-01-01T00:00:00Z",
						memory_map_revision: 0,
						prefix_epoch: 1,
					},
				],
			] as const) {
				db.run(
					"INSERT INTO thread_documents(id,kind,definition_version,scope_kind,owner_id,is_family,history_mode,fork_mode,created_seq) VALUES(?,?,1,'conversation',1,0,'latest','current',?)",
					[i, kind, i],
				);
				db.run("INSERT INTO thread_doc_revisions VALUES(?,?,1,'base',?)", [
					i,
					i,
					JSON.stringify(doc),
				]);
			}
		} finally {
			db.close();
		}
		const wire = await send(thread, "Resume this v1 room.");
		expect(wire.includes("Bound checkpoint v1.")).toBe(bound);
		expect(wire.includes("Original v1 request.")).toBe(!bound);
		const before = await host.call("thread.get", { threadId: thread });
		process.kill((before.activeRunner as { pid: number }).pid, "SIGKILL");
		await until(async () =>
			!(await host.call("thread.get", { threadId: thread })).activeRunner ? true : undefined,
		);
		const next = await send(thread, "Confirm after restart.");
		expect(next.includes("Bound checkpoint v1.")).toBe(bound);
		const inspected = new Database(file, { readonly: true });
		try {
			expect(
				inspected.query("SELECT version FROM hudson_schema WHERE component='hudson.thread'").get(),
			).toEqual({ version: 2 });
			expect(inspected.query("SELECT count(*) AS n FROM thread_prefix_epochs").get()).toEqual({
				n: 1,
			});
			expect(
				inspected.query("SELECT count(*) AS n FROM thread_compaction_checkpoints").get(),
			).toEqual({ n: bound ? 1 : 0 });
		} finally {
			inspected.close();
		}
	}
}, 45000);
