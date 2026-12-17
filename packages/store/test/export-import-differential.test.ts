import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as fc from "fast-check";
import {
	type EntryKind,
	ensurePrivateDirectorySync,
	type JournalOp,
	makeBlobStore,
	makeMoveExportService,
	makeRecoveryService,
	makeTranscriptStore,
	openThreadJournal,
	publishContentAddressedSync,
	type RunnerLockIdentity,
	StoreError,
	type ThreadArchiveManifest,
	type ThreadJournalService,
} from "../src/index.ts";

const seed = Number(process.env.FC_SEED ?? 0x5eed0006);
const THREAD_ID = "thr-differential";
const SOURCE_HOST = "host-alpha";
const CREATED_MS = 1_700_000_000_000;
const tempRoots: string[] = [];

afterEach(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir !== undefined) {
			makeWritableRecursive(dir);
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

function makeWritableRecursive(path: string): void {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat === undefined || stat.isSymbolicLink()) return;
	if (stat.isDirectory()) {
		chmodSync(path, 0o700);
		for (const entry of readdirSync(path)) makeWritableRecursive(join(path, entry));
		return;
	}
	chmodSync(path, 0o600);
}

function makeTempRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "hudson-store-differential-"));
	chmodSync(dir, 0o700);
	tempRoots.push(dir);
	return dir;
}

function runner(instance: string): RunnerLockIdentity {
	return { hostId: SOURCE_HOST, runnerInstanceId: instance, runnerVersion: "1.0.0-test" };
}

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
	Effect.runPromise(Effect.scoped(effect));

type Action =
	| {
			readonly _tag: "append";
			readonly conversation: number;
			readonly kind: EntryKind;
			readonly payload: Readonly<Record<string, unknown>>;
			readonly searchText: string | undefined;
	  }
	| { readonly _tag: "branch"; readonly entry: number; readonly setActive: boolean }
	| {
			readonly _tag: "blob";
			readonly bytes: Uint8Array;
			readonly mediaType: string;
			readonly name: string | undefined;
			readonly entry: number;
	  }
	| {
			readonly _tag: "document";
			readonly kind: string;
			readonly revisions: readonly Readonly<Record<string, unknown>>[];
			readonly retire: boolean;
	  }
	| {
			readonly _tag: "request";
			readonly requestId: string;
			readonly state: "pending" | "committed" | "refused";
			readonly result: Readonly<Record<string, unknown>> | null;
	  }
	| { readonly _tag: "title"; readonly title: string | null }
	| {
			readonly _tag: "workspace";
			readonly conversation: number;
			readonly hostPath: string | null;
			readonly repoBranch: string | null;
	  };

const textArb = fc.oneof(
	{ weight: 3, arbitrary: fc.string({ unit: "grapheme", maxLength: 40 }) },
	{ weight: 1, arbitrary: fc.constantFrom("", " ", "\u0000", "  ", "é", "😀👩‍👩‍👧") },
	{ weight: 1, arbitrary: fc.string({ unit: "binary", maxLength: 24 }) },
	{ weight: 1, arbitrary: fc.string({ unit: "grapheme-ascii", minLength: 600, maxLength: 3000 }) },
);

const payloadArb: fc.Arbitrary<Readonly<Record<string, unknown>>> = fc.record({
	text: textArb,
	extra: fc.option(fc.jsonValue({ maxDepth: 2 }), { nil: undefined }),
	n: fc.oneof(fc.integer(), fc.double({ noNaN: true, noDefaultInfinity: true })),
});

const searchWords = ["alpha", "βeta", "ガンマ", "delta", "éclair", "zeta"] as const;

