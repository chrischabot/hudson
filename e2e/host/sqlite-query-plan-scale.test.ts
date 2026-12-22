import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDatabase } from "@hudson/project";
import { decisionCardOf, keepCard, readCard } from "@hudson/project/decision-cards";
import { decisionFacts } from "@hudson/project/decision-sources";
import { managerWakes } from "@hudson/project/manager-wakes";
import {
	explainQueryPlan,
	makeQueryPlanAuditLayer,
	QueryPlanAudit,
	withExplainQueryPlanGuard,
} from "@hudson/store/query-plan-guard";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

const TOTAL_DECISIONS = 10_000;
const OPEN_DECISIONS = 2_000;

describe("Slice 6 SQLite query plans & normalized decision_relations at 10k scale", () => {
	test("keeps relatedDecisions and outcomeWakes indexed with zero SCAN/CROSS JOIN/TEMP B-TREE on 10k decisions + 10k cards", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hh-qplan-"));
		const dbPath = join(dir, "project.sqlite");
		const scope = Effect.runSync(Scope.make());
		try {
			const conn = await Effect.runPromise(openProjectDatabase(dbPath).pipe(Scope.provide(scope)));
			const now = 1_700_000_000_000;
			const targetId = "dec_000000";

			await Effect.runPromise(
				conn.writeImmediate((tx) => {
					const insertDecision = conn.rawDatabase.prepare(
						"INSERT INTO decisions(id,effect_approval,fold_key,asker_id,authority,state,question,options_json,recommendation,reversible_default,default_at,answered_option,note,version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
					);
					for (let i = 0; i < TOTAL_DECISIONS; i++) {
						const id = `dec_${String(i).padStart(6, "0")}`;
						const isOpen = i < OPEN_DECISIONS;
						insertDecision.run(
							id,
							i === 0 ? '{"effectKey":"eff_0"}' : null,
							`fold_${i}`,
							"asker_1",
							"owner",
							isOpen ? "open" : "answered",
							`Decision question ${i}`,
							'["Yes","No"]',
							"Yes",
							null,
							null,
							isOpen ? null : "Yes",
							null,
							1,
							now + i,
							now + i,
						);
						const related =
							i > 0 && i <= 10
								? [
										{
											decision: targetId,
											first: i <= 3,
											reason: `Depends on ${targetId} (#${i})`,
											was: "open",
										},
									]
								: i > 10 && i <= 510
									? [
											{
												decision: `dec_${String(i - 10).padStart(6, "0")}`,
												first: false,
												reason: "Follow-up",
												was: "open",
											},
										]
									: undefined;
						const cardJson = readCard({
							card: {
								title: `Card ${i}`,
								...(related ? { related } : {}),
							},
						});
						keepCard(tx, id, cardJson, false, now + i);
					}
					tx.exec("ANALYZE");
				}),
			);

			const counts = await Effect.runPromise(
				conn.readQueryOnly((tx) => ({
					decisions: tx.get<{ n: number }>("SELECT count(*) AS n FROM decisions")?.n ?? 0,
					cards: tx.get<{ n: number }>("SELECT count(*) AS n FROM decision_cards")?.n ?? 0,
					relations: tx.get<{ n: number }>("SELECT count(*) AS n FROM decision_relations")?.n ?? 0,
				})),
			);
			expect(counts.decisions).toBe(TOTAL_DECISIONS);
			expect(counts.cards / counts.decisions).toBeGreaterThanOrEqual(0.95);
			expect(counts.relations).toBeGreaterThanOrEqual(500);

			const { connection: guarded, audit } = withExplainQueryPlanGuard(conn, {
				allowlist: [/\bproject_meta\b/u],
			});

			const started = performance.now();
			const facts = await Effect.runPromise(
				guarded.readQueryOnly((tx) => {
					const card = decisionCardOf(tx, targetId);
					return decisionFacts(tx, "proj_scale", targetId, card, now + 50_000);
				}),
			);
			const elapsedMs = performance.now() - started;

			expect(facts.related.length).toBe(8);
			expect(elapsedMs).toBeLessThan(100);

			await Effect.runPromise(
				guarded.readQueryOnly((tx) => {
					managerWakes(tx, "proj_scale", "host_1", now + 50_000);
				}),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					const planAudit = yield* QueryPlanAudit;
					expect(planAudit.plans().length).toBeGreaterThan(0);
					planAudit.assertNoBadPlans();
				}).pipe(Effect.provide(makeQueryPlanAuditLayer(audit))),
			);

			await Effect.runPromise(
				guarded.readQueryOnly((tx) => {
					tx.all("SELECT id FROM decisions WHERE question LIKE ?", "%needle%");
				}),
			);
			const planLines = explainQueryPlan(
				conn.rawDatabase,
				"SELECT from_decision_id FROM decision_relations WHERE to_decision_id=?",
				[targetId],
			);
			expect(planLines.some((line) => line.includes("idx_decision_relations_to"))).toBe(true);

			const bad = audit.violations();
			expect(bad.some((v) => v.kind === "full_scan")).toBe(true);
		} finally {
			await Effect.runPromise(Scope.close(scope, Effect.exit(Effect.void).pipe(Effect.runSync)));
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
