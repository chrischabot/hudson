import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const threadId = "thr_01J9MANT000000000000000E51";
const cli = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

test("SYS-30: a thread whose runner is slow to start on a busy computer still opens", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses(() => "Here at last.");
	clean.defer(() => endpoint.stop(true));
	const dir = await mkdtemp(join(tmpdir(), "hh-slow-runner-"));
	clean.defer(() => rm(dir, { recursive: true, force: true }));
	const ready = join(dir, "ready");
	const runner = join(dir, "runner");
	await writeFile(
		runner,
		`#!/bin/sh\nwhile [ ! -e '${ready}' ]; do sleep 0.05; done\nexec '${process.execPath}' '${cli}' "$@"\n`,
	);
	await chmod(runner, 0o755);
	const host = await startHost(endpoint.url.origin, "unqualified", undefined, false, { runner });
	clean.defer(() => host.stop());
	await host.call("thread.create", {
		threadId,
		title: "Slow start",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	await host.call("thread.submit", { threadId, text: "Are you there?" });
	await until(async () => (await host.call("thread.get", { threadId })).activeRunner ?? undefined);

	const read = () =>
		host.call("thread.entries", { thread: threadId, conversation: "active", bodies: "full" });
	const opened = read();
	await host.call("thread.get", { threadId });
	await host.advance(8_000);
	await host.call("thread.get", { threadId });
	await writeFile(ready, "");
	expect(Array.isArray((await opened).entries)).toBe(true);

	await until(async () =>
		JSON.stringify((await read()).entries).includes("Here at last.") ? true : undefined,
	);
});
