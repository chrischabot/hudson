import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	chmodSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalBytes, canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { generateHpkeKeyPair } from "@hudson/protocol/hpke";
import { ConversationId } from "@hudson/protocol/ids";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
	ACTIVATION_INTENT_FILENAME,
	acquireFileLock,
	acquireThreadLock,
	ensurePrivateDirectorySync,
	escapeFts5Query,
	FenceSupersededError,
	FutureSchemaVersionError,
	IsolatedReaderError,
	isDatabaseOpenInProcess,
	type JournalCommitEvent,
	type JournalOp,
	LockHeldError,
	makeBlobStore,
	makeCopyService,
	makeIsolatedReaderService,
	makeMoveExportService,
	makeRecoveryService,
	makeTranscriptStore,
	openSqliteDatabase,
	openThreadJournal,
	QUARANTINE_EVIDENCE_FILENAME,
	type RunnerLockIdentity,
	resolveBlobPath,
	SEARCH_SNIPPET_TOKENS,
	SNAPSHOT_CONTAINER_MAGIC,
	type SnapshotContainerManifest,
	StoreError,
	THREAD_ARCHIVE_MAGIC,
	type ThreadArchiveManifest,
	type ThreadInitMeta,
	UnsupportedCapabilityError,
} from "../src/index.ts";

const STORE_INDEX_URL = new URL("../src/index.ts", import.meta.url).href;
const TEXT_ENCODER = new TextEncoder();
const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `hudson-store-${prefix}-`));
	chmodSync(dir, 0o700);
	tempRoots.push(dir);
	return dir;
}

function makeWritableRecursive(dir: string): void {
	let stat: ReturnType<typeof lstatSync> | undefined;
	try {
		stat = lstatSync(dir);
	} catch {
		return;
	}
	if (stat.isSymbolicLink()) return;
	if (stat.isDirectory()) {
		try {
			chmodSync(dir, 0o700);
		} catch {}
		for (const entry of readdirSync(dir)) {
			makeWritableRecursive(join(dir, entry));
		}
		return;
	}
	try {
		chmodSync(dir, 0o600);
	} catch {}
}

afterEach(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir) {
			makeWritableRecursive(dir);
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

function makeRunner(hostId = "host-alpha", instance = "runner-1"): RunnerLockIdentity {
	return {
		hostId,
		runnerInstanceId: instance,
		runnerVersion: "1.0.0-test",
	};
}

function makeInitMeta(threadId: string, overrides: Partial<ThreadInitMeta> = {}): ThreadInitMeta {
	return {
		threadId,
		accountId: "acct-owner",
		kind: "direct",
		lifecycle: "active",
		title: `Thread ${threadId}`,
		titleSource: "auto",
		projectId: null,
		staffId: null,
		role: "assistant",
		compactionProfile: "default",
		accessJson: JSON.stringify({ privacy: "normal" }),
		hostId: "host-alpha",
		placementEpoch: 1,
		placementState: "active",
		createdMs: 1_700_000_000_000,
		...overrides,
	};
}

function runEffect<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
	return Effect.runPromise(effect);
}

function runScoped<A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> {
	return Effect.runPromise(Effect.scoped(effect));
}

async function runExpectFailure<A, E>(effect: Effect.Effect<A, E>): Promise<E> {
	const exit = await Effect.runPromiseExit(effect);
	if (Exit.isSuccess(exit)) {
		throw new Error(`Expected failure exit, received success: ${JSON.stringify(exit.value)}`);
	}
	const failure = Cause.findErrorOption(exit.cause);
	if (Option.isNone(failure)) {
		throw new Error(`Expected typed failure, received defect: ${Cause.pretty(exit.cause)}`);
	}
	return failure.value;
}

async function runScopedExpectFailure<A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<E> {
	return runExpectFailure(Effect.scoped(effect));
}

