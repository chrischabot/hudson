import { Buffer } from "node:buffer";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { McpSamplingError } from "../errors.ts";
import {
	MAX_SAMPLING_CONCURRENCY_PER_SERVER,
	MAX_SAMPLING_CONTENT_BLOCKS_PER_MESSAGE,
	MAX_SAMPLING_HINT_NAME_BYTES,
	MAX_SAMPLING_HINTS,
	MAX_SAMPLING_MESSAGES,
	MAX_SAMPLING_STOP_SEQUENCE_BYTES,
	MAX_SAMPLING_TEXT_BYTES,
	MAX_SAMPLING_TOKENS,
	type McpManagerService,
	type McpManagerState,
	type NormalizedSamplingRequest,
} from "./types.ts";

function normalizeSamplingRequest(
	raw: unknown,
): Effect.Effect<NormalizedSamplingRequest, McpSamplingError> {
	return Effect.gen(function* () {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return yield* Effect.fail(
				new McpSamplingError({
					code: "invalid_params",
					message: "Sampling params must be an object",
				}),
			);
		}
		const params = raw as Record<string, unknown>;
		if (!Array.isArray(params.messages) || params.messages.length === 0) {
			return yield* Effect.fail(
				new McpSamplingError({
					code: "invalid_params",
					message: "sampling.messages must be a non-empty array",
				}),
			);
		}
		if (params.messages.length > MAX_SAMPLING_MESSAGES) {
			return yield* Effect.fail(
				new McpSamplingError({
					code: "invalid_params",
					message: `sampling.messages exceeds maximum of ${MAX_SAMPLING_MESSAGES}`,
				}),
			);
		}
		const rawMaxTokens = params.maxTokens;
		if (typeof rawMaxTokens !== "number" || !Number.isFinite(rawMaxTokens) || rawMaxTokens < 1) {
			return yield* Effect.fail(
				new McpSamplingError({
					code: "invalid_params",
					message: "sampling.maxTokens must be a positive number",
				}),
			);
		}
		const maxTokens = Math.min(MAX_SAMPLING_TOKENS, Math.max(1, Math.trunc(rawMaxTokens)));
		let totalTextBytes = 0;
		const charge = (bytes: number): Effect.Effect<void, McpSamplingError> => {
			totalTextBytes += bytes;
			if (totalTextBytes > MAX_SAMPLING_TEXT_BYTES) {
				return Effect.fail(
					new McpSamplingError({
						code: "invalid_params",
						message: `Sampling payload exceeds ${MAX_SAMPLING_TEXT_BYTES} bytes`,
					}),
				);
			}
			return Effect.void;
		};

		const parseBlock = (
			item: unknown,
		): Effect.Effect<
			| { readonly type: "text"; readonly text: string }
			| { readonly type: "image"; readonly data: string; readonly mimeType: string },
			McpSamplingError
		> => {
			if (!item || typeof item !== "object" || Array.isArray(item)) {
				return Effect.fail(
					new McpSamplingError({ code: "invalid_params", message: "Invalid content block" }),
				);
			}
			const b = item as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string") {
				return Effect.succeed({ type: "text" as const, text: b.text });
			}
			if (
				b.type === "image" &&
				typeof b.data === "string" &&
				typeof b.mimeType === "string" &&
				b.mimeType.startsWith("image/")
			) {
				return Effect.succeed({
					type: "image" as const,
					data: b.data,
					mimeType: b.mimeType,
				});
			}
			return Effect.fail(
				new McpSamplingError({
					code: "invalid_params",
					message: `Unsupported sampling content type: ${String(b.type)}`,
				}),
			);
		};

		const messages: NormalizedSamplingRequest["messages"][number][] = [];
		for (const item of params.messages) {
			if (!item || typeof item !== "object" || Array.isArray(item)) {
				return yield* Effect.fail(
					new McpSamplingError({ code: "invalid_params", message: "Invalid sampling message" }),
				);
			}
			const rec = item as Record<string, unknown>;
			if (rec.role !== "user" && rec.role !== "assistant") {
				return yield* Effect.fail(
					new McpSamplingError({
						code: "invalid_params",
						message: "sampling.messages.role must be user or assistant",
					}),
				);
			}
			if (Array.isArray(rec.content)) {
				if (
					rec.content.length === 0 ||
					rec.content.length > MAX_SAMPLING_CONTENT_BLOCKS_PER_MESSAGE
				) {
					return yield* Effect.fail(
						new McpSamplingError({
							code: "invalid_params",
							message: `sampling.messages.content must have 1..${MAX_SAMPLING_CONTENT_BLOCKS_PER_MESSAGE} blocks`,
						}),
					);
				}
				const blocks: (
					| { readonly type: "text"; readonly text: string }
					| { readonly type: "image"; readonly data: string; readonly mimeType: string }
				)[] = [];
				for (const rawBlock of rec.content) {
					const parsed = yield* parseBlock(rawBlock);
					yield* charge(
						parsed.type === "text"
							? Buffer.byteLength(parsed.text, "utf8")
							: Buffer.byteLength(parsed.data, "utf8") + Buffer.byteLength(parsed.mimeType, "utf8"),
					);
					blocks.push(parsed);
				}
				messages.push({ role: rec.role, content: blocks });
			} else {
				const parsed = yield* parseBlock(rec.content);
				yield* charge(
					parsed.type === "text"
						? Buffer.byteLength(parsed.text, "utf8")
						: Buffer.byteLength(parsed.data, "utf8") + Buffer.byteLength(parsed.mimeType, "utf8"),
				);
				messages.push({ role: rec.role, content: parsed });
			}
		}

		const systemPrompt =
			typeof params.systemPrompt === "string" && params.systemPrompt.length > 0
				? params.systemPrompt
				: undefined;
		if (systemPrompt) {
			yield* charge(Buffer.byteLength(systemPrompt, "utf8"));
		}

		let stopSequences: string[] | undefined;
		if (Array.isArray(params.stopSequences)) {
			stopSequences = [];
			for (const entry of params.stopSequences) {
				if (typeof entry !== "string" || entry.length === 0) continue;
				const len = Buffer.byteLength(entry, "utf8");
				if (len > MAX_SAMPLING_STOP_SEQUENCE_BYTES) {
					return yield* Effect.fail(
						new McpSamplingError({
							code: "invalid_params",
							message: `sampling.stopSequences entry exceeds ${MAX_SAMPLING_STOP_SEQUENCE_BYTES} bytes`,
						}),
					);
				}
				yield* charge(len);
				stopSequences.push(entry);
			}
		}

		let hints: { readonly name?: string }[] | undefined;
		const rawPrefs =
			params.modelPreferences &&
			typeof params.modelPreferences === "object" &&
			!Array.isArray(params.modelPreferences)
				? (params.modelPreferences as Record<string, unknown>)
				: undefined;
		if (rawPrefs && Array.isArray(rawPrefs.hints)) {
			if (rawPrefs.hints.length > MAX_SAMPLING_HINTS) {
				return yield* Effect.fail(
					new McpSamplingError({
						code: "invalid_params",
						message: `sampling.modelPreferences.hints exceeds maximum of ${MAX_SAMPLING_HINTS}`,
					}),
				);
			}
			hints = [];
			for (const h of rawPrefs.hints) {
				if (!h || typeof h !== "object" || Array.isArray(h)) continue;
				const hr = h as Record<string, unknown>;
				if (typeof hr.name === "string") {
					const len = Buffer.byteLength(hr.name, "utf8");
					if (len > MAX_SAMPLING_HINT_NAME_BYTES) {
						return yield* Effect.fail(
							new McpSamplingError({
								code: "invalid_params",
								message: `sampling.modelPreferences.hints[].name exceeds ${MAX_SAMPLING_HINT_NAME_BYTES} bytes`,
							}),
						);
					}
					yield* charge(len);
					hints.push({ name: hr.name });
				} else {
					hints.push({});
				}
			}
		}

		return {
			messages,
			maxTokens,
			...(systemPrompt !== undefined ? { systemPrompt } : {}),
			...(typeof params.temperature === "number" && Number.isFinite(params.temperature)
				? { temperature: Math.max(0, Math.min(2, params.temperature)) }
				: {}),
			...(stopSequences && stopSequences.length > 0 ? { stopSequences } : {}),
			...(params.includeContext === "none" ||
			params.includeContext === "thisServer" ||
			params.includeContext === "allServers"
				? { includeContext: params.includeContext }
				: {}),
			...(rawPrefs
				? {
						modelPreferences: {
							...(hints !== undefined ? { hints } : {}),
						},
					}
				: {}),
		};
	});
}