const actionArb: fc.Arbitrary<Action> = fc.oneof(
	{
		weight: 6,
		arbitrary: fc.record({
			_tag: fc.constant("append" as const),
			conversation: fc.nat(),
			kind: fc.constantFrom<EntryKind>(
				"user",
				"assistant",
				"tool_result",
				"system",
				"notice",
				"external",
			),
			payload: payloadArb,
			searchText: fc.option(
				fc
					.array(fc.oneof(fc.constantFrom(...searchWords), textArb), { maxLength: 6 })
					.map((words) => words.join(" ")),
				{ nil: undefined },
			),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			_tag: fc.constant("branch" as const),
			entry: fc.nat(),
			setActive: fc.boolean(),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			_tag: fc.constant("blob" as const),
			bytes: fc.oneof(
				{ weight: 4, arbitrary: fc.uint8Array({ maxLength: 512 }) },
				{ weight: 1, arbitrary: fc.constant(new Uint8Array(0)) },
				{
					weight: 1,
					arbitrary: fc
						.tuple(fc.nat({ max: 255 }), fc.integer({ min: 64 * 1024, max: 300 * 1024 }))
						.map(([byte, length]) => new Uint8Array(length).fill(byte)),
				},
			),
			mediaType: fc.constantFrom("text/plain", "image/png", "application/octet-stream"),
			name: fc.option(fc.string({ unit: "grapheme", minLength: 1, maxLength: 30 }), {
				nil: undefined,
			}),
			entry: fc.nat(),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			_tag: fc.constant("document" as const),
			kind: fc.constantFrom("plan", "notes", "todo"),
			revisions: fc.array(payloadArb, { maxLength: 3 }),
			retire: fc.boolean(),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			_tag: fc.constant("request" as const),
			requestId: fc.string({ unit: "grapheme-ascii", minLength: 1, maxLength: 16 }),
			state: fc.constantFrom("pending" as const, "committed" as const, "refused" as const),
			result: fc.option(payloadArb, { nil: null }),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			_tag: fc.constant("title" as const),
			title: fc.option(textArb, { nil: null }),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			_tag: fc.constant("workspace" as const),
			conversation: fc.nat(),
			hostPath: fc.option(textArb, { nil: null }),
			repoBranch: fc.option(textArb, { nil: null }),
		}),
	},
);

interface Population {
	readonly blobs: readonly string[];
	readonly conversations: readonly number[];
}

const pick = <A>(items: readonly A[], index: number): A | undefined =>
	items.length === 0 ? undefined : items[index % items.length];

function populate(
	journal: ThreadJournalService,
	threadDir: string,
	actions: readonly Action[],
): Effect.Effect<Population, unknown> {
	return Effect.gen(function* () {
		const blobStore = yield* makeBlobStore({ threadDir, connection: journal.connection, journal });
		const conversations: number[] = [1];
		const entries: number[] = [];
		const blobs = new Set<string>();
		const commit = (ops: readonly JournalOp[]) =>
			journal.commitBatch(ops, (applied) => applied.outcomes);
		for (const action of actions) {
			switch (action._tag) {
				case "append": {
					const conversationId = pick(conversations, action.conversation) ?? 1;
					const result = yield* commit([
						{
							_tag: "AppendEntry",
							conversationId,
							kind: action.kind,
							payloadJson: JSON.stringify(action.payload),
							...(action.searchText !== undefined
								? { searchText: action.searchText, truncateSearchText: true }
								: {}),
						},
					]);
					if (result._tag === "Committed") {
						const outcome = result.value[0];
						if (outcome?._tag === "AppendEntry") entries.push(outcome.entryId);
					}
					break;
				}
				case "branch": {
					const parentEntryId = pick(entries, action.entry);
					if (parentEntryId === undefined) break;
					const parent = yield* journal.read((tx) => tx.getEntry(parentEntryId));
					if (parent === undefined) break;
					const result = yield* commit([
						{
							_tag: "CreateConversation",
							parentConversationId: parent.conversation_id,
							parentEntryId,
							setActive: action.setActive,
						},
					]);
					if (result._tag === "Committed") {
						const outcome = result.value[0];
						if (outcome?._tag === "CreateConversation") conversations.push(outcome.conversationId);
					}
					break;
				}
				case "blob": {
					const entryId = pick(entries, action.entry);
					const registered = yield* blobStore.put(
						action.bytes,
						{
							mediaType: action.mediaType,
							origin: "upload",
							...(action.name !== undefined ? { name: action.name } : {}),
						},
						entryId !== undefined ? { entryId, role: "attachment" } : undefined,
					);
					blobs.add(registered.sha256);
					break;
				}
				case "document": {
					const created = yield* commit([
						{
							_tag: "CreateDocument",
							kind: action.kind,
							scopeKind: "thread",
							ownerId: 0,
							isFamily: false,
							historyMode: "rewindable",
							forkMode: "current",
							initialPayloadJson: JSON.stringify({ base: true }),
						},
					]);
					if (created._tag !== "Committed") break;
					const outcome = created.value[0];
					if (outcome?._tag !== "CreateDocument") break;
					for (const revision of action.revisions) {
						yield* commit([
							{
								_tag: "WriteDocRevision",
								documentId: outcome.documentId,
								revKind: "base",
								payloadJson: JSON.stringify(revision),
							},
						]);
					}
					if (action.retire) {
						yield* commit([{ _tag: "RetireDocument", documentId: outcome.documentId }]);
					}
					break;
				}
				case "request": {
					yield* commit([
						{
							_tag: "RecordRequest",
							requestId: action.requestId,
							digest: sha256Hex(new TextEncoder().encode(action.requestId)),
							state: action.state,
							resultJson: action.result === null ? null : JSON.stringify(action.result),
						},
					]);
					break;
				}
				case "title": {
					yield* commit([
						{
							_tag: "UpdateMeta",
							title: action.title,
							titleSource: action.title === null ? null : "owner",
						},
					]);
					break;
				}
				case "workspace": {
					yield* commit([
						{
							_tag: "UpsertWorkspace",
							conversationId: pick(conversations, action.conversation) ?? 1,
							kind: "host",
							hostPath: action.hostPath,
							repoBranch: action.repoBranch,
						},
					]);
					break;
				}
			}
		}
		return { blobs: [...blobs].sort(), conversations };
	});
}

