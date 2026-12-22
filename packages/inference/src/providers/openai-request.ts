import { sha256Hex } from "@hudson/protocol/canonical";
import { findModelDescriptor, type ThinkingLevel } from "@hudson/protocol/harness-models";
import * as Effect from "effect/Effect";
import {
	resolveDefaultDialect,
	shouldHoistInstructionsToInput,
	type WireDialectSpec,
} from "../dialect-registry.ts";
import {
	applyLeftOutToMessages,
	explicitCacheBreakpoint,
	markDeveloperBreakpoints,
	promptCacheRetention,
} from "../prompt-cache.ts";
import {
	InferenceFailure,
	type InferenceMessage,
	type InferenceRequest,
	type InferenceToolDefinition,
	type ModelCapabilities,
} from "../types.ts";
import {
	customToolToFunctionFallback,
	isPlainRecord,
	normalizeCustomToolArgumentsJson,
	textEncoder,
	toolOutputImages,
} from "./common.ts";

function stripAsyncProperty(tool: Record<string, unknown>): {
	readonly cleaned: Record<string, unknown>;
	readonly stripped: boolean;
} {
	let stripped = false;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(tool)) {
		if (key === "async") {
			stripped = true;
			continue;
		}
		if (key === "tools" && Array.isArray(value)) {
			const nested: unknown[] = [];
			for (const entry of value) {
				if (isPlainRecord(entry)) {
					const res = stripAsyncProperty(entry);
					if (res.stripped) stripped = true;
					nested.push(res.cleaned);
				} else {
					nested.push(entry);
				}
			}
			out[key] = nested;
		} else {
			out[key] = value;
		}
	}
	return { cleaned: out, stripped };
}

function sanitizeToolDefinition(
	tool: InferenceToolDefinition,
	caps: Partial<ModelCapabilities>,
	strippedFields: string[],
): Record<string, unknown> | undefined {
	if ("async" in tool) {
		strippedFields.push(`tools.${tool.name}.async`);
	}
	if (tool.kind === "hosted") {
		if (caps.hostedTools === "no") {
			strippedFields.push(`tools.${tool.name}`);
			return undefined;
		}
		return {
			type: tool.hostedType ?? "web_search",
			...tool.hostedOptions,
		};
	}
	if (tool.kind === "custom") {
		if (caps.customGrammarTools === "no") {
			// invariant(07-agent-core §2.3.3): when a model/provider lacks custom grammar tools, fall back to a single-input function declaration rather than dropping the tool.
			const fallbackFn: Record<string, unknown> = {
				type: "function",
				...customToolToFunctionFallback(tool),
				strict: false,
			};
			return stripAsyncProperty(fallbackFn).cleaned;
		}
		const customTool: Record<string, unknown> = {
			type: "custom",
			name: tool.name,
			description: tool.description,
			...(tool.grammar
				? {
						format: {
							type: "grammar",
							syntax: "lark",
							definition: tool.grammar,
						},
					}
				: {}),
		};
		return stripAsyncProperty(customTool).cleaned;
	}
	const fnTool: Record<string, unknown> = {
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters ?? { type: "object", properties: {} },
		...(tool.strict !== undefined ? { strict: tool.strict } : {}),
	};
	return stripAsyncProperty(fnTool).cleaned;
}

