import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalBytes } from "@hudson/protocol/canonical";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import {
	DESKTOP_FEEDS_DDL,
	type DesktopFeedRow,
	type DesktopFeedsPort,
	handleUpdateRequest,
	makeUpdateEnvLayer,
	type ReleaseBucketPort,
	type ReleaseObject,
	type ReleaseObjectBody,
	default as updateWorker,
} from "../src/index.ts";

interface StoredObject {
	readonly bytes: Uint8Array<ArrayBuffer>;
	readonly etag: string;
}

function makeMemoryBucket(initial: Record<string, { data: string | Uint8Array; etag?: string }>): {
	readonly bucket: ReleaseBucketPort;
	readonly put: (key: string, data: string | Uint8Array, etag?: string) => void;
	readonly del: (key: string) => void;
	readonly gets: string[];
} {
	const store = new Map<string, StoredObject>();
	const gets: string[] = [];
	const encoder = new TextEncoder();

	const toBytes = (data: string | Uint8Array): Uint8Array<ArrayBuffer> => {
		const raw = typeof data === "string" ? encoder.encode(data) : data;
		const copy = new Uint8Array(raw.byteLength);
		copy.set(raw);
		return copy;
	};

	const put = (key: string, data: string | Uint8Array, etag?: string): void => {
		const bytes = toBytes(data);
		store.set(key, { bytes, etag: etag ?? `"etag-${key}-${bytes.byteLength}"` });
	};

	for (const [key, entry] of Object.entries(initial)) {
		put(key, entry.data, entry.etag);
	}

	const toStream = (bytes: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array> =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		});

	const bucket: ReleaseBucketPort = {
		async head(key: string): Promise<ReleaseObject | null> {
			const entry = store.get(key);
			if (!entry) return null;
			return { httpEtag: entry.etag, size: entry.bytes.byteLength };
		},
		async get(
			key: string,
			options?: { readonly range: { readonly offset: number; readonly length: number } },
		): Promise<ReleaseObjectBody | null> {
			gets.push(key);
			const entry = store.get(key);
			if (!entry) return null;
			const slice = options
				? entry.bytes.slice(options.range.offset, options.range.offset + options.range.length)
				: entry.bytes;
			return {
				httpEtag: entry.etag,
				size: entry.bytes.byteLength,
				body: toStream(slice),
			};
		},
	};

	return {
		bucket,
		put,
		del: (key: string) => {
			store.delete(key);
		},
		gets,
	};
}

function makeSqliteDesktopDb(): {
	readonly db: Database;
	readonly port: DesktopFeedsPort;
} {
	const db = new Database(":memory:");
	db.run(DESKTOP_FEEDS_DDL);
	const port: DesktopFeedsPort = {
		prepare(query: string) {
			const stmt = db.query<DesktopFeedRow, string[]>(query);
			return {
				bind(...values: readonly string[]) {
					return {
						async first(): Promise<DesktopFeedRow | null> {
							return stmt.get(...values) ?? null;
						},
					};
				},
			};
		},
	};
	return { db, port };
}

function base64Encode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

const VALID_64_BYTES = Uint8Array.from({ length: 64 }, (_, index) => (index * 7 + 3) & 0xff);
const VALID_64_B64 = base64Encode(VALID_64_BYTES);

