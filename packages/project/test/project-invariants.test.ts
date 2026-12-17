import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import { PROJECT_REFUSAL_CODES } from "@hudson/protocol/errors";
import { OwnerSubmissionRef } from "@hudson/protocol/executive";
import { ProjectId } from "@hudson/protocol/ids";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as fc from "fast-check";
import {
	AD10_ROLE_TOKEN_BUDGETS,
	AUTHORED_ROLE_IDS,
	AUTHORED_ROLE_PROFILES,
	abortHomeMove,
	activateDestinationHome,
	adoptOrDetachThread,
	assertContainedMirrorPath,
	backupDatabase,
	buildBoundedPhoneShell,
	buildCharterRepinNotice,
	buildHirePreview,
	buildPromptReadBack,
	buildUnifiedProjectRoom,
	CHARTER_INLINE_MAX_CHARS,
	CHIEF_PRELOAD_TOOLS,
	canonicalizeMemoryCategory,
	claimWakeBatch,
	compareDirectoryAuthority,
	completeChiefErrand,
	computeMoveSnapshotDigest,
	computeOverfetchLimit,
	computeProtectedArtifactGcCandidates,
	computeReleaseReceiptMac,
	computeWorkingDayDeadline,
	detectCrossProjectPreferences,
	enqueueProjectEffectSync,
	evaluateEventSpawnRule,
	evaluateSalienceGate,
	evaluateSorSync,
	evaluateWarmContextRefresh,
	evaluateWeeklyReviewLadder,
	executeKeyedSpaceWrite,
	executeUnifiedMemoryRead,
	explainMemoryEntry,
	explainProjectEffectSelection,
	freezeReportAttachments,
	getIngestedEventById,
	type HomeMoveSnapshot,
	ingestPlacedEvents,
	inspectWakeAccumulation,
	intersectPrefixAudiences,
	KeyedPublishingLedger,
	LEGACY_MEMORY_CATEGORY_ALIASES,
	LIVING_DOC_PAGE_MAX_BYTES,
	MANAGER_PRELOAD_TOOLS,
	MAX_PHONE_SHELL_BYTES,
	MAX_SHELLS_PER_PUBLICATION,
	MAX_WAKE_BATCH_ITEMS,
	ManagedLaunchCoordinator,
	makeProjectHomeService,
	makeProjectRefusal,
	maxDreamRetirements,
	normalizeAgentMessage,
	openAccountHomeScoped,
	openProjectDatabase,
	openProjectHomeScoped,
	outboxKey,
	type PageCursorBinding,
	PROJECT_CONTEXT_CAPABILITY,
	PROJECT_REFUSAL_CATALOG,
	type ProjectGrantClaims,
	partitionPhoneShellPublication,
	persistReceiptCutover,
	produceMorningBriefing,
	projectAudienceBoundedPage,
	publishOwnerArtifact,
	quantizeScorecardBand,
	queryIsolatedSpace,
	readCrossProjectContext,
	readLivingDocumentTextPage,
	reassembleRecordFragments,
	reconcileCutoverReceipt,
	reconcileThreeCsvs,
	reconcileUnknownEffect,
	recoverPendingRestoreJournal,
	releaseSourceHome,
	reserveHomeMove,
	resolveLocalWallTimeWithDst,
	restoreDatabaseWithJournal,
	restoreJournalPath,
	routeChiefRequest,
	runCoordinatorSweep,
	runQuietWakeTick,
	runSyncSavepoint,
	type SourceReleaseReceipt,
	StandingMemoryCache,
	searchScopeMemory,
	selectDueProjectEffects,
	setEventGroupState,
	settleWakeBatch,
	signProjectGrantToken,
	startChiefErrand,
	swapStagedContextEpoch,
	syncMemoryMarkdownMirror,
	toProjectRefusalError,
	transitionOutboxEffect,
	validateOwnerStatusUpdate,
	validateStaffReport,
	writeLivingDocument,
} from "../src/index.ts";
import { forgetHomeMemory, maintainHomeMemory, writeHomeMemory } from "./fixtures/memory-home.ts";

const createdDirs: string[] = [];

function makePrivateTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	chmodSync(dir, 0o700);
	const inner = join(dir, "home");
	mkdirSync(inner, { mode: 0o700 });
	chmodSync(inner, 0o700);
	createdDirs.push(dir);
	return inner;
}

afterEach(() => {
	while (createdDirs.length > 0) {
		const dir = createdDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

function assertDefined<T>(value: T | null | undefined, label: string): T {
	if (value === null || value === undefined) {
		throw new Error(`Expected ${label} to be defined`);
	}
	return value;
}

const TEST_PROJECT_ID = Schema.decodeSync(ProjectId)("proj_01J1ABCDEFGHJKMNPQRSTVWXYZ");

function ownerGrant(overrides: Partial<ProjectGrantClaims> = {}): ProjectGrantClaims {
	return {
		issuer: "hudson:host:primary",
		actorId: "owner_1",
		seat: "owner",
		threadId: "thr_01J1ABCDEFGHJKMNPQRSTVWXYZ",
		projectId: TEST_PROJECT_ID,
		hostId: "host_primary",
		homeEpoch: 1,
		audience: ["owner", "manager", "*"],
		allowedOps: ["*"],
		...overrides,
	};
}

function decisionAnswer(
	grant: ProjectGrantClaims,
	key: Parameters<typeof signProjectGrantToken>[1],
	decisionId: string,
	option: string,
) {
	const terms = { decisionId, option, expectedVersion: 1, constraints: null };
	const submission = Schema.decodeUnknownSync(OwnerSubmissionRef)({
		threadId: grant.threadId,
		entryId: 1,
		submissionDigest: sha256Hex(canonicalJson(terms)),
	});
	const attested = {
		...grant,
		ownerObjective: {
			operation: "decision_answer",
			target: decisionId,
			payloadDigest: sha256Hex(canonicalJson({ scope: grant.projectId, terms })),
			submission,
		},
	};
	return Effect.promise(async () => ({
		grant: attested,
		grantToken: await signProjectGrantToken(attested, key),
		args: { ...terms, owner_submission_ref: submission },
	}));
}
function closeWithReviewedArtifact(
	home: Effect.Success<ReturnType<typeof openProjectHomeScoped>>,
	itemId: string,
	seatId: string,
	thread: string,
	runId: string,
) {
	return Effect.gen(function* () {
		const key = crypto.getRandomValues(new Uint8Array(32)),
			service = yield* makeProjectHomeService(home.connection, { grantVerifyKey: key });
		const owner = ownerGrant();
		const send = (
			op: string,
			args: Record<string, unknown>,
			grant: ProjectGrantClaims = owner,
			requestId: string = Bun.randomUUIDv7(),
		) =>
			Effect.gen(function* () {
				const grantToken = yield* Effect.promise(() => signProjectGrantToken(grant, key));
				const outcome = yield* service.apply({ op, args, grant, grantToken, requestId });
				expect(outcome.status, JSON.stringify(outcome)).toBe("ok");
			});
		const reviewer = `st_review_${itemId}`,
			reviewThread = `thr_review_${itemId}`;
		yield* send("staff_propose", { seatId: reviewer, roleId: "accountant" });
		yield* send("staff_transition", {
			seatId: reviewer,
			expectedVersion: 1,
			toState: "onboarding",
			threadId: reviewThread,
		});
		yield* send("staff_transition", { seatId: reviewer, expectedVersion: 2, toState: "active" });
		const args = {
			workItemId: itemId,
			workRevision: 2,
			evidenceId: `ev_${itemId}`,
			digest: sha256Hex("proof"),
		};
		const workBinding = { itemId, runId, revision: 2 };
		yield* send(
			"work_evidence",
			{
				...args,
				runId,
				locator: "artifact:proof",
				artifactBytes: base64UrlEncode(new TextEncoder().encode("proof")),
			},
			{
				...owner,
				seat: "staff",
				threadId: thread,
				seatId,
				actorId: seatId,
				generation: 1,
				allowedOps: ["work_evidence"],
				workBinding,
			},
		);
		const assignmentId = Bun.randomUUIDv7();
		yield* send("work_review_assign", { ...args, reviewerSeatId: reviewer }, owner, assignmentId);
		yield* send(
			"work_review",
			{ ...args, assignmentId, disposition: "approved", findings: [], caveats: [] },
			{
				...owner,
				seat: "staff",
				threadId: reviewThread,
				actorId: reviewer,
				seatId: reviewer,
				generation: 1,
				allowedOps: ["work_review"],
				workBinding: { ...workBinding, reviewAssignment: assignmentId },
			},
		);
		yield* send("work_close", { workItemId: itemId, expectedVersion: 2 });
	});
}

describe("Project refusal register and protocol parity", () => {
	test("every refusal a project can return tells its reader what to do next", () => {
		expect(PROJECT_REFUSAL_CATALOG.map((e) => e.code)).toEqual([...PROJECT_REFUSAL_CODES]);
		for (const code of PROJECT_REFUSAL_CODES) {
			const receipt = makeProjectRefusal(code);
			expect(receipt.status).toBe("refused");
			expect(receipt.code).toBe(code);
			expect(receipt.behaviour).toBe("show-blocker-and-next-action");
			expect(receipt.docsAnchor).toBe(`project/refusals#${code}`);
			expect(receipt.remedy.length).toBeGreaterThan(5);
			const err = toProjectRefusalError(receipt);
			expect(err._tag).toBe("ProjectRefusalError");
			expect(err.code).toBe(code);
			expect(err.behaviour).toBe("show-blocker-and-next-action");
			expect(err.docsAnchor).toBe(`project/refusals#${code}`);
		}
	});
});

describe("ProjectHome deterministic admission, idempotency, savepoint rollback, and streaming", () => {
	test("enforces signed grant verification, idempotency replay before validation, conflict detection, rollback on refusal, and live observe frames", async () => {
		const dir = makePrivateTempDir("hudson-proj-home-");
		const dbPath = join(dir, "project.sqlite");
		const secret = new TextEncoder().encode("hudson-test-signing-key-32-bytes-ok");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath, {
						grantVerifyKey: secret,
						expectedIssuer: "hudson:host:primary",
					});
					const mode = statSync(dbPath).mode & 0o777;
					expect(mode).toBe(0o600);

					const goodGrant = ownerGrant();
					const validToken = yield* Effect.promise(() => signProjectGrantToken(goodGrant, secret));

					const badTokenRes = yield* home.apply({
						requestId: "req-bad-sig",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Studio" },
						grant: goodGrant,
						grantToken: "eyJhbGciOiJIUzI1NiJ9.eyJmb28iOiJiYXIifQ.invalid",
					});
					expect(badTokenRes.status).toBe("refused");
					if (badTokenRes.status === "refused") {
						expect(badTokenRes.code).toBe("invalid_grant");
					}

					const initRes = yield* home.apply({
						requestId: "req-init-1",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Studio Shop" },
						grant: goodGrant,
						grantToken: validToken,
					});
					expect(initRes.status).toBe("ok");
					if (initRes.status === "ok") {
						expect(initRes.replayed).toBe(false);
						expect(initRes.result.goal).toBe("Deliver Studio Shop");
					}

					const replayRes = yield* home.apply({
						requestId: "req-init-1",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Studio Shop" },
						grant: goodGrant,
						grantToken: validToken,
					});
					expect(replayRes.status).toBe("ok");
					if (replayRes.status === "ok") {
						expect(replayRes.replayed).toBe(true);
						expect(replayRes.opSeq).toBe(1);
					}

					const conflictRes = yield* home.apply({
						requestId: "req-init-1",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Different Name" },
						grant: goodGrant,
						grantToken: validToken,
					});
					expect(conflictRes.status).toBe("refused");
					if (conflictRes.status === "refused") {
						expect(conflictRes.code).toBe("idempotency_conflict");
					}

					const needsOwnerRes = yield* home.apply({
						requestId: "req-propose-1",
						op: "staff_propose",
						args: {
							seatId: "st_acc_1",
							roleId: "accountant",
							needsOwnerApproval: true,
							decisionId: "dec_hire_acc_1",
						},
						grant: goodGrant,
						grantToken: validToken,
					});
					expect(needsOwnerRes.status).toBe("needs_owner");

					const answerRes = yield* home.apply({
						requestId: "req-answer-1",
						op: "decision_answer",
						interactionId: "int_hire_1",
						...(yield* decisionAnswer(goodGrant, secret, "dec_hire_acc_1", "approve")),
					});
					expect(answerRes.status).toBe("ok");

					const closedInteractionReplay = yield* home.apply({
						requestId: "req-answer-2-late",
						op: "decision_answer",
						args: {
							decisionId: "dec_hire_acc_1",
							expectedVersion: 1,
							option: "reject",
						},
						interactionId: "int_hire_1",
						grant: goodGrant,
						grantToken: validToken,
					});
					expect(closedInteractionReplay.status).toBe("ok");
					if (closedInteractionReplay.status === "ok") {
						expect(closedInteractionReplay.replayed).toBe(true);
						expect(closedInteractionReplay.result.answeredOption).toBe("approve");
					}

					const beforeSeq = (yield* home.read({
						view: "staff",
						callerAudience: ["owner"],
					})).headSeq;
					const refusedOp = yield* home.apply({
						requestId: "req-bad-transition",
						op: "staff_transition",
						args: { seatId: "st_acc_1", expectedVersion: 1, toState: "retired" },
						grant: goodGrant,
						grantToken: validToken,
					});
					expect(refusedOp.status).toBe("refused");
					if (refusedOp.status === "refused") {
						expect(refusedOp.code).toBe("invalid_transition");
					}
					const afterSeq = (yield* home.read({
						view: "staff",
						callerAudience: ["owner"],
					})).headSeq;
					expect(afterSeq).toBe(beforeSeq);

					const observed = yield* home
						.observe({ fromSeq: 0, expectedEpoch: 1, callerAudience: ["owner"] })
						.pipe(Stream.take(3), Stream.runCollect);
					expect(observed.length).toBe(3);
					expect(observed[0]?.seq).toBe(1);
					expect(observed[2]?.seq).toBe(3);
				}),
			),
		);
	});
});

