import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import { sspMethodTable } from "@hudson/protocol/ssp";
import {
	type DiagnosticBundleError,
	diagnosticBundleCalls,
	diagnosticFileCalls,
} from "@hudson/telemetry/bundle";
import type { DoctorError, DoctorRow } from "@hudson/telemetry/doctor";
import type { ObservabilityError } from "@hudson/telemetry/observations";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError, type HostCallErrorCode } from "../errors.ts";
import type { HostTelemetry } from "../telemetry.ts";
import {
	ownerOnly,
	type SspCall,
	type SspDeps,
	type SspHandler,
	type SspHandlers,
} from "./context.ts";
import { LIVE_DOCTOR_CODES, liveDoctorFindings } from "./doctor-findings.ts";

const NO_BODY = new Uint8Array(0);

const BUNDLE_CODES: Readonly<Record<DiagnosticBundleError["code"], HostCallErrorCode>> = {
	invalid_selection: "invalid",
	invalid_range: "invalid",
	consent_mismatch: "invalid",
	size_limit_exceeded: "too_large",
	integrity_failed: "unavailable",
	not_found: "not_found",
	unauthorized: "forbidden",
	storage_failed: "unavailable",
};

const bundleError = (error: DiagnosticBundleError) =>
	new HostCallError({ code: BUNDLE_CODES[error.code], message: error.message });

const telemetryError = (error: ObservabilityError | DoctorError) =>
	new HostCallError({ code: "unavailable", message: error.message });

const decodeParams = <M extends keyof typeof sspMethodTable>(method: M, params: unknown) =>
	Effect.try({
		try: () =>
			Schema.decodeUnknownSync(sspMethodTable[method].params as Schema.Decoder<unknown, never>)(
				params,
			) as Record<string, unknown>,
		catch: (error) =>
			new HostCallError({
				code: "invalid",
				message: error instanceof Error ? error.message : String(error),
			}),
	});

const isoMs = (value: unknown): number | undefined =>
	typeof value === "string" ? Date.parse(value) : undefined;

const window = (params: Record<string, unknown>) => {
	const fromMs = isoMs(params.from);
	const toMs = isoMs(params.to);
	return {
		...(fromMs !== undefined ? { fromMs } : {}),
		...(toMs !== undefined ? { toMs } : {}),
		...(typeof params.limit === "number" ? { limit: params.limit } : {}),
	};
};

interface HarnessProblemRecord {
	readonly category: string;
	readonly summary: string;
	readonly toolName: string;
	readonly blocking: boolean;
	readonly createdMs: number;
}

interface ToolFailureRow {
	readonly tool: string;
	readonly errorClass: string;
	readonly count: number;
}

const readThreadProblemsSync = (
	dbPath: string,
	sinceMs: number,
	redact: (text: string) => string,
): readonly HarnessProblemRecord[] => {
	if (!existsSync(dbPath)) return [];
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true, create: false });
		db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 200;");
		const rows = db
			.query<{ readonly created_ms: number; readonly payload_json: string }, [number]>(
				"SELECT created_ms, payload_json FROM thread_entries WHERE kind = 'notice' AND search_text LIKE 'harness_problem:%' AND created_ms >= ? ORDER BY created_ms DESC LIMIT 200",
			)
			.all(sinceMs);
		const results: HarnessProblemRecord[] = [];
		for (const row of rows) {
			try {
				const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
				if (
					parsed.kind !== "harness_problem" ||
					typeof parsed.category !== "string" ||
					typeof parsed.summary !== "string"
				) {
					continue;
				}
				const toolName =
					typeof parsed.toolName === "string" && parsed.toolName.trim().length > 0
						? redact(parsed.toolName.trim())
						: "report_problem";
				results.push({
					category: redact(parsed.category),
					summary: redact(parsed.summary),
					toolName,
					blocking: parsed.blocking === true,
					createdMs: row.created_ms,
				});
			} catch {}
		}
		return results;
	} catch {
		return [];
	} finally {
		db?.close();
	}
};

