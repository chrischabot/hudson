import type {
	BpCallOutcome,
	BpWebsiteCallParams,
	WebsiteJobState,
	WebsiteProgram,
	WebsiteValueRef,
} from "@hudson/protocol/bp";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { compileJsonSchema } from "@hudson/protocol/json-schema-runtime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { BrowserEngineService } from "./browser/types.ts";
import { type BrokerFault, brokerPreEffectFault, makeRecordId } from "./errors.ts";
import type { BrokerLedgerService } from "./ledger.ts";
import { websiteBrowser } from "./website-browser.ts";
import { makeWebsiteCatalogue } from "./website-catalogue.ts";

const WEBSITE_MAX_OBSERVATION_MISSES = 5;

type WebsiteEffectState =
	| "none"
	| "prepared"
	| "submitted"
	| "confirmed"
	| "not_applied"
	| "unknown"
	| "partially_applied";

type WebsiteObservationResult =
	| {
			readonly kind: "confirmed";
			readonly detail: string;
			readonly outputs?: Readonly<Record<string, unknown>>;
	  }
	| { readonly kind: "not_applied"; readonly detail: string }
	| { readonly kind: "missing"; readonly detail: string };

export interface WebsiteExecutorPort {
	readonly prepareStep?: (input: {
		readonly stepIndex: number;
		readonly submit: boolean;
	}) => Effect.Effect<void, { readonly lostAfterSend: boolean; readonly message: string }>;
	readonly close?: () => Effect.Effect<void, BrokerFault>;
	readonly runStep: (input: {
		readonly jobId: string;
		readonly stepIndex: number;
		readonly op: string;
		readonly resolvedUrl?: string;
		readonly resolvedValue?: string;
		readonly expectedText?: string;
		readonly expectedUrl?: string;
		readonly submit: boolean;
	}) => Effect.Effect<
		{
			readonly ok: boolean;
			readonly detail?: string;
			readonly outputs?: Readonly<Record<string, unknown>>;
		},
		{ readonly lostAfterSend: boolean; readonly message: string }
	>;
	readonly observeReconcile: (input: {
		readonly jobId: string;
		readonly url: string;
		readonly expectedText: string;
	}) => Effect.Effect<WebsiteObservationResult>;
}

interface WebsiteJobSnapshot {
	readonly warning?: string;
	readonly jobId: string;
	readonly outputs?: Readonly<Record<string, unknown>>;
	readonly threadId: string;
	readonly callId: string;
	readonly operation: string;
	readonly version: number;
	readonly jobState: WebsiteJobState;
	readonly effectState: WebsiteEffectState;
	readonly attempts: number;
	readonly misses: number;
	readonly evidence: {
		readonly digest: string;
		readonly observations: readonly {
			readonly at: number;
			readonly kind: string;
			readonly detail: string;
		}[];
		readonly submittedAt?: number;
		readonly submittedStep?: number;
	};
}

export interface WebsiteEngineService {
	readonly call: (
		params: typeof BpWebsiteCallParams.Type,
		fromTool?: boolean,
	) => Effect.Effect<BpCallOutcome, BrokerFault>;
	readonly getJob: (jobId: string) => Effect.Effect<WebsiteJobSnapshot | undefined>;
}

export class WebsiteEngine extends Context.Service<WebsiteEngine, WebsiteEngineService>()(
	"@hudson/broker/WebsiteEngine",
) {}

function resolveWebsiteValue(
	ref: typeof WebsiteValueRef.Type,
	input: Readonly<Record<string, unknown>>,
): string {
	if ("literal" in ref) return ref.literal;
	if ("slot" in ref) {
		const v = input[ref.slot];
		return typeof v === "string" ? v : v === undefined ? "" : String(v);
	}
	return ref.template.replace(/\{\{|\}\}|\{([A-Za-z][A-Za-z0-9_]*)\}/gu, (match, key?: string) =>
		match === "{{" ? "{" : match === "}}" ? "}" : String(input[key ?? ""] ?? ""),
	);
}

const json = Schema.decodeUnknownSync(Schema.Json);

function makeOutcome(
	structured: Record<string, unknown>,
	isError = false,
	text?: string,
): BpCallOutcome {
	return {
		state: "completed",
		content: [{ type: "text", text: text ?? JSON.stringify(structured) }],
		structured: json(structured),
		isError,
		untrusted: true,
	};
}