type Dump = Readonly<Record<string, readonly string[]>>;

function normaliseCell(value: unknown): unknown {
	return value instanceof Uint8Array ? `hex:${Buffer.from(value).toString("hex")}` : value;
}

function dumpTables(journal: ThreadJournalService): Effect.Effect<Dump, StoreError> {
	return journal.connection.readQueryOnly((tx) => {
		const tables = tx
			.all<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			)
			.map((row) => row.name);
		const dump: Record<string, readonly string[]> = {};
		for (const table of tables) {
			const rows = tx.all<Record<string, unknown>>(
				`SELECT * FROM "${table.replaceAll('"', '""')}"`,
			);
			dump[table] = rows
				.map((row) =>
					JSON.stringify(
						Object.fromEntries(
							Object.keys(row)
								.sort()
								.map((key) => [key, normaliseCell(row[key])]),
						),
					),
				)
				.sort();
		}
		return dump;
	});
}

interface LogicalView {
	readonly tables: Dump;
	readonly transcript: readonly unknown[];
	readonly search: readonly unknown[];
	readonly blobs: readonly unknown[];
}

function readLogicalView(
	journal: ThreadJournalService,
	threadDir: string,
	population: Population,
): Effect.Effect<LogicalView, unknown> {
	return Effect.gen(function* () {
		const tables = yield* dumpTables(journal);
		const transcriptStore = makeTranscriptStore(journal.connection);
		const transcript: unknown[] = [];
		for (const conversationId of population.conversations) {
			let before: number | undefined;
			for (;;) {
				const page = yield* transcriptStore.readPage({
					conversationId,
					view: "full",
					limit: 200,
					...(before !== undefined ? { before } : {}),
				});
				transcript.push(page.kind === "page" ? page.page : { tooLarge: page.limit });
				if (page.kind !== "page" || !page.hasMore || page.nextBefore === undefined) break;
				before = page.nextBefore;
			}
		}
		const search: unknown[] = [];
		for (const query of searchWords) {
			search.push(yield* transcriptStore.search({ query, limit: 50 }));
		}
		const blobStore = yield* makeBlobStore({ threadDir, connection: journal.connection, journal });
		const blobs: unknown[] = [];
		for (const sha of population.blobs) {
			const read = yield* blobStore.read(sha);
			blobs.push(
				read.status === "available"
					? { ref: read.ref, sha: sha256Hex(read.bytes), bytes: read.bytes.byteLength }
					: read,
			);
		}
		return { tables, transcript, search, blobs };
	});
}

const OPEN_COUNTERS = ["writer_epoch", "open_count"] as const;

function metaOf(view: LogicalView): Record<string, unknown> {
	const rows = view.tables.thread_meta ?? [];
	expect(rows).toHaveLength(1);
	return JSON.parse(rows[0] ?? "{}") as Record<string, unknown>;
}

