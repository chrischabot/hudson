import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeSspSession } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { toolJourney } from "../runner/tool-journey.ts";

import { callTool, toolSearch } from "../runner/tool-session.ts";

const REPO = resolve(import.meta.dir, "../..");
let home = "";
let daemon: Bun.Subprocess | undefined;
let scope: Scope.Closeable | undefined;
let session: Effect.Success<ReturnType<typeof makeSspSession>>;

async function startDaemon() {
	daemon = Bun.spawn([process.execPath, join(REPO, "apps/cli/src/main.ts"), "daemon", "run"], {
		cwd: REPO,
		env: { PATH: "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" },
		stdout: "ignore",
		stderr: "pipe",
	});
	const deadline = performance.now() + 30000;
	while (!(await Bun.file(join(home, "daemon.json")).exists())) {
		if (daemon.exitCode !== null || performance.now() > deadline)
			throw new Error(await new Response(daemon.stderr as ReadableStream).text());
		await Bun.sleep(100);
	}
	const hostId = (await Bun.file(join(home, "identity.json")).json()).hostId;
	scope = Effect.runSync(Scope.make());
	session = await Effect.runPromise(
		makeSspSession({
			hostId,
			candidates: Effect.succeed([{ carrier: "unix", address: home, hostId }]),
			dial: dialUnixSsp(() =>
				Effect.promise(async () => {
					const discovery = await Bun.file(join(home, "daemon.json")).json();
					return { path: discovery.ownerSock, token: discovery.ownerToken };
				}),
			),
		}).pipe(Scope.provide(scope)),
	);
}

async function stopDaemon() {
	if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
	scope = undefined;
	daemon?.kill("SIGTERM");
	await daemon?.exited;
	daemon = undefined;
}

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "hh-spaces-"));
	await startDaemon();
}, 120000);

afterAll(async () => {
	await stopDaemon();
	await rm(home, { recursive: true, force: true });
}, 120000);

type SpaceMethod = keyof typeof sspMethodTable & `spaces.${string}`;

function conforms(method: SpaceMethod, params: Record<string, unknown>, result: unknown) {
	const descriptor = sspMethodTable[method];
	expect(Schema.is(descriptor.params as Schema.Codec<unknown>)(params)).toBe(true);
	expect({
		method,
		conforms: Schema.is(descriptor.result as Schema.Codec<unknown>)(result),
	}).toEqual({ method, conforms: true });
}

async function call(
	method: SpaceMethod,
	params: Record<string, unknown> = {},
	requestId = Bun.randomUUIDv7(),
) {
	const descriptor = sspMethodTable[method];
	const result = await Effect.runPromise(
		descriptor.mutation
			? session.mutate<unknown>(method, params, requestId)
			: session.read<unknown>(method, params),
	);
	conforms(method, params, result);
	// biome-ignore lint/suspicious/noExplicitAny: the result was just checked against its protocol schema
	return result as Record<string, any>;
}

async function refusal(
	method: SpaceMethod,
	params: Record<string, unknown>,
	requestId = Bun.randomUUIDv7(),
) {
	const exit = await Effect.runPromiseExit(
		sspMethodTable[method].mutation
			? session.mutate(method, params, requestId)
			: session.read(method, params),
	);
	if (Exit.isSuccess(exit))
		throw new Error(`${method} succeeded with ${JSON.stringify(exit.value)}`);
	const error = Exit.findErrorOption(exit);
	if (error._tag === "None") throw new Error(`${method} died`);
	return error.value as { readonly code: string; readonly message: string };
}