export function makeInMemoryWebsiteExecutor(hooks?: {
	readonly onStep?: WebsiteExecutorPort["runStep"];
	readonly onObserve?: WebsiteExecutorPort["observeReconcile"];
}): WebsiteExecutorPort {
	return {
		runStep: (input) =>
			hooks?.onStep
				? hooks.onStep(input)
				: Effect.succeed({ ok: true, detail: `Executed ${input.op}` }),
		observeReconcile: (input) =>
			hooks?.onObserve
				? hooks.onObserve(input)
				: Effect.succeed({ kind: "confirmed", detail: `Observed ${input.expectedText}` }),
	};
}

interface JobRow {
	job_id: string;
	thread_id: string;
	call_id: string;
	operation: string;
	version: number;
	job_state: WebsiteJobState;
	effect_state: WebsiteEffectState;
	attempts: number;
	misses: number;
	input_json: string;
	evidence_json: string;
	result_json: string | null;
}
interface Evidence {
	digest: string;
	request: string;
	observations: { at: number; kind: string; detail: string }[];
	submittedAt?: number;
	submittedStep?: number;
}
const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
function snapshot(row: JobRow): WebsiteJobSnapshot {
	const evidence: Evidence = JSON.parse(row.evidence_json);
	const warning = evidence.observations.findLast(
		(event) => event.kind === "cleanup_failed",
	)?.detail;
	return {
		...(warning ? { warning } : {}),
		jobId: row.job_id,
		threadId: row.thread_id,
		callId: row.call_id,
		operation: row.operation,
		version: row.version,
		jobState: row.job_state,
		effectState: row.effect_state,
		attempts: row.attempts,
		misses: row.misses,
		evidence,
		...(row.result_json !== null ? { outputs: JSON.parse(row.result_json) } : {}),
	};
}
function receipt(row: JobRow, extra: Record<string, unknown> = {}) {
	const job = snapshot(row);
	return makeOutcome(
		{ ...job, job_id: job.jobId, ...extra },
		job.jobState === "failed" || job.jobState === "needs_action" || job.jobState === "recovering",
	);
}
const terminal = (state: WebsiteJobState) =>
	state === "succeeded" || state === "canceled" || state === "failed";
const rejected = (reason: string, message: string) =>
	brokerPreEffectFault("invalid", { reason }, message);
function inputValid(program: WebsiteProgram, value: Record<string, unknown>) {
	if (!compileJsonSchema(program.input_schema).validate(value).ok) return false;
	return program.steps.every(
		(step) =>
			!(step.op === "fill" || step.op === "select") ||
			!("slot" in step.value) ||
			(Object.hasOwn(value, step.value.slot) &&
				["boolean", "number", "string"].includes(typeof value[step.value.slot])),
	);
}