async function generateEd25519KeyPair(): Promise<{
	readonly privateKeyDer: Uint8Array;
	readonly publicKeyDer: Uint8Array;
}> {
	const generated = (await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const pkcs8 = await crypto.subtle.exportKey("pkcs8", generated.privateKey);
	const spki = await crypto.subtle.exportKey("spki", generated.publicKey);
	return {
		privateKeyDer: new Uint8Array(pkcs8),
		publicKeyDer: new Uint8Array(spki),
	};
}

function readContainerEnvelope(
	container: Uint8Array,
	magic: Uint8Array,
): { readonly manifest: Record<string, unknown>; readonly body: Uint8Array } {
	const view = new DataView(container.buffer, container.byteOffset, container.byteLength);
	const manifestLen = view.getUint32(magic.byteLength, false);
	const manifestStart = magic.byteLength + 4;
	const manifestEnd = manifestStart + manifestLen;
	const manifest = JSON.parse(
		new TextDecoder().decode(container.subarray(manifestStart, manifestEnd)),
	) as Record<string, unknown>;
	return {
		manifest,
		body: container.subarray(manifestEnd),
	};
}

function rebuildContainerEnvelope(
	magic: Uint8Array,
	manifest: Record<string, unknown>,
	body: Uint8Array,
): Uint8Array {
	const manifestBytes = canonicalBytes(manifest);
	const out = new Uint8Array(magic.byteLength + 4 + manifestBytes.byteLength + body.byteLength);
	out.set(magic, 0);
	new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(
		magic.byteLength,
		manifestBytes.byteLength,
		false,
	);
	out.set(manifestBytes, magic.byteLength + 4);
	out.set(body, magic.byteLength + 4 + manifestBytes.byteLength);
	return out;
}

describe("Group 1: ThreadJournal v1 durability, lineage, FTS5, interactions, documents & fencing", () => {
	test("creates fresh thread.sqlite at 0600, commits all 20 JournalOp kinds atomically, and reopens cleanly", async () => {
		const root = makeTempDir("journal-20op");
		const threadDir = join(root, "thr-batch20");
		const blobBytes = TEXT_ENCODER.encode("durability-blob-payload-v1");
		const blobSha = sha256Hex(blobBytes);

		const commitResult = await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-batch20"),
				});

				const dbPath = join(threadDir, "thread.sqlite");
				expect(lstatSync(dbPath).mode & 0o7777).toBe(0o600);
				for (const suffix of ["-wal", "-shm"]) {
					const st = lstatSync(`${dbPath}${suffix}`, { throwIfNoEntry: false });
					if (st) {
						expect(st.mode & 0o7777).toBe(0o600);
					}
				}

				const ops: readonly JournalOp[] = [
					{
						_tag: "RecordRequest",
						requestId: "req-batch-20",
						digest: sha256Hex(TEXT_ENCODER.encode("batch20")),
						state: "committed",
						resultJson: JSON.stringify({ ok: true }),
					},
					{
						_tag: "AppendEntry",
						conversationId: 1,
						kind: "user",
						headEntryId: "self",
						payloadJson: JSON.stringify({ text: "hello batch 20" }),
						searchText: "hello batch 20 root prompt",
					},
					{
						_tag: "CreateConversation",
						parentConversationId: 1,
						parentEntryId: 2,
						setActive: true,
					},
					{
						_tag: "UpsertWorkspace",
						conversationId: 3,
						kind: "git",
						hostPath: "/workspace/hudson",
						repoUrl: "https://example.invalid/hudson.git",
						repoCommit: "0123456789abcdef0123456789abcdef01234567",
						repoBranch: "main",
					},
					{
						_tag: "UpsertBranch",
						conversationId: 3,
						parentConversationId: 1,
						parentEntryId: 2,
						label: "branch-20",
						shadowCommitSha: "fedcba9876543210fedcba9876543210fedcba98",
					},
					{
						_tag: "UpsertTask",
						conversationId: 3,
						kind: "hudson.tool",
						status: "running",
						phase: "execute",
						inputJson: JSON.stringify({ tool: "shell" }),
						checkpointJson: JSON.stringify({ step: 1 }),
					},
					{
						_tag: "SubmitInput",
						conversationId: 3,
						requestId: "sub-batch-20",
						kind: "input",
						payloadJson: JSON.stringify({ text: "run verification" }),
					},
					{
						_tag: "SettleSubmissions",
						submissionIds: [5],
						status: "settled",
						placedEntryId: 2,
						settledAnswerEntryId: 2,
						outcomeJson: JSON.stringify({ done: true }),
					},
					{
						_tag: "CreateDocument",
						kind: "hudson.notes",
						scopeKind: "conversation",
						ownerId: 3,
						isFamily: false,
						historyMode: "rewindable",
						forkMode: "as_of",
						initialPayloadJson: JSON.stringify({ v: 1 }),
					},
					{
						_tag: "WriteDocRevision",
						documentId: 6,
						revKind: "delta",
						payloadJson: JSON.stringify({ patch: "v2" }),
					},
					{
						_tag: "RetireDocument",
						documentId: 6,
					},
					{
						_tag: "ParkToolWithInteraction",
						taskId: 4,
						phase: "parked",
						interaction: {
							id: "int-batch-20",
							conversationId: 3,
							kind: "decision",
							audience: "owner",
							toolCallId: "tc-20",
							urgency: "normal",
							payloadJson: JSON.stringify({ q: "Proceed?" }),
							payloadDigest: sha256Hex(TEXT_ENCODER.encode("Proceed?")),
							questionDigest: sha256Hex(TEXT_ENCODER.encode("Proceed?")),
						},
					},
					{
						_tag: "AnswerInteractionCas",
						interactionId: "int-batch-20",
						answerId: "ans-batch-20",
						expectedRevision: 1,
						resolutionJson: JSON.stringify({ approved: true }),
						resolvedBy: "owner",
						resolvedVia: "cli",
						unparkTask: true,
					},
					{
						_tag: "TransitionTask",
						taskId: 4,
						expectedStatus: "queued",
						status: "completed",
						phase: "finish",
						resultJson: JSON.stringify({ ok: true }),
					},
					{
						_tag: "RecordUsageAttempt",
						conversationId: 3,
						taskId: 4,
						attempt: 1,
						settlementKey: "settle-20",
						providerId: "chatgpt",
						modelId: "gpt-5",
						outcome: "completed",
						inputTokens: 120,
						outputTokens: 45,
						cachedTokens: 0,
						reasoningTokens: null,
					},
					{
						_tag: "RecordCommand",
						cmdId: "cmd-batch-20",
						conversationId: 3,
						taskId: 4,
						callId: "tc-20",
						mode: "shell",
						hostId: "host-alpha",
						startedMs: 1_700_000_000_100,
						state: "exited",
						exitCode: 0,
						endedMs: 1_700_000_000_200,
						outBytes: 12,
					},
					{
						_tag: "UpdateContext",
						conversationId: 3,
						prefixEpoch: 2,
						lastInputTokens: 120,
						incrementCompactions: true,
						lastCompactionMethod: "summary",
					},
					{
						_tag: "UpdateMeta",
						title: "All 20 Ops Committed",
						titleSource: "owner",
						activeConversationId: 3,
						pinned: true,
						pinOrderKey: "001",
					},
					{
						_tag: "RecordEvent",
						kind: "batch20_verified",
						detailJson: JSON.stringify({ ops: 20 }),
					},
					{
						_tag: "AttachBlobRef",
						entryId: 2,
						role: "attachment",
						blob: {
							sha256: blobSha,
							bytes: blobBytes.byteLength,
							mediaType: "text/plain",
							name: "note.txt",
							origin: "upload",
						},
					},
				];

				const committed = yield* journal.commitBatch(ops, (applied) => ({
					batchSeq: applied.batchSeq,
					count: applied.outcomes.length,
					tags: applied.outcomes.map((o) => o._tag),
				}));

				yield* journal.finish;
				return committed;
			}),
		);

		expect(commitResult._tag).toBe("Committed");
		if (commitResult._tag === "Committed") {
			expect(commitResult.acceptedCount).toBe(20);
			expect(commitResult.value.count).toBe(20);
		}

		const verified = await runScoped(
			Effect.gen(function* () {
				const reopened = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					create: false,
				});
				const snapshot = yield* reopened.read((tx) => ({
					meta: tx.getMeta(),
					conv3: tx.getConversation(3),
					entry2: tx.getEntry(2),
					task4: tx.getTask(4),
					sub5: tx.getSubmission(3, "sub-batch-20"),
					interaction: tx.getInteraction("int-batch-20"),
					usage: tx.getUsageBySettlementKey("settle-20"),
					context: tx.getContext(3),
					request: tx.getRequest("req-batch-20"),
					cmd: tx.get<{ readonly cmd_id: string; readonly exit_code: number }>(
						"SELECT cmd_id, exit_code FROM thread_commands WHERE cmd_id = ?",
						"cmd-batch-20",
					),
					workspace: tx.get<{ readonly repo_branch: string }>(
						"SELECT repo_branch FROM thread_workspaces WHERE conversation_id = ?",
						3,
					),
					branch: tx.get<{ readonly label: string }>(
						"SELECT label FROM thread_branches WHERE conversation_id = ?",
						3,
					),
					blobRef: tx.get<{ readonly sha256: string }>(
						"SELECT sha256 FROM thread_blob_refs WHERE entry_id = ? AND role = ?",
						2,
						"attachment",
					),
					docRow: tx.get<{ readonly id: number; readonly retired_seq: number | null }>(
						"SELECT id, retired_seq FROM thread_documents WHERE id = ?",
						6,
					),
					eventCount: tx.get<{ readonly n: number }>(
						"SELECT count(*) AS n FROM thread_events WHERE kind = 'batch20_verified'",
					),
				}));
				const metaFlags = {
					wasCleanClose: reopened.wasCleanClose,
					preflightStatus: reopened.preflightStatus,
					writerEpoch: reopened.writerEpoch,
				};
				yield* reopened.finish;
				return { metaFlags, snapshot };
			}),
		);

		expect(verified.metaFlags).toEqual({
			wasCleanClose: true,
			preflightStatus: "clean",
			writerEpoch: 2,
		});
		expect(verified.snapshot.meta.title).toBe("All 20 Ops Committed");
		expect(verified.snapshot.meta.active_conversation_id).toBe(3);
		expect(verified.snapshot.meta.pinned).toBe(1);
		expect(verified.snapshot.conv3?.parent_entry_id).toBe(2);
		expect(verified.snapshot.entry2?.kind).toBe("user");
		expect(verified.snapshot.task4?.status).toBe("completed");
		expect(verified.snapshot.sub5?.status).toBe("settled");
		expect(verified.snapshot.interaction?.status).toBe("answered");
		expect(verified.snapshot.usage?.cached_tokens).toBe(0);
		expect(verified.snapshot.usage?.reasoning_tokens).toBeNull();
		expect(verified.snapshot.context?.prefix_epoch).toBe(2);
		expect(verified.snapshot.context?.compactions).toBe(1);
		expect(verified.snapshot.request?.state).toBe("committed");
		expect(verified.snapshot.cmd?.exit_code).toBe(0);
		expect(verified.snapshot.workspace?.repo_branch).toBe("main");
		expect(verified.snapshot.branch?.label).toBe("branch-20");
		expect(verified.snapshot.blobRef?.sha256).toBe(blobSha);
		expect(verified.snapshot.docRow?.retired_seq).not.toBeNull();
		expect(verified.snapshot.eventCount?.n).toBe(1);
	});

	test("enforces FutureSchemaVersionError and UnsupportedCapabilityError including Object.hasOwn prototype keys", async () => {
		const root = makeTempDir("schema-gates");
		const threadDir = join(root, "thr-gates");
		const dbPath = join(threadDir, "thread.sqlite");

		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-gates"),
				});
				yield* journal.finish;
			}),
		);

		await runScoped(
			Effect.gen(function* () {
				const conn = yield* openSqliteDatabase(dbPath, "safe", { create: false });
				yield* conn.writeImmediate((tx) => {
					tx.run(
						"UPDATE hudson_schema SET min_reader_version = 99 WHERE component = 'hudson.thread'",
					);
				});
				yield* conn.close;
			}),
		);

		const futureErr = await runScopedExpectFailure(
			openThreadJournal({ directory: threadDir, runner: makeRunner(), create: false }),
		);
		expect(futureErr).toBeInstanceOf(FutureSchemaVersionError);
		if (futureErr instanceof FutureSchemaVersionError) {
			expect(futureErr.component).toBe("hudson.thread");
			expect(futureErr.minReaderVersion).toBe(99);
			expect(futureErr.supportedVersion).toBe(2);
		}

		for (const badCapability of ["hudson.future.v2", "constructor", "__proto__"]) {
			await runScoped(
				Effect.gen(function* () {
					const conn = yield* openSqliteDatabase(dbPath, "safe", { create: false });
					yield* conn.writeImmediate((tx) => {
						tx.run(
							"UPDATE hudson_schema SET min_reader_version = 1 WHERE component = 'hudson.thread'",
						);
						tx.run("DELETE FROM thread_capabilities");
						tx.run(
							"INSERT INTO thread_capabilities(name, min_version) VALUES (?, ?)",
							badCapability,
							1,
						);
					});
					yield* conn.close;
				}),
			);

			const capErr = await runScopedExpectFailure(
				openThreadJournal({ directory: threadDir, runner: makeRunner(), create: false }),
			);
			expect(capErr).toBeInstanceOf(UnsupportedCapabilityError);
			if (capErr instanceof UnsupportedCapabilityError) {
				expect(capErr.capability).toBe(badCapability);
				expect(capErr.minVersion).toBe(1);
			}
		}
	});

	test("enforces FenceSupersededError on external epoch/placement drift and allows own active -> quiescing -> released -> finish", async () => {
		const root = makeTempDir("fencing");

		const dirEpoch = join(root, "thr-epoch");
		const epochErr = await runScopedExpectFailure(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: dirEpoch,
					runner: makeRunner(),
					init: makeInitMeta("thr-epoch"),
				});
				yield* journal.connection.writeImmediate(
					(tx) => {
						tx.run("UPDATE thread_meta SET writer_epoch = writer_epoch + 1 WHERE singleton = 1");
					},
					{ skipDefaultFence: true },
				);
				return yield* journal.commitBatch(
					[{ _tag: "RecordEvent", kind: "should_fail", detailJson: "{}" }],
					() => true,
				);
			}),
		);
		expect(epochErr).toBeInstanceOf(FenceSupersededError);
		if (epochErr instanceof FenceSupersededError) {
			expect(epochErr.expectedWriterEpoch).toBe(1);
			expect(epochErr.actualWriterEpoch).toBe(2);
		}

		const dirPlacement = join(root, "thr-placement");
		const placementErr = await runScopedExpectFailure(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: dirPlacement,
					runner: makeRunner(),
					init: makeInitMeta("thr-placement"),
				});
				yield* journal.connection.writeImmediate(
					(tx) => {
						tx.run(
							"UPDATE thread_meta SET placement_epoch = placement_epoch + 1, placement_state = 'migrating' WHERE singleton = 1",
						);
					},
					{ skipDefaultFence: true },
				);
				return yield* journal.commitBatch(
					[{ _tag: "RecordEvent", kind: "should_fail", detailJson: "{}" }],
					() => true,
				);
			}),
		);
		expect(placementErr).toBeInstanceOf(FenceSupersededError);
		if (placementErr instanceof FenceSupersededError) {
			expect(placementErr.expectedPlacementEpoch).toBe(1);
			expect(placementErr.actualPlacementEpoch).toBe(2);
		}

		const dirMove = join(root, "thr-own-move");
		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: dirMove,
					runner: makeRunner(),
					init: makeInitMeta("thr-own-move"),
				});

				const quiesce = yield* journal.commitBatch(
					[{ _tag: "UpdateMeta", placementState: "quiescing" }],
					() => journal.placementState(),
				);
				expect(quiesce._tag).toBe("Committed");
				expect(journal.placementState()).toBe("quiescing");

				const release = yield* journal.commitBatch(
					[{ _tag: "UpdateMeta", placementState: "released" }],
					() => true,
				);
				expect(release._tag).toBe("Committed");
				expect(journal.placementState()).toBe("released");

				const afterRelease = yield* Effect.exit(
					journal.commitBatch(
						[{ _tag: "RecordEvent", kind: "after_release", detailJson: "{}" }],
						() => true,
					),
				);
				expect(Exit.isFailure(afterRelease)).toBe(true);
				if (Exit.isFailure(afterRelease)) {
					const err = Cause.findErrorOption(afterRelease.cause);
					expect(Option.isSome(err) && err.value instanceof FenceSupersededError).toBe(true);
				}

				yield* journal.finish;
			}),
		);

		const finalMeta = await runScoped(
			Effect.gen(function* () {
				const conn = yield* openSqliteDatabase(join(dirMove, "thread.sqlite"), "safe", {
					create: false,
				});
				const row = yield* conn.readQueryOnly((tx) =>
					tx.get<{ readonly placement_state: string; readonly clean_close: number }>(
						"SELECT placement_state, clean_close FROM thread_meta WHERE singleton = 1",
					),
				);
				yield* conn.close;
				return row;
			}),
		);
		expect(finalMeta).toEqual({ placement_state: "released", clean_close: 1 });

		const releasedOpenErr = await runScopedExpectFailure(
			openThreadJournal({
				directory: dirMove,
				runner: makeRunner(),
				create: false,
			}),
		);
		expect(releasedOpenErr).toBeInstanceOf(FenceSupersededError);
		expect(
			lstatSync(join(dirMove, "thread.sqlite-wal"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(
			lstatSync(join(dirMove, "thread.sqlite-shm"), { throwIfNoEntry: false }),
		).toBeUndefined();

		const dirHostOwned = join(root, "thr-host-a-active");
		await runScoped(
			Effect.gen(function* () {
				const j = yield* openThreadJournal({
					directory: dirHostOwned,
					runner: makeRunner("host-a", "runner-a"),
					init: makeInitMeta("thr-host-a-active", { hostId: "host-a" }),
				});
				yield* j.finish;
			}),
		);
		const wrongHostActiveErr = await runScopedExpectFailure(
			openThreadJournal({
				directory: dirHostOwned,
				runner: makeRunner("host-b", "runner-b"),
				create: false,
			}),
		);
		expect(wrongHostActiveErr).toBeInstanceOf(FenceSupersededError);
		expect(
			lstatSync(join(dirHostOwned, "thread.sqlite-wal"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(
			lstatSync(join(dirHostOwned, "thread.sqlite-shm"), { throwIfNoEntry: false }),
		).toBeUndefined();

		const dirEmptyMismatched = join(root, "thr-empty-mismatch");
		ensurePrivateDirectorySync(dirEmptyMismatched, { recursive: true });
		const emptyDbPath = join(dirEmptyMismatched, "thread.sqlite");
		writeFileSync(emptyDbPath, new Uint8Array(0));
		chmodSync(emptyDbPath, 0o600);
		const emptyMismatchErr = await runScopedExpectFailure(
			openThreadJournal({
				directory: dirEmptyMismatched,
				runner: makeRunner("host-a", "runner-a"),
				init: makeInitMeta("thr-empty-mismatch", { hostId: "host-b" }),
			}),
		);
		expect(emptyMismatchErr).toBeInstanceOf(FenceSupersededError);
		expect(lstatSync(emptyDbPath).size).toBe(0);
		expect(
			lstatSync(join(dirEmptyMismatched, "thread.sqlite-wal"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(
			lstatSync(join(dirEmptyMismatched, "thread.sqlite-shm"), { throwIfNoEntry: false }),
		).toBeUndefined();

		const emptyNoInitErr = await runScopedExpectFailure(
			openThreadJournal({
				directory: dirEmptyMismatched,
				runner: makeRunner("host-a", "runner-a"),
				create: false,
			}),
		);
		expect(emptyNoInitErr).toBeInstanceOf(StoreError);
		if (emptyNoInitErr instanceof StoreError) {
			expect(emptyNoInitErr.code).toBe("uninitialized_thread_db");
		}
		expect(lstatSync(emptyDbPath).size).toBe(0);
	});

	test("replays AnswerInteractionCas receipts durably across reopen without key collision and refuses reserved request prefix", async () => {
		const root = makeTempDir("interaction-cas");
		const threadDir = join(root, "thr-cas");

		const firstPass = await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-cas"),
				});

				const reservedRefusal = yield* journal.commitBatch(
					[
						{
							_tag: "RecordRequest",
							requestId: "__hudson_interaction_answer__:spoofed",
							digest: sha256Hex(TEXT_ENCODER.encode("spoof")),
							state: "committed",
						},
					],
					() => true,
				);
				expect(reservedRefusal._tag).toBe("PartialPrefix");
				if (reservedRefusal._tag === "PartialPrefix") {
					expect(reservedRefusal.reason.code).toBe("invalid_op");
				}

				const taskCommit = yield* journal.commitBatch(
					[
						{
							_tag: "UpsertTask",
							conversationId: 1,
							kind: "hudson.tool",
							status: "running",
							phase: "execute",
							inputJson: JSON.stringify({ tool: "confirm" }),
							checkpointJson: JSON.stringify({}),
						},
					],
					(applied) => {
						const out = applied.outcomes[0];
						return out?._tag === "UpsertTask" ? out.taskId : -1;
					},
				);
				expect(taskCommit._tag).toBe("Committed");
				const taskId = taskCommit._tag === "Committed" ? taskCommit.value : -1;

				const pairA = yield* journal.commitBatch(
					[
						{
							_tag: "ParkToolWithInteraction",
							taskId,
							phase: "parked",
							interaction: {
								id: "i",
								conversationId: 1,
								kind: "decision",
								audience: "owner",
								toolCallId: "tc-a",
								urgency: "normal",
								payloadJson: JSON.stringify({ q: "A" }),
								payloadDigest: sha256Hex(TEXT_ENCODER.encode("A")),
								questionDigest: sha256Hex(TEXT_ENCODER.encode("A")),
							},
						},
						{
							_tag: "AnswerInteractionCas",
							interactionId: "i",
							answerId: "1:2",
							expectedRevision: 1,
							resolutionJson: JSON.stringify({ choice: "yes-a" }),
							resolvedBy: "owner",
							resolvedVia: "cli",
							unparkTask: true,
						},
					],
					(applied) => applied.outcomes[1],
				);
				expect(pairA._tag).toBe("Committed");

				const pairB = yield* journal.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId,
							expectedStatus: "queued",
							status: "running",
							phase: "execute",
						},
						{
							_tag: "ParkToolWithInteraction",
							taskId,
							phase: "parked",
							interaction: {
								id: "i:1",
								conversationId: 1,
								kind: "decision",
								audience: "owner",
								toolCallId: "tc-b",
								urgency: "normal",
								payloadJson: JSON.stringify({ q: "B" }),
								payloadDigest: sha256Hex(TEXT_ENCODER.encode("B")),
								questionDigest: sha256Hex(TEXT_ENCODER.encode("B")),
							},
						},
						{
							_tag: "AnswerInteractionCas",
							interactionId: "i:1",
							answerId: "2",
							expectedRevision: 1,
							resolutionJson: JSON.stringify({ choice: "yes-b" }),
							resolvedBy: "owner",
							resolvedVia: "web",
							unparkTask: true,
						},
					],
					(applied) => applied.outcomes[2],
				);
				expect(pairB._tag).toBe("Committed");

				const conflict = yield* journal.commitBatch(
					[
						{
							_tag: "AnswerInteractionCas",
							interactionId: "i",
							answerId: "1:2",
							resolutionJson: JSON.stringify({ choice: "tampered" }),
							resolvedBy: "owner",
							resolvedVia: "cli",
						},
					],
					() => true,
				);
				expect(conflict._tag).toBe("PartialPrefix");
				if (conflict._tag === "PartialPrefix") {
					expect(conflict.reason.code).toBe("idempotency_conflict");
				}

				const receiptCount = yield* journal.read(
					(tx) =>
						tx.get<{ readonly n: number }>(
							"SELECT count(*) AS n FROM thread_requests WHERE request_id GLOB '__hudson_interaction_answer__:*'",
						)?.n ?? 0,
				);

				yield* journal.finish;
				return { taskId, receiptCount };
			}),
		);

		expect(firstPass.receiptCount).toBe(2);

		const replays = await runScoped(
			Effect.gen(function* () {
				const reopened = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					create: false,
				});
				const replayA = yield* reopened.commitBatch(
					[
						{
							_tag: "AnswerInteractionCas",
							interactionId: "i",
							answerId: "1:2",
							resolutionJson: JSON.stringify({ choice: "yes-a" }),
							resolvedBy: "owner",
							resolvedVia: "cli",
						},
					],
					(applied) => applied.outcomes[0],
				);
				const replayB = yield* reopened.commitBatch(
					[
						{
							_tag: "AnswerInteractionCas",
							interactionId: "i:1",
							answerId: "2",
							resolutionJson: JSON.stringify({ choice: "yes-b" }),
							resolvedBy: "owner",
							resolvedVia: "web",
						},
					],
					(applied) => applied.outcomes[0],
				);
				yield* reopened.finish;
				return { replayA, replayB };
			}),
		);

		expect(replays.replayA._tag).toBe("Committed");
		if (
			replays.replayA._tag === "Committed" &&
			replays.replayA.value?._tag === "AnswerInteractionCas"
		) {
			expect(replays.replayA.value.duplicate).toBe(true);
			expect(replays.replayA.value.unparkedTaskId).toBe(firstPass.taskId);
			expect(replays.replayA.value.revision).toBe(2);
		}
		expect(replays.replayB._tag).toBe("Committed");
		if (
			replays.replayB._tag === "Committed" &&
			replays.replayB.value?._tag === "AnswerInteractionCas"
		) {
			expect(replays.replayB.value.duplicate).toBe(true);
			expect(replays.replayB.value.unparkedTaskId).toBe(firstPass.taskId);
			expect(replays.replayB.value.revision).toBe(2);
		}
	});

	test("enforces non-overlapping document lifetimes, as_of resolution, and task-scoped document subscriber notifications", async () => {
		const root = makeTempDir("doc-lifetimes");
		const threadDir = join(root, "thr-docs");

		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-docs"),
				});

				const setup = yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "seed" }),
						},
						{
							_tag: "CreateConversation",
							parentConversationId: 1,
							parentEntryId: 2,
						},
						{
							_tag: "UpsertTask",
							conversationId: 3,
							kind: "hudson.turn",
							status: "running",
							phase: "prepare",
							inputJson: JSON.stringify({}),
							checkpointJson: JSON.stringify({}),
						},
					],
					(applied) => ({
						convId:
							applied.outcomes[1]?._tag === "CreateConversation"
								? applied.outcomes[1].conversationId
								: -1,
						taskId: applied.outcomes[2]?._tag === "UpsertTask" ? applied.outcomes[2].taskId : -1,
					}),
				);
				expect(setup._tag).toBe("Committed");
				const convId = setup._tag === "Committed" ? setup.value.convId : -1;
				const taskId = setup._tag === "Committed" ? setup.value.taskId : -1;

				const conv1Events: JournalCommitEvent[] = [];
				const conv2Events: JournalCommitEvent[] = [];

				const conv1Fiber = yield* journal.subscribe(Schema.decodeSync(ConversationId)(1)).pipe(
					Stream.take(1),
					Stream.runForEach((ev) =>
						Effect.sync(() => {
							conv1Events.push(ev);
						}),
					),
					Effect.forkChild,
				);

				const conv2Fiber = yield* journal.subscribe(Schema.decodeSync(ConversationId)(convId)).pipe(
					Stream.take(4),
					Stream.runForEach((ev) =>
						Effect.sync(() => {
							conv2Events.push(ev);
						}),
					),
					Effect.forkChild,
				);

				yield* Effect.yieldNow;

				const docKey = {
					kind: "hudson.plan",
					scopeKind: "task" as const,
					ownerId: taskId,
					isFamily: false,
				};

				const life1Create = yield* journal.commitBatch(
					[
						{
							_tag: "CreateDocument",
							kind: docKey.kind,
							scopeKind: docKey.scopeKind,
							ownerId: docKey.ownerId,
							isFamily: false,
							historyMode: "rewindable",
							forkMode: "as_of",
							initialPayloadJson: JSON.stringify({ phase: "draft" }),
						},
					],
					(a) => a.outcomes[0],
				);
				expect(life1Create._tag).toBe("Committed");
				const doc1Id =
					life1Create._tag === "Committed" && life1Create.value?._tag === "CreateDocument"
						? life1Create.value.documentId
						: -1;
				const doc1CreatedSeq =
					life1Create._tag === "Committed" && life1Create.value?._tag === "CreateDocument"
						? life1Create.value.createdSeq
						: -1;

				const life1Delta = yield* journal.commitBatch(
					[
						{
							_tag: "WriteDocRevision",
							documentId: doc1Id,
							revKind: "delta",
							payloadJson: JSON.stringify({ step: 2 }),
						},
					],
					(a) => a.outcomes[0],
				);
				expect(life1Delta._tag).toBe("Committed");
				const doc1DeltaSeq =
					life1Delta._tag === "Committed" && life1Delta.value?._tag === "WriteDocRevision"
						? life1Delta.value.seq
						: -1;

				const dupWhileOpen = yield* journal.commitBatch(
					[
						{
							_tag: "CreateDocument",
							kind: docKey.kind,
							scopeKind: docKey.scopeKind,
							ownerId: docKey.ownerId,
							isFamily: false,
							historyMode: "rewindable",
							forkMode: "as_of",
							initialPayloadJson: JSON.stringify({ phase: "dup" }),
						},
					],
					() => true,
				);
				expect(dupWhileOpen._tag).toBe("PartialPrefix");
				if (dupWhileOpen._tag === "PartialPrefix") {
					expect(dupWhileOpen.reason.code).toBe("document_already_exists");
				}

				const life1Retire = yield* journal.commitBatch(
					[{ _tag: "RetireDocument", documentId: doc1Id }],
					(a) => a.outcomes[0],
				);
				expect(life1Retire._tag).toBe("Committed");
				const doc1RetiredSeq =
					life1Retire._tag === "Committed" && life1Retire.value?._tag === "RetireDocument"
						? life1Retire.value.retiredSeq
						: -1;

				const life2Create = yield* journal.commitBatch(
					[
						{
							_tag: "CreateDocument",
							kind: docKey.kind,
							scopeKind: docKey.scopeKind,
							ownerId: docKey.ownerId,
							isFamily: false,
							historyMode: "rewindable",
							forkMode: "as_of",
							initialPayloadJson: JSON.stringify({ phase: "reborn" }),
						},
					],
					(a) => a.outcomes[0],
				);
				expect(life2Create._tag).toBe("Committed");
				const doc2Id =
					life2Create._tag === "Committed" && life2Create.value?._tag === "CreateDocument"
						? life2Create.value.documentId
						: -1;
				const doc2CreatedSeq =
					life2Create._tag === "Committed" && life2Create.value?._tag === "CreateDocument"
						? life2Create.value.createdSeq
						: -1;

				expect(doc2Id).not.toBe(doc1Id);
				expect(doc2CreatedSeq).toBeGreaterThanOrEqual(doc1RetiredSeq);

				const asOf = yield* journal.read((tx) => ({
					beforeCreate: tx.getDocumentAsOf(docKey, doc1CreatedSeq - 1),
					atCreate1: tx.getDocumentAsOf(docKey, doc1CreatedSeq),
					atDelta1: tx.getDocumentAsOf(docKey, doc1DeltaSeq),
					atCreate2: tx.getDocumentAsOf(docKey, doc2CreatedSeq),
				}));

				expect(asOf.beforeCreate).toBeUndefined();
				expect(asOf.atCreate1?.document.id).toBe(doc1Id);
				expect(asOf.atCreate1?.deltaRevisions.length).toBe(0);
				expect(asOf.atDelta1?.document.id).toBe(doc1Id);
				expect(asOf.atDelta1?.deltaRevisions.length).toBe(1);
				expect(asOf.atCreate2?.document.id).toBe(doc2Id);
				expect(JSON.parse(asOf.atCreate2?.baseRevision?.payload_json ?? "{}")).toEqual({
					phase: "reborn",
				});

				yield* Fiber.join(conv2Fiber);
				expect(conv2Events.map((e) => e.outcomes[0]?._tag)).toEqual([
					"CreateDocument",
					"WriteDocRevision",
					"RetireDocument",
					"CreateDocument",
				]);
				expect(conv1Events.length).toBe(0);

				yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "notice",
							payloadJson: JSON.stringify({ msg: "conv1-only" }),
						},
					],
					() => true,
				);
				yield* Fiber.join(conv1Fiber);
				expect(conv1Events.length).toBe(1);
				expect(conv1Events[0]?.conversationIds).toEqual([1]);

				yield* journal.finish;
			}),
		);
	});

	test("verifies TranscriptStore ancestry isolation, packTranscriptPage too_large tool group, hostile FTS5 escaping, 24-token snippets, and FTS repair", async () => {
		const root = makeTempDir("transcript-fts");
		const threadDir = join(root, "thr-transcript");

		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-transcript"),
				});
				const transcript = makeTranscriptStore(journal.connection);

				const longWords = Array.from({ length: 48 }, (_, i) => `token${i}`).join(" ");
				const seeded = yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({
								model: [{ role: "user", content: "root entry one" }],
							}),
							searchText: `alpha ${longWords} needlephrase hostile NEAR NOT col:term "unmatched`,
						},
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "assistant",
							payloadJson: JSON.stringify({
								model: [
									{
										role: "assistant",
										content: [{ type: "toolCall", id: "call-big", name: "dump" }],
									},
								],
							}),
							searchText: "branchpoint assistant message",
						},
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "tool_result",
							payloadJson: JSON.stringify({
								model: [
									{
										role: "toolResult",
										toolCallId: "call-big",
										content: "X".repeat(2_400),
									},
								],
							}),
							searchText: "after branchpoint secretonlyroot",
						},
						{
							_tag: "CreateConversation",
							parentConversationId: 1,
							parentEntryId: 3,
						},
						{
							_tag: "AppendEntry",
							conversationId: 5,
							kind: "user",
							payloadJson: JSON.stringify({
								model: [{ role: "user", content: "branch child message" }],
							}),
							searchText: "branch child visible token",
						},
						{
							_tag: "CreateConversation",
							parentConversationId: 1,
							parentEntryId: null,
						},
						{
							_tag: "AppendEntry",
							conversationId: 7,
							kind: "user",
							payloadJson: JSON.stringify({
								model: [{ role: "user", content: "isolated child message" }],
							}),
							searchText: "isolated child only",
						},
					],
					(applied) => applied.outcomes,
				);
				expect(seeded._tag).toBe("Committed");

				const branchAncestry = yield* transcript.resolveAncestry(5);
				expect(branchAncestry).toEqual([
					{ conversationId: 5, upperEntryId: Number.MAX_SAFE_INTEGER },
					{ conversationId: 1, upperEntryId: 3 },
				]);

				const isolatedAncestry = yield* transcript.resolveAncestry(7);
				expect(isolatedAncestry).toEqual([
					{ conversationId: 7, upperEntryId: Number.MAX_SAFE_INTEGER },
				]);

				const branchWindow = yield* transcript.readWindow({
					conversationId: 5,
					limit: 20,
					maxBytes: 64 * 1024,
				});
				expect(branchWindow.items.map((i) => i.id)).toEqual([2, 3, 6]);

				const isolatedWindow = yield* transcript.readWindow({
					conversationId: 7,
					limit: 20,
					maxBytes: 64 * 1024,
				});
				expect(isolatedWindow.items.map((i) => i.id)).toEqual([8]);

				const normalPage = yield* transcript.readPage({
					conversationId: 1,
					limit: 10,
					maxEntries: 10,
					maxBytes: 64 * 1024,
				});
				expect(normalPage.kind).toBe("page");
				if (normalPage.kind === "page") {
					expect(normalPage.page.value.entries.map((e) => e.id)).toEqual([2, 3, 4]);
				}

				const tooLargePage = yield* transcript.readPage({
					conversationId: 1,
					limit: 1,
					maxEntries: 1,
					maxBytes: 1_024,
				});
				expect(tooLargePage.kind).toBe("too_large");

				for (const hostile of [
					"NEAR",
					"NOT",
					"search_text:needlephrase",
					'unmatched "quote',
					"alpha OR beta",
				]) {
					const res = yield* transcript.search({
						query: hostile,
						conversationId: 1,
						scope: "ancestry",
					});
					expect(res.escapedQuery.startsWith('"')).toBe(true);
					expect(res.escapedQuery.endsWith('"')).toBe(true);
					expect(res.escapedQuery).toBe(escapeFts5Query(hostile));
				}

				const snippetSearch = yield* transcript.search({
					query: "needlephrase",
					conversationId: 5,
					scope: "ancestry",
				});
				expect(snippetSearch.hits.length).toBe(1);
				expect(snippetSearch.hits[0]?.entryId).toBe(2);
				const snippetWords = (snippetSearch.hits[0]?.snippet ?? "")
					.replaceAll("…", "")
					.trim()
					.split(/\s+/u)
					.filter((w) => w.length > 0);
				expect(snippetWords.length).toBeLessThanOrEqual(SEARCH_SNIPPET_TOKENS);

				const hiddenFromBranch = yield* transcript.search({
					query: "secretonlyroot",
					conversationId: 5,
					scope: "ancestry",
				});
				expect(hiddenFromBranch.hits.length).toBe(0);

				yield* journal.connection.writeImmediate(
					(tx) => {
						tx.exec("DROP TABLE thread_fts");
					},
					{ skipDefaultFence: true },
				);

				const repaired = yield* transcript.checkAndRepairThreadFts();
				expect(repaired.status).toBe("rebuilt");
				expect(repaired.indexedCount).toBe(5);

				const ready = yield* transcript.checkAndRepairThreadFts();
				expect(ready.status).toBe("ready");
				expect(ready.indexedCount).toBe(5);

				const postRepair = yield* transcript.search({
					query: "needlephrase",
					conversationId: 5,
					scope: "ancestry",
				});
				expect(postRepair.hits.length).toBe(1);

				yield* journal.finish;
			}),
		);
	});
});

