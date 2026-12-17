import type { CapabilityName, CapabilitySetting } from "./types.ts";

export const QUALIFICATION_QUESTIONS = [
	{
		id: 1,
		key: "responses_streaming",
		title: "Responses API SSE streaming",
		capabilities: [] as readonly CapabilityName[],
		defaultSetting: "yes" as CapabilitySetting,
		probeDescription:
			"Verify Responses API accepts stream=true and delivers SSE frames ending in response.completed.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 2,
		key: "responses_store_false",
		title: "Responses API stateless store:false",
		capabilities: [] as readonly CapabilityName[],
		defaultSetting: "yes" as CapabilitySetting,
		probeDescription:
			"Verify Responses API accepts store=false without retaining server-side response state.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 3,
		key: "zstd_compression",
		title: "Zstandard request compression",
		capabilities: ["zstd"] as readonly CapabilityName[],
		defaultSetting: "try" as CapabilitySetting,
		probeDescription:
			"Verify Content-Encoding: zstd request bodies above threshold are accepted and decoded.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 4,
		key: "prompt_cache_key",
		title: "Prompt cache key routing",
		capabilities: ["promptCacheKey"] as readonly CapabilityName[],
		defaultSetting: "try" as CapabilitySetting,
		probeDescription:
			"Verify prompt_cache_key is accepted and improves cached input token hits on repeated prefixes.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 5,
		key: "prompt_cache_retention",
		title: "Prompt cache retention 30m and 12h",
		capabilities: [
			"promptCacheOptionsTtl",
			"promptCacheOptionsTtl12h",
			"promptCacheNestedTtl",
			"promptCacheNestedTtl12h",
			"promptCacheOptionsExplicit",
		] as readonly CapabilityName[],
		defaultSetting: "hold" as CapabilitySetting,
		probeDescription:
			"Qualify each prompt_cache_retention value (30m or 12h) and explicit prompt_cache_breakpoint independently.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 6,
		key: "reasoning_encrypted_include",
		title: "Encrypted reasoning include",
		capabilities: ["reasoningEncryptedInclude"] as readonly CapabilityName[],
		defaultSetting: "try" as CapabilitySetting,
		probeDescription:
			"Verify include=['reasoning.encrypted_content'] returns replayable encrypted reasoning items.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 7,
		key: "reasoning_effort_summary",
		title: "Reasoning effort and summary",
		capabilities: ["reasoningEffort", "reasoningSummary"] as readonly CapabilityName[],
		defaultSetting: "try" as CapabilitySetting,
		probeDescription:
			"Verify reasoning.effort and reasoning.summary parameters are accepted across model levels.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 8,
		key: "text_verbosity",
		title: "Text verbosity control",
		capabilities: ["textVerbosity"] as readonly CapabilityName[],
		defaultSetting: "try" as CapabilitySetting,
		probeDescription: "Verify text.verbosity (low/medium/high) is accepted without rejection.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 9,
		key: "strict_json_schema",
		title: "Strict JSON Schema text format",
		capabilities: ["textFormatStrict"] as readonly CapabilityName[],
		defaultSetting: "try" as CapabilitySetting,
		probeDescription:
			"Verify text.format with type=json_schema and strict=true enforces schema-conforming output.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 10,
		key: "top_level_function_tools",
		title: "Top-level function tool definitions",
		capabilities: ["topLevelFunctionTools"] as readonly CapabilityName[],
		defaultSetting: "yes" as CapabilitySetting,
		probeDescription:
			"Verify top-level Responses function tool declarations invoke and round-trip call outputs.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 11,
		key: "custom_grammar_tools",
		title: "Custom grammar tool definitions",
		capabilities: ["customGrammarTools"] as readonly CapabilityName[],
		defaultSetting: "hold" as CapabilitySetting,
		probeDescription:
			"Verify custom grammar tools (e.g., Lark/CFG grammar definitions) are accepted by the endpoint.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 12,
		key: "hosted_search",
		title: "Hosted search tools",
		capabilities: ["hostedTools"] as readonly CapabilityName[],
		defaultSetting: "hold" as CapabilitySetting,
		probeDescription:
			"Verify hosted web search tool declarations are permitted on the subscription route.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 13,
		key: "tool_choice_allowed_tools",
		title: "Tool choice allowed_tools constraint",
		capabilities: ["toolChoiceAllowedTools"] as readonly CapabilityName[],
		defaultSetting: "try" as CapabilitySetting,
		probeDescription:
			"Verify tool_choice with allowed_tools restricts callable tools without parameter rejection.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 14,
		key: "websocket_continuation",
		title: "WebSocket continuation",
		capabilities: ["webSocket", "previousResponseId"] as readonly CapabilityName[],
		defaultSetting: "hold" as CapabilitySetting,
		probeDescription:
			"Verify persistent WebSocket Responses transport supports previous_response_id continuation.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 15,
		key: "websocket_steer",
		title: "WebSocket turn steering",
		capabilities: ["webSocketSteer"] as readonly CapabilityName[],
		defaultSetting: "hold" as CapabilitySetting,
		probeDescription:
			"Verify live in-flight WebSocket steer messages are accepted on an active response stream.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 16,
		key: "typed_decisions",
		title: "Typed decisions endpoint",
		capabilities: ["typedDecisions"] as readonly CapabilityName[],
		defaultSetting: "no" as CapabilitySetting,
		probeDescription:
			"Verify /v1/decisions typed batch endpoint is available and returns calibrated answers.",
		requiresLiveOwnerEvidence: true,
	},
	{
		id: 17,
		key: "fast_mode",
		title: "Fast mode",
		capabilities: ["serviceTier"] as readonly CapabilityName[],
		defaultSetting: "no" as CapabilitySetting,
		probeDescription:
			"Verify service_tier=fast is accepted on the subscription route and that the response confirms the fast tier.",
		requiresLiveOwnerEvidence: true,
	},
] as const;