describe("AccountHome lifecycle, directory authority, phone shells, backup/restore-journal, and home move", () => {
	test("handles account bootstrap, 30-day delete recovery, DIR_PUT/DIR_ACK, 768B phone shells, VACUUM INTO 0600 backup, interrupted restore-journal recovery, and epoch-fenced home move", async () => {
		const dir = makePrivateTempDir("hudson-acct-move-");
		const accountDb = join(dir, "account.sqlite");
		const sourceDb = join(dir, "source.sqlite");
		const backupDb = join(dir, "backup.sqlite");
		const destDb = join(dir, "dest.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const account = yield* openAccountHomeScoped(accountDb);
					const boot1 = yield* account.bootstrap({
						accountId: "acct_owner1",
						chiefThreadId: "thr_chief1",
						chiefHostId: "host_a",
						ownerName: "Chris",
						timezone: "Europe/London",
					});
					expect(boot1.alreadyBootstrapped).toBe(false);
					const boot2 = yield* account.bootstrap({
						accountId: "acct_owner1",
						chiefThreadId: "thr_chief1",
						chiefHostId: "host_a",
						ownerName: "Chris",
						timezone: "Europe/London",
					});
					expect(boot2.alreadyBootstrapped).toBe(true);

					for (let i = 0; i < 55; i++) {
						const res = yield* account.createProject({
							requestId: `req-proj-${i}`,
							callerId: "owner_1",
							projectId: `proj_${String(i).padStart(4, "0")}`,
							name: `Project ${i} with a very descriptive name ${"x".repeat(40)}`,
							homeHostId: "host_a",
							headline: `Headline ${"y".repeat(300)}`,
						});
						expect(res.status).toBe("ok");
					}

					const batches = yield* account.publishPhoneShellBatches();
					expect(batches.length).toBe(2);
					expect(batches[0]?.shells.length).toBe(MAX_SHELLS_PER_PUBLICATION);
					expect(batches[1]?.shells.length).toBe(5);
					for (const b of batches) {
						for (const shell of b.shells) {
							expect(buildBoundedPhoneShell(shell).bytes).toBeLessThanOrEqual(
								MAX_PHONE_SHELL_BYTES,
							);
						}
					}

					const acked = yield* account.ackDirectoryPut("proj_0000", 1);
					expect(acked).toBe(true);

					expect(
						compareDirectoryAuthority(
							{ homeEpoch: 2, sourceSeq: 1, sourceKind: "shell" },
							{ homeEpoch: 1, sourceSeq: 99, sourceKind: "home" },
						),
					).toBe(1);
					expect(
						compareDirectoryAuthority(
							{ homeEpoch: 1, sourceSeq: 5, sourceKind: "home" },
							{ homeEpoch: 1, sourceSeq: 5, sourceKind: "rich" },
						),
					).toBe(1);

					const del = yield* account.setProjectStatus({
						requestId: "req-del-0",
						callerId: "owner_1",
						callerSeat: "owner",
						projectId: "proj_0000",
						action: "delete",
					});
					expect(del.status).toBe("ok");
					const rec = yield* account.setProjectStatus({
						requestId: "req-rec-0",
						callerId: "owner_1",
						callerSeat: "owner",
						projectId: "proj_0000",
						action: "recover",
					});
					expect(rec.status).toBe("ok");
					if (rec.status === "ok") {
						expect(rec.value.status).toBe("active");
					}

					const errand = yield* startChiefErrand(
						account.connection,
						{
							errandId: "er_1",
							objective: "Compare train fares",
							resultSchema: { type: "object" },
							deadlineAt: 2_000_000_000_000,
							provenance: {
								ownerMessageId: "msg_owner_1",
								originatingChannel: "telegram",
								requestedAt: 1_700_000_000_000,
							},
						},
						1_700_000_000_000,
					);
					expect(errand.state).toBe("open");
					const doneErrand = yield* completeChiefErrand(
						account.connection,
						"er_1",
						{ cheapestMinor: 4200, currency: "GBP" },
						1_700_000_100_000,
					);
					expect(doneErrand.state).toBe("completed");
					expect(doneErrand.completionReceipt?.digest.length).toBe(64);

					const b1 = yield* produceMorningBriefing(account.connection, {
						occurrenceKey: "schedule:morning:1700000000000",
						localDate: "2026-12-02",
						channelId: "telegram",
						ownerName: "Chris",
						projectUpdates: [{ projectName: "Studio Shop", summary: "Books reconciled" }],
						pendingDecisions: [{ title: "Approve spring campaign", recommendation: "approve" }],
						calendarHighlights: ["10:00 Design review"],
						mailTriageHighlights: ["Invoice paid"],
						openLoops: ["Renew domain"],
						errandResults: ["Train fare GBP 42"],
						safeDreamNotes: ["Retired 2 stale notes"],
						nowMs: 1_700_000_200_000,
					});
					expect(b1.replayed).toBe(false);
					const b2 = yield* produceMorningBriefing(account.connection, {
						occurrenceKey: "schedule:morning:1700000000000",
						localDate: "2026-12-02",
						channelId: "telegram",
						ownerName: "Chris",
						projectUpdates: [],
						pendingDecisions: [],
						calendarHighlights: [],
						mailTriageHighlights: [],
						openLoops: [],
						errandResults: [],
						safeDreamNotes: [],
						nowMs: 1_700_000_300_000,
					});
					expect(b2.replayed).toBe(true);
					expect(b2.digest).toBe(b1.digest);
				}),
			),
		);

		let snapshotForMove: HomeMoveSnapshot | undefined;
		let releaseReceiptForMove: SourceReleaseReceipt | undefined;
		const moveKey = new TextEncoder().encode("hudson-test-move-auth-key-32-bytes!");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const src = yield* openProjectHomeScoped(sourceDb);
					yield* src.apply({
						requestId: "req-src-init",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "MoveTest", homeHostId: "host_a" },
						grant: ownerGrant({ hostId: "host_a" }),
					});
					const bk = yield* backupDatabase(src.connection, backupDb);
					expect(bk.mode).toBe(0o600);
					expect(statSync(backupDb).mode & 0o777).toBe(0o600);

					const outboxId = yield* runSyncSavepoint(src.connection, "stage_move_outbox", (tx) =>
						enqueueProjectEffectSync(tx, {
							target: "host_b",
							kind: "deliver",
							requestId: "req-out-1",
							slot: "0",
							payload: { kind: "ping" },
							opSeq: 1,
							nowMs: 1000,
						}),
					);
					expect(outboxId.length).toBeGreaterThan(10);

					const dueEffects = yield* selectDueProjectEffects(src.connection, 2000, 10);
					expect(dueEffects.length).toBe(1);
					expect(dueEffects[0]?.id).toBe(outboxId);

					const plan = yield* explainProjectEffectSelection(src.connection, 2000, 10);
					const planText = plan.map((p) => p.detail).join(" | ");
					expect(planText).toContain("USING INDEX idx_outbox_selection");
					expect(planText).not.toContain("SCAN outbox");

					snapshotForMove = yield* reserveHomeMove(src.connection, {
						migrationId: "mig_1",
						expectedSourceHostId: "host_a",
						expectedSourceEpoch: 1,
						expectedSourceSeq: 1,
						destinationHostId: "host_b",
						moveKey,
						nowMs: 2000,
					});
					const released = yield* releaseSourceHome(src.connection, {
						migrationId: "mig_1",
						expectedEpoch: 1,
						moveKey,
						nowMs: 2100,
					});
					expect(released.releasedEpoch).toBe(2);
					releaseReceiptForMove = released.receipt;
				}),
			),
		);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const destConn = yield* openProjectDatabase(destDb);
					const snapshot = assertDefined(snapshotForMove, "snapshotForMove");
					const releaseReceipt = assertDefined(releaseReceiptForMove, "releaseReceiptForMove");
					const firstOutbox = snapshot.pendingOutbox[0];
					if (
						typeof firstOutbox !== "object" ||
						firstOutbox === null ||
						!("id" in firstOutbox) ||
						typeof firstOutbox.id !== "string"
					) {
						throw new Error("Expected pendingOutbox[0].id");
					}
					const firstEffectId = firstOutbox.id;
					const activated = yield* activateDestinationHome(destConn, snapshot, {
						nowMs: 4000,
						moveKey,
						releaseReceipt,
						recipientReceipts: new Map([
							[firstEffectId, { confirmed: true, receiptJson: '{"ok":true}' }],
						]),
					});
					expect(activated.adoptedEpoch).toBe(2);
					expect(activated.reconciledOutbox).toBe(1);

					const lateObserverErr = yield* activateDestinationHome(destConn, snapshot, {
						nowMs: 4500,
						moveKey,
						releaseReceipt,
					}).pipe(Effect.flip);
					expect("receipt" in lateObserverErr && lateObserverErr.receipt.code).toBe("stale_state");
				}),
			),
		);
		const restoredInterrupted = await Effect.runPromise(
			restoreDatabaseWithJournal(destDb, backupDb, {
				currentHomeHostId: "host_b",
				currentHomeEpoch: 3,
				currentOpSeq: 10,
				extraTombstones: [
					{
						id: "mx_tomb_1",
						scope: "project",
						entryId: "me_gone",
						subjectHash: "abc",
						textHash: "def",
						sourceRef: null,
						forgottenAt: 3000,
					},
				],
				nowMs: 3000,
				interruptBeforeSwap: true,
			}),
		);
		expect(restoredInterrupted.completed).toBe(false);
		expect(restoredInterrupted.mergedOpSeq).toBe(11);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const reopened = yield* openProjectDatabase(destDb);
					const meta = yield* reopened.readQueryOnly((tx) =>
						tx.get<{ readonly op_seq: number; readonly home_epoch: number }>(
							"SELECT op_seq, home_epoch FROM project_meta LIMIT 1",
						),
					);
					expect(meta?.op_seq).toBe(11);
					expect(meta?.home_epoch).toBe(3);
				}),
			),
		);
	});
});

describe("17 Authored roles, Staff FSM, Work/Reports/UJ-11, Decisions, Duties, Spaces, and Projection fragments", () => {
	test("verifies all 17 roles in exact technical -> business -> coordination order, preload lists, repin >16k pointer, and agent_message normalization", () => {
		expect(AUTHORED_ROLE_PROFILES.length).toBe(17);
		expect(AUTHORED_ROLE_IDS).toEqual([
			"backend-engineer",
			"frontend-engineer",
			"full-stack-engineer",
			"designer",
			"reviewer",
			"accountant",
			"social-media-manager",
			"product-manager",
			"marketing-lead",
			"business-operations",
			"support-lead",
			"content-writer",
			"researcher",
			"project-manager",
			"chief-of-staff",
			"e-commerce-manager",
			"website-manager",
		]);
		expect(MANAGER_PRELOAD_TOOLS.length).toBe(6);
		expect(CHIEF_PRELOAD_TOOLS.length).toBe(7);

		const preview = buildHirePreview("accountant", "Studio Shop", "Close books cleanly");
		expect(preview.areas).toContain("monthly close");
		expect(preview.definitionDigest.length).toBe(64);

		const inlineRepin = buildCharterRepinNotice("Short charter", 2, "doc_charter");
		expect(inlineRepin.mode).toBe("inline");
		const pointerRepin = buildCharterRepinNotice(
			"c".repeat(CHARTER_INLINE_MAX_CHARS + 10),
			3,
			"doc_charter",
		);
		expect(pointerRepin.mode).toBe("pointer");
		expect(pointerRepin.notice).toContain("doc_charter");

		const assignDispatch = normalizeAgentMessage({
			recipients: ["st_eng_1"],
			type: "assignment",
			workItemId: "wi_1",
			body: "Ship checkout fix",
		});
		expect(assignDispatch.op).toBe("work_assign");
		const questionDispatch = normalizeAgentMessage({
			recipients: ["st_eng_1"],
			type: "question",
			workItemId: "wi_1",
			body: "Did checkout tests pass?",
		});
		expect(questionDispatch.op).toBe("message_send");
		const msgDispatch = normalizeAgentMessage({
			recipients: ["st_eng_1", "st_des_1"],
			type: "assignment",
			workItemId: "wi_1",
			body: "Coordinate checkout",
		});
		expect(msgDispatch.op).toBe("message_send");

		const readBack = buildPromptReadBack({
			"hudson.base": "base prompt",
			"hudson.role": "role prompt",
			"hudson.memory": "memory block",
		});
		expect(readBack.sections.map((s) => s.name)).toEqual([
			"hudson.base",
			"hudson.role",
			"hudson.memory",
		]);
		expect(
			routeChiefRequest({ ownerText: "Check shop", matchedProjectId: TEST_PROJECT_ID }).route,
		).toBe("project_manager");
		expect(evaluateWeeklyReviewLadder(0)).toBe("keep");
		expect(evaluateWeeklyReviewLadder(1)).toBe("coach");
		expect(evaluateWeeklyReviewLadder(2)).toBe("warn");
		expect(evaluateWeeklyReviewLadder(3)).toBe("replace");
	});

	test("reconciles UJ-11 3 CSVs in integer minor units (2,300p GBP & 300c USD diffs, amount-only ties unresolved) and keyed publishing post idempotency", () => {
		const bankCsv = [
			"id,date,currency,amount_minor,reference",
			"bank-g01,2025-02-03,GBP,9500,INV-108",
			"bank-g02,2025-02-04,GBP,-2500,SPACE-44",
			"bank-g03,2025-02-11,GBP,-600,FEE-11",
			"bank-g04,2025-02-12,GBP,-2500,",
			"bank-g05,2025-02-13,GBP,-1900,ORDER-880",
			"bank-g06,2025-02-14,GBP,1900,REV-ORDER-880",
			"bank-u01,2025-02-03,USD,9500,INV-108",
			"bank-u02,2025-02-06,USD,-1100,TOOLS-72",
			"bank-u03,2025-02-20,USD,-800,BANK-FEE-20",
		].join("\n");
		const ledgerCsv = [
			"id,date,currency,amount_minor,reference",
			"ledger-g01,2025-02-03,GBP,9500,INV-108",
			"ledger-g02,2025-02-04,GBP,-2500,SPACE-44",
			"ledger-g03,2025-02-07,GBP,-400,OFFICE-9",
			"ledger-g04,2025-02-12,GBP,-2500,STUDIO-12",
			"ledger-g05,2025-02-12,GBP,-2500,VENDOR-12",
			"ledger-g06,2025-02-13,GBP,-1900,ORDER-880",
			"ledger-g07,2025-02-14,GBP,1900,REV-ORDER-880",
			"ledger-u01,2025-02-03,USD,9500,INV-108",
			"ledger-u02,2025-02-06,USD,-1100,TOOLS-72",
			"ledger-u03,2025-02-06,USD,-1100,TOOLS-72",
		].join("\n");
		const statementCsv = [
			"currency,opening_minor,closing_minor",
			"GBP,20000,23900",
			"USD,30000,37600",
		].join("\n");

		const reconciled = reconcileThreeCsvs(bankCsv, ledgerCsv, statementCsv);
		const gbp = assertDefined(
			reconciled.find((r) => r.currency === "GBP"),
			"GBP reconciliation",
		);
		const usd = assertDefined(
			reconciled.find((r) => r.currency === "USD"),
			"USD reconciliation",
		);
		expect(gbp.statementMatchesBank).toBe(true);
		expect(gbp.differenceMinor).toBe(2300);
		expect(gbp.unresolvedTies.length).toBe(1);
		expect(gbp.unresolvedTies[0]?.bankRows.map((r) => r.id)).toEqual(["bank-g04"]);
		expect(gbp.unresolvedTies[0]?.ledgerRows.map((r) => r.id)).toEqual([
			"ledger-g04",
			"ledger-g05",
		]);

		expect(usd.statementMatchesBank).toBe(true);
		expect(usd.differenceMinor).toBe(300);
		expect(usd.bankOnly.map((r) => r.id)).toEqual(["bank-u03"]);
		expect(usd.ledgerOnly.map((r) => r.id)).toEqual(["ledger-u03"]);

		const ledger = new KeyedPublishingLedger();
		const staged = ledger.stage(
			"slack:#announcements",
			"2026-12-03T09:00:00Z",
			"Spring launch live!",
		);
		expect(staged.status).toBe("scheduled");
		expect(staged.authorizationCardsIssued).toBe(0);

		let providerCalls = 0;
		const unknownAttempt = ledger.publishWithCallback(staged.idempotencyKey, () => {
			providerCalls += 1;
			return { providerPostId: "post_1", lostResponse: true };
		});
		expect(unknownAttempt.status).toBe("unknown");

		const published = ledger.publishWithCallback(staged.idempotencyKey, () => {
			providerCalls += 1;
			return { providerPostId: "post_1" };
		});
		expect(published.status).toBe("published");
		const duplicateCallback = ledger.publishWithCallback(staged.idempotencyKey, () => {
			providerCalls += 1;
			return { providerPostId: "post_2" };
		});
		expect(duplicateCallback.providerPostId).toBe("post_1");
		expect(providerCalls).toBe(2);
		expect(duplicateCallback.authorizationCardsIssued).toBe(0);

		const reportDowngrade = validateStaffReport({
			claimedStatus: "done",
			body: "## Evidence\nLink\n## Not done\nRemaining migration\n## Not verified\nNone\n## For the manager\nReview",
			evidenceIds: ["ev_1"],
		});
		expect(reportDowngrade.effectiveStatus).toBe("progress");
		expect(reportDowngrade.downgraded).toBe(true);
		expect(quantizeScorecardBand(0)).toBe(0);
		expect(quantizeScorecardBand(100)).toBeCloseTo(
			1.05 ** Math.round(Math.log(100) / Math.log(1.05)),
			10,
		);
		expect(() => validateOwnerStatusUpdate("Good headline", "word ".repeat(121))).toThrow();
	});

	test("runs staff FSM replacement, consultation rounds, working-day duty ladder, Spaces SQL idempotency, and oversized record fragment reassembly", async () => {
		const dir = makePrivateTempDir("hudson-domain-");
		const dbPath = join(dir, "project.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath);
					const g = ownerGrant();
					yield* home.apply({
						requestId: "r-init",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Domain" },
						grant: g,
					});
					yield* home.apply({
						requestId: "r-prop",
						op: "staff_propose",
						args: { seatId: "st_1", roleId: "backend-engineer" },
						grant: g,
					});
					yield* home.apply({
						requestId: "r-onb",
						op: "staff_transition",
						args: { seatId: "st_1", expectedVersion: 1, toState: "onboarding", threadId: "thr_1" },
						grant: g,
					});
					yield* home.apply({
						requestId: "r-act",
						op: "staff_transition",
						args: { seatId: "st_1", expectedVersion: 2, toState: "active" },
						grant: g,
					});
					yield* home.apply({
						requestId: "r-rep",
						op: "staff_transition",
						args: {
							seatId: "st_1",
							expectedVersion: 3,
							toState: "replacing",
							handoverId: "ho_1",
							handoverArtifactRef: "art_ho_1",
						},
						grant: g,
					});
					const reactivated = yield* home.apply({
						requestId: "r-rep-done",
						op: "staff_transition",
						args: {
							seatId: "st_1",
							expectedVersion: 4,
							toState: "active",
							handoverId: "ho_1",
							threadId: "thr_2",
						},
						grant: g,
					});
					expect(reactivated.status).toBe("ok");
					if (reactivated.status === "ok") {
						expect(reactivated.result.generation).toBe(2);
					}

					const areaConflict = yield* home.apply({
						requestId: "r-prop-dup-area",
						op: "staff_propose",
						args: { seatId: "st_2", roleId: "backend-engineer" },
						grant: g,
					});
					expect(areaConflict.status).toBe("refused");
					if (areaConflict.status === "refused") expect(areaConflict.code).toBe("area_conflict");

					yield* home.apply({
						requestId: "r-dec-open",
						op: "decision_open",
						args: {
							decisionId: "dec_1",
							foldKey: "db-choice",
							authority: "manager",
							question: "Select storage format",
							options: ["sqlite", "postgres"],
						},
						grant: g,
					});
					yield* home.apply({
						requestId: "r-cons-open",
						op: "consultation_open",
						args: { decisionId: "dec_1", expectedVersion: 1, participants: ["st_1"] },
						grant: g,
					});
					const pendingClose = yield* home.apply({
						requestId: "r-cons-close-early",
						op: "consultation_close",
						args: { decisionId: "dec_1", expectedVersion: 2 },
						grant: g,
					});
					expect(pendingClose.status).toBe("refused");
					if (pendingClose.status === "refused")
						expect(pendingClose.code).toBe("positions_pending");
					yield* home.apply({
						requestId: "r-cons-post",
						op: "consultation_post",
						args: {
							decisionId: "dec_1",
							round: 1,
							seatId: "st_1",
							position: "sqlite",
							rationale: "Single-file durability",
						},
						grant: g,
					});
					const closedRound = yield* home.apply({
						requestId: "r-cons-close",
						op: "consultation_close",
						args: { decisionId: "dec_1", expectedVersion: 2 },
						grant: g,
					});
					expect(closedRound.status).toBe("ok");

					yield* home.apply({
						requestId: "r-duty-reg",
						op: "duty_register",
						args: {
							dutyId: "duty_close",
							seatId: "st_1",
							what: "Monthly close",
							timezone: "UTC",
							workingDaysAfterPeriod: 5,
							evidenceKind: "artifact",
							evidencePrefix: "Management report",
						},
						grant: g,
					});
					const periodEnd = Date.UTC(2026, 4, 1, 8, 0, 0);
					const dutyOpen = yield* home.apply({
						requestId: "r-duty-open",
						op: "duty_open_run",
						args: {
							runId: "dr_1",
							dutyId: "duty_close",
							periodId: "2026-04",
							periodEndMs: periodEnd,
						},
						grant: g,
					});
					expect(dutyOpen.status).toBe("ok");
					yield* home.apply({
						requestId: "r-duty-adv-1",
						op: "duty_advance",
						args: { runId: "dr_1" },
						grant: g,
					});
					yield* home.apply({
						requestId: "r-duty-adv-2",
						op: "duty_advance",
						args: { runId: "dr_1" },
						grant: g,
					});
					const rung3 = yield* home.apply({
						requestId: "r-duty-adv-3",
						op: "duty_advance",
						args: { runId: "dr_1" },
						grant: g,
					});
					expect(rung3.status).toBe("ok");
					if (rung3.status === "ok") {
						expect(rung3.result.action).toBe("wake_manager_rung_3");
					}

					const sp1 = yield* executeKeyedSpaceWrite(home.connection, {
						spaceId: "spc_1",
						requestKey: "space-req-1",
						sql: "CREATE TABLE IF NOT EXISTS spc_items (id TEXT PRIMARY KEY, qty INTEGER) STRICT; INSERT INTO spc_items(id, qty) VALUES('sku-1', 5);",
						nowMs: 1000,
					});
					expect(sp1.replayed).toBe(false);
					const spReplay = yield* executeKeyedSpaceWrite(home.connection, {
						spaceId: "spc_1",
						requestKey: "space-req-1",
						sql: "CREATE TABLE IF NOT EXISTS spc_items (id TEXT PRIMARY KEY, qty INTEGER) STRICT; INSERT INTO spc_items(id, qty) VALUES('sku-1', 5);",
						nowMs: 1001,
					});
					expect(spReplay.replayed).toBe(true);

					const outKey = outboxKey("host_x", "deliver", "req-u1", "slot-0");
					yield* runSyncSavepoint(home.connection, "outbox_unk", (tx) =>
						enqueueProjectEffectSync(tx, {
							target: "host_x",
							kind: "deliver",
							requestId: "req-u1",
							slot: "slot-0",
							payload: { hello: "world" },
							opSeq: 99,
							nowMs: 1000,
						}),
					);
					yield* transitionOutboxEffect(home.connection, outKey, 1, "unknown", {
						nowMs: 1050,
						incrementAttempts: true,
					});
					const reconciledState = yield* reconcileUnknownEffect(
						home.connection,
						outKey,
						{ kind: "confirmed", receiptJson: '{"delivered":true}' },
						1100,
					);
					expect(reconciledState).toBe("confirmed");
				}),
			),
		);

		const bigRecord = { id: "rec_big", audience: ["*"], payload: { body: "A".repeat(1200) } };
		const hiddenRecord = { id: "rec_secret", audience: ["owner"], payload: { body: "secret" } };
		const frags: {
			readonly recordId: string;
			readonly fragmentIndex: number;
			readonly totalFragments: number;
			readonly chunk: string;
			readonly fragmentDigest: string;
		}[] = [];
		let cursor: PageCursorBinding | undefined;
		for (let i = 0; i < 20; i++) {
			const page = projectAudienceBoundedPage({
				records: [hiddenRecord, bigRecord],
				callerAudience: ["staff"],
				binding: { projectId: TEST_PROJECT_ID, view: "board", asOfSeq: 5 },
				...(cursor !== undefined ? { cursor } : {}),
				maxBytes: 600,
			});
			expect(page.totalVisible).toBe(1);
			if (page.fragment) frags.push(page.fragment);
			cursor = page.nextCursor ?? undefined;
			if (!cursor) break;
		}
		expect(frags.length).toBeGreaterThan(1);
		const reassembled = reassembleRecordFragments(frags);
		expect(reassembled.verified).toBe(true);
		expect((reassembled.payload as { readonly body: string }).body.length).toBe(1200);
	});
});

