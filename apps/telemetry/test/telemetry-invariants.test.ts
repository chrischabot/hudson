import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { signedBytes } from "@hudson/protocol/canonical";
import { UPDATE_FEED_DOMAIN } from "@hudson/protocol/release";
import { PRODUCT_MAX_DAILY_BYTES } from "@hudson/telemetry/product";
import {
	type ReleaseMapObject,
	type ReleaseMapsPort,
	TELEMETRY_D1_V1_DDL,
	type TelemetryCountsPort,
	type TelemetryStatement,
	type TelemetryWorkerEnv,
	default as telemetryWorker,
} from "../src/index.ts";

interface BoundStatement extends TelemetryStatement {
	readonly sql: string;
	readonly params: readonly string[];
}

function makeSqliteCountsDb(): {
	readonly db: Database;
	readonly port: TelemetryCountsPort;
} {
	const db = new Database(":memory:");
	db.run(TELEMETRY_D1_V1_DDL);

	const makeStatement = (sql: string, params: readonly string[] = []): BoundStatement => ({
		sql,
		params,
		bind(...values: readonly string[]) {
			return makeStatement(sql, values);
		},
	});

	const port: TelemetryCountsPort = {
		prepare(sql: string) {
			return makeStatement(sql);
		},
		async batch(queries: readonly TelemetryStatement[]) {
			const tx = db.transaction((items: readonly TelemetryStatement[]) => {
				for (const item of items) {
					const bound = item as BoundStatement;
					db.query(bound.sql).run(...bound.params);
				}
			});
			tx(queries);
			return [];
		},
	};
	return { db, port };
}

function makeMemoryReleaseMaps(initial: Record<string, string | Uint8Array>): {
	readonly maps: ReleaseMapsPort;
	readonly gets: string[];
} {
	const store = new Map<string, Uint8Array<ArrayBuffer>>();
	const gets: string[] = [];
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	for (const [key, value] of Object.entries(initial)) {
		const raw = typeof value === "string" ? encoder.encode(value) : value;
		const copy = new Uint8Array(raw.byteLength);
		copy.set(raw);
		store.set(key, copy);
	}

	const maps: ReleaseMapsPort = {
		async get(key: string): Promise<ReleaseMapObject | null> {
			gets.push(key);
			const bytes = store.get(key);
			if (!bytes) return null;
			return {
				async text() {
					return decoder.decode(bytes);
				},
				async arrayBuffer() {
					return bytes.slice().buffer;
				},
			};
		},
	};
	return { maps, gets };
}

function base64Encode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

async function generateEd25519Keypair(): Promise<{
	readonly privateKey: CryptoKey;
	readonly publicJwk: JsonWebKey;
}> {
	const pair = (await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
	return { privateKey: pair.privateKey, publicJwk };
}

async function signFeed(
	privateKey: CryptoKey,
	feed: Record<string, unknown>,
): Promise<{ readonly rawSignature: Uint8Array<ArrayBuffer>; readonly envelopeJson: string }> {
	const bytes = signedBytes(UPDATE_FEED_DOMAIN, feed);
	const rawSignature = new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, bytes));
	return {
		rawSignature,
		envelopeJson: JSON.stringify({ feed, signature: base64Encode(rawSignature) }),
	};
}

const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeVlq(value: number): string {
	let vlq = value < 0 ? (-value << 1) + 1 : value << 1;
	let out = "";
	do {
		let digit = vlq & 31;
		vlq >>>= 5;
		if (vlq > 0) digit |= 32;
		out += VLQ_CHARS[digit] ?? "";
	} while (vlq > 0);
	return out;
}