function expectSameAfterReopens(
	restored: LogicalView,
	original: LogicalView,
	reopens: number,
): void {
	const restoredMeta = metaOf(restored);
	const originalMeta = metaOf(original);
	for (const column of OPEN_COUNTERS) {
		expect(restoredMeta[column]).toBe(Number(originalMeta[column]) + reopens);
	}
	expect(Number(restoredMeta.updated_ms)).toBeGreaterThanOrEqual(Number(originalMeta.updated_ms));
	const strip = (meta: Record<string, unknown>) =>
		JSON.stringify(
			Object.fromEntries(
				Object.entries(meta).filter(
					([key]) => key !== "updated_ms" && !(OPEN_COUNTERS as readonly string[]).includes(key),
				),
			),
		);
	expect(strip(restoredMeta)).toBe(strip(originalMeta));
	const { thread_meta: _restoredMeta, ...restoredTables } = restored.tables;
	const { thread_meta: _originalMeta, ...originalTables } = original.tables;
	expect(restoredTables).toEqual(originalTables);
	expect(restored.transcript).toEqual(original.transcript);
	expect(restored.search).toEqual(original.search);
	expect(restored.blobs).toEqual(original.blobs);
}

interface Exported {
	readonly archivePath: string;
	readonly bytes: Uint8Array;
	readonly manifestSha256: string;
	readonly databaseSha256: string;
}

function exportThread(
	threadDir: string,
	outDir: string,
	label: string,
	blobs: readonly string[],
): Effect.Effect<Exported, unknown> {
	return Effect.gen(function* () {
		const moveExport = makeMoveExportService();
		ensurePrivateDirectorySync(outDir, { recursive: true });
		const copy = yield* moveExport.createColdCopy({
			databasePath: join(threadDir, "thread.sqlite"),
			outputPath: join(outDir, `${label}.sqlite`),
		});
		const memberPaths = new Map<string, string>([["thread.sqlite", copy.path]]);
		const members: ThreadArchiveManifest["members"][number][] = [
			{ name: "thread.sqlite", kind: "database", bytes: copy.bytes, sha256: copy.sha256 },
		];
		for (const sha of blobs) {
			const path = join(threadDir, "blobs", sha.slice(0, 2), sha);
			const size = lstatSync(path).size;
			members.push({ name: `blobs/${sha}`, kind: "blob", bytes: size, sha256: sha });
			memberPaths.set(`blobs/${sha}`, path);
		}
		const archivePath = join(outDir, `${label}.hudson-archive`);
		const written = yield* moveExport.writeThreadArchiveFile(
			archivePath,
			{
				format: "hudson.thread-archive/1",
				threadId: THREAD_ID,
				accountId: "acct-owner",
				migrationId: "export-differential",
				createdMs: CREATED_MS,
				from: { hostId: SOURCE_HOST, placementEpoch: 1, writerEpoch: 1 },
				schemaFloors: [{ component: "hudson.thread", version: 1, min_reader_version: 1 }],
				capabilities: [],
				members,
			},
			memberPaths,
		);
		return {
			archivePath: written.path,
			bytes: new Uint8Array(readFileSync(written.path)),
			manifestSha256: written.manifestSha256,
			databaseSha256: copy.sha256,
		};
	});
}

function importThread(
	archivePath: string,
	home: string,
): Effect.Effect<{ readonly threadDir: string; readonly blobs: readonly string[] }, unknown> {
	return Effect.gen(function* () {
		const moveExport = makeMoveExportService();
		const recovery = makeRecoveryService();
		const stage = join(home, "stage");
		ensurePrivateDirectorySync(stage, { recursive: true });
		const extracted = yield* moveExport.extractThreadArchiveFile(archivePath, stage);
		expect(extracted.manifest.threadId).toBe(THREAD_ID);
		const database = extracted.manifest.members.find((member) => member.kind === "database");
		if (database === undefined) throw new Error("archive lacks a database member");
		const stagedDb = extracted.memberPaths.get(database.name);
		if (stagedDb === undefined) throw new Error("database member was not extracted");
		const verified = yield* recovery.verifyStagedImport({
			databasePath: stagedDb,
			expectedThreadId: THREAD_ID,
			expectedSourceHostId: SOURCE_HOST,
			expectedSnapshotDigest: database.sha256,
		});
		expect(verified.cleanClose).toBe(true);
		const threadDir = join(home, "threads", THREAD_ID);
		ensurePrivateDirectorySync(join(threadDir, "blobs"), { recursive: true });
		writeFileSync(join(threadDir, "thread.sqlite"), readFileSync(verified.databasePath), {
			mode: 0o600,
		});
		const blobs: string[] = [];
		for (const member of extracted.manifest.members) {
			if (member.kind !== "blob") continue;
			const path = extracted.memberPaths.get(member.name);
			if (path === undefined) throw new Error(`blob member ${member.name} was not extracted`);
			const published = publishContentAddressedSync(
				join(threadDir, "blobs"),
				new Uint8Array(readFileSync(path)),
			);
			expect(published.sha256).toBe(member.sha256);
			expect(published.size).toBe(member.bytes);
			blobs.push(member.sha256);
		}
		return { threadDir, blobs };
	});
}