describe("Group 2: Real separate-PID IsolatedReader, cross-process flock, dirty-open preflight & concurrent service open", () => {
	test("runs real separate-PID IsolatedReader quick_check, inspect_schema, memory_health, VACUUM INTO 0600 snapshot, and timeout/abort reaping", async () => {
		const root = makeTempDir("isolated-reader");
		const threadDir = join(root, "thr-reader");
		const dbPath = join(threadDir, "thread.sqlite");
		const stagingDir = join(root, "staging");
		ensurePrivateDirectorySync(stagingDir, { recursive: true });

		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-reader"),
				});
				yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "snapshot payload" }),
							searchText: "snapshot payload",
						},
					],
					() => true,
				);
				yield* journal.finish;
			}),
		);

		const reader = makeIsolatedReaderService();

		const qc = await runEffect(reader.quickCheck({ databasePath: dbPath, immutable: true }));
		expect(qc).toEqual({ kind: "ok" });

		const qcAuto = await runEffect(reader.quickCheck({ databasePath: dbPath }));
		expect(qcAuto).toEqual({ kind: "ok" });

		const schema = await runEffect(reader.inspectSchema({ databasePath: dbPath, immutable: true }));
		expect(schema.ok).toBe(true);
		if (schema.ok) {
			expect(schema.schema.schemaVersion).toBe(2);
			expect(schema.meta?.threadId).toBe("thr-reader");
			expect(schema.meta?.cleanClose).toBe(true);
		}

		const schemaAuto = await runEffect(reader.inspectSchema({ databasePath: dbPath }));
		expect(schemaAuto.ok).toBe(true);

		const memHealth = await runEffect(
			reader.memoryHealth({ databasePath: dbPath, immutable: true }),
		);
		expect(memHealth.integrity).toBe("ok");
		expect(memHealth.hasMemory).toBe(false);
		expect(memHealth.ftsOk).toBe(true);
		expect(memHealth.stuckForgets).toBe(0);

		const memHealthAuto = await runEffect(reader.memoryHealth({ databasePath: dbPath }));
		expect(memHealthAuto.integrity).toBe("ok");
		expect(memHealthAuto.hasMemory).toBe(false);
		expect(memHealthAuto.ftsOk).toBe(true);

		const legacyThreadDir = join(root, "thr-reader-legacy");
		const legacyDbPath = join(legacyThreadDir, "thread.sqlite");
		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: legacyThreadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-reader-legacy"),
				});
				yield* journal.finish;
			}),
		);
		const legacyRaw = new Database(legacyDbPath);
		try {
			legacyRaw.exec(`
				CREATE TABLE mem_meta (scope TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 1, standing_bytes INTEGER NOT NULL DEFAULT 0, last_consolidated_at INTEGER, consolidation_state TEXT, consolidation_note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_entry (id TEXT PRIMARY KEY, scope TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, category TEXT NOT NULL, subject TEXT NOT NULL, slug TEXT, text TEXT NOT NULL, why TEXT, how_to_apply TEXT, applies_when TEXT, avoid TEXT, area TEXT, tags_json TEXT NOT NULL DEFAULT '[]', valid_from INTEGER, valid_until INTEGER, status TEXT NOT NULL, retired_reason TEXT, pinned INTEGER NOT NULL DEFAULT 0, privacy TEXT NOT NULL, authority TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, derived_from TEXT, page_id TEXT, conflict_note TEXT, history_json TEXT, use_count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_source (id INTEGER PRIMARY KEY, version INTEGER NOT NULL DEFAULT 1, entry_id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, surface TEXT, quote TEXT, at INTEGER NOT NULL, authority TEXT NOT NULL, origin TEXT NOT NULL, writer_origin TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
				CREATE TABLE mem_op (seq INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, kind TEXT NOT NULL, entry_id TEXT, writer TEXT NOT NULL, reason TEXT NOT NULL, preimage TEXT, postimage TEXT, at INTEGER NOT NULL) STRICT;
				CREATE TABLE mem_exclusion (id INTEGER PRIMARY KEY, version INTEGER NOT NULL DEFAULT 1, scope TEXT NOT NULL, source_ref TEXT NOT NULL, subject TEXT, reason TEXT NOT NULL, at INTEGER NOT NULL, job_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
				CREATE TABLE mem_forget (job_id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, scope TEXT NOT NULL, subject_hash TEXT NOT NULL, source_hashes TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, completed_at INTEGER, retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_forget_target (job_id TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY (job_id, target)) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_forget_ack (job_id TEXT NOT NULL, target TEXT NOT NULL, acked_at INTEGER NOT NULL, PRIMARY KEY (job_id, target)) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_salience (id TEXT PRIMARY KEY, scope TEXT NOT NULL, thread_id TEXT NOT NULL, span_ref TEXT NOT NULL, score REAL NOT NULL, intent TEXT NOT NULL, target_scope TEXT NOT NULL, privacy TEXT NOT NULL, memory_type TEXT NOT NULL, may_contradict INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, excerpt TEXT NOT NULL DEFAULT '', owner_verified INTEGER NOT NULL DEFAULT 0, owner_input_text TEXT NOT NULL DEFAULT '', harness TEXT, created_at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_page (id TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 1, scope TEXT NOT NULL, slug TEXT, title TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', compiled TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]', privacy TEXT NOT NULL DEFAULT 'normal', conflict_note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_page_line (id INTEGER PRIMARY KEY, version INTEGER NOT NULL DEFAULT 1, page_id TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, line_key TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
				CREATE TABLE mem_page_link (scope TEXT NOT NULL, from_page_id TEXT NOT NULL, to_slug TEXT NOT NULL, PRIMARY KEY (scope, from_page_id, to_slug)) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_dream_briefing (id TEXT PRIMARY KEY, scope TEXT NOT NULL, pass_id TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, summary TEXT NOT NULL, privacy TEXT NOT NULL DEFAULT 'normal', undo_after_sequence INTEGER, created_at INTEGER NOT NULL, delivered_at INTEGER) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_mirror_state (scope TEXT PRIMARY KEY, root_path TEXT NOT NULL, synced_version INTEGER NOT NULL, synced_at INTEGER NOT NULL, file_digests TEXT NOT NULL) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_private_read (request_id TEXT NOT NULL, entry_id TEXT NOT NULL, scope TEXT NOT NULL, reader TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (request_id, entry_id)) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_watermark (scope TEXT NOT NULL, subject TEXT NOT NULL, at INTEGER NOT NULL, authority TEXT NOT NULL, PRIMARY KEY (scope, subject)) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_coverage (scope TEXT NOT NULL, stream TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, through TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (scope, stream)) STRICT, WITHOUT ROWID;
				CREATE TABLE mem_activity (scope TEXT NOT NULL, entry_id TEXT NOT NULL, kind TEXT NOT NULL, cause TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (scope, entry_id, kind, cause)) STRICT, WITHOUT ROWID;
				CREATE VIRTUAL TABLE mem_fts USING fts5(entry_id UNINDEXED, scope UNINDEXED, subject, text, why, extra, tokenize='porter unicode61');
				CREATE VIRTUAL TABLE mem_page_fts USING fts5(page_id UNINDEXED, scope UNINDEXED, slug, title, summary, compiled, tags, lines, tokenize='porter unicode61');
			`);
		} finally {
			legacyRaw.close(false);
		}
		const legacyMemHealth = await runEffect(
			reader.memoryHealth({ databasePath: legacyDbPath, immutable: true }),
		);
		expect(legacyMemHealth.integrity).toBe("ok");
		expect(legacyMemHealth.hasMemory).toBe(true);
		expect(legacyMemHealth.ftsOk).toBe(true);
		expect(legacyMemHealth.stuckForgets).toBe(0);
		const legacyMemHealthAuto = await runEffect(
			reader.memoryHealth({ databasePath: legacyDbPath }),
		);
		expect(legacyMemHealthAuto.integrity).toBe("ok");
		expect(legacyMemHealthAuto.hasMemory).toBe(true);
		expect(legacyMemHealthAuto.ftsOk).toBe(true);

		const stagedPath = join(stagingDir, "snap.sqlite");
		const snap = await runEffect(
			reader.snapshot({
				databasePath: dbPath,
				stagedPath,
				immutable: true,
				durable: true,
			}),
		);
		expect(snap.stagedPath).toBe(stagedPath);
		expect(lstatSync(stagedPath).mode & 0o7777).toBe(0o600);
		const diskBytes = readFileSync(stagedPath);
		expect(diskBytes.byteLength).toBe(snap.bytes);
		expect(hexEncode(sha256(diskBytes))).toBe(snap.sha256);

		const stagedAutoPath = join(stagingDir, "snap-auto.sqlite");
		const snapAuto = await runEffect(
			reader.snapshot({
				databasePath: dbPath,
				stagedPath: stagedAutoPath,
				durable: true,
			}),
		);
		expect(snapAuto.stagedPath).toBe(stagedAutoPath);
		expect(lstatSync(stagedAutoPath).mode & 0o7777).toBe(0o600);
		expect(readFileSync(stagedAutoPath).byteLength).toBe(snapAuto.bytes);

		const liveRollbackDir = join(root, "thr-live-rollback");
		const liveRollbackDb = join(liveRollbackDir, "thread.sqlite");
		const liveWriterScript = `
			import * as Effect from "effect/Effect";
			import { openThreadJournal } from ${JSON.stringify(STORE_INDEX_URL)};
			const dir = process.argv[1];
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const journal = yield* openThreadJournal({
							directory: dir,
							profile: "rollback",
							runner: { hostId: "host-alpha", runnerInstanceId: "rb-writer", runnerVersion: "1.0.0-test" },
							init: {
								threadId: "thr-live-rollback",
								kind: "direct",
								role: "assistant",
								compactionProfile: "default",
								accessJson: JSON.stringify({ privacy: "normal" }),
								hostId: "host-alpha",
								placementEpoch: 1,
								placementState: "active",
								createdMs: 1_700_000_000_000,
							},
						});
						process.stdout.write("READY\\n");
						let stop = false;
						process.stdin.resume();
						process.stdin.once("end", () => { stop = true; });
						process.stdin.once("close", () => { stop = true; });
						let i = 0;
						while (!stop && i < 200) {
							i += 1;
							yield* journal.commitBatch(
								[{
									_tag: "AppendEntry",
									conversationId: 1,
									kind: "user",
									payloadJson: JSON.stringify({ n: i, pad: "x".repeat(4096) }),
									searchText: "live rollback " + i,
								}],
								() => true,
							);
							yield* Effect.promise(() => new Promise((r) => setTimeout(r, 2)));
						}
						yield* journal.finish;
					})
				)
			);
		`;
		const liveWriter = spawn(process.execPath, ["-e", liveWriterScript, liveRollbackDir], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		try {
			await new Promise<void>((resolveReady, rejectReady) => {
				let out = "";
				let err = "";
				liveWriter.stderr.on("data", (chunk: Buffer) => {
					err += chunk.toString("utf8");
				});
				liveWriter.stdout.on("data", (chunk: Buffer) => {
					out += chunk.toString("utf8");
					if (out.includes("READY")) resolveReady();
				});
				liveWriter.once("exit", (code) => {
					if (!out.includes("READY")) {
						rejectReady(new Error(`Live rollback writer exited early (${String(code)}): ${err}`));
					}
				});
			});
			const liveChecks = await Promise.all(
				Array.from({ length: 8 }, () =>
					runEffect(reader.quickCheck({ databasePath: liveRollbackDb })),
				),
			);
			for (const check of liveChecks) {
				expect(check).toEqual({ kind: "ok" });
			}
		} finally {
			liveWriter.stdin.end();
			await new Promise<void>((resolveExit) => {
				if (liveWriter.exitCode !== null) {
					resolveExit();
					return;
				}
				liveWriter.once("exit", () => resolveExit());
			});
		}

		const corruptDbPath = join(root, "corrupt.sqlite");
		writeFileSync(corruptDbPath, TEXT_ENCODER.encode("not-a-valid-sqlite-database-file-at-all"));
		chmodSync(corruptDbPath, 0o600);
		const badQc = await runEffect(
			reader.quickCheck({ databasePath: corruptDbPath, immutable: true }),
		);
		expect(badQc.kind).toBe("damaged");

		const slowReader = makeIsolatedReaderService({
			command: [process.execPath, "-e", "setInterval(() => {}, 10_000)"],
		});

		const timeoutStaged = join(stagingDir, "timeout-snap.sqlite");
		const timeoutErr = await runExpectFailure(
			slowReader.snapshot({
				databasePath: dbPath,
				stagedPath: timeoutStaged,
				timeoutMs: 60,
			}),
		);
		expect(timeoutErr).toBeInstanceOf(IsolatedReaderError);
		expect(timeoutErr.code).toBe("timeout");
		expect(lstatSync(timeoutStaged, { throwIfNoEntry: false })).toBeUndefined();

		const abortController = new AbortController();
		const abortStaged = join(stagingDir, "abort-snap.sqlite");
		const abortPromise = runExpectFailure(
			slowReader.snapshot({
				databasePath: dbPath,
				stagedPath: abortStaged,
				signal: abortController.signal,
			}),
		);
		abortController.abort(new Error("cancelled-by-test"));
		const abortErr = await abortPromise;
		expect(abortErr).toBeInstanceOf(IsolatedReaderError);
		expect(abortErr.code).toBe("aborted");
		expect(lstatSync(abortStaged, { throwIfNoEntry: false })).toBeUndefined();
	});

	test("enforces cross-process flock LockHeldError with owner metadata, refuses thread.sqlite locking, verifies dirty-open preflight, and passes 6-process concurrent service DB open race", async () => {
		const root = makeTempDir("flock-and-race");
		const threadDir = join(root, "thr-flock");
		ensurePrivateDirectorySync(threadDir, { recursive: true });

		const holderScript = `
			import * as Effect from "effect/Effect";
			import { acquireThreadLock } from ${JSON.stringify(STORE_INDEX_URL)};
			const dir = process.argv[1];
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const lock = yield* acquireThreadLock(dir, {
							hostId: "host-child",
							runnerInstanceId: "child-holder-1",
							runnerVersion: "9.9.9",
						});
						process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, owner: lock.owner }) + "\\n");
						yield* Effect.promise(() => new Promise((resolve) => {
							process.stdin.resume();
							process.stdin.once("end", resolve);
							process.stdin.once("close", resolve);
						}));
					})
				)
			);
		`;

		const child = spawn(process.execPath, ["-e", holderScript, threadDir], {
			stdio: ["pipe", "pipe", "pipe"],
		});

		try {
			const readyLine = await new Promise<string>((resolveReady, rejectReady) => {
				let buf = "";
				let stderr = "";
				child.stderr.on("data", (chunk: Buffer) => {
					stderr += chunk.toString("utf8");
				});
				child.stdout.on("data", (chunk: Buffer) => {
					buf += chunk.toString("utf8");
					const nl = buf.indexOf("\n");
					if (nl !== -1) {
						resolveReady(buf.slice(0, nl));
					}
				});
				child.once("exit", (code) => {
					if (!buf.includes("\n")) {
						rejectReady(new Error(`Lock holder exited early (${String(code)}): ${stderr}`));
					}
				});
			});
			const childReady = JSON.parse(readyLine) as { readonly pid: number };

			const heldErr = await runScopedExpectFailure(
				acquireThreadLock(threadDir, makeRunner("host-parent", "parent-1")),
			);
			expect(heldErr).toBeInstanceOf(LockHeldError);
			if (heldErr instanceof LockHeldError) {
				expect(heldErr.owner?.pid).toBe(childReady.pid);
				expect(heldErr.owner?.hostId).toBe("host-child");
				expect(heldErr.owner?.runnerInstanceId).toBe("child-holder-1");
				expect(heldErr.owner?.runnerVersion).toBe("9.9.9");
			}
		} finally {
			child.stdin.end();
			await new Promise<void>((resolveExit) => {
				if (child.exitCode !== null) {
					resolveExit();
					return;
				}
				child.once("exit", () => resolveExit());
			});
		}

		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-flock"),
				});
				yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "dirty close test" }),
						},
					],
					() => true,
				);
				yield* journal.discard;
			}),
		);

		const sqliteLockErr = await runScopedExpectFailure(
			acquireFileLock(join(threadDir, "thread.sqlite"), "exclusive"),
		);
		expect(sqliteLockErr).toBeInstanceOf(StoreError);
		if (sqliteLockErr instanceof StoreError) {
			expect(sqliteLockErr.code).toBe("forbidden_sqlite_flock");
		}

		const verifiedPreflight = await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					create: false,
				});
				const info = {
					wasCleanClose: journal.wasCleanClose,
					preflightStatus: journal.preflightStatus,
				};
				yield* journal.discard;
				return info;
			}),
		);
		expect(verifiedPreflight).toEqual({ wasCleanClose: false, preflightStatus: "verified" });

		const slowReader = makeIsolatedReaderService({
			command: [process.execPath, "-e", "setInterval(() => {}, 10_000)"],
		});
		const deferredPreflight = await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					create: false,
					reader: slowReader,
					dirtyPreflightTimeoutMs: 60,
				});
				const info = {
					wasCleanClose: journal.wasCleanClose,
					preflightStatus: journal.preflightStatus,
				};
				yield* journal.finish;
				return info;
			}),
		);
		expect(deferredPreflight).toEqual({ wasCleanClose: false, preflightStatus: "deferred" });

		const serviceDir = join(root, "service-race");
		ensurePrivateDirectorySync(serviceDir, { recursive: true });
		const serviceDbPath = join(serviceDir, "service.sqlite");
		const workerScript = `
			import * as Effect from "effect/Effect";
			import { openSqliteDatabase } from ${JSON.stringify(STORE_INDEX_URL)};
			const dbPath = process.argv[1];
			const workerId = process.argv[2];
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const conn = yield* openSqliteDatabase(dbPath, "service", { create: true });
						yield* conn.writeImmediate((tx) => {
							tx.exec("CREATE TABLE IF NOT EXISTS racers (id TEXT PRIMARY KEY) STRICT, WITHOUT ROWID");
							tx.run("INSERT OR REPLACE INTO racers(id) VALUES (?)", workerId);
						});
					})
				)
			);
		`;

		const racerProcs = Array.from({ length: 6 }, (_, idx) => {
			const proc = spawn(process.execPath, ["-e", workerScript, serviceDbPath, `racer-${idx}`], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			return new Promise<{ readonly code: number | null; readonly stderr: string }>(
				(resolveProc) => {
					let stderr = "";
					proc.stderr.on("data", (chunk: Buffer) => {
						stderr += chunk.toString("utf8");
					});
					proc.once("exit", (code) => resolveProc({ code, stderr }));
				},
			);
		});

		const racerResults = await Promise.all(racerProcs);
		for (const result of racerResults) {
			expect(result.stderr).toBe("");
			expect(result.code).toBe(0);
		}
		expect(lstatSync(serviceDbPath).mode & 0o7777).toBe(0o600);

		const racerRows = await runScoped(
			Effect.gen(function* () {
				const conn = yield* openSqliteDatabase(serviceDbPath, "service", { create: false });
				const rows = yield* conn.readQueryOnly((tx) =>
					tx.all<{ readonly id: string }>("SELECT id FROM racers ORDER BY id ASC"),
				);
				yield* conn.close;
				return rows.map((r) => r.id);
			}),
		);
		expect(racerRows).toEqual(["racer-0", "racer-1", "racer-2", "racer-3", "racer-4", "racer-5"]);

		const hotRollbackDir = join(root, "thr-rollback-sigkill");
		const hotRollbackScript = `
			import { lstatSync } from "node:fs";
			import { join } from "node:path";
			import * as Effect from "effect/Effect";
			import { openThreadJournal } from ${JSON.stringify(STORE_INDEX_URL)};
			const dir = process.argv[1];
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const journal = yield* openThreadJournal({
							directory: dir,
							profile: "rollback",
							runner: { hostId: "host-alpha", runnerInstanceId: "rb-crasher", runnerVersion: "1.0.0-test" },
							init: {
								threadId: "thr-rollback-sigkill",
								kind: "direct",
								role: "assistant",
								compactionProfile: "default",
								accessJson: JSON.stringify({ privacy: "normal" }),
								hostId: "host-alpha",
								placementEpoch: 1,
								placementState: "active",
								createdMs: 1_700_000_000_000,
							},
						});
						yield* journal.commitBatch(
							[
								{
									_tag: "AppendEntry",
									conversationId: 1,
									kind: "user",
									payloadJson: JSON.stringify({ text: "committed-before-sigkill-1" }),
									searchText: "committed-before-sigkill-1",
								},
								{
									_tag: "AppendEntry",
									conversationId: 1,
									kind: "assistant",
									payloadJson: JSON.stringify({ text: "committed-before-sigkill-2" }),
									searchText: "committed-before-sigkill-2",
								},
							],
							() => true,
						);
						const raw = journal.connection.rawDatabase;
						raw.exec("PRAGMA cache_size = 1; BEGIN IMMEDIATE;");
						const pad = "u".repeat(4000);
						for (let i = 0; i < 40; i += 1) {
							raw.query(
								"INSERT INTO thread_entries(id, conversation_id, commit_seq, kind, created_ms, payload_json, search_text) VALUES (?, 1, 99, 'user', 1700000001000, ?, ?)",
							).run(1000 + i, JSON.stringify({ uncommitted: i, pad }), "uncommitted-" + i);
						}
						const jStat = lstatSync(join(dir, "thread.sqlite-journal"), { throwIfNoEntry: false });
						if (!jStat || jStat.size <= 0) {
							throw new Error("Expected non-empty hot rollback journal");
						}
						process.stdout.write("HOT_JOURNAL_READY:" + jStat.size + "\\n");
						yield* Effect.promise(() => new Promise(() => {}));
					})
				)
			);
		`;
		const crashChild = spawn(process.execPath, ["-e", hotRollbackScript, hotRollbackDir], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const hotJournalSize = await new Promise<number>((resolveReady, rejectReady) => {
			let out = "";
			let err = "";
			crashChild.stderr.on("data", (chunk: Buffer) => {
				err += chunk.toString("utf8");
			});
			crashChild.stdout.on("data", (chunk: Buffer) => {
				out += chunk.toString("utf8");
				const match = /HOT_JOURNAL_READY:(\d+)\n/u.exec(out);
				if (match) {
					resolveReady(Number(match[1]));
				}
			});
			crashChild.once("exit", (code) => {
				if (!out.includes("HOT_JOURNAL_READY:")) {
					rejectReady(new Error(`Hot journal child exited early (${String(code)}): ${err}`));
				}
			});
		});
		expect(hotJournalSize).toBeGreaterThan(0);
		crashChild.kill("SIGKILL");
		await new Promise<void>((resolveExit) => {
			if (crashChild.exitCode !== null || crashChild.signalCode !== null) {
				resolveExit();
				return;
			}
			crashChild.once("exit", () => resolveExit());
		});
		const hotJournalStat = lstatSync(join(hotRollbackDir, "thread.sqlite-journal"), {
			throwIfNoEntry: false,
		});
		expect(hotJournalStat).toBeDefined();
		expect(hotJournalStat?.size ?? 0).toBeGreaterThan(0);

		const wrongHostHotErr = await runScopedExpectFailure(
			openThreadJournal({
				directory: hotRollbackDir,
				profile: "rollback",
				runner: makeRunner("host-wrong", "runner-wrong"),
				create: false,
			}),
		);
		expect(wrongHostHotErr).toBeInstanceOf(FenceSupersededError);
		expect(
			lstatSync(join(hotRollbackDir, "thread.sqlite-wal"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(
			lstatSync(join(hotRollbackDir, "thread.sqlite-shm"), { throwIfNoEntry: false }),
		).toBeUndefined();

		const recoveredRollback = await runScoped(
			Effect.gen(function* () {
				const reopened = yield* openThreadJournal({
					directory: hotRollbackDir,
					profile: "rollback",
					runner: makeRunner("host-alpha", "runner-recover"),
					create: false,
				});
				const entries = yield* reopened.read((tx) =>
					tx.all<{ readonly id: number; readonly search_text: string }>(
						"SELECT id, search_text FROM thread_entries ORDER BY id ASC",
					),
				);
				const info = {
					wasCleanClose: reopened.wasCleanClose,
					preflightStatus: reopened.preflightStatus,
					entries,
				};
				yield* reopened.finish;
				return info;
			}),
		);
		expect(recoveredRollback.wasCleanClose).toBe(false);
		expect(recoveredRollback.preflightStatus).toBe("verified");
		expect(recoveredRollback.entries.map((entry) => entry.search_text)).toEqual([
			"committed-before-sigkill-1",
			"committed-before-sigkill-2",
		]);
		expect(
			lstatSync(join(hotRollbackDir, "thread.sqlite-journal"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(
			lstatSync(join(hotRollbackDir, "thread.sqlite-wal"), { throwIfNoEntry: false }),
		).toBeUndefined();

		const walSwitchHotDir = join(root, "thr-wal-header-hot-journal");
		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: walSwitchHotDir,
					profile: "rollback",
					runner: makeRunner("host-alpha", "runner-wal-switch"),
					init: makeInitMeta("thr-wal-header-hot-journal", { hostId: "host-alpha" }),
				});
				yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "committed-before-wal-switch-crash" }),
							searchText: "committed-before-wal-switch-crash",
						},
					],
					() => true,
				);
				yield* journal.finish;
			}),
		);
		const spawnHotJournalCrash = async (dir: string) => {
			const child = spawn(
				process.execPath,
				[
					"-e",
					`
					import { Database } from "bun:sqlite";
					import { join } from "node:path";
					const dbPath = join(process.argv[1], "thread.sqlite");
					const db = new Database(dbPath, { strict: true });
					db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA cache_size = 1;");
					db.exec("UPDATE thread_meta SET clean_close = 0 WHERE singleton = 1;");
					db.exec("BEGIN IMMEDIATE;");
					const pad = "u".repeat(4000);
					for (let i = 0; i < 40; i += 1) {
						db.query(
							"INSERT INTO thread_entries(id, conversation_id, commit_seq, kind, created_ms, payload_json, search_text) VALUES(?, 1, 999, 'user', 1700000000000, ?, ?)",
						).run(10_000 + i, JSON.stringify({ text: pad }), pad);
					}
					setInterval(() => {
						if (!db.inTransaction) throw new Error("Crash fixture lost its open transaction");
					}, 1000);
					setImmediate(() => {
						Bun.gc(true);
						process.stdout.write("WAL_SWITCH_HOT_READY\\n");
					});
					`,
					dir,
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			await new Promise<void>((resolveReady, rejectReady) => {
				let out = "";
				child.stdout.on("data", (chunk: Buffer) => {
					out += chunk.toString("utf8");
					if (out.includes("WAL_SWITCH_HOT_READY")) resolveReady();
				});
				child.once("exit", (code) => {
					if (!out.includes("WAL_SWITCH_HOT_READY")) {
						rejectReady(new Error(`walSwitchChild exited early (${String(code)})`));
					}
				});
			});
			child.kill("SIGKILL");
			await new Promise<void>((resolveExit) => {
				if (child.exitCode !== null || child.signalCode !== null) {
					resolveExit();
					return;
				}
				child.once("exit", () => resolveExit());
			});
			expect(child.signalCode).toBe("SIGKILL");
		};

		await spawnHotJournalCrash(walSwitchHotDir);
		const walSwitchDbPath = join(walSwitchHotDir, "thread.sqlite");
		expect(
			lstatSync(`${walSwitchDbPath}-journal`, { throwIfNoEntry: false })?.size ?? 0,
		).toBeGreaterThan(0);

		const recoveredSafeFromHot = await runScoped(
			Effect.gen(function* () {
				const reopened = yield* openThreadJournal({
					directory: walSwitchHotDir,
					profile: "safe",
					runner: makeRunner("host-alpha", "runner-wal-switch-recover"),
					create: false,
				});
				const entries = yield* reopened.read((tx) =>
					tx.all<{ readonly search_text: string }>(
						"SELECT search_text FROM thread_entries ORDER BY id ASC",
					),
				);
				const out = {
					wasCleanClose: reopened.wasCleanClose,
					preflightStatus: reopened.preflightStatus,
					entries,
				};
				yield* reopened.finish;
				return out;
			}),
		);
		expect(recoveredSafeFromHot.wasCleanClose).toBe(false);
		expect(recoveredSafeFromHot.preflightStatus).toBe("verified");
		expect(recoveredSafeFromHot.entries.map((entry) => entry.search_text)).toEqual([
			"committed-before-wal-switch-crash",
		]);
		expect(lstatSync(`${walSwitchDbPath}-journal`, { throwIfNoEntry: false })).toBeUndefined();

		const walHeaderLeftoverDir = join(root, "thr-wal-header-leftover-journal");
		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: walHeaderLeftoverDir,
					profile: "rollback",
					runner: makeRunner("host-alpha", "runner-wal-hdr"),
					init: makeInitMeta("thr-wal-header-leftover-journal", { hostId: "host-alpha" }),
				});
				yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "committed-before-wal-header-leftover" }),
							searchText: "committed-before-wal-header-leftover",
						},
					],
					() => true,
				);
				yield* journal.finish;
			}),
		);
		await spawnHotJournalCrash(walHeaderLeftoverDir);
		const walHeaderDbPath = join(walHeaderLeftoverDir, "thread.sqlite");
		const walHeaderBytes = readFileSync(walHeaderDbPath);
		walHeaderBytes[18] = 2;
		walHeaderBytes[19] = 2;
		writeFileSync(walHeaderDbPath, walHeaderBytes);
		chmodSync(walHeaderDbPath, 0o600);
		const recoveredWalHeader = await runScoped(
			Effect.gen(function* () {
				const reopened = yield* openThreadJournal({
					directory: walHeaderLeftoverDir,
					profile: "safe",
					runner: makeRunner("host-alpha", "runner-wal-hdr-recover"),
					create: false,
				});
				const entries = yield* reopened.read((tx) =>
					tx.all<{ readonly search_text: string }>(
						"SELECT search_text FROM thread_entries ORDER BY id ASC",
					),
				);
				const out = {
					wasCleanClose: reopened.wasCleanClose,
					preflightStatus: reopened.preflightStatus,
					entries,
				};
				yield* reopened.finish;
				return out;
			}),
		);
		expect(recoveredWalHeader.wasCleanClose).toBe(false);
		expect(recoveredWalHeader.preflightStatus).toBe("verified");
		expect(recoveredWalHeader.entries.map((entry) => entry.search_text)).toEqual([
			"committed-before-wal-header-leftover",
		]);
	});
});

