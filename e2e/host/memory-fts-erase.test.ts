import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import { ensureHostLayoutSync } from "@hudson/host/layout";
import { eraseAccount } from "@hudson/host/removal";
import { openHostStoreWorker } from "@hudson/host/store";
import {
	makeProjectHomeService,
	type ProjectGrantClaims,
	signProjectGrantToken,
} from "@hudson/project";
import { makeAccountHomeService } from "@hudson/project/account";
import { StandingMemoryCache } from "@hudson/project/memory";
import { executiveMemoryRead } from "@hudson/project/memory-commands";
import { openAccountDatabase, openProjectDatabase } from "@hudson/project/storage";
import { sha256Hex } from "@hudson/protocol/canonical";
import { SourceSpan } from "@hudson/protocol/executive";
import type { HostId, ThreadId } from "@hudson/protocol/ids";
import { makeTranscriptStore, openThreadJournal } from "@hudson/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

const tempRoots: string[] = [];
const makeTempRoot = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
};

afterAll(() => {
	for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function walkAllFiles(dir: string, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walkAllFiles(full, out);
		else if (entry.isFile() && statSync(full).size > 0) out.push(full);
	}
	return out;
}

test("20-hit memory_read leaves standing memory byte-identical and preserves append-only order", async () => {
	const root = makeTempRoot("hh-mem-stable-");
	const projectDbPath = join(root, "project.sqlite");
	const verifyKey = crypto.getRandomValues(new Uint8Array(32));
	const scope = "proj_01J9MANT000000000000000921";
	const hostId = "host_01J9MANT000000000000000921" as HostId;
	const ownerThread = "thr_01J9MANT000000000000000922" as ThreadId;

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				yield* TestClock.setTime(1_760_000_000_000);
				const conn = yield* openProjectDatabase(projectDbPath);
				const home = yield* makeProjectHomeService(conn, { grantVerifyKey: verifyKey });
				const initGrant: ProjectGrantClaims = {
					issuer: "hudson:host:primary",
					actorId: "owner_1",
					seat: "owner",
					threadId: ownerThread,
					projectId: scope,
					homeEpoch: 1,
					hostId,
					audience: ["owner"],
					allowedOps: ["project_init"],
				};
				const initToken = yield* Effect.promise(() => signProjectGrantToken(initGrant, verifyKey));
				const initOutcome = yield* home.apply({
					op: "project_init",
					requestId: "req-init-stable",
					grant: initGrant,
					grantToken: initToken,
					args: { accountId: "acct_stable", name: "Stable", goal: "Verify cache" },
				});
				expect(initOutcome.status).toBe("ok");
				const baseGrant: ProjectGrantClaims = {
					issuer: "hudson:host:primary",
					actorId: "owner_1",
					seat: "owner",
					threadId: ownerThread,
					projectId: scope,
					homeEpoch: 1,
					hostId,
					audience: ["owner"],
					allowedOps: ["memory_write", "memory_read"],
				};

				for (const [idx, subject] of [
					"Deploy discipline",
					"Build command",
					"Release cadence",
				].entries()) {
					yield* TestClock.adjust(1_000);
					const text = `Rule ${idx}: verify artifacts before tag.`;
					const span = Schema.decodeUnknownSync(SourceSpan)({
						sourceHome: scope,
						threadId: ownerThread,
						entryId: idx + 1,
						entryDigest: sha256Hex(text),
						start: 0,
						end: Buffer.byteLength(text),
					});
					const grant: ProjectGrantClaims = {
						...baseGrant,
						memoryOrigins: [{ audience: ["owner"], span }],
					};
					const grantToken = yield* Effect.promise(() => signProjectGrantToken(grant, verifyKey));
					const outcome = yield* home.apply({
						op: "memory_write",
						requestId: `req-write-${idx}`,
						grant,
						grantToken,
						args: {
							action: "save",
							entryId: `mem-stable-${idx}`,
							expectedRevision: 0,
							category: "knowledge",
							subject,
							text,
							source_spans: [span],
						},
					});
					if (outcome.status !== "ok") throw new Error(JSON.stringify(outcome));
					expect(outcome.status).toBe("ok");
				}

				const cache = new StandingMemoryCache();
				const cacheKey = {
					scope,
					audience: "owner",
					identity: "owner",
					includePrivate: true,
					maxBytes: 4_096,
				};
				const initialRender = yield* cache.getOrRender(
					conn,
					cacheKey,
					yield* Clock.currentTimeMillis,
				);
				expect(initialRender.hit).toBe(false);
				expect(initialRender.rendering.text).toContain("Deploy discipline");
				const idxDeploy = initialRender.rendering.text.indexOf("Deploy discipline");
				const idxBuild = initialRender.rendering.text.indexOf("Build command");
				const idxRelease = initialRender.rendering.text.indexOf("Release cadence");
				expect(idxDeploy).toBeLessThan(idxBuild);
				expect(idxBuild).toBeLessThan(idxRelease);

				for (let hit = 0; hit < 20; hit++) {
					yield* TestClock.adjust(500);
					const nowMs = yield* Clock.currentTimeMillis;
					const hits = yield* conn.writeImmediate((tx) =>
						executiveMemoryRead(
							tx,
							baseGrant,
							hit % 2 === 0 ? { entryId: "mem-stable-0" } : { query: "verify artifacts" },
							`req-read-${hit}`,
							nowMs,
						),
					);
					expect(hits.length).toBeGreaterThanOrEqual(1);
				}

				const afterRender = yield* cache.getOrRender(
					conn,
					cacheKey,
					yield* Clock.currentTimeMillis,
				);
				expect(afterRender.hit).toBe(true);
				expect(afterRender.rendering.text).toBe(initialRender.rendering.text);

				cache.invalidateAll();
				const coldAfterReads = yield* cache.getOrRender(
					conn,
					cacheKey,
					yield* Clock.currentTimeMillis,
				);
				expect(coldAfterReads.hit).toBe(false);
				expect(coldAfterReads.rendering.text).toBe(initialRender.rendering.text);
			}),
		).pipe(Effect.provide(TestClock.layer())),
	);
});