function convertMessageToOpenAIItems(
	message: InferenceMessage,
	request: InferenceRequest,
	caps: Partial<ModelCapabilities>,
	customCallIds: ReadonlySet<string>,
	customToolNames: ReadonlySet<string>,
): Record<string, unknown>[] {
	const items: Record<string, unknown>[] = [];
	const role =
		message.role === "system" && caps.systemRoleItems !== "yes" ? "developer" : message.role;
	const breakpoint = message.cacheControl
		? explicitCacheBreakpoint(message.cacheControl.ttl, caps)
		: undefined;

	if (message.role === "tool") {
		const isCustomOutput = (callId: string, name?: string, kind?: "function" | "custom"): boolean =>
			caps.customGrammarTools !== "no" &&
			(kind === "custom" ||
				customCallIds.has(callId) ||
				(name !== undefined && customToolNames.has(name)));
		if (typeof message.content === "string") {
			const callId = message.callId ?? "";
			items.push({
				type: isCustomOutput(callId, message.name)
					? "custom_tool_call_output"
					: "function_call_output",
				call_id: callId,
				output: message.content,
			});
			return items;
		}
		const images = toolOutputImages(message.content);
		for (const part of message.content) {
			if (part.type === "tool_result") {
				const output = !images.length
					? part.output
					: caps.imageInput === "no"
						? `${part.output}\n[This model cannot receive the attached image.]`
						: [
								...(part.output ? [{ type: "input_text", text: part.output }] : []),
								...images.map((image) => ({
									type: "input_image",
									image_url: `data:${image.mediaType};base64,${image.dataBase64}`,
									detail: image.detail ?? "auto",
								})),
							];
				items.push({
					type: isCustomOutput(part.callId, part.name, part.toolKind)
						? "custom_tool_call_output"
						: "function_call_output",
					call_id: part.callId,
					output,
				});
			} else if (part.type === "text" && message.callId) {
				items.push({
					type: isCustomOutput(message.callId, message.name)
						? "custom_tool_call_output"
						: "function_call_output",
					call_id: message.callId,
					output: part.text,
				});
			}
		}
		return items;
	}

	if (typeof message.content === "string") {
		const textPart: Record<string, unknown> = {
			type: role === "assistant" ? "output_text" : "input_text",
			text: message.content,
			...(breakpoint ? { prompt_cache_breakpoint: breakpoint } : {}),
		};
		items.push({
			type: "message",
			role,
			content: [textPart],
		});
		return items;
	}

	const contentParts: Record<string, unknown>[] = [];
	const flushMessage = () => {
		if (contentParts.length === 0) return;
		const cloned = contentParts.map((part, idx) =>
			breakpoint && idx === contentParts.length - 1
				? { ...part, prompt_cache_breakpoint: breakpoint }
				: part,
		);
		items.push({
			type: "message",
			role,
			content: cloned,
		});
		contentParts.length = 0;
	};

	for (const part of message.content) {
		switch (part.type) {
			case "text": {
				contentParts.push({
					type: role === "assistant" ? "output_text" : "input_text",
					text: part.text,
				});
				break;
			}
			case "image": {
				if (caps.imageInput === "no") break;
				const imageUrl =
					part.url ??
					(part.dataBase64 ? `data:${part.mediaType};base64,${part.dataBase64}` : undefined);
				if (imageUrl) {
					contentParts.push({
						type: "input_image",
						image_url: imageUrl,
						detail: part.detail ?? "auto",
					});
				}
				break;
			}
			case "tool_call": {
				flushMessage();
				const isCustomCall =
					caps.customGrammarTools !== "no" &&
					(part.toolKind === "custom" ||
						customCallIds.has(part.callId) ||
						customToolNames.has(part.name));
				if (isCustomCall) {
					let customInput = part.argumentsJson;
					if (part.toolKind !== "custom") {
						try {
							const parsed: unknown = JSON.parse(part.argumentsJson);
							if (
								typeof parsed === "object" &&
								parsed !== null &&
								!Array.isArray(parsed) &&
								typeof (parsed as { readonly input?: unknown }).input === "string"
							) {
								customInput = (parsed as { readonly input: string }).input;
							}
						} catch {}
					}
					items.push({
						type: "custom_tool_call",
						call_id: part.callId,
						name: part.name,
						input: customInput,
					});
				} else {
					let functionArgs = part.argumentsJson;
					if (part.toolKind === "custom") {
						functionArgs = normalizeCustomToolArgumentsJson(part.argumentsJson);
					}
					items.push({
						type: "function_call",
						call_id: part.callId,
						name: part.name,
						arguments: functionArgs,
					});
				}
				break;
			}
			case "tool_result": {
				flushMessage();
				const isCustomResult =
					caps.customGrammarTools !== "no" &&
					(part.toolKind === "custom" ||
						customCallIds.has(part.callId) ||
						customToolNames.has(part.name));
				items.push({
					type: isCustomResult ? "custom_tool_call_output" : "function_call_output",
					call_id: part.callId,
					output: part.output,
				});
				break;
			}
			case "reasoning": {
				flushMessage();
				const sameEpoch =
					part.epoch === undefined ||
					request.prefixEpoch === undefined ||
					part.epoch === request.prefixEpoch;
				if (sameEpoch && caps.reasoningEncryptedInclude !== "no" && part.encryptedContent) {
					items.push({
						type: "reasoning",
						encrypted_content: part.encryptedContent,
						summary: part.summary ? [{ type: "summary_text", text: part.summary }] : [],
					});
				}
				break;
			}
		}
	}
	flushMessage();
	return items;
}

export interface FinalizeOpenAIRequestOptions {
	readonly transport?: "http" | "websocket";
	readonly capabilities?: Partial<ModelCapabilities>;
	readonly dialect?: WireDialectSpec;
}

