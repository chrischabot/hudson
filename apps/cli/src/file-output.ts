import { Database } from "bun:sqlite";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { HostLayout } from "@hudson/host/layout";
import { canonicalBytes, sha256Hex } from "@hudson/protocol/canonical";
import { makeIsolatedReaderService } from "@hudson/store/reader-child";
import * as Effect from "effect/Effect";

export function publishOutput(outPath: string, bytes: Uint8Array) {
	const dir = dirname(outPath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const temp = join(dir, `.hudson-${crypto.randomUUID()}.part`);
	const sha256 = sha256Hex(bytes);
	try {
		writeFileSync(temp, bytes, { flag: "wx", mode: 0o600, flush: true });
		if (sha256Hex(readFileSync(temp)) !== sha256) throw new Error("Output verification failed");
		renameSync(temp, outPath);
		const written = readFileSync(outPath);
		if (written.length !== bytes.length || sha256Hex(written) !== sha256) {
			throw new Error("Published file does not match the archive");
		}
		return { outPath, bytes: written.length, sha256 };
	} finally {
		rmSync(temp, { force: true });
	}
}

function readThread(path: string, threadId: string) {
	const db = new Database(`${pathToFileURL(path).href}?immutable=1`, { readonly: true });
	try {
		return db.transaction(() => {
			const metadata = db
				.query<{ thread_id: string; account_id: string | null }, []>(
					"SELECT * FROM thread_meta WHERE singleton = 1",
				)
				.get();
			if (metadata?.thread_id !== threadId)
				throw new Error(`Thread identity mismatch for ${threadId}`);
			return {
				threadId,
				metadata,
				conversations: db.query("SELECT * FROM thread_conversations ORDER BY id").all(),
				entries: db.query("SELECT * FROM thread_entries ORDER BY id").all(),
			};
		})();
	} finally {
		db.close();
	}
}

export async function createRecordArchive(
	layout: HostLayout,
	scope: "thread" | "account",
	ids: readonly string[],
	signal: AbortSignal,
) {
	const threads = [];
	const reader = makeIsolatedReaderService();
	for (const id of ids) {
		const directory = mkdtempSync(join(realpathSync(tmpdir()), "hudson-records-"));
		try {
			const stagedPath = join(directory, "snapshot.sqlite");
			await Effect.runPromise(
				reader.snapshot({
					databasePath: join(layout.threadsDir, id, "thread.sqlite"),
					stagedPath,
					signal,
				}),
			);
			threads.push(readThread(stagedPath, id));
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}
	const identity = existsSync(layout.identityJson)
		? JSON.parse(readFileSync(layout.identityJson, "utf8"))
		: null;
	const records: { name: string; data: unknown; bytes: number; sha256: string }[] = [];
	const add = (name: string, data: unknown) => {
		const payload = canonicalBytes(data);
		records.push({ name, data, bytes: payload.length, sha256: sha256Hex(payload) });
	};
	for (const thread of threads) add(`threads/${thread.threadId}`, thread);
	if (scope === "account") {
		for (const name of ["channel", "mail", "memory", "project"]) {
			const path = join(layout.configDir, `${name}.json`);
			if (existsSync(path)) add(name, JSON.parse(readFileSync(path, "utf8")));
		}
	}
	const body = canonicalBytes(records);
	return {
		schemaVersion: 1,
		scope,
		account: {
			hostId: identity?.hostId ?? null,
			principalId: identity?.principalId ?? null,
			accountIds: [
				...new Set(threads.flatMap((t) => (t.metadata.account_id ? [t.metadata.account_id] : []))),
			].sort(),
		},
		threadIds: ids,
		records,
		recordsBytes: body.length,
		recordsSha256: sha256Hex(body),
	};
}
