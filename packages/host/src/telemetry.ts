import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { signAuditCheckpoint } from "@hudson/policy/service";
import { base64UrlDecode } from "@hudson/protocol/crypto";
import { RequestId, ThreadId } from "@hudson/protocol/ids";
import { RP_PROTOCOL_VERSION } from "@hudson/protocol/rp";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR } from "@hudson/protocol/ssp";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import type { TimingService } from "@hudson/shared/timing";
import { atomicPublishSync } from "@hudson/store/fs";
import { bunSqliteToSqlExecutor, openSqliteDatabase } from "@hudson/store/sqlite";
import {
	type AuditInput,
	AuditLedger,
	AuditLedgerLive,
	type AuditLedgerService,
	type AuditQueueService,
	type AuditSignatureVerifier,
	makeAuditQueue,
} from "@hudson/telemetry/audit";
import {
	DiagnosticBundle,
	DiagnosticBundleLive,
	type DiagnosticBundleService,
	type ThreadBundleMeta,
} from "@hudson/telemetry/bundle";
import { Doctor, DoctorLive, type DoctorRow, type DoctorService } from "@hudson/telemetry/doctor";
import { DiagnosticLog, DiagnosticLogLive, type DiagnosticLogService } from "@hudson/telemetry/log";
import {
	Observability,
	ObservabilityLive,
	type ObservabilityService,
	type TelemetryBatch,
} from "@hudson/telemetry/observations";
import {
	type ContentCaptureMode,
	makeOtlpExporter,
	OTLP_DEFAULT_TIMEOUT_MS,
	OTLP_SIGNALS,
	type OtlpCaptureRecord,
	type OtlpExporterService,
	type OtlpSettings,
} from "@hudson/telemetry/otlp";
import { makeRedactor, Redactor, type RedactorService } from "@hudson/telemetry/redact";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { mapStoreErr } from "./call-support.ts";
import { HostCallError } from "./errors.ts";
import { auditCheckpointVerifier, hostDoctorOptions } from "./host-doctor.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { HostLayout } from "./layout.ts";
import { startHostProductTelemetry } from "./product-telemetry.ts";
import type { HostStoreWorkerService } from "./store.ts";

const DAEMON_LOG_MESSAGES = [
	"daemon.started",
	"ssp.call.failed",
	"audit.notice",
	"audit.queue.notice",
	"otlp.settings.changed",
	"product.settings.changed",
] as const;

type DaemonLogMessage = (typeof DAEMON_LOG_MESSAGES)[number];

export interface HostTelemetry {
	readonly redactor: RedactorService;
	readonly audit: AuditLedgerService;
	readonly auditQueue: AuditQueueService;
	readonly addAuditReplay: (source: Stream.Stream<readonly AuditInput[], unknown>) => void;
	readonly log: DiagnosticLogService<DaemonLogMessage>;
	readonly observability: ObservabilityService;
	readonly doctor: DoctorService;
	readonly bundle: DiagnosticBundleService;
	readonly verifySignature: AuditSignatureVerifier;
	readonly captureMode: () => Effect.Effect<ContentCaptureMode>;
	readonly exportCapture: (record: OtlpCaptureRecord) => Effect.Effect<void>;
	readonly bindRunnerReader: (reader: RunnerDiagnosticsReader) => void;
}

type RunnerDiagnosticsReader = (
	thread: ThreadId,
	method: "diagnostics.ring" | "diagnostics.thread",
	params: Record<string, unknown>,
) => Effect.Effect<{ readonly result: unknown; readonly body: Uint8Array }, unknown>;

interface HostTelemetryInput {
	readonly layout: HostLayout;
	readonly identity: HostIdentityRecord;
	readonly version: string;
	readonly store: HostStoreWorkerService;
	readonly auditSegmentBytes?: number | undefined;
	readonly productTiming?: TimingService | undefined;
}

