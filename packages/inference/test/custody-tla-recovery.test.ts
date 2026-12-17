import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	computeTokenId,
	makeCustodyController,
	makeDurableSandboxGenerationPort,
	makeProtectedSessionStore,
	makeRefreshCoordinator,
	OPENAI_ISSUER,
	OPENAI_SIWC_SCOPE,
	type ProtectedSessionRecord,
	type ProtectedSessionStoreService,
	type SandboxGenerationAuthority,
} from "@hudson/inference";
import { HostId, InferenceProfileId, SandboxId, SessionId } from "@hudson/protocol/ids";
import { encodeUlidFromParts } from "@hudson/shared/identity";
import { bunSqliteToSqlExecutor, openSqliteDatabase } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const HOST = Schema.decodeSync(HostId)("host_abcdefghijklmnopqrstuvwxyz");
const SANDBOX = Schema.decodeSync(SandboxId)(`sbx_${encodeUlidFromParts(1_700_000_000_000, 1n)}`);
const PROFILE = Schema.decodeSync(InferenceProfileId)("prof_abcdefghijklmnopqrstuvwxyz");
const SESSION = Schema.decodeSync(SessionId)(`ses_${encodeUlidFromParts(1_700_000_000_000, 140n)}`);

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const hostDatabase = () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "hudson-custody-tla-")));
	roots.push(root);
	return join(root, "host.sqlite");
};

interface OrchestratorFacts {
	successorCommitted: boolean;
	successorGone: boolean;
	reachable: boolean;
}

const session = (nowMs: number): ProtectedSessionRecord => ({
	sessionRef: SESSION,
	profileId: PROFILE,
	issuer: OPENAI_ISSUER,
	clientId: "client_hudson_01",
	accessToken: "at_custody",
	refreshToken: "rt_custody",
	tokenId: computeTokenId("at_custody"),
	accountSubject: "user_subject_001",
	scopes: OPENAI_SIWC_SCOPE.split(" ").sort(),
	expiresAtMs: nowMs + 3_600_000,
	earliestRefreshAtMs: null,
	obtainedAtMs: nowMs,
	generation: 1,
	updatedAtMs: nowMs,
	state: "ok",
	refusedRefreshSha256: [],
	pendingRotation: null,
});

const orchestrator = (facts: OrchestratorFacts): SandboxGenerationAuthority => {
	const answer = (value: () => boolean) =>
		Effect.suspend(() =>
			facts.reachable
				? Effect.succeed(value())
				: Effect.die("the orchestrator must not be consulted for durable custody state"),
		);
	return {
		claim: () => Effect.succeed("active"),
		commitTurnover: () => Effect.void,
		confirmSuccessorCommitted: () => answer(() => facts.successorCommitted),
		confirmSuccessorGone: () => answer(() => facts.successorGone),
	};
};

const predecessor = (dbPath: string, facts: OrchestratorFacts) =>
	Effect.gen(function* () {
		const sessionStore = yield* makeProtectedSessionStore({ mode: "process-memory" });
		yield* sessionStore.write(SESSION, session(Date.now()));
		const refresher = yield* makeRefreshCoordinator({
			sessionStore,
			http: () => Effect.die("the issuer must not be contacted while custody is frozen"),
		});
		const boot = <A, E>(
			use: (
				custody: Effect.Success<ReturnType<typeof makeCustodyController>>,
				store: ProtectedSessionStoreService,
			) => Effect.Effect<A, E>,
		) =>
			Effect.scoped(
				Effect.gen(function* () {
					const db = bunSqliteToSqlExecutor(yield* openSqliteDatabase(dbPath, "service"));
					const port = yield* makeDurableSandboxGenerationPort({
						db,
						fence: { hostId: HOST, sandboxId: SANDBOX, epoch: 1 },
						authority: orchestrator(facts),
					});
					const custody = yield* makeCustodyController({ port, sessionStore, refresher });
					return yield* use(custody, sessionStore);
				}),
			);
		return { boot };
	});

const failureDetail = <A, E extends { readonly detail?: string }>(effect: Effect.Effect<A, E>) =>
	effect.pipe(
		Effect.match({ onFailure: (err) => err.detail ?? "failed", onSuccess: () => "succeeded" }),
	);

test("a predecessor restarted mid-turnover stays frozen until the orchestrator proves the successor is gone", async () => {
	const facts: OrchestratorFacts = {
		successorCommitted: false,
		successorGone: false,
		reachable: true,
	};
	await Effect.runPromise(
		Effect.gen(function* () {
			const { boot } = yield* predecessor(hostDatabase(), facts);
			yield* boot((custody) =>
				Effect.gen(function* () {
					const summary = yield* custody.freeze();
					expect(summary.frozen).toBe(true);
				}),
			);

			yield* boot((custody) =>
				Effect.gen(function* () {
					expect((yield* custody.state()).frozen).toBe(true);
					expect(yield* failureDetail(custody.assertActive())).toBe("credential_service_frozen");
					expect(yield* failureDetail(custody.freeze())).toBe("turnover_requires_recovery");
					expect(yield* failureDetail(custody.unfreeze())).toBe("successor_not_confirmed_gone");
					facts.successorGone = true;
					yield* custody.unfreeze();
					yield* custody.assertActive();
				}),
			);

			facts.reachable = false;
			yield* boot((custody) => custody.assertActive());
		}).pipe(Effect.scoped),
	);
});

test("a predecessor restarted after its successor committed retires once and stays superseded across restarts", async () => {
	const facts: OrchestratorFacts = {
		successorCommitted: false,
		successorGone: false,
		reachable: true,
	};
	await Effect.runPromise(
		Effect.gen(function* () {
			const { boot } = yield* predecessor(hostDatabase(), facts);
			yield* boot((custody) => custody.freeze());

			yield* boot((custody, sessionStore) =>
				Effect.gen(function* () {
					expect((yield* custody.state()).frozen).toBe(true);
					expect(yield* failureDetail(custody.retire())).toBe("successor_commit_unconfirmed");
					facts.successorCommitted = true;
					yield* custody.retire();
					expect(yield* failureDetail(custody.assertEpoch())).toBe("epoch_superseded");
					expect(yield* sessionStore.read(SESSION)).toBeNull();
				}),
			);

			facts.reachable = false;
			yield* boot((custody) =>
				Effect.gen(function* () {
					expect(yield* failureDetail(custody.assertEpoch())).toBe("epoch_superseded");
					expect(yield* failureDetail(custody.assertActive())).toBe("epoch_superseded");
				}),
			);
		}).pipe(Effect.scoped),
	);
});

test("a custodian with no turnover recorded boots active", async () => {
	const facts: OrchestratorFacts = {
		successorCommitted: false,
		successorGone: false,
		reachable: false,
	};
	await Effect.runPromise(
		Effect.gen(function* () {
			const { boot } = yield* predecessor(hostDatabase(), facts);
			yield* boot((custody) =>
				Effect.gen(function* () {
					expect((yield* custody.state()).frozen).toBe(false);
					yield* custody.assertActive();
				}),
			);
		}).pipe(Effect.scoped),
	);
});
