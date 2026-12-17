import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import {
	chmodSync,
	copyFileSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signedBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	hexEncode,
	p256Keygen,
	p256Sign,
	p256Verify,
} from "@hudson/protocol/crypto";
import type { HostId, ProjectId, RequestId, SecretHandleId, ThreadId } from "@hudson/protocol/ids";
import { UPDATE_FEED_DOMAIN } from "@hudson/protocol/release";
import { makeTimingFromClock, Timing } from "@hudson/shared/timing";
import { openThreadJournal } from "@hudson/store/journal";
import { bunSqliteToSqlExecutor, openSqliteDatabase } from "@hudson/store/sqlite";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import { zipSync } from "fflate";
import {
	AUDIT_SCHEMA_V1_SQL,
	type AuditNotice,
	type AuditSignatureVerifier,
	assembleRedactedBundleBytes,
	type BundleManifest,
	createRedactor,
	diagnosticText,
	formatLocalCrashRecord,
	installScopedFatalLogFlush,
	KNOWN_RELEASE_ASSETS,
	listAuditSegments,
	makeAuditLedger,
	makeDiagnosticBundle,
	makeDiagnosticLog,
	makeDoctorRegistry,
	makeLocalDoctor,
	makeMemoryProductStorage,
	makeObservability,
	makeOtlpExporter,
	makeProductTelemetry,
	OTLP_QUEUE_CAPACITY,
	PRODUCT_MAX_LOG_TAIL_BYTES,
	Redactor,
	RedactorLive,
	registerDaemonDoctorRows,
	type SignedAuditCheckpoint,
	scrubEmailsLinear,
	type TelemetrySpanRecord,
	verifiedChannelTargets,
	verifyAuditChain,
	verifyBundleArchive,
} from "../src/index.ts";

const tempRoots: string[] = [];

function makePrivateTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	chmodSync(dir, 0o700);
	tempRoots.push(dir);
	return dir;
}

function makeWritableRecursive(dir: string): void {
	try {
		chmodSync(dir, 0o700);
	} catch {}
	const auditSub = join(dir, "audit");
	try {
		chmodSync(auditSub, 0o700);
		for (const entry of readdirSync(auditSub)) {
			const entryPath = join(auditSub, entry);
			try {
				const st = statSync(entryPath);
				if (st.isDirectory()) {
					chmodSync(entryPath, 0o700);
					for (const child of readdirSync(entryPath)) {
						try {
							chmodSync(join(entryPath, child), 0o600);
						} catch {}
					}
				} else {
					chmodSync(entryPath, 0o600);
				}
			} catch {}
		}
	} catch {}
}

afterEach(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (!dir) continue;
		makeWritableRecursive(dir);
		rmSync(dir, { recursive: true, force: true });
	}
});

const HOST_ID = "hst_01ARZ3NDEKTSV4RRFFQ69G5FAV" as HostId;
const THREAD_A = "thr_01ARZ3NDEKTSV4RRFFQ69G5FAV" as ThreadId;
const THREAD_B = "thr_01ARZ3NDEKTSV4RRFFQ69G5FAW" as ThreadId;
const PROJECT_A = "prj_01ARZ3NDEKTSV4RRFFQ69G5FAV" as ProjectId;
const SECRET_HANDLE = "sec_01ARZ3NDEKTSV4RRFFQ69G5FAV" as SecretHandleId;
const REQ_ID_1 = "550e8400-e29b-71d4-a716-446655440001" as RequestId;
const REQ_ID_2 = "550e8400-e29b-71d4-a716-446655440002" as RequestId;

const TestTimingLive = Layer.effect(
	Timing,
	Effect.map(Clock.Clock, (clock) => makeTimingFromClock(clock)),
);

function makeTestEnvLayer() {
	const testClock = TestClock.layer();
	const timingLayer = Layer.provide(TestTimingLive, testClock);
	return Layer.mergeAll(testClock, timingLayer, RedactorLive);
}

function makeHexId(seed: number, len: number): string {
	return seed.toString(16).padStart(len, "0").slice(-len);
}

function encodeAllSixForms(secret: string): readonly string[] {
	const bytes = new TextEncoder().encode(secret);
	const hex = hexEncode(bytes);
	const base64 = Buffer.from(bytes).toString("base64");
	const base64Unpadded = base64.replace(/=+$/u, "");
	const base64url = base64UrlEncode(bytes);
	const uri = encodeURIComponent(secret);
	const form = new URLSearchParams([["v", secret]]).toString().slice(2);
	return [
		secret,
		hex,
		hex.toUpperCase(),
		base64,
		base64Unpadded,
		base64url,
		uri,
		uri.replace(/%[0-9A-F]{2}/gu, (m) => m.toLowerCase()),
		form,
		form.replace(/%[0-9A-F]{2}/gu, (m) => m.toLowerCase()),
	].filter((f) => f.length > 0);
}