test("50k-entry FTS5 transcript search delivers sub-50ms BM25 recall across boolean, phrase, prefix, field, and regex queries", async () => {
	const root = makeTempRoot("hh-fts-50k-");
	const threadDir = join(root, "thr-50k");
	const hostId = "host_01J9MANT000000000000000923" as HostId;
	const threadId = "thr_01J9MANT000000000000000923" as ThreadId;

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: {
						runnerInstanceId: "run_fts_50k",
						hostId,
						runnerVersion: "0.1.0",
					},
					init: {
						threadId,
						kind: "direct",
						role: "assistant",
						compactionProfile: "default",
						accessJson: JSON.stringify({ level: "workspace" }),
						hostId,
						placementEpoch: 1,
						placementState: "active",
						createdMs: 1_760_000_000_000,
					},
				});

				const totalEntries = 50_000;
				const batchSize = 5_000;
				for (let base = 0; base < totalEntries; base += batchSize) {
					const ops = Array.from({ length: batchSize }, (_, offset) => {
						const idx = base + offset;
						const isNeedle = idx === 12_345;
						const isSecondNeedle = idx === 44_321;
						const text = isNeedle
							? "quantum telemetry anchor calibration succeeded on vector alpha"
							: isSecondNeedle
								? "quantum telemetry fallback aborted with transient checksum"
								: `routine operational log line number ${idx} status nominal`;
						return {
							_tag: "AppendEntry" as const,
							conversationId: 1,
							kind: isNeedle ? ("assistant" as const) : ("user" as const),
							payloadJson: JSON.stringify({ text }),
							searchText: text,
						};
					});
					const committed = yield* journal.commitBatch(ops, () => true);
					expect(committed._tag).toBe("Committed");
				}

				const transcript = makeTranscriptStore(journal.connection);

				const t0 = performance.now();
				const phraseRes = yield* transcript.search({
					query: '"quantum telemetry" AND calibration NOT fallback',
					conversationId: 1,
					scope: "ancestry",
				});
				const phraseMs = performance.now() - t0;
				expect(phraseMs).toBeLessThan(50);
				expect(phraseRes.hits).toHaveLength(1);
				expect(phraseRes.hits[0]?.snippet).toContain("calibration");

				const t1 = performance.now();
				const prefixFieldRes = yield* transcript.search({
					query: "kind:assistant calib*",
					conversationId: 1,
					scope: "ancestry",
				});
				const prefixMs = performance.now() - t1;
				expect(prefixMs).toBeLessThan(50);
				expect(prefixFieldRes.hits).toHaveLength(1);

				const t2 = performance.now();
				const regexRes = yield* transcript.search({
					query: "quantum /vector\\s+alpha/",
					conversationId: 1,
					scope: "ancestry",
				});
				const regexMs = performance.now() - t2;
				expect(regexMs).toBeLessThan(50);
				expect(regexRes.hits).toHaveLength(1);
			}),
		),
	);
}, 30_000);