describe("Group 3: BlobStore, CopyService, MoveExportService & RecoveryService durability and fault injection", () => {
	test("verifies BlobStore staging before DB insert, expired referenced blob GC, queued-submission protection, and child-fiber re-entrancy failure", async () => {
		const root = makeTempDir("blob-store");
		const threadDir = join(root, "thr-blobs");

		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-blobs"),
				});
				const blobs = yield* makeBlobStore({
					threadDir,
					connection: journal.connection,
					journal,
					unreferencedRetentionMs: 0,
				});

				const fakeMissingSha = sha256Hex(TEXT_ENCODER.encode("never-staged-on-disk"));
				const missingErr = yield* Effect.exit(
					blobs.register([
						{
							sha256: fakeMissingSha,
							bytes: 20,
							mediaType: "text/plain",
							origin: "upload",
						},
					]),
				);
				expect(Exit.isFailure(missingErr)).toBe(true);
				if (Exit.isFailure(missingErr)) {
					const err = Cause.findErrorOption(missingErr.cause);
					expect(
						Option.isSome(err) &&
							err.value instanceof StoreError &&
							err.value.code === "blob_file_missing",
					).toBe(true);
				}

				const entryCommit = yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "attachments" }),
						},
					],
					(a) => (a.outcomes[0]?._tag === "AppendEntry" ? a.outcomes[0].entryId : -1),
				);
				const entryId = entryCommit._tag === "Committed" ? entryCommit.value : -1;

				const expiredRefBytes = TEXT_ENCODER.encode("expired-but-referenced-tool-output");
				const expiredRef = yield* blobs.put(
					expiredRefBytes,
					{
						mediaType: "text/plain",
						origin: "tool_output",
						expiresMs: 1_000,
					},
					{ entryId, role: "full_output" },
				);
				expect(lstatSync(resolveBlobPath(threadDir, expiredRef.sha256)).mode & 0o7777).toBe(0o600);

				const queuedBytes = TEXT_ENCODER.encode("live-queued-submission-attachment");
				const queuedBlob = yield* blobs.put(queuedBytes, {
					mediaType: "text/plain",
					origin: "upload",
				});
				yield* journal.commitBatch(
					[
						{
							_tag: "SubmitInput",
							conversationId: 1,
							requestId: "sub-blob-guard",
							kind: "input",
							payloadJson: JSON.stringify({
								attachments: [{ ref: `blob:${queuedBlob.sha256}` }],
							}),
						},
					],
					() => true,
				);

				const unreferencedBytes = TEXT_ENCODER.encode("unreferenced-past-retention");
				const unreferencedBlob = yield* blobs.put(unreferencedBytes, {
					mediaType: "text/plain",
					origin: "upload",
				});

				const liveBytes = TEXT_ENCODER.encode("active-unexpired-attachment");
				const liveBlob = yield* blobs.put(
					liveBytes,
					{
						mediaType: "text/plain",
						origin: "upload",
					},
					{ entryId, role: "attachment" },
				);

				const gc = yield* blobs.collectIdle();
				expect(gc.deletedHashes).toContain(expiredRef.sha256);
				expect(gc.deletedHashes).toContain(unreferencedBlob.sha256);
				expect(gc.deletedHashes).not.toContain(queuedBlob.sha256);
				expect(gc.deletedHashes).not.toContain(liveBlob.sha256);
				expect(
					lstatSync(resolveBlobPath(threadDir, expiredRef.sha256), { throwIfNoEntry: false }),
				).toBeUndefined();
				expect(
					lstatSync(resolveBlobPath(threadDir, unreferencedBlob.sha256), { throwIfNoEntry: false }),
				).toBeUndefined();

				const queuedRead = yield* blobs.read(queuedBlob.sha256);
				expect(queuedRead.status).toBe("available");
				const liveRead = yield* blobs.read(liveBlob.sha256);
				expect(liveRead.status).toBe("available");

				const sameFiberOk = yield* blobs.withAdmissionPermit(
					blobs.withAdmissionPermit(Effect.succeed("same-fiber-ok")),
				);
				expect(sameFiberOk).toBe("same-fiber-ok");

				const childReentrantExit = yield* blobs.withAdmissionPermit(
					Effect.gen(function* () {
						const childFiber = yield* Effect.forkChild(
							blobs.withAdmissionPermit(Effect.succeed("must-not-run")),
						);
						return yield* Fiber.await(childFiber);
					}),
				);
				expect(Exit.isFailure(childReentrantExit)).toBe(true);
				if (Exit.isFailure(childReentrantExit)) {
					const err = Cause.findErrorOption(childReentrantExit.cause);
					expect(
						Option.isSome(err) &&
							err.value instanceof StoreError &&
							err.value.code === "reentrant_call_from_child_fiber",
					).toBe(true);
				}

				yield* journal.finish;
			}),
		);
	});

	test("verifies CopyService idempotent createThread & forkThread, interaction receipt retention, project field nulling, stale sidecar rejection, classifyPristine, and rewindBranch active/sleeping task refusal", async () => {
		const root = makeTempDir("copy-service");
		const sourceDir = join(root, "thr-src");
		const forkDir = join(root, "thr-fork");
		const staleSidecarDir = join(root, "thr-stale-sidecar");
		const copyService = makeCopyService();
		const runner = makeRunner();

		const wrongHostCreateErr = await runExpectFailure(
			copyService.createThread({
				directory: join(root, "thr-wrong-host"),
				requestId: "req-create-wrong-host",
				runner,
				init: makeInitMeta("thr-wrong-host", { hostId: "host-other" }),
			}),
		);
		expect(wrongHostCreateErr).toBeInstanceOf(FenceSupersededError);

		ensurePrivateDirectorySync(join(sourceDir, "tmp", ".create-stage-sigkill-leftover"), {
			recursive: true,
		});
		ensurePrivateDirectorySync(join(sourceDir, ".create-stage-root-leftover"), {
			recursive: true,
		});

		const created = await runEffect(
			copyService.createThread({
				directory: sourceDir,
				requestId: "req-create-proj-1",
				runner,
				init: makeInitMeta("thr-src", {
					kind: "project",
					projectId: "proj-alpha",
					staffId: "staff-1",
					role: "pm",
				}),
				workspace: {
					kind: "git",
					hostPath: "/repo/alpha",
					repoUrl: "https://example.invalid/alpha.git",
					repoCommit: "1111111111111111111111111111111111111111",
					repoBranch: "main",
				},
			}),
		);
		expect(created.created).toBe(true);
		expect(created.duplicate).toBe(false);
		expect(
			readdirSync(join(sourceDir, "tmp")).filter((name) => name.startsWith(".create-stage-")),
		).toEqual([]);
		expect(readdirSync(sourceDir).filter((name) => name.startsWith(".create-stage-"))).toEqual([]);

		const createdReplay = await runEffect(
			copyService.createThread({
				directory: sourceDir,
				requestId: "req-create-proj-1",
				runner,
				init: makeInitMeta("thr-src", {
					kind: "project",
					projectId: "proj-alpha",
					staffId: "staff-1",
					role: "pm",
				}),
				workspace: {
					kind: "git",
					hostPath: "/repo/alpha",
					repoUrl: "https://example.invalid/alpha.git",
					repoCommit: "1111111111111111111111111111111111111111",
					repoBranch: "main",
				},
			}),
		);
		expect(createdReplay.duplicate).toBe(true);
		expect(createdReplay.created).toBe(false);

		const rollbackOwnedDir = join(root, "thr-rollback-owned");
		await runEffect(
			copyService.createThread({
				directory: rollbackOwnedDir,
				requestId: "req-create-rollback-owned",
				profile: "rollback",
				runner: makeRunner("host-alpha", "runner-alpha"),
				init: makeInitMeta("thr-rollback-owned", { hostId: "host-alpha" }),
			}),
		);
		const rollbackDbPath = join(rollbackOwnedDir, "thread.sqlite");
		const rollbackBytesBefore = readFileSync(rollbackDbPath);
		const rollbackShaBefore = hexEncode(sha256(rollbackBytesBefore));
		const wrongHostExistingCreateErr = await runExpectFailure(
			copyService.createThread({
				directory: rollbackOwnedDir,
				requestId: "req-create-wrong-host-existing",
				profile: "safe",
				runner: makeRunner("host-beta", "runner-beta"),
				init: makeInitMeta("thr-rollback-owned", { hostId: "host-beta" }),
			}),
		);
		expect(wrongHostExistingCreateErr).toBeInstanceOf(FenceSupersededError);
		expect(hexEncode(sha256(readFileSync(rollbackDbPath)))).toBe(rollbackShaBefore);
		expect(
			lstatSync(join(rollbackOwnedDir, "thread.sqlite-wal"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(
			lstatSync(join(rollbackOwnedDir, "thread.sqlite-shm"), { throwIfNoEntry: false }),
		).toBeUndefined();

		const wrongHostExistingForkErr = await runExpectFailure(
			copyService.forkThread({
				sourceDirectory: sourceDir,
				targetDirectory: rollbackOwnedDir,
				sourceThreadId: "thr-src",
				targetThreadId: "thr-rollback-owned",
				requestId: "req-fork-wrong-host-existing",
				profile: "safe",
				runner: makeRunner("host-beta", "runner-beta"),
				parentConversationId: 1,
				headEntryId: null,
			}),
		);
		expect(wrongHostExistingForkErr).toBeInstanceOf(FenceSupersededError);
		expect(hexEncode(sha256(readFileSync(rollbackDbPath)))).toBe(rollbackShaBefore);
		expect(
			lstatSync(join(rollbackOwnedDir, "thread.sqlite-wal"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(
			lstatSync(join(rollbackOwnedDir, "thread.sqlite-shm"), { throwIfNoEntry: false }),
		).toBeUndefined();

		const pristineBefore = await runEffect(copyService.classifyPristine(sourceDir));
		expect(pristineBefore.pristine).toBe(true);
		expect(pristineBefore.witness.schemaOk).toBe(true);
		expect(pristineBefore.witness.cleanCloseWitness).toBe(true);

		const seededIds = await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: sourceDir,
					runner,
					create: false,
				});
				const blobs = yield* makeBlobStore({
					threadDir: sourceDir,
					connection: journal.connection,
					journal,
				});

				const commit = yield* journal.commitBatch(
					[
						{
							_tag: "RecordRequest",
							requestId: "req-regular-should-drop",
							digest: sha256Hex(TEXT_ENCODER.encode("drop-me")),
							state: "committed",
						},
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "turn 1 prompt" }),
							searchText: "turn 1 prompt",
						},
						{
							_tag: "UpsertTask",
							conversationId: 1,
							kind: "hudson.tool",
							status: "running",
							phase: "execute",
							inputJson: JSON.stringify({}),
							checkpointJson: JSON.stringify({}),
						},
					],
					(a) => ({
						entryId: a.outcomes[1]?._tag === "AppendEntry" ? a.outcomes[1].entryId : -1,
						taskId: a.outcomes[2]?._tag === "UpsertTask" ? a.outcomes[2].taskId : -1,
					}),
				);
				const entryId = commit._tag === "Committed" ? commit.value.entryId : -1;
				const taskId = commit._tag === "Committed" ? commit.value.taskId : -1;

				yield* journal.commitBatch(
					[
						{
							_tag: "ParkToolWithInteraction",
							taskId,
							phase: "parked",
							interaction: {
								id: "int-fork-keep",
								conversationId: 1,
								kind: "decision",
								audience: "owner",
								toolCallId: "tc-fork",
								urgency: "normal",
								payloadJson: JSON.stringify({ q: "Keep receipt?" }),
								payloadDigest: sha256Hex(TEXT_ENCODER.encode("Keep receipt?")),
								questionDigest: sha256Hex(TEXT_ENCODER.encode("Keep receipt?")),
							},
						},
						{
							_tag: "AnswerInteractionCas",
							interactionId: "int-fork-keep",
							answerId: "ans-fork-keep",
							expectedRevision: 1,
							resolutionJson: JSON.stringify({ yes: true }),
							resolvedBy: "owner",
							resolvedVia: "cli",
							unparkTask: true,
						},
						{
							_tag: "TransitionTask",
							taskId,
							expectedStatus: "queued",
							status: "completed",
							phase: "finish",
						},
					],
					() => true,
				);

				yield* blobs.put(
					TEXT_ENCODER.encode("copied-with-fork"),
					{ mediaType: "text/plain", origin: "upload" },
					{ entryId, role: "attachment" },
				);

				yield* journal.finish;
				return { entryId, taskId };
			}),
		);

		const pristineAfter = await runEffect(copyService.classifyPristine(sourceDir));
		expect(pristineAfter.pristine).toBe(false);

		ensurePrivateDirectorySync(staleSidecarDir, { recursive: true });
		writeFileSync(join(staleSidecarDir, "thread.sqlite-wal"), TEXT_ENCODER.encode("stale-wal"));
		chmodSync(join(staleSidecarDir, "thread.sqlite-wal"), 0o600);

		const sidecarErr = await runExpectFailure(
			copyService.forkThread({
				sourceDirectory: sourceDir,
				targetDirectory: staleSidecarDir,
				sourceThreadId: "thr-src",
				targetThreadId: "thr-stale",
				requestId: "req-fork-stale",
				runner,
				parentConversationId: 1,
				headEntryId: seededIds.entryId,
				workspace: {
					kind: "git",
					hostPath: "/repo/fork",
					repoCommit: "1111111111111111111111111111111111111111",
				},
			}),
		);
		expect(sidecarErr).toBeInstanceOf(StoreError);
		if (sidecarErr instanceof StoreError) {
			expect(sidecarErr.code).toBe("stale_destination_sidecar");
		}

		ensurePrivateDirectorySync(join(forkDir, "tmp", ".fork-stage-sigkill-leftover"), {
			recursive: true,
		});
		ensurePrivateDirectorySync(join(forkDir, ".fork-stage-root-leftover"), {
			recursive: true,
		});

		const forked = await runEffect(
			copyService.forkThread({
				sourceDirectory: sourceDir,
				targetDirectory: forkDir,
				sourceThreadId: "thr-src",
				targetThreadId: "thr-fork",
				requestId: "req-fork-1",
				runner,
				parentConversationId: 1,
				headEntryId: seededIds.entryId,
				workspace: {
					kind: "git",
					hostPath: "/repo/fork",
					repoUrl: "https://example.invalid/alpha.git",
					repoCommit: "1111111111111111111111111111111111111111",
					repoBranch: "fork-branch",
				},
			}),
		);
		expect(forked.forked).toBe(true);
		expect(forked.duplicate).toBe(false);
		expect(
			readdirSync(join(forkDir, "tmp")).filter((name) => name.startsWith(".fork-stage-")),
		).toEqual([]);
		expect(readdirSync(forkDir).filter((name) => name.startsWith(".fork-stage-"))).toEqual([]);
		expect(forked.summary.kind).toBe("direct");
		expect(forked.summary.projectId).toBeNull();
		expect(forked.summary.staffId).toBeNull();
		expect(forked.summary.role).toBe("");

		const forkedReplay = await runEffect(
			copyService.forkThread({
				sourceDirectory: sourceDir,
				targetDirectory: forkDir,
				sourceThreadId: "thr-src",
				targetThreadId: "thr-fork",
				requestId: "req-fork-1",
				runner,
				parentConversationId: 1,
				headEntryId: seededIds.entryId,
				expectedCopiedDigest: forked.copiedDigest,
				workspace: {
					kind: "git",
					hostPath: "/repo/fork",
					repoUrl: "https://example.invalid/alpha.git",
					repoCommit: "1111111111111111111111111111111111111111",
					repoBranch: "fork-branch",
				},
			}),
		);
		expect(forkedReplay.duplicate).toBe(true);
		expect(forkedReplay.forked).toBe(false);

		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: forkDir,
					runner,
					create: false,
				});

				const forkState = yield* journal.read((tx) => ({
					meta: tx.getMeta(),
					regularReq: tx.getRequest("req-regular-should-drop"),
					interactionReceipts:
						tx.get<{ readonly n: number }>(
							"SELECT count(*) AS n FROM thread_requests WHERE request_id GLOB '__hudson_interaction_answer__:*'",
						)?.n ?? 0,
				}));
				expect(forkState.meta.project_id).toBeNull();
				expect(forkState.meta.staff_id).toBeNull();
				expect(forkState.meta.role).toBe("");
				expect(forkState.regularReq).toBeUndefined();
				expect(forkState.interactionReceipts).toBe(1);

				const replayAnswer = yield* journal.commitBatch(
					[
						{
							_tag: "AnswerInteractionCas",
							interactionId: "int-fork-keep",
							answerId: "ans-fork-keep",
							resolutionJson: JSON.stringify({ yes: true }),
							resolvedBy: "owner",
							resolvedVia: "cli",
						},
					],
					(a) => a.outcomes[0],
				);
				expect(replayAnswer._tag).toBe("Committed");
				if (
					replayAnswer._tag === "Committed" &&
					replayAnswer.value?._tag === "AnswerInteractionCas"
				) {
					expect(replayAnswer.value.duplicate).toBe(true);
					expect(replayAnswer.value.unparkedTaskId).toBe(seededIds.taskId);
				}

				const activeConv = forkState.meta.active_conversation_id;
				const sleepTaskCommit = yield* journal.commitBatch(
					[
						{
							_tag: "UpsertTask",
							conversationId: activeConv,
							kind: "hudson.turn",
							status: "sleeping",
							phase: "retry",
							wakeAtMs: 1_800_000_000_000,
							inputJson: JSON.stringify({}),
							checkpointJson: JSON.stringify({}),
						},
					],
					(a) => (a.outcomes[0]?._tag === "UpsertTask" ? a.outcomes[0].taskId : -1),
				);
				const sleepTaskId = sleepTaskCommit._tag === "Committed" ? sleepTaskCommit.value : -1;

				const sleepingRewindErr = yield* Effect.exit(
					copyService.rewindBranch({
						connection: journal.connection,
						journal,
						parentConversationId: activeConv,
						targetEntryId: seededIds.entryId,
						shadowCommitSha: "2222222222222222222222222222222222222222",
						userEditDecision: { restoreWorkspace: true, keepLocalEdits: false },
						requestId: "req-rewind-1",
					}),
				);
				expect(Exit.isFailure(sleepingRewindErr)).toBe(true);
				if (Exit.isFailure(sleepingRewindErr)) {
					const err = Cause.findErrorOption(sleepingRewindErr.cause);
					expect(
						Option.isSome(err) &&
							err.value instanceof StoreError &&
							err.value.code === "active_tasks_present",
					).toBe(true);
				}

				yield* journal.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId: sleepTaskId,
							expectedStatus: "sleeping",
							status: "running",
							phase: "prepare",
						},
					],
					() => true,
				);

				const runningRewindErr = yield* Effect.exit(
					copyService.rewindBranch({
						connection: journal.connection,
						journal,
						parentConversationId: activeConv,
						targetEntryId: seededIds.entryId,
						shadowCommitSha: "2222222222222222222222222222222222222222",
						userEditDecision: { restoreWorkspace: true, keepLocalEdits: false },
						requestId: "req-rewind-1",
					}),
				);
				expect(Exit.isFailure(runningRewindErr)).toBe(true);

				yield* journal.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId: sleepTaskId,
							expectedStatus: "running",
							status: "completed",
							phase: "finish",
						},
					],
					() => true,
				);

				const rewound = yield* copyService.rewindBranch({
					connection: journal.connection,
					journal,
					parentConversationId: activeConv,
					targetEntryId: seededIds.entryId,
					shadowCommitSha: "2222222222222222222222222222222222222222",
					label: "rewind-1",
					userEditDecision: { restoreWorkspace: true, keepLocalEdits: false },
					requestId: "req-rewind-1",
				});
				expect(rewound.duplicate).toBe(false);
				expect(rewound.targetEntryId).toBe(seededIds.entryId);

				const rewoundReplay = yield* copyService.rewindBranch({
					connection: journal.connection,
					journal,
					parentConversationId: activeConv,
					targetEntryId: seededIds.entryId,
					shadowCommitSha: "2222222222222222222222222222222222222222",
					label: "rewind-1",
					userEditDecision: { restoreWorkspace: true, keepLocalEdits: false },
					requestId: "req-rewind-1",
				});
				expect(rewoundReplay.duplicate).toBe(true);
				expect(rewoundReplay.conversationId).toBe(rewound.conversationId);

				yield* journal.finish;
			}),
		);
	});

	test("verifies MoveExportService HPKE+zstd+Ed25519 STWDSNAP1 and HUDSON-THREAD-ARCHIVE/1 streaming roundtrip and security/framing rejections", async () => {
		const root = makeTempDir("move-export");
		const threadDir = join(root, "thr-export");
		const workDir = join(root, "work");
		ensurePrivateDirectorySync(workDir, { recursive: true });
		const moveExport = makeMoveExportService();

		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-export"),
				});
				yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "archive-test-entry" }),
							searchText: "archive-test-entry",
						},
					],
					() => true,
				);
				yield* journal.finish;
			}),
		);

		const coldCopy = await runEffect(
			moveExport.createColdCopy({
				databasePath: join(threadDir, "thread.sqlite"),
				outputPath: join(workDir, "cold.sqlite"),
			}),
		);
		const dbBytes = readFileSync(coldCopy.path);
		const blobBytes = TEXT_ENCODER.encode("attachment-bytes-".repeat(128));
		const blobSha = sha256Hex(blobBytes);
		const blobFilePath = join(workDir, "blob.bin");
		writeFileSync(blobFilePath, blobBytes);
		chmodSync(blobFilePath, 0o600);

		const hpkePair = await runEffect(generateHpkeKeyPair("p256"));
		const sourceKey = await generateEd25519KeyPair();
		const statusKey = await generateEd25519KeyPair();

		const dbMember = {
			name: "thread.sqlite",
			kind: "database" as const,
			bytes: dbBytes.byteLength,
			sha256: coldCopy.sha256,
		};
		const blobMember = {
			name: `blobs/${blobSha.slice(0, 2)}/${blobSha}`,
			kind: "blob" as const,
			bytes: blobBytes.byteLength,
			sha256: blobSha,
		};

		const snapshotManifest: SnapshotContainerManifest = {
			format: "hudson.snapshot-container/1",
			threadId: "thr-export",
			placementEpoch: 1,
			writerEpoch: 1,
			createdMs: 1_700_000_000_000,
			members: [dbMember, blobMember],
		};

		const snapFilePath = join(workDir, "export.stwd");
		const memberPaths = new Map<string, string>([
			["thread.sqlite", coldCopy.path],
			[`blobs/${blobSha.slice(0, 2)}/${blobSha}`, blobFilePath],
		]);

		const writtenSnap = await runEffect(
			moveExport.writeSnapshotContainerFile(snapFilePath, snapshotManifest, memberPaths, {
				recipients: [
					{
						recipientId: "host-dest",
						publicKey: hpkePair.publicKey,
						keyEpoch: 1,
						kem: "p256",
						aead: "aes-256-gcm",
					},
				],
				sourceSigner: {
					signerId: "host-alpha",
					algorithm: "Ed25519",
					privateKey: sourceKey.privateKeyDer,
				},
				statusSigner: {
					signerId: "hub-status",
					algorithm: "Ed25519",
					privateKey: statusKey.privateKeyDer,
				},
			}),
		);
		expect(writtenSnap.bytes).toBeGreaterThan(SNAPSHOT_CONTAINER_MAGIC.byteLength);
		const snapDiskBytes = readFileSync(snapFilePath);
		expect(
			Buffer.from(snapDiskBytes.subarray(0, SNAPSHOT_CONTAINER_MAGIC.byteLength)).equals(
				Buffer.from(SNAPSHOT_CONTAINER_MAGIC),
			),
		).toBe(true);

		const snapExtractDir = join(workDir, "snap-out");
		const extractedSnap = await runEffect(
			moveExport.extractSnapshotContainerFile(snapFilePath, snapExtractDir, {
				recipientKey: {
					recipientId: "host-dest",
					privateKey: hpkePair.privateKey,
					kem: "p256",
					aead: "aes-256-gcm",
				},
				verifySourceSigner: {
					signerId: "host-alpha",
					algorithm: "Ed25519",
					publicKey: sourceKey.publicKeyDer,
				},
				verifyStatusSigner: {
					signerId: "hub-status",
					algorithm: "Ed25519",
					publicKey: statusKey.publicKeyDer,
				},
			}),
		);
		expect(
			readFileSync(extractedSnap.memberPaths.get("thread.sqlite") as string).equals(dbBytes),
		).toBe(true);
		expect(
			readFileSync(
				extractedSnap.memberPaths.get(`blobs/${blobSha.slice(0, 2)}/${blobSha}`) as string,
			).equals(Buffer.from(blobBytes)),
		).toBe(true);

		const tamperedSnap = new Uint8Array(snapDiskBytes);
		tamperedSnap[tamperedSnap.byteLength - 1] =
			(tamperedSnap[tamperedSnap.byteLength - 1] ?? 0) ^ 0xff;
		const tamperedErr = await runExpectFailure(
			moveExport.decodeSnapshotContainer(tamperedSnap, {
				recipientKey: { recipientId: "host-dest", privateKey: hpkePair.privateKey },
				verifySourceSigner: { algorithm: "Ed25519", publicKey: sourceKey.publicKeyDer },
				verifyStatusSigner: { algorithm: "Ed25519", publicKey: statusKey.publicKeyDer },
			}),
		);
		expect(tamperedErr).toBeInstanceOf(StoreError);

		const snapEnv = readContainerEnvelope(snapDiskBytes, SNAPSHOT_CONTAINER_MAGIC);
		const strippedManifest = { ...snapEnv.manifest };
		delete strippedManifest.sourceSignature;
		const strippedSnap = rebuildContainerEnvelope(
			SNAPSHOT_CONTAINER_MAGIC,
			strippedManifest,
			snapEnv.body,
		);
		const strippedErr = await runExpectFailure(
			moveExport.decodeSnapshotContainer(strippedSnap, {
				recipientKey: { recipientId: "host-dest", privateKey: hpkePair.privateKey },
				verifySourceSigner: { algorithm: "Ed25519", publicKey: sourceKey.publicKeyDer },
			}),
		);
		expect(strippedErr.code).toBe("missing_signature");

		const domainAttackSnap = rebuildContainerEnvelope(
			SNAPSHOT_CONTAINER_MAGIC,
			{ ...snapEnv.manifest, statusSignature: snapEnv.manifest.sourceSignature },
			snapEnv.body,
		);
		const domainSnapErr = await runExpectFailure(
			moveExport.decodeSnapshotContainer(domainAttackSnap, {
				recipientKey: { recipientId: "host-dest", privateKey: hpkePair.privateKey },
				verifySourceSigner: { algorithm: "Ed25519", publicKey: sourceKey.publicKeyDer },
				verifyStatusSigner: { algorithm: "Ed25519", publicKey: sourceKey.publicKeyDer },
			}),
		);
		expect(domainSnapErr).toBeInstanceOf(StoreError);

		const memberMap = new Map<string, Uint8Array>([
			["thread.sqlite", dbBytes],
			[`blobs/${blobSha.slice(0, 2)}/${blobSha}`, blobBytes],
		]);

		for (const forbiddenName of [
			"thread.sqlite-wal",
			"thread.sqlite-shm",
			"thread.sqlite-journal",
			"activation-intent.json",
		]) {
			const badErr = await runExpectFailure(
				moveExport.encodeSnapshotContainer(
					{
						...snapshotManifest,
						members: [
							{
								name: forbiddenName,
								kind: "metadata",
								bytes: 4,
								sha256: sha256Hex(TEXT_ENCODER.encode("evil")),
							},
						],
					},
					new Map([[forbiddenName, TEXT_ENCODER.encode("evil")]]),
					{
						recipients: [{ recipientId: "host-dest", publicKey: hpkePair.publicKey, keyEpoch: 1 }],
					},
				),
			);
			expect(badErr.code).toBe("invalid_member_name");
		}

		const outOfOrderErr = await runExpectFailure(
			moveExport.encodeSnapshotContainer(
				{
					...snapshotManifest,
					members: [blobMember, dbMember],
				},
				memberMap,
				{ recipients: [{ recipientId: "host-dest", publicKey: hpkePair.publicKey, keyEpoch: 1 }] },
			),
		);
		expect(outOfOrderErr.code).toBe("invalid_member_order");

		const archiveManifest: ThreadArchiveManifest = {
			format: "hudson.thread-archive/1",
			threadId: "thr-export",
			accountId: "acct-owner",
			migrationId: "mig-archive-1",
			createdMs: 1_700_000_000_000,
			from: { hostId: "host-alpha", placementEpoch: 1, writerEpoch: 1 },
			to: { hostId: "host-beta" },
			schemaFloors: [{ component: "hudson.thread", version: 1, min_reader_version: 1 }],
			capabilities: [],
			members: [dbMember, blobMember],
		};

		const archivePath = join(workDir, "thread.hta");
		await runEffect(
			moveExport.writeThreadArchiveFile(archivePath, archiveManifest, memberPaths, {
				sourceSigner: {
					signerId: "host-alpha",
					algorithm: "Ed25519",
					privateKey: sourceKey.privateKeyDer,
				},
				statusSigner: {
					signerId: "hub-status",
					algorithm: "Ed25519",
					privateKey: statusKey.privateKeyDer,
				},
			}),
		);
		const archiveDiskBytes = readFileSync(archivePath);
		expect(
			Buffer.from(archiveDiskBytes.subarray(0, THREAD_ARCHIVE_MAGIC.byteLength)).equals(
				Buffer.from(THREAD_ARCHIVE_MAGIC),
			),
		).toBe(true);

		const archiveOutDir = join(workDir, "archive-out");
		const extractedArchive = await runEffect(
			moveExport.extractThreadArchiveFile(archivePath, archiveOutDir, {
				verifySourceSigner: { algorithm: "Ed25519", publicKey: sourceKey.publicKeyDer },
				verifyStatusSigner: { algorithm: "Ed25519", publicKey: statusKey.publicKeyDer },
			}),
		);
		expect(
			readFileSync(extractedArchive.memberPaths.get("thread.sqlite") as string).equals(dbBytes),
		).toBe(true);

		const tamperedArchive = new Uint8Array(archiveDiskBytes);
		tamperedArchive[tamperedArchive.byteLength - 1] =
			(tamperedArchive[tamperedArchive.byteLength - 1] ?? 0) ^ 0xff;
		const tamperedArchiveErr = await runExpectFailure(
			moveExport.decodeThreadArchive(tamperedArchive, {
				verifySourceSigner: { algorithm: "Ed25519", publicKey: sourceKey.publicKeyDer },
				verifyStatusSigner: { algorithm: "Ed25519", publicKey: statusKey.publicKeyDer },
			}),
		);
		expect(tamperedArchiveErr).toBeInstanceOf(StoreError);

		const archiveEnv = readContainerEnvelope(archiveDiskBytes, THREAD_ARCHIVE_MAGIC);
		const strippedArchiveManifest = { ...archiveEnv.manifest };
		delete strippedArchiveManifest.statusSignature;
		const strippedArchive = rebuildContainerEnvelope(
			THREAD_ARCHIVE_MAGIC,
			strippedArchiveManifest,
			archiveEnv.body,
		);
		const strippedArchiveErr = await runExpectFailure(
			moveExport.decodeThreadArchive(strippedArchive, {
				verifySourceSigner: { algorithm: "Ed25519", publicKey: sourceKey.publicKeyDer },
				verifyStatusSigner: { algorithm: "Ed25519", publicKey: statusKey.publicKeyDer },
			}),
		);
		expect(strippedArchiveErr.code).toBe("missing_signature");

		const domainArchiveAttack = rebuildContainerEnvelope(
			THREAD_ARCHIVE_MAGIC,
			{ ...archiveEnv.manifest, statusSignature: archiveEnv.manifest.sourceSignature },
			archiveEnv.body,
		);
		const domainArchiveErr = await runExpectFailure(
			moveExport.decodeThreadArchive(domainArchiveAttack, {
				verifySourceSigner: { algorithm: "Ed25519", publicKey: sourceKey.publicKeyDer },
				verifyStatusSigner: { algorithm: "Ed25519", publicKey: sourceKey.publicKeyDer },
			}),
		);
		expect(domainArchiveErr).toBeInstanceOf(StoreError);

		for (const forbiddenName of [
			"thread.sqlite-wal",
			"thread.sqlite-shm",
			"thread.sqlite-journal",
			"activation-intent.json",
		]) {
			const badArchiveMemberErr = await runExpectFailure(
				moveExport.encodeThreadArchive(
					{
						...archiveManifest,
						members: [
							{
								name: forbiddenName,
								kind: "metadata",
								bytes: 4,
								sha256: sha256Hex(TEXT_ENCODER.encode("evil")),
							},
						],
					},
					new Map([[forbiddenName, TEXT_ENCODER.encode("evil")]]),
				),
			);
			expect(badArchiveMemberErr.code).toBe("invalid_member_name");
		}

		const archiveOutOfOrderErr = await runExpectFailure(
			moveExport.encodeThreadArchive(
				{
					...archiveManifest,
					members: [blobMember, dbMember],
				},
				memberMap,
			),
		);
		expect(archiveOutOfOrderErr.code).toBe("invalid_member_order");
	});

	test("verifies RecoveryService activation-intent pre-validation, smuggled -wal, hot -journal SIGKILL recovery, return move epoch 2 -> 4, live WAL replay, atomic 0400 quarantine, and salvage", async () => {
		const root = makeTempDir("recovery-service");
		const recovery = makeRecoveryService();
		const moveExport = makeMoveExportService();

		const hostADir = join(root, "host-a", "thr-move");
		const hostBDir = join(root, "host-b", "thr-move");
		const hostAReturnDir = join(root, "host-a-return", "thr-move");
		const hotJournalDir = join(root, "hot-journal", "thr-move");
		const snapStage = join(root, "snaps");
		ensurePrivateDirectorySync(snapStage, { recursive: true });

		const runnerA = makeRunner("host-a", "runner-a");
		const runnerB = makeRunner("host-b", "runner-b");

		const snap1 = await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: hostADir,
					runner: runnerA,
					init: makeInitMeta("thr-move", { hostId: "host-a", placementEpoch: 1 }),
				});
				yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "move origin entry" }),
							searchText: "move origin entry",
						},
					],
					() => true,
				);
				yield* recovery.persistSourceReservation({
					connection: journal.connection,
					journal,
					hostId: "host-a",
					placementEpoch: 1,
					migrationId: "mig-1-to-2",
					peerHostId: "host-b",
				});
				yield* journal.finish;

				const wrongHostSourceErr = yield* Effect.flip(
					openThreadJournal({
						directory: hostADir,
						runner: runnerB,
						create: false,
					}),
				);
				expect(wrongHostSourceErr).toBeInstanceOf(FenceSupersededError);

				const migratingSourceErr = yield* Effect.flip(
					openThreadJournal({
						directory: hostADir,
						runner: runnerA,
						create: false,
					}),
				);
				expect(migratingSourceErr).toBeInstanceOf(FenceSupersededError);
				expect(
					lstatSync(join(hostADir, "thread.sqlite-wal"), { throwIfNoEntry: false }),
				).toBeUndefined();
				expect(
					lstatSync(join(hostADir, "thread.sqlite-shm"), { throwIfNoEntry: false }),
				).toBeUndefined();

				return yield* moveExport.createColdCopy({
					databasePath: join(hostADir, "thread.sqlite"),
					outputPath: join(snapStage, "epoch1.sqlite"),
				});
			}),
		);

		ensurePrivateDirectorySync(hostBDir, { recursive: true });
		writeFileSync(join(hostBDir, "thread.sqlite"), readFileSync(snap1.path));
		chmodSync(join(hostBDir, "thread.sqlite"), 0o600);

		const stagedBeforeRefusedOpenSha = hexEncode(
			sha256(readFileSync(join(hostBDir, "thread.sqlite"))),
		);
		const stagedWrongHostErr = await runScopedExpectFailure(
			openThreadJournal({
				directory: hostBDir,
				runner: runnerB,
				create: false,
			}),
		);
		expect(stagedWrongHostErr).toBeInstanceOf(FenceSupersededError);
		const stagedMigratingHostAErr = await runScopedExpectFailure(
			openThreadJournal({
				directory: hostBDir,
				runner: runnerA,
				create: false,
			}),
		);
		expect(stagedMigratingHostAErr).toBeInstanceOf(FenceSupersededError);
		expect(
			lstatSync(join(hostBDir, "thread.sqlite-wal"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(
			lstatSync(join(hostBDir, "thread.sqlite-shm"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(hexEncode(sha256(readFileSync(join(hostBDir, "thread.sqlite"))))).toBe(
			stagedBeforeRefusedOpenSha,
		);

		writeFileSync(join(hostBDir, "thread.sqlite-wal"), TEXT_ENCODER.encode("smuggled-wal-bytes"));
		chmodSync(join(hostBDir, "thread.sqlite-wal"), 0o600);
		const smuggledErr = await runExpectFailure(
			recovery.activateImportedThread({
				directory: hostBDir,
				runner: runnerB,
				expectedThreadId: "thr-move",
				sourceHostId: "host-a",
				targetPlacementEpoch: 2,
				migrationId: "mig-1-to-2",
				activationIntent: "act-1-to-2",
				expectedSnapshotDigest: snap1.sha256,
			}),
		);
		expect(smuggledErr).toBeInstanceOf(StoreError);
		if (smuggledErr instanceof StoreError) {
			expect(smuggledErr.code).toBe("smuggled_sidecar");
		}
		rmSync(join(hostBDir, "thread.sqlite-wal"));

		const wrongMigErr = await runExpectFailure(
			recovery.activateImportedThread({
				directory: hostBDir,
				runner: runnerB,
				expectedThreadId: "thr-move",
				sourceHostId: "host-a",
				targetPlacementEpoch: 2,
				migrationId: "mig-WRONG",
				activationIntent: "act-wrong",
				expectedSnapshotDigest: snap1.sha256,
			}),
		);
		expect(wrongMigErr).toBeInstanceOf(StoreError);
		if (wrongMigErr instanceof StoreError) {
			expect(wrongMigErr.code).toBe("activation_incompatible");
		}
		expect(
			lstatSync(join(hostBDir, "thread.sqlite-wal"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(
			lstatSync(join(hostBDir, ACTIVATION_INTENT_FILENAME), { throwIfNoEntry: false }),
		).toBeUndefined();

		const activated2 = await runEffect(
			recovery.activateImportedThread({
				directory: hostBDir,
				runner: runnerB,
				expectedThreadId: "thr-move",
				sourceHostId: "host-a",
				targetPlacementEpoch: 2,
				migrationId: "mig-1-to-2",
				activationIntent: "act-1-to-2",
				expectedSnapshotDigest: snap1.sha256,
			}),
		);
		expect(activated2.activated).toBe(true);
		expect(activated2.duplicate).toBe(false);
		expect(activated2.placementEpoch).toBe(2);
		expect(
			lstatSync(join(hostBDir, ACTIVATION_INTENT_FILENAME), { throwIfNoEntry: false }),
		).toBeUndefined();

		await runScoped(
			Effect.gen(function* () {
				const liveB = yield* openThreadJournal({
					directory: hostBDir,
					runner: runnerB,
					create: false,
				});
				yield* liveB.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "assistant",
							payloadJson: JSON.stringify({ text: "live wal entry on host-b" }),
							searchText: "live wal entry on host-b",
						},
					],
					() => true,
				);
				yield* liveB.discard;
			}),
		);
		expect(lstatSync(join(hostBDir, "thread.sqlite-wal"), { throwIfNoEntry: false })).toBeDefined();

		const postSuccessReplay = await runEffect(
			recovery.activateImportedThread({
				directory: hostBDir,
				runner: runnerB,
				expectedThreadId: "thr-move",
				sourceHostId: "host-a",
				targetPlacementEpoch: 2,
				migrationId: "mig-1-to-2",
				activationIntent: "act-1-to-2",
				expectedSnapshotDigest: snap1.sha256,
			}),
		);
		expect(postSuccessReplay.activated).toBe(false);
		expect(postSuccessReplay.duplicate).toBe(true);

		ensurePrivateDirectorySync(hotJournalDir, { recursive: true });
		const hotDbPath = join(hotJournalDir, "thread.sqlite");
		writeFileSync(hotDbPath, readFileSync(snap1.path));
		chmodSync(hotDbPath, 0o600);
		const hotStat = lstatSync(hotDbPath, { bigint: true });
		const hotFingerprint = sha256Hex(
			canonicalBytes({
				activationIntent: "act-hot-journal",
				expectedSnapshotDigest: snap1.sha256,
				migrationId: "mig-1-to-2",
				sourceHostId: "host-a",
				restoredHeadEntryId: null,
				workspace: null,
			}),
		);
		writeFileSync(
			join(hotJournalDir, ACTIVATION_INTENT_FILENAME),
			`${canonicalJson({
				schemaVersion: 1,
				threadId: "thr-move",
				expectedSnapshotDigest: snap1.sha256,
				activationIntent: "act-hot-journal",
				activationFingerprint: hotFingerprint,
				migrationId: "mig-1-to-2",
				sourceHostId: "host-a",
				targetHostId: "host-b",
				targetPlacementEpoch: 2,
				restoredHeadEntryId: null,
				workspace: null,
				dbDev: String(hotStat.dev),
				dbIno: String(hotStat.ino),
				createdMs: 1_700_000_000_000,
			})}\n`,
		);
		chmodSync(join(hotJournalDir, ACTIVATION_INTENT_FILENAME), 0o600);
		writeFileSync(join(hotJournalDir, "thread.sqlite-journal"), new Uint8Array(0));
		chmodSync(join(hotJournalDir, "thread.sqlite-journal"), 0o600);

		const hotRecovered = await runEffect(
			recovery.activateImportedThread({
				directory: hotJournalDir,
				runner: runnerB,
				expectedThreadId: "thr-move",
				sourceHostId: "host-a",
				targetPlacementEpoch: 2,
				migrationId: "mig-1-to-2",
				activationIntent: "act-hot-journal",
				expectedSnapshotDigest: snap1.sha256,
			}),
		);
		expect(hotRecovered.activated).toBe(true);
		expect(hotRecovered.placementEpoch).toBe(2);

		const snap2 = await runScoped(
			Effect.gen(function* () {
				const journalB = yield* openThreadJournal({
					directory: hostBDir,
					runner: runnerB,
					create: false,
				});
				yield* recovery.persistSourceReservation({
					connection: journalB.connection,
					journal: journalB,
					hostId: "host-b",
					placementEpoch: 2,
					migrationId: "mig-2-to-3",
					peerHostId: "host-a",
				});
				yield* journalB.finish;
				return yield* moveExport.createColdCopy({
					databasePath: join(hostBDir, "thread.sqlite"),
					outputPath: join(snapStage, "epoch2.sqlite"),
				});
			}),
		);

		ensurePrivateDirectorySync(hostAReturnDir, { recursive: true });
		writeFileSync(join(hostAReturnDir, "thread.sqlite"), readFileSync(snap2.path));
		chmodSync(join(hostAReturnDir, "thread.sqlite"), 0o600);

		const activated3 = await runEffect(
			recovery.activateImportedThread({
				directory: hostAReturnDir,
				runner: runnerA,
				expectedThreadId: "thr-move",
				sourceHostId: "host-b",
				targetPlacementEpoch: 3,
				migrationId: "mig-2-to-3",
				activationIntent: "act-2-to-3",
				expectedSnapshotDigest: snap2.sha256,
			}),
		);
		expect(activated3.placementEpoch).toBe(3);

		const snap3 = await runScoped(
			Effect.gen(function* () {
				const journalA = yield* openThreadJournal({
					directory: hostAReturnDir,
					runner: runnerA,
					create: false,
				});
				yield* recovery.persistSourceReservation({
					connection: journalA.connection,
					journal: journalA,
					hostId: "host-a",
					placementEpoch: 3,
					migrationId: "mig-3-to-4",
					peerHostId: "host-b",
				});
				yield* journalA.finish;
				return yield* moveExport.createColdCopy({
					databasePath: join(hostAReturnDir, "thread.sqlite"),
					outputPath: join(snapStage, "epoch3.sqlite"),
				});
			}),
		);

		rmSync(join(hostBDir, "thread.sqlite"), { force: true });
		rmSync(join(hostBDir, "thread.sqlite-wal"), { force: true });
		rmSync(join(hostBDir, "thread.sqlite-shm"), { force: true });
		writeFileSync(join(hostBDir, "thread.sqlite"), readFileSync(snap3.path));
		chmodSync(join(hostBDir, "thread.sqlite"), 0o600);

		const activated4 = await runEffect(
			recovery.activateImportedThread({
				directory: hostBDir,
				runner: runnerB,
				expectedThreadId: "thr-move",
				sourceHostId: "host-a",
				targetPlacementEpoch: 4,
				migrationId: "mig-3-to-4",
				activationIntent: "act-3-to-4",
				expectedSnapshotDigest: snap3.sha256,
			}),
		);
		expect(activated4.activated).toBe(true);
		expect(activated4.placementEpoch).toBe(4);

		const symDir = join(root, "sym-thread");
		ensurePrivateDirectorySync(symDir, { recursive: true });
		const realTarget = join(root, "real-file.sqlite");
		writeFileSync(realTarget, TEXT_ENCODER.encode("dummy"));
		symlinkSync(realTarget, join(symDir, "thread.sqlite"));
		const symErr = await runExpectFailure(
			recovery.quarantineDamagedThread(symDir, join(root, "quarantine"), {
				threadId: "thr-sym",
				reason: "symlink-test",
			}),
		);
		expect(symErr).toBeInstanceOf(StoreError);
		if (symErr instanceof StoreError) {
			expect(symErr.code).toBe("invalid_quarantine_file");
		}

		const walDamageDir = join(root, "wal-damage");
		await runScoped(
			Effect.gen(function* () {
				const j = yield* openThreadJournal({
					directory: walDamageDir,
					runner: runnerA,
					init: makeInitMeta("thr-wal-salvage", { hostId: runnerA.hostId }),
				});
				yield* j.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "wal-persisted-entry-1" }),
							searchText: "wal-persisted-entry-1",
						},
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "assistant",
							payloadJson: JSON.stringify({ text: "wal-persisted-entry-2" }),
							searchText: "wal-persisted-entry-2",
						},
					],
					() => true,
				);
				yield* j.discard;
			}),
		);

		const qRoot = join(root, "quarantine");
		const qReport = await runEffect(
			recovery.quarantineDamagedThread(walDamageDir, qRoot, {
				threadId: "thr-wal-salvage",
				reason: "unclean-wal-salvage",
			}),
		);
		expect(
			lstatSync(join(walDamageDir, "thread.sqlite"), { throwIfNoEntry: false }),
		).toBeUndefined();
		expect(qReport.files.some((f) => f.name === "thread.sqlite")).toBe(true);
		expect(qReport.files.some((f) => f.name === "thread.sqlite-wal")).toBe(true);
		for (const rec of qReport.files) {
			expect(lstatSync(join(qReport.quarantineDirectory, rec.name)).mode & 0o7777).toBe(0o400);
		}

		const salvageOut = join(root, "salvage-out");
		const walSalvaged = await runEffect(
			recovery.salvageQuarantinedThread(qReport.quarantineDirectory, salvageOut, {
				expectedThreadId: "thr-wal-salvage",
			}),
		);
		expect(walSalvaged.quickCheckAfter.kind).toBe("ok");
		expect(walSalvaged.salvagedEntries.length).toBe(2);
		expect(walSalvaged.recoveryNotice.damagedOriginalPreserved).toBe(true);

		const cleanQDir = join(root, "clean-for-unlisted");
		await runScoped(
			Effect.gen(function* () {
				const j = yield* openThreadJournal({
					directory: cleanQDir,
					runner: runnerA,
					init: makeInitMeta("thr-unlisted", { hostId: runnerA.hostId }),
				});
				yield* j.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "clean entry" }),
							searchText: "clean entry fts target",
						},
					],
					() => true,
				);
				yield* j.finish;
			}),
		);
		const qClean = await runEffect(
			recovery.quarantineDamagedThread(cleanQDir, qRoot, {
				threadId: "thr-unlisted",
				reason: "unlisted-wal-test",
			}),
		);
		writeFileSync(
			join(qClean.quarantineDirectory, "thread.sqlite-wal"),
			TEXT_ENCODER.encode("unlisted"),
		);
		chmodSync(join(qClean.quarantineDirectory, "thread.sqlite-wal"), 0o400);
		const unlistedErr = await runExpectFailure(
			recovery.salvageQuarantinedThread(
				qClean.quarantineDirectory,
				join(root, "salvage-unlisted"),
				{
					expectedThreadId: "thr-unlisted",
				},
			),
		);
		expect(unlistedErr).toBeInstanceOf(StoreError);
		if (unlistedErr instanceof StoreError) {
			expect(unlistedErr.code).toBe("quarantine_evidence_mismatch");
		}

		const ftsCorruptDir = join(root, "fts-corrupt");
		await runScoped(
			Effect.gen(function* () {
				const j = yield* openThreadJournal({
					directory: ftsCorruptDir,
					runner: runnerA,
					init: makeInitMeta("thr-fts-corrupt", { hostId: runnerA.hostId }),
				});
				yield* j.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({ text: "survives fts damage" }),
							searchText: "survives fts damage",
						},
					],
					() => true,
				);
				yield* j.finish;
			}),
		);
		const ftsRootPage = await runScoped(
			Effect.gen(function* () {
				const conn = yield* openSqliteDatabase(join(ftsCorruptDir, "thread.sqlite"), "safe", {
					create: false,
				});
				const page = yield* conn.readQueryOnly(
					(tx) =>
						tx.get<{ readonly rootpage: number }>(
							"SELECT rootpage FROM main.sqlite_schema WHERE name = 'thread_fts_data'",
						)?.rootpage ?? 0,
				);
				yield* conn.close;
				return page;
			}),
		);
		expect(ftsRootPage).toBeGreaterThan(1);
		const rawDb = readFileSync(join(ftsCorruptDir, "thread.sqlite"));
		const pageOffset = (ftsRootPage - 1) * 4096;
		rawDb.fill(0xff, pageOffset, pageOffset + 64);
		writeFileSync(join(ftsCorruptDir, "thread.sqlite"), rawDb);

		const qFts = await runEffect(
			recovery.quarantineDamagedThread(ftsCorruptDir, qRoot, {
				threadId: "thr-fts-corrupt",
				reason: "fts-corrupt-test",
			}),
		);
		const originalFtsHash = readFileSync(
			join(qFts.quarantineDirectory, QUARANTINE_EVIDENCE_FILENAME),
		);
		const ftsSalvaged = await runEffect(
			recovery.salvageQuarantinedThread(qFts.quarantineDirectory, join(root, "salvage-fts"), {
				expectedThreadId: "thr-fts-corrupt",
			}),
		);
		expect(ftsSalvaged.quickCheckBefore.kind).toBe("damaged");
		expect(ftsSalvaged.quickCheckAfter.kind).toBe("ok");
		expect(ftsSalvaged.salvagedEntries.length).toBe(1);
		expect(
			readFileSync(join(qFts.quarantineDirectory, QUARANTINE_EVIDENCE_FILENAME)).equals(
				originalFtsHash,
			),
		).toBe(true);
	});
});