function buildSourceMap(
	entries: readonly {
		readonly generatedLine: number;
		readonly generatedColumn: number;
		readonly source: string;
		readonly originalLine: number;
		readonly originalColumn: number;
		readonly name?: string;
	}[],
): string {
	const sources: string[] = [];
	const names: string[] = [];
	const byLine = new Map<number, (typeof entries)[number][]>();
	let maxLine = 0;
	for (const entry of entries) {
		if (!sources.includes(entry.source)) sources.push(entry.source);
		if (entry.name && !names.includes(entry.name)) names.push(entry.name);
		maxLine = Math.max(maxLine, entry.generatedLine);
		const list = byLine.get(entry.generatedLine) ?? [];
		list.push(entry);
		byLine.set(entry.generatedLine, list);
	}
	let prevSource = 0;
	let prevOrigLine = 0;
	let prevOrigCol = 0;
	let prevName = 0;
	const lineStrings: string[] = [];
	for (let line = 1; line <= maxLine; line++) {
		const segments = (byLine.get(line) ?? []).sort(
			(left, right) => left.generatedColumn - right.generatedColumn,
		);
		let prevGenCol = 0;
		const encodedSegments: string[] = [];
		for (const seg of segments) {
			const srcIdx = sources.indexOf(seg.source);
			const origLine0 = seg.originalLine - 1;
			let encoded =
				encodeVlq(seg.generatedColumn - prevGenCol) +
				encodeVlq(srcIdx - prevSource) +
				encodeVlq(origLine0 - prevOrigLine) +
				encodeVlq(seg.originalColumn - prevOrigCol);
			prevGenCol = seg.generatedColumn;
			prevSource = srcIdx;
			prevOrigLine = origLine0;
			prevOrigCol = seg.originalColumn;
			if (seg.name !== undefined) {
				const nameIdx = names.indexOf(seg.name);
				encoded += encodeVlq(nameIdx - prevName);
				prevName = nameIdx;
			}
			encodedSegments.push(encoded);
		}
		lineStrings.push(encodedSegments.join(","));
	}
	return JSON.stringify({
		version: 3,
		sources,
		names,
		mappings: lineStrings.join(";"),
	});
}