function makeCrc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < bytes.byteLength; i++) {
		crc ^= bytes[i] ?? 0;
		for (let j = 0; j < 8; j++) {
			crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function buildRawStoredZip(
	entries: readonly {
		readonly cdName: string;
		readonly localName?: string;
		readonly content: Uint8Array;
		readonly localExtra?: Uint8Array;
		readonly cdExtra?: Uint8Array;
	}[],
): Uint8Array {
	const encoder = new TextEncoder();
	const localParts: Uint8Array[] = [];
	const cdParts: Uint8Array[] = [];
	let offset = 0;
	for (const entry of entries) {
		const localNameBytes = encoder.encode(entry.localName ?? entry.cdName);
		const cdNameBytes = encoder.encode(entry.cdName);
		const localExtra = entry.localExtra ?? new Uint8Array(0);
		const cdExtra = entry.cdExtra ?? new Uint8Array(0);
		const crc = makeCrc32(entry.content);
		const size = entry.content.byteLength;

		const lh = new Uint8Array(30 + localNameBytes.byteLength + localExtra.byteLength);
		const lhv = new DataView(lh.buffer);
		lhv.setUint32(0, 0x04034b50, true);
		lhv.setUint16(4, 20, true);
		lhv.setUint16(6, 0, true);
		lhv.setUint16(8, 0, true);
		lhv.setUint32(14, crc, true);
		lhv.setUint32(18, size, true);
		lhv.setUint32(22, size, true);
		lhv.setUint16(26, localNameBytes.byteLength, true);
		lhv.setUint16(28, localExtra.byteLength, true);
		lh.set(localNameBytes, 30);
		lh.set(localExtra, 30 + localNameBytes.byteLength);
		localParts.push(lh, entry.content);

		const cd = new Uint8Array(46 + cdNameBytes.byteLength + cdExtra.byteLength);
		const cdv = new DataView(cd.buffer);
		cdv.setUint32(0, 0x02014b50, true);
		cdv.setUint16(4, 20, true);
		cdv.setUint16(6, 20, true);
		cdv.setUint16(8, 0, true);
		cdv.setUint16(10, 0, true);
		cdv.setUint32(16, crc, true);
		cdv.setUint32(20, size, true);
		cdv.setUint32(24, size, true);
		cdv.setUint16(28, cdNameBytes.byteLength, true);
		cdv.setUint16(30, cdExtra.byteLength, true);
		cdv.setUint32(42, offset, true);
		cd.set(cdNameBytes, 46);
		cd.set(cdExtra, 46 + cdNameBytes.byteLength);
		cdParts.push(cd);

		offset += lh.byteLength + size;
	}
	const cdBytes = Buffer.concat(cdParts);
	const eocd = new Uint8Array(22);
	const eocdv = new DataView(eocd.buffer);
	eocdv.setUint32(0, 0x06054b50, true);
	eocdv.setUint16(8, entries.length, true);
	eocdv.setUint16(10, entries.length, true);
	eocdv.setUint32(12, cdBytes.byteLength, true);
	eocdv.setUint32(16, offset, true);
	return Uint8Array.from(Buffer.concat([...localParts, cdBytes, eocd]));
}

describe("@hudson/telemetry Ring 1 verification suite", () => {
	test("property: streaming Redactor scrubs all 6 encodings across arbitrary UTF-8 & surrogate splits and linear-time adversarial inputs", async () => {
		const secretArb = fc
			.string({ minLength: 10, maxLength: 28 })
			.filter(
				(s) =>
					s.isWellFormed() &&
					!s.includes("[REDACTED]") &&
					!s.includes("{{secret:") &&
					/[A-Za-z0-9]/.test(s) &&
					/[+/=?!&% :\\\x22]/.test(s),
			);

		await fc.assert(
			fc.asyncProperty(
				secretArb,
				fc.array(fc.integer({ min: 1, max: 19 }), { minLength: 2, maxLength: 24 }),
				async (secret, splitSizes) => {
					const redactor = createRedactor();
					try {
						await Effect.runPromise(redactor.register(SECRET_HANDLE, Redacted.make(secret)));
						const forms = encodeAllSixForms(secret);
						const payload = forms.map((form, i) => `seg${i}=\u{1F680}${form}\u{1F525}`).join(" | ");

						const byteStream = redactor.threadByteStream();
						const rawBytes = new TextEncoder().encode(payload);
						const outBytes: Uint8Array[] = [];
						let pos = 0;
						let idx = 0;
						while (pos < rawBytes.byteLength) {
							const step = splitSizes[idx % splitSizes.length] ?? 3;
							const piece = byteStream.push(rawBytes.subarray(pos, pos + step));
							if (piece.byteLength > 0) outBytes.push(Uint8Array.from(piece));
							pos += step;
							idx += 1;
						}
						const tailBytes = byteStream.flush();
						if (tailBytes.byteLength > 0) outBytes.push(Uint8Array.from(tailBytes));
						const byteResult = new TextDecoder().decode(Buffer.concat(outBytes));

						const textStream = redactor.threadTextStream();
						let textResult = "";
						let tPos = 0;
						let tIdx = 0;
						while (tPos < payload.length) {
							const step = splitSizes[tIdx % splitSizes.length] ?? 1;
							textResult += textStream.push(payload.slice(tPos, tPos + step));
							tPos += step;
							tIdx += 1;
						}
						textResult += textStream.flush();

						expect(textResult).toBe(byteResult);
						expect(textResult).toContain("\u{1F680}");
						expect(textResult).toContain("\u{1F525}");
						expect(textResult).toContain(`{{secret:${SECRET_HANDLE}}}`);
						for (const form of forms) {
							expect(byteResult).not.toContain(form);
							expect(textResult).not.toContain(form);
						}

						const jsonEscapedLine = JSON.stringify({
							msg: `escaped=${secret}`,
							unicodeEscaped: secret.replace(/./gu, (ch) =>
								(ch.codePointAt(0) ?? 128) < 128
									? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
									: ch,
							),
						});
						const escapedChars = secret
							.split("")
							.map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
							.join("");
						const manualJson = `{"nested":"${escapedChars}"}`;
						const diagOut = diagnosticText(`${jsonEscapedLine}\n${manualJson}`, redactor);
						expect(diagOut).not.toContain(secret);
					} finally {
						await Effect.runPromise(redactor.dispose());
					}
				},
			),
			{ numRuns: 35 },
		);

		const redactor = createRedactor();
		const boundarySecret = "sk_live_BoundarySecretToken998877665544332211";
		await Effect.runPromise(redactor.register(SECRET_HANDLE, Redacted.make(boundarySecret)));

		const advPem = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(80_000)}`;
		const advJwt = `eyJhbGciOiJIUzI1NiJ9.${"B".repeat(60_000)}.${"C".repeat(20_000)}`;
		const advEmail = `${"x".repeat(60_000)} user.name+tag@corp.example.com ${"y".repeat(40_000)}`;
		const advUrl = "https://admin:SuperSecretPass99@internal.example.com/api?token=abc1234567890";

		const t0 = performance.now();
		const pemOut = redactor.diagnostic(advPem);
		const jwtOut = redactor.diagnostic(advJwt);
		const emailOut = scrubEmailsLinear(advEmail);
		const urlOut = redactor.diagnostic(advUrl);
		const elapsedMs = performance.now() - t0;

		expect(elapsedMs).toBeLessThan(500);
		expect(pemOut).toBeDefined();
		expect(jwtOut).toContain("[REDACTED]");
		expect(jwtOut).not.toContain("eyJhbGciOiJIUzI1NiJ9");
		expect(emailOut).toContain("[REDACTED]");
		expect(emailOut).not.toContain("user.name+tag@corp.example.com");
		expect(urlOut).not.toContain("SuperSecretPass99");

		const prefixLen = PRODUCT_MAX_LOG_TAIL_BYTES - 15;
		const straddlingStderr = `${"p".repeat(12_000)}${boundarySecret}${"q".repeat(prefixLen)}`;
		const crashRecord = formatLocalCrashRecord(
			{
				requestId: REQ_ID_1,
				occurredAt: 1_760_000_000_000,
				process: "runner",
				exitCode: 1,
				signal: null,
				buildId: "0.0.0",
				stderr: straddlingStderr,
			},
			redactor,
		);
		expect(Buffer.byteLength(crashRecord.stderr, "utf8")).toBeLessThanOrEqual(
			PRODUCT_MAX_LOG_TAIL_BYTES,
		);
		expect(crashRecord.stderr).not.toContain(boundarySecret);
		expect(crashRecord.stderr).not.toContain("BoundarySecretToken");

		await Effect.runPromise(redactor.dispose());
	});

	test("DiagnosticLog: FIFO 1,000-record flush, 1s TestClock cadence, 4 MiB ring eviction, partial-line recovery & bounded ENOSPC shutdown", async () => {
		const home = makePrivateTempDir("hudson-diag-log-");
		const envLayer = makeTestEnvLayer();

		const program = Effect.gen(function* () {
			const scope1 = yield* Scope.make();
			const log1 = yield* makeDiagnosticLog({
				home,
				host: HOST_ID,
				source: { src: "daemon" },
				level: "INFO",
				flushIntervalMs: 1_000,
			}).pipe(Effect.provideService(Scope.Scope, scope1));

			for (let i = 0; i < 1_000; i++) {
				log1.write("INFO", "fifo.event", { count: i });
			}
			yield* log1.flush();

			const diskAfterFifo = readFileSync(log1.filePath, "utf8").trim().split("\n");
			expect(diskAfterFifo.length).toBe(1_000);
			for (let i = 0; i < 1_000; i++) {
				const parsed = JSON.parse(diskAfterFifo[i] ?? "{}") as { count?: number; msg?: string };
				expect(parsed.msg).toBe("fifo.event");
				expect(parsed.count).toBe(i);
			}

			log1.write("INFO", "cadence.event", { count: 9_999 });
			yield* TestClock.adjust(Duration.millis(500));
			const beforeCadence = readFileSync(log1.filePath, "utf8").trim().split("\n");
			expect(beforeCadence.length).toBe(1_000);

			yield* TestClock.adjust(Duration.millis(600));
			yield* Effect.yieldNow;
			yield* log1.flush();
			const afterCadence = readFileSync(log1.filePath, "utf8").trim().split("\n");
			expect(afterCadence.length).toBe(1_001);
			expect((JSON.parse(afterCadence[1_000] ?? "{}") as { count?: number }).count).toBe(9_999);

			const bigMessage = `ring.debug.${"D".repeat(32_000)}`;
			for (let i = 0; i < 160; i++) {
				log1.write("DEBUG", bigMessage, { count: i });
			}
			const ringStats = log1.debugRingStats();
			expect(ringStats).toBeDefined();
			if (ringStats) {
				expect(ringStats.maxBytes).toBe(4 * 1024 * 1024);
				expect(ringStats.usedBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
				expect(ringStats.droppedCount).toBeGreaterThan(0);
			}
			const snapshotText = new TextDecoder().decode(log1.debugSnapshot());
			const snapLines = snapshotText.trim().split("\n");
			expect(snapLines.length).toBeGreaterThan(0);
			const lastSnap = JSON.parse(snapLines[snapLines.length - 1] ?? "{}") as { count?: number };
			expect(lastSnap.count).toBe(159);
			const firstSnap = JSON.parse(snapLines[0] ?? "{}") as { count?: number };
			expect(firstSnap.count).toBeGreaterThan(0);

			yield* Scope.close(scope1, Exit.void);

			const partialPath = log1.filePath;
			const existingBytes = readFileSync(partialPath);
			writeFileSync(partialPath, Buffer.concat([existingBytes, Buffer.from('{"truncated":tru')]));

			const scope2 = yield* Scope.make();
			const log2 = yield* makeDiagnosticLog({
				home,
				host: HOST_ID,
				source: { src: "daemon" },
				level: "INFO",
			}).pipe(Effect.provideService(Scope.Scope, scope2));

			log2.write("INFO", "after.recovery", { count: 42 });
			yield* log2.flush();
			const recoveredLines = readFileSync(partialPath, "utf8").trim().split("\n");
			expect(recoveredLines.length).toBe(1_002);
			for (const line of recoveredLines.slice(-3)) {
				expect(() => JSON.parse(line)).not.toThrow();
			}
			expect(
				(JSON.parse(recoveredLines[recoveredLines.length - 1] ?? "{}") as { msg?: string }).msg,
			).toBe("after.recovery");
			yield* Scope.close(scope2, Exit.void);

			const enospcHome = makePrivateTempDir("hudson-diag-enospc-");
			const scope3 = yield* Scope.make();
			const log3 = yield* makeDiagnosticLog({
				home: enospcHome,
				host: HOST_ID,
				source: { src: "daemon" },
				level: "INFO",
				beforeAppend: async () => {
					const err = new Error("no space left on device") as NodeJS.ErrnoException;
					err.code = "ENOSPC";
					throw err;
				},
			}).pipe(Effect.provideService(Scope.Scope, scope3));

			for (let i = 0; i < 20; i++) {
				log3.write("INFO", "enospc.event", { count: i });
			}
			yield* log3.flush();
			expect(log3.storageFailures()).toBeGreaterThan(0);
			expect(log3.dropped()).toBeGreaterThan(0);
			yield* log3.close();
			yield* Scope.close(scope3, Exit.void);
		}).pipe(Effect.provide(envLayer));

		await Effect.runPromise(program);
	});

	test("Observability, OtlpExporter & ProductTelemetry: µs spans, R22 metrics, 700-trace SQLite queries, NO_CONTENT stripping, 16-cap, 307 no-retry, consent/DNT purge & 503 retries", async () => {
		const home = makePrivateTempDir("hudson-obs-");
		const envLayer = makeTestEnvLayer();

		const program = Effect.gen(function* () {
			const redactor = yield* Redactor;
			const tagSecret = "sk_live_MetricTagSecretValue991122";
			yield* redactor.register(SECRET_HANDLE, Redacted.make(tagSecret));

			const dbScope = yield* Scope.make();
			const conn = yield* openSqliteDatabase(join(home, "telemetry.sqlite"), "service").pipe(
				Effect.provideService(Scope.Scope, dbScope),
			);
			const sql = bunSqliteToSqlExecutor(conn);

			const obsScope = yield* Scope.make();
			const obs = yield* makeObservability({
				sql,
				scope: { thread: THREAD_A, host: HOST_ID, role: "worker", project: PROJECT_A },
				flushIntervalMs: 5_000,
			}).pipe(Effect.provideService(Scope.Scope, obsScope));

			yield* obs.recordPublishToPaint(12.5, `web-${tagSecret}`);
			yield* obs.recordPublishToPaint(Number.NaN, "web-nan");
			yield* obs.recordPublishToPaint(Number.POSITIVE_INFINITY, "web-inf");
			yield* obs.recordCommitToDurableAck(4.2, "thread", `write-${tagSecret}`);
			yield* obs.recordRingRetainedBytes(2048, "events");
			yield* obs.recordRingStaleRecovery("events", "gap");
			yield* obs.recordAllocationBytes(4096, "policy");
			yield* obs.recordStoreLatency(2.1, "commit", "host");
			yield* obs.recordSandboxLatency(15.0, "spawn");
			yield* obs.recordJudgeLatency(25.0, "allow");
			yield* obs.recordLoopDelay(3.5);
			yield* obs.flush();

			const snap = yield* obs.snapshotLocalMetrics();
			const serializedSnap = JSON.stringify(snap);
			expect(serializedSnap).not.toContain(tagSecret);
			const paintMetrics = yield* obs.queryMetrics({ name: "hudson.ui.publish_to_paint_ms" });
			expect(paintMetrics.length).toBe(1);
			expect(paintMetrics[0]?.count).toBe(1);
			expect(paintMetrics[0]?.sum).toBe(12.5);
			expect(String(paintMetrics[0]?.attributes.surface)).toContain(`{{secret:${SECRET_HANDLE}}}`);

			const baseUs = 1_760_000_000_000_000;
			const spansToIngest: TelemetrySpanRecord[] = [];
			for (let i = 1; i <= 700; i++) {
				const traceId = makeHexId(i, 32);
				const rootId = makeHexId(i * 10 + 1, 16);
				const childId = makeHexId(i * 10 + 2, 16);
				const startUs = baseUs + i * 10_000;
				spansToIngest.push({
					id: rootId,
					traceId,
					name: "hudson.run",
					kind: "internal",
					startedUs: startUs,
					endedUs: startUs + 5_000,
					startedMs: startUs / 1_000,
					endedMs: (startUs + 5_000) / 1_000,
					attributes: {
						"hudson.thread.id": THREAD_A,
						"hudson.host.id": HOST_ID,
						"hudson.role": "worker",
						role: "worker",
						model: "gpt-5.2-codex",
					},
					events: [],
					links: [],
					status: "ok",
				});
				if (i % 70 === 0) {
					spansToIngest.push({
						id: childId,
						traceId,
						parentId: rootId,
						name: "hudson.turn.phase",
						kind: "internal",
						startedUs: startUs + 1_000,
						endedUs: startUs + 4_000,
						startedMs: (startUs + 1_000) / 1_000,
						endedMs: (startUs + 4_000) / 1_000,
						attributes: {
							"hudson.thread.id": THREAD_A,
							phase: "tool",
							"tool.name": "shell",
							"hudson.tool.error_class": "tool.timeout",
						},
						events: [],
						links: [],
						status: "error",
					});
				}
			}
			yield* obs.ingestBatch({ spans: spansToIngest, metrics: [] }, THREAD_A);
			yield* obs.flush();

			const newest20 = yield* obs.findTraces({ threadId: THREAD_A, limit: 20 });
			expect(newest20.length).toBe(20);
			expect(newest20[0]?.traceId).toBe(makeHexId(700, 32));
			expect(newest20[0]?.status).toBe("error");
			expect(newest20[1]?.traceId).toBe(makeHexId(699, 32));
			expect(newest20[1]?.status).toBe("ok");
			for (let k = 1; k < newest20.length; k++) {
				const prev = newest20[k - 1];
				const curr = newest20[k];
				if (prev && curr) {
					expect(prev.startedMs).toBeGreaterThanOrEqual(curr.startedMs);
				}
			}

			const errorTraces = yield* obs.findTraces({
				threadId: THREAD_A,
				status: "error",
				limit: 50,
			});
			expect(errorTraces.length).toBe(10);
			expect(errorTraces.every((t) => t.status === "error")).toBe(true);

			const okTraces = yield* obs.findTraces({ threadId: THREAD_A, status: "ok", limit: 25 });
			expect(okTraces.length).toBe(25);
			expect(okTraces.every((t) => t.status === "ok")).toBe(true);
			expect(okTraces[0]?.traceId).toBe(makeHexId(699, 32));

			yield* Scope.close(obsScope, Exit.void);
			yield* Scope.close(dbScope, Exit.void);

			const sentBodies: { readonly url: string; readonly body: string }[] = [];
			let redirectCalls = 0;
			let releaseFirst: (() => void) | undefined;
			const firstInFlight = new Promise<void>((resolveReady) => {
				releaseFirst = resolveReady;
			});
			let sawFirstTrace = false;

			const otlpScope = yield* Scope.make();
			const exporter = yield* makeOtlpExporter({
				environment: {
					OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.invalid",
					OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
				},
				captureMode: "NO_CONTENT",
				deliver: async (input, init) => {
					const body = typeof init.body === "string" ? init.body : "";
					if (input.endsWith("/v1/logs")) {
						redirectCalls += 1;
						return new Response(null, {
							status: 307,
							headers: { location: "https://other.invalid" },
						});
					}
					sentBodies.push({ url: input, body });
					if (input.endsWith("/v1/traces") && !sawFirstTrace) {
						sawFirstTrace = true;
						await firstInFlight;
					}
					return new Response("{}", { status: 200 });
				},
			}).pipe(Effect.provideService(Scope.Scope, otlpScope));

			expect(exporter.captureMode).toBe("NO_CONTENT");

			const sampleSpan = (idx: number): TelemetrySpanRecord => ({
				id: makeHexId(idx, 16),
				traceId: makeHexId(idx, 32),
				name: "hudson.inference.request",
				kind: "client",
				startedUs: baseUs + idx * 1_000,
				endedUs: baseUs + idx * 1_000 + 500,
				startedMs: (baseUs + idx * 1_000) / 1_000,
				endedMs: (baseUs + idx * 1_000 + 500) / 1_000,
				attributes: {
					model: "gpt-5.2-codex",
					"gen_ai.input.messages": "NEVER_EXPORT_PROMPT",
					"gen_ai.output.messages": "NEVER_EXPORT_COMPLETION",
					"gen_ai.tool.call.arguments": "NEVER_EXPORT_ARGS",
					"gen_ai.tool.call.result": "NEVER_EXPORT_RESULT",
				},
				events: [],
				links: [],
				status: "ok",
			});

			yield* exporter.publishCapture({
				kind: "input",
				traceId: makeHexId(1, 32),
				spanId: makeHexId(1, 16),
				timestampMs: 1_760_000_000_000,
				data: { secretPrompt: "must-not-leave" },
			});
			expect(exporter.stats().logs.enqueued).toBe(0);

			yield* exporter.publishLogs([
				{
					traceId: makeHexId(2, 32),
					spanId: makeHexId(2, 16),
					timestampMs: 1_760_000_000_000,
					eventName: "gen_ai.audit",
					attributes: {
						"gen_ai.input.messages": "STRIP_ME",
						"hudson.host.id": HOST_ID,
					},
				},
			]);

			for (let i = 1; i <= OTLP_QUEUE_CAPACITY + 5; i++) {
				yield* exporter.publishBatch({ spans: [sampleSpan(i)], metrics: [] }, THREAD_A, false);
			}
			const capStats = exporter.stats().traces;
			expect(capStats.enqueued).toBe(OTLP_QUEUE_CAPACITY);
			expect(capStats.dropped).toBe(5);

			releaseFirst?.();
			yield* exporter.drain();

			expect(redirectCalls).toBe(1);
			expect(exporter.stats().logs.failed).toBe(1);
			expect(exporter.stats().traces.sent).toBe(OTLP_QUEUE_CAPACITY);

			for (const sent of sentBodies) {
				expect(sent.body).not.toContain("NEVER_EXPORT_PROMPT");
				expect(sent.body).not.toContain("NEVER_EXPORT_COMPLETION");
				expect(sent.body).not.toContain("NEVER_EXPORT_ARGS");
				expect(sent.body).not.toContain("NEVER_EXPORT_RESULT");
				expect(sent.body).not.toContain("gen_ai.input.messages");
			}
			yield* Scope.close(otlpScope, Exit.void);

			const rawStorage = new Map<string, string>();
			const storage = {
				getItem: (k: string) => rawStorage.get(k) ?? null,
				setItem: (k: string, v: string) => {
					rawStorage.set(k, v);
				},
				removeItem: (k: string) => {
					rawStorage.delete(k);
				},
			};
			let dnt = false;
			let productAttempts = 0;
			const deliveredBatches: string[] = [];

			const feedKeys = p256Keygen();
			const feedRecord = {
				channel: "stable",
				current: "https://releases.hudson.invalid/releases/0.2.0/manifest.json",
				previous: "https://releases.hudson.invalid/releases/0.1.0/manifest.json",
				rollout: {
					percent: 100,
					startedAt: "2026-01-01T00:00:00.000Z",
				},
			};
			const feedSig = p256Sign(feedKeys.privateKey, signedBytes(UPDATE_FEED_DOMAIN, feedRecord));
			const verifiedTargets = yield* verifiedChannelTargets(
				"stable",
				feedRecord,
				feedSig,
				(payload, sig) => Effect.sync(() => p256Verify(feedKeys.publicKey, payload, sig)),
			);
			expect(verifiedTargets).toEqual(["0.2.0", "0.1.0"]);
			const verifiedSet = new Set(verifiedTargets);

			const prodScope = yield* Scope.make();
			const product = yield* makeProductTelemetry({
				storage,
				endpoint: "https://telemetry.hudson.invalid/v1/product",
				doNotTrack: () => dnt,
				verifiedUpdateTargets: () => verifiedSet,
				random: () => 0.5,
				deliver: async (_endpoint, init) => {
					productAttempts += 1;
					if (productAttempts === 1) {
						return new Response("busy", { status: 503 });
					}
					deliveredBatches.push(typeof init.body === "string" ? init.body : "");
					return new Response("ok", { status: 200 });
				},
			}).pipe(Effect.provideService(Scope.Scope, prodScope));

			yield* product.setConsent({ usage: true, crashes: true });
			const validCrash = product.formatCrashReport({
				buildId: "0.0.0",
				os: "macos",
				arch: "arm64",
				target: "bun-darwin-arm64",
				stack: [
					"Error: boom",
					`    at run (/Users/alice/app/${KNOWN_RELEASE_ASSETS[0]}:42:7)`,
					"    at secretFn (/Users/alice/private/custom-plugin.ts:10:2)",
				].join("\n"),
			});
			expect(validCrash).toBeDefined();
			if (validCrash) {
				expect(validCrash.frames).toEqual([
					{ asset: KNOWN_RELEASE_ASSETS[0], line: 42, column: 7 },
				]);
			}

			const acceptedUpdate = yield* product.record({
				kind: "update_outcome",
				fields: {
					outcome: "applied",
					fromVersion: "0.0.0",
					toVersion: "0.2.0",
					os: "macos",
					arch: "arm64",
				},
			});
			expect(acceptedUpdate).toBe(true);

			const rejectedUpdate = yield* product.record({
				kind: "update_outcome",
				fields: {
					outcome: "applied",
					fromVersion: "0.0.0",
					toVersion: "9.9.9",
					os: "macos",
					arch: "arm64",
				},
			});
			expect(rejectedUpdate).toBe(false);

			if (validCrash) {
				yield* product.record(validCrash);
			}
			yield* product.threadStarted(THREAD_A);

			yield* TestClock.adjust(Duration.hours(1));
			yield* Effect.yieldNow;
			yield* product.flush();
			expect(productAttempts).toBe(1);
			expect(deliveredBatches.length).toBe(0);

			yield* TestClock.adjust(Duration.minutes(2));
			yield* Effect.yieldNow;
			yield* product.flush();
			expect(productAttempts).toBe(2);
			expect(deliveredBatches.length).toBe(1);

			yield* product.record({ kind: "first_use", fields: { feature: "sandbox" } });
			expect(rawStorage.size).toBeGreaterThan(0);

			dnt = true;
			expect(product.trackingDisabled()).toBe(true);
			yield* product.setConsent({ usage: false, crashes: false });
			expect(rawStorage.get("hudson:product:install:v1")).toBeUndefined();
			expect(rawStorage.get("hudson:product:channel-salt:v1")).toBeUndefined();

			yield* Scope.close(prodScope, Exit.void);
			const memStore = makeMemoryProductStorage();
			memStore.setItem("k", "v");
			expect(memStore.getItem("k")).toBe("v");
		}).pipe(Effect.provide(envLayer));

		await Effect.runPromise(program);
	});

	test("AuditLedger durability: hash-chain tamper detection, 0o400 rotation & cross-segment dedup, v2 refusal, cleanly stopped & post-purge verification", async () => {
		const envLayer = makeTestEnvLayer();
		const signingKeys = p256Keygen();

		const signCheckpoint = async (point: {
			readonly host: string;
			readonly seq: number;
			readonly hash: string;
		}): Promise<Uint8Array> => {
			const payload = new TextEncoder().encode(
				JSON.stringify({ host: point.host, seq: point.seq, hash: point.hash }),
			);
			return p256Sign(signingKeys.privateKey, payload);
		};

		const verifyCheckpoint: AuditSignatureVerifier = async (point: SignedAuditCheckpoint) => {
			const payload = new TextEncoder().encode(
				JSON.stringify({ host: point.host, seq: point.seq, hash: point.hash }),
			);
			return p256Verify(signingKeys.publicKey, payload, base64UrlDecode(point.signature));
		};

		const program = Effect.gen(function* () {
			const auditHome = makePrivateTempDir("hudson-audit-");
			const scope1 = yield* Scope.make();
			const ledger = yield* makeAuditLedger({
				home: auditHome,
				host: HOST_ID,
				sign: signCheckpoint,
				verifySignature: verifyCheckpoint,
			}).pipe(Effect.provideService(Scope.Scope, scope1));

			const r1 = yield* ledger.append([
				{
					requestId: "req-seg1-a",
					record: {
						at: "2025-01-10T10:00:00.000Z",
						kind: "rule",
						thread: THREAD_A,
						outcome: "done",
						reason: "initial rule",
					},
				},
				{
					requestId: "req-seg1-b",
					record: {
						at: "2025-01-11T10:00:00.000Z",
						kind: "rule",
						thread: THREAD_A,
						outcome: "done",
						reason: "second rule",
					},
				},
			]);
			expect(r1.map((x) => x.seq)).toEqual([1, 2]);

			yield* ledger.seal();
			const segments = listAuditSegments(auditHome);
			expect(segments.length).toBe(1);
			const firstSegment = segments[0];
			expect(firstSegment).toBeDefined();
			if (firstSegment) {
				const segMode = statSync(firstSegment.path).mode & 0o777;
				expect(segMode).toBe(0o400);
			}

			const dupReceipts = yield* ledger.append([
				{
					requestId: "req-seg1-a",
					record: {
						at: "2025-02-01T10:00:00.000Z",
						kind: "rule",
						thread: THREAD_A,
						outcome: "done",
						reason: "replayed across sealed segment",
					},
				},
			]);
			expect(dupReceipts[0]?.duplicate).toBe(true);
			expect(dupReceipts[0]?.seq).toBe(1);

			const conflictReceipts = yield* ledger.append([
				{
					requestId: "req-seg1-a",
					record: {
						at: "2025-02-01T10:00:00.000Z",
						kind: "halt",
						thread: THREAD_B,
						outcome: "done",
						reason: "conflicting structural fields",
					},
				},
			]);
			expect(conflictReceipts[0]?.duplicate).toBe(true);
			expect(conflictReceipts[0]?.conflict).toBe(true);
			expect(conflictReceipts[0]?.seq).toBe(1);

			const r3 = yield* ledger.append([
				{
					requestId: "req-live-c",
					record: {
						at: "2026-06-15T12:00:00.000Z",
						kind: "rule",
						thread: THREAD_A,
						outcome: "done",
						reason: "live segment record",
					},
				},
			]);
			expect(r3[0]?.seq).toBe(4);

			yield* ledger.close();
			yield* Scope.close(scope1, Exit.void);

			const stoppedProof = yield* verifyAuditChain(auditHome, undefined, verifyCheckpoint);
			expect(stoppedProof.ok).toBe(true);
			expect(stoppedProof.seq).toBe(4);

			const scope2 = yield* Scope.make();
			const ledger2 = yield* makeAuditLedger({
				home: auditHome,
				host: HOST_ID,
				sign: signCheckpoint,
				verifySignature: verifyCheckpoint,
			}).pipe(Effect.provideService(Scope.Scope, scope2));

			const purged = yield* ledger2.purge("2026-01-01", "purge-req-1", "dev_owner_1");
			expect(purged.segments).toBe(1);
			expect(purged.throughSeq).toBe(2);
			expect(listAuditSegments(auditHome).length).toBe(0);

			yield* ledger2.close();
			yield* Scope.close(scope2, Exit.void);

			const postPurgeProof = yield* verifyAuditChain(auditHome, undefined, verifyCheckpoint);
			expect(postPurgeProof.ok).toBe(true);
			expect(postPurgeProof.purgeSignatureVerified).toBe(true);
			expect(postPurgeProof.seq).toBe(5);

			const tamperHome = makePrivateTempDir("hudson-audit-tamper-");
			const scope3 = yield* Scope.make();
			const tamperLedger = yield* makeAuditLedger({
				home: tamperHome,
				host: HOST_ID,
				sign: signCheckpoint,
				verifySignature: verifyCheckpoint,
			}).pipe(Effect.provideService(Scope.Scope, scope3));

			yield* tamperLedger.append([
				{
					requestId: "tamper-1",
					record: {
						at: "2026-06-01T00:00:00.000Z",
						kind: "rule",
						outcome: "done",
						reason: "original",
					},
				},
				{
					requestId: "tamper-2",
					record: {
						at: "2026-06-01T00:01:00.000Z",
						kind: "rule",
						outcome: "done",
						reason: "second",
					},
				},
			]);
			yield* tamperLedger.close();
			yield* Scope.close(scope3, Exit.void);

			const rawDb = new Database(join(tamperHome, "audit.sqlite"));
			rawDb.exec("DROP TRIGGER IF EXISTS audit_records_no_update");
			rawDb.exec(
				"UPDATE audit_records SET record = replace(record, 'original', 'tampered') WHERE seq = 1",
			);
			rawDb.close();

			const tamperProof = yield* verifyAuditChain(tamperHome, undefined, verifyCheckpoint);
			expect(tamperProof.ok).toBe(false);
			expect(tamperProof.firstInvalidSeq).toBe(1);

			const futureHome = makePrivateTempDir("hudson-audit-v2-");
			const futureDbPath = join(futureHome, "audit.sqlite");
			const v2Db = new Database(futureDbPath);
			v2Db.exec(AUDIT_SCHEMA_V1_SQL);
			v2Db.exec(
				"INSERT INTO audit_schema(id, version, created_at) VALUES(1, 2, '2027-01-01T00:00:00.000Z')",
			);
			v2Db.exec(
				"CREATE TABLE v2_sentinel(val TEXT NOT NULL); INSERT INTO v2_sentinel VALUES('untouched')",
			);
			v2Db.close();

			const scope4 = yield* Scope.make();
			const v2Exit = yield* Effect.exit(
				makeAuditLedger({
					home: futureHome,
					host: HOST_ID,
					sign: signCheckpoint,
					verifySignature: verifyCheckpoint,
				}).pipe(Effect.provideService(Scope.Scope, scope4)),
			);
			yield* Scope.close(scope4, Exit.void);
			expect(Exit.isFailure(v2Exit)).toBe(true);
			if (Exit.isFailure(v2Exit)) {
				const errOpt = Cause.findErrorOption(v2Exit.cause);
				expect(Option.isSome(errOpt)).toBe(true);
				if (Option.isSome(errOpt)) {
					expect(errOpt.value.code).toBe("future_schema_version");
				}
			}
			const checkV2 = new Database(futureDbPath, { readonly: true });
			const sentinel = checkV2.query("SELECT val FROM v2_sentinel").get() as { val: string };
			expect(sentinel.val).toBe("untouched");
			checkV2.close();
		}).pipe(Effect.provide(envLayer));

		await Effect.runPromise(program);
	});

	test("AuditLedger preserves signed purge anchor across live-DB quarantine and verifies cleanly with ok: true", async () => {
		const envLayer = makeTestEnvLayer();
		const signingKeys = p256Keygen();

		const signCheckpoint = async (point: {
			readonly host: string;
			readonly seq: number;
			readonly hash: string;
		}): Promise<Uint8Array> => {
			const payload = new TextEncoder().encode(
				JSON.stringify({ host: point.host, seq: point.seq, hash: point.hash }),
			);
			return p256Sign(signingKeys.privateKey, payload);
		};

		const verifyCheckpoint: AuditSignatureVerifier = async (point: SignedAuditCheckpoint) => {
			const payload = new TextEncoder().encode(
				JSON.stringify({ host: point.host, seq: point.seq, hash: point.hash }),
			);
			return p256Verify(signingKeys.publicKey, payload, base64UrlDecode(point.signature));
		};

		const program = Effect.gen(function* () {
			const survivingHome = makePrivateTempDir("hudson-audit-purge-quarantine-seg-");
			const scopeA1 = yield* Scope.make();
			const ledgerA1 = yield* makeAuditLedger({
				home: survivingHome,
				host: HOST_ID,
				sign: signCheckpoint,
				verifySignature: verifyCheckpoint,
			}).pipe(Effect.provideService(Scope.Scope, scopeA1));

			yield* ledgerA1.append([
				{
					requestId: "pq-seg1-a",
					record: {
						at: "2025-01-10T10:00:00.000Z",
						kind: "rule",
						thread: THREAD_A,
						outcome: "done",
						reason: "seg1 record a",
					},
				},
				{
					requestId: "pq-seg1-b",
					record: {
						at: "2025-01-11T10:00:00.000Z",
						kind: "rule",
						thread: THREAD_A,
						outcome: "done",
						reason: "seg1 record b",
					},
				},
			]);
			yield* ledgerA1.seal();

			yield* ledgerA1.append([
				{
					requestId: "pq-seg2-a",
					record: {
						at: "2026-06-15T10:00:00.000Z",
						kind: "rule",
						thread: THREAD_A,
						outcome: "done",
						reason: "seg2 surviving record",
					},
				},
			]);
			yield* ledgerA1.seal();
			expect(listAuditSegments(survivingHome).length).toBe(2);

			const purgedA = yield* ledgerA1.purge("2026-01-01", "pq-purge-1", "dev_owner_1");
			expect(purgedA.segments).toBe(1);
			expect(purgedA.throughSeq).toBe(2);
			expect(listAuditSegments(survivingHome).length).toBe(1);

			yield* ledgerA1.close();
			yield* Scope.close(scopeA1, Exit.void);

			writeFileSync(join(survivingHome, "audit.sqlite"), "corrupted-live-audit-database-bytes");

			const noticesA: string[] = [];
			const scopeA2 = yield* Scope.make();
			const ledgerA2 = yield* makeAuditLedger({
				home: survivingHome,
				host: HOST_ID,
				sign: signCheckpoint,
				verifySignature: verifyCheckpoint,
				notice: (n) => {
					noticesA.push(n.kind);
				},
			}).pipe(Effect.provideService(Scope.Scope, scopeA2));
			expect(noticesA).toContain("damaged");

			const postQuarantineAppendA = yield* ledgerA2.append([
				{
					requestId: "pq-post-quarantine-a",
					record: {
						at: "2026-07-01T12:00:00.000Z",
						kind: "rule",
						thread: THREAD_A,
						outcome: "done",
						reason: "appended after quarantine recovery",
					},
				},
			]);
			expect(postQuarantineAppendA[0]?.duplicate).toBe(false);

			yield* ledgerA2.close();
			yield* Scope.close(scopeA2, Exit.void);

			const damagedDirsA = readdirSync(join(survivingHome, "audit")).filter((name) =>
				name.startsWith("damaged-"),
			);
			expect(damagedDirsA.length).toBe(1);
			const firstDamagedDirA = damagedDirsA[0];
			expect(firstDamagedDirA).toBeDefined();
			if (firstDamagedDirA) {
				expect(statSync(join(survivingHome, "audit", firstDamagedDirA)).mode & 0o777).toBe(0o500);
			}

			const verifiedA = yield* verifyAuditChain(survivingHome, undefined, verifyCheckpoint);
			expect(verifiedA.ok).toBe(true);
			expect(verifiedA.purgeSignatureVerified).toBe(true);
			const appendedSeqA = postQuarantineAppendA[0]?.seq;
			expect(appendedSeqA).toBeDefined();
			if (appendedSeqA !== undefined) {
				expect(verifiedA.seq).toBe(appendedSeqA);
			}

			const singleSegHome = makePrivateTempDir("hudson-audit-purge-quarantine-empty-");
			const scopeB1 = yield* Scope.make();
			const ledgerB1 = yield* makeAuditLedger({
				home: singleSegHome,
				host: HOST_ID,
				sign: signCheckpoint,
				verifySignature: verifyCheckpoint,
			}).pipe(Effect.provideService(Scope.Scope, scopeB1));

			yield* ledgerB1.append([
				{
					requestId: "pq-b-1",
					record: {
						at: "2025-01-10T10:00:00.000Z",
						kind: "rule",
						outcome: "done",
						reason: "single segment record 1",
					},
				},
				{
					requestId: "pq-b-2",
					record: {
						at: "2025-01-11T10:00:00.000Z",
						kind: "rule",
						outcome: "done",
						reason: "single segment record 2",
					},
				},
			]);
			yield* ledgerB1.seal();
			const purgedB = yield* ledgerB1.purge("2026-01-01", "pq-purge-b", "dev_owner_1");
			expect(purgedB.segments).toBe(1);
			expect(purgedB.throughSeq).toBe(2);
			expect(listAuditSegments(singleSegHome).length).toBe(0);

			yield* ledgerB1.close();
			yield* Scope.close(scopeB1, Exit.void);

			writeFileSync(join(singleSegHome, "audit.sqlite"), "corrupted-live-audit-database-bytes");

			const scopeB2 = yield* Scope.make();
			const ledgerB2 = yield* makeAuditLedger({
				home: singleSegHome,
				host: HOST_ID,
				sign: signCheckpoint,
				verifySignature: verifyCheckpoint,
			}).pipe(Effect.provideService(Scope.Scope, scopeB2));

			const postQuarantineAppendB = yield* ledgerB2.append([
				{
					requestId: "pq-post-quarantine-b",
					record: {
						at: "2026-07-02T12:00:00.000Z",
						kind: "rule",
						outcome: "done",
						reason: "appended after single-segment quarantine recovery",
					},
				},
			]);
			expect(postQuarantineAppendB[0]?.seq).toBe(4);

			yield* ledgerB2.close();
			yield* Scope.close(scopeB2, Exit.void);

			const verifiedB = yield* verifyAuditChain(singleSegHome, undefined, verifyCheckpoint);
			expect(verifiedB.ok).toBe(true);
			expect(verifiedB.purgeSignatureVerified).toBe(true);
			expect(verifiedB.seq).toBe(4);

			let abortedByShutdown = false;
			const stuckScope = yield* Scope.make();
			const stuckExporter = yield* makeOtlpExporter({
				environment: {
					OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.invalid",
					OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
				},
				shutdownDrainMs: 250,
				deliver: (_input, init) =>
					new Promise<Response>((_resolve, reject) => {
						init.signal?.addEventListener("abort", () => {
							abortedByShutdown = true;
							const abortErr = new Error("aborted");
							abortErr.name = "AbortError";
							reject(abortErr);
						});
					}),
			}).pipe(Effect.provideService(Scope.Scope, stuckScope));

			yield* stuckExporter.publishLogs([
				{
					traceId: makeHexId(99, 32),
					spanId: makeHexId(99, 16),
					timestampMs: 1_760_000_000_000,
					eventName: "gen_ai.audit",
					attributes: { "hudson.host.id": HOST_ID },
				},
			]);
			const closeFiber = yield* Effect.forkChild(Scope.close(stuckScope, Exit.void));
			yield* Effect.yieldNow;
			yield* TestClock.adjust(Duration.millis(260));
			yield* Fiber.join(closeFiber);
			expect(abortedByShutdown).toBe(true);
		}).pipe(Effect.provide(envLayer));

		await Effect.runPromise(program);
	});

	test("Doctor & DiagnosticBundle: concurrent probes, uninterruptible timeout isolation, ZIP Central Directory security & strict opt-ins", async () => {
		const envLayer = makeTestEnvLayer();

		const program = Effect.gen(function* () {
			yield* TestClock.setTime(1_760_000_000_000);
			const doctor = yield* makeDoctorRegistry({
				defaultTimeoutMs: 200,
				includeCanonicalCategories: false,
			});
			let daemonInvocations = 0;

			yield* doctor.expect("fast", ["fast.ok"]);
			yield* doctor.register("fast", () =>
				Effect.succeed([{ code: "fast.ok", status: "ok", detail: "fast probe succeeded" }]),
			);
			yield* doctor.expect("stuck", ["stuck.check"]);
			yield* doctor.register(
				"stuck",
				() => Effect.uninterruptible(Effect.never) as Effect.Effect<readonly never[], never>,
				{ timeoutMs: 80, remediationCommand: "hudson doctor --category stuck" },
			);

			const reportFiber = yield* Effect.forkChild(doctor.report());
			yield* TestClock.adjust(Duration.millis(120));
			const docReport = yield* Fiber.join(reportFiber);

			expect(docReport.status).toBe("fail");
			expect(docReport.exitCode).not.toBe(0);
			expect(docReport.rows.some((r) => r.code === "fast.ok" && r.status === "ok")).toBe(true);
			expect(docReport.rows.some((r) => r.code === "stuck.timeout" && r.status === "fail")).toBe(
				true,
			);

			const localHome = makePrivateTempDir("hudson-doctor-local-");
			const localDoctor = yield* makeLocalDoctor({
				home: localHome,
				buildId: "0.0.0",
				defaultTimeoutMs: 500,
			});
			yield* registerDaemonDoctorRows(localDoctor, () =>
				Effect.sync(() => {
					daemonInvocations += 1;
					return [
						{ code: "policy.revision", status: "ok", detail: "revision 1" },
						{ code: "audit.queued", status: "ok", detail: "0 queued" },
					];
				}),
			);
			const localReport = yield* localDoctor.report();
			expect(daemonInvocations).toBe(1);
			expect(localReport.rows.some((r) => r.code === "policy.revision" && r.status === "ok")).toBe(
				true,
			);

			const redactor = yield* Redactor;
			const bundleSecret = "ghp_BundleLeakGuardToken1234567890abcd";
			yield* redactor.register(SECRET_HANDLE, Redacted.make(bundleSecret));

			const bundleHome = makePrivateTempDir("hudson-bundle-");
			mkdirSync(join(bundleHome, "logs"), { recursive: true, mode: 0o700 });
			const workspacePath = "/Users/alice/projects/secret-app";
			const minidumpId = "11111111-2222-4333-8444-555555555555.dmp";
			let reqSeq = 0;

			const bundleSvc = yield* makeDiagnosticBundle({
				home: bundleHome,
				requestId: () => (++reqSeq === 1 ? REQ_ID_1 : REQ_ID_2),
				workspace: workspacePath,
				configuration: async () => ({
					settingsRevision: 1,
					settings: {
						"telemetry.otlp.content": "NO_CONTENT",
						unlistedKey: "omitted-by-allowlist",
					},
				}),
				threadMeta: async (tid) =>
					tid === THREAD_A
						? {
								thread: THREAD_A,
								tables: {
									notes: [
										{
											workDir: `${workspacePath}/src/index.ts`,
											homeNote: "/Users/alice/other/file.txt",
											foreignRef: THREAD_B,
											ownRef: THREAD_A,
											leakedToken: bundleSecret,
										},
									],
								},
								partial: [],
							}
						: undefined,
				threadTranscript: async (tid) =>
					tid === THREAD_A
						? {
								title: "Confirmed Thread Title",
								entries: async function* () {
									yield {
										text: `Entry for ${THREAD_A} referencing ${THREAD_B} and ${bundleSecret}`,
									};
								},
							}
						: undefined,
				minidumps: async () => [
					{
						id: minidumpId,
						read: async function* () {
							yield Uint8Array.from([0x4d, 0x44, 0x4d, 0x50, 0x93, 0xa7, 0x00, 0x01]);
						},
					},
				],
			});

			const defaultStaged = yield* bundleSvc.create({ thread: THREAD_A });
			expect(defaultStaged.manifest.optIns).toEqual({ transcript: false, minidumps: false });
			expect(defaultStaged.files.some((f) => f.name === "thread/transcript.jsonl")).toBe(false);
			expect(defaultStaged.files.some((f) => f.name.startsWith("minidumps/"))).toBe(false);
			expect(defaultStaged.offers.transcript?.title).toBe("Confirmed Thread Title");
			expect(defaultStaged.offers.minidumps?.count).toBe(1);

			const defaultZip = readFileSync(defaultStaged.archivePath);
			const defaultVerified = verifyBundleArchive(defaultZip);
			expect(defaultVerified.ok).toBe(true);

			const configMemberText = readFileSync(join(defaultStaged.directory, "config.json"), "utf8");
			expect(configMemberText).not.toContain("omitted-by-allowlist");

			const metaMemberText = readFileSync(
				join(defaultStaged.directory, "thread/meta.json"),
				"utf8",
			);
			expect(metaMemberText).toContain("<workspace>/src/index.ts");
			expect(metaMemberText).not.toContain("/Users/alice/projects/secret-app");
			expect(metaMemberText).not.toContain("/Users/alice");
			expect(metaMemberText).toContain("[other thread]");
			expect(metaMemberText).not.toContain(THREAD_B);
			expect(metaMemberText).toContain(THREAD_A);
			expect(metaMemberText).not.toContain(bundleSecret);

			const wrongTitleExit = yield* Effect.exit(
				bundleSvc.create({
					thread: THREAD_A,
					transcript: { thread: THREAD_A, title: "Wrong Stale Title" },
				}),
			);
			expect(Exit.isFailure(wrongTitleExit)).toBe(true);
			if (Exit.isFailure(wrongTitleExit)) {
				const errOpt = Cause.findErrorOption(wrongTitleExit.cause);
				expect(Option.isSome(errOpt)).toBe(true);
				if (Option.isSome(errOpt)) {
					expect(errOpt.value.code).toBe("consent_mismatch");
				}
			}

			const optInStaged = yield* bundleSvc.create({
				thread: THREAD_A,
				transcript: { thread: THREAD_A, title: "Confirmed Thread Title" },
				minidumps: true,
			});
			expect(optInStaged.manifest.optIns).toEqual({ transcript: true, minidumps: true });
			expect(optInStaged.files.some((f) => f.name === "thread/transcript.jsonl")).toBe(true);
			expect(optInStaged.files.some((f) => f.name === `minidumps/${minidumpId}`)).toBe(true);
			const optInVerified = verifyBundleArchive(readFileSync(optInStaged.archivePath));
			expect(optInVerified.ok).toBe(true);

			const validManifest: BundleManifest = {
				schemaVersion: 1,
				id: REQ_ID_1,
				createdAt: "2026-06-01T00:00:00.000Z",
				since: "2026-06-01T00:00:00.000Z",
				optIns: { transcript: false, minidumps: false },
				members: [],
				partial: [],
				unavailable: [],
			};
			const manifestBytes = new TextEncoder().encode(JSON.stringify(validManifest));

			const spoofedLocalZip = buildRawStoredZip([
				{ cdName: "manifest.json", localName: "spoofed.json", content: manifestBytes },
			]);
			const spoofedRes = verifyBundleArchive(spoofedLocalZip);
			expect(spoofedRes.ok).toBe(false);
			expect(spoofedRes.errors.join(" ")).toContain("mismatch");

			const traversalZip = buildRawStoredZip([
				{ cdName: "../escape.txt", content: new TextEncoder().encode("pwn") },
				{ cdName: "manifest.json", content: manifestBytes },
			]);
			const traversalRes = verifyBundleArchive(traversalZip);
			expect(traversalRes.ok).toBe(false);
			expect(traversalRes.errors.join(" ")).toContain("Unsafe");

			const unicodeExtra = new Uint8Array(12);
			const uev = new DataView(unicodeExtra.buffer);
			uev.setUint16(0, 0x7075, true);
			uev.setUint16(2, 8, true);
			const unicodeExtraZip = buildRawStoredZip([
				{ cdName: "manifest.json", content: manifestBytes, cdExtra: unicodeExtra },
			]);
			const unicodeExtraRes = verifyBundleArchive(unicodeExtraZip);
			expect(unicodeExtraRes.ok).toBe(false);
			expect(unicodeExtraRes.errors.join(" ")).toContain("extra");

			const bombPayload = new Uint8Array(512 * 1024);
			const bombZip = zipSync({
				"bomb.txt": [bombPayload, { level: 9 }],
				"manifest.json": [manifestBytes, { level: 3 }],
			});
			const bombRes = verifyBundleArchive(bombZip, { maxUncompressedBytes: 64 * 1024 });
			expect(bombRes.ok).toBe(false);
			expect(bombRes.errors.join(" ")).toContain("exceeds");

			const assembled = assembleRedactedBundleBytes({
				id: REQ_ID_1,
				createdAtMs: 1_760_000_000_000,
				sinceMs: 1_759_990_000_000,
				thread: THREAD_A,
				workspace: workspacePath,
				redactor,
				members: {
					"notes.txt": `${workspacePath}/secret.ts ${THREAD_B} ${bundleSecret}`,
				},
			});
			expect(verifyBundleArchive(assembled.zipBytes).ok).toBe(true);
		}).pipe(Effect.provide(envLayer));

		await Effect.runPromise(program);
	});

	test("AuditLedger purge-anchor hardening (D, E, K, O) and Clock-backed fatal log flush (N)", async () => {
		const envLayer = makeTestEnvLayer();
		const hostAKeys = p256Keygen();
		const hostBKeys = p256Keygen();
		const HOST_B = "hst_01ARZ3NDEKTSV4RRFFQ69G5FAW" as HostId;

		const makeSigner = (keys: ReturnType<typeof p256Keygen>) => ({
			sign: async (point: {
				readonly host: string;
				readonly seq: number;
				readonly hash: string;
			}): Promise<Uint8Array> =>
				p256Sign(
					keys.privateKey,
					new TextEncoder().encode(
						JSON.stringify({ host: point.host, seq: point.seq, hash: point.hash }),
					),
				),
			verify: async (point: SignedAuditCheckpoint): Promise<boolean> =>
				p256Verify(
					keys.publicKey,
					new TextEncoder().encode(
						JSON.stringify({ host: point.host, seq: point.seq, hash: point.hash }),
					),
					base64UrlDecode(point.signature),
				),
		});

		const hostA = makeSigner(hostAKeys);
		const hostB = makeSigner(hostBKeys);

		const program = Effect.gen(function* () {
			const deletedHome = makePrivateTempDir("hudson-audit-finding-d-");
			const scopeD = yield* Scope.make();
			const ledgerD = yield* makeAuditLedger({
				home: deletedHome,
				host: HOST_ID,
				sign: hostA.sign,
				verifySignature: hostA.verify,
			}).pipe(Effect.provideService(Scope.Scope, scopeD));
			yield* ledgerD.append([
				{
					requestId: "d-1",
					record: { at: "2025-01-10T10:00:00.000Z", kind: "rule", outcome: "done", reason: "d1" },
				},
			]);
			yield* ledgerD.seal();
			yield* ledgerD.purge("2026-01-01", "d-purge", "dev_owner_1");
			yield* ledgerD.close();
			yield* Scope.close(scopeD, Exit.void);

			expect(lstatSync(join(deletedHome, "audit", "purge-anchor.json")).isFile()).toBe(true);
			unlinkSync(join(deletedHome, "audit.sqlite"));
			for (const suffix of ["-wal", "-shm"]) {
				const sidecar = join(deletedHome, `audit.sqlite${suffix}`);
				if (lstatSync(sidecar, { throwIfNoEntry: false })) unlinkSync(sidecar);
			}
			const deletedProof = yield* verifyAuditChain(deletedHome, undefined, hostA.verify);
			expect(deletedProof.ok).toBe(false);

			const hostBHome = makePrivateTempDir("hudson-audit-finding-e-hostb-");
			const scopeB = yield* Scope.make();
			const ledgerB = yield* makeAuditLedger({
				home: hostBHome,
				host: HOST_B,
				sign: hostB.sign,
				verifySignature: hostB.verify,
			}).pipe(Effect.provideService(Scope.Scope, scopeB));
			yield* ledgerB.append([
				{
					requestId: "b-1",
					record: { at: "2025-01-10T10:00:00.000Z", kind: "rule", outcome: "done", reason: "b1" },
				},
				{
					requestId: "b-2",
					record: { at: "2025-01-11T10:00:00.000Z", kind: "rule", outcome: "done", reason: "b2" },
				},
			]);
			yield* ledgerB.seal();
			yield* ledgerB.purge("2026-01-01", "b-purge", "dev_owner_b");
			yield* ledgerB.close();
			yield* Scope.close(scopeB, Exit.void);
			const hostBAnchorBytes = readFileSync(join(hostBHome, "audit", "purge-anchor.json"));

			const hostAHome = makePrivateTempDir("hudson-audit-finding-e-hosta-");
			const scopeA1 = yield* Scope.make();
			const ledgerA1 = yield* makeAuditLedger({
				home: hostAHome,
				host: HOST_ID,
				sign: hostA.sign,
				verifySignature: hostA.verify,
			}).pipe(Effect.provideService(Scope.Scope, scopeA1));
			yield* ledgerA1.append([
				{
					requestId: "a-1",
					record: { at: "2026-06-01T10:00:00.000Z", kind: "rule", outcome: "done", reason: "a1" },
				},
				{
					requestId: "a-2",
					record: { at: "2026-06-02T10:00:00.000Z", kind: "rule", outcome: "done", reason: "a2" },
				},
			]);
			yield* ledgerA1.close();
			yield* Scope.close(scopeA1, Exit.void);

			const hostAAuditDir = join(hostAHome, "audit");
			mkdirSync(hostAAuditDir, { recursive: true, mode: 0o700 });
			writeFileSync(join(hostAAuditDir, "purge-anchor.json"), hostBAnchorBytes, { mode: 0o600 });

			const foreignVerify = yield* verifyAuditChain(
				hostAHome,
				undefined,
				async (point) => (await hostA.verify(point)) || (await hostB.verify(point)),
			);
			expect(foreignVerify.ok).toBe(true);
			expect(foreignVerify.seq).toBe(2);

			const noticesE: AuditNotice[] = [];
			const scopeA2 = yield* Scope.make();
			const ledgerA2 = yield* makeAuditLedger({
				home: hostAHome,
				host: HOST_ID,
				sign: hostA.sign,
				notice: (n) => {
					noticesE.push(n);
				},
			}).pipe(Effect.provideService(Scope.Scope, scopeA2));
			expect(noticesE.some((n) => n.kind === "damaged")).toBe(false);
			expect(noticesE.some((n) => n.kind === "purge_anchor_ignored")).toBe(true);
			const nextA = yield* ledgerA2.append([
				{
					requestId: "a-3",
					record: { at: "2026-06-03T10:00:00.000Z", kind: "rule", outcome: "done", reason: "a3" },
				},
			]);
			expect(nextA[0]?.seq).toBe(3);
			yield* ledgerA2.close();
			yield* Scope.close(scopeA2, Exit.void);
			expect(readdirSync(hostAAuditDir).filter((name) => name.startsWith("damaged-")).length).toBe(
				0,
			);

			const crashKHome = makePrivateTempDir("hudson-audit-finding-k-");
			const scopeK1 = yield* Scope.make();
			const ledgerK1 = yield* makeAuditLedger({
				home: crashKHome,
				host: HOST_ID,
				sign: hostA.sign,
				verifySignature: hostA.verify,
			}).pipe(Effect.provideService(Scope.Scope, scopeK1));
			yield* ledgerK1.append([
				{
					requestId: "k-1",
					record: { at: "2025-01-10T10:00:00.000Z", kind: "rule", outcome: "done", reason: "k1" },
				},
				{
					requestId: "k-2",
					record: { at: "2025-01-11T10:00:00.000Z", kind: "rule", outcome: "done", reason: "k2" },
				},
			]);
			yield* ledgerK1.seal();
			const segK = listAuditSegments(crashKHome)[0];
			expect(segK).toBeDefined();
			const segBackupPath = join(makePrivateTempDir("hudson-audit-k-bak-"), "seg-backup.sqlite");
			if (segK) {
				copyFileSync(segK.path, segBackupPath);
			}
			yield* ledgerK1.purge("2026-01-01", "k-purge", "dev_owner_1");
			yield* ledgerK1.close();
			yield* Scope.close(scopeK1, Exit.void);

			if (segK) {
				copyFileSync(segBackupPath, segK.path);
				chmodSync(segK.path, 0o400);
			}
			unlinkSync(join(crashKHome, "audit", "purge-anchor.json"));
			expect(listAuditSegments(crashKHome).length).toBe(1);

			const scopeK2 = yield* Scope.make();
			const ledgerK2 = yield* makeAuditLedger({
				home: crashKHome,
				host: HOST_ID,
				sign: hostA.sign,
				verifySignature: hostA.verify,
			}).pipe(Effect.provideService(Scope.Scope, scopeK2));
			expect(listAuditSegments(crashKHome).length).toBe(0);
			const recoveredAnchorStat = lstatSync(join(crashKHome, "audit", "purge-anchor.json"));
			expect(recoveredAnchorStat.isFile()).toBe(true);
			expect(recoveredAnchorStat.mode & 0o777).toBe(0o600);
			yield* ledgerK2.close();
			yield* Scope.close(scopeK2, Exit.void);

			writeFileSync(join(crashKHome, "audit.sqlite"), "corrupt-after-k-recovery");
			const scopeK3 = yield* Scope.make();
			const ledgerK3 = yield* makeAuditLedger({
				home: crashKHome,
				host: HOST_ID,
				sign: hostA.sign,
				verifySignature: hostA.verify,
			}).pipe(Effect.provideService(Scope.Scope, scopeK3));
			const appendedAfterK = yield* ledgerK3.append([
				{
					requestId: "k-after",
					record: {
						at: "2026-07-05T10:00:00.000Z",
						kind: "rule",
						outcome: "done",
						reason: "after-k",
					},
				},
			]);
			expect(appendedAfterK[0]?.seq).toBe(4);
			yield* ledgerK3.close();
			yield* Scope.close(scopeK3, Exit.void);
			const verifiedK = yield* verifyAuditChain(crashKHome, undefined, hostA.verify);
			expect(verifiedK.ok).toBe(true);
			expect(verifiedK.purgeSignatureVerified).toBe(true);

			const findingOHome = makePrivateTempDir("hudson-audit-finding-o-");
			const scopeO1 = yield* Scope.make();
			const ledgerO1 = yield* makeAuditLedger({
				home: findingOHome,
				host: HOST_ID,
				sign: hostA.sign,
				verifySignature: hostA.verify,
			}).pipe(Effect.provideService(Scope.Scope, scopeO1));
			yield* ledgerO1.append([
				{
					requestId: "o-1",
					record: { at: "2025-01-10T10:00:00.000Z", kind: "rule", outcome: "done", reason: "o1" },
				},
			]);
			yield* ledgerO1.seal();
			yield* ledgerO1.purge("2026-01-01", "o-purge", "dev_owner_1");
			yield* ledgerO1.close();
			yield* Scope.close(scopeO1, Exit.void);

			const oAnchorPath = join(findingOHome, "audit", "purge-anchor.json");
			const validOAnchorBytes = readFileSync(oAnchorPath);

			writeFileSync(oAnchorPath, "{corrupt-anchor-json", { mode: 0o600 });
			const noticesO: AuditNotice[] = [];
			const scopeO2 = yield* Scope.make();
			const ledgerO2 = yield* makeAuditLedger({
				home: findingOHome,
				host: HOST_ID,
				sign: hostA.sign,
				verifySignature: hostA.verify,
				notice: (n) => {
					noticesO.push(n);
				},
			}).pipe(Effect.provideService(Scope.Scope, scopeO2));
			expect(noticesO.some((n) => n.kind === "purge_anchor_ignored")).toBe(true);
			expect(noticesO.some((n) => n.kind === "damaged")).toBe(false);
			yield* ledgerO2.close();
			yield* Scope.close(scopeO2, Exit.void);

			const checkWeakAnchorRejected = (mutateAnchor: (dir: string, anchorPath: string) => void) =>
				Effect.gen(function* () {
					const weakHome = makePrivateTempDir("hudson-audit-weak-anchor-");
					const scopeW1 = yield* Scope.make();
					const ledgerW1 = yield* makeAuditLedger({
						home: weakHome,
						host: HOST_ID,
						sign: hostA.sign,
						verifySignature: hostA.verify,
					}).pipe(Effect.provideService(Scope.Scope, scopeW1));
					yield* ledgerW1.append([
						{
							requestId: "w-1",
							record: {
								at: "2025-01-10T10:00:00.000Z",
								kind: "rule",
								outcome: "done",
								reason: "w1",
							},
						},
					]);
					yield* ledgerW1.seal();
					yield* ledgerW1.append([
						{
							requestId: "w-2",
							record: {
								at: "2026-06-10T10:00:00.000Z",
								kind: "rule",
								outcome: "done",
								reason: "w2",
							},
						},
					]);
					yield* ledgerW1.seal();
					yield* ledgerW1.purge("2026-01-01", "w-purge", "dev_owner_1");
					yield* ledgerW1.close();
					yield* Scope.close(scopeW1, Exit.void);

					unlinkSync(join(weakHome, "audit.sqlite"));
					for (const suffix of ["-wal", "-shm"]) {
						const sidecar = join(weakHome, `audit.sqlite${suffix}`);
						if (lstatSync(sidecar, { throwIfNoEntry: false })) unlinkSync(sidecar);
					}
					mutateAnchor(weakHome, join(weakHome, "audit", "purge-anchor.json"));
					const proof = yield* verifyAuditChain(weakHome, undefined, hostA.verify);
					expect(proof.ok).toBe(false);
				});

			yield* checkWeakAnchorRejected((_dir, anchorPath) => {
				chmodSync(anchorPath, 0o644);
			});
			yield* checkWeakAnchorRejected((_dir, anchorPath) => {
				chmodSync(anchorPath, 0o666);
			});
			yield* checkWeakAnchorRejected((dir, anchorPath) => {
				const target = join(dir, "audit", "symlink-target.json");
				writeFileSync(target, validOAnchorBytes, { mode: 0o600 });
				unlinkSync(anchorPath);
				symlinkSync(target, anchorPath);
			});
			yield* checkWeakAnchorRejected((dir, anchorPath) => {
				linkSync(anchorPath, join(dir, "audit", "hardlink-alias.json"));
			});

			const hotAuditHome = makePrivateTempDir("hudson-audit-hot-journal-");
			const scopeHot1 = yield* Scope.make();
			const ledgerHot1 = yield* makeAuditLedger({
				home: hotAuditHome,
				host: HOST_ID,
				sign: hostA.sign,
				verifySignature: hostA.verify,
			}).pipe(Effect.provideService(Scope.Scope, scopeHot1));
			yield* ledgerHot1.append([
				{
					requestId: "hot-1",
					record: { at: "2026-06-10T10:00:00.000Z", kind: "rule", outcome: "done", reason: "h1" },
				},
				{
					requestId: "hot-2",
					record: { at: "2026-06-10T10:01:00.000Z", kind: "rule", outcome: "done", reason: "h2" },
				},
			]);
			yield* ledgerHot1.close();
			yield* Scope.close(scopeHot1, Exit.void);

			const hotAuditDbPath = join(hotAuditHome, "audit.sqlite");
			const prepHotDb = new Database(hotAuditDbPath);
			try {
				prepHotDb.exec("PRAGMA journal_mode = DELETE;");
			} finally {
				prepHotDb.close();
			}
			const killerProc = Bun.spawn(
				[
					process.execPath,
					"-e",
					`import { Database } from "bun:sqlite";
					const db = new Database(process.argv[1]);
					db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;");
					db.exec("BEGIN IMMEDIATE;");
					db.exec("UPDATE audit_cursor SET daemon_cursor_seq = 999 WHERE id = 1;");
					console.log("HOT_AUDIT_READY");
					await new Promise(() => {});`,
					hotAuditDbPath,
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const killerReader = killerProc.stdout.getReader();
			let killerText = "";
			yield* Effect.promise(async () => {
				const decoder = new TextDecoder();
				while (!killerText.includes("HOT_AUDIT_READY")) {
					const chunk = await killerReader.read();
					if (chunk.done) break;
					killerText += decoder.decode(chunk.value, { stream: true });
				}
				killerProc.kill("SIGKILL");
				await killerProc.exited;
			});
			const hotAuditJournal = lstatSync(`${hotAuditDbPath}-journal`, { throwIfNoEntry: false });
			expect(hotAuditJournal !== undefined && hotAuditJournal.size > 0).toBe(true);

			const scopeHot2 = yield* Scope.make();
			const ledgerHot2 = yield* makeAuditLedger({
				home: hotAuditHome,
				host: HOST_ID,
				sign: hostA.sign,
				verifySignature: hostA.verify,
			}).pipe(Effect.provideService(Scope.Scope, scopeHot2));
			yield* ledgerHot2.append([
				{
					requestId: "hot-3",
					record: { at: "2026-06-10T10:02:00.000Z", kind: "rule", outcome: "done", reason: "h3" },
				},
			]);
			yield* ledgerHot2.close();
			yield* Scope.close(scopeHot2, Exit.void);
			const hotProof = yield* verifyAuditChain(hotAuditHome, undefined, hostA.verify);
			expect(hotProof.ok).toBe(true);
			expect(hotProof.seq).toBe(3);

			let terminatedSignal: string | undefined;
			let flushAborted = false;
			const fatalScope = yield* Scope.make();
			yield* installScopedFatalLogFlush(
				{
					flush: () =>
						Effect.never.pipe(
							Effect.onInterrupt(() =>
								Effect.sync(() => {
									flushAborted = true;
								}),
							),
						),
				},
				250,
				{
					onTerminate: (sig) => {
						terminatedSignal = sig ?? "uncaught";
					},
				},
			).pipe(Effect.provideService(Scope.Scope, fatalScope));

			const sighupListeners = process.listeners("SIGHUP");
			const fatalHandler = sighupListeners[sighupListeners.length - 1] as (() => void) | undefined;
			expect(fatalHandler).toBeDefined();
			fatalHandler?.();
			yield* Effect.yieldNow;
			yield* TestClock.adjust(Duration.millis(200));
			yield* Effect.yieldNow;
			expect(terminatedSignal).toBeUndefined();
			yield* TestClock.adjust(Duration.millis(60));
			yield* Effect.yieldNow;
			expect(terminatedSignal).toBe("SIGHUP");
			expect(flushAborted).toBe(true);
			yield* Scope.close(fatalScope, Exit.void);
		}).pipe(Effect.provide(envLayer));

		await Effect.runPromise(program);
	});
	test("property: the runner debug ring never stalls a thread commit while the log disk is stalled", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						records: fc.integer({ min: 1, max: 40 }),
						bytes: fc.integer({ min: 1, max: 6_000 }),
					}),
					{ minLength: 1, maxLength: 12 },
				),
				async (bursts) => {
					const home = makePrivateTempDir("hudson-ring-commit-");
					const threadDirectory = join(home, "threads", THREAD_A);
					mkdirSync(threadDirectory, { recursive: true, mode: 0o700 });
					const ringBytes = 4_096;
					const disk = Promise.withResolvers<void>();
					const program = Effect.gen(function* () {
						const journal = yield* openThreadJournal({
							directory: threadDirectory,
							runner: {
								hostId: HOST_ID,
								runnerInstanceId: "run_ring_property",
								runnerVersion: "1.0.0",
							},
							expectedPlacementEpoch: 1,
							profile: "fast",
							create: true,
							skipDirtyPreflight: true,
							init: {
								threadId: THREAD_A,
								kind: "direct",
								role: "assistant",
								compactionProfile: "default",
								accessJson: JSON.stringify({ level: "workspace" }),
								hostId: HOST_ID,
								placementEpoch: 1,
								placementState: "active",
								createdMs: 1_760_000_000_000,
							},
						});
						const log = yield* makeDiagnosticLog({
							home,
							threadDirectory,
							host: HOST_ID,
							source: { src: "runner", thread: THREAD_A },
							level: "DEBUG",
							queueRecords: 16,
							ringBytes,
							flushIntervalMs: 1,
							beforeAppend: () => disk.promise,
						});
						let last = 0;
						for (const [index, burst] of bursts.entries()) {
							for (let i = 0; i < burst.records; i++) {
								last += 1;
								log.write("DEBUG", "ring.record", {
									count: last,
									err: { kind: "burst", message: "r".repeat(burst.bytes) },
								});
							}
							const started = performance.now();
							yield* journal
								.commitBatch(
									[
										{
											_tag: "AppendEntry",
											conversationId: 1,
											kind: "user",
											createdMs: 1_760_000_000_000 + index,
											payloadJson: JSON.stringify({ v: 1, kind: "user", text: `turn ${index}` }),
											searchText: `turn ${index}`,
										},
									],
									() => undefined,
								)
								.pipe(Effect.timeout("2 seconds"));
							expect(performance.now() - started).toBeLessThan(2_000);
						}
						const snapshot = new TextDecoder().decode(log.debugSnapshot());
						const stats = log.debugRingStats();
						expect(stats?.usedBytes).toBeLessThanOrEqual(ringBytes);
						expect(snapshot === "" || snapshot.endsWith("\n")).toBe(true);
						const lines = snapshot.split("\n").filter((line) => line.length > 0);
						for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
						if (lines.length > 0)
							expect((JSON.parse(lines.at(-1) ?? "{}") as { count?: number }).count).toBe(last);
						expect(
							yield* journal.read(
								(tx) => tx.get<{ n: number }>("SELECT count(*) AS n FROM thread_entries")?.n ?? 0,
							),
						).toBeGreaterThanOrEqual(bursts.length);
					});
					await Effect.runPromise(
						Effect.scoped(program.pipe(Effect.ensuring(Effect.sync(() => disk.resolve())))).pipe(
							Effect.provide(RedactorLive),
							Effect.timeout("20 seconds"),
						),
					);
				},
			),
			{ numRuns: 12 },
		);
	}, 120_000);
});