const collectHarnessProblems = (
	deps: SspDeps,
	sinceMs: number,
	project?: string,
): Effect.Effect<readonly HarnessProblemRecord[]> =>
	Effect.gen(function* () {
		const redact = (text: string) => deps.telemetry.redactor.diagnosticText(text);
		const placed = yield* deps.store
			.read((tx) =>
				tx.all<{ readonly directory_path: string; readonly project_id: string | null }>(
					"SELECT directory_path, project_id FROM threads WHERE placement_state = 'here' AND lifecycle != 'deleted'",
				),
			)
			.pipe(Effect.catch(() => Effect.succeed([] as const)));
		const dbPaths = new Set<string>();
		for (const row of placed) {
			if (project !== undefined && row.project_id !== project) continue;
			dbPaths.add(resolve(join(row.directory_path, "thread.sqlite")));
		}
		if (project === undefined && existsSync(deps.layout.threadsDir)) {
			try {
				for (const entry of readdirSync(deps.layout.threadsDir, { withFileTypes: true })) {
					if (!entry.isDirectory()) continue;
					dbPaths.add(resolve(join(deps.layout.threadsDir, entry.name, "thread.sqlite")));
				}
			} catch {}
		}
		const records: HarnessProblemRecord[] = [];
		for (const dbPath of dbPaths) {
			for (const record of readThreadProblemsSync(dbPath, sinceMs, redact)) {
				records.push(record);
			}
		}
		return records;
	});

const harnessProblemDoctorRows = (
	problems: readonly HarnessProblemRecord[],
): readonly DoctorRow[] => {
	if (problems.length === 0) return [];
	const byCategory = new Map<
		string,
		{ count: number; blockingCount: number; latestSummary: string; latestMs: number }
	>();
	for (const item of problems) {
		const current = byCategory.get(item.category);
		if (!current) {
			byCategory.set(item.category, {
				count: 1,
				blockingCount: item.blocking ? 1 : 0,
				latestSummary: item.summary,
				latestMs: item.createdMs,
			});
			continue;
		}
		current.count += 1;
		if (item.blocking) current.blockingCount += 1;
		if (item.createdMs > current.latestMs) {
			current.latestMs = item.createdMs;
			current.latestSummary = item.summary;
		}
	}
	return [...byCategory.entries()].map(([category, group]) => ({
		code: `harness.problem.${category}`,
		status: "warn",
		detail: `${group.count} harness problem report(s) (${category}${group.blockingCount > 0 ? `, ${group.blockingCount} blocking` : ""}): ${group.latestSummary}`,
	}));
};

const mergeToolFailureProblems = (
	rows: readonly ToolFailureRow[],
	problems: readonly HarnessProblemRecord[],
): readonly ToolFailureRow[] => {
	if (problems.length === 0) return rows;
	const merged = new Map<string, { tool: string; errorClass: string; count: number }>();
	for (const row of rows) {
		const key = `${row.tool}\0${row.errorClass}`;
		const prev = merged.get(key);
		merged.set(key, {
			tool: row.tool,
			errorClass: row.errorClass,
			count: (prev?.count ?? 0) + row.count,
		});
	}
	for (const problem of problems) {
		const errorClass = `harness_problem:${problem.category}`;
		const key = `${problem.toolName}\0${errorClass}`;
		const prev = merged.get(key);
		merged.set(key, {
			tool: problem.toolName,
			errorClass,
			count: (prev?.count ?? 0) + 1,
		});
	}
	return [...merged.values()].sort((a, b) => b.count - a.count);
};

export const observeSspHandlers = (
	telemetry: HostTelemetry,
	handlers: ReadonlyMap<string, SspHandler>,
): ReadonlyMap<string, SspHandler> =>
	new Map(
		[...handlers].map(([method, handler]): [string, SspHandler] => [
			method,
			(call: SspCall) => {
				const thread = call.params.thread ?? call.params.threadId;
				return telemetry.observability
					.observeSspCall(
						{ method },
						Effect.gen(function* () {
							if (typeof thread === "string") {
								yield* Effect.annotateCurrentSpan("hudson.thread.id", thread);
							}
							return yield* handler(call);
						}),
					)
					.pipe(
						Effect.tapError((error) =>
							Effect.sync(() =>
								telemetry.log.write("WARN", "ssp.call.failed", {
									hostCallback: method,
									err: {
										kind: "code" in error ? String(error.code) : "error",
										message: error.message,
									},
								}),
							),
						),
					);
			},
		]),
	);

