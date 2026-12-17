import { RP_TELEMETRY_CONTENT_LIMIT, rpMethodTable } from "@hudson/protocol/rp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import type { RpDaemonDispatcherDeps, RpHandler, RpHandlers } from "./context.ts";

const invalid = (message: string) => new HostCallError({ code: "invalid", message });

const decode = (
	method: "telemetry.export.settings" | "telemetry.export.content",
	params: unknown,
) => {
	const contract = rpMethodTable[method];
	return contract
		? Schema.decodeUnknownEffect(contract.params as Schema.Decoder<unknown, never>)(params).pipe(
				Effect.map((value) => value as Record<string, unknown>),
				Effect.mapError((error) => invalid(error.message)),
			)
		: Effect.fail(invalid(`${method} has no contract.`));
};

const utf8 = new TextDecoder("utf-8", { fatal: true });

export const makeTelemetryHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const telemetry = deps.telemetry;
	if (!telemetry) return {};
	const settings: RpHandler = (call) =>
		Effect.gen(function* () {
			yield* decode("telemetry.export.settings", call.params);
			if (call.body.byteLength > 0) return yield* invalid("Settings reads carry no body.");
			return { capture: yield* telemetry.captureMode() };
		});
	const content: RpHandler = (call) =>
		Effect.gen(function* () {
			const params = yield* decode("telemetry.export.content", call.params);
			if (call.body.byteLength === 0 || call.body.byteLength > RP_TELEMETRY_CONTENT_LIMIT)
				return yield* invalid(
					`Captured content must be between 1 and ${RP_TELEMETRY_CONTENT_LIMIT} bytes.`,
				);
			const [, traceId, spanId] = String(params.traceparent).split("-");
			if (!traceId || !spanId) return yield* invalid("The traceparent is malformed.");
			const data = yield* Effect.try({
				try: () => JSON.parse(utf8.decode(call.body)) as unknown,
				catch: () => invalid("Captured content must be UTF-8 JSON."),
			});
			if (!Schema.is(Schema.Json)(data)) return yield* invalid("Captured content must be JSON.");
			yield* telemetry.exportCapture({
				kind: params.kind as "input" | "output" | "tool_arguments" | "tool_result",
				traceId,
				spanId,
				timestampMs: yield* Clock.currentTimeMillis,
				data: data as never,
			});
			return {};
		});
	return {
		"telemetry.export.settings": settings,
		"telemetry.export.content": content,
	};
};
