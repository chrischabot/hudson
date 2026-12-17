import { base64UrlEncode } from "@hudson/protocol/crypto";
import { sspMethodTable } from "@hudson/protocol/ssp";
import {
	type DiagnosticBundleError,
	diagnosticBundleCalls,
	diagnosticFileCalls,
} from "@hudson/telemetry/bundle";
import type { DoctorError } from "@hudson/telemetry/doctor";
import type { ObservabilityError } from "@hudson/telemetry/observations";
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
				Effect.andThen(Effect.all([doctor.run(), liveDoctorFindings(deps, call)])),
				Effect.mapError((error) =>
					error instanceof HostCallError ? error : telemetryError(error),
				),
				Effect.map(([recorded, live]) => ({
					findings: [...recorded.filter((row) => !LIVE_DOCTOR_CODES.has(row.code)), ...live],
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
				Effect.flatMap((p) =>
					observability
						.queryToolFailures({
							sinceHours: p.sinceHours as number,
							...(typeof p.project === "string" ? { project: p.project as never } : {}),
						})
						.pipe(Effect.mapError(telemetryError)),
				),
				Effect.map((rows) => ({ rows })),
			),
		),
	};
};