test(
	"A Space is created from a template, written, queried, survives a restart and is deleted",
	async () => {
		expect(await call("spaces.list")).toEqual({ spaces: [] });

		const created = await call("spaces.create", {
			slug: "garden-tasks",
			title: "Garden tasks",
			description: "Spring work",
			template: "tracker",
		});
		expect(created.space).toMatchObject({
			slug: "garden-tasks",
			title: "Garden tasks",
			description: "Spring work",
			kind: "ui_spec",
			pinned: false,
			refreshScheduleId: null,
			tableCount: 1,
			html: null,
			spec: { root: "board" },
		});
		expect(created.space.tables).toEqual([
			expect.objectContaining({
				name: "items",
				rowCount: 0,
				columns: expect.arrayContaining([
					{ name: "id", type: "INTEGER", notNull: false, primaryKey: true },
					{ name: "title", type: "TEXT", notNull: true, primaryKey: false },
				]),
			}),
		]);
		const spaceId: string = created.space.spaceId;
		const database = join(home, "spaces", `${spaceId}.sqlite`);
		expect(statSync(database).mode & 0o777).toBe(0o600);
		expect((await refusal("spaces.create", { slug: "garden-tasks", title: "Again" })).code).toBe(
			"conflict",
		);

		const insert = {
			slug: "garden-tasks",
			sql: "INSERT INTO items(title, stage) VALUES (?, ?)",
			params: ["Prune roses", "in_progress"],
		};
		const writeId = Bun.randomUUIDv7();
		const written = await call("spaces.mutate", insert, writeId);
		expect(written.changes).toBe(1);
		expect(written.tables[0]).toMatchObject({ name: "items", rowCount: 1 });
		const replayed = await call("spaces.mutate", insert, writeId);
		expect(replayed).toEqual(written);
		expect(
			(await refusal("spaces.mutate", { ...insert, params: ["Sow beans", "planned"] }, writeId))
				.code,
		).toBe("idempotency_conflict");
		await call("spaces.mutate", {
			slug: "garden-tasks",
			sql: "INSERT INTO items(title) VALUES ('Sow beans'); INSERT INTO items(title) VALUES ('Mulch beds')",
		});

		const rows = await call("spaces.query", {
			slug: "garden-tasks",
			sql: "SELECT title, stage FROM items WHERE stage = ? OR stage = ? ORDER BY id",
			params: ["in_progress", "planned"],
			limit: 2,
		});
		expect(rows).toEqual({
			columns: ["title", "stage"],
			rows: [
				{ title: "Prune roses", stage: "in_progress" },
				{ title: "Sow beans", stage: "planned" },
			],
			truncated: true,
			rowCount: 2,
		});

		for (const sql of [
			"ATTACH DATABASE '/tmp/x.sqlite' AS x",
			"PRAGMA writable_schema = ON",
			"SELECT * FROM _hudson_space_requests",
		])
			expect((await refusal("spaces.mutate", { slug: "garden-tasks", sql })).code).toBe("invalid");
		expect(
			(await refusal("spaces.query", { slug: "garden-tasks", sql: "DELETE FROM items" })).code,
		).toBe("invalid");
		expect(
			(await refusal("spaces.query", { slug: "garden-tasks", sql: "SELECT 1; SELECT 2" })).code,
		).toBe("invalid");
		expect((await refusal("spaces.query", { slug: "nowhere", sql: "SELECT 1" })).code).toBe(
			"not_found",
		);
		expect(
			(await refusal("spaces.create", { slug: "bad-spec", title: "Bad", spec: { root: "x" } }))
				.code,
		).toBe("invalid");

		await stopDaemon();
		await startDaemon();

		const fetched = await call("spaces.get", { slug: "garden-tasks" });
		expect(fetched.space.spaceId).toBe(spaceId);
		expect(fetched.space.tables[0]).toMatchObject({ name: "items", rowCount: 3 });
		expect(
			(
				await call("spaces.query", {
					slug: "garden-tasks",
					sql: "WITH done AS (SELECT title FROM items) SELECT count(*) AS n FROM done",
				})
			).rows,
		).toEqual([{ n: 3 }]);
		expect(await call("spaces.mutate", insert, writeId)).toEqual(written);

		const pinned = await call("spaces.update", { slug: "garden-tasks", pinned: true, asOf: 42 });
		expect(pinned.space).toMatchObject({ pinned: true, asOf: 42, tableCount: 1 });
		await call("spaces.create", { slug: "notes", title: "Notes", kind: "html", html: "<p>hi</p>" });
		expect(
			(await call("spaces.list", { pinnedOnly: true })).spaces.map((s: { slug: string }) => s.slug),
		).toEqual(["garden-tasks"]);
		expect((await call("spaces.list")).spaces).toEqual([
			expect.objectContaining({ slug: "garden-tasks", pinned: true, tableCount: 1 }),
			expect.objectContaining({ slug: "notes", kind: "html", pinned: false, tableCount: 0 }),
		]);
		const unpinned = await call("spaces.update", { slug: "garden-tasks", pinned: false });
		expect(unpinned.space.pinned).toBe(false);
		expect((await call("spaces.list", { pinnedOnly: true })).spaces).toEqual([]);

		const deleteId = Bun.randomUUIDv7();
		expect(await call("spaces.delete", { slug: "garden-tasks" }, deleteId)).toEqual({
			slug: "garden-tasks",
			deleted: true,
		});
		expect(existsSync(database)).toBe(false);
		expect(await call("spaces.delete", { slug: "garden-tasks" }, deleteId)).toEqual({
			slug: "garden-tasks",
			deleted: true,
		});
		expect(await call("spaces.delete", { slug: "garden-tasks" })).toEqual({
			slug: "garden-tasks",
			deleted: false,
		});
		expect((await refusal("spaces.get", { slug: "garden-tasks" })).code).toBe("not_found");
		expect((await call("spaces.list")).spaces.map((s: { slug: string }) => s.slug)).toEqual([
			"notes",
		]);
	},
	{ timeout: 120000 },
);