export const makeDiagnosticsHandlers = (deps: SspDeps): SspHandlers => {
	const { layout, telemetry } = deps;
	const { bundle, doctor, observability, redactor } = telemetry;
	const bundleCalls = diagnosticBundleCalls(bundle);
	const fileCalls = diagnosticFileCalls(layout.home, redactor);
	const bundleCall: SspHandler = ownerOnly(({ req }) =>
		bundleCalls({ method: req.method, params: req.params, body: NO_BODY }).pipe(
			Effect.mapError(bundleError),
			Effect.map((reply) =>
				reply?.body
					? { ...(reply.result as object), dataBase64Url: base64UrlEncode(reply.body) }
					: reply?.result,
			),
		),
	);
	const fileCall: SspHandler = ownerOnly(({ req }) =>
		fileCalls({ method: req.method, params: req.params, body: NO_BODY }).pipe(
			Effect.mapError(bundleError),
			Effect.flatMap((reply) =>
				reply?.error
					? Effect.fail(new HostCallError({ code: "not_found", message: reply.error.message }))
					: Effect.succeed(reply?.result),
			),
		),
	);
	return {
		"diagnostics.bundle.create": bundleCall,
		"diagnostics.bundle.read": bundleCall,
		"diagnostics.logs.tail": fileCall,
		"diagnostics.crashes.list": fileCall,
		"diagnostics.crashes.get": fileCall,
		"diagnostics.doctor.run": ownerOnly((call) =>
			decodeParams("diagnostics.doctor.run", call.params).pipe(
				Effect.andThen(
					Clock.currentTimeMillis.pipe(
						Effect.flatMap((nowMs) =>
							Effect.all([
								doctor.run(),
								liveDoctorFindings(deps, call),
								collectHarnessProblems(deps, nowMs - 24 * 3_600_000),
							]),
						),
					),
				),
				Effect.mapError((error) =>
					error instanceof HostCallError ? error : telemetryError(error),
				),
				Effect.map(([recorded, live, problems]) => ({
					findings: [
						...recorded.filter((row) => !LIVE_DOCTOR_CODES.has(row.code)),
						...live,
						...harnessProblemDoctorRows(problems),
					],
				})),
			),
		),
		"diagnostics.trace.find": ownerOnly(({ params }) =>
			decodeParams("diagnostics.trace.find", params).pipe(
				Effect.flatMap((p) =>
					observability
						.findTraces({
							...window(p),
							...(typeof p.threadId === "string" ? { threadId: p.threadId as never } : {}),
						})
						.pipe(Effect.mapError(telemetryError)),
				),
				Effect.map((traces) => ({ traces })),
			),
		),
		"diagnostics.trace.get": ownerOnly(({ params }) =>
			decodeParams("diagnostics.trace.get", params).pipe(
				Effect.flatMap((p) =>
					observability
						.getTrace(
							typeof p.traceId === "string"
								? { threadId: p.threadId as never, traceId: p.traceId }
								: { threadId: p.threadId as never, submissionId: p.submissionId as number },
						)
						.pipe(Effect.mapError(telemetryError)),
				),
				Effect.map((spans) => ({ spans })),
			),
		),
		"diagnostics.metrics.find": ownerOnly(({ params }) =>
			decodeParams("diagnostics.metrics.find", params).pipe(
				Effect.flatMap((p) =>
					observability
						.queryMetrics({
							...window(p),
							...(typeof p.name === "string" ? { name: p.name } : {}),
						})
						.pipe(Effect.mapError(telemetryError)),
				),
				Effect.map((metrics) => ({ metrics })),
			),
		),
		"diagnostics.tools.failures": ownerOnly(({ params }) =>
			decodeParams("diagnostics.tools.failures", params).pipe(
				Effect.flatMap((p) => {
					const sinceHours = p.sinceHours as number;
					const project = typeof p.project === "string" ? p.project : undefined;
					return Clock.currentTimeMillis.pipe(
						Effect.flatMap((nowMs) =>
							Effect.all([
								observability
									.queryToolFailures({
										sinceHours,
										...(project !== undefined ? { project: project as never } : {}),
									})
									.pipe(Effect.mapError(telemetryError)),
								collectHarnessProblems(deps, nowMs - sinceHours * 3_600_000, project),
							]),
						),
					);
				}),
				Effect.map(([rows, problems]) => ({ rows: mergeToolFailureProblems(rows, problems) })),
			),
		),
	};
};