describe("All 8 Design 15 Plans (059-066)", () => {
	test("verifies plans 059, 060, 061, 062, 063, 064, 065, and 066 end-to-end", async () => {
		const dir = makePrivateTempDir("hudson-plans-");
		const dbPath = join(dir, "project.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath);
					const g = ownerGrant();
					yield* home.apply({
						requestId: "p-init",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Plans Suite" },
						grant: g,
					});

					const cutover = yield* persistReceiptCutover(home.connection, {
						homeId: TEST_PROJECT_ID,
						cutoverSeq: 1,
						producerGenerations: { manager: 1 },
						nowMs: 1000,
					});
					expect(cutover.cutoverSeq).toBe(1);
					yield* runSyncSavepoint(home.connection, "legacy_rcpt", (tx) => {
						tx.run(
							`INSERT INTO receipts(idempotency_key, request_id, caller_digest, call_digest, op, status, response_json, op_seq, interaction_id, interaction_closed, created_at)
							 VALUES('legacy:k1', 'req-old', 'cd', 'calld', 'work_create', 'ok', '{"ok":true}', 1, NULL, 0, 500)`,
						);
					});
					const copied = yield* reconcileCutoverReceipt(home.connection, {
						legacyKey: "legacy:k1",
						canonicalKey: "canonical:k1",
						callerDigest: "cd",
						callDigest: "calld",
						nowMs: 1200,
					});
					expect(copied.status).toBe("copied_from_legacy");

					const launchCoord = new ManagedLaunchCoordinator();
					const launchReq = {
						causeKey: "cause-1",
						actorId: "mgr_1",
						targetHostId: "host_a",
						projectId: TEST_PROJECT_ID,
						workspacePath: "/repo/app",
						accessMode: "workspace" as const,
						harness: "native" as const,
						model: "gpt-5",
					};
					const r1 = launchCoord.prepareAndReserve(launchReq, {
						installedHarnesses: ["native", "codex"],
						availableModels: ["gpt-5"],
						subscriptionActive: true,
					});
					const r2 = launchCoord.prepareAndReserve(launchReq, {
						installedHarnesses: ["native", "codex"],
						availableModels: ["gpt-5"],
						subscriptionActive: true,
					});
					expect(r1.ready).toBe(true);
					expect(r2.replayed).toBe(true);
					expect(r2.threadId).toBe(r1.threadId);

					const cross = readCrossProjectContext({
						callerAudience: ["manager"],
						callerSealed: false,
						hostCapabilities: [PROJECT_CONTEXT_CAPABILITY],
						items: [
							{ id: "i1", sourceProjectId: "p2", audience: ["owner"], snippet: "private" },
							{ id: "i2", sourceProjectId: "p2", audience: ["manager"], snippet: "visible" },
						],
						limit: 10,
					});
					expect(cross.totalVisible).toBe(1);
					expect(cross.items[0]?.id).toBe("i2");

					const adopted = yield* adoptOrDetachThread(home.connection, {
						threadId: "thr_standalone_1",
						action: "adopt",
						targetProjectId: TEST_PROJECT_ID,
						expectedProjectId: null,
						expectedBindingRevision: 0,
						expectedPlacementEpoch: 1,
						nowMs: 2000,
					});
					expect(adopted.kind).toBe("adopted");
					const detached = yield* adoptOrDetachThread(home.connection, {
						threadId: "thr_standalone_1",
						action: "detach",
						expectedProjectId: TEST_PROJECT_ID,
						expectedBindingRevision: 1,
						expectedPlacementEpoch: 1,
						nowMs: 2100,
					});
					expect(detached.tombstoned).toBe(true);
					expect(intersectPrefixAudiences([["manager", "staff"], ["owner_private"]])).toEqual([
						"owner",
					]);
					const pubArt = publishOwnerArtifact({
						ownerId: "owner_1",
						targetAudience: ["manager"],
						selectedContent: "Approved summary",
						sourceProvenanceIds: ["entry_1"],
						nowMs: 2200,
					});
					expect(pubArt.digest.length).toBe(64);

					const quietSweep = yield* runCoordinatorSweep(home.connection, [], 3000);
					expect(quietSweep.wakesTriggered).toBe(0);
					expect(quietSweep.ownerNoticesTriggered).toBe(0);
					const activeSweep = yield* runCoordinatorSweep(
						home.connection,
						[
							{
								threadId: "thr_a",
								bindingId: "b_a",
								kind: "adopted",
								runId: "run_a",
								sourceRevision: 1,
								state: "running",
								hostReachable: true,
								silentForMs: 50 * 60_000,
								repoId: "repo_1",
								workspaceMode: "independent",
								changedPaths: ["src/checkout.ts"],
							},
							{
								threadId: "thr_b",
								bindingId: "b_b",
								kind: "spawned",
								runId: "run_b",
								sourceRevision: 1,
								state: "settled",
								hostReachable: true,
								silentForMs: 0,
								settledForMs: 12 * 60_000,
								workItemOpen: true,
								hasProof: false,
								repoId: "repo_1",
								workspaceMode: "independent",
								renamedPaths: [{ from: "src/old.ts", to: "./src/checkout.ts" }],
							},
						],
						4000,
					);
					expect(activeSweep.incidents.some((i) => i.reason === "running_silent_probe")).toBe(true);
					expect(activeSweep.incidents.some((i) => i.reason === "settled_missing_proof")).toBe(
						true,
					);
					expect(activeSweep.incidents.some((i) => i.reason === "workspace_overlap")).toBe(true);

					expect(AD10_ROLE_TOKEN_BUDGETS.staff).toEqual({
						target: 35_000,
						soft: 115_000,
						hard: 180_000,
						tail: 15_000,
					});
					expect(AD10_ROLE_TOKEN_BUDGETS.reader).toEqual({
						target: 35_000,
						soft: 150_000,
						hard: 200_000,
						tail: 15_000,
					});
					expect(AD10_ROLE_TOKEN_BUDGETS.manager).toEqual({
						target: 20_000,
						soft: 60_000,
						hard: 100_000,
						tail: 8_000,
					});
					expect(AD10_ROLE_TOKEN_BUDGETS.chief).toEqual({
						target: 15_000,
						soft: 45_000,
						hard: 80_000,
						tail: 6_000,
					});
					expect(AD10_ROLE_TOKEN_BUDGETS.errand).toEqual({
						target: 10_000,
						soft: 30_000,
						hard: 60_000,
						tail: 4_000,
					});

					expect(
						evaluateWarmContextRefresh({
							role: "manager",
							explicitRequested: true,
							successfulCompactionsInEpoch: 0,
							quietBoundaryEligible: false,
							liveSizeTokens: 5_000,
							baselineSizeTokens: 10_000,
							coldSizeTokens: null,
							cacheExpired: false,
							deferredByActiveWork: false,
						}).reason,
					).toBe("explicit_refresh");
					expect(
						evaluateWarmContextRefresh({
							role: "manager",
							explicitRequested: false,
							successfulCompactionsInEpoch: 4,
							quietBoundaryEligible: false,
							liveSizeTokens: 5_000,
							baselineSizeTokens: 10_000,
							coldSizeTokens: null,
							cacheExpired: false,
							deferredByActiveWork: false,
						}).reason,
					).toBe("four_compactions");
					expect(
						evaluateWarmContextRefresh({
							role: "chief",
							explicitRequested: false,
							successfulCompactionsInEpoch: 0,
							quietBoundaryEligible: true,
							liveSizeTokens: 25_000,
							baselineSizeTokens: 10_000,
							coldSizeTokens: null,
							cacheExpired: false,
							deferredByActiveWork: false,
						}).reason,
					).toBe("quiet_boundary_double_baseline");

					const dstGap = resolveLocalWallTimeWithDst(2026, 3, 8, 2, 30, "America/New_York");
					expect(dstGap.dstCase).toBe("gap_shifted");
					const dstOverlap = resolveLocalWallTimeWithDst(2026, 11, 1, 1, 30, "America/New_York");
					expect(dstOverlap.dstCase).toBe("overlap_first");

					const prevEpoch = {
						epoch: 1,
						prefixDigest: "old",
						successfulCompactions: 4,
						pendingRefreshRequest: false,
					};
					const failedSwap = swapStagedContextEpoch(prevEpoch, {
						prefixBytes: new Uint8Array(),
						stageSucceeded: false,
					});
					expect(failedSwap.epoch).toBe(1);
					expect(failedSwap.pendingRefreshRequest).toBe(true);
					const goodSwap = swapStagedContextEpoch(failedSwap, {
						prefixBytes: new Uint8Array([1, 2, 3]),
						stageSucceeded: true,
					});
					expect(goodSwap.epoch).toBe(2);
					expect(goodSwap.successfulCompactions).toBe(0);

					expect(
						freezeReportAttachments(
							Array.from({ length: 8 }, (_, idx) => ({
								id: `att_${idx}`,
								kind: "immutable_artifact" as const,
								urlOrLocator: `blob://${idx}`,
								caption: `Proof ${idx}`,
								accessibleText: `Alt ${idx}`,
							})),
						).length,
					).toBe(6);
					expect(
						computeProtectedArtifactGcCandidates({
							allDigests: ["d1", "d2", "d3", "d4", "d5"],
							activeImportDigests: new Set(["d1"]),
							retainedVersionDigests: new Set(["d2"]),
							reportPinnedDigests: new Set(["d3"]),
							backupRestorePinnedDigests: new Set(["d4"]),
						}),
					).toEqual(["d5"]);

					yield* home.apply({
						requestId: "r-wi-seat-prop",
						op: "staff_propose",
						args: { seatId: "st_fe_1", roleId: "frontend-engineer" },
						grant: g,
					});
					yield* home.apply({
						requestId: "r-wi-seat-onb",
						op: "staff_transition",
						args: {
							seatId: "st_fe_1",
							expectedVersion: 1,
							toState: "onboarding",
							threadId: "thr_fe",
						},
						grant: g,
					});
					yield* home.apply({
						requestId: "r-wi-seat-act",
						op: "staff_transition",
						args: { seatId: "st_fe_1", expectedVersion: 2, toState: "active" },
						grant: g,
					});
					yield* home.apply({
						requestId: "r-wi-create",
						op: "work_create",
						args: { workItemId: "wi_proof_1", title: "Landing", brief: "Ship hero" },
						grant: g,
					});
					const acceptEarly = yield* home.apply({
						requestId: "r-wi-accept-early",
						op: "work_owner_accept",
						args: { workItemId: "wi_proof_1", shownRevision: 1, expectedVersion: 1 },
						grant: g,
					});
					expect(acceptEarly.status).toBe("refused");
					if (acceptEarly.status === "refused") expect(acceptEarly.code).toBe("work_not_delivered");
					yield* home.apply({
						requestId: "r-wi-assign",
						op: "work_assign",
						args: {
							workItemId: "wi_proof_1",
							expectedVersion: 1,
							seatId: "st_fe_1",
							runId: "run_fe_1",
						},
						grant: g,
					});
					yield* closeWithReviewedArtifact(home, "wi_proof_1", "st_fe_1", "thr_fe", "run_fe_1");
					const acceptedWork = yield* home.apply({
						requestId: "r-wi-accept",
						op: "work_owner_accept",
						args: { workItemId: "wi_proof_1", shownRevision: 2, expectedVersion: 3 },
						grant: g,
					});
					expect(acceptedWork.status).toBe("ok");

					const bigUtf8 = new TextEncoder().encode("€".repeat(30_000));
					const docWrite = yield* writeLivingDocument(home.connection, {
						documentId: "doc_spec",
						title: "Spec",
						mediaType: "text/markdown",
						source: "owner",
						audience: ["*"],
						expectedVersion: 0,
						content: bigUtf8,
						changelog: "initial",
						requestId: "req-doc-1",
						nowMs: 5000,
					});
					expect(docWrite.version).toBe(1);
					const docPage1 = yield* readLivingDocumentTextPage(home.connection, {
						documentId: "doc_spec",
						expectedVersion: 1,
						byteOffset: 0,
						maxBytes: LIVING_DOC_PAGE_MAX_BYTES,
					});
					expect(docPage1.nextByteOffset).not.toBeNull();
					expect(docPage1.text.includes("\uFFFD")).toBe(false);

					expect(
						evaluateEventSpawnRule({
							rule: {
								ruleId: "rl_1",
								revision: 1,
								kind: "spawn_thread",
								minSeverity: 4,
								cooldownMs: 60_000,
								maxActive: 2,
							},
							groupId: "eg_1",
							previousSeverity: 2,
							newSeverity: 4,
							activeCountForRule: 0,
							lastSpawnAtForFingerprint: null,
							nowMs: 10_000,
						}).action,
					).toBe("spawn");
					expect(
						evaluateSorSync({
							mode: "mirror",
							direction: "outbound",
							isPrivateDerived: true,
							explicitOwnerExport: false,
							baseLocalVersion: 1,
							currentLocalVersion: 1,
							localContent: {},
							remoteContent: {},
						}).action,
					).toBe("export_blocked_private");
					expect(
						evaluateSorSync({
							mode: "external_authoritative",
							direction: "inbound",
							lastOriginNonce: "n1",
							incomingOriginNonce: "n1",
							baseLocalVersion: 1,
							currentLocalVersion: 1,
							localContent: {},
							remoteContent: {},
						}).action,
					).toBe("echo_suppressed");

					const room = buildUnifiedProjectRoom({
						projectId: TEST_PROJECT_ID,
						name: "Lightweight Room",
						formalSeats: [],
						affiliatedWorkers: [
							{ id: "thr_w1", kind: "adopted", state: "running", hostAvailable: true },
						],
						openAttention: [
							{ id: "att_1", sourceKey: "dec:1", kind: "decision" },
							{ id: "att_2", sourceKey: "dec:1", kind: "decision" },
							{ id: "att_3", sourceKey: "q:mgr", kind: "question", managerResolvable: true },
						],
					});
					expect(room.zeroStaff).toBe(true);
					expect(room.goal).toBe("Deliver Lightweight Room");
					expect(room.foldedAttention.length).toBe(1);
					expect(room.foldedAttention[0]?.count).toBe(2);
					expect(room.nextFocusTarget).toBe("next_question");
				}),
			),
		);
	});
});