async function failureOf<A, E>(effect: Effect.Effect<A, E>): Promise<E> {
	const exit = await Effect.runPromiseExit(effect);
	if (Exit.isSuccess(exit)) throw new Error("expected failure, got success");
	const failure = Cause.findErrorOption(exit.cause);
	if (Option.isNone(failure))
		throw new Error(`expected typed failure: ${Cause.pretty(exit.cause)}`);
	return failure.value;
}

function buildSource(
	root: string,
	actions: readonly Action[],
): Promise<{
	readonly sourceDir: string;
	readonly population: Population;
	readonly view: LogicalView;
}> {
	const sourceDir = join(root, "source", "threads", THREAD_ID);
	return run(
		Effect.gen(function* () {
			const journal = yield* openThreadJournal({
				directory: sourceDir,
				runner: runner("source"),
				init: {
					threadId: THREAD_ID,
					accountId: "acct-owner",
					kind: "direct",
					lifecycle: "active",
					title: "Differential",
					titleSource: "auto",
					projectId: null,
					staffId: null,
					role: "assistant",
					compactionProfile: "default",
					accessJson: JSON.stringify({ privacy: "normal" }),
					hostId: SOURCE_HOST,
					placementEpoch: 1,
					placementState: "active",
					createdMs: CREATED_MS,
				},
			});
			const population = yield* populate(journal, sourceDir, actions);
			const view = yield* readLogicalView(journal, sourceDir, population);
			yield* journal.finish;
			return { sourceDir, population, view };
		}),
	);
}

function viewRestored(
	threadDir: string,
	population: Population,
	instance: string,
): Promise<LogicalView> {
	return run(
		Effect.gen(function* () {
			const journal = yield* openThreadJournal({
				directory: threadDir,
				runner: runner(instance),
				create: false,
			});
			const view = yield* readLogicalView(journal, threadDir, population);
			yield* journal.finish;
			return view;
		}),
	);
}

async function roundTrip(actions: readonly Action[]): Promise<void> {
	const root = makeTempRoot();
	const source = await buildSource(root, actions);
	const blobs = source.population.blobs;

	const first = await run(exportThread(source.sourceDir, join(root, "out-a"), "first", blobs));
	const second = await run(exportThread(source.sourceDir, join(root, "out-b"), "second", blobs));
	expect(second.databaseSha256).toBe(first.databaseSha256);
	expect(second.manifestSha256).toBe(first.manifestSha256);
	expect(Buffer.from(second.bytes).equals(Buffer.from(first.bytes))).toBe(true);

	const imported = await run(importThread(first.archivePath, join(root, "home-b")));
	expect(imported.blobs).toEqual(blobs);
	const importedView = await viewRestored(imported.threadDir, source.population, "restored");
	expectSameAfterReopens(importedView, source.view, 1);

	const reexport = await run(
		exportThread(imported.threadDir, join(root, "out-c"), "reexport", imported.blobs),
	);
	const reimported = await run(importThread(reexport.archivePath, join(root, "home-c")));
	expect(reimported.blobs).toEqual(blobs);
	const reimportedView = await viewRestored(
		reimported.threadDir,
		source.population,
		"restored-again",
	);
	expectSameAfterReopens(reimportedView, source.view, 2);
}

type Tamper =
	| { readonly _tag: "flip"; readonly offset: number; readonly mask: number }
	| { readonly _tag: "truncate"; readonly keep: number };

const tamperArb: fc.Arbitrary<Tamper> = fc.oneof(
	{
		weight: 5,
		arbitrary: fc.record({
			_tag: fc.constant("flip" as const),
			offset: fc.nat(),
			mask: fc.integer({ min: 1, max: 255 }),
		}),
	},
	{ weight: 1, arbitrary: fc.record({ _tag: fc.constant("truncate" as const), keep: fc.nat() }) },
);

function applyTamper(original: Uint8Array, tamper: Tamper): Uint8Array {
	if (tamper._tag === "truncate") return original.slice(0, tamper.keep % original.byteLength);
	const copy = new Uint8Array(original);
	const offset = tamper.offset % copy.byteLength;
	copy[offset] = (copy[offset] ?? 0) ^ tamper.mask;
	return copy;
}