describe("apps/update worker invariants", () => {
	test("serves valid signed-feed.json as canonical JSON and raw 64-byte .sig for GET and HEAD", async () => {
		const feed = {
			zExtra: "preserved",
			rollout: { startedAt: "2026-11-18T00:00:00Z", percent: 25 },
			previous: "https://updates.hudson.example/releases/1.0.0/manifest.json",
			current: "https://updates.hudson.example/releases/1.1.0/manifest.json",
			channel: "stable",
		};
		const envelope = JSON.stringify({ feed, signature: VALID_64_B64 });
		const { bucket } = makeMemoryBucket({
			"channels/stable/signed-feed.json": { data: envelope, etag: '"signed-stable-v1"' },
		});
		const { db, port } = makeSqliteDesktopDb();
		try {
			const env = { RELEASES: bucket, DESKTOP_FEEDS: port };

			const feedRes = await updateWorker.fetch(
				new Request("https://updates.hudson.example/channels/stable/feed.json", {
					headers: {
						"x-hudson-version": "1.0.0",
						"x-hudson-os": "darwin",
						"x-hudson-arch": "arm64",
					},
				}),
				env,
			);
			expect(feedRes.status).toBe(200);
			expect(feedRes.headers.get("Content-Type")).toBe("application/json");
			expect(feedRes.headers.get("Cache-Control")).toBe("no-cache");
			expect(feedRes.headers.get("ETag")).toBe('"signed-stable-v1"');
			const expectedCanonical = canonicalBytes(feed);
			const receivedFeedBytes = new Uint8Array(await feedRes.arrayBuffer());
			expect(receivedFeedBytes).toEqual(expectedCanonical);
			expect(feedRes.headers.get("Content-Length")).toBe(String(expectedCanonical.byteLength));

			const headFeedRes = await updateWorker.fetch(
				new Request("https://updates.hudson.example/channels/stable/feed.json", { method: "HEAD" }),
				env,
			);
			expect(headFeedRes.status).toBe(200);
			expect(await headFeedRes.text()).toBe("");
			expect(headFeedRes.headers.get("Content-Length")).toBe(String(expectedCanonical.byteLength));
			expect(headFeedRes.headers.get("ETag")).toBe('"signed-stable-v1"');

			const sigRes = await updateWorker.fetch(
				new Request("https://updates.hudson.example/channels/stable/feed.json.sig"),
				env,
			);
			expect(sigRes.status).toBe(200);
			expect(sigRes.headers.get("Content-Type")).toBe("application/octet-stream");
			expect(sigRes.headers.get("Cache-Control")).toBe("no-cache");
			expect(sigRes.headers.get("Content-Length")).toBe("64");
			expect(sigRes.headers.get("ETag")).toBe('"signed-stable-v1"');
			expect(new Uint8Array(await sigRes.arrayBuffer())).toEqual(VALID_64_BYTES);

			const headSigRes = await updateWorker.fetch(
				new Request("https://updates.hudson.example/channels/stable/feed.json.sig", {
					method: "HEAD",
				}),
				env,
			);
			expect(headSigRes.status).toBe(200);
			expect(await headSigRes.text()).toBe("");
			expect(headSigRes.headers.get("Content-Length")).toBe("64");
		} finally {
			db.close();
		}
	});

	test("returns 503 on corrupt signed-feed.json and never falls back to detached files; falls back when absent", async () => {
		const detachedFeed = JSON.stringify({
			channel: "stable",
			current: "https://updates.hudson.example/releases/1.0.0/manifest.json",
			previous: null,
			rollout: { percent: 100, startedAt: 0 },
		});
		const badEnvelopes = [
			"not-json{{{",
			JSON.stringify({ feed: null, signature: VALID_64_B64 }),
			JSON.stringify({
				feed: {
					channel: "beta",
					current: "https://updates.hudson.example/releases/1.1.0/manifest.json",
					previous: null,
					rollout: { percent: 100, startedAt: 0 },
				},
				signature: VALID_64_B64,
			}),
			JSON.stringify({
				feed: {
					channel: "stable",
					current: "https://updates.hudson.example/releases/1.1.0/manifest.json",
					previous: null,
					rollout: { percent: 100, startedAt: 0 },
				},
				signature: "too-short==",
			}),
			JSON.stringify({
				feed: {
					channel: "stable",
					current: "https://updates.hudson.example/releases/1.1.0/manifest.json",
					previous: null,
					rollout: { percent: 100, startedAt: 0 },
				},
				signature: `${VALID_64_B64.slice(0, 85)}B==`,
			}),
			JSON.stringify({
				feed: {
					channel: "stable",
					current: "not-a-url",
					previous: null,
					rollout: { percent: 100, startedAt: 0 },
				},
				signature: VALID_64_B64,
			}),
		];

		const { db, port } = makeSqliteDesktopDb();
		try {
			for (const bad of badEnvelopes) {
				const { bucket } = makeMemoryBucket({
					"channels/stable/signed-feed.json": { data: bad },
					"channels/stable/feed.json": { data: detachedFeed },
					"channels/stable/feed.json.sig": { data: VALID_64_BYTES },
				});
				const env = { RELEASES: bucket, DESKTOP_FEEDS: port };
				const resFeed = await updateWorker.fetch(
					new Request("https://updates.hudson.example/channels/stable/feed.json"),
					env,
				);
				expect(resFeed.status).toBe(503);
				const resSig = await updateWorker.fetch(
					new Request("https://updates.hudson.example/channels/stable/feed.json.sig"),
					env,
				);
				expect(resSig.status).toBe(503);
			}

			const { bucket: detachedOnly } = makeMemoryBucket({
				"channels/stable/feed.json": { data: detachedFeed, etag: '"detached-feed"' },
				"channels/stable/feed.json.sig": { data: VALID_64_BYTES, etag: '"detached-sig"' },
			});
			const detachedEnv = { RELEASES: detachedOnly, DESKTOP_FEEDS: port };
			const fallbackFeed = await updateWorker.fetch(
				new Request("https://updates.hudson.example/channels/stable/feed.json"),
				detachedEnv,
			);
			expect(fallbackFeed.status).toBe(200);
			expect(fallbackFeed.headers.get("Cache-Control")).toBe("no-cache");
			expect(fallbackFeed.headers.get("ETag")).toBe('"detached-feed"');
			expect(await fallbackFeed.text()).toBe(detachedFeed);

			const fallbackSig = await updateWorker.fetch(
				new Request("https://updates.hudson.example/channels/stable/feed.json.sig"),
				detachedEnv,
			);
			expect(fallbackSig.status).toBe(200);
			expect(fallbackSig.headers.get("Content-Type")).toBe("application/octet-stream");
			expect(fallbackSig.headers.get("Cache-Control")).toBe("no-cache");
			expect(new Uint8Array(await fallbackSig.arrayBuffer())).toEqual(VALID_64_BYTES);
		} finally {
			db.close();
		}
	});

	test("validates host update-check headers and rejects unsupported HTTP methods with 405", async () => {
		const { bucket } = makeMemoryBucket({
			"channels/stable/feed.json": { data: "{}" },
		});
		const { db, port } = makeSqliteDesktopDb();
		try {
			const env = { RELEASES: bucket, DESKTOP_FEEDS: port };

			for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
				const res = await updateWorker.fetch(
					new Request("https://updates.hudson.example/channels/stable/feed.json", { method }),
					env,
				);
				expect(res.status).toBe(405);
				expect(res.headers.get("Allow")).toBe("GET, HEAD");
			}

			const invalidHeaderSets: Record<string, string>[] = [
				{ "x-hudson-version": "broken", "x-hudson-os": "darwin", "x-hudson-arch": "arm64" },
				{ "x-hudson-version": "1.0.0", "x-hudson-os": "solaris", "x-hudson-arch": "arm64" },
				{ "x-hudson-version": "1.0.0", "x-hudson-os": "linux", "x-hudson-arch": "mips" },
				{ "x-hudson-version": "1.0.0" },
			];
			for (const headers of invalidHeaderSets) {
				const res = await updateWorker.fetch(
					new Request("https://updates.hudson.example/channels/stable/feed.json", { headers }),
					env,
				);
				expect(res.status).toBe(400);
			}
		} finally {
			db.close();
		}
	});

	test("serves desktop YAML feeds from D1 with cohort rollout, TestClock starts_at_ms, minimum_version override, and 503 on corrupt rows", async () => {
		const { bucket } = makeMemoryBucket({});
		const { db, port } = makeSqliteDesktopDb();
		try {
			const metadata = {
				version: "2.1.0",
				files: [{ url: "Hudson-2.1.0-arm64.zip", sha512: `${"A".repeat(86)}==`, size: 42_000 }],
				path: "Hudson-2.1.0-arm64.zip",
				sha512: `${"A".repeat(86)}==`,
				releaseDate: "2026-12-01T00:00:00.000Z",
				stagingPercentage: 5,
			};
			const startMs = 1_800_000_000_000;
			db.run(
				"INSERT INTO desktop_feeds (channel, platform, version, minimum_version, starts_at_ms, rollout_percent, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
				["stable", "mac", "2.1.0", "1.5.0", startMs, 35, JSON.stringify(metadata)],
			);
			db.run(
				"INSERT INTO desktop_feeds (channel, platform, version, minimum_version, starts_at_ms, rollout_percent, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[
					"beta",
					"linux-arm64",
					"2.1.0-beta.1",
					"1.5.0",
					0,
					100,
					JSON.stringify({ ...metadata, version: "2.1.0-beta.1" }),
				],
			);

			const env = { RELEASES: bucket, DESKTOP_FEEDS: port };

			const missingHeaders = await updateWorker.fetch(
				new Request("https://updates.hudson.example/latest-mac.yml"),
				env,
			);
			expect(missingHeaders.status).toBe(400);

			const missingPlatform = await updateWorker.fetch(
				new Request("https://updates.hudson.example/latest.yml", {
					headers: { "x-hudson-version": "2.0.0", "x-hudson-arch": "x64" },
				}),
				env,
			);
			expect(missingPlatform.status).toBe(404);

			const fullRolloutBeta = await updateWorker.fetch(
				new Request("https://updates.hudson.example/channels/beta/latest-linux-arm64.yml", {
					headers: { "x-hudson-version": "2.0.0", "x-hudson-arch": "arm64" },
				}),
				env,
			);
			expect(fullRolloutBeta.status).toBe(200);
			expect(fullRolloutBeta.headers.get("Content-Type")).toBe("application/yaml");
			expect(fullRolloutBeta.headers.get("Cache-Control")).toBe("no-store");
			expect(fullRolloutBeta.headers.get("Vary")).toBe("X-Hudson-Version, X-Hudson-Arch");
			const betaBody = (await fullRolloutBeta.json()) as Record<string, unknown>;
			expect(betaBody.version).toBe("2.1.0-beta.1");
			expect("stagingPercentage" in betaBody).toBe(false);

			const beforeAndAfter = await Effect.runPromise(
				Effect.gen(function* () {
					yield* TestClock.setTime(startMs - 1_000);
					const before = yield* handleUpdateRequest(
						new Request("https://updates.hudson.example/channels/stable/latest-mac.yml", {
							headers: { "x-hudson-version": "1.6.0", "x-hudson-arch": "arm64" },
						}),
					);
					const belowMinimum = yield* handleUpdateRequest(
						new Request("https://updates.hudson.example/latest-mac.yml", {
							headers: { "x-hudson-version": "1.4.9", "x-hudson-arch": "arm64" },
						}),
					);
					yield* TestClock.adjust(Duration.millis(1_000));
					const after = yield* handleUpdateRequest(
						new Request("https://updates.hudson.example/latest-mac.yml", {
							headers: { "x-hudson-version": "1.6.0", "x-hudson-arch": "arm64" },
						}),
					);
					const headDesktop = yield* handleUpdateRequest(
						new Request("https://updates.hudson.example/latest-mac.yml", {
							method: "HEAD",
							headers: { "x-hudson-version": "1.6.0", "x-hudson-arch": "arm64" },
						}),
					);
					return { before, belowMinimum, after, headDesktop };
				}).pipe(Effect.provide(Layer.mergeAll(makeUpdateEnvLayer(env), TestClock.layer()))),
			);

			expect(beforeAndAfter.before.status).toBe(200);
			expect(
				((await beforeAndAfter.before.json()) as Record<string, unknown>).stagingPercentage,
			).toBe(0);

			expect(beforeAndAfter.belowMinimum.status).toBe(200);
			const forcedBody = (await beforeAndAfter.belowMinimum.json()) as Record<string, unknown>;
			expect("stagingPercentage" in forcedBody).toBe(false);

			expect(beforeAndAfter.after.status).toBe(200);
			expect(
				((await beforeAndAfter.after.json()) as Record<string, unknown>).stagingPercentage,
			).toBe(35);

			expect(beforeAndAfter.headDesktop.status).toBe(200);
			expect(await beforeAndAfter.headDesktop.text()).toBe("");
			expect(beforeAndAfter.headDesktop.headers.get("Content-Type")).toBe("application/yaml");

			const corruptRows: DesktopFeedRow[] = [
				{
					version: "1.0.0",
					minimum_version: "2.0.0",
					rollout_percent: 50,
					starts_at_ms: 0,
					metadata_json: JSON.stringify({ ...metadata, version: "1.0.0" }),
				},
				{
					version: "2.1.0",
					minimum_version: "1.0.0",
					rollout_percent: 50,
					starts_at_ms: 0,
					metadata_json: "{invalid-json",
				},
				{
					version: "2.1.0",
					minimum_version: "1.0.0",
					rollout_percent: 50,
					starts_at_ms: 0,
					metadata_json: JSON.stringify({ version: "2.1.0", files: [] }),
				},
				{
					version: "2.1.0",
					minimum_version: "1.0.0",
					rollout_percent: 50,
					starts_at_ms: 0,
					metadata_json: JSON.stringify({ ...metadata, version: "2.0.0" }),
				},
				{
					version: "2.1.0",
					minimum_version: "1.0.0",
					rollout_percent: 150,
					starts_at_ms: 0,
					metadata_json: JSON.stringify(metadata),
				},
			];
			for (const corrupt of corruptRows) {
				const corruptPort: DesktopFeedsPort = {
					prepare() {
						return {
							bind() {
								return {
									async first() {
										return corrupt;
									},
								};
							},
						};
					},
				};
				const res = await updateWorker.fetch(
					new Request("https://updates.hudson.example/latest-mac.yml", {
						headers: { "x-hudson-version": "1.0.0", "x-hudson-arch": "arm64" },
					}),
					{ RELEASES: bucket, DESKTOP_FEEDS: corruptPort },
				);
				expect(res.status).toBe(503);
			}
		} finally {
			db.close();
		}
	});

	test("handles advisories, immutable artifacts, RFC 9110 Range/If-Range, and rejects path traversal", async () => {
		const payload = "0123456789abcdefghij";
		const { bucket } = makeMemoryBucket({
			"advisories.json": { data: '{"advisories":[]}', etag: '"adv-1"' },
			"advisories.json.sig": { data: VALID_64_BYTES, etag: '"adv-sig-1"' },
			"releases/1.2.3/darwin-arm64/hudson.tar.gz": { data: payload, etag: '"rel-bin-1"' },
			"releases/1.2.3/notes.md": { data: "# Release 1.2.3\n", etag: '"rel-notes-1"' },
		});
		const { db, port } = makeSqliteDesktopDb();
		try {
			const env = { RELEASES: bucket, DESKTOP_FEEDS: port };

			const adv = await updateWorker.fetch(
				new Request("https://updates.hudson.example/advisories.json", {
					headers: { Range: "bytes=0-3" },
				}),
				env,
			);
			expect(adv.status).toBe(200);
			expect(adv.headers.get("Cache-Control")).toBe("no-cache");
			expect(adv.headers.get("Content-Type")).toBe("application/json");
			expect(await adv.text()).toBe('{"advisories":[]}');

			const advSig = await updateWorker.fetch(
				new Request("https://updates.hudson.example/advisories.json.sig"),
				env,
			);
			expect(advSig.status).toBe(200);
			expect(advSig.headers.get("Cache-Control")).toBe("no-cache");
			expect(advSig.headers.get("Content-Type")).toBe("application/octet-stream");
			expect(new Uint8Array(await advSig.arrayBuffer())).toEqual(VALID_64_BYTES);

			const notes = await updateWorker.fetch(
				new Request("https://updates.hudson.example/releases/1.2.3/notes.md"),
				env,
			);
			expect(notes.status).toBe(200);
			expect(notes.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
			expect(notes.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
			expect(notes.headers.get("Accept-Ranges")).toBe("bytes");

			const headArt = await updateWorker.fetch(
				new Request("https://updates.hudson.example/releases/1.2.3/darwin-arm64/hudson.tar.gz", {
					method: "HEAD",
				}),
				env,
			);
			expect(headArt.status).toBe(200);
			expect(headArt.headers.get("Content-Length")).toBe("20");
			expect(headArt.headers.get("ETag")).toBe('"rel-bin-1"');
			expect(await headArt.text()).toBe("");

			const partial = await updateWorker.fetch(
				new Request("https://updates.hudson.example/releases/1.2.3/darwin-arm64/hudson.tar.gz", {
					headers: { Range: "bytes=2-7", "If-Range": '"rel-bin-1"' },
				}),
				env,
			);
			expect(partial.status).toBe(206);
			expect(partial.headers.get("Content-Range")).toBe("bytes 2-7/20");
			expect(partial.headers.get("Content-Length")).toBe("6");
			expect(await partial.text()).toBe("234567");

			const suffix = await updateWorker.fetch(
				new Request("https://updates.hudson.example/releases/1.2.3/darwin-arm64/hudson.tar.gz", {
					headers: { Range: "bytes=-5" },
				}),
				env,
			);
			expect(suffix.status).toBe(206);
			expect(suffix.headers.get("Content-Range")).toBe("bytes 15-19/20");
			expect(suffix.headers.get("Content-Length")).toBe("5");
			expect(await suffix.text()).toBe("fghij");

			const ifRangeMismatch = await updateWorker.fetch(
				new Request("https://updates.hudson.example/releases/1.2.3/darwin-arm64/hudson.tar.gz", {
					headers: { Range: "bytes=2-7", "If-Range": '"stale-etag"' },
				}),
				env,
			);
			expect(ifRangeMismatch.status).toBe(200);
			expect(ifRangeMismatch.headers.get("Content-Range")).toBeNull();
			expect(await ifRangeMismatch.text()).toBe(payload);

			const weakIfRange = await updateWorker.fetch(
				new Request("https://updates.hudson.example/releases/1.2.3/darwin-arm64/hudson.tar.gz", {
					headers: { Range: "bytes=2-7", "If-Range": 'W/"rel-bin-1"' },
				}),
				env,
			);
			expect(weakIfRange.status).toBe(200);
			expect(await weakIfRange.text()).toBe(payload);

			for (const badRange of ["bytes=20-25", "bytes=10-5", "bytes=-0", "bytes=-"]) {
				const unsatisfiable = await updateWorker.fetch(
					new Request("https://updates.hudson.example/releases/1.2.3/darwin-arm64/hudson.tar.gz", {
						headers: { Range: badRange },
					}),
					env,
				);
				expect(unsatisfiable.status).toBe(416);
				expect(unsatisfiable.headers.get("Content-Range")).toBe("bytes */20");
			}

			const rejectedPaths = [
				"/releases/1.2.3/../secret.tar.gz",
				"/releases/1.2.3/%2e%2e/secret.tar.gz",
				"/releases/1.2.3/%252e%252e/notes.md",
				"/releases/1.2.3/darwin-arm64%2fhudson.tar.gz",
				"/releases/1.2.3/darwin-arm64%5chudson.tar.gz",
				"/releases/1.2.3/%ZZinvalid",
				"/releases/1.2.3/.hidden",
				"/releases/01.2.3/notes.md",
				"/releases/not-a-semver/notes.md",
				"/channels/stable/signed-feed.json",
				"/unknown",
			];
			for (const path of rejectedPaths) {
				const res = await updateWorker.fetch(
					new Request(`https://updates.hudson.example${path}`),
					env,
				);
				expect(res.status).toBe(404);
			}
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

	test("ships D1 migration 0001_init.sql wired in wrangler.jsonc that executes cleanly and serves desktop_feeds queries", async () => {
		const appDir = join(import.meta.dir, "..");
		const wrangler = JSON.parse(readFileSync(join(appDir, "wrangler.jsonc"), "utf8")) as {
			readonly d1_databases?: readonly {
				readonly binding?: string;
				readonly migrations_dir?: string;
			}[];
		};
		const desktopDb = wrangler.d1_databases?.find((d) => d.binding === "DESKTOP_FEEDS");
		expect(desktopDb?.migrations_dir).toBe("migrations");

		const migrationPath = join(appDir, "migrations", "0001_init.sql");
		const migrationSql = readFileSync(migrationPath, "utf8");
		expect(migrationSql.trim()).toBe(DESKTOP_FEEDS_DDL.trim());

		const db = new Database(":memory:");
		try {
			db.run(migrationSql);
			const meta = JSON.stringify({
				version: "2.3.0",
				files: [{ url: "Hudson-2.3.0-arm64.zip", sha512: "abc", size: 42 }],
			});
			db.query(
				"INSERT INTO desktop_feeds (channel, platform, version, minimum_version, starts_at_ms, rollout_percent, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
			).run("stable", "mac", "2.3.0", "1.0.0", 0, 100, meta);

			const port: DesktopFeedsPort = {
				prepare(query: string) {
					return {
						bind(...values: readonly string[]) {
							return {
								async first() {
									return db.query<DesktopFeedRow, string[]>(query).get(...values) ?? null;
								},
							};
						},
					};
				},
			};
			const { bucket } = makeMemoryBucket({});
			const res = await updateWorker.fetch(
				new Request("https://updates.hudson.example/latest-mac.yml", {
					headers: { "x-hudson-version": "2.0.0", "x-hudson-arch": "arm64" },
				}),
				{ RELEASES: bucket, DESKTOP_FEEDS: port },
			);
			expect(res.status).toBe(200);
			const body = JSON.parse(await res.text()) as { readonly version?: string };
			expect(body.version).toBe("2.3.0");
		} finally {
			db.close();
		}
	});
});
