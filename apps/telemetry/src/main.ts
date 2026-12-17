import { ReleaseError } from "@hudson/protocol/release";
import {
	isChannelTargetVersion,
	isPlainRecord,
	isProductBatch,
	isProductEvent,
	PRODUCT_MAX_BATCH_EVENTS,
	PRODUCT_MAX_DAILY_BYTES,
} from "@hudson/telemetry/product-edge";
import type { TraceMap } from "@jridgewell/trace-mapping";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { readUpdateTargets } from "./channel-targets.ts";
import { ReleaseMaps, type ReleaseMapsPort, resolveCrashFrames } from "./crash-frames.ts";
import { TELEMETRY_PRUNE_TABLES } from "./schema.ts";

export interface TelemetryStatement {
	bind(...values: readonly string[]): TelemetryStatement;
}

export interface TelemetryCountsPort {
	prepare(sql: string): TelemetryStatement;
	batch(queries: readonly TelemetryStatement[]): Promise<unknown>;
}

class TelemetryCounts extends Context.Service<TelemetryCounts, TelemetryCountsPort>()(
	"@hudson/telemetry-endpoint/TelemetryCounts",
) {}

class UpdatePublicKeys extends Context.Service<UpdatePublicKeys, string | undefined>()(
	"@hudson/telemetry-endpoint/UpdatePublicKeys",
) {}

export interface TelemetryWorkerEnv {
	readonly HUDSON_UPDATE_PUBLIC_KEYS?: string;
	readonly RELEASES: ReleaseMapsPort;
	readonly COUNTS: TelemetryCountsPort;
}

class BodyTooLargeError extends Data.TaggedError("BodyTooLargeError")<{
	readonly bytes: number;
}> {}

class MalformedBodyError extends Data.TaggedError("MalformedBodyError")<{
	readonly message: string;
}> {}

function readBoundedBatch(
	request: Request,
): Effect.Effect<unknown, BodyTooLargeError | MalformedBodyError> {
	return Effect.suspend(() => {
		const reader = request.body?.getReader();
		if (!reader) {
			return Effect.fail(new MalformedBodyError({ message: "Missing request body" }));
		}
		return Effect.gen(function* () {
			const chunks: Uint8Array[] = [];
			let size = 0;
			for (;;) {
				const part = yield* Effect.tryPromise({
					try: () => reader.read(),
					catch: (error) =>
						new MalformedBodyError({
							message: error instanceof Error ? error.message : String(error),
						}),
				});
				if (part.done) break;
				size += part.value.byteLength;
				if (size > PRODUCT_MAX_DAILY_BYTES) {
					yield* Effect.tryPromise(() => reader.cancel()).pipe(Effect.catch(() => Effect.void));
					return yield* Effect.fail(new BodyTooLargeError({ bytes: size }));
				}
				chunks.push(part.value);
			}
			const body = new Uint8Array(size);
			let offset = 0;
			for (const chunk of chunks) {
				body.set(chunk, offset);
				offset += chunk.byteLength;
			}
			return yield* Effect.try({
				try: () => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown,
				catch: (error) =>
					new MalformedBodyError({
						message: error instanceof Error ? error.message : String(error),
					}),
			});
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					reader.releaseLock();
				}),
			),
		);
	});
}

function sortedDimensionsJson(fields: Readonly<Record<string, unknown>>): string {
	return JSON.stringify(
		Object.fromEntries(Object.entries(fields).sort(([left], [right]) => left.localeCompare(right))),
	);
}

