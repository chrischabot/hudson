import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonRuntime } from "@hudson/host";
import {
	EXTERNAL_SHARE_REVOKE_GRACE_MS,
	type ExternalShareApprovalPort,
	makeExternalShareService,
	runExternalSharePreflight,
	type ShareApprovalAsk,
} from "@hudson/host/external-share/index";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
}

afterEach(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Wave 3 ExternalShareService 4-phase preflight & 120s grace-period revoke", () => {
	test("4-phase preflight blocks SSRF, forbidden credential files, anyone_with_link gists, and embedded secrets while redacting on request", async () => {
		const gistInvalidExit = await Effect.runPromise(
			Effect.exit(
				runExternalSharePreflight({
					sourceType: "brief",
					sourceId: "br_1",
					artifactDigest: "a".repeat(64),
					targetKind: "github-gist",
					audience: "anyone_with_link",
					title: "Brief",
					files: [{ name: "brief.md", content: "# Hello" }],
				}),
			),
		);
		expect(gistInvalidExit._tag).toBe("Failure");

		const ssrfExit = await Effect.runPromise(
			Effect.exit(
				runExternalSharePreflight({
					sourceType: "artifact",
					sourceId: "art_1",
					artifactDigest: "b".repeat(64),
					targetKind: "byo-http",
					targetUrl: "http://169.254.169.254/latest/meta-data",
					allowInsecureLocalhost: true,
					audience: "unlisted",
					title: "SSRF",
					files: [{ name: "note.txt", content: "ok" }],
				}),
			),
		);
		expect(ssrfExit._tag).toBe("Failure");

		const forbiddenFileExit = await Effect.runPromise(
			Effect.exit(
				runExternalSharePreflight({
					sourceType: "artifact",
					sourceId: "art_2",
					artifactDigest: "c".repeat(64),
					targetKind: "github-gist",
					audience: "secret",
					title: "Env",
					files: [{ name: ".env.production", content: "PORT=3000" }],
				}),
			),
		);
		expect(forbiddenFileExit._tag).toBe("Failure");

		const fakeSecret = ["ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
		const secretBlockedExit = await Effect.runPromise(
			Effect.exit(
				runExternalSharePreflight({
					sourceType: "thread",
					sourceId: "thr_1",
					artifactDigest: "d".repeat(64),
					targetKind: "github-gist",
					audience: "secret",
					title: "Blocked secret",
					redactionMode: "block",
					files: [{ name: "report.md", content: `Token: ${fakeSecret}` }],
				}),
			),
		);
		expect(secretBlockedExit._tag).toBe("Failure");

		const redacted = await Effect.runPromise(
			runExternalSharePreflight({
				sourceType: "thread",
				sourceId: "thr_1",
				artifactDigest: "d".repeat(64),
				targetKind: "github-gist",
				audience: "secret",
				priorAudience: "secret",
				title: "Redacted brief",
				redactionMode: "redact",
				files: [{ name: "report.md", content: `Token: ${fakeSecret}` }],
			}),
		);
		expect(redacted.redactedCount).toBeGreaterThanOrEqual(1);
		expect(redacted.files[0]?.content).not.toContain(fakeSecret);
	});

	test("ExternalShareService publishes to BYO HTTP after approval, cancels pending revoke cleanly, and executes 120s delayed revoke", async () => {
		const home = makeTempDir("hh-ext-share-");
		const requests: Array<{ method: string; path: string; body: string }> = [];
		let serverPort = 0;
		const remoteEndpoint = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (req): Promise<Response> => {
				const url = new URL(req.url);
				const body = req.method === "POST" ? await req.text() : "";
				requests.push({ method: req.method, path: url.pathname, body });
				if (req.method === "POST" && url.pathname === "/publish") {
					return Response.json({
						id: "byo_ext_1",
						url: `http://127.0.0.1:${serverPort}/view/byo_ext_1`,
						revokeUrl: `http://127.0.0.1:${serverPort}/shares/byo_ext_1`,
					});
				}
				if (req.method === "DELETE" && url.pathname === "/shares/byo_ext_1") {
					return new Response(null, { status: 204 });
				}
				return new Response("Not Found", { status: 404 });
			},
		});
		serverPort = remoteEndpoint.port ?? 0;

		try {
			const asks: ShareApprovalAsk[] = [];
			const approval: ExternalShareApprovalPort = {
				requestApproval: (ask) => {
					asks.push(ask);
					return Effect.succeed({
						approved: true,
						approvalReceiptId: `apr_${ask.shareId}`,
						payloadSha256: ask.payloadSha256,
						audience: ask.audience,
					});
				},
			};
			const fakeKey = ["sk", "-proj-1234567890abcdef1234567890abcdef"].join("");

			await Effect.runPromise(
				Effect.gen(function* () {
					const runtime = yield* startDaemonRuntime({
						homePath: home,
						autoSpawnRunners: false,
						version: "0.1.0-test",
					});
					const shareSvc = yield* makeExternalShareService({
						store: runtime.store,
						approval,
					});

					const published = yield* shareSvc.publish({
						sourceType: "brief",
						sourceId: "br_share_1",
						artifactDigest: "e".repeat(64),
						targetKind: "byo-http",
						targetUrl: `http://127.0.0.1:${serverPort}/publish`,
						allowInsecureLocalhost: true,
						audience: "unlisted",
						title: "Q4 Architecture Brief",
						redactionMode: "redact",
						files: [{ name: "brief.md", content: `Summary with key ${fakeKey}` }],
					});

					expect(asks).toHaveLength(1);
					expect(published.state).toBe("published");
					expect(published.externalId).toBe("byo_ext_1");
					const postReq = requests.find((r) => r.method === "POST");
					expect(postReq?.body).not.toContain(fakeKey);

					const pending = yield* shareSvc.requestRevoke(
						published.shareId,
						EXTERNAL_SHARE_REVOKE_GRACE_MS,
					);
					expect(pending.state).toBe("revoking");
					expect(requests.some((r) => r.method === "DELETE")).toBe(false);

					const cancelled = yield* shareSvc.cancelRevoke(published.shareId);
					expect(cancelled.state).toBe("published");

					yield* TestClock.adjust(Duration.millis(EXTERNAL_SHARE_REVOKE_GRACE_MS + 1_000));
					expect(requests.some((r) => r.method === "DELETE")).toBe(false);

					const secondPending = yield* shareSvc.requestRevoke(
						published.shareId,
						EXTERNAL_SHARE_REVOKE_GRACE_MS,
					);
					expect(secondPending.state).toBe("revoking");

					const fiber = yield* Effect.forkChild(
						TestClock.adjust(Duration.millis(EXTERNAL_SHARE_REVOKE_GRACE_MS + 100)),
					);
					yield* Fiber.join(fiber);

					let latest = yield* shareSvc.getShare(published.shareId);
					for (let i = 0; i < 200 && latest?.state !== "revoked"; i += 1) {
						yield* Effect.yieldNow;
						latest = yield* shareSvc.getShare(published.shareId);
					}
					expect(latest?.state).toBe("revoked");
					expect(requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
				}).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
			);
		} finally {
			remoteEndpoint.stop(true);
		}
	});

	test("preflight rejects IPv4-mapped IPv6, bracketed IPv6 private/loopback, encoded/homoglyph filenames, and BYO HTTP refuses 307 redirects", async () => {
		const ssrfTargets = [
			"https://[::ffff:127.0.0.1]/upload",
			"https://[::ffff:169.254.169.254]/latest/meta-data",
			"https://[::ffff:10.0.0.1]/upload",
			"https://[fe80::1]/upload",
			"https://[fc00::1]/upload",
			"https://[fd00::1]/upload",
			"https://[::]/upload",
			"https://0.0.0.0/upload",
			"https://127.0.0.2/upload",
		];
		for (const targetUrl of ssrfTargets) {
			const exit = await Effect.runPromise(
				Effect.exit(
					runExternalSharePreflight({
						sourceType: "artifact",
						sourceId: "art_ssrf",
						artifactDigest: "f".repeat(64),
						targetKind: "byo-http",
						targetUrl,
						audience: "unlisted",
						title: "SSRF Probe",
						files: [{ name: "note.txt", content: "ok" }],
					}),
				),
			);
			expect(exit._tag).toBe("Failure");
		}

		const sensitiveNames = [
			"..%2f.env",
			"%2eenv",
			"\uFF0Eenv",
			".\u0435nv",
			".\u200Benv",
			"key.pem.",
		];
		for (const name of sensitiveNames) {
			const exit = await Effect.runPromise(
				Effect.exit(
					runExternalSharePreflight({
						sourceType: "artifact",
						sourceId: "art_file",
						artifactDigest: "f".repeat(64),
						targetKind: "github-gist",
						audience: "secret",
						title: "Sensitive Probe",
						files: [{ name, content: "SECRET=1" }],
					}),
				),
			);
			expect(exit._tag).toBe("Failure");
		}

		const home = makeTempDir("hh-ext-redirect-");
		let internalHit = false;
		const internalTarget = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				internalHit = true;
				return Response.json({ id: "internal_pwned", url: "http://127.0.0.1/pwned" });
			},
		});
		const redirector = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response(null, {
					status: 307,
					headers: { Location: `http://127.0.0.1:${internalTarget.port}/latest/meta-data` },
				}),
		});

		try {
			const approval: ExternalShareApprovalPort = {
				requestApproval: (ask) =>
					Effect.succeed({
						approved: true,
						approvalReceiptId: `apr_${ask.shareId}`,
						payloadSha256: ask.payloadSha256,
						audience: ask.audience,
					}),
			};
			const publishExit = await Effect.runPromise(
				Effect.exit(
					Effect.gen(function* () {
						const runtime = yield* startDaemonRuntime({
							homePath: home,
							autoSpawnRunners: false,
							version: "0.1.0-test",
						});
						const shareSvc = yield* makeExternalShareService({
							store: runtime.store,
							approval,
						});
						return yield* shareSvc.publish({
							sourceType: "brief",
							sourceId: "br_redir_1",
							artifactDigest: "1".repeat(64),
							targetKind: "byo-http",
							targetUrl: `http://127.0.0.1:${redirector.port}/publish`,
							allowInsecureLocalhost: true,
							audience: "unlisted",
							title: "Redirect Probe",
							files: [{ name: "brief.md", content: "safe body" }],
						});
					}).pipe(Effect.scoped),
				),
			);
			expect(publishExit._tag).toBe("Failure");
			expect(internalHit).toBe(false);
		} finally {
			redirector.stop(true);
			internalTarget.stop(true);
		}
	});
});