describe("store export → import differential", () => {
	test("arbitrary thread contents survive archive export and import into a fresh home", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(actionArb, { minLength: 0, maxLength: 16 }), roundTrip),
			{ seed, numRuns: Number(process.env.FC_RUNS ?? 8), endOnFailure: true },
		);
	}, 120_000);

	test("a tampered archive never yields members that disagree with the exported thread", async () => {
		const root = makeTempRoot();
		const source = await buildSource(root, [
			{
				_tag: "append",
				conversation: 0,
				kind: "user",
				payload: { text: "tamper target ガンマ", n: 1 },
				searchText: "alpha ガンマ",
			},
			{
				_tag: "blob",
				bytes: new TextEncoder().encode("attachment bytes ".repeat(64)),
				mediaType: "text/plain",
				name: "note.txt",
				entry: 0,
			},
			{
				_tag: "blob",
				bytes: new Uint8Array(0),
				mediaType: "text/plain",
				name: undefined,
				entry: 0,
			},
		]);
		const exported = await run(
			exportThread(source.sourceDir, join(root, "out"), "tamper", source.population.blobs),
		);
		const extractOk = await run(
			makeMoveExportService().extractThreadArchiveFile(
				exported.archivePath,
				join(root, "pristine", "out"),
			),
		);
		const pristine = new Map(
			[...extractOk.memberPaths].map(([name, path]) => [name, readFileSync(path)] as const),
		);

		const wrongDigest = await failureOf(
			makeRecoveryService().verifyStagedImport({
				databasePath: extractOk.memberPaths.get("thread.sqlite") ?? "",
				expectedThreadId: THREAD_ID,
				expectedSnapshotDigest: sha256Hex(new TextEncoder().encode("not the exported database")),
			}),
		);
		expect(wrongDigest).toBeInstanceOf(StoreError);
		expect((wrongDigest as StoreError).code).toBe("snapshot_digest_mismatch");

		const wrongThread = await failureOf(
			makeRecoveryService().verifyStagedImport({
				databasePath: extractOk.memberPaths.get("thread.sqlite") ?? "",
				expectedThreadId: "thr-someone-else",
			}),
		);
		expect((wrongThread as StoreError).code).toBe("staged_import_thread_mismatch");

		let attempt = 0;
		await fc.assert(
			fc.asyncProperty(tamperArb, async (tamper) => {
				attempt += 1;
				const tampered = applyTamper(exported.bytes, tamper);
				const caseDir = join(root, `case-${attempt}`);
				ensurePrivateDirectorySync(caseDir, { recursive: true });
				const archivePath = join(caseDir, "tampered.hudson-archive");
				writeFileSync(archivePath, tampered, { mode: 0o600 });
				const outputParent = join(caseDir, "extract");
				const outputDir = join(outputParent, "out");
				const exit = await Effect.runPromiseExit(
					makeMoveExportService().extractThreadArchiveFile(archivePath, outputDir),
				);
				if (Exit.isFailure(exit)) {
					const failure = Cause.findErrorOption(exit.cause);
					expect(Option.isSome(failure) && failure.value instanceof StoreError).toBe(true);
					expect(lstatSync(outputDir, { throwIfNoEntry: false })).toBeUndefined();
					expect(
						lstatSync(outputParent, { throwIfNoEntry: false }) === undefined ||
							readdirSync(outputParent).length === 0,
					).toBe(true);
					return;
				}
				const extracted = exit.value;
				for (const member of extracted.manifest.members) {
					const path = extracted.memberPaths.get(member.name);
					expect(path).toBeDefined();
					const bytes = readFileSync(path ?? "");
					expect(bytes.byteLength).toBe(member.bytes);
					expect(sha256Hex(new Uint8Array(bytes))).toBe(member.sha256);
				}
				if (extracted.manifestSha256 === exported.manifestSha256) {
					expect(extracted.manifest).toEqual(extractOk.manifest);
					for (const [name, bytes] of pristine) {
						expect(readFileSync(extracted.memberPaths.get(name) ?? "").equals(bytes)).toBe(true);
					}
				}
			}),
			{
				seed,
				numRuns: 60,
				endOnFailure: true,
				examples: [
					[{ _tag: "flip", offset: exported.bytes.byteLength - 1, mask: 0x01 }],
					[{ _tag: "flip", offset: 0, mask: 0x20 }],
					[{ _tag: "truncate", keep: exported.bytes.byteLength - 1 }],
				],
			},
		);
	}, 60_000);
});
