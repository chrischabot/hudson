import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateFields } from "@hudson/broker/mcp/private-fields";
import { correlateRequests, readMcpPages } from "@hudson/broker/mcp/sdk-correlation";
import { acquireWireEnvelopeTap } from "@hudson/broker/mcp/wire-envelope-tap";
import { openProjectDatabase } from "@hudson/project";
import {
	findArtifactRef,
	readArtifact,
	readArtifactVerified,
	verifyArtifactBytes,
} from "@hudson/project/artifacts";
import { sha256Hex } from "@hudson/protocol/canonical";
import { decodeMissionBriefingPacketStrict } from "@hudson/protocol/executive";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { makeCodexSessionGate } from "../../apps/desktop/src/whiteboard/session-gate.ts";

type McpTransport = Parameters<typeof acquireWireEnvelopeTap>[0];
type McpMessage = Parameters<McpTransport["send"]>[0];

describe("Slice 7 boundaries: VerifiedBytes, WireEnvelopeTap, CodexSessionGate, and strict settlement schemas", () => {
	test("VerifiedBytes rejects tampered artifact bytes at storage read boundary while preserving listing metadata", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hh-vbytes-"));
		const dbPath = join(dir, "project.sqlite");
		const scope = Effect.runSync(Scope.make());
		try {
			const conn = await Effect.runPromise(openProjectDatabase(dbPath).pipe(Scope.provide(scope)));
			const validHtml = new TextEncoder().encode(
				"<html><head><title>Real Report</title></head></html>",
			);
			const validDigest = sha256Hex(validHtml);
			const tamperedHtml = new TextEncoder().encode(
				"<html><head><title>Tampered!</title></head></html>",
			);
			const expectedDigestForCorrupt = sha256Hex(new TextEncoder().encode("original-uncorrupted"));

			expect(verifyArtifactBytes(validHtml, validDigest)._tag).toBe("Verified");
			expect(verifyArtifactBytes(tamperedHtml, expectedDigestForCorrupt)._tag).toBe("Corrupt");

			await Effect.runPromise(
				conn.writeImmediate((tx) => {
					tx.run(
						"INSERT INTO study_files(digest,name,kind,bytes,created_ms) VALUES(?,?,?,?,?)",
						validDigest,
						"report.html",
						"sketch",
						validHtml,
						1_700_000_000_000,
					);
					tx.run(
						"INSERT INTO study_files(digest,name,kind,bytes,created_ms) VALUES(?,?,?,?,?)",
						expectedDigestForCorrupt,
						"corrupt.html",
						"sketch",
						tamperedHtml,
						1_700_000_000_001,
					);
				}),
			);

			await Effect.runPromise(
				conn.readQueryOnly((tx) => {
					const ok = readArtifactVerified(tx, validDigest);
					expect(ok._tag).toBe("Verified");
					if (ok._tag === "Verified") {
						expect(ok.artifact.bytes.byteLength).toBe(validHtml.byteLength);
					}
					expect(findArtifactRef(tx, "proj_1", validDigest)?.title).toBe("Real Report");

					const corrupt = readArtifactVerified(tx, expectedDigestForCorrupt);
					expect(corrupt._tag).toBe("Corrupt");
					expect(readArtifact(tx, expectedDigestForCorrupt)).toBeUndefined();
					expect(findArtifactRef(tx, "proj_1", expectedDigestForCorrupt)?.title).toBe("Corrupt");
				}),
			);
		} finally {
			await Effect.runPromise(Scope.close(scope, Exit.void));
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("WireEnvelopeTap composes MCP taps cleanly without monkey-patching collisions and restores on Scope exit", async () => {
		const delivered: McpMessage[] = [];
		const sent: McpMessage[] = [];
		const baseOnMessage = (msg: McpMessage) => {
			delivered.push(msg);
		};
		const transport: McpTransport = {
			start: async () => {},
			close: async () => {},
			send: async (msg) => {
				sent.push(msg);
			},
			onmessage: baseOnMessage,
		};

		const pendingCalls = ["call_1"];
		const callIds = new Map<string, string>();
		const detachCorrelate = correlateRequests(transport, pendingCalls, callIds);
		const secrets = privateFields();
		const detachSecrets = secrets.watch(transport);

		await readMcpPages(async () => {
			await transport.send({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/list",
				params: { cursor: "page_a" },
			});
			transport.onmessage?.({
				jsonrpc: "2.0",
				id: 1,
				result: { tools: [], nextCursor: "page_a" },
			});
		});

		expect(delivered[0]).toMatchObject({
			id: 1,
			error: { code: -32603 },
		});

		transport.onmessage?.({
			jsonrpc: "2.0",
			id: 2,
			method: "elicitation/create",
			params: {
				message: "Enter token",
				requestedSchema: {
					type: "object",
					properties: { apiKey: { type: "string", writeOnly: true } },
				},
			},
		});
		const marked = secrets.mark(2, { apiKey: { type: "string" } }) as Record<
			string,
			{ writeOnly?: boolean }
		>;
		expect(marked.apiKey?.writeOnly).toBe(true);

		const scope = Effect.runSync(Scope.make());
		await Effect.runPromise(
			acquireWireEnvelopeTap(transport, {
				onIncoming: (msg) => ("id" in msg && msg.id === 99 ? { _tag: "Drop" } : undefined),
			}).pipe(Scope.provide(scope)),
		);
		const countBefore = delivered.length;
		transport.onmessage?.({ jsonrpc: "2.0", id: 99, result: {} });
		expect(delivered.length).toBe(countBefore);

		await Effect.runPromise(Scope.close(scope, Exit.void));
		detachSecrets();
		detachCorrelate();
		expect(transport.onmessage).toBe(baseOnMessage);
	});

	test("CodexSessionGate mints VerifiedCodexSession and revokes immediately on account/updated or ordinaryUsageAllowed=false", async () => {
		const gate = await Effect.runPromise(makeCodexSessionGate());
		expect(await Effect.runPromise(gate.currentSession())).toBeUndefined();

		const session = await Effect.runPromise(
			gate.verify(
				Effect.succeed({ account: { type: "chatgpt", planType: "pro" } }),
				Effect.succeed({
					accountId: "acct_codex_1",
					ordinaryUsageAllowed: true,
					rateLimits: { primary: { usedPercent: 12 } },
				}),
			),
		);
		expect(session._tag).toBe("VerifiedCodexSession");
		expect(session.accountId).toBe("acct_codex_1");
		expect(session.ordinaryUsageAllowed).toBe(true);

		const stayedValid = await Effect.runPromise(
			gate.onAccountUpdated({ authMode: "chatgpt", ordinaryUsageAllowed: false }),
		);
		expect(stayedValid).toBe(false);
		expect(await Effect.runPromise(gate.currentSession())).toBeUndefined();

		const failed = await Effect.runPromise(Effect.exit(gate.requireSession()));
		expect(Exit.isFailure(failed)).toBe(true);
	});

	test("decodeMissionBriefingPacketStrict preserves risks_and_stalls and rejects unknown fields", () => {
		const valid = decodeMissionBriefingPacketStrict({
			missionId: "01J00000000000000000000001",
			generation: 1,
			audience: ["owner"],
			outcome: "partial",
			outcome_summary: "Completed phase 1",
			metrics_delta: [],
			goal_progress: ["Phase 1 done"],
			risks_and_stalls: ["Upstream rate limit"],
			decisions_needed: [],
			strategic_fact_candidates: [],
			artifact_refs: [],
		});
		expect(valid.risks_and_stalls).toEqual(["Upstream rate limit"]);
		expect(() =>
			decodeMissionBriefingPacketStrict({
				missionId: "01J00000000000000000000001",
				generation: 1,
				audience: ["owner"],
				outcome: "succeeded",
				outcome_summary: "Done",
				metrics_delta: [],
				goal_progress: [],
				risks_and_stalls: [],
				decisions_needed: [],
				strategic_fact_candidates: [],
				artifact_refs: [],
				rogueField: true,
			}),
		).toThrow();
	});
});