describe("AD-29 4-Layer Durable Memory, FTS5 search, Dreaming, Hard-Forget, Mirror, and Cache Invalidation", () => {
	test("enforces taxonomy aliases, salience gates, FTS5 SQL privacy isolation, utility rerank fallback, dreaming retirement cap, hard-forget exclusion & instant cache invalidation, and private Markdown mirror", async () => {
		const dir = makePrivateTempDir("hudson-mem-");
		const dbPath = join(dir, "project.sqlite");
		const mirrorDir = join(dir, "mirror");

		expect(canonicalizeMemoryCategory("personal")).toEqual({
			canonical: "profile",
			legacyAlias: "personal",
			impliedTags: [],
			impliedPrivate: true,
		});
		expect(canonicalizeMemoryCategory("informing").canonical).toBe("preference");
		expect(canonicalizeMemoryCategory("informing").impliedTags).toContain("informing");
		expect(Object.keys(LEGACY_MEMORY_CATEGORY_ALIASES).length).toBe(16);

		expect(
			evaluateSalienceGate({
				explicitIntent: "remember",
				durabilityScore: 0.3,
				contradictionScore: 0,
				repoDerivableScore: 0.9,
			}).admit,
		).toBe(true);
		expect(
			evaluateSalienceGate({
				explicitIntent: "none",
				durabilityScore: 0.8,
				contradictionScore: 0,
				repoDerivableScore: 0.7,
			}).admit,
		).toBe(false);
		expect(maxDreamRetirements(10)).toBe(3);
		expect(maxDreamRetirements(2)).toBe(2);
		expect(computeOverfetchLimit(10, 20)).toBe(110);

		const promoted = detectCrossProjectPreferences([
			{ projectId: "p1", subject: "Concise replies", text: "Keep replies brief", confidence: 0.85 },
			{ projectId: "p2", subject: "Concise replies", text: "Keep replies brief", confidence: 0.75 },
		]);
		expect(promoted.length).toBe(1);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath);
					yield* home.apply({
						op: "project_init",
						requestId: Bun.randomUUIDv7(),
						args: { projectId: TEST_PROJECT_ID, name: "Memory" },
						grant: ownerGrant(),
					});
					const conn = home.connection;
					const cache = new StandingMemoryCache();

					const savedNormal = yield* writeHomeMemory(conn, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "operations",
						subject: "Deploy cadence",
						text: "Always deploy releases on Tuesday mornings with [[release-checklist]].",
						tags: ["release"],
						seat: "owner",
						authority: "owner",
						sourceThreadId: "thr_1",
						nowMs: 1_000,
					});
					expect(savedNormal.entry.category).toBe("knowledge");

					const savedPrivate = yield* writeHomeMemory(conn, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "personal",
						subject: "Medical appointment",
						text: "Dentist appointment on Friday afternoon.",
						seat: "owner",
						authority: "owner",
						nowMs: 2_000,
					});
					expect(savedPrivate.entry.privacy).toBe("owner_private");

					const staffSearch = yield* searchScopeMemory(conn, {
						scope: TEST_PROJECT_ID,
						query: "Dentist",
						seat: "staff",
						requestId: "srch-staff-1",
						nowMs: 3_000,
					});
					expect(staffSearch.totalMatched).toBe(0);

					const ownerSearch = yield* searchScopeMemory(conn, {
						scope: TEST_PROJECT_ID,
						query: "Dentist",
						seat: "owner",
						requestId: "srch-owner-1",
						nowMs: 3_100,
					});
					expect(ownerSearch.totalMatched).toBe(1);

					for (let i = 0; i < 6; i++) {
						yield* writeHomeMemory(conn, {
							scope: TEST_PROJECT_ID,
							action: "save",
							category: "lesson",
							subject: `Deploy note ${i}`,
							text: `Release lesson number ${i} about deploy stability.`,
							seat: "manager",
							authority: "manager",
							nowMs: 4_000 + i,
						});
					}
					const rerankFallback = yield* searchScopeMemory(conn, {
						scope: TEST_PROJECT_ID,
						query: "deploy",
						seat: "owner",
						requestId: "srch-rerank-1",
						nowMs: 5_000,
						utilityDecide: () => Effect.fail({ _tag: "UtilityUnavailable", message: "offline" }),
					});
					expect(rerankFallback.hits.length).toBeGreaterThan(5);
					expect(rerankFallback.fallbackUsed).toBe(true);

					const citation = {
						scope: TEST_PROJECT_ID,
						action: "cite" as const,
						entryId: savedNormal.entry.id,
						sourceThreadId: "thr_1",
						runId: "run_1",
						nowMs: 6000,
					};
					const refused = yield* writeHomeMemory(conn, {
						...citation,
						seat: "manager",
					}).pipe(Effect.flip);
					expect("receipt" in refused && refused.receipt.code).toBe("not_found");
					yield* writeHomeMemory(conn, { ...citation, seat: "owner" });
					const explained = yield* explainMemoryEntry(
						conn,
						TEST_PROJECT_ID,
						savedNormal.entry.id,
						"owner",
					);
					expect(explained.postCutoverCiteCount).toBe(1);

					const cacheKey = {
						scope: TEST_PROJECT_ID,
						audience: "owner",
						identity: "owner_1",
						includePrivate: true,
						maxBytes: 4096,
					};
					const miss = yield* cache.getOrRender(conn, cacheKey, 7_000);
					expect(miss.hit).toBe(false);
					expect(miss.rendering.text).toContain("Dentist appointment");
					const hit = yield* cache.getOrRender(conn, cacheKey, 7_100);
					expect(hit.hit).toBe(true);

					const forgotten = yield* forgetHomeMemory(conn, {
						scope: TEST_PROJECT_ID,
						entryId: savedPrivate.entry.id,
						nowMs: 8_000,
						cache,
					});
					expect(forgotten.disposition).toBe("forgotten");

					const afterForget = yield* cache.getOrRender(conn, cacheKey, 8_100);
					expect(afterForget.hit).toBe(false);
					expect(afterForget.rendering.text).not.toContain("Dentist appointment");

					const undoRes = yield* maintainHomeMemory(conn, TEST_PROJECT_ID, { action: "undo" });
					expect(
						Schema.decodeUnknownSync(Schema.Array(Schema.Int))(undoRes.skippedForgottenSeqs).length,
					).toBeGreaterThan(0);

					for (let i = 0; i < 6; i++) {
						yield* writeHomeMemory(conn, {
							scope: TEST_PROJECT_ID,
							action: "save",
							category: "lesson",
							subject: `Aging candidate ${i}`,
							text: `Old operational lesson ${i}.`,
							seat: "manager",
							authority: "manager",
							nowMs: 8_250 + i,
						});
					}

					const reingestErr = yield* writeHomeMemory(conn, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "personal",
						subject: "Medical appointment",
						text: "Dentist appointment on Friday afternoon.",
						seat: "owner",
						authority: "owner",
						nowMs: 8_300,
					}).pipe(Effect.flip);
					expect("receipt" in reingestErr && reingestErr.receipt.code).toBe("forgotten_source");

					const dream = yield* maintainHomeMemory(conn, TEST_PROJECT_ID, {
						action: "age",
						passId: "dream_1",
						staleUncitedDays: 0,
						staleUnchangedDays: 0,
					});
					expect(
						Schema.decodeUnknownSync(Schema.Array(Schema.String))(dream.retiredIds).length,
					).toBeGreaterThan(0);
					expect(
						Schema.decodeUnknownSync(Schema.Array(Schema.String))(dream.retiredIds).length,
					).toBeLessThanOrEqual(Number(dream.cap));

					const wn = yield* maintainHomeMemory(conn, TEST_PROJECT_ID, {
						action: "working_notes",
						bindingId: "bind_1",
						content: "Scratchpad notes",
					});
					expect(wn.replayed).toBe(false);

					const m1 = yield* syncMemoryMarkdownMirror(conn, {
						mirrorRoot: mirrorDir,
						scope: TEST_PROJECT_ID,
						relPath: "core/index.md",
						nowMs: 10_000,
					});
					expect(m1.status).toBe("written");
					expect(statSync(join(mirrorDir, "core/index.md")).mode & 0o777).toBe(0o600);
					writeFileSync(join(mirrorDir, "core/index.md"), "# Human Edited Content\n");
					const m2 = yield* syncMemoryMarkdownMirror(conn, {
						mirrorRoot: mirrorDir,
						scope: TEST_PROJECT_ID,
						relPath: "core/index.md",
						nowMs: 10_500,
					});
					expect(m2.status).toBe("human_edit_detected");
					expect(readFileSync(join(mirrorDir, "core/index.md"), "utf8")).toContain("Human Edited");
					expect(() => assertContainedMirrorPath(mirrorDir, "../escape.md")).toThrow();

					yield* maintainHomeMemory(conn, TEST_PROJECT_ID, { action: "revoke_scope" });
					const revokedErr = yield* cache.getOrRender(conn, cacheKey, 11_100).pipe(Effect.flip);
					expect("receipt" in revokedErr && revokedErr.receipt.code).toBe("scope_unavailable");
					const revokedListErr = yield* executeUnifiedMemoryRead(conn, {
						scope: TEST_PROJECT_ID,
						mode: "list",
						seat: "owner",
						requestId: "u-list",
						nowMs: 11_200,
					}).pipe(Effect.flip);
					expect("receipt" in revokedListErr && revokedListErr.receipt.code).toBe(
						"scope_unavailable",
					);
				}),
			),
		);
	});
});

describe("AD-31 Wake Engine: dedup, folding, storm admission, bounded batch, and quiet soak", () => {
	test("deduplicates (source_id, external_id), triggers 50/min storm folding, bounds batch to 40 items with all event IDs retrievable, and has zero quiet-soak accumulation", async () => {
		const dir = makePrivateTempDir("hudson-wake-");
		const dbPath = join(dir, "project.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const conn = yield* openProjectDatabase(dbPath);
					const baseTs = Date.UTC(2026, 11, 2, 0, 0, 0);

					const events = Array.from({ length: 120 }, (_, i) => ({
						eventId: `ev_${String(i).padStart(6, "0")}`,
						targetId: TEST_PROJECT_ID,
						sourceId: "src_github",
						externalId: `ext_${i}`,
						fingerprint: `fp_${i}`,
						severity: (i === 0 ? 5 : 3) as 1 | 2 | 3 | 4 | 5,
						subject: `CI alert ${i}`,
						excerpt: `Details for alert ${i}`,
						payload: { i },
						receivedAt: baseTs + i * 100,
					}));
					const firstIngest = yield* ingestPlacedEvents(conn, events);
					expect(firstIngest.length).toBe(120);
					expect(firstIngest.some((r) => r.stormActive)).toBe(true);

					const firstEvent = assertDefined(events[0], "events[0]");
					const dupIngest = yield* ingestPlacedEvents(conn, [firstEvent]);
					expect(dupIngest[0]?.deduplicated).toBe(true);

					let totalDrainedEvents = 0;
					let batchesClaimed = 0;
					let claimTs = baseTs + 60_000;
					while (true) {
						const claimed = yield* claimWakeBatch(conn, {
							targetId: TEST_PROJECT_ID,
							wakeClass: "routine",
							nowMs: claimTs,
						});
						if (claimed === null) break;
						expect(claimed.itemCount).toBeLessThanOrEqual(MAX_WAKE_BATCH_ITEMS);
						expect(claimed.renderText).toContain("<hudson_wake ");
						expect(claimed.renderText).toContain("</hudson_wake>");
						totalDrainedEvents += claimed.eventCount;
						batchesClaimed += 1;
						yield* settleWakeBatch(conn, claimed.batchId, "done", claimTs + 1_000);
						claimTs += 2_000;
					}
					expect(batchesClaimed).toBeGreaterThanOrEqual(2);
					expect(totalDrainedEvents).toBe(120);

					const ev0 = yield* getIngestedEventById(conn, "ev_000000");
					const evLast = yield* getIngestedEventById(conn, "ev_000119");
					expect(ev0?.eventId).toBe("ev_000000");
					expect(evLast?.eventId).toBe("ev_000119");

					for (let hour = 1; hour <= 12; hour++) {
						const tick = yield* runQuietWakeTick(conn, TEST_PROJECT_ID, claimTs + hour * 3_600_000);
						expect(tick.claimed).toBeNull();
						expect(tick.accumulation).toEqual({
							openBatches: 0,
							heldRows: 0,
							pendingLedgerRows: 0,
						});
					}
					const finalAcc = yield* inspectWakeAccumulation(conn, TEST_PROJECT_ID);
					expect(finalAcc).toEqual({ openBatches: 0, heldRows: 0, pendingLedgerRows: 0 });
				}),
			),
		);
	});
});

describe("fast-check invariants", () => {
	test("phone shells never exceed 768 bytes and partition <= 50 shells per batch", () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 1, maxLength: 300 }),
				fc.string({ minLength: 0, maxLength: 600 }),
				fc.integer({ min: 0, max: 500 }),
				(name, headline, attentionCount) => {
					const built = buildBoundedPhoneShell({
						id: TEST_PROJECT_ID,
						name,
						status: "active",
						homeHostId: "host_1",
						homeEpoch: 1,
						sourceSeq: 42,
						shellRevision: 3,
						attentionCount,
						headline,
					});
					expect(built.bytes).toBeLessThanOrEqual(MAX_PHONE_SHELL_BYTES);
					const batches = partitionPhoneShellPublication([built.shell]);
					expect(batches.length).toBe(1);
					const firstBatch = assertDefined(batches[0], "batches[0]");
					expect(firstBatch.shells.length).toBeLessThanOrEqual(MAX_SHELLS_PER_PUBLICATION);
				},
			),
			{ numRuns: 50 },
		);
	});

	test("prefix audience intersection never widens past owner_private/sealed/unknown", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.array(fc.constantFrom("owner", "manager", "staff", "chief", "*"), {
						minLength: 1,
						maxLength: 3,
					}),
					{ minLength: 1, maxLength: 5 },
				),
				fc.constantFrom("owner_private", "sealed", "unknown"),
				(publicLayers, restrictedMarker) => {
					const result = intersectPrefixAudiences([...publicLayers, [restrictedMarker]]);
					expect(result).toEqual(["owner"]);
				},
			),
			{ numRuns: 50 },
		);
	});

	test("working-day deadline always lands on Mon-Fri for positive workingDaysAfterPeriod", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: Date.UTC(2025, 0, 1), max: Date.UTC(2028, 0, 1) }),
				fc.integer({ min: 1, max: 15 }),
				(startMs, workingDays) => {
					const deadline = computeWorkingDayDeadline(startMs, workingDays, "UTC");
					const day = new Date(deadline).getUTCDay();
					expect(day).toBeGreaterThanOrEqual(1);
					expect(day).toBeLessThanOrEqual(5);
					expect(deadline).toBeGreaterThan(startMs);
				},
			),
			{ numRuns: 50 },
		);
	});
});

