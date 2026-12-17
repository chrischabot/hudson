import { describeArtifact, readArtifact } from "@hudson/project/artifacts";
import { RefusalSignal } from "@hudson/project/refusals";
import { orchestratorOf } from "@hudson/project/review-dispatch";
import {
	acceptChanges,
	changeBrief,
	heldReason,
	homeJobs,
	type JobRow,
	jobRows,
	jobView,
	lineage,
	missionOutcome,
	notesOn,
	reviewOf,
	settleJob,
	writeNote,
} from "@hudson/project/reviews";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import type { SspParams } from "@hudson/protocol/ssp";
import type { Artifact, ReviewJob } from "@hudson/protocol/ssp/review";
import { isUuidv7 } from "@hudson/shared/identity";
import type { SqliteConnection, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { admitDeliverySync } from "../deliveries.ts";
import { HostCallError } from "../errors.ts";
import {
	pageArtifact,
	readThreadPage,
	type ThreadHistory,
	type ThreadPage,
	threadHistory,
	threadOutcome,
} from "../inbox/thread-pages.ts";
import { contracted, type SspCall, type SspDeps, type SspHandlers } from "./context.ts";
import { applyAtHome, versionGone as missing } from "./review-apply.ts";

const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

const refused = (error: { readonly message: string; readonly cause?: unknown }) => {
	const { cause } = error;
	if (cause instanceof HostCallError) return cause;
	if (cause instanceof RefusalSignal)
		return new HostCallError({
			code: cause.receipt.code === "invalid_args" ? "invalid" : "conflict",
			message: cause.receipt.detail,
		});
	return new HostCallError({ code: "unavailable", message: error.message });
};
const isThread = (source: string) => source.startsWith("thr_");

interface ThreadReview {
	readonly artifact: Artifact;
	readonly pages: readonly ThreadPage[];
	readonly jobs: readonly ReviewJob[];
}

export const makeReviewHandlers = (deps: SspDeps): SspHandlers => {
	const { identity, missionHome, publisher, store } = deps;
	const ownerOf = (call: SspCall) => {
		const principal = (call.req as { readonly principalId?: unknown }).principalId;
		return typeof principal === "string" && principal.length > 0 ? principal : identity.principalId;
	};
	const changed = (nowMs: number) =>
		publisher.publish("host:threads", { kind: "inbox.changed" }, { nowMs });

	const atHome = <A>(
		source: string,
		work: (db: SqliteConnection) => Effect.Effect<A, { readonly message: string }>,
	) =>
		Effect.gen(function* () {
			const route = yield* missionHome
				.homeRoute(source)
				.pipe(Effect.mapError((error) => refused(error)));
			if (route === null) return yield* missing();
			if (route.homeHostId !== identity.hostId)
				return yield* new HostCallError({
					code: "unavailable",
					message: "This project lives on another machine.",
				});
			return yield* missionHome
				.maintenanceConnection(source, work)
				.pipe(Effect.mapError((error) => refused(error)));
		});

	const threadJobs = (threadId: string, owner: string, history: ThreadHistory) =>
		store
			.read((tx) => {
				return jobRows(tx, owner, threadId).map((row) => {
					const delivery = tx.get<{ state: string }>(
						"SELECT state FROM deliveries WHERE thread_id=? AND request_id=?",
						threadId,
						row.job_id,
					);
					const delivered =
						delivery !== undefined && !["pending", "held", "handed"].includes(delivery.state);
					return jobView(row, threadOutcome(row, { history, delivered }));
				});
			})
			.pipe(Effect.mapError(mapStoreErr));

	const threadReview = (threadId: string, digest: string, owner: string) =>
		Effect.gen(function* () {
			const history = yield* threadHistory(deps, threadId);
			const { pages } = history;
			const page = pages.find((candidate) => candidate.digest === digest);
			if (page === undefined) return yield* missing();
			const jobs = yield* threadJobs(threadId, owner, history);
			return { artifact: pageArtifact(threadId, page), pages, jobs } satisfies ThreadReview;
		});

	const jobAfter = (source: string, owner: string, jobId: string) =>
		Effect.gen(function* () {
			const jobs = isThread(source)
				? yield* threadJobs(source, owner, yield* threadHistory(deps, source))
				: yield* atHome(source, (db) => db.readQueryOnly((tx) => homeJobs(tx, owner, source)));
			const job = jobs.find((candidate) => candidate.jobId === jobId);
			return job === undefined ? yield* missing() : { job };
		});

	const open = (source: string, digest: string) =>
		isThread(source)
			? Effect.gen(function* () {
					const { pages } = yield* threadHistory(deps, source);
					const page = pages.find((candidate) => candidate.digest === digest);
					if (page === undefined) return yield* missing();
					const bytes = yield* readThreadPage(deps, source, page);
					return { artifact: { ...pageArtifact(source, page), bytes: bytes.byteLength }, bytes };
				})
			: atHome(source, (db) => db.readQueryOnly((tx) => readArtifact(tx, digest))).pipe(
					Effect.flatMap((found) =>
						found === undefined
							? Effect.fail(missing())
							: Effect.succeed({
									artifact: describeArtifact(source, found),
									bytes: found.bytes,
								}),
					),
				);

	const sendToThread = (
		tx: SqliteSyncTx,
		owner: string,
		row: JobRow,
		local: boolean,
		now: number,
	) => {
		const thread = tx.get<{ placement_epoch: number }>(
			"SELECT placement_epoch FROM threads WHERE thread_id=?",
			row.source,
		);
		if (!thread) throw missing();
		admitDeliverySync(
			tx,
			{
				threadId: row.source,
				requestId: row.job_id,
				kind: "input",
				sender: { type: "device", id: owner, ...(local ? { localOwner: true } : {}) },
				payload: {
					content: [{ type: "text", text: changeBrief(row) }],
					data: { settlementReceipt: false },
					uploads: [],
					whenBusy: "followUp",
				},
				placementEpoch: thread.placement_epoch,
				interactive: true,
			},
			now,
		);
	};

	return {
		"artifact.list": contracted((call) =>
			Effect.gen(function* () {
				const { source } = call.params as SspParams<"artifact.list">;
				const { pages } = yield* threadHistory(deps, source);
				const latest = new Map(pages.map((page) => [page.title, page]));
				return {
					artifacts: [...latest.values()].slice(-3).map((page) => {
						const { digest, kind, name, title } = pageArtifact(source, page);
						return { source, digest, kind, name, title };
					}),
				};
			}),
		),
		"artifact.open": contracted((call) =>
			Effect.gen(function* () {
				const { source, digest } = call.params as SspParams<"artifact.open">;
				const { artifact, bytes } = yield* open(source, digest);
				const shown = artifact.kind !== "file" && artifact.bytes <= PREVIEW_MAX_BYTES;
				return { artifact, data: shown ? base64UrlEncode(bytes) : null };
			}),
		),
		"review.get": contracted((call) =>
			Effect.gen(function* () {
				const { source, digest } = call.params as SspParams<"review.get">;
				const owner = ownerOf(call);
				if (isThread(source)) {
					const { artifact, jobs, pages } = yield* threadReview(source, digest, owner);
					const chain = lineage(jobs, digest);
					const notes = yield* store
						.read((tx) => notesOn(tx, owner, source, chain))
						.pipe(Effect.mapError(mapStoreErr));
					return {
						artifact,
						versions: pages
							.filter((page) => chain.includes(page.digest))
							.map((page) => pageArtifact(source, page)),
						notes,
						jobs: jobs.filter((job) => chain.includes(job.base)),
						team: "this conversation",
						held: heldReason(jobs, digest),
					};
				}
				const found = yield* atHome(source, (db) =>
					db.readQueryOnly((tx) => {
						const review = reviewOf(tx, owner, source, digest);
						return review && { ...review, ready: orchestratorOf(tx, source) !== undefined };
					}),
				);
				if (!found) return yield* missing();
				const { ready, ...review } = found;
				return {
					...review,
					team: "my agents",
					held: review.held ?? (ready ? null : "Your agents aren’t ready on this project yet."),
				};
			}),
		),
		"review.note": contracted((call) =>
			Effect.gen(function* () {
				const change = call.params as SspParams<"review.note">;
				const { digest, source } = change;
				const owner = ownerOf(call);
				const note = isThread(source)
					? yield* Effect.gen(function* () {
							if (change.state !== "removed") yield* threadReview(source, digest, owner);
							return yield* store
								.write((tx, now) => writeNote(tx, owner, change, now))
								.pipe(Effect.mapError((error) => refused(error)));
						})
					: yield* atHome(source, (db) =>
							db.writeImmediate((tx) => {
								if (change.state !== "removed" && !readArtifact(tx, digest)) throw missing();
								return writeNote(tx, owner, change, call.nowMs);
							}),
						);
				return { note };
			}),
		),
		"review.apply": contracted((call) =>
			Effect.gen(function* () {
				const { digest, notes, source } = call.params as SspParams<"review.apply">;
				const owner = ownerOf(call);
				const jobId = call.reqId;
				if (!isUuidv7(jobId))
					return yield* new HostCallError({
						code: "invalid",
						message: "This request needs a stable request ID.",
					});
				const request = { jobId, source, notes };
				if (isThread(source)) {
					const { artifact, jobs } = yield* threadReview(source, digest, owner);
					yield* store
						.write((tx, now) => {
							const { created, row } = acceptChanges(
								tx,
								owner,
								{ ...request, artifact, missionId: null },
								heldReason(jobs, digest),
								now,
							);
							if (!created) return;
							for (const job of jobs)
								if (job.output === digest && job.state === "returned")
									settleJob(tx, job, "revised", now);
							sendToThread(tx, owner, row, call.req.isOwnerSocket === true, now);
						})
						.pipe(Effect.mapError((error) => refused(error)));
					deps.triggerDeliveryWake();
				} else {
					yield* atHome(source, (db) =>
						db.writeImmediate((tx) =>
							applyAtHome(tx, { ...request, digest, owner, hostId: identity.hostId }, call.nowMs),
						),
					);
					deps.onMissionWake?.(source);
				}
				changed(call.nowMs);
				return yield* jobAfter(source, owner, jobId);
			}),
		),
		"review.resolve": contracted((call) =>
			Effect.gen(function* () {
				const { jobId, output, source, verdict } = call.params as SspParams<"review.resolve">;
				const owner = ownerOf(call);
				const { job } = yield* jobAfter(source, owner, jobId);
				const decide = (tx: SqliteSyncTx, current: ReviewJob, now: number) => {
					if (current.state === verdict && current.output === output) return;
					const open = current.state === "returned" || current.state === "stopped";
					if (!open || current.output !== output || (verdict === "accepted" && output === null))
						throw new HostCallError({
							code: "conflict",
							message: "This changed since you opened it. Look at the latest version first.",
						});
					settleJob(tx, current, verdict, now);
				};
				yield* isThread(source)
					? store
							.write((tx, now) => decide(tx, job, now))
							.pipe(Effect.mapError((error) => refused(error)))
					: atHome(source, (db) =>
							db.writeImmediate((tx) => {
								const row = jobRows(tx, owner, source).find((found) => found.job_id === jobId);
								if (!row) throw missing();
								decide(tx, jobView(row, missionOutcome(tx, row)), call.nowMs);
							}),
						);
				changed(call.nowMs);
				return yield* jobAfter(source, owner, jobId);
			}),
		),
	};
};