describe("Group 4: W4 standalone commit/sync budget", () => {
	test("W4 standalone commit/sync budget: 10-step agent turn executes in <= 16 SQLite commits and reopens with exact durability", async () => {
		const root = makeTempDir("w4-budget");
		const threadDir = join(root, "thr-w4-turn");

		const turnMetrics = await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					init: makeInitMeta("thr-w4-turn"),
				});

				const phase1 = yield* journal.commitBatch(
					[
						{
							_tag: "RecordRequest",
							requestId: "req-w4-turn-1",
							digest: sha256Hex(TEXT_ENCODER.encode("w4-turn-1")),
							state: "committed",
						},
						{
							_tag: "SubmitInput",
							conversationId: 1,
							requestId: "sub-w4-turn-1",
							kind: "input",
							payloadJson: JSON.stringify({ text: "Implement W4 verification" }),
						},
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							headEntryId: "self",
							payloadJson: JSON.stringify({ text: "Implement W4 verification" }),
							searchText: "Implement W4 verification",
						},
						{
							_tag: "CreateConversation",
							parentConversationId: 1,
							parentEntryId: 3,
							setActive: true,
						},
						{
							_tag: "UpsertTask",
							conversationId: 4,
							kind: "hudson.turn",
							status: "running",
							phase: "request",
							inputJson: JSON.stringify({ prompt: "W4" }),
							checkpointJson: JSON.stringify({ step: 1 }),
						},
					],
					(a) => ({
						submissionId: a.outcomes[1]?._tag === "SubmitInput" ? a.outcomes[1].submissionId : -1,
						userEntryId: a.outcomes[2]?._tag === "AppendEntry" ? a.outcomes[2].entryId : -1,
						convId:
							a.outcomes[3]?._tag === "CreateConversation" ? a.outcomes[3].conversationId : -1,
						taskId: a.outcomes[4]?._tag === "UpsertTask" ? a.outcomes[4].taskId : -1,
					}),
				);
				expect(phase1._tag).toBe("Committed");
				const p1 =
					phase1._tag === "Committed"
						? phase1.value
						: { submissionId: -1, userEntryId: -1, convId: -1, taskId: -1 };

				const phase2 = yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: p1.convId,
							kind: "assistant",
							byTaskId: p1.taskId,
							payloadJson: JSON.stringify({
								model: [
									{
										role: "assistant",
										content: [{ type: "toolCall", id: "tc-w4", name: "run_tests" }],
									},
								],
							}),
							searchText: "running tool run_tests",
						},
						{
							_tag: "RecordCommand",
							cmdId: "cmd-w4-1",
							conversationId: p1.convId,
							taskId: p1.taskId,
							callId: "tc-w4",
							mode: "shell",
							hostId: "host-alpha",
							startedMs: 1_700_000_001_000,
							state: "running",
						},
						{
							_tag: "CreateDocument",
							kind: "hudson.turn-notes",
							scopeKind: "conversation",
							ownerId: p1.convId,
							isFamily: false,
							historyMode: "rewindable",
							forkMode: "as_of",
							initialPayloadJson: JSON.stringify({ status: "executing" }),
						},
					],
					(a) => ({
						docId: a.outcomes[2]?._tag === "CreateDocument" ? a.outcomes[2].documentId : -1,
					}),
				);
				expect(phase2._tag).toBe("Committed");
				const docId = phase2._tag === "Committed" ? phase2.value.docId : -1;

				const phase3 = yield* journal.commitBatch(
					[
						{
							_tag: "RecordCommand",
							cmdId: "cmd-w4-1",
							conversationId: p1.convId,
							taskId: p1.taskId,
							callId: "tc-w4",
							mode: "shell",
							hostId: "host-alpha",
							startedMs: 1_700_000_001_000,
							state: "exited",
							exitCode: 0,
							endedMs: 1_700_000_001_500,
							outBytes: 64,
						},
						{
							_tag: "AppendEntry",
							conversationId: p1.convId,
							kind: "tool_result",
							byTaskId: p1.taskId,
							payloadJson: JSON.stringify({
								model: [{ role: "toolResult", toolCallId: "tc-w4", content: "all checks green" }],
							}),
							searchText: "all checks green",
						},
						{
							_tag: "WriteDocRevision",
							documentId: docId,
							revKind: "delta",
							payloadJson: JSON.stringify({ status: "verified", exitCode: 0 }),
						},
					],
					() => true,
				);
				expect(phase3._tag).toBe("Committed");

				const phase4 = yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: p1.convId,
							kind: "assistant",
							byTaskId: p1.taskId,
							payloadJson: JSON.stringify({ text: "W4 turn completed cleanly" }),
							searchText: "W4 turn completed cleanly",
						},
						{
							_tag: "SettleSubmissions",
							submissionIds: [p1.submissionId],
							status: "settled",
							placedEntryId: p1.userEntryId,
							outcomeJson: JSON.stringify({ ok: true }),
						},
						{
							_tag: "TransitionTask",
							taskId: p1.taskId,
							expectedStatus: "running",
							status: "completed",
							phase: "finish",
							resultJson: JSON.stringify({ ok: true }),
						},
						{
							_tag: "UpdateMeta",
							title: "W4 Verification Complete",
							titleSource: "auto",
							activeConversationId: p1.convId,
						},
					],
					() => true,
				);
				expect(phase4._tag).toBe("Committed");

				const commitsBeforeFinish = journal.connection.metrics().commits;
				yield* journal.finish;
				const commitsTotal = journal.connection.metrics().commits;
				return {
					commitsBeforeFinish,
					commitsTotal,
					convId: p1.convId,
					taskId: p1.taskId,
					docId,
				};
			}),
		);

		expect(turnMetrics.commitsTotal).toBeLessThanOrEqual(16);
		expect(turnMetrics.commitsBeforeFinish).toBeLessThanOrEqual(15);

		const durableCheck = await runScoped(
			Effect.gen(function* () {
				const reopened = yield* openThreadJournal({
					directory: threadDir,
					runner: makeRunner(),
					create: false,
				});
				const transcript = makeTranscriptStore(reopened.connection);
				const page = yield* transcript.readWindow({
					conversationId: turnMetrics.convId,
					limit: 20,
					maxBytes: 64 * 1024,
				});
				const hit = yield* transcript.search({
					query: "W4 turn completed cleanly",
					conversationId: turnMetrics.convId,
					scope: "ancestry",
				});
				const state = yield* reopened.read((tx) => ({
					meta: tx.getMeta(),
					req: tx.getRequest("req-w4-turn-1"),
					sub: tx.getSubmission(1, "sub-w4-turn-1"),
					task: tx.getTask(turnMetrics.taskId),
					cmd: tx.get<{ readonly state: string; readonly exit_code: number }>(
						"SELECT state, exit_code FROM thread_commands WHERE cmd_id = ?",
						"cmd-w4-1",
					),
					doc: tx.getDocumentAsOf(
						{
							kind: "hudson.turn-notes",
							scopeKind: "conversation",
							ownerId: turnMetrics.convId,
							isFamily: false,
						},
						tx.getMeta().next_commit_seq,
					),
				}));
				const clean = reopened.wasCleanClose;
				yield* reopened.finish;
				return { clean, entryCount: page.items.length, hitCount: hit.hits.length, state };
			}),
		);

		expect(durableCheck.clean).toBe(true);
		expect(durableCheck.entryCount).toBe(4);
		expect(durableCheck.hitCount).toBe(1);
		expect(durableCheck.state.meta.title).toBe("W4 Verification Complete");
		expect(durableCheck.state.req?.state).toBe("committed");
		expect(durableCheck.state.sub?.status).toBe("settled");
		expect(durableCheck.state.task?.status).toBe("completed");
		expect(durableCheck.state.cmd).toEqual({ state: "exited", exit_code: 0 });
		expect(durableCheck.state.doc?.deltaRevisions.length).toBe(1);
	});

	test("Plan 028: openSqliteDatabase reserves path and inode before pragma retry sleep and cleans up only its own reservation", async () => {
		const root = makeTempDir("open-race");
		const dir = join(root, "thr-open-race");
		const dbPath = join(dir, "thread.sqlite");
		const hardlinkPath = join(dir, "thread-hardlink.sqlite");

		await runScoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: dir,
					profile: "rollback",
					runner: makeRunner("host-alpha", "rnr-open-race-seed"),
					init: makeInitMeta("thr-open-race", { title: "Open Race Seed" }),
				});
				yield* journal.finish;
			}),
		);
		linkSync(dbPath, hardlinkPath);

		const holder = new Database(dbPath, { readwrite: true });
		holder.exec("BEGIN EXCLUSIVE");

		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const sleepEntered = yield* Deferred.make<void>();
						const releaseSleep = yield* Deferred.make<void>();
						let monoMs = 1_000;
						const blockingClock: Clock.Clock = {
							currentTimeMillisUnsafe: () => monoMs,
							currentTimeMillis: Effect.sync(() => monoMs),
							currentTimeNanosUnsafe: () => BigInt(monoMs) * 1_000_000n,
							currentTimeNanos: Effect.sync(() => BigInt(monoMs) * 1_000_000n),
							monotonicTimeNanosUnsafe: () => BigInt(monoMs) * 1_000_000n,
							monotonicTimeNanos: Effect.sync(() => BigInt(monoMs) * 1_000_000n),
							sleep: () =>
								Effect.gen(function* () {
									yield* Deferred.succeed(sleepEntered, undefined);
									yield* Deferred.await(releaseSleep);
									monoMs += 5;
								}),
						};

						const fiber1 = yield* Effect.forkChild(
							openSqliteDatabase(dbPath, "rollback", { create: false }).pipe(
								Effect.provideService(Clock.Clock, blockingClock),
							),
						);
						yield* Deferred.await(sleepEntered);

						expect(isDatabaseOpenInProcess(dbPath)).toBe(true);
						expect(isDatabaseOpenInProcess(hardlinkPath)).toBe(true);

						const samePathExit = yield* Effect.exit(
							Effect.scoped(openSqliteDatabase(dbPath, "rollback", { create: false })),
						);
						expect(Exit.isFailure(samePathExit)).toBe(true);
						if (Exit.isFailure(samePathExit)) {
							const err = Cause.squash(samePathExit.cause);
							expect(err).toBeInstanceOf(StoreError);
							expect((err as StoreError).code).toBe("already_open");
						}

						const hardlinkExit = yield* Effect.exit(
							Effect.scoped(openSqliteDatabase(hardlinkPath, "rollback", { create: false })),
						);
						expect(Exit.isFailure(hardlinkExit)).toBe(true);
						if (Exit.isFailure(hardlinkExit)) {
							const err = Cause.squash(hardlinkExit.cause);
							expect(err).toBeInstanceOf(StoreError);
							expect((err as StoreError).code).toBe("already_open");
						}

						expect(isDatabaseOpenInProcess(dbPath)).toBe(true);
						expect(isDatabaseOpenInProcess(hardlinkPath)).toBe(true);

						holder.exec("ROLLBACK");
						holder.close();
						yield* Deferred.succeed(releaseSleep, undefined);

						const conn1 = yield* Fiber.join(fiber1);
						const row = yield* conn1.readQueryOnly((tx) =>
							tx.get<{ readonly thread_id: string }>("SELECT thread_id FROM thread_meta LIMIT 1"),
						);
						expect(row?.thread_id).toBe("thr-open-race");
						yield* conn1.close;

						expect(isDatabaseOpenInProcess(dbPath)).toBe(false);
						expect(isDatabaseOpenInProcess(hardlinkPath)).toBe(false);
					}),
				),
			);

			const holder2 = new Database(dbPath, { readwrite: true });
			holder2.exec("BEGIN EXCLUSIVE");
			let elapsed = 1_000;
			const expiringClock: Clock.Clock = {
				currentTimeMillisUnsafe: () => elapsed,
				currentTimeMillis: Effect.sync(() => elapsed),
				currentTimeNanosUnsafe: () => BigInt(elapsed) * 1_000_000n,
				currentTimeNanos: Effect.sync(() => BigInt(elapsed) * 1_000_000n),
				monotonicTimeNanosUnsafe: () => BigInt(elapsed) * 1_000_000n,
				monotonicTimeNanos: Effect.sync(() => BigInt(elapsed) * 1_000_000n),
				sleep: () =>
					Effect.sync(() => {
						elapsed += 10_000;
					}),
			};
			try {
				const failExit = await Effect.runPromise(
					Effect.exit(
						Effect.scoped(
							openSqliteDatabase(dbPath, "rollback", { create: false }).pipe(
								Effect.provideService(Clock.Clock, expiringClock),
							),
						),
					),
				);
				expect(Exit.isFailure(failExit)).toBe(true);
				expect(isDatabaseOpenInProcess(dbPath)).toBe(false);
			} finally {
				holder2.exec("ROLLBACK");
				holder2.close();
			}

			await runScoped(
				Effect.gen(function* () {
					const reopened = yield* openSqliteDatabase(dbPath, "rollback", { create: false });
					yield* reopened.close;
				}),
			);
			expect(isDatabaseOpenInProcess(dbPath)).toBe(false);
		} finally {
			try {
				holder.close();
			} catch {}
		}
	});

	test("P3 perf polish: service SQLite profile sets 16 MiB journal_size_limit and bounds WAL after checkpoint", async () => {
		const root = makeTempDir("service-journal-limit");
		const serviceDbPath = join(root, "host.sqlite");
		await runScoped(
			Effect.gen(function* () {
				const conn = yield* openSqliteDatabase(serviceDbPath, "service", { create: true });
				const pragmaRow = yield* conn.readQueryOnly((tx) =>
					tx.get<{ readonly journal_size_limit: number }>("PRAGMA journal_size_limit"),
				);
				expect(pragmaRow?.journal_size_limit).toBe(16_777_216);

				yield* conn.writeImmediate((tx) => {
					tx.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, payload TEXT) STRICT");
					for (let i = 0; i < 64; i += 1) {
						tx.run("INSERT INTO items(id, payload) VALUES (?, ?)", i, "x".repeat(512));
					}
				});
				yield* conn.checkpoint("TRUNCATE");
				const walPath = `${serviceDbPath}-wal`;
				const walStat = lstatSync(walPath, { throwIfNoEntry: false });
				expect(walStat === undefined || walStat.size <= 16_777_216).toBe(true);
				yield* conn.close;
			}),
		);
	});
});