export function makeSamplingOps(state: McpManagerState) {
	const executeSampling: McpManagerService["executeSampling"] = (server, rawParams, handler) =>
		Effect.gen(function* () {
			const reg = (yield* Ref.get(state.serversRef)).get(server);
			// invariant(03-host-broker §160): deny sampling for unregistered servers as well as servers without explicit sampling.allowed=true
			if (reg?.entry.sampling?.allowed !== true) {
				return yield* Effect.fail(
					new McpSamplingError({
						code: "denied",
						message: !reg
							? `MCP server '${server}' is not registered for sampling`
							: "MCP server sampling is disabled by server policy",
					}),
				);
			}
			const normalized = yield* normalizeSamplingRequest(rawParams);
			const admitted = yield* Ref.modify(state.samplingInFlightRef, (m) => {
				const cur = m.get(server) ?? 0;
				if (cur >= MAX_SAMPLING_CONCURRENCY_PER_SERVER) {
					return [false, m] as const;
				}
				const next = new Map(m);
				next.set(server, cur + 1);
				return [true, next] as const;
			});
			if (!admitted) {
				return yield* Effect.fail(
					new McpSamplingError({
						code: "saturated",
						message: `MCP server '${server}' exceeded maximum concurrent sampling requests (${MAX_SAMPLING_CONCURRENCY_PER_SERVER})`,
					}),
				);
			}
			return yield* handler(normalized).pipe(
				Effect.ensuring(
					Ref.update(state.samplingInFlightRef, (m) => {
						const cur = (m.get(server) ?? 1) - 1;
						const next = new Map(m);
						if (cur <= 0) next.delete(server);
						else next.set(server, cur);
						return next;
					}),
				),
			);
		});

	return { executeSampling };
}