test(
	"Every starter template creates a valid board over its own table",
	async () => {
		const seeds = {
			tracker: ["items", "INSERT INTO items(title) VALUES ('First')"],
			comparison: ["options", "INSERT INTO options(name) VALUES ('First')"],
			itinerary: ["stops", "INSERT INTO stops(day, title) VALUES ('Mon', 'Arrive')"],
			blank: ["entries", "INSERT INTO entries(title) VALUES ('First')"],
		};
		for (const [template, [table, seedSql]] of Object.entries(seeds)) {
			const created = await call("spaces.create", {
				slug: `starter-${template}`,
				title: `Starter ${template}`,
				template,
				seedSql,
			});
			expect(created.space.tables).toEqual([expect.objectContaining({ name: table, rowCount: 1 })]);
			expect(created.space.spec.root).toBe("board");
		}
		const spaces = (await call("spaces.list")).spaces as { spaceId: string }[];
		expect((await readdir(join(home, "spaces"))).sort()).toEqual(
			spaces.map((space) => `${space.spaceId}.sqlite`).sort(),
		);
	},
	{ timeout: 120000 },
);

toolJourney(
	"the model creates, queries, edits, pins and removes one Space with bound Unicode data",
	async (session) => {
		const json = (text: string | undefined) => JSON.parse(text ?? "");
		const slug = "books";
		const { outputs } = await session([
			toolSearch(
				"select:space_create,space_get,space_list,space_update,space_mutate,space_query,space_delete",
			),
			callTool("space_create", {
				slug,
				title: "Reading list",
				template: "blank",
				seedSql: "INSERT INTO entries(title) VALUES ('Letters')",
			}),
			callTool("space_list"),
			callTool("space_get", { slug }),
			callTool("space_mutate", {
				slug,
				sql: "INSERT INTO entries(title) VALUES (?)",
				params: ["東京 🧭"],
			}),
			callTool("space_query", { slug, sql: "SELECT title FROM entries ORDER BY rowid", limit: 1 }),
			callTool("space_query", { slug, sql: "SELECT title FROM entries ORDER BY rowid" }),
			callTool("space_update", { slug, title: "Reviewed index", pinned: true }),
			callTool("space_list", { pinnedOnly: true }),
			callTool("space_delete", { slug }),
			callTool("space_list"),
		]);
		expect(json(outputs[0]).tools).toHaveLength(7);
		const initial = json(outputs[1]).space;
		expect(initial.tables).toMatchObject([{ name: "entries", rowCount: 1 }]);
		expect(json(outputs[2]).spaces).toMatchObject([{ slug, spaceId: initial.spaceId }]);
		expect(json(outputs[3]).space).toEqual(initial);
		expect(json(outputs[4])).toMatchObject({
			changes: 1,
			tables: [{ name: "entries", rowCount: 2 }],
		});
		expect(json(outputs[5])).toMatchObject({ truncated: true, rows: [{ title: "Letters" }] });
		expect(json(outputs[6])).toMatchObject({
			truncated: false,
			rowCount: 2,
			rows: [{ title: "Letters" }, { title: "東京 🧭" }],
		});
		expect(json(outputs[7]).space).toMatchObject({
			title: "Reviewed index",
			pinned: true,
			spaceId: initial.spaceId,
		});
		expect(json(outputs[8]).spaces).toMatchObject([{ title: "Reviewed index", slug }]);
		expect(json(outputs[9])).toEqual({ slug, deleted: true });
		expect(json(outputs[10])).toEqual({ spaces: [] });
	},
	60_000,
);