export interface FinalizedOpenAIResponsesRequest {
	readonly payload: Record<string, unknown>;
	readonly inputItems: readonly Record<string, unknown>[];
	readonly serializedJson: string;
	readonly serializedBytes: Uint8Array<ArrayBuffer>;
	readonly byteLength: number;
	readonly requestDigest: string;
	readonly prefixDigest: string;
	readonly itemDigests: readonly string[];
	readonly sectionDigests: Readonly<Record<string, string>>;
	readonly strippedFields: readonly string[];
}

export function finalizeOpenAIResponsesRequest(
	request: InferenceRequest,
	options?: FinalizeOpenAIRequestOptions,
): Effect.Effect<FinalizedOpenAIResponsesRequest, InferenceFailure> {
	return Effect.gen(function* () {
		const transport = options?.transport ?? "http";
		const caps: Partial<ModelCapabilities> = {
			...request.capabilities,
			...options?.capabilities,
		};

		if (!request.model || request.model.trim().length === 0) {
			return yield* Effect.fail(
				new InferenceFailure({
					code: "bad_request",
					message: "Inference request requires a non-empty model slug",
					fatal: true,
					retryOwner: "none",
				}),
			);
		}

		// @guard:inference-request-previous-response-id
		if (request.previousResponseId !== undefined && transport !== "websocket") {
			return yield* Effect.fail(
				new InferenceFailure({
					code: "bad_request",
					message: "previousResponseId is forbidden on HTTP transport; use WebSocket continuation",
					fatal: true,
					retryOwner: "none",
				}),
			);
		}
		if (
			request.previousResponseId !== undefined &&
			transport === "websocket" &&
			caps.previousResponseId === "no"
		) {
			return yield* Effect.fail(
				new InferenceFailure({
					code: "bad_request",
					message: "previousResponseId capability is disabled for this model",
					fatal: true,
					retryOwner: "none",
				}),
			);
		}

		const strippedFields: string[] = [];
		const resolvedDialect =
			options?.dialect ?? resolveDefaultDialect(request.dialect ?? "openai", request.baseUrl);
		const hoistInstructions = shouldHoistInstructionsToInput(request.model, {
			dialect: resolvedDialect,
			capabilities: caps,
		});
		const leftOutApplied = applyLeftOutToMessages(request);
		const customToolNames = new Set<string>(
			(request.tools ?? []).filter((tool) => tool.kind === "custom").map((tool) => tool.name),
		);
		const customCallIds = new Set<string>();
		for (const msg of leftOutApplied.messages) {
			if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (
						part.type === "tool_call" &&
						(part.toolKind === "custom" || customToolNames.has(part.name))
					) {
						customCallIds.add(part.callId);
					}
				}
			}
		}
		const convertedItems: Record<string, unknown>[] = [];
		if (
			hoistInstructions &&
			request.instructions !== undefined &&
			request.instructions.length > 0
		) {
			convertedItems.push({
				type: "message",
				role: "developer",
				content: [{ type: "input_text", text: request.instructions }],
			});
		}
		let seenNonSystem = false;
		for (const msg of leftOutApplied.messages) {
			const isSystemLike = msg.role === "system" || msg.role === "developer";
			if (!isSystemLike) seenNonSystem = true;
			const effectiveMsg: InferenceMessage =
				isSystemLike && seenNonSystem && resolvedDialect.capabilities.inlineDeveloperAsUser
					? {
							role: "user",
							content:
								typeof msg.content === "string" ? `[${msg.role}]\n${msg.content}` : msg.content,
						}
					: msg;
			const converted = convertMessageToOpenAIItems(
				effectiveMsg,
				request,
				caps,
				customCallIds,
				customToolNames,
			);
			for (const item of converted) convertedItems.push(item);
		}

		const convertedInput =
			request.purpose !== "utility" &&
			request.promptCacheTtl !== undefined &&
			!leftOutApplied.messages.some((msg) => msg.cacheControl !== undefined)
				? markDeveloperBreakpoints(convertedItems, caps, request.promptCacheTtl)
				: convertedItems;

		// @guard:inference-request-stateless
		const payload: Record<string, unknown> = {
			model: request.model,
			input: convertedInput,
			stream: true,
			store: false,
		};

		if (
			!hoistInstructions &&
			request.instructions !== undefined &&
			request.instructions.length > 0
		) {
			payload.instructions = request.instructions;
		}

		if (request.tools && request.tools.length > 0) {
			const cleanTools: Record<string, unknown>[] = [];
			for (const tool of request.tools) {
				const sanitized = sanitizeToolDefinition(tool, caps, strippedFields);
				if (sanitized) cleanTools.push(sanitized);
			}
			if (cleanTools.length > 0) {
				payload.tools = cleanTools;
			}
		}

		if (request.toolChoice !== undefined) {
			if (request.toolChoice === "none") {
				if (caps.toolChoiceNone === "no") {
					strippedFields.push("tool_choice.none");
					payload.tool_choice = "auto";
				} else {
					payload.tool_choice = "none";
				}
			} else if (request.toolChoice === "auto" || request.toolChoice === "required") {
				payload.tool_choice = request.toolChoice;
			} else if (request.toolChoice.type === "function") {
				payload.tool_choice = {
					type: "function",
					name: request.toolChoice.name,
				};
			} else if (request.toolChoice.type === "allowed_tools") {
				if (caps.toolChoiceAllowedTools === "no") {
					strippedFields.push("tool_choice.allowed_tools");
					payload.tool_choice = "auto";
				} else {
					payload.tool_choice = {
						type: "allowed_tools",
						mode: "auto",
						tools: request.toolChoice.tools.map((name) => ({ type: "function", name })),
					};
				}
			}
		}

		if (request.parallelToolCalls !== undefined) {
			if (caps.parallelToolCalls !== "no") {
				payload.parallel_tool_calls = request.parallelToolCalls;
			} else {
				strippedFields.push("parallel_tool_calls");
			}
		}

		const descriptor = findModelDescriptor(request.model);
		if (request.maxOutputTokens !== undefined) {
			if (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0) {
				return yield* Effect.fail(
					new InferenceFailure({
						code: "bad_request",
						message: `Invalid maxOutputTokens: ${String(request.maxOutputTokens)}`,
						fatal: true,
						retryOwner: "none",
					}),
				);
			}
			payload.max_output_tokens = request.maxOutputTokens;
		} else if (descriptor?.capabilities.maxOutputTokens !== undefined) {
			payload.max_output_tokens = descriptor.capabilities.maxOutputTokens;
		}

		if (request.promptCacheKey !== undefined && request.promptCacheKey.length > 0) {
			if (caps.promptCacheKey !== "no") {
				payload.prompt_cache_key = request.promptCacheKey;
			} else {
				strippedFields.push("prompt_cache_key");
			}
		}

		if (request.purpose !== "utility" && request.promptCacheTtl !== undefined) {
			const retention = promptCacheRetention(request.promptCacheTtl, caps);
			if (Object.keys(retention).length) Object.assign(payload, retention);
			else strippedFields.push("prompt_cache_retention");
		}

		const reasoning: Record<string, unknown> = {};
		const effectiveEffort: ThinkingLevel | undefined =
			request.reasoningEffort ??
			(request.purpose === "utility" ? undefined : (descriptor?.defaultThinkingLevel ?? "high"));
		if (
			effectiveEffort !== undefined &&
			effectiveEffort !== "none" &&
			caps.reasoningEffort !== "no"
		) {
			const effortOrder = ["minimal", "low", "medium", "high", "xhigh"] as const;
			let mapped: (typeof effortOrder)[number] =
				effectiveEffort === "max" ? "xhigh" : effectiveEffort;
			if (descriptor) {
				const supported = descriptor.thinkingLevels
					.map((lvl) => (lvl === "max" ? "xhigh" : lvl))
					.filter((lvl): lvl is (typeof effortOrder)[number] =>
						(effortOrder as readonly string[]).includes(lvl),
					);
				if (supported.length > 0 && !supported.includes(mapped)) {
					const targetRank = effortOrder.indexOf(mapped);
					const lower = supported.filter((lvl) => effortOrder.indexOf(lvl) <= targetRank);
					mapped = lower.at(-1) ?? supported[0] ?? "high";
				}
			}
			reasoning.effort = mapped;
		} else if (request.reasoningEffort !== undefined && caps.reasoningEffort === "no") {
			strippedFields.push("reasoning.effort");
		}
		if (request.reasoningSummary !== undefined) {
			if (caps.reasoningSummary !== "no") {
				reasoning.summary = request.reasoningSummary;
			} else {
				strippedFields.push("reasoning.summary");
			}
		}
		if (Object.keys(reasoning).length > 0) {
			payload.reasoning = reasoning;
		}

		const wantsEncryptedInclude =
			request.includeEncryptedReasoning === true ||
			(request.includeEncryptedReasoning !== false &&
				(Object.keys(reasoning).length > 0 || caps.reasoningEncryptedInclude === "yes"));
		const includeFields: string[] = [];
		if (wantsEncryptedInclude && caps.reasoningEncryptedInclude !== "no") {
			includeFields.push("reasoning.encrypted_content");
		} else if (
			request.includeEncryptedReasoning === true &&
			caps.reasoningEncryptedInclude === "no"
		) {
			strippedFields.push("include");
		}
		const hasHostedWebSearch =
			Array.isArray(payload.tools) &&
			payload.tools.some(
				(tool) =>
					isPlainRecord(tool) &&
					typeof tool.type === "string" &&
					tool.type.startsWith("web_search"),
			);
		if (hasHostedWebSearch) {
			includeFields.push("web_search_call.action.sources");
		}
		if (includeFields.length > 0) {
			payload.include = includeFields;
		}

		const textConfig: Record<string, unknown> = {};
		if (request.textVerbosity !== undefined) {
			if (caps.textVerbosity !== "no") {
				textConfig.verbosity = request.textVerbosity;
			} else {
				strippedFields.push("text.verbosity");
			}
		}
		if (request.textFormat !== undefined) {
			if (request.textFormat.type === "text") {
				textConfig.format = { type: "text" };
			} else if (request.textFormat.type === "json_object") {
				textConfig.format = { type: "json_object" };
				// external(OpenAI Responses API): text.format json_object is rejected with HTTP 400 unless an input message contains the word "json".
				if (!/json/iu.test(JSON.stringify(payload.input)))
					payload.input = [
						{ type: "message", role: "developer", content: "Respond with a JSON object." },
						...(payload.input as unknown[]),
					];
			} else if (request.textFormat.type === "json_schema") {
				const formatObj: Record<string, unknown> = {
					type: "json_schema",
					name: request.textFormat.name ?? "response",
					schema: request.textFormat.schema ?? { type: "object", properties: {} },
				};
				if (request.textFormat.strict !== undefined) {
					if (caps.textFormatStrict !== "no") {
						formatObj.strict = request.textFormat.strict;
					} else {
						strippedFields.push("text.format.strict");
					}
				}
				textConfig.format = formatObj;
			}
		}
		if (Object.keys(textConfig).length > 0) {
			payload.text = textConfig;
		}

		if (request.serviceTier !== undefined) {
			if (caps.serviceTier === "yes") {
				payload.service_tier = request.serviceTier;
			} else {
				strippedFields.push("service_tier");
			}
		}

		if (transport === "websocket" && request.previousResponseId !== undefined) {
			payload.previous_response_id = request.previousResponseId;
		}

		const layout = request.purpose === "utility" ? undefined : request.layoutPayload;
		const laidOut =
			layout !== undefined
				? yield* Effect.try({
						try: () => layout(payload),
						catch: (error) =>
							new InferenceFailure({
								code: "bad_request",
								message: `Request layout rejected the payload: ${error instanceof Error ? error.message : String(error)}`,
								fatal: true,
								retryOwner: "none",
							}),
					})
				: payload;
		const inputItems = Array.isArray(laidOut.input)
			? (laidOut.input as Record<string, unknown>[])
			: convertedInput;
		const serializedJson = JSON.stringify(laidOut);
		const serializedBytes = new Uint8Array(textEncoder.encode(serializedJson));
		const requestDigest = sha256Hex(serializedBytes);

		const sectionDigests: Record<string, string> = {};
		for (const key of [
			"instructions",
			"tools",
			"tool_choice",
			"reasoning",
			"text",
			"service_tier",
			"prompt_cache_key",
			"prompt_cache_retention",
			"prompt_cache_options",
			"parallel_tool_calls",
		] as const) {
			if (laidOut[key] !== undefined) {
				sectionDigests[key] = sha256Hex(textEncoder.encode(JSON.stringify(laidOut[key])));
			}
		}

		const itemDigests = inputItems.map((item) =>
			sha256Hex(textEncoder.encode(JSON.stringify(item))),
		);
		const prefixDigest = sha256Hex(
			textEncoder.encode(
				JSON.stringify({
					sections: sectionDigests,
					input: inputItems,
				}),
			),
		);

		return {
			payload: laidOut,
			inputItems,
			serializedJson,
			serializedBytes,
			byteLength: serializedBytes.byteLength,
			requestDigest,
			prefixDigest,
			itemDigests,
			sectionDigests,
			strippedFields,
		};
	});
}
