import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT = "acct_uj22uj22uj22uj22uj22uj22uj";
const THREAD = "thr_01J9MANT000000000000000522";
const ACCOUNT_THREAD = "thr_01J9MANT000000000000000523";
const WEEK_MS = 7 * 24 * 60 * 60 * 1_000;

type Entry = { id: number; kind: string; payload: { text?: string } };

const cli = async (home: string, cwd: string, args: readonly string[]) => {
	const proc = Bun.spawn(
		[
			process.execPath,
			new URL("../../apps/cli/src/main.ts", import.meta.url).pathname,
			...args,
			"--json",
		],
		{ cwd, env: { PATH: process.env.PATH, HUDSON_HOME: home }, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`hudson ${args.join(" ")} exited ${code}: ${stderr}`);
	return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
};

const journal = (home: string, sql: string, ...values: string[]) => {
	const db = new Database(join(home, "host.sqlite"), { readonly: true });
	try {
		return db.query(sql).all(...values) as Record<string, unknown>[];
	} finally {
		db.close();
	}
};

test(
	"UJ-22: export a thread, import it as a fork, purge the deleted fork on the host clock, and erase an account, with a receipt at each step",
	async () => {
		let answers = 0;
		const { endpoint } = startResponses(() => {
			answers += 1;
			return `Lighthouse answer ${answers}.`;
		});
		const host = await startHost(endpoint.url.origin);
		const out = await mkdtemp(join(tmpdir(), "hh-uj22-out-"));
		const entries = async (thread: string) =>
			(
				(await host.call("thread.entries", {
					thread,
					conversation: "active",
					bodies: "full",
				})) as { entries: Entry[] }
			).entries;
		const answered = (thread: string, count: number) =>
			until(async () => {
				const list = await entries(thread);
				return list.filter((entry) => entry.kind === "assistant").length >= count
					? list
					: undefined;
			}, 30_000);
		try {
			await host.call("thread.create", {
				threadId: THREAD,
				title: "Lighthouses",
				inferenceProfileId: PROFILE,
			});
			await host.call("thread.submit", { threadId: THREAD, text: "Which lighthouse is oldest?" });
			const original = await answered(THREAD, 1);
			const texts = original.map((entry) => entry.payload.text);

			const exported = await cli(host.home, out, [
				"thread",
				"export",
				THREAD,
				"--out",
				"lh.archive",
			]);
			expect(exported).toMatchObject({ action: "export", threadId: THREAD, format: "archive" });
			expect(String(exported.manifestSha256)).toMatch(/^[0-9a-f]{64}$/u);
			expect(String(exported.signature).length).toBeGreaterThan(40);
			expect(typeof exported.auditSeq).toBe("number");
			expect(existsSync(join(out, "lh.archive"))).toBe(true);
			expect(
				journal(
					host.home,
					"SELECT manifest_sha256 FROM export_receipts WHERE target_id = ?",
					THREAD,
				),
			).toEqual([{ manifest_sha256: exported.manifestSha256 }]);

			const transcript = await cli(host.home, out, [
				"thread",
				"export",
				THREAD,
				"--format",
				"jsonl",
				"--out",
				"lh.jsonl",
			]);
			expect(transcript).toMatchObject({ format: "jsonl" });
			const lines = (await Bun.file(join(out, "lh.jsonl")).text()).trim().split("\n");
			expect(lines.map((line) => (JSON.parse(line) as Entry).payload.text)).toEqual(texts);

			const imported = await cli(host.home, out, ["thread", "import", "lh.archive"]);
			const fork = String(imported.thread);
			expect(imported).toMatchObject({
				action: "import",
				sourceThreadId: THREAD,
				manifestSha256: exported.manifestSha256,
				signedBy: host.hostId,
				title: "Lighthouses",
				replayed: false,
			});
			expect(fork).toMatch(/^thr_/u);
			expect(fork).not.toBe(THREAD);
			expect((await entries(fork)).map((entry) => entry.payload.text)).toEqual(texts);
			await host.call("thread.submit", { threadId: fork, text: "And the tallest?" });
			const continued = await answered(fork, 2);
			expect(
				continued.filter((entry) => entry.kind === "assistant").map((entry) => entry.payload.text),
			).toEqual(["Lighthouse answer 1.", "Lighthouse answer 2."]);
			expect((await entries(THREAD)).map((entry) => entry.payload.text)).toEqual(texts);
			expect(
				readdirSync(join(host.home, "exports")).some((name) => name.startsWith(".hudson-import-")),
			).toBe(false);

			const deleted = await cli(host.home, out, ["thread", "delete", fork]);
			expect(deleted).toMatchObject({ action: "delete", threadId: fork, replayed: false });
			expect(Number(deleted.purgeAfterMs) - Number(deleted.deletedAtMs)).toBe(WEEK_MS);
			expect(existsSync(join(host.home, "threads", fork))).toBe(false);
			const trashed = readdirSync(join(host.home, "trash")).find((name) => name.startsWith(fork));
			expect(trashed).toBeDefined();

			const early = await cli(host.home, out, ["thread", "trash"]);
			expect(early.purged).toEqual([]);
			expect(early.pending).toEqual([
				expect.objectContaining({ threadId: fork, purgeAfterMs: deleted.purgeAfterMs }),
			]);

			await host.advance(WEEK_MS + 60_000);
			await until(
				async () => (existsSync(join(host.home, "trash", String(trashed))) ? undefined : true),
				15_000,
			);
			const [purge] = journal(
				host.home,
				"SELECT state, receipt_json FROM removal_journal WHERE kind = 'thread_delete' AND target_id = ?",
				fork,
			);
			expect(purge?.state).toBe("purged");
			expect(JSON.parse(String(purge?.receipt_json))).toMatchObject({
				threadId: fork,
				purgeAfterMs: deleted.purgeAfterMs,
			});
			expect((await cli(host.home, out, ["thread", "trash"])).pending).toEqual([]);

			const home = (await host.call("account.op", {
				op: "setup",
				args: { accountId: ACCOUNT, profileId: PROFILE },
			})) as { result: { chiefThreadId: string } };
			await host.call("thread.create", {
				threadId: ACCOUNT_THREAD,
				title: "Account notes",
				inferenceProfileId: PROFILE,
				accountId: ACCOUNT,
			});
			await host.call("thread.submit", { threadId: ACCOUNT_THREAD, text: "Remember the keeper." });
			const kept = await answered(ACCOUNT_THREAD, 1);
			expect(kept.find((entry) => entry.kind === "assistant")?.payload.text).toMatch(
				/^Lighthouse answer \d+\.$/u,
			);
			const erased = await cli(host.home, out, ["thread", "erase-account", ACCOUNT, "--yes"]);
			expect(erased).toMatchObject({ action: "erase-account", accountId: ACCOUNT });
			expect(erased.erasedThreads).toEqual(
				expect.arrayContaining([ACCOUNT_THREAD, home.result.chiefThreadId]),
			);
			expect(erased.purgedThreads).toEqual(erased.erasedThreads);
			expect(String(erased.signature).length).toBeGreaterThan(40);
			expect(existsSync(join(host.home, "threads", ACCOUNT_THREAD))).toBe(false);
			expect(readdirSync(join(host.home, "trash"))).toEqual([]);
			expect(
				journal(
					host.home,
					"SELECT state FROM removal_journal WHERE kind = 'account_erase' AND target_id = ?",
					ACCOUNT,
				),
			).toEqual([{ state: "completed" }]);
			expect(
				journal(host.home, "SELECT title, lifecycle FROM threads WHERE account_id = ?", ACCOUNT),
			).toEqual(
				(erased.erasedThreads as string[]).map(() => ({ title: "", lifecycle: "deleted" })),
			);
			expect(journal(host.home, "SELECT title FROM threads WHERE thread_id = ?", THREAD)).toEqual([
				{ title: "Lighthouses" },
			]);
		} finally {
			await host.stop();
			await rm(out, { recursive: true, force: true });
			await rm(host.home, { recursive: true, force: true });
		}
	},
	{ timeout: 180_000 },
);