describe("Loop-1 adversarial regressions (P0-1..9, P1-1..15, P2)", () => {
	test("P0-1, P1-1, P1-2: fail-closed ES256 grant verification, strict claims/allowedOps, and authorized closed-interaction replay", async () => {
		const dir = makePrivateTempDir("hudson-adv-p01-");
		const dbPath = join(dir, "project.sqlite");
		const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		]);
		const wrongKeyPair = await crypto.subtle.generateKey(
			{ name: "ECDSA", namedCurve: "P-256" },
			true,
			["sign", "verify"],
		);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath, {
						grantVerifyKey: keyPair.publicKey,
						grantAlgorithms: ["ES256"],
						expectedIssuer: "hudson:host:primary",
					});

					const goodGrant = ownerGrant();
					const unsignedRes = yield* home.apply({
						requestId: "req-unsigned",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Studio" },
						grant: goodGrant,
					});
					expect(unsignedRes.status).toBe("refused");
					if (unsignedRes.status === "refused") {
						expect(unsignedRes.code).toBe("invalid_grant");
					}

					const wrongSigToken = yield* Effect.promise(() =>
						signProjectGrantToken(goodGrant, wrongKeyPair.privateKey, { algorithm: "ES256" }),
					);
					const wrongSigRes = yield* home.apply({
						requestId: "req-wrong-key",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Studio" },
						grant: goodGrant,
						grantToken: wrongSigToken,
					});
					expect(wrongSigRes.status).toBe("refused");
					if (wrongSigRes.status === "refused") expect(wrongSigRes.code).toBe("invalid_grant");

					const wrongAudToken = yield* Effect.promise(() =>
						signProjectGrantToken(goodGrant, keyPair.privateKey, {
							algorithm: "ES256",
							jwtAudience: "hudson:project:other",
						}),
					);
					const wrongAudRes = yield* home.apply({
						requestId: "req-wrong-aud",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Studio" },
						grant: goodGrant,
						grantToken: wrongAudToken,
					});
					expect(wrongAudRes.status).toBe("refused");
					if (wrongAudRes.status === "refused") expect(wrongAudRes.code).toBe("invalid_grant");

					const expiredGrant = ownerGrant({ expiresAtMs: Date.now() - 60_000 });
					const expiredToken = yield* Effect.promise(() =>
						signProjectGrantToken(expiredGrant, keyPair.privateKey, { algorithm: "ES256" }),
					);
					const expiredRes = yield* home.apply({
						requestId: "req-expired",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Studio" },
						grant: expiredGrant,
						grantToken: expiredToken,
					});
					expect(expiredRes.status).toBe("refused");
					if (expiredRes.status === "refused") expect(expiredRes.code).toBe("stale_grant");

					const validToken = yield* Effect.promise(() =>
						signProjectGrantToken(goodGrant, keyPair.privateKey, { algorithm: "ES256" }),
					);
					const initRes = yield* home.apply({
						requestId: "req-es256-init",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "ES256 Project" },
						grant: goodGrant,
						grantToken: validToken,
					});
					expect(initRes.status).toBe("ok");

					const restrictedOwner = ownerGrant({ allowedOps: ["work_create"] });
					const restrictedOwnerToken = yield* Effect.promise(() =>
						signProjectGrantToken(restrictedOwner, keyPair.privateKey, { algorithm: "ES256" }),
					);
					const forbiddenDelete = yield* home.apply({
						requestId: "req-owner-no-wildcard",
						op: "project_delete",
						args: {},
						grant: restrictedOwner,
						grantToken: restrictedOwnerToken,
					});
					expect(forbiddenDelete.status).toBe("refused");
					if (forbiddenDelete.status === "refused") {
						expect(forbiddenDelete.code).toBe("invalid_grant");
					}

					yield* home.apply({
						requestId: "req-seat-prop",
						op: "staff_propose",
						args: { seatId: "st_bound", roleId: "backend-engineer" },
						grant: goodGrant,
						grantToken: validToken,
					});
					yield* home.apply({
						requestId: "req-seat-onb",
						op: "staff_transition",
						args: {
							seatId: "st_bound",
							expectedVersion: 1,
							toState: "onboarding",
							threadId: "thr_expected",
						},
						grant: goodGrant,
						grantToken: validToken,
					});
					const wrongThreadGrant: ProjectGrantClaims = {
						issuer: "hudson:host:primary",
						actorId: "staff_1",
						seat: "staff",
						seatId: "st_bound",
						generation: 1,
						threadId: "thr_spoofed",
						projectId: TEST_PROJECT_ID,
						hostId: "host_primary",
						homeEpoch: 1,
						audience: ["staff"],
						allowedOps: ["work_create"],
					};
					const wrongThreadToken = yield* Effect.promise(() =>
						signProjectGrantToken(wrongThreadGrant, keyPair.privateKey, { algorithm: "ES256" }),
					);
					const wrongThreadRes = yield* home.apply({
						requestId: "req-wrong-thread",
						op: "work_create",
						args: { workItemId: "wi_bad_thr", title: "X", brief: "Y" },
						grant: wrongThreadGrant,
						grantToken: wrongThreadToken,
					});
					expect(wrongThreadRes.status).toBe("refused");
					if (wrongThreadRes.status === "refused") {
						expect(wrongThreadRes.code).toBe("invalid_grant");
					}

					yield* home.apply({
						requestId: "req-dec-open-auth",
						op: "decision_open",
						args: {
							decisionId: "dec_owner_auth",
							foldKey: "auth-check",
							authority: "owner",
							question: "Approve budget?",
							options: ["yes", "no"],
						},
						grant: goodGrant,
						grantToken: validToken,
					});
					yield* home.apply({
						requestId: "req-dec-ans-auth",
						op: "decision_answer",
						interactionId: "int_secret_budget",
						...(yield* decisionAnswer(goodGrant, keyPair.privateKey, "dec_owner_auth", "yes")),
					});
					const staffGrant: ProjectGrantClaims = {
						issuer: "hudson:host:primary",
						actorId: "staff_intruder",
						seat: "staff",
						threadId: "thr_staff",
						projectId: TEST_PROJECT_ID,
						hostId: "host_primary",
						homeEpoch: 1,
						audience: ["staff"],
						allowedOps: ["decision_answer"],
					};
					const staffToken = yield* Effect.promise(() =>
						signProjectGrantToken(staffGrant, keyPair.privateKey, { algorithm: "ES256" }),
					);
					const unauthorizedReplay = yield* home.apply({
						requestId: "req-closed-int-steal",
						op: "decision_answer",
						args: { decisionId: "dec_owner_auth", expectedVersion: 1, option: "no" },
						interactionId: "int_secret_budget",
						grant: staffGrant,
						grantToken: staffToken,
					});
					expect(unauthorizedReplay.status).toBe("refused");
					if (unauthorizedReplay.status === "refused") {
						expect(unauthorizedReplay.code).toBe("wrong_seat");
					}
				}),
			),
		);
	});

	test("P0-2 & P0-3: second project_init and double work_owner_accept never wedge op_seq or event_log", async () => {
		const dir = makePrivateTempDir("hudson-adv-p02-");
		const dbPath = join(dir, "project.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath);
					const g = ownerGrant();

					const init1 = yield* home.apply({
						requestId: "init-1",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "First" },
						grant: g,
					});
					expect(init1.status).toBe("ok");

					const init2 = yield* home.apply({
						requestId: "init-2-second",
						op: "project_init",
						args: { projectId: "proj_other", name: "Second" },
						grant: g,
					});
					expect(init2.status).toBe("refused");
					if (init2.status === "refused") {
						expect(init2.code).toBe("setup_applied");
					}

					const metaCount = yield* home.connection.readQueryOnly((tx) =>
						tx.get<{ readonly cnt: number }>("SELECT COUNT(*) AS cnt FROM project_meta"),
					);
					expect(metaCount?.cnt).toBe(1);

					yield* home.apply({
						requestId: "st-p",
						op: "staff_propose",
						args: { seatId: "st_w", roleId: "backend-engineer" },
						grant: g,
					});
					yield* home.apply({
						requestId: "st-o",
						op: "staff_transition",
						args: { seatId: "st_w", expectedVersion: 1, toState: "onboarding", threadId: "thr_w" },
						grant: g,
					});
					yield* home.apply({
						requestId: "st-a",
						op: "staff_transition",
						args: { seatId: "st_w", expectedVersion: 2, toState: "active" },
						grant: g,
					});
					yield* home.apply({
						requestId: "wi-c",
						op: "work_create",
						args: { workItemId: "wi_acc", title: "Work", brief: "Deliver" },
						grant: g,
					});
					yield* home.apply({
						requestId: "wi-a",
						op: "work_assign",
						args: { workItemId: "wi_acc", expectedVersion: 1, seatId: "st_w", runId: "r1" },
						grant: g,
					});
					yield* closeWithReviewedArtifact(home, "wi_acc", "st_w", "thr_w", "r1");
					const acc1 = yield* home.apply({
						requestId: "wi-accept-1",
						op: "work_owner_accept",
						args: { workItemId: "wi_acc", shownRevision: 2, expectedVersion: 3 },
						grant: g,
					});
					expect(acc1.status).toBe("ok");

					const acc2 = yield* home.apply({
						requestId: "wi-accept-2",
						op: "work_owner_accept",
						args: { workItemId: "wi_acc", shownRevision: 2, expectedVersion: 4 },
						grant: g,
					});
					expect(acc2.status).toBe("ok");
					if (acc2.status === "ok") {
						expect(acc2.result.state).toBe("already_accepted");
					}

					const postAcceptMutation = yield* home.apply({
						requestId: "wi-after-double-accept",
						op: "work_create",
						args: { workItemId: "wi_after", title: "Next", brief: "Should not wedge" },
						grant: g,
					});
					expect(postAcceptMutation.status).toBe("ok");
				}),
			),
		);
	});

	test("P0-4: Space SQL physically isolated in dedicated 0600 DB and blocks quoted metadata/keyword bypasses", async () => {
		const dir = makePrivateTempDir("hudson-adv-p04-");
		const dbPath = join(dir, "project.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath);
					yield* home.apply({
						requestId: "sp-init",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Isolated Spaces" },
						grant: ownerGrant(),
					});

					const writeRes = yield* executeKeyedSpaceWrite(home.connection, {
						spaceId: "spc_isolated",
						requestKey: "rk-1",
						sql: "CREATE TABLE IF NOT EXISTS inventory (id TEXT PRIMARY KEY, qty INTEGER) STRICT; INSERT INTO inventory(id, qty) VALUES('a', 10);",
						nowMs: 1000,
					});
					expect(writeRes.spaceDbPath).not.toBe(dbPath);
					expect(statSync(writeRes.spaceDbPath).mode & 0o777).toBe(0o600);

					const rows = yield* queryIsolatedSpace(home.connection, {
						spaceId: "spc_isolated",
						sql: "SELECT id, qty FROM inventory",
					});
					expect(rows).toEqual([{ id: "a", qty: 10 }]);

					const homeTableAttempt = yield* executeKeyedSpaceWrite(home.connection, {
						spaceId: "spc_isolated",
						requestKey: "rk-attack-meta",
						sql: "UPDATE project_meta SET name = 'pwned'",
						nowMs: 1001,
					}).pipe(Effect.flip);
					expect("_tag" in homeTableAttempt && homeTableAttempt._tag).toBe("ProjectStorageError");

					const homeMeta = yield* home.connection.readQueryOnly((tx) =>
						tx.get<{ readonly name: string }>("SELECT name FROM project_meta LIMIT 1"),
					);
					expect(homeMeta?.name).toBe("Isolated Spaces");

					const bypassAttempts = [
						'DELETE FROM "_hudson_space_requests"',
						"DELETE FROM `_hudson_space_requests`",
						"DELETE FROM [_hudson_space_requests]",
						'UPDATE "sqlite_master" SET sql = NULL',
						'CREATE TABLE x AS SELECT * FROM "sqlite_schema"',
						"CREATE TABLE t (a INT); ATTACH DATABASE '/tmp/x.db' AS evil",
						"CREATE TABLE t (a INT); PRAGMA writable_schema = ON",
						"CREATE TABLE t (a INT); VACUUM",
						"INSERT INTO inventory(id, qty) VALUES(load_extension('x'), 1)",
					];
					for (const [idx, sql] of bypassAttempts.entries()) {
						const err = yield* executeKeyedSpaceWrite(home.connection, {
							spaceId: "spc_isolated",
							requestKey: `rk-bypass-${idx}`,
							sql,
							nowMs: 1010 + idx,
						}).pipe(Effect.flip);
						expect("receipt" in err && err.receipt.code).toBe("invalid_args");
					}
				}),
			),
		);
	});

	test("P0-5, P0-6, P1-6, P2: memory privacy across all read/write ops, forget exclusion on edit/near-duplicate, LIKE escape, abort propagation, and scope revocation", async () => {
		const dir = makePrivateTempDir("hudson-adv-p05-");
		const dbPath = join(dir, "project.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath);
					yield* home.apply({
						op: "project_init",
						requestId: Bun.randomUUIDv7(),
						args: { projectId: TEST_PROJECT_ID, name: "Memory" },
						grant: ownerGrant(),
					});
					const conn = home.connection;
					const priv = yield* writeHomeMemory(conn, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "personal",
						subject: "Private health",
						text: "Secret diagnosis 100% private_note",
						seat: "owner",
						authority: "owner",
						nowMs: 1000,
					});
					const pub = yield* writeHomeMemory(conn, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "knowledge",
						subject: "Release notes",
						text: "Always check 100% coverage before deploy.",
						seat: "owner",
						authority: "owner",
						nowMs: 1100,
					});

					const staffGet = yield* executeUnifiedMemoryRead(conn, {
						scope: TEST_PROJECT_ID,
						mode: "get",
						entryId: priv.entry.id,
						seat: "staff",
						requestId: "r-get",
						nowMs: 1200,
					}).pipe(Effect.flip);
					expect("receipt" in staffGet && staffGet.receipt.code).toBe("not_found");

					const staffList = (yield* executeUnifiedMemoryRead(conn, {
						scope: TEST_PROJECT_ID,
						mode: "list",
						seat: "staff",
						requestId: "r-list",
						nowMs: 1201,
					})) as readonly { readonly id: string }[];
					expect(staffList).toEqual([]);
					const ownerList = yield* executeUnifiedMemoryRead(conn, {
						scope: TEST_PROJECT_ID,
						mode: "list",
						seat: "owner",
						requestId: "r-list-owner",
						nowMs: 1201,
					});
					expect(ownerList).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ id: pub.entry.id }),
							expect.objectContaining({ id: priv.entry.id }),
						]),
					);

					const staffExplain = yield* explainMemoryEntry(
						conn,
						TEST_PROJECT_ID,
						priv.entry.id,
						"staff",
					).pipe(Effect.flip);
					expect("receipt" in staffExplain && staffExplain.receipt.code).toBe("not_found");

					for (const action of ["edit", "append", "retire", "pin", "restore", "cite"] as const) {
						const writeAttempt = yield* writeHomeMemory(conn, {
							scope: TEST_PROJECT_ID,
							action,
							entryId: priv.entry.id,
							text: "tampered",
							seat: "staff",
							sourceThreadId: "thr_1",
							runId: "run_1",
							nowMs: 1300,
						}).pipe(Effect.flip);
						expect("receipt" in writeAttempt && writeAttempt.receipt.code).toBe("wrong_seat");
					}

					yield* writeHomeMemory(conn, {
						scope: TEST_PROJECT_ID,
						action: "edit",
						entryId: pub.entry.id,
						text: "Updated release wiki content.",
						seat: "owner",
						nowMs: 1400,
					});
					const updatedPage = yield* conn.readQueryOnly((tx) =>
						tx.get<{ readonly compiled: string }>(
							"SELECT compiled FROM mem_page WHERE scope = ? AND slug = 'release-notes'",
							TEST_PROJECT_ID,
						),
					);
					expect(updatedPage?.compiled).toContain("Updated release wiki content.");

					const likePercent = yield* searchScopeMemory(conn, {
						scope: TEST_PROJECT_ID,
						query: "%%%",
						seat: "owner",
						requestId: "like-escape",
						nowMs: 1450,
					});
					expect(likePercent.hits.length).toBe(0);

					for (let i = 0; i < 6; i++) {
						yield* writeHomeMemory(conn, {
							scope: TEST_PROJECT_ID,
							action: "save",
							category: "lesson",
							subject: `Abort check ${i}`,
							text: `Latency tuning guide item ${i}`,
							seat: "owner",
							nowMs: 1500 + i,
						});
					}
					const abortErr = yield* searchScopeMemory(conn, {
						scope: TEST_PROJECT_ID,
						query: "Latency",
						seat: "owner",
						requestId: "abort-prop",
						nowMs: 1600,
						utilityDecide: () => Effect.fail({ _tag: "AbortError", message: "caller aborted" }),
					}).pipe(Effect.flip);
					expect("_tag" in abortErr && abortErr._tag).toBe("AbortError");

					yield* forgetHomeMemory(conn, {
						scope: TEST_PROJECT_ID,
						entryId: priv.entry.id,
						nowMs: 2000,
					});

					const editBackForgotten = yield* writeHomeMemory(conn, {
						scope: TEST_PROJECT_ID,
						action: "edit",
						entryId: pub.entry.id,
						text: "  SECRET diagnosis, 100% private_note!! ",
						seat: "owner",
						nowMs: 2100,
					}).pipe(Effect.flip);
					expect("receipt" in editBackForgotten && editBackForgotten.receipt.code).toBe(
						"forgotten_source",
					);

					const nearDupResave = yield* writeHomeMemory(conn, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "knowledge",
						subject: "Different subject",
						text: "secret diagnosis 100% private_note!",
						seat: "owner",
						nowMs: 2200,
					}).pipe(Effect.flip);
					expect("receipt" in nearDupResave && nearDupResave.receipt.code).toBe("forgotten_source");

					yield* maintainHomeMemory(conn, TEST_PROJECT_ID, { action: "revoke_scope" });
					for (const mode of ["get", "list", "search", "explain"] as const) {
						const err = yield* executeUnifiedMemoryRead(conn, {
							scope: TEST_PROJECT_ID,
							mode,
							entryId: pub.entry.id,
							query: "Release",
							seat: "owner",
							requestId: `rev-${mode}`,
							nowMs: 2600,
						}).pipe(Effect.flip);
						expect("receipt" in err && err.receipt.code).toBe("scope_unavailable");
					}
				}),
			),
		);
	});

	test("P0-7, P0-8, P1-15: cross-project backup refusal, journal path containment, WAL-safe crash recovery, and hard-forget purge across restore", async () => {
		const dir = makePrivateTempDir("hudson-adv-p07-");
		const homeDb = join(dir, "project.sqlite");
		const backupDb = join(dir, "backup.sqlite");
		const otherDb = join(dir, "other.sqlite");
		const otherBackupDb = join(dir, "other-backup.sqlite");

		let forgottenEntryId = "";
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(homeDb);
					yield* home.apply({
						requestId: "r-init-main",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "RestoreTarget" },
						grant: ownerGrant(),
					});
					const saved = yield* writeHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "personal",
						subject: "Private SSN note",
						text: "Do not resurrect this forgotten secret after restore.",
						seat: "owner",
						authority: "owner",
						nowMs: 1000,
					});
					forgottenEntryId = saved.entry.id;

					yield* backupDatabase(home.connection, backupDb);

					yield* forgetHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						entryId: forgottenEntryId,
						nowMs: 2000,
					});

					const otherHome = yield* openProjectHomeScoped(otherDb);
					yield* otherHome.apply({
						requestId: "r-init-other",
						op: "project_init",
						args: { projectId: "proj_01J9OTHERPROJECT0000000000", name: "Other" },
						grant: ownerGrant({ projectId: "proj_01J9OTHERPROJECT0000000000" }),
					});
					yield* backupDatabase(otherHome.connection, otherBackupDb);
				}),
			),
		);

		const crossErr = await Effect.runPromise(
			restoreDatabaseWithJournal(homeDb, otherBackupDb, {
				currentHomeHostId: "host_primary",
				currentHomeEpoch: 1,
				currentOpSeq: 5,
				nowMs: 3000,
			}).pipe(Effect.flip),
		);
		expect(crossErr.code).toBe("restore_failed");
		expect(crossErr.message).toContain("Cross-project restore refused");

		const crashedAfterRename = await Effect.runPromise(
			restoreDatabaseWithJournal(homeDb, backupDb, {
				currentHomeHostId: "host_primary",
				currentHomeEpoch: 2,
				currentOpSeq: 10,
				nowMs: 4000,
				interruptAfterRenameBeforeCleanup: true,
			}),
		);
		expect(crashedAfterRename.completed).toBe(false);
		expect(crashedAfterRename.purgedEntries).toBeGreaterThanOrEqual(1);
		writeFileSync(`${homeDb}-wal`, "STALE-PRE-RESTORE-WAL-GARBAGE");
		writeFileSync(`${homeDb}-shm`, "STALE-SHM");
		writeFileSync(`${homeDb}-journal`, "STALE-PRE-RESTORE-JOURNAL-GARBAGE");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const reopened = yield* openProjectDatabase(homeDb);
					expect(existsSync(`${homeDb}-journal`)).toBe(false);
					const entries = yield* reopened.readQueryOnly((tx) =>
						tx.all<{ readonly id: string }>(
							"SELECT id FROM mem_entry WHERE id = ?",
							forgottenEntryId,
						),
					);
					expect(entries.length).toBe(0);
					const ftsRows = yield* reopened.readQueryOnly((tx) =>
						tx.all<{ readonly entry_id: string }>(
							"SELECT entry_id FROM mem_entry_fts WHERE entry_id = ?",
							forgottenEntryId,
						),
					);
					expect(ftsRows.length).toBe(0);
					const trigramRows = yield* reopened.readQueryOnly((tx) =>
						tx.all<{ readonly entry_id: string }>(
							"SELECT entry_id FROM mem_entry_fts_trigram WHERE entry_id = ?",
							forgottenEntryId,
						),
					);
					expect(trigramRows.length).toBe(0);
					const undoRows = yield* reopened.readQueryOnly((tx) =>
						tx.all<{ readonly entry_id: string }>(
							"SELECT entry_id FROM mem_undo_delta WHERE entry_id = ?",
							forgottenEntryId,
						),
					);
					expect(undoRows.length).toBe(0);
					const exclRows = yield* reopened.readQueryOnly((tx) =>
						tx.all<{ readonly entry_id: string }>(
							"SELECT entry_id FROM mem_exclusion WHERE entry_id = ?",
							forgottenEntryId,
						),
					);
					expect(exclRows.length).toBe(1);
				}),
			),
		);

		writeFileSync(
			restoreJournalPath(homeDb),
			JSON.stringify({
				schemaVersion: 1,
				targetPath: join(dir, "..", "escaped.sqlite"),
				stagedPath: join(dir, "..", "evil.staged"),
				mergedOpSeq: 99,
				mergedHomeHostId: "host_x",
				mergedHomeEpoch: 9,
				tombstoneCount: 0,
				createdAt: 5000,
			}),
		);
		const journalEscapeErr = await Effect.runPromise(
			recoverPendingRestoreJournal(homeDb).pipe(Effect.flip),
		);
		expect(journalEscapeErr.code).toBe("journal_failed");
	});

	test("P0-9: authenticated epoch-fenced move preserves all tables, blocks source after reserve, rejects forged snapshots & epoch rollback", async () => {
		const dir = makePrivateTempDir("hudson-adv-p09-");
		const srcPath = join(dir, "src.sqlite");
		const destPath = join(dir, "dest.sqlite");
		const moveKey = new TextEncoder().encode("hudson-p09-authenticated-move-key!!");
		const wrongKey = new TextEncoder().encode("hudson-p09-wrong-key-must-fail!!!!!");

		let snapshot!: HomeMoveSnapshot;
		let releaseReceipt!: SourceReleaseReceipt;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const src = yield* openProjectHomeScoped(srcPath);
					const g = ownerGrant({ hostId: "host_a" });
					yield* src.apply({
						requestId: "m-init",
						op: "project_init",
						args: {
							projectId: TEST_PROJECT_ID,
							accountId: "acct_real_42",
							name: "Real Studio",
							goal: "Preserve real data across move",
							homeHostId: "host_a",
						},
						grant: g,
					});
					yield* src.apply({
						requestId: "m-work",
						op: "work_create",
						args: { workItemId: "wi_keep", title: "Keep me", brief: "Must survive move" },
						grant: g,
					});
					yield* src.apply({
						requestId: "m-dec",
						op: "decision_open",
						args: {
							decisionId: "dec_keep",
							foldKey: "fk-keep",
							authority: "owner",
							question: "Keep decision?",
							options: ["yes", "no"],
						},
						grant: g,
					});

					const meta = assertDefined(
						yield* src.connection.readQueryOnly((tx) =>
							tx.get<{ readonly op_seq: number }>("SELECT op_seq FROM project_meta LIMIT 1"),
						),
						"project_meta row",
					);
					snapshot = yield* reserveHomeMove(src.connection, {
						migrationId: "mig_real",
						expectedSourceHostId: "host_a",
						expectedSourceEpoch: 1,
						expectedSourceSeq: meta.op_seq,
						destinationHostId: "host_b",
						moveKey,
						nowMs: 1000,
					});

					const postReserveWrite = yield* src.apply({
						requestId: "m-after-reserve",
						op: "work_create",
						args: { workItemId: "wi_illegal", title: "No", brief: "Source is migrating" },
						grant: g,
					});
					expect(postReserveWrite.status).toBe("refused");
					if (postReserveWrite.status === "refused") {
						expect(postReserveWrite.code).toBe("wrong_home");
					}

					const rel = yield* releaseSourceHome(src.connection, {
						migrationId: "mig_real",
						expectedEpoch: 1,
						moveKey,
						nowMs: 1100,
					});
					releaseReceipt = rel.receipt;
				}),
			),
		);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const dest = yield* openProjectDatabase(destPath);

					const { snapshotDigest: _d, snapshotMac: _m, ...rawBody } = snapshot;
					const tamperedBody = { ...rawBody, sourceSeq: 999 };
					const forgedSnap: HomeMoveSnapshot = {
						...tamperedBody,
						snapshotDigest: computeMoveSnapshotDigest(tamperedBody),
						snapshotMac: snapshot.snapshotMac,
					};
					const forgedErr = yield* activateDestinationHome(dest, forgedSnap, {
						nowMs: 2000,
						moveKey,
						releaseReceipt,
					}).pipe(Effect.flip);
					expect("receipt" in forgedErr && forgedErr.receipt.code).toBe("invalid_grant");

					const wrongKeyErr = yield* activateDestinationHome(dest, snapshot, {
						nowMs: 2000,
						moveKey: wrongKey,
						releaseReceipt,
					}).pipe(Effect.flip);
					expect("receipt" in wrongKeyErr && wrongKeyErr.receipt.code).toBe("invalid_grant");

					const badReceiptErr = yield* activateDestinationHome(dest, snapshot, {
						nowMs: 2000,
						moveKey,
						releaseReceipt: { ...releaseReceipt, receiptMac: "00".repeat(32) },
					}).pipe(Effect.flip);
					expect("receipt" in badReceiptErr && badReceiptErr.receipt.code).toBe("invalid_grant");

					const activated = yield* activateDestinationHome(dest, snapshot, {
						nowMs: 2100,
						moveKey,
						releaseReceipt,
					});
					expect(activated.adoptedEpoch).toBe(2);

					const destMeta = yield* dest.readQueryOnly((tx) =>
						tx.get<{
							readonly account_id: string;
							readonly name: string;
							readonly goal: string;
							readonly home_epoch: number;
							readonly status: string;
						}>("SELECT account_id, name, goal, home_epoch, status FROM project_meta LIMIT 1"),
					);
					expect(destMeta).toEqual({
						account_id: "acct_real_42",
						name: "Real Studio",
						goal: "Preserve real data across move",
						home_epoch: 2,
						status: "active",
					});

					const destWork = yield* dest.readQueryOnly((tx) =>
						tx.get<{ readonly id: string }>("SELECT id FROM work_items WHERE id = 'wi_keep'"),
					);
					expect(destWork?.id).toBe("wi_keep");
					const destDec = yield* dest.readQueryOnly((tx) =>
						tx.get<{ readonly id: string }>("SELECT id FROM decisions WHERE id = 'dec_keep'"),
					);
					expect(destDec?.id).toBe("dec_keep");

					yield* runSyncSavepoint(dest, "advance_to_epoch3", (tx) => {
						tx.run("UPDATE project_meta SET home_epoch = 3");
					});
					const rollbackErr = yield* activateDestinationHome(dest, snapshot, {
						nowMs: 3000,
						moveKey,
						releaseReceipt,
					}).pipe(Effect.flip);
					expect("receipt" in rollbackErr && rollbackErr.receipt.code).toBe("stale_state");
					const epochAfter = yield* dest.readQueryOnly((tx) =>
						tx.get<{ readonly home_epoch: number }>("SELECT home_epoch FROM project_meta LIMIT 1"),
					);
					expect(epochAfter?.home_epoch).toBe(3);
				}),
			),
		);
	});

	test("P1-3, P1-4, P1-5: observe audience filtering, zero-drop contiguous streaming, and board post audience inheritance", async () => {
		const dir = makePrivateTempDir("hudson-adv-p13-");
		const dbPath = join(dir, "project.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath);
					const g = ownerGrant();

					yield* home.apply({
						requestId: "obs-1",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "ObserveTest" },
						grant: g,
					});
					yield* home.apply({
						requestId: "obs-2",
						op: "board_thread_create",
						args: {
							threadId: "bt_priv",
							title: "Leadership only",
							audience: ["owner", "manager"],
						},
						grant: g,
					});
					const postRes = yield* home.apply({
						requestId: "obs-3",
						op: "board_post",
						args: {
							postId: "bp_1",
							threadId: "bt_priv",
							body: "Confidential Q4 numbers",
						},
						grant: g,
					});
					expect(postRes.status).toBe("ok");
					if (postRes.status === "ok") {
						expect(postRes.result.audience).toEqual(["owner", "manager"]);
					}

					const staffBoard = yield* home.read({ view: "board", callerAudience: ["staff"] });
					expect(staffBoard.page.totalVisible).toBe(0);

					const staffObserved = yield* home
						.observe({ fromSeq: 0, expectedEpoch: 1, callerAudience: ["staff"] })
						.pipe(Stream.take(1), Stream.runCollect);
					expect(staffObserved.map((f) => f.seq)).toEqual([1]);

					const observerFiber = yield* Effect.forkScoped(
						home
							.observe({ fromSeq: 0, expectedEpoch: 1, callerAudience: ["owner"] })
							.pipe(Stream.take(5), Stream.runCollect),
					);
					yield* Effect.yieldNow;
					yield* home.apply({
						requestId: "obs-4",
						op: "work_create",
						args: { workItemId: "wi_4", title: "Four", brief: "4" },
						grant: g,
					});
					yield* home.apply({
						requestId: "obs-5",
						op: "work_create",
						args: { workItemId: "wi_5", title: "Five", brief: "5" },
						grant: g,
					});
					const ownerFrames = yield* Fiber.join(observerFiber);
					expect(ownerFrames.map((f) => f.seq)).toEqual([1, 2, 3, 4, 5]);
				}),
			),
		);
	});

	test("P1-7, P1-8, P1-11, P1-12, P1-13, P1-14, P2: muted/resolved wakes, coordinator sweep dedup, RFC4180 CSV + BigInt, UTF-8 emoji fragments, outbox unknown non-retry, and P2 fixes", async () => {
		const dir = makePrivateTempDir("hudson-adv-p17-");
		const dbPath = join(dir, "project.sqlite");
		const acctPath = join(dir, "account.sqlite");
		const mirrorDir = join(dir, "mirror");
		mkdirSync(mirrorDir, { mode: 0o700 });

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const conn = yield* openProjectDatabase(dbPath);
					const baseTs = Date.UTC(2026, 11, 2, 0, 0, 0);

					const ing1 = yield* ingestPlacedEvents(conn, [
						{
							eventId: "ev_m1",
							targetId: TEST_PROJECT_ID,
							sourceId: "src_a",
							externalId: "ext_m1",
							fingerprint: "fp_mute",
							severity: 4,
							subject: "Noisy alert",
							excerpt: "1",
							payload: {},
							receivedAt: baseTs,
						},
						{
							eventId: "ev_r1",
							targetId: TEST_PROJECT_ID,
							sourceId: "src_a",
							externalId: "ext_r1",
							fingerprint: "fp_res",
							severity: 3,
							subject: "Resolvable alert",
							excerpt: "1",
							payload: {},
							receivedAt: baseTs + 100,
						},
					]);
					const muteGroupId = assertDefined(ing1[0], "ing1[0]").groupId;
					const resGroupId = assertDefined(ing1[1], "ing1[1]").groupId;
					yield* setEventGroupState(conn, muteGroupId, "muted", baseTs + 200);
					yield* setEventGroupState(conn, resGroupId, "resolved", baseTs + 200);

					const ing2 = yield* ingestPlacedEvents(conn, [
						{
							eventId: "ev_m2",
							targetId: TEST_PROJECT_ID,
							sourceId: "src_a",
							externalId: "ext_m2",
							fingerprint: "fp_mute",
							severity: 5,
							subject: "Noisy alert again",
							excerpt: "2",
							payload: {},
							receivedAt: baseTs + 300,
						},
						{
							eventId: "ev_r2",
							targetId: TEST_PROJECT_ID,
							sourceId: "src_a",
							externalId: "ext_r2",
							fingerprint: "fp_res",
							severity: 4,
							subject: "Reopened alert",
							excerpt: "2",
							payload: {},
							receivedAt: baseTs + 400,
						},
						{
							eventId: "ev_r2",
							targetId: TEST_PROJECT_ID,
							sourceId: "src_a",
							externalId: "ext_r2_dup_id",
							fingerprint: "fp_res",
							severity: 4,
							subject: "Duplicate eventId must dedup cleanly",
							excerpt: "dup",
							payload: {},
							receivedAt: baseTs + 450,
						},
					]);
					expect(ing2[2]?.deduplicated).toBe(true);
					const reopenedGroupId = assertDefined(ing2[1], "ing2[1]").groupId;
					expect(reopenedGroupId).not.toBe(resGroupId);

					const rawBatch1 = yield* claimWakeBatch(conn, {
						targetId: TEST_PROJECT_ID,
						wakeClass: "routine",
						nowMs: baseTs + 500,
					});
					expect(rawBatch1).not.toBeNull();
					const batch1 = assertDefined(rawBatch1, "batch1");
					expect(batch1.renderText).not.toContain(muteGroupId);
					expect(batch1.renderText).toContain(reopenedGroupId);

					yield* ingestPlacedEvents(conn, [
						{
							targetId: TEST_PROJECT_ID,
							sourceId: "monitor",
							eventId: "confirmed-outage",
							externalId: "confirmed-outage",
							fingerprint: "verified-outage",
							severity: 5,
							subject: "Production outage",
							excerpt: "",
							payload: {},
							receivedAt: baseTs + 510,
							verifiedEmergency: true,
						},
					]);
					const priorityRequest = {
						targetId: TEST_PROJECT_ID,
						wakeClass: "routine" as const,
						nowMs: baseTs + 520,
					};
					const rawOutage = yield* claimWakeBatch(conn, priorityRequest);
					expect(rawOutage).toMatchObject({ wakeClass: "immediate", eventCount: 1 });
					const outage = assertDefined(rawOutage, "outage");
					expect(outage.renderText).not.toContain(reopenedGroupId);
					expect((yield* claimWakeBatch(conn, priorityRequest))?.batchId).toBe(outage.batchId);
					yield* settleWakeBatch(conn, outage.batchId, "done", baseTs + 530);
					const sameOpenBatch = yield* claimWakeBatch(conn, {
						targetId: TEST_PROJECT_ID,
						wakeClass: "routine",
						nowMs: baseTs + 600,
					});
					expect(sameOpenBatch?.batchId).toBe(batch1.batchId);
					expect(sameOpenBatch?.renderHash).toBe(batch1.renderHash);
					yield* settleWakeBatch(conn, batch1.batchId, "done", baseTs + 700);

					const sweepWorkers = [
						{
							threadId: "thr_q1",
							bindingId: "bind_q1",
							kind: "formal_seat" as const,
							runId: "run_q1",
							sourceRevision: 1,
							state: "waiting_owner" as const,
							hostReachable: true,
							silentForMs: 1_000,
						},
					];
					const sw1 = yield* runCoordinatorSweep(conn, sweepWorkers, baseTs + 1_000);
					expect(sw1.incidents.some((i) => i.reason === "owner_question_link")).toBe(true);
					expect(sw1.wakesTriggered).toBe(1);
					expect(sw1.ownerNoticesTriggered).toBe(1);

					const sw2 = yield* runCoordinatorSweep(conn, sweepWorkers, baseTs + 301_000);
					expect(sw2.wakesTriggered).toBe(0);
					expect(sw2.ownerNoticesTriggered).toBe(0);

					const k1 = yield* runSyncSavepoint(conn, "outbox_p13", (tx) => {
						const first = enqueueProjectEffectSync(tx, {
							target: "host_fifo",
							kind: "deliver",
							requestId: "r-fifo-1",
							slot: "0",
							payload: { seq: 1 },
							opSeq: 1,
							nowMs: 1000,
						});
						enqueueProjectEffectSync(tx, {
							target: "host_fifo",
							kind: "deliver",
							requestId: "r-fifo-2",
							slot: "0",
							payload: { seq: 2 },
							opSeq: 2,
							nowMs: 1001,
						});
						return first;
					});
					yield* transitionOutboxEffect(conn, k1, 1, "unknown", { nowMs: 1002 });
					const dueWhileUnknown = yield* selectDueProjectEffects(conn, 2000, 10, {
						target: "host_fifo",
					});
					expect(dueWhileUnknown.length).toBe(0);

					const acct = yield* openAccountHomeScoped(acctPath);
					yield* acct.createProject({
						requestId: "a-c1",
						callerId: "owner_1",
						projectId: TEST_PROJECT_ID,
						name: "DirTest",
						homeHostId: "host_a",
					});
					const eqUpdate = yield* acct.updateDirectoryAuthority({
						projectId: TEST_PROJECT_ID,
						homeHostId: "host_a",
						homeEpoch: 1,
						sourceSeq: 1,
						sourceKind: "home",
					});
					expect(eqUpdate.applied).toBe(false);
					const futureAck = yield* acct.ackDirectoryPut(TEST_PROJECT_ID, 999);
					expect(futureAck).toBe(false);
					const newerUpdate = yield* acct.updateDirectoryAuthority({
						projectId: TEST_PROJECT_ID,
						homeHostId: "host_b",
						homeEpoch: 2,
						sourceSeq: 5,
						sourceKind: "home",
					});
					expect(newerUpdate.applied).toBe(true);
					const dirRow = yield* acct.connection.readQueryOnly((tx) =>
						tx.get<{ readonly dir_put_json: string | null }>(
							"SELECT dir_put_json FROM account_directory WHERE project_id = ?",
							TEST_PROJECT_ID,
						),
					);
					expect(dirRow?.dir_put_json).toContain('"homeEpoch":2');
					expect(dirRow?.dir_put_json).toContain('"sourceSeq":5');

					const outsideDir = join(dir, "outside");
					mkdirSync(outsideDir, { mode: 0o700 });
					symlinkSync(outsideDir, join(mirrorDir, "symdir"));
					const symErr = yield* syncMemoryMarkdownMirror(conn, {
						mirrorRoot: mirrorDir,
						scope: "project",
						relPath: "symdir/leak.md",
						nowMs: 1000,
					}).pipe(Effect.flip);
					expect("receipt" in symErr && symErr.receipt.code).toBe("invalid_repo_path");
				}),
			),
		);

		const quotedCsvBank = [
			"id,date,currency,amount_minor,reference",
			',2025-02-01,GBP,1000,"ACME, Inc ""London"""',
			",2025-02-02,GBP,2000,REF-B",
			",2025-02-03,GBP,3000,REF-C",
		].join("\n");
		const quotedCsvLedger = [
			"id,date,currency,amount_minor,reference",
			'l-1,2025-02-01,GBP,1000,"ACME, Inc ""London"""',
		].join("\n");
		const quotedCsvStmt = ["currency,opening_minor,closing_minor", "GBP,0,6000"].join("\n");
		const csvRes = assertDefined(
			reconcileThreeCsvs(quotedCsvBank, quotedCsvLedger, quotedCsvStmt)[0],
			"csvRes",
		);
		expect(csvRes.matched.length).toBe(1);
		expect(csvRes.bankOnly.length).toBe(2);
		expect(csvRes.bankNetMinor).toBe(6000);
		expect(csvRes.statementMatchesBank).toBe(true);

		const emojiRecord = {
			id: "rec_emoji",
			audience: ["*"],
			payload: { text: "🚀✨日本語テスト🎉".repeat(60) },
		};
		const emojiFrags: {
			readonly recordId: string;
			readonly fragmentIndex: number;
			readonly totalFragments: number;
			readonly chunk: string;
			readonly fragmentDigest: string;
		}[] = [];
		let fragCursor: PageCursorBinding | undefined;
		for (let i = 0; i < 40; i++) {
			const page = projectAudienceBoundedPage({
				records: [emojiRecord],
				callerAudience: ["owner"],
				binding: { projectId: TEST_PROJECT_ID, view: "board", asOfSeq: 1 },
				...(fragCursor !== undefined ? { cursor: fragCursor } : {}),
				maxBytes: 420,
			});
			if (page.fragment) {
				expect(page.fragment.chunk.includes("\uFFFD")).toBe(false);
				emojiFrags.push(page.fragment);
			}
			fragCursor = page.nextCursor ?? undefined;
			if (!fragCursor) break;
		}
		expect(emojiFrags.length).toBeGreaterThan(2);
		const emojiReassembled = reassembleRecordFragments(emojiFrags);
		expect(emojiReassembled.verified).toBe(true);
		expect((emojiReassembled.payload as { readonly text: string }).text).toBe(
			emojiRecord.payload.text,
		);

		const inlineCodeReport = validateStaffReport({
			claimedStatus: "done",
			body: "Use `## Evidence` and `## Not done` and `## Not verified` and `## For the manager` inline.",
			evidenceIds: ["ev_1"],
		});
		expect(inlineCodeReport.valid).toBe(false);
		expect(inlineCodeReport.missingHeadings.length).toBe(4);
	});
});