describe("apps/telemetry worker invariants", () => {
	test("ingests all 10 product event kinds, upgrades active_install crashCountsObserved, deduplicates receipts, and aggregates update_install", async () => {
		const { db, port } = makeSqliteCountsDb();
		const sourceMap = buildSourceMap([
			{
				generatedLine: 1,
				generatedColumn: 10,
				source: "../../../packages/host/src/runner/start.ts",
				originalLine: 42,
				originalColumn: 4,
				name: "bootHost",
			},
			{
				generatedLine: 2,
				generatedColumn: 5,
				source: "../../apps/desktop/src/main.tsx",
				originalLine: 18,
				originalColumn: 2,
			},
			{
				generatedLine: 3,
				generatedColumn: 1,
				source: "../../../node_modules/effect/dist/Effect.js",
				originalLine: 100,
				originalColumn: 0,
				name: "runSync",
			},
			{
				generatedLine: 4,
				generatedColumn: 1,
				source: "../../../vendor/third-party/lib.ts",
				originalLine: 10,
				originalColumn: 0,
			},
			{
				generatedLine: 5,
				generatedColumn: 1,
				source: "../../../.reference/pi/src/agent.ts",
				originalLine: 20,
				originalColumn: 0,
			},
			{
				generatedLine: 6,
				generatedColumn: 1,
				source: "packages/host/src/../secret.ts",
				originalLine: 9,
				originalColumn: 0,
			},
			{
				generatedLine: 7,
				generatedColumn: 1,
				source: "/Users/owner/other-repo/src/index.ts",
				originalLine: 5,
				originalColumn: 0,
			},
		]);

		const { maps, gets } = makeMemoryReleaseMaps({
			"releases/0.0.0/bun-darwin-arm64/symbols/hudson.map": sourceMap,
		});
		const env = { RELEASES: maps, COUNTS: port };
		try {
			const installId = crypto.randomUUID();
			const duplicateReceiptId = crypto.randomUUID();
			const updateSuccessId = crypto.randomUUID();
			const batch = {
				version: 1,
				installId,
				events: [
					{
						id: crypto.randomUUID(),
						event: {
							kind: "active_install",
							fields: {
								os: "macos",
								appVersion: "0.0.0",
								crashCountsObserved: false,
								arch: "arm64",
								runnerVersion: "0.0.0",
							},
						},
					},
					{
						id: duplicateReceiptId,
						event: { kind: "host_used", fields: { kind: "local" } },
					},
					{
						id: crypto.randomUUID(),
						event: { kind: "threads_started", fields: { count: "1-5" } },
					},
					{
						id: crypto.randomUUID(),
						event: {
							kind: "run_completed",
							fields: { runnerVersion: "0.0.0", appVersion: "0.0.0" },
						},
					},
					{
						id: crypto.randomUUID(),
						event: {
							kind: "run_failed",
							fields: { kind: "network", runnerVersion: "0.0.0", appVersion: "0.0.0" },
						},
					},
					{
						id: crypto.randomUUID(),
						event: {
							kind: "crash",
							fields: {
								arch: "arm64",
								os: "macos",
								kind: "signal",
								process: "runner",
								runnerVersion: "0.0.0",
								appVersion: "0.0.0",
							},
						},
					},
					{
						id: updateSuccessId,
						event: {
							kind: "update_outcome",
							fields: {
								outcome: "applied",
								fromVersion: "0.0.0",
								toVersion: "0.0.0",
								os: "macos",
								arch: "arm64",
							},
						},
					},
					{
						id: crypto.randomUUID(),
						event: { kind: "first_use", fields: { feature: "thread" } },
					},
					{
						id: crypto.randomUUID(),
						event: { kind: "model_used", fields: { effort: "high", family: "codex" } },
					},
					{
						id: crypto.randomUUID(),
						event: {
							kind: "crash_report",
							buildId: "0.0.0",
							os: "macos",
							arch: "arm64",
							target: "bun-darwin-arm64",
							frames: [
								{ asset: "hudson", line: 1, column: 10 },
								{ asset: "hudson", line: 2, column: 5 },
								{ asset: "hudson", line: 3, column: 1 },
								{ asset: "hudson", line: 4, column: 1 },
								{ asset: "hudson", line: 5, column: 1 },
								{ asset: "hudson", line: 6, column: 1 },
								{ asset: "hudson", line: 7, column: 1 },
								{ asset: "hudson", line: 99, column: 0 },
							],
						},
					},
				],
			};

			const res1 = await telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(batch),
				}),
				env,
			);
			expect(res1.status).toBe(204);
			expect(res1.headers.get("Access-Control-Allow-Origin")).toBe("*");
			expect(gets.filter((key) => key.endsWith("hudson.map")).length).toBe(1);

			const crashRow = db
				.query<{ dimensions: string }, []>(
					"SELECT dimensions FROM receipt WHERE kind = 'crash_report'",
				)
				.get();
			expect(crashRow).not.toBeNull();
			const crashDims = JSON.parse(crashRow?.dimensions ?? "{}") as {
				buildId: string;
				os: string;
				arch: string;
				frames: { source: string; line: number; column: number | null; symbol?: string }[];
			};
			expect(crashDims).toEqual({
				buildId: "0.0.0",
				os: "macos",
				arch: "arm64",
				frames: [
					{
						source: "packages/host/src/runner/start.ts",
						line: 42,
						column: 4,
						symbol: "bootHost",
					},
					{
						source: "apps/desktop/src/main.tsx",
						line: 18,
						column: 2,
					},
				],
			});

			const runCompletedDims = db
				.query<{ dimensions: string }, []>(
					"SELECT dimensions FROM receipt WHERE kind = 'run_completed'",
				)
				.get();
			expect(runCompletedDims?.dimensions).toBe('{"appVersion":"0.0.0","runnerVersion":"0.0.0"}');

			const res2 = await telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", {
					method: "POST",
					body: JSON.stringify({
						version: 1,
						installId,
						events: [
							{
								id: duplicateReceiptId,
								event: { kind: "host_used", fields: { kind: "local" } },
							},
							{
								id: updateSuccessId,
								event: {
									kind: "update_outcome",
									fields: {
										outcome: "applied",
										fromVersion: "0.0.0",
										toVersion: "0.0.0",
										os: "macos",
										arch: "arm64",
									},
								},
							},
							{
								id: crypto.randomUUID(),
								event: {
									kind: "active_install",
									fields: {
										appVersion: "0.0.0",
										runnerVersion: "0.0.0",
										os: "macos",
										arch: "arm64",
										crashCountsObserved: true,
									},
								},
							},
							{
								id: crypto.randomUUID(),
								event: {
									kind: "update_outcome",
									fields: {
										outcome: "rolled_back",
										fromVersion: "0.0.0",
										toVersion: "0.0.0",
										os: "macos",
										arch: "arm64",
									},
								},
							},
							{
								id: crypto.randomUUID(),
								event: {
									kind: "crash_report",
									buildId: "0.0.0",
									os: "macos",
									arch: "arm64",
									target: "bun-darwin-arm64",
									frames: [{ asset: "hudson", line: 3, column: 1 }],
								},
							},
						],
					}),
				}),
				env,
			);
			expect(res2.status).toBe(204);

			const res3 = await telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", {
					method: "POST",
					body: JSON.stringify({
						version: 1,
						installId,
						events: [
							{
								id: crypto.randomUUID(),
								event: {
									kind: "active_install",
									fields: {
										appVersion: "0.0.0",
										runnerVersion: "0.0.0",
										os: "macos",
										arch: "arm64",
										crashCountsObserved: false,
									},
								},
							},
							{
								id: crypto.randomUUID(),
								event: {
									kind: "update_outcome",
									fields: {
										outcome: "verify_failed",
										fromVersion: "0.0.0",
										toVersion: "0.0.0",
										os: "macos",
										arch: "arm64",
									},
								},
							},
						],
					}),
				}),
				env,
			);
			expect(res3.status).toBe(204);

			const hostUsedCount = db
				.query<{ total: number }, []>("SELECT total FROM counts WHERE kind = 'host_used'")
				.get();
			expect(hostUsedCount?.total).toBe(1);

			const crashReportCount = db
				.query<{ total: number }, []>("SELECT total FROM counts WHERE kind = 'crash_report'")
				.get();
			expect(crashReportCount?.total).toBe(1);

			const activeRows = db
				.query<{ dimensions: string; total: number }, []>(
					"SELECT dimensions, total FROM counts WHERE kind = 'active_install'",
				)
				.all();
			expect(activeRows.length).toBe(1);
			const activeRow = activeRows[0];
			expect(activeRow).toBeDefined();
			expect(JSON.parse(activeRow?.dimensions ?? "{}")).toEqual({
				appVersion: "0.0.0",
				arch: "arm64",
				crashCountsObserved: true,
				os: "macos",
				runnerVersion: "0.0.0",
			});
			expect(activeRow?.total).toBe(1);

			const reporting = db
				.query<{ total: number }, []>(
					"SELECT total FROM counts WHERE kind = 'update_reporting_install'",
				)
				.get();
			expect(reporting?.total).toBe(1);

			const failed = db
				.query<{ total: number }, []>(
					"SELECT total FROM counts WHERE kind = 'update_failed_install'",
				)
				.get();
			expect(failed?.total).toBe(1);
		} finally {
			db.close();
		}
	});

	test("enforces routing, CORS preflight, 405, 413 streaming overflow without Content-Length, and 400 on malformed bodies", async () => {
		const { db, port } = makeSqliteCountsDb();
		const { maps } = makeMemoryReleaseMaps({});
		const env = { RELEASES: maps, COUNTS: port };
		try {
			expect(
				(await telemetryWorker.fetch(new Request("https://telemetry.hudson.example/v1/other"), env))
					.status,
			).toBe(404);

			const preflight = await telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", { method: "OPTIONS" }),
				env,
			);
			expect(preflight.status).toBe(204);
			expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
			expect(preflight.headers.get("Access-Control-Allow-Methods")).toBe("POST, OPTIONS");
			expect(preflight.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type");

			const getRes = await telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", { method: "GET" }),
				env,
			);
			expect(getRes.status).toBe(405);
			expect(getRes.headers.get("Allow")).toBe("POST, OPTIONS");

			const headerOversize = await telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", {
					method: "POST",
					headers: { "Content-Length": String(PRODUCT_MAX_DAILY_BYTES + 1) },
					body: "{}",
				}),
				env,
			);
			expect(headerOversize.status).toBe(413);

			let streamCancelled = false;
			const chunk = new Uint8Array(32 * 1024).fill(0x61);
			let emitted = 0;
			const streamingOversizeBody = new ReadableStream<Uint8Array>({
				pull(controller) {
					emitted += 1;
					if (emitted > 20) {
						controller.close();
						return;
					}
					controller.enqueue(chunk);
				},
				cancel() {
					streamCancelled = true;
				},
			});
			const streamReq = new Request("https://telemetry.hudson.example/v1/batches", {
				method: "POST",
				body: streamingOversizeBody,
			});
			expect(streamReq.headers.get("Content-Length")).toBeNull();
			const streamOversize = await telemetryWorker.fetch(streamReq, env);
			expect(streamOversize.status).toBe(413);
			expect(streamCancelled).toBe(true);

			const badUtf8 = await telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", {
					method: "POST",
					body: new Uint8Array([0xff, 0xfe, 0xfd]),
				}),
				env,
			);
			expect(badUtf8.status).toBe(400);

			const badJson = await telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", {
					method: "POST",
					body: "{not-json",
				}),
				env,
			);
			expect(badJson.status).toBe(400);

			const noBody = await telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", { method: "POST" }),
				env,
			);
			expect(noBody.status).toBe(400);
		} finally {
			db.close();
		}
	});

	test("verifies signed update_outcome target versions against pinned Ed25519 keys and rejects tampered/wrong-key/unsigned targets", async () => {
		const trusted = await generateEd25519Keypair();
		const untrusted = await generateEd25519Keypair();

		const stableFeed = {
			channel: "stable",
			current: "https://updates.hudson.example/releases/2.0.0/manifest.json",
			previous: "https://updates.hudson.example/releases/1.9.0/manifest.json",
			rollout: { percent: 100, startedAt: "2026-12-01T00:00:00Z" },
		};
		const stableSigned = await signFeed(trusted.privateKey, stableFeed);

		const betaFeed = {
			channel: "beta",
			current: "https://updates.hudson.example/releases/2.1.0-beta.1/manifest.json",
			previous: null,
			rollout: { percent: 50, startedAt: "2026-12-01T00:00:00Z" },
		};
		const betaSigned = await signFeed(trusted.privateKey, betaFeed);

		const historicalFeed = {
			channel: "nightly",
			current: "https://updates.hudson.example/releases/1.8.0-nightly.1/manifest.json",
			previous: null,
			rollout: { percent: 100, startedAt: "2026-11-20T00:00:00Z" },
		};
		const historicalSigned = await signFeed(trusted.privateKey, historicalFeed);

		const tamperedEnvelope = JSON.stringify({
			feed: {
				...stableFeed,
				current: "https://updates.hudson.example/releases/9.9.9/manifest.json",
			},
			signature: base64Encode(stableSigned.rawSignature),
		});

		const wrongKeyFeed = {
			channel: "nightly",
			current: "https://updates.hudson.example/releases/3.0.0/manifest.json",
			previous: null,
			rollout: { percent: 100, startedAt: "2026-12-01T00:00:00Z" },
		};
		const wrongKeySigned = await signFeed(untrusted.privateKey, wrongKeyFeed);

		const { maps } = makeMemoryReleaseMaps({
			"channels/stable/signed-feed.json": stableSigned.envelopeJson,
			"channels/beta/feed.json": JSON.stringify(betaFeed),
			"channels/beta/feed.json.sig": betaSigned.rawSignature,
			"channels/nightly/targets/1.8.0-nightly.1/signed-feed.json": historicalSigned.envelopeJson,
			"channels/nightly/targets/9.9.9/signed-feed.json": tamperedEnvelope,
			"channels/nightly/targets/3.0.0/signed-feed.json": wrongKeySigned.envelopeJson,
			"channels/nightly/targets/4.0.0/signed-feed.json": historicalSigned.envelopeJson,
		});

		const { db, port } = makeSqliteCountsDb();
		const pinnedKeys = JSON.stringify([trusted.publicJwk]);
		const env: TelemetryWorkerEnv = {
			HUDSON_UPDATE_PUBLIC_KEYS: pinnedKeys,
			RELEASES: maps,
			COUNTS: port,
		};

		const postOutcome = (toVersion: string, overrideEnv: TelemetryWorkerEnv = env) =>
			telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", {
					method: "POST",
					body: JSON.stringify({
						version: 1,
						installId: crypto.randomUUID(),
						events: [
							{
								id: crypto.randomUUID(),
								event: {
									kind: "update_outcome",
									fields: {
										outcome: "applied",
										fromVersion: "0.0.0",
										toVersion,
										os: "linux",
										arch: "x64",
									},
								},
							},
						],
					}),
				}),
				overrideEnv,
			);

		try {
			expect((await postOutcome("2.0.0")).status).toBe(204);
			expect((await postOutcome("1.9.0")).status).toBe(204);
			expect((await postOutcome("2.1.0-beta.1")).status).toBe(204);
			expect((await postOutcome("1.8.0-nightly.1")).status).toBe(204);

			expect((await postOutcome("9.9.9")).status).toBe(400);
			expect((await postOutcome("3.0.0")).status).toBe(400);
			expect((await postOutcome("4.0.0")).status).toBe(400);
			expect((await postOutcome("5.5.5")).status).toBe(400);
			expect((await postOutcome("2.0.0", { RELEASES: maps, COUNTS: port })).status).toBe(400);

			const wrongEnvKeys = await postOutcome("2.0.0", {
				HUDSON_UPDATE_PUBLIC_KEYS: JSON.stringify([untrusted.publicJwk]),
				RELEASES: maps,
				COUNTS: port,
			});
			expect(wrongEnvKeys.status).toBe(400);

			const privateKeyLeak = await postOutcome("2.0.0", {
				HUDSON_UPDATE_PUBLIC_KEYS: JSON.stringify([{ ...trusted.publicJwk, d: "secret" }]),
				RELEASES: maps,
				COUNTS: port,
			});
			expect(privateKeyLeak.status).toBe(503);

			const algEd25519 = await postOutcome("2.0.0", {
				HUDSON_UPDATE_PUBLIC_KEYS: JSON.stringify([{ ...trusted.publicJwk, alg: "Ed25519" }]),
				RELEASES: maps,
				COUNTS: port,
			});
			expect(algEd25519.status).toBe(204);

			const algEdDsa = await postOutcome("2.0.0", {
				HUDSON_UPDATE_PUBLIC_KEYS: JSON.stringify([{ ...trusted.publicJwk, alg: "EdDSA" }]),
				RELEASES: maps,
				COUNTS: port,
			});
			expect(algEdDsa.status).toBe(204);

			const unexpectedAlg = await postOutcome("2.0.0", {
				HUDSON_UPDATE_PUBLIC_KEYS: JSON.stringify([{ ...trusted.publicJwk, alg: "RS256" }]),
				RELEASES: maps,
				COUNTS: port,
			});
			expect(unexpectedAlg.status).toBe(503);

			const malformedX = await postOutcome("2.0.0", {
				HUDSON_UPDATE_PUBLIC_KEYS: JSON.stringify([{ ...trusted.publicJwk, x: "bad-x" }]),
				RELEASES: maps,
				COUNTS: port,
			});
			expect(malformedX.status).toBe(503);

			const surrogateMaps = makeMemoryReleaseMaps({
				"channels/stable/targets/9.9.9/signed-feed.json": JSON.stringify({
					feed: {
						schemaVersion: 1,
						channel: "stable",
						current: "https://updates.hudson.example/releases/9.9.9/manifest.json",
						note: "\ud800",
					},
					signature: `${"A".repeat(86)}==`,
				}),
			}).maps;
			const loneSurrogateFeed = await postOutcome("9.9.9", {
				HUDSON_UPDATE_PUBLIC_KEYS: JSON.stringify([trusted.publicJwk]),
				RELEASES: surrogateMaps,
				COUNTS: port,
			});
			expect(loneSurrogateFeed.status).toBe(400);
		} finally {
			db.close();
		}
	});

	test("scheduled midnight job prunes receipt, active, and update_install rows older than 7 days while preserving recent rows and counts", async () => {
		const { db, port } = makeSqliteCountsDb();
		const { maps } = makeMemoryReleaseMaps({});
		const env = { RELEASES: maps, COUNTS: port };
		try {
			db.run(
				"INSERT INTO receipt(id, kind, dimensions, day) VALUES ('old-r', 'host_used', '{\"kind\":\"local\"}', date('now', '-8 days'))",
			);
			db.run(
				"INSERT INTO receipt(id, kind, dimensions, day) VALUES ('new-r', 'host_used', '{\"kind\":\"local\"}', date('now', '-3 days'))",
			);
			db.run(
				"INSERT INTO active(day, install, release, dimensions) VALUES (date('now', '-8 days'), 'inst-old', '0.0.0', '{\"appVersion\":\"0.0.0\"}')",
			);
			db.run(
				"INSERT INTO active(day, install, release, dimensions) VALUES (date('now'), 'inst-new', '0.0.0', '{\"appVersion\":\"0.0.0\"}')",
			);
			db.run(
				"INSERT INTO update_install(day, install, to_version, failed) VALUES (date('now', '-8 days'), 'inst-old', '0.0.0', 0)",
			);
			db.run(
				"INSERT INTO update_install(day, install, to_version, failed) VALUES (date('now', '-2 days'), 'inst-new', '0.0.0', 1)",
			);

			await telemetryWorker.scheduled({ scheduledTime: 0 }, env);

			expect(db.query<{ id: string }, []>("SELECT id FROM receipt").all()).toEqual([
				{ id: "new-r" },
			]);
			expect(db.query<{ install: string }, []>("SELECT install FROM active").all()).toEqual([
				{ install: "inst-new" },
			]);
			expect(db.query<{ install: string }, []>("SELECT install FROM update_install").all()).toEqual(
				[{ install: "inst-new" }],
			);

			const countsTotal = db
				.query<{ total: number }, []>("SELECT SUM(total) AS total FROM counts")
				.get();
			expect(countsTotal?.total).toBeGreaterThanOrEqual(4);
		} finally {
			db.close();
		}
	});

	test("bundles cleanly for workerd/browser target with zero Node/Bun builtins or ambient timers", async () => {
		const srcDir = join(import.meta.dir, "..", "src");
		for (const file of readdirSync(srcDir).filter((name) => name.endsWith(".ts"))) {
			const source = readFileSync(join(srcDir, file), "utf8");
			expect(source).not.toMatch(/["'](?:node|bun):/);
			expect(source).not.toMatch(/\b(?:Date\.now|setTimeout|setInterval)\s*\(/);
		}
		const build = await Bun.build({
			entrypoints: [join(srcDir, "main.ts")],
			target: "browser",
			external: ["node:*", "bun:*"],
		});
		expect(build.success).toBe(true);
		const artifact = build.outputs[0];
		expect(artifact).toBeDefined();
		const output = await artifact?.text();
		expect(output).toBeDefined();
		expect(output ?? "").not.toMatch(/(?:from|import|require)\s*\(?["'](?:node|bun):/);
	});

	test("ships D1 migration 0001_init.sql wired in wrangler.jsonc that executes cleanly and serves telemetry queries", async () => {
		const appDir = join(import.meta.dir, "..");
		const wrangler = JSON.parse(readFileSync(join(appDir, "wrangler.jsonc"), "utf8")) as {
			readonly d1_databases?: readonly {
				readonly binding?: string;
				readonly migrations_dir?: string;
			}[];
		};
		const countsDb = wrangler.d1_databases?.find((d) => d.binding === "COUNTS");
		expect(countsDb?.migrations_dir).toBe("migrations");

		const migrationPath = join(appDir, "migrations", "0001_init.sql");
		const migrationSql = readFileSync(migrationPath, "utf8");
		expect(migrationSql.trim()).toBe(TELEMETRY_D1_V1_DDL.trim());

		const db = new Database(":memory:");
		try {
			db.run(migrationSql);
			const makeStmt = (sql: string, params: readonly string[] = []): BoundStatement => ({
				sql,
				params,
				bind(...values: readonly string[]) {
					return makeStmt(sql, values);
				},
			});
			const port: TelemetryCountsPort = {
				prepare(sql: string) {
					return makeStmt(sql);
				},
				async batch(queries: readonly TelemetryStatement[]) {
					const tx = db.transaction((items: readonly TelemetryStatement[]) => {
						for (const item of items) {
							const bound = item as BoundStatement;
							db.query(bound.sql).run(...bound.params);
						}
					});
					tx(queries);
					return [];
				},
			};
			const { maps } = makeMemoryReleaseMaps({});
			const ingest = await telemetryWorker.fetch(
				new Request("https://telemetry.hudson.example/v1/batches", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						version: 1,
						installId: crypto.randomUUID(),
						events: [
							{
								id: crypto.randomUUID(),
								event: { kind: "host_used", fields: { kind: "local" } },
							},
						],
					}),
				}),
				{ RELEASES: maps, COUNTS: port },
			);
			expect(ingest.status).toBe(204);
			const countRow = db
				.query<{ total: number }, []>("SELECT total FROM counts WHERE kind = 'host_used'")
				.get();
			expect(countRow?.total).toBe(1);
			await telemetryWorker.scheduled({ scheduledTime: 0 }, { RELEASES: maps, COUNTS: port });
		} finally {
			db.close();
		}
	});
});