const decodeRequestId = Schema.decodeUnknownSync(RequestId);
const isThreadId = Schema.is(ThreadId);
const CAPTURE_MODES: readonly ContentCaptureMode[] = [
	"NO_CONTENT",
	"SPAN_ONLY",
	"EVENT_ONLY",
	"SPAN_AND_EVENT",
];

interface OtlpConsent {
	readonly key: string;
	readonly settings: OtlpSettings;
	readonly captureMode: ContentCaptureMode;
}

function otlpConsent(settings: Record<string, unknown>): OtlpConsent {
	const resolved: OtlpSettings = {};
	for (const signal of OTLP_SIGNALS) {
		const value = settings[`telemetry.otlp.${signal}`];
		const url = typeof value === "string" ? URL.parse(value) : null;
		if (!url) continue;
		resolved[signal] = {
			url,
			headers: new Headers(),
			timeoutMs: OTLP_DEFAULT_TIMEOUT_MS,
		};
	}
	const content = settings["telemetry.otlp.content"];
	const captureMode = resolved.logs
		? (CAPTURE_MODES.find((mode) => mode === content) ?? "NO_CONTENT")
		: "NO_CONTENT";
	return {
		key: JSON.stringify([
			OTLP_SIGNALS.map((signal) => resolved[signal]?.url.href ?? null),
			captureMode,
		]),
		settings: resolved,
		captureMode,
	};
}

function readReplayWatermark(path: string) {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as {
			readonly replayRequired?: unknown;
			readonly generation?: unknown;
		};
		return typeof parsed.replayRequired === "boolean" &&
			typeof parsed.generation === "number" &&
			Number.isSafeInteger(parsed.generation)
			? { replayRequired: parsed.replayRequired, generation: parsed.generation }
			: { replayRequired: true, generation: 0 };
	} catch {
		return { replayRequired: true, generation: 0 };
	}
}

