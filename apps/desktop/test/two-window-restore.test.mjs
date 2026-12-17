import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, onTestFinished, test } from "bun:test";
import { createRequire } from "node:module";
import * as Effect from "effect/Effect";

const { chromium } = createRequire(new URL("../../web/package.json", import.meta.url))(
	"playwright",
);
let browser;
let script;
beforeAll(async () => {
	const bundle = await Bun.build({
		entrypoints: [`${import.meta.dir}/restore-window.ts`],
		target: "browser",
		format: "esm",
	});
	if (!bundle.success)
		throw new AggregateError(bundle.logs, "Could not build the restore renderer");
	script = bundle.outputs[0];
	if (script === undefined) throw new Error("Missing restore window bundle");

	browser = await chromium.launch();
});
afterAll(async () => {
	await browser?.close();
});

test.each([
	[150, "fan-out"],
	[400, "fan-out"],
	[150, "peer first"],
	[400, "peer first"],
])(
	"two windows render the surviving row after overlapping %i ms restore RPCs (%s)",
	async (latency, delivery) => {
		const resources = new AsyncDisposableStack();
		onTestFinished(() => resources.disposeAsync());
		const database = resources.use(new Database(":memory:"));
		database.run(
			"CREATE TABLE entries (entryId INTEGER PRIMARY KEY, kind TEXT, createdAt INTEGER, text TEXT)",
		);
		for (const id of [1, 2, 3, 4]) {
			database.run("INSERT INTO entries VALUES (?, 'user', ?, ?)", [
				id,
				id,
				`Restored entry ${id}`,
			]);
		}
		const read = database.query("SELECT * FROM entries WHERE entryId <= ? ORDER BY entryId");
		const staleReads = Promise.withResolvers();
		const freshReads = Promise.withResolvers();
		const releaseStale = Promise.withResolvers();
		const calls = new Map();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const { pathname } = new URL(request.url);
				if (pathname === "/renderer.js") return new Response(script);
				if (pathname === "/") {
					return new Response(
						`<!doctype html><body><script>window.ready = import('/renderer.js').then(m => m.openRestoreWindow(location.search.slice(1)))</script>`,
						{ headers: { "Content-Type": "text/html" } },
					);
				}
				const match = /^\/entries\/(A|B)\/([14])$/u.exec(pathname);
				if (!match) return new Response(null, { status: 404 });
				const head = Number(match[2]);
				const rows = read.all(head);
				const windows = calls.get(head) ?? [];
				windows.push(match[1] ?? "");
				calls.set(head, windows);
				if (new Set(windows).size === 2) {
					(head === 4 ? staleReads : freshReads).resolve();
				}
				if (head === 4) await releaseStale.promise;
				await Effect.runPromise(Effect.sleep(latency));
				return Response.json(rows);
			},
		});
		resources.defer(() => server.stop(true));
		const context = await browser.newContext();
		resources.defer(() => context.close());
		resources.defer(() => releaseStale.resolve());
		const windows = await Promise.all([context.newPage(), context.newPage()]);
		const [first, second] = windows;
		await Promise.all(windows.map((view, i) => view.goto(`${server.url}?${i === 0 ? "A" : "B"}`)));
		await Promise.all(windows.map((view) => view.evaluate("ready.then(w => w.restore(4, 1000))")));
		await staleReads.promise;

		database.run("DELETE FROM entries WHERE entryId > 1");
		if (delivery === "fan-out") {
			await Promise.all(
				windows.map((view) => view.evaluate("ready.then(w => w.restore(1, 1001))")),
			);
		} else {
			await first.evaluate("ready.then(w => w.restore(1, 1001))");
			await freshReads.promise;
			await second.evaluate("ready.then(w => w.restore(1, 1001))");
		}

		await Promise.all(windows.map((view) => view.evaluate("ready.then(w => w.waitForSurvivor())")));

		const assertBothRestored = async () => {
			for (const view of windows) {
				const snapshot = await view.evaluate("ready.then(w => w.snapshot())");
				expect(snapshot.head).toBe(1);
				expect(snapshot.rows).toEqual([expect.stringContaining("Restored entry 1")]);
			}
		};
		await assertBothRestored();
		releaseStale.resolve();
		await Promise.all(windows.map((view) => view.evaluate("ready.then(w => w.settle())")));
		await assertBothRestored();
		expect(calls.get(1)?.sort()).toEqual(["A", "B"]);
		expect(calls.get(4)?.sort()).toEqual(["A", "B"]);
	},
);