test("account.erase scrubs project.sqlite, account.sqlite, memory-mirrors, exports, and keychain leaving zero canary bytes on disk", async () => {
	const root = makeTempRoot("hh-erase-canary-");
	const { layout } = ensureHostLayoutSync(root);
	const accountId = "acct_01J9MANT000000000000000924";
	const canary = "CANARY_ERASE_SECRET_TOKEN_994411";
	const sessionRef = `sess_${accountId}`;
	const keychainStore = new Map<string, string>([
		[`hudson.inference.session:${sessionRef}`, canary],
	]);

	const projectsDir = join(layout.home, "projects");
	const projectDir = join(projectsDir, "proj_canary");
	const accountDbPath = join(projectsDir, "account.sqlite");
	const projectDbPath = join(projectDir, "project.sqlite");
	mkdirSync(projectDir, { recursive: true, mode: 0o700 });
	chmodSync(projectsDir, 0o700);
	chmodSync(projectDir, 0o700);
	const mirrorsDir = join(layout.home, "memory-mirrors", "proj_canary");
	const exportEntryDir = join(layout.exportsDir, "exp_canary_1");
	mkdirSync(mirrorsDir, { recursive: true });
	mkdirSync(exportEntryDir, { recursive: true });
	writeFileSync(join(mirrorsDir, "standing.md"), `Mirror secret: ${canary}\n`);
	writeFileSync(join(exportEntryDir, "snapshot.json"), JSON.stringify({ secret: canary }));

	const verifyKey = crypto.getRandomValues(new Uint8Array(32));
	const hostId = "host_01J9MANT000000000000000924" as HostId;
	const ownerThread = "thr_01J9MANT000000000000000925" as ThreadId;

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const acctConn = yield* openAccountDatabase(accountDbPath);
				const acctHome = makeAccountHomeService(acctConn, { grantVerifyKey: verifyKey });
				yield* acctHome.bootstrap({
					accountId,
					chiefThreadId: ownerThread,
					chiefHostId: hostId,
					ownerName: "Owner",
					timezone: "UTC",
				});
				const acctSpan = Schema.decodeUnknownSync(SourceSpan)({
					sourceHome: accountId,
					threadId: ownerThread,
					entryId: 1,
					entryDigest: sha256Hex(canary),
					start: 0,
					end: Buffer.byteLength(canary),
				});
				const acctGrant: ProjectGrantClaims = {
					issuer: "hudson:host:primary",
					actorId: "owner_1",
					seat: "owner",
					threadId: ownerThread,
					projectId: accountId,
					homeEpoch: 1,
					hostId,
					audience: ["owner"],
					allowedOps: ["memory_write"],
					memoryOrigins: [{ audience: ["owner"], span: acctSpan }],
				};
				const acctToken = yield* Effect.promise(() =>
					signProjectGrantToken(acctGrant, verifyKey, {
						jwtAudience: `hudson:account:${accountId}`,
					}),
				);
				const acctMemRes = yield* acctHome.applyMission({
					op: "memory_write",
					requestId: "req-acct-mem-canary",
					grant: acctGrant,
					grantToken: acctToken,
					args: {
						action: "save",
						entryId: "m1",
						expectedRevision: 0,
						category: "knowledge",
						subject: "Canary",
						text: canary,
						source_spans: [acctSpan],
					},
				});
				expect(acctMemRes.status).toBe("ok");

				const projConn = yield* openProjectDatabase(projectDbPath);
				const projHome = yield* makeProjectHomeService(projConn, { grantVerifyKey: verifyKey });
				const projInitGrant: ProjectGrantClaims = {
					issuer: "hudson:host:primary",
					actorId: "owner_1",
					seat: "owner",
					threadId: ownerThread,
					projectId: "proj_canary",
					homeEpoch: 1,
					hostId,
					audience: ["owner"],
					allowedOps: ["project_init", "memory_write"],
				};
				const projInitToken = yield* Effect.promise(() =>
					signProjectGrantToken(projInitGrant, verifyKey),
				);
				const projInitRes = yield* projHome.apply({
					op: "project_init",
					requestId: "req-proj-init-canary",
					grant: projInitGrant,
					grantToken: projInitToken,
					args: { accountId, name: "Canary", goal: "Erase" },
				});
				expect(projInitRes.status).toBe("ok");
				const projSpan = Schema.decodeUnknownSync(SourceSpan)({
					sourceHome: "proj_canary",
					threadId: ownerThread,
					entryId: 2,
					entryDigest: sha256Hex(canary),
					start: 0,
					end: Buffer.byteLength(canary),
				});
				const projMemGrant: ProjectGrantClaims = {
					...projInitGrant,
					allowedOps: ["memory_write"],
					memoryOrigins: [{ audience: ["owner"], span: projSpan }],
				};
				const projMemToken = yield* Effect.promise(() =>
					signProjectGrantToken(projMemGrant, verifyKey),
				);
				const projMemRes = yield* projHome.apply({
					op: "memory_write",
					requestId: "req-proj-mem-canary",
					grant: projMemGrant,
					grantToken: projMemToken,
					args: {
						action: "save",
						entryId: "m2",
						expectedRevision: 0,
						category: "knowledge",
						subject: "Project Canary",
						text: canary,
						source_spans: [projSpan],
					},
				});
				expect(projMemRes.status).toBe("ok");
			}),
		),
	);

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const identity = yield* loadOrCreateHostIdentity(layout);
				const store = yield* openHostStoreWorker({
					databasePath: layout.hostDb,
				});
				yield* store.setKv("inference_profile:prof_canary", { accountId, sessionRef });
				const receipt = yield* eraseAccount({
					layout,
					store,
					identity,
					accountId,
					requestId: "req-erase-canary-1",
					keychainBackend: {
						get: async ({ service, name }) => keychainStore.get(`${service}:${name}`) ?? null,
						delete: async ({ service, name }) => keychainStore.delete(`${service}:${name}`),
					},
					deleteThread: () =>
						Effect.succeed({
							requestId: "req-del-none",
							threadId: "thr_none",
							trashDir: join(root, "trash"),
							placementEpoch: 1,
							deletedAtMs: 1,
							purgeAfterMs: 2,
							replayed: false,
						}),
				});
				expect(receipt.accountId).toBe(accountId);
				expect(receipt.erasureId.startsWith("era_")).toBe(true);
				expect(receipt.signature.length).toBeGreaterThan(10);
			}),
		),
	);

	expect(existsSync(accountDbPath)).toBe(false);
	expect(existsSync(projectDbPath)).toBe(false);
	expect(existsSync(join(mirrorsDir, "standing.md"))).toBe(false);
	expect(existsSync(join(exportEntryDir, "snapshot.json"))).toBe(false);
	expect(keychainStore.size).toBe(0);

	const remainingFiles = walkAllFiles(layout.home);
	const canaryBytes = Buffer.from(canary, "utf8");
	for (const filePath of remainingFiles) {
		if (filePath.endsWith(".sqlite")) {
			const db = new Database(filePath, { readonly: true });
			db.close();
		}
		const content = readFileSync(filePath);
		expect(content.includes(canaryBytes)).toBe(false);
	}
});