export function makeHostTelemetry(
	input: HostTelemetryInput,
): Effect.Effect<HostTelemetry, HostCallError, Scope.Scope> {
	const { layout, identity, version, store } = input;
	const unavailable = (error: unknown) =>
		new HostCallError({
			code: "unavailable",
			message: `Telemetry could not start: ${error instanceof Error ? error.message : String(error)}`,
		});
	return Effect.gen(function* () {
		const scope = yield* Scope.Scope;
		const redactor = yield* makeRedactor();
		const redactorLayer = Layer.succeed(Redactor, redactor);
		const verifySignature = auditCheckpointVerifier(identity.signingPublicKey);
		const hostSettings = store.getKv("host:settings").pipe(
			Effect.map((value) =>
				value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {},
			),
			Effect.orElseSucceed((): Record<string, unknown> => ({})),
		);

		const telemetryDb = yield* openSqliteDatabase(
			join(layout.home, "telemetry.sqlite"),
			"service",
		).pipe(Effect.mapError(unavailable));
		let consent: OtlpConsent | undefined;
		let exporter:
			| { readonly scope: Scope.Closeable; readonly otlp: OtlpExporterService }
			| undefined;
		let log: DiagnosticLogService<DaemonLogMessage> | undefined;
		const currentExporter = Effect.gen(function* () {
			const next = otlpConsent(yield* hostSettings);
			if (consent?.key === next.key) return exporter?.otlp;
			consent = next;
			const previous = exporter;
			exporter = undefined;
			if (previous) yield* Scope.close(previous.scope, Exit.void);
			log?.write("INFO", "otlp.settings.changed", { count: Object.keys(next.settings).length });
			if (Object.keys(next.settings).length === 0) return undefined;
			const exporterScope = yield* Scope.fork(scope);
			const otlp = yield* makeOtlpExporter({
				settings: next.settings,
				captureMode: next.captureMode,
			}).pipe(Scope.provide(exporterScope), Effect.provideService(Redactor, redactor));
			exporter = { scope: exporterScope, otlp };
			return otlp;
		});
		const exportBatch = (batch: TelemetryBatch) =>
			currentExporter.pipe(
				Effect.flatMap((otlp) => (otlp ? otlp.publishBatch(batch, undefined, true) : Effect.void)),
				Effect.ignore,
			);

		const core = yield* Layer.build(
			Layer.mergeAll(
				AuditLedgerLive({
					home: layout.home,
					host: identity.hostId,
					sign: (point) =>
						Effect.sync(() =>
							base64UrlDecode(signAuditCheckpoint(point, identity.signingPrivateKey).signature),
						),
					verifySignature,
					notice: (notice) =>
						log?.write(notice.kind === "recovered" ? "INFO" : "WARN", "audit.notice", {
							...(notice.seq !== undefined ? { count: notice.seq } : {}),
							...(notice.reason !== undefined
								? { err: { kind: notice.kind, message: notice.reason } }
								: {}),
						}),
					...(input.auditSegmentBytes !== undefined
						? { segmentBytes: input.auditSegmentBytes }
						: {}),
				}),
				DiagnosticLogLive<DaemonLogMessage>({
					home: layout.home,
					host: identity.hostId,
					source: { src: "daemon" },
					messages: DAEMON_LOG_MESSAGES,
				}),
				ObservabilityLive({
					sql: bunSqliteToSqlExecutor(telemetryDb),
					onBatchFlushed: exportBatch,
				}),
			).pipe(Layer.provide(redactorLayer)),
		).pipe(Effect.mapError(unavailable));
		const audit = Context.get(core, AuditLedger);
		const observability = Context.get(core, Observability);
		log = Context.get(core, DiagnosticLog) as DiagnosticLogService<DaemonLogMessage>;
		const daemonLog = log;

		const replayPath = join(layout.home, "audit-replay.json");
		const replaySources: Stream.Stream<readonly AuditInput[], unknown>[] = [];
		const initialReplayWatermark = readReplayWatermark(replayPath);
		const auditQueue = yield* makeAuditQueue({
			writer: audit,
			replay: Stream.suspend(() => Stream.fromIterable(replaySources).pipe(Stream.flatten)),
			notice: (notice) =>
				daemonLog.write(notice.kind === "audit_recovered" ? "INFO" : "WARN", "audit.queue.notice", {
					count: notice.queued,
					err: { kind: notice.kind, message: notice.replayRequired ? "replay" : "queued" },
				}),
			...(initialReplayWatermark ? { initialReplayWatermark } : {}),
			persistReplayWatermark: (state) =>
				atomicPublishSync(replayPath, JSON.stringify(state), layout.home),
		});

		const daemonRows: readonly DoctorRow[] = [
			{
				code: "daemon.reachable",
				status: "ok",
				detail: `Daemon PID ${process.pid} (version ${version}) answered this check.`,
			},
			{
				code: "protocol.versions",
				status: "ok",
				detail: `SSP ${SSP_PROTOCOL_MAJOR}.${SSP_PROTOCOL_MINOR} and RP ${RP_PROTOCOL_VERSION}.`,
			},
			{
				code: "locks.owner",
				status: "ok",
				detail: `Daemon PID ${process.pid} holds the home lock.`,
			},
		];
		const services = yield* Layer.build(
			Layer.mergeAll(
				DoctorLive({
					...hostDoctorOptions(layout, version),
					verifySignature,
					telemetry: { droppedSpans: () => observability.droppedSpans() },
					nativeProbe: () => Effect.succeed(daemonRows),
					ledgerStatus: () =>
						Effect.succeed([
							audit.isCheckpointUnwritable()
								? {
										code: "audit.checkpoint",
										status: "fail",
										detail:
											"Audit checkpoints cannot be written; the ledger retries when space frees.",
									}
								: audit.isSealDeferred()
									? {
											code: "audit.checkpoint",
											status: "warn",
											detail: "An audit segment seal is waiting for its signed checkpoint.",
										}
									: {
											code: "audit.checkpoint",
											status: "ok",
											detail: "Audit checkpoints are signed and current.",
										},
							auditQueue.unwritable()
								? {
										code: "audit.queued",
										status: "fail",
										detail: `${auditQueue.queued()} audit records are waiting for a writable ledger.`,
									}
								: {
										code: "audit.queued",
										status: auditQueue.replayRequired() ? "warn" : "ok",
										detail: `${auditQueue.queued()} audit records queued${auditQueue.replayRequired() ? "; a replay from persisted history is pending" : ""}.`,
									},
						] satisfies readonly DoctorRow[]),
				}),
			).pipe(Layer.provide(redactorLayer)),
		).pipe(Effect.mapError(unavailable));
		const doctor = Context.get(services, Doctor);

		let runnerReader: RunnerDiagnosticsReader | undefined;
		const readRunner = (
			thread: ThreadId,
			method: "diagnostics.ring" | "diagnostics.thread",
			params: Record<string, unknown>,
		) =>
			runnerReader
				? Effect.runPromise(
						runnerReader(thread, method, params).pipe(
							Effect.timeout(10_000),
							Effect.option,
							Effect.map(Option.getOrUndefined),
						),
					)
				: Promise.resolve(undefined);
		const bundleServices = yield* Layer.build(
			DiagnosticBundleLive({
				home: layout.home,
				requestId: () => decodeRequestId(mintUuidv7Sync()),
				versions: { daemon: version },
				audit,
				verifySignature,
				doctor,
				observability,
				threads: () =>
					Effect.runPromise(
						store
							.read((tx) => tx.all<{ readonly thread_id: string }>("SELECT thread_id FROM threads"))
							.pipe(Effect.mapError(mapStoreErr)),
					).then((threads) =>
						threads.map((row) => row.thread_id).filter((thread) => isThreadId(thread)),
					),
				daemonRing: async () => daemonLog.debugSnapshot(),
				runnerRing: async (thread) => {
					const reply = await readRunner(thread, "diagnostics.ring", {});
					return reply &&
						Schema.is(Schema.Struct({ available: Schema.Literal(true) }))(reply.result)
						? reply.body
						: undefined;
				},
				threadMeta: async (thread) => {
					const reply = await readRunner(thread, "diagnostics.thread", { kind: "meta" });
					if (!reply) return undefined;
					const body = JSON.parse(new TextDecoder().decode(reply.body)) as {
						readonly kind?: unknown;
						readonly meta?: ThreadBundleMeta;
					};
					return body.kind === "meta" ? body.meta : undefined;
				},
				configuration: async () => ({ settings: await Effect.runPromise(hostSettings) }),
			}).pipe(Layer.provide(redactorLayer)),
		);
		const bundle = Context.get(bundleServices, DiagnosticBundle);
		yield* startHostProductTelemetry({
			home: layout.home,
			version,
			settings: hostSettings,
			redactor,
			timing: input.productTiming,
			onChange: (choice) =>
				daemonLog.write("INFO", "product.settings.changed", {
					count: Number(choice.usage) + Number(choice.crashes),
				}),
		});

		yield* Effect.forkIn(
			Effect.gen(function* () {
				for (;;) {
					const before = yield* Clock.currentTimeMillis;
					yield* Effect.sleep(1_000);
					const delay = Math.max(0, (yield* Clock.currentTimeMillis) - before - 1_000);
					yield* observability.recordLoopDelay(delay);
					const ring = daemonLog.debugRingStats();
					if (ring) yield* observability.recordRingRetainedBytes(ring.usedBytes, "daemon");
				}
			}),
			scope,
		);
		daemonLog.write("INFO", "daemon.started", { count: process.pid });

		return {
			redactor,
			audit,
			auditQueue,
			addAuditReplay: (source) => {
				replaySources.push(source);
			},
			log: daemonLog,
			observability,
			doctor,
			bundle,
			verifySignature,
			captureMode: () =>
				hostSettings.pipe(Effect.map((settings) => otlpConsent(settings).captureMode)),
			exportCapture: (record) =>
				currentExporter.pipe(
					Effect.flatMap((otlp) => (otlp ? otlp.publishCapture(record) : Effect.void)),
					Effect.ignore,
				),
			bindRunnerReader: (reader) => {
				runnerReader = reader;
			},
		};
	});
}