describe("Loop-2 adversarial regressions (P0-1, P1-2..9, P2-9..12)", () => {
	test("P0-1, P1-9, P1-2: privacy-isolated wiki pages, shared-slug recompile on forget & restore, and zero forgotten raw disk bytes", async () => {
		const dir = makePrivateTempDir("hudson-l2-mem-");
		const homeDb = join(dir, "project.sqlite");
		const backupDb = join(dir, "backup.sqlite");
		const forgottenPhrase = "FORGOTTEN_SHARED_WIKI_SECRET_9918273645";
		const survivingPhrase = "SURVIVING_SHARED_WIKI_FACT_KEEP_ME_42";
		const privatePhrase = "OWNER_PRIVATE_VAULT_SECRET_NEVER_OVERWRITE_77";
		const staffPhrase = "STAFF_PUBLIC_COLLIDING_SLUG_NOTE_88";

		let forgottenEntryId = "";
		let survivingEntryId = "";

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(homeDb);
					yield* home.apply({
						requestId: "l2-init-1",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "PrivacyWiki" },
						grant: ownerGrant(),
					});

					yield* writeHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "personal",
						subject: "Billing Rules",
						text: privatePhrase,
						seat: "owner",
						authority: "owner",
						nowMs: 1000,
					});

					yield* writeHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "knowledge",
						subject: "Billing Rules",
						text: staffPhrase,
						seat: "manager",
						authority: "manager",
						nowMs: 1100,
					});

					const pages = yield* home.connection.readQueryOnly((tx) =>
						tx.all<{ readonly id: string; readonly privacy: string; readonly compiled: string }>(
							"SELECT id, privacy, compiled FROM mem_page WHERE scope = ? AND slug = 'billing-rules' ORDER BY privacy ASC",
							TEST_PROJECT_ID,
						),
					);
					expect(pages.length).toBe(2);
					const normalPage = pages.find((p) => p.privacy === "normal");
					const privatePage = pages.find((p) => p.privacy === "owner_private");
					expect(normalPage).toBeDefined();
					expect(privatePage).toBeDefined();
					expect(normalPage?.id).not.toBe(privatePage?.id);
					expect(normalPage?.compiled).toContain(staffPhrase);
					expect(normalPage?.compiled).not.toContain(privatePhrase);
					expect(privatePage?.compiled).toContain(privatePhrase);
					expect(privatePage?.compiled).not.toContain(staffPhrase);

					const forgottenEntry = yield* writeHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "knowledge",
						subject: "Deploy Policy",
						text: forgottenPhrase,
						seat: "owner",
						authority: "owner",
						nowMs: 1200,
					});
					forgottenEntryId = forgottenEntry.entry.id;

					const survivingEntry = yield* writeHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "knowledge",
						subject: "Deploy: Policy!",
						text: survivingPhrase,
						seat: "owner",
						authority: "owner",
						nowMs: 1300,
					});
					survivingEntryId = survivingEntry.entry.id;
					expect(forgottenEntry.entry.page_id).toBe(survivingEntry.entry.page_id);

					yield* backupDatabase(home.connection, backupDb);
					expect(readFileSync(backupDb).includes(forgottenPhrase)).toBe(true);

					yield* forgetHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						entryId: forgottenEntryId,
						nowMs: 2000,
					});

					const recompiledLive = yield* home.connection.readQueryOnly((tx) =>
						tx.get<{ readonly compiled: string }>(
							"SELECT compiled FROM mem_page WHERE scope = ? AND slug = 'deploy-policy' AND privacy = 'normal'",
							TEST_PROJECT_ID,
						),
					);
					expect(recompiledLive?.compiled).toContain(survivingPhrase);
					expect(recompiledLive?.compiled).not.toContain(forgottenPhrase);

					const livePageFtsHits = yield* home.connection.readQueryOnly((tx) =>
						tx.all<{ readonly page_id: string }>(
							"SELECT page_id FROM mem_page_fts WHERE mem_page_fts MATCH ?",
							`"${forgottenPhrase}"`,
						),
					);
					expect(livePageFtsHits.length).toBe(0);

					expect(readFileSync(homeDb).includes(forgottenPhrase)).toBe(false);
					if (existsSync(`${homeDb}-wal`)) {
						expect(readFileSync(`${homeDb}-wal`).includes(forgottenPhrase)).toBe(false);
					}
				}),
			),
		);

		const restored = await Effect.runPromise(
			restoreDatabaseWithJournal(homeDb, backupDb, {
				currentHomeHostId: "host_primary",
				currentHomeEpoch: 2,
				currentOpSeq: 15,
				nowMs: 3000,
			}),
		);
		expect(restored.completed).toBe(true);
		expect(restored.purgedEntries).toBeGreaterThanOrEqual(1);
		expect(readFileSync(homeDb).includes(forgottenPhrase)).toBe(false);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const reopened = yield* openProjectDatabase(homeDb);
					const restoredPage = yield* reopened.readQueryOnly((tx) =>
						tx.get<{ readonly compiled: string }>(
							"SELECT compiled FROM mem_page WHERE scope = ? AND slug = 'deploy-policy' AND privacy = 'normal'",
							TEST_PROJECT_ID,
						),
					);
					expect(restoredPage?.compiled).toContain(survivingPhrase);
					expect(restoredPage?.compiled).not.toContain(forgottenPhrase);

					const restoredPageFts = yield* reopened.readQueryOnly((tx) =>
						tx.all<{ readonly page_id: string }>(
							"SELECT page_id FROM mem_page_fts WHERE mem_page_fts MATCH ?",
							`"${forgottenPhrase}"`,
						),
					);
					expect(restoredPageFts.length).toBe(0);

					const restoredTrigramFts = yield* reopened.readQueryOnly((tx) =>
						tx.all<{ readonly page_id: string }>(
							"SELECT page_id FROM mem_page_fts_trigram WHERE mem_page_fts_trigram MATCH ?",
							`"${forgottenPhrase.slice(0, 16)}"`,
						),
					);
					expect(restoredTrigramFts.length).toBe(0);

					yield* forgetHomeMemory(reopened, {
						scope: TEST_PROJECT_ID,
						entryId: survivingEntryId,
						nowMs: 4000,
					});
					const deletedPage = yield* reopened.readQueryOnly((tx) =>
						tx.get<{ readonly id: string }>(
							"SELECT id FROM mem_page WHERE scope = ? AND slug = 'deploy-policy' AND privacy = 'normal'",
							TEST_PROJECT_ID,
						),
					);
					expect(deletedPage).toBeUndefined();
					expect(readFileSync(homeDb).includes(survivingPhrase)).toBe(false);
				}),
			),
		);
	});

	test("P1-3, P1-7, P2-10: closed-interaction replay checks stored receipt, own-seat handover scope, strict project_init, seat role guards with '*', and canonical JWT aud", async () => {
		const dir = makePrivateTempDir("hudson-l2-auth-");
		const dbPath = join(dir, "project.sqlite");
		const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		]);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath, {
						grantVerifyKey: keyPair.publicKey,
						grantAlgorithms: ["ES256"],
						expectedIssuer: "hudson:host:primary",
					});

					const oGrant = ownerGrant();
					const validOwnerToken = yield* Effect.promise(() =>
						signProjectGrantToken(oGrant, keyPair.privateKey, { algorithm: "ES256" }),
					);
					const bareAudToken = yield* Effect.promise(() =>
						signProjectGrantToken(oGrant, keyPair.privateKey, {
							algorithm: "ES256",
							jwtAudience: TEST_PROJECT_ID,
						}),
					);
					const bareAudRes = yield* home.apply({
						requestId: "l2-bare-aud",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "CanonicalAud" },
						grant: oGrant,
						grantToken: bareAudToken,
					});
					expect(bareAudRes.status).toBe("refused");
					if (bareAudRes.status === "refused") {
						expect(bareAudRes.code).toBe("invalid_grant");
					}

					const badInitProj = yield* home.apply({
						requestId: "l2-init-wrong-proj",
						op: "project_init",
						args: { projectId: "proj_01J9SPOOFED00000000000000", name: "Spoof" },
						grant: oGrant,
						grantToken: validOwnerToken,
					});
					expect(badInitProj.status).toBe("refused");
					if (badInitProj.status === "refused") {
						expect(badInitProj.code).toBe("out_of_scope");
					}

					const badInitHost = yield* home.apply({
						requestId: "l2-init-wrong-host",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, homeHostId: "host_evil", name: "SpoofHost" },
						grant: oGrant,
						grantToken: validOwnerToken,
					});
					expect(badInitHost.status).toBe("refused");
					if (badInitHost.status === "refused") {
						expect(badInitHost.code).toBe("out_of_scope");
					}

					const okInit = yield* home.apply({
						requestId: "l2-init-ok",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "AuthHardened" },
						grant: oGrant,
						grantToken: validOwnerToken,
					});
					expect(okInit.status).toBe("ok");

					yield* home.apply({
						requestId: "l2-dec-open",
						op: "decision_open",
						args: {
							decisionId: "dec_l2_owner",
							foldKey: "l2-budget",
							authority: "owner",
							question: "Approve Q4 budget?",
							options: ["approve", "reject"],
						},
						grant: oGrant,
						grantToken: validOwnerToken,
					});
					yield* home.apply({
						requestId: "l2-dec-ans",
						op: "decision_answer",
						interactionId: "ix_l2_owner_budget",
						...(yield* decisionAnswer(oGrant, keyPair.privateKey, "dec_l2_owner", "approve")),
					});

					const staffWorkOnlyGrant: ProjectGrantClaims = {
						issuer: "hudson:host:primary",
						actorId: "staff_a",
						seat: "staff",
						seatId: "st_me",
						generation: 1,
						threadId: "thr_me",
						projectId: TEST_PROJECT_ID,
						hostId: "host_primary",
						homeEpoch: 1,
						audience: ["staff"],
						allowedOps: ["work_create"],
					};
					const staffWorkOnlyToken = yield* Effect.promise(() =>
						signProjectGrantToken(staffWorkOnlyGrant, keyPair.privateKey, { algorithm: "ES256" }),
					);
					const replayWithWorkOnly = yield* home.apply({
						requestId: "l2-replay-work-only",
						op: "work_create",
						args: { workItemId: "wi_dummy", title: "Dummy", brief: "Dummy" },
						interactionId: "ix_l2_owner_budget",
						grant: staffWorkOnlyGrant,
						grantToken: staffWorkOnlyToken,
					});
					expect(replayWithWorkOnly.status).toBe("refused");
					if (replayWithWorkOnly.status === "refused") {
						expect(["invalid_grant", "out_of_scope"]).toContain(replayWithWorkOnly.code);
					}

					const staffDecGrant: ProjectGrantClaims = {
						...staffWorkOnlyGrant,
						allowedOps: ["decision_answer"],
					};
					const staffDecToken = yield* Effect.promise(() =>
						signProjectGrantToken(staffDecGrant, keyPair.privateKey, { algorithm: "ES256" }),
					);
					const replayMissingArgsDecId = yield* home.apply({
						requestId: "l2-replay-empty-args",
						op: "decision_answer",
						args: {},
						interactionId: "ix_l2_owner_budget",
						grant: staffDecGrant,
						grantToken: staffDecToken,
					});
					expect(replayMissingArgsDecId.status).toBe("refused");
					if (replayMissingArgsDecId.status === "refused") {
						expect(replayMissingArgsDecId.code).toBe("wrong_seat");
					}

					for (const [seatId, roleId, threadId] of [
						["st_me", "backend-engineer", "thr_me"],
						["st_peer", "frontend-engineer", "thr_peer"],
					] as const) {
						yield* home.apply({
							requestId: `l2-prop-${seatId}`,
							op: "staff_propose",
							args: { seatId, roleId },
							grant: oGrant,
							grantToken: validOwnerToken,
						});
						yield* home.apply({
							requestId: `l2-onb-${seatId}`,
							op: "staff_transition",
							args: { seatId, expectedVersion: 1, toState: "onboarding", threadId },
							grant: oGrant,
							grantToken: validOwnerToken,
						});
						yield* home.apply({
							requestId: `l2-act-${seatId}`,
							op: "staff_transition",
							args: { seatId, expectedVersion: 2, toState: "active" },
							grant: oGrant,
							grantToken: validOwnerToken,
						});
					}

					const staffHandoverGrant: ProjectGrantClaims = {
						...staffWorkOnlyGrant,
						allowedOps: ["handover"],
					};
					const staffHandoverToken = yield* Effect.promise(() =>
						signProjectGrantToken(staffHandoverGrant, keyPair.privateKey, { algorithm: "ES256" }),
					);
					const pausePeerWithHandover = yield* home.apply({
						requestId: "l2-handover-pause-peer",
						op: "staff_transition",
						args: { seatId: "st_peer", expectedVersion: 3, toState: "paused" },
						grant: staffHandoverGrant,
						grantToken: staffHandoverToken,
					});
					expect(pausePeerWithHandover.status).toBe("refused");
					if (pausePeerWithHandover.status === "refused") {
						expect(pausePeerWithHandover.code).toBe("invalid_grant");
					}

					const pauseSelfWithHandover = yield* home.apply({
						requestId: "l2-handover-pause-self",
						op: "staff_transition",
						args: { seatId: "st_me", expectedVersion: 3, toState: "paused" },
						grant: staffHandoverGrant,
						grantToken: staffHandoverToken,
					});
					expect(pauseSelfWithHandover.status).toBe("refused");
					if (pauseSelfWithHandover.status === "refused") {
						expect(pauseSelfWithHandover.code).toBe("invalid_grant");
					}

					const staffWildcardGrant: ProjectGrantClaims = {
						...staffWorkOnlyGrant,
						allowedOps: ["*"],
					};
					const staffWildcardToken = yield* Effect.promise(() =>
						signProjectGrantToken(staffWildcardGrant, keyPair.privateKey, { algorithm: "ES256" }),
					);
					const charterByStaff = yield* home.apply({
						requestId: "l2-staff-charter",
						op: "project_update_charter",
						args: { text: "Hijacked charter" },
						grant: staffWildcardGrant,
						grantToken: staffWildcardToken,
					});
					expect(charterByStaff.status).toBe("refused");
					if (charterByStaff.status === "refused") {
						expect(charterByStaff.code).toBe("wrong_seat");
					}

					const pausePeerWithWildcard = yield* home.apply({
						requestId: "l2-wildcard-pause-peer",
						op: "staff_transition",
						args: { seatId: "st_peer", expectedVersion: 3, toState: "paused" },
						grant: staffWildcardGrant,
						grantToken: staffWildcardToken,
					});
					expect(pausePeerWithWildcard.status).toBe("refused");
					if (pausePeerWithWildcard.status === "refused") {
						expect(pausePeerWithWildcard.code).toBe("wrong_seat");
					}

					const ownHandoverOk = yield* home.apply({
						requestId: "l2-handover-own-replace",
						op: "staff_transition",
						args: {
							seatId: "st_me",
							expectedVersion: 3,
							toState: "replacing",
							handoverId: "ho_own_1",
							handoverArtifactRef: "art_own_1",
						},
						grant: staffHandoverGrant,
						grantToken: staffHandoverToken,
					});
					expect(ownHandoverOk.status).toBe("ok");
				}),
			),
		);
	});

	test("P1-4: slow observe subscriber with pubSubCapacity=4 never suffers silent drops (backfills contiguously or cursor_reset)", async () => {
		const dir = makePrivateTempDir("hudson-l2-obs-");
		const dbPath = join(dir, "project.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath, { pubSubCapacity: 4 });
					const g = ownerGrant();
					yield* home.apply({
						requestId: "obs-l2-1",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "Backpressure" },
						grant: g,
					});
					yield* home.apply({
						requestId: "obs-l2-2",
						op: "work_create",
						args: { workItemId: "wi_obs_2", title: "Item 2", brief: "Brief 2" },
						grant: g,
					});

					const reachedSeq2 = yield* Deferred.make<void>();
					const releaseConsumer = yield* Deferred.make<void>();
					const expectedTotal = 28;

					const obsFiber = yield* Effect.forkScoped(
						home.observe({ fromSeq: 0, expectedEpoch: 1, callerAudience: ["owner"] }).pipe(
							Stream.tap((frame) =>
								frame.seq === 2
									? Deferred.succeed(reachedSeq2, undefined).pipe(
											Effect.andThen(Deferred.await(releaseConsumer)),
										)
									: Effect.void,
							),
							Stream.take(expectedTotal),
							Stream.runCollect,
						),
					);

					yield* Deferred.await(reachedSeq2);
					for (let seq = 3; seq <= expectedTotal; seq++) {
						yield* home.apply({
							requestId: `obs-l2-${seq}`,
							op: "work_create",
							args: { workItemId: `wi_obs_${seq}`, title: `Item ${seq}`, brief: `Brief ${seq}` },
							grant: g,
						});
					}
					yield* Deferred.succeed(releaseConsumer, undefined);

					const frames = yield* Fiber.join(obsFiber);
					const seqs = Array.from(frames).map((f) => f.seq);
					expect(seqs.length).toBe(expectedTotal);
					for (let i = 0; i < expectedTotal; i++) {
						expect(seqs[i]).toBe(i + 1);
					}
				}),
			),
		);
	});

	test("P1-5, P1-6, P1-8, P2-12: migration freeze covers memory & spaces, failed snapshot rolls back to active, abortHomeMove works, zero leaked activate temp dirs, and Ed25519 release receipts prevent forgery", async () => {
		const dir = makePrivateTempDir("hudson-l2-move-");
		const srcDb = join(dir, "source.sqlite");
		const destWrongDb = join(dir, "dest-wrong.sqlite");
		const destCleanDb = join(dir, "dest-clean.sqlite");
		const moveKey = new Uint8Array(32).fill(0x5a);
		const ed25519Pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);

		let snapshot!: HomeMoveSnapshot;
		let releaseReceipt!: SourceReleaseReceipt;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const src = yield* openProjectHomeScoped(srcDb);
					const g = ownerGrant({ hostId: "host_a" });
					yield* src.apply({
						requestId: "l2-mv-init",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "MoveHardened", homeHostId: "host_a" },
						grant: g,
					});

					const savedTmpdir = process.env.TMPDIR;
					process.env.TMPDIR = join(dir, "definitely-missing-tmp-dir");
					const failedSnapErr = yield* reserveHomeMove(src.connection, {
						migrationId: "mig_fail_snap",
						expectedSourceHostId: "host_a",
						expectedSourceEpoch: 1,
						expectedSourceSeq: 1,
						destinationHostId: "host_b",
						moveKey,
						nowMs: 1000,
					}).pipe(
						Effect.ensuring(
							Effect.sync(() => {
								if (savedTmpdir === undefined) {
									delete process.env.TMPDIR;
								} else {
									process.env.TMPDIR = savedTmpdir;
								}
							}),
						),
						Effect.flip,
					);
					expect("_tag" in failedSnapErr && failedSnapErr._tag).toBe("ProjectStorageError");

					const statusAfterFail = yield* src.connection.readQueryOnly((tx) =>
						tx.get<{ readonly status: string }>("SELECT status FROM project_meta LIMIT 1"),
					);
					expect(statusAfterFail?.status).toBe("active");

					const writeAfterRollback = yield* src.apply({
						requestId: "l2-mv-after-rb",
						op: "work_create",
						args: { workItemId: "wi_after_rb", title: "Still Active", brief: "Not wedged" },
						grant: g,
					});
					expect(writeAfterRollback.status).toBe("ok");

					yield* reserveHomeMove(src.connection, {
						migrationId: "mig_abortable",
						expectedSourceHostId: "host_a",
						expectedSourceEpoch: 1,
						expectedSourceSeq: 2,
						destinationHostId: "host_b",
						moveKey,
						nowMs: 2000,
					});

					const frozenMemErr = yield* writeHomeMemory(src.connection, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "knowledge",
						subject: "Blocked During Move",
						text: "Should fail with wrong_home",
						seat: "owner",
						nowMs: 2100,
					}).pipe(Effect.flip);
					expect("receipt" in frozenMemErr && frozenMemErr.receipt.code).toBe("wrong_home");

					const frozenSpaceErr = yield* executeKeyedSpaceWrite(src.connection, {
						spaceId: "sp_freeze",
						requestKey: "req-sp-freeze",
						sql: "CREATE TABLE items(id INTEGER)",
						nowMs: 2200,
					}).pipe(Effect.flip);
					expect("receipt" in frozenSpaceErr && frozenSpaceErr.receipt.code).toBe("wrong_home");

					const aborted = yield* abortHomeMove(src.connection, {
						migrationId: "mig_abortable",
						expectedEpoch: 1,
						nowMs: 2300,
					});
					expect(aborted.restoredStatus).toBe("active");

					const memAfterAbort = yield* writeHomeMemory(src.connection, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "knowledge",
						subject: "Allowed After Abort",
						text: "Writes resume after abortHomeMove",
						seat: "owner",
						nowMs: 2400,
					});
					expect(memAfterAbort.entry.subject).toBe("Allowed After Abort");

					const spaceAfterAbort = yield* executeKeyedSpaceWrite(src.connection, {
						spaceId: "sp_freeze",
						requestKey: "req-sp-after-abort",
						sql: "CREATE TABLE items(id INTEGER)",
						nowMs: 2500,
					});
					expect(spaceAfterAbort.replayed).toBe(false);

					snapshot = yield* reserveHomeMove(src.connection, {
						migrationId: "mig_ed25519",
						expectedSourceHostId: "host_a",
						expectedSourceEpoch: 1,
						expectedSourceSeq: 3,
						destinationHostId: "host_b",
						moveKey,
						nowMs: 3000,
					});
					const released = yield* releaseSourceHome(src.connection, {
						migrationId: "mig_ed25519",
						expectedEpoch: 1,
						releaseSigningKey: ed25519Pair.privateKey,
						nowMs: 3100,
					});
					releaseReceipt = released.receipt;
					expect(releaseReceipt.signatureAlgorithm).toBe("ed25519");

					const abortAfterReleaseErr = yield* abortHomeMove(src.connection, {
						migrationId: "mig_ed25519",
						expectedEpoch: 1,
						nowMs: 3200,
					}).pipe(Effect.flip);
					expect("receipt" in abortAfterReleaseErr && abortAfterReleaseErr.receipt.code).toBe(
						"stale_state",
					);
				}),
			),
		);

		const beforeActivateDirs = new Set(
			readdirSync(tmpdir()).filter((n) => n.startsWith("hudson-move-activate-")),
		);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const wrongDestHome = yield* openProjectHomeScoped(destWrongDb);
					yield* wrongDestHome.apply({
						requestId: "l2-wrong-dest-init",
						op: "project_init",
						args: { projectId: "proj_01J9OTHERDEST000000000000", name: "OtherDest" },
						grant: ownerGrant({ projectId: "proj_01J9OTHERDEST000000000000" }),
					});

					const forgedPayload = {
						migrationId: snapshot.migrationId,
						projectId: snapshot.projectId,
						sourceHostId: snapshot.sourceHostId,
						sourceEpoch: snapshot.sourceEpoch,
						releasedEpoch: snapshot.sourceEpoch + 1,
						destinationHostId: snapshot.destinationHostId,
						snapshotDigest: snapshot.snapshotDigest,
						releasedAt: 3100,
					};
					const forgedReceipt: SourceReleaseReceipt = {
						...forgedPayload,
						signatureAlgorithm: "hmac-sha256",
						receiptMac: computeReleaseReceiptMac(moveKey, forgedPayload),
					};
					const forgedErr = yield* activateDestinationHome(wrongDestHome.connection, snapshot, {
						nowMs: 3500,
						moveKey,
						releaseVerifyKey: ed25519Pair.publicKey,
						releaseReceipt: forgedReceipt,
					}).pipe(Effect.flip);
					expect("receipt" in forgedErr && forgedErr.receipt.code).toBe("invalid_grant");

					const outOfScopeErr = yield* activateDestinationHome(wrongDestHome.connection, snapshot, {
						nowMs: 3600,
						moveKey,
						releaseVerifyKey: ed25519Pair.publicKey,
						releaseReceipt,
					}).pipe(Effect.flip);
					expect("receipt" in outOfScopeErr && outOfScopeErr.receipt.code).toBe("out_of_scope");

					const leakedAfterFail = readdirSync(tmpdir()).filter(
						(n) => n.startsWith("hudson-move-activate-") && !beforeActivateDirs.has(n),
					);
					expect(leakedAfterFail.length).toBe(0);

					const cleanDest = yield* openProjectDatabase(destCleanDb);
					const activated = yield* activateDestinationHome(cleanDest, snapshot, {
						nowMs: 3700,
						moveKey,
						releaseVerifyKey: ed25519Pair.publicKey,
						releaseReceipt,
					});
					expect(activated.adoptedEpoch).toBe(2);

					const leakedAfterSuccess = readdirSync(tmpdir()).filter(
						(n) => n.startsWith("hudson-move-activate-") && !beforeActivateDirs.has(n),
					);
					expect(leakedAfterSuccess.length).toBe(0);
				}),
			),
		);
	});

	test("P2-9 & P2-11: Space query mode rejects WITH..DELETE, restore journal refuses non-.restore-staged-* sibling, and empty-target expectedProjectId is enforced", async () => {
		const dir = makePrivateTempDir("hudson-l2-p2-");
		const homeDb = join(dir, "project.sqlite");
		const backupDb = join(dir, "backup.sqlite");
		const emptyTargetDb = join(dir, "brand-new-empty.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(homeDb);
					yield* home.apply({
						requestId: "l2-p2-init",
						op: "project_init",
						args: { projectId: TEST_PROJECT_ID, name: "P2Hardened" },
						grant: ownerGrant(),
					});
					yield* executeKeyedSpaceWrite(home.connection, {
						spaceId: "sp_ro",
						requestKey: "sp-ro-1",
						sql: "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES(1, 'keep');",
						nowMs: 1000,
					});
					const cteDeleteErr = yield* queryIsolatedSpace(home.connection, {
						spaceId: "sp_ro",
						sql: "WITH cte AS (SELECT 1) DELETE FROM notes",
					}).pipe(Effect.flip);
					expect("receipt" in cteDeleteErr && cteDeleteErr.receipt.code).toBe("invalid_args");

					const validCteRows = yield* queryIsolatedSpace(home.connection, {
						spaceId: "sp_ro",
						sql: "WITH cte AS (SELECT id, body FROM notes) SELECT * FROM cte",
					});
					expect(validCteRows.length).toBe(1);
					expect(validCteRows[0]?.body).toBe("keep");

					yield* backupDatabase(home.connection, backupDb);
				}),
			),
		);

		const siblingFile = join(dir, "sibling-innocent.sqlite");
		writeFileSync(siblingFile, "DO-NOT-SWAP-ME");
		writeFileSync(
			restoreJournalPath(homeDb),
			JSON.stringify({
				schemaVersion: 1,
				targetPath: homeDb,
				stagedPath: siblingFile,
				mergedOpSeq: 50,
				mergedHomeHostId: "host_primary",
				mergedHomeEpoch: 2,
				tombstoneCount: 0,
				createdAt: 2000,
			}),
		);
		const siblingJournalErr = await Effect.runPromise(
			recoverPendingRestoreJournal(homeDb).pipe(Effect.flip),
		);
		expect(siblingJournalErr.code).toBe("journal_failed");
		expect(existsSync(siblingFile)).toBe(true);
		expect(readFileSync(siblingFile, "utf8")).toBe("DO-NOT-SWAP-ME");

		const emptyTargetMismatchErr = await Effect.runPromise(
			restoreDatabaseWithJournal(emptyTargetDb, backupDb, {
				expectedProjectId: "proj_01J9MISMATCHED0000000000000",
				currentHomeHostId: "host_primary",
				currentHomeEpoch: 1,
				currentOpSeq: 1,
				nowMs: 3000,
			}).pipe(Effect.flip),
		);
		expect(emptyTargetMismatchErr.code).toBe("restore_failed");
		expect(emptyTargetMismatchErr.message).toContain("Cross-project restore refused");
	});

	test("Whole-Phase L3 regressions (P0-2, P1-7, P2): Spaces survive backup/journal-restore/move, retired shared-slug restore recreates mem_page, and freeze blocks all direct wake/outbox writers", async () => {
		const dir = makePrivateTempDir("r3-wp-proj-");
		const srcDir = join(dir, "src");
		const dstDir = join(dir, "dst");
		const restoredDir = dstDir;
		mkdirSync(srcDir, { recursive: true, mode: 0o700 });
		mkdirSync(dstDir, { recursive: true, mode: 0o700 });
		mkdirSync(restoredDir, { recursive: true, mode: 0o700 });
		const srcDb = join(srcDir, "home.sqlite");
		const dstDb = join(dstDir, "home.sqlite");
		const restoredDb = join(restoredDir, "home.sqlite");
		const backupDb = join(dir, "spaces-backup.sqlite");
		const moveKey = new Uint8Array(32).fill(0x5a);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(srcDb);
					yield* home.apply({
						op: "project_init",
						requestId: "req-r3-l3-init",
						args: { projectId: TEST_PROJECT_ID, name: "SpacesSurvive" },
						grant: ownerGrant(),
					});
					yield* executeKeyedSpaceWrite(home.connection, {
						spaceId: "orders_space",
						requestKey: "req-sp-1",
						sql: "CREATE TABLE orders(id INTEGER PRIMARY KEY, sku TEXT); INSERT INTO orders VALUES(1, 'oak-table');",
						nowMs: 1000,
					});
					yield* backupDatabase(home.connection, backupDb);

					const e1 = yield* writeHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "knowledge",
						subject: "Deploy Policy",
						text: "Old deploy policy kept for restore",
						seat: "owner",
						authority: "owner",
						nowMs: 1100,
					});
					const e1Id = e1.entry.id;
					yield* writeHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						action: "retire",
						entryId: e1Id,
						seat: "owner",
						authority: "owner",
						nowMs: 1200,
					});
					const e2 = yield* writeHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						action: "save",
						category: "knowledge",
						subject: "Deploy Policy",
						text: "Newer secret phrase to forget",
						seat: "owner",
						authority: "owner",
						nowMs: 1300,
					});
					const e2Id = e2.entry.id;
					yield* forgetHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						entryId: e2Id,
						nowMs: 1400,
					});
					const restoredMem = yield* writeHomeMemory(home.connection, {
						scope: TEST_PROJECT_ID,
						action: "restore",
						entryId: e1Id,
						seat: "owner",
						authority: "owner",
						nowMs: 1500,
					});
					expect(restoredMem.entry.status).toBe("active");
					const pageRows = yield* home.connection.readQueryOnly((tx) =>
						tx.all<{ readonly id: string; readonly created_at: number }>(
							"SELECT id, created_at FROM mem_page WHERE scope = ?",
							TEST_PROJECT_ID,
						),
					);
					expect(pageRows.length).toBe(1);
					expect(pageRows[0]?.created_at).toBe(restoredMem.entry.updated_at);

					const snap = yield* reserveHomeMove(home.connection, {
						migrationId: "mig-r3-spaces",
						expectedSourceHostId: "host_primary",
						expectedSourceEpoch: 1,
						expectedSourceSeq: 6,
						destinationHostId: "host_dest",
						moveKey,
						nowMs: 2000,
					});
					expect(Object.keys(snap.spacesSnapshots ?? {}).length).toBe(1);

					const targetId = TEST_PROJECT_ID as Parameters<typeof claimWakeBatch>[1]["targetId"];
					const freezeClaimErr = yield* claimWakeBatch(home.connection, {
						targetId,
						wakeClass: "routine",
						nowMs: 2100,
					}).pipe(Effect.flip);
					expect("receipt" in freezeClaimErr && freezeClaimErr.receipt.code).toBe("wrong_home");
					const freezeGroupErr = yield* setEventGroupState(
						home.connection,
						"grp_any",
						"muted",
						2100,
					).pipe(Effect.flip);
					expect("receipt" in freezeGroupErr && freezeGroupErr.receipt.code).toBe("wrong_home");
					const freezeSettleErr = yield* settleWakeBatch(
						home.connection,
						"batch_any",
						"done",
						2100,
					).pipe(Effect.flip);
					expect("receipt" in freezeSettleErr && freezeSettleErr.receipt.code).toBe("wrong_home");
					const freezeOutboxErr = yield* transitionOutboxEffect(
						home.connection,
						"obx_any",
						1,
						"dispatched",
						{ nowMs: 2100 },
					).pipe(Effect.flip);
					expect("receipt" in freezeOutboxErr && freezeOutboxErr.receipt.code).toBe("wrong_home");
					const freezeReconcileErr = yield* reconcileUnknownEffect(
						home.connection,
						"obx_any",
						{ kind: "absent" },
						2100,
					).pipe(Effect.flip);
					expect("receipt" in freezeReconcileErr && freezeReconcileErr.receipt.code).toBe(
						"wrong_home",
					);

					const release = yield* releaseSourceHome(home.connection, {
						migrationId: "mig-r3-spaces",
						expectedEpoch: 1,
						moveKey,
						nowMs: 2200,
					});
					const dstHome = yield* openProjectHomeScoped(dstDb);
					yield* activateDestinationHome(dstHome.connection, snap, {
						moveKey,
						releaseReceipt: release.receipt,
						nowMs: 2300,
					});
					const movedRows = yield* queryIsolatedSpace(dstHome.connection, {
						spaceId: "orders_space",
						sql: "SELECT id, sku FROM orders",
					});
					expect(movedRows.length).toBe(1);
					expect(movedRows[0]?.sku).toBe("oak-table");
				}),
			),
		);

		const staleSpacesDir = join(restoredDir, "spaces");
		mkdirSync(staleSpacesDir, { recursive: true, mode: 0o700 });
		const staleSpacePath = join(staleSpacesDir, "space_postbackup1234567890.sqlite");
		writeFileSync(staleSpacePath, "stale-post-backup-space");
		expect(existsSync(staleSpacePath)).toBe(true);

		const interruptedRestore = await Effect.runPromise(
			restoreDatabaseWithJournal(restoredDb, backupDb, {
				expectedProjectId: TEST_PROJECT_ID,
				currentHomeHostId: "host_dest",
				currentHomeEpoch: 1,
				currentOpSeq: 1,
				nowMs: 3000,
				interruptBeforeSwap: true,
			}),
		);
		expect(interruptedRestore.completed).toBe(false);
		const recovered = await Effect.runPromise(recoverPendingRestoreJournal(restoredDb));
		expect(recovered).toBe(true);
		expect(existsSync(staleSpacePath)).toBe(true);

		const replay = await Effect.runPromise(
			restoreDatabaseWithJournal(restoredDb, backupDb, {
				expectedProjectId: TEST_PROJECT_ID,
				currentHomeHostId: "host_dest",
				currentHomeEpoch: 2,
				currentOpSeq: interruptedRestore.mergedOpSeq,
				nowMs: 3001,
				interruptAfterRenameBeforeCleanup: true,
			}),
		);
		expect(replay.completed).toBe(false);
		const secondRecovery = await Effect.runPromise(recoverPendingRestoreJournal(restoredDb));
		expect(secondRecovery).toBe(true);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const restoredHome = yield* openProjectHomeScoped(restoredDb);
					const restoredRows = yield* queryIsolatedSpace(restoredHome.connection, {
						spaceId: "orders_space",
						sql: "SELECT id, sku FROM orders",
					});
					expect(restoredRows.length).toBe(1);
					expect(restoredRows[0]?.sku).toBe("oak-table");
				}),
			),
		);
	});
});