export function makeWebsiteEngine(
	ledger: BrokerLedgerService,
	key: Uint8Array,
	browser: BrowserEngineService,
	executor?: WebsiteExecutorPort,
): Effect.Effect<WebsiteEngineService, BrokerFault> {
	return Effect.gen(function* () {
		const catalogue = makeWebsiteCatalogue(ledger, key, executor !== undefined);
		const rowOf = (jobId: string) =>
			ledger.db
				.query<JobRow, [string]>("SELECT * FROM broker_website_job WHERE job_id=?")
				.get(jobId);
		const requireRow = (jobId: string, threadId: string) =>
			Effect.gen(function* () {
				const row = rowOf(jobId);
				if (!row) return yield* Effect.fail(brokerPreEffectFault("not_found", { jobId }));
				if (row.thread_id !== threadId)
					return yield* Effect.fail(
						brokerPreEffectFault("denied", { jobId, reason: "job_owned_by_another_thread" }),
					);
				return row;
			});
		const getJob: WebsiteEngineService["getJob"] = (jobId) =>
			Effect.sync(() => {
				const row = rowOf(jobId);
				return row ? snapshot(row) : undefined;
			});
		const active = new Set<string>();
		yield* ledger.withTx((db) => {
			db.run(`UPDATE broker_website_job SET job_state=CASE WHEN effect_state='submitted' THEN 'recovering' ELSE 'needs_action' END,
				effect_state=CASE WHEN effect_state='submitted' THEN 'unknown' ELSE effect_state END WHERE job_state='running'`);
		});

		const commit = (
			row: JobRow,
			evidence: Evidence,
			jobState: WebsiteJobState,
			effectState: WebsiteEffectState,
			options?: { outputs?: Readonly<Record<string, unknown>>; misses?: number },
		) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				yield* ledger.withTx((db) => {
					db.query(`UPDATE broker_website_job SET job_state=?,effect_state=?,evidence_json=?,result_json=?,misses=?,updated_at=?
					WHERE job_id=? AND job_state=? AND effect_state=? AND misses=?`).run(
						jobState,
						effectState,
						JSON.stringify(evidence),
						options?.outputs ? JSON.stringify(options.outputs) : null,
						options?.misses ?? row.misses,
						now,
						row.job_id,
						row.job_state,
						row.effect_state,
						row.misses,
					);
				});
				return yield* requireRow(row.job_id, row.thread_id);
			});

		const reconcile = (row: JobRow) =>
			Effect.gen(function* () {
				const jobId = row.job_id;
				if (terminal(row.job_state) || active.has(jobId)) return receipt(row);
				const evidence: Evidence = JSON.parse(row.evidence_json);
				if (evidence.submittedAt === undefined && row.effect_state !== "unknown")
					return receipt(row, { reason: "nothing_submitted" });
				const revision = yield* catalogue.read(row.thread_id, row.operation, row.version);
				if (revision.digest !== evidence.digest)
					return yield* Effect.fail(
						brokerPreEffectFault("conflict", { reason: "website_revision_mismatch" }),
					);
				const program = revision.program;
				const now = yield* Clock.currentTimeMillis;
				if (!program.reconcile) {
					if (!evidence.observations.some((item) => item.kind === "absent_recipe"))
						evidence.observations.push({
							at: now,
							kind: "absent_recipe",
							detail: "No reconciliation was recorded. Owner action is required.",
						});
					return receipt(yield* commit(row, evidence, "needs_action", "unknown"), {
						reason: "absent_reconcile_recipe",
					});
				}
				const input = JSON.parse(row.input_json);
				const url = resolveWebsiteValue(program.reconcile.url, input);
				const expectedText = resolveWebsiteValue(program.reconcile.text, input);
				const runner = executor ?? websiteBrowser(browser, row.thread_id, jobId, program);
				const obs = yield* runner
					.observeReconcile({ jobId, url, expectedText })
					.pipe(Effect.ensuring(cleanup(runner, evidence)));
				evidence.observations.push({ at: now, kind: obs.kind, detail: obs.detail });
				if (
					obs.kind === "confirmed" &&
					compileJsonSchema(program.output_schema).validate(obs.outputs ?? {}).ok
				) {
					return receipt(
						yield* commit(row, evidence, "succeeded", "confirmed", { outputs: obs.outputs ?? {} }),
						{ detail: obs.detail },
					);
				}
				if (obs.kind === "not_applied")
					return receipt(yield* commit(row, evidence, "failed", "not_applied"), {
						detail: obs.detail,
					});
				const misses = row.misses + 1;
				const next = misses >= WEBSITE_MAX_OBSERVATION_MISSES ? "needs_action" : "recovering";
				return receipt(yield* commit(row, evidence, next, "unknown", { misses }), {
					detail: obs.detail,
				});
			});

		const finished = (job: JobRow, extra: Record<string, unknown> = {}) => ({ job, extra });
		const perform = (
			runner: WebsiteExecutorPort,
			job: JobRow,
			program: WebsiteProgram,
			input: Record<string, unknown>,
			evidence: Evidence,
		) =>
			Effect.gen(function* () {
				const jobId = job.job_id;
				let row = job;
				const outputs: Record<string, unknown> = Object.create(null);
				const fail = (index: number, message: string, lostAfterSend: boolean) =>
					Effect.gen(function* () {
						const submitted = evidence.submittedAt !== undefined || lostAfterSend;
						const after = yield* requireRow(jobId, job.thread_id);
						if (terminal(after.job_state)) return finished(after);
						evidence.observations.push({
							at: yield* Clock.currentTimeMillis,
							kind: "failed",
							detail: message,
						});
						const next = submitted ? (program.reconcile ? "recovering" : "needs_action") : "failed";
						return finished(
							yield* commit(after, evidence, next, submitted ? "unknown" : "not_applied"),
							{ step: index, message },
						);
					});
				for (const [stepIndex, step] of program.steps.entries()) {
					row = yield* requireRow(jobId, job.thread_id);
					if (row.job_state !== "running") return finished(row);
					const submit =
						program.submit === stepIndex || (step.op === "click" && step.submit === true);
					if (runner.prepareStep) {
						const pre = yield* Effect.result(runner.prepareStep({ stepIndex, submit }));
						if (pre._tag === "Failure")
							return yield* fail(stepIndex, pre.failure.message, pre.failure.lostAfterSend);
					}
					const at = yield* Clock.currentTimeMillis;
					evidence.observations.push({ at, kind: "prepared", detail: `${stepIndex} ${step.op}` });
					if (submit) {
						evidence.submittedAt = at;
						evidence.submittedStep = stepIndex;
					}
					row = yield* commit(row, evidence, "running", submit ? "submitted" : row.effect_state);
					if (row.job_state !== "running") return finished(row);
					const result = yield* Effect.result(
						runner.runStep({
							jobId,
							stepIndex,
							op: step.op,
							submit,
							...(step.op === "navigate"
								? { resolvedUrl: resolveWebsiteValue(step.url, input) }
								: {}),
							...(step.op === "fill" || step.op === "select"
								? { resolvedValue: resolveWebsiteValue(step.value, input) }
								: {}),
							...(program.confirm
								? { expectedText: resolveWebsiteValue(program.confirm.text, input) }
								: {}),
							...(program.confirm?.url
								? { expectedUrl: resolveWebsiteValue(program.confirm.url, input) }
								: {}),
						}),
					);
					if (result._tag === "Failure")
						return yield* fail(stepIndex, result.failure.message, result.failure.lostAfterSend);
					if (!result.success.ok)
						return yield* fail(
							stepIndex,
							result.success.detail ?? "The website rejected the action.",
							false,
						);
					if (result.success.outputs) Object.assign(outputs, result.success.outputs);
					evidence.observations.push({
						at: yield* Clock.currentTimeMillis,
						kind: "completed",
						detail: `${stepIndex} ${step.op}`,
					});
				}
				if (!compileJsonSchema(program.output_schema).validate(outputs).ok)
					return yield* fail(
						program.steps.length,
						"The website output did not match its declared schema.",
						false,
					);
				return finished(yield* commit(row, evidence, "succeeded", "confirmed", { outputs }));
			});

		const run = (
			params: typeof BpWebsiteCallParams.Type,
			args: Record<string, unknown>,
			now: number,
		) =>
			Effect.gen(function* () {
				const { threadId, callId } = params;
				const operation = typeof args.operation === "string" ? args.operation : "";
				if (!operation || (args.input !== undefined && !record(args.input)))
					return yield* Effect.fail(
						rejected("invalid_operation", "Expected an operation and an input object."),
					);
				if (
					args.account !== undefined ||
					args.payment !== undefined ||
					args.release_at !== undefined ||
					(args.target !== undefined && args.target !== "isolated")
				)
					return yield* Effect.fail(
						rejected(
							"unsupported_run_options",
							"Run in an isolated browser. A recording cannot authorize a payment, another account or delayed release.",
						),
					);
				const request = sha256Hex(canonicalJson(args));
				const findReplay = () =>
					ledger.db
						.query<JobRow, [string, string]>(
							"SELECT * FROM broker_website_job WHERE thread_id=? AND call_id=?",
						)
						.get(threadId, callId);
				const replay = (row: JobRow) =>
					Effect.gen(function* () {
						const evidence: Evidence = JSON.parse(row.evidence_json);
						if (evidence.request !== request)
							return yield* Effect.fail(
								brokerPreEffectFault("conflict", { reason: "job_request_changed" }),
							);
						return receipt(row);
					});
				const previous = findReplay();
				if (previous) return yield* replay(previous);
				const { program, version, digest } = yield* catalogue.read(
					threadId,
					operation,
					args.version,
				);
				const input = record(args.input) ? args.input : {};
				if (!inputValid(program, input))
					return yield* Effect.fail(
						rejected("invalid_job_input", "The input does not match the published schema."),
					);
				const jobId = makeRecordId("wjob", threadId, callId, operation);
				const evidence: Evidence = { digest, request, observations: [] };
				const existing = yield* ledger.withTx((db) => {
					const concurrent = findReplay();
					if (concurrent) return concurrent;
					db.query(`INSERT INTO broker_website_job(job_id,thread_id,call_id,operation,version,job_state,effect_state,attempts,misses,input_json,evidence_json,updated_at)
				VALUES(?,?,?,?,?,'running','prepared',1,0,?,?,?)`).run(
						jobId,
						threadId,
						callId,
						operation,
						version,
						canonicalJson(input),
						JSON.stringify(evidence),
						now,
					);
					return undefined;
				});
				if (existing) return yield* replay(existing);
				const runner = executor ?? websiteBrowser(browser, threadId, jobId, program);
				const row = yield* requireRow(jobId, threadId);
				active.add(jobId);
				return yield* Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						const completed = yield* Effect.exit(
							restore(perform(runner, row, program, input, evidence)),
						);
						yield* cleanup(runner, evidence);
						const event = evidence.observations.at(-1);
						if (event?.kind === "cleanup_failed") {
							yield* ledger.withTx((db) => {
								db.query(
									"UPDATE broker_website_job SET evidence_json=json_insert(evidence_json,'$.observations[#]',json(?)),updated_at=max(updated_at,?) WHERE job_id=? AND thread_id=?",
								).run(JSON.stringify(event), event.at, jobId, threadId);
							});
						}
						if (completed._tag === "Failure") return yield* Effect.failCause(completed.cause);
						const { job, extra } = completed.value;
						return receipt(
							event?.kind === "cleanup_failed" ? yield* requireRow(jobId, threadId) : job,
							extra,
						);
					}),
				).pipe(Effect.ensuring(Effect.sync(() => active.delete(jobId))));
			});
		function cleanup(runner: WebsiteExecutorPort, evidence: Evidence) {
			if (!runner.close) return Effect.void;
			return Effect.suspend(runner.close).pipe(
				Effect.catch(() =>
					Effect.gen(function* () {
						evidence.observations.push({
							at: yield* Clock.currentTimeMillis,
							kind: "cleanup_failed",
							detail:
								"The website session did not close. Check browser_sessions and retry browser_close.",
						});
					}),
				),
			);
		}
		const call: WebsiteEngineService["call"] = (params, fromTool = false) =>
			Effect.gen(function* () {
				const args = record(params.args) ? params.args : {};
				const now = yield* Clock.currentTimeMillis;
				const threadId = params.threadId;
				switch (params.tool) {
					case "website_search":
						return makeOutcome(yield* catalogue.search(threadId, args));
					case "website_build":
						return makeOutcome(yield* catalogue.build(threadId, args));
					case "website_publish":
						return makeOutcome(yield* catalogue.publish(threadId, args, now, fromTool));
					case "website_run":
						return yield* run(params, args, now);
					case "website_jobs": {
						const rows = ledger.db.query<
							JobRow,
							[string, string | null, string | null, string | null, string | null]
						>(
							"SELECT * FROM broker_website_job WHERE thread_id=? AND (? IS NULL OR job_id=?) AND (? IS NULL OR job_state=?) ORDER BY updated_at DESC,rowid DESC",
						);
						const id = typeof args.job_id === "string" ? args.job_id : null;
						const state = typeof args.state === "string" ? args.state : null;
						return makeOutcome({
							jobs: rows
								.all(threadId, id, id, state, state)
								.map((row) => ({ ...snapshot(row), job_id: row.job_id })),
						});
					}
					case "website_cancel":
					case "website_reconcile": {
						const jobId = args.job_id ?? args.jobId;
						if (typeof jobId !== "string" || !jobId)
							return yield* Effect.fail(
								rejected("missing_job_id", "Specify the job_id returned by website_run."),
							);
						const job = yield* requireRow(jobId, threadId);
						if (params.tool === "website_reconcile") return yield* reconcile(job);
						if (terminal(job.job_state)) return receipt(job);
						const pending = job.effect_state === "submitted" || job.effect_state === "unknown";
						return receipt(
							yield* commit(
								job,
								JSON.parse(job.evidence_json),
								pending ? "cancel_requested" : "canceled",
								pending ? job.effect_state : "not_applied",
							),
						);
					}
					default:
						return yield* Effect.fail(brokerPreEffectFault("not_found", { tool: params.tool }));
				}
			});
		return { call, getJob };
	});
}