function handleTelemetryRequest(
	request: Request,
): Effect.Effect<Response, unknown, ReleaseMaps | TelemetryCounts | UpdatePublicKeys> {
	return Effect.gen(function* () {
		const url = new URL(request.url);
		if (url.pathname !== "/v1/batches") {
			return new Response(null, { status: 404 });
		}
		if (request.method === "OPTIONS") {
			return new Response(null, {
				status: 204,
				headers: {
					"Access-Control-Allow-Origin": "*",
					"Access-Control-Allow-Methods": "POST, OPTIONS",
					"Access-Control-Allow-Headers": "Content-Type",
				},
			});
		}
		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS" } });
		}
		if (Number(request.headers.get("Content-Length")) > PRODUCT_MAX_DAILY_BYTES) {
			return new Response(null, { status: 413 });
		}
		const bodyResult = yield* Effect.result(readBoundedBatch(request));
		if (bodyResult._tag === "Failure") {
			return new Response(null, {
				status: bodyResult.failure._tag === "BodyTooLargeError" ? 413 : 400,
			});
		}
		const batch = bodyResult.success;
		const releases = yield* ReleaseMaps;
		const publicKeys = yield* UpdatePublicKeys;

		if (!isProductBatch(batch)) {
			if (
				!isPlainRecord(batch) ||
				!Array.isArray(batch.events) ||
				batch.events.length > PRODUCT_MAX_BATCH_EVENTS
			) {
				return new Response(null, { status: 400 });
			}
			const requested = new Set<string>();
			for (const row of batch.events) {
				if (
					!isPlainRecord(row) ||
					!isPlainRecord(row.event) ||
					row.event.kind !== "update_outcome" ||
					isProductEvent(row.event) ||
					!isPlainRecord(row.event.fields)
				) {
					continue;
				}
				const version = row.event.fields.toVersion;
				if (!isChannelTargetVersion(version)) {
					return new Response(null, { status: 400 });
				}
				requested.add(version);
			}
			if (requested.size === 0 || !isProductBatch(batch, requested)) {
				return new Response(null, { status: 400 });
			}
			const targetsResult = yield* Effect.result(
				readUpdateTargets(releases, publicKeys, requested),
			);
			if (targetsResult._tag === "Failure") {
				if (targetsResult.failure instanceof ReleaseError) {
					return new Response(null, { status: 503 });
				}
				return yield* Effect.fail(targetsResult.failure);
			}
			if (!isProductBatch(batch, targetsResult.success)) {
				return new Response(null, { status: 400 });
			}
		}

		const counts = yield* TelemetryCounts;
		const receive = counts.prepare(
			"INSERT OR IGNORE INTO receipt(id,kind,dimensions,day) VALUES(?,?,?,date('now'))",
		);
		const update = counts.prepare(
			"INSERT INTO update_delivery(id,install,dimensions) VALUES(?,?,?)",
		);
		const active = counts.prepare(
			"INSERT INTO active(install,day,release,dimensions) VALUES(?,date('now'),?,?) ON CONFLICT(day,install,release) DO UPDATE SET dimensions=excluded.dimensions WHERE coalesce(json_extract(active.dimensions,'$.crashCountsObserved'),0)=0 AND json_extract(excluded.dimensions,'$.crashCountsObserved')=1",
		);
		const cache = new Map<string, Promise<TraceMap | null>>();
		const writes: TelemetryStatement[] = [];
		for (const { id, event } of batch.events) {
			if (event.kind === "crash_report") {
				const frames = yield* resolveCrashFrames(event, releases, cache);
				if (frames.length > 0) {
					writes.push(
						receive.bind(
							id,
							event.kind,
							JSON.stringify({ buildId: event.buildId, os: event.os, arch: event.arch, frames }),
						),
					);
				}
				continue;
			}
			const dimensions = sortedDimensionsJson(event.fields);
			if (event.kind === "update_outcome") {
				writes.push(update.bind(id, batch.installId, dimensions));
				continue;
			}
			writes.push(
				event.kind === "active_install"
					? active.bind(batch.installId, event.fields.appVersion, dimensions)
					: receive.bind(id, event.kind, dimensions),
			);
		}
		if (writes.length > 0) {
			yield* Effect.tryPromise(() => counts.batch(writes));
		}
		return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*" } });
	});
}

function handleTelemetryScheduled(): Effect.Effect<void, unknown, TelemetryCounts> {
	return Effect.gen(function* () {
		const counts = yield* TelemetryCounts;
		const statements = TELEMETRY_PRUNE_TABLES.map((table) =>
			counts.prepare(`DELETE FROM ${table} WHERE day < date('now','-7 days')`),
		);
		yield* Effect.tryPromise(() => counts.batch(statements));
	});
}

function makeTelemetryEnvLayer(
	env: TelemetryWorkerEnv,
): Layer.Layer<ReleaseMaps | TelemetryCounts | UpdatePublicKeys> {
	return Layer.mergeAll(
		Layer.succeed(ReleaseMaps, env.RELEASES),
		Layer.succeed(TelemetryCounts, env.COUNTS),
		Layer.succeed(UpdatePublicKeys, env.HUDSON_UPDATE_PUBLIC_KEYS),
	);
}

const worker = {
	fetch(request: Request, env: TelemetryWorkerEnv): Promise<Response> {
		return Effect.runPromise(
			handleTelemetryRequest(request).pipe(Effect.provide(makeTelemetryEnvLayer(env))),
			{ signal: request.signal },
		);
	},
	scheduled(_event: unknown, env: TelemetryWorkerEnv): Promise<void> {
		return Effect.runPromise(
			handleTelemetryScheduled().pipe(Effect.provide(Layer.succeed(TelemetryCounts, env.COUNTS))),
		);
	},
};

export default worker;
