import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

type ProviderAuthMechanism = "oauth" | "api_key" | "local" | "custom";

interface ProviderPresetDescriptor {
	readonly id: string;
	readonly label: string;
	readonly mechanism: ProviderAuthMechanism;
	readonly envVar?: string;
	readonly defaultBaseUrl: string;
	readonly modelsPath: string;
	readonly keyUrl?: string;
	readonly isDefaultSettlement: boolean;
	readonly allowSaveAnyway: boolean;
}

const CUSTOM_PRESET: ProviderPresetDescriptor = {
	id: "custom",
	label: "Custom OpenAI-compatible server",
	mechanism: "custom",
	defaultBaseUrl: "",
	modelsPath: "/v1/models",
	isDefaultSettlement: false,
	allowSaveAnyway: true,
};

const PROVIDER_PRESETS: readonly ProviderPresetDescriptor[] = [
	{
		id: "chatgpt",
		label: "ChatGPT / OpenAI Account",
		mechanism: "oauth",
		defaultBaseUrl: "https://api.openai.com",
		modelsPath: "/v1/models",
		keyUrl: "https://platform.openai.com/api-keys",
		isDefaultSettlement: true,
		allowSaveAnyway: false,
	},
	{
		id: "openai",
		label: "OpenAI API",
		mechanism: "api_key",
		envVar: "OPENAI_API_KEY",
		defaultBaseUrl: "https://api.openai.com",
		modelsPath: "/v1/models",
		keyUrl: "https://platform.openai.com/api-keys",
		isDefaultSettlement: true,
		allowSaveAnyway: false,
	},
	{
		id: "anthropic",
		label: "Anthropic",
		mechanism: "api_key",
		envVar: "ANTHROPIC_API_KEY",
		defaultBaseUrl: "https://api.anthropic.com",
		modelsPath: "/v1/models",
		keyUrl: "https://console.anthropic.com/settings/keys",
		isDefaultSettlement: true,
		allowSaveAnyway: false,
	},
	{
		id: "google",
		label: "Google Gemini",
		mechanism: "api_key",
		envVar: "GEMINI_API_KEY",
		defaultBaseUrl: "https://generativelanguage.googleapis.com",
		modelsPath: "/v1beta/models",
		keyUrl: "https://aistudio.google.com/apikey",
		isDefaultSettlement: true,
		allowSaveAnyway: false,
	},
	{
		id: "openrouter",
		label: "OpenRouter",
		mechanism: "api_key",
		envVar: "OPENROUTER_API_KEY",
		defaultBaseUrl: "https://openrouter.ai/api",
		modelsPath: "/v1/models",
		keyUrl: "https://openrouter.ai/keys",
		isDefaultSettlement: true,
		allowSaveAnyway: false,
	},
	{
		id: "ollama",
		label: "Ollama",
		mechanism: "local",
		defaultBaseUrl: "http://127.0.0.1:11434",
		modelsPath: "/v1/models",
		isDefaultSettlement: false,
		allowSaveAnyway: false,
	},
	{
		id: "lmstudio",
		label: "LM Studio",
		mechanism: "local",
		defaultBaseUrl: "http://127.0.0.1:1234",
		modelsPath: "/v1/models",
		isDefaultSettlement: false,
		allowSaveAnyway: false,
	},
	{
		id: "custom",
		label: "Custom OpenAI-compatible server",
		mechanism: "custom",
		defaultBaseUrl: "",
		modelsPath: "/v1/models",
		isDefaultSettlement: false,
		allowSaveAnyway: true,
	},
] as const;

interface SettledProviderEntry {
	readonly preset: ProviderPresetDescriptor;
	readonly source: "env" | "oauth";
	readonly envVar?: string;
}

interface ProviderSettlementSnapshot {
	readonly mode: "defaults" | "configured";
	readonly settled: readonly SettledProviderEntry[];
	readonly hasUsableProvider: boolean;
}

export function settleDefaultProvidersFromEnv(
	options: {
		readonly env?: Readonly<Record<string, string | undefined>>;
		readonly signedInOAuthPresets?: ReadonlySet<string>;
		readonly hasExplicitUserConfig?: boolean;
	} = {},
): ProviderSettlementSnapshot {
	const env = options.env ?? process.env;
	const oauth = options.signedInOAuthPresets ?? new Set<string>();
	const settled: SettledProviderEntry[] = [];
	for (const preset of PROVIDER_PRESETS) {
		if (!preset.isDefaultSettlement) continue;
		if (oauth.has(preset.id)) {
			settled.push({ preset, source: "oauth" });
			continue;
		}
		if (preset.envVar !== undefined) {
			const val = env[preset.envVar];
			if (typeof val === "string" && val.trim().length > 0) {
				settled.push({ preset, source: "env", envVar: preset.envVar });
			}
		}
	}
	return {
		mode: options.hasExplicitUserConfig ? "configured" : "defaults",
		settled,
		hasUsableProvider: settled.length > 0,
	};
}

interface ProviderValidationOutcome {
	readonly ok: boolean;
	readonly presetId: string;
	readonly status:
		| "ready"
		| "unauthorized"
		| "unreachable"
		| "invalid_url"
		| "missing_key"
		| "server_error";
	readonly focusField: "keyField" | "urlField" | null;
	readonly message: string;
	readonly modelsCount: number;
	readonly allowSaveAnyway: boolean;
}

type SettlementFetch = (url: string, init: RequestInit) => Promise<Response>;

const ModelsListSchema = Schema.Struct({
	data: Schema.optionalKey(Schema.Array(Schema.Unknown)),
	models: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});

function buildModelsUrl(preset: ProviderPresetDescriptor, baseUrlOverride?: string): string | null {
	const rawBase = (baseUrlOverride ?? preset.defaultBaseUrl).trim();
	if (!rawBase) return null;
	const parsed = URL.parse(rawBase);
	if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
	if (parsed.username || parsed.password) return null;
	const cleanPath = parsed.pathname.replace(/\/+$/u, "");
	const suffix = preset.modelsPath.startsWith("/") ? preset.modelsPath : `/${preset.modelsPath}`;
	return `${parsed.origin}${cleanPath}${suffix}`;
}

export function validateProviderBeforeSave(options: {
	readonly presetId: string;
	readonly apiKey?: string;
	readonly baseUrl?: string;
	readonly fetchFn?: SettlementFetch;
	readonly timeoutMs?: number;
}): Effect.Effect<ProviderValidationOutcome> {
	return Effect.gen(function* () {
		const preset = PROVIDER_PRESETS.find((p) => p.id === options.presetId) ?? CUSTOM_PRESET;
		const url = buildModelsUrl(preset, options.baseUrl);
		if (url === null) {
			return {
				ok: false,
				presetId: preset.id,
				status: "invalid_url",
				focusField: "urlField",
				message: "Enter a valid http(s) server URL without embedded credentials.",
				modelsCount: 0,
				allowSaveAnyway: preset.allowSaveAnyway,
			};
		}
		const apiKey = options.apiKey?.trim() ?? "";
		if (preset.mechanism === "api_key" && apiKey.length === 0) {
			return {
				ok: false,
				presetId: preset.id,
				status: "missing_key",
				focusField: "keyField",
				message: `Paste your ${preset.label} API key before saving.`,
				modelsCount: 0,
				allowSaveAnyway: false,
			};
		}
		const headers: Record<string, string> = { accept: "application/json" };
		if (apiKey.length > 0) {
			if (preset.id === "anthropic") {
				headers["x-api-key"] = apiKey;
				headers["anthropic-version"] = "2023-06-01";
			} else if (preset.id === "google") {
				headers["x-goog-api-key"] = apiKey;
			} else {
				headers.authorization = `Bearer ${apiKey}`;
			}
		}
		const fetchFn = options.fetchFn ?? globalThis.fetch;
		const timeoutMs = options.timeoutMs ?? 12_000;
		const controller = new AbortController();
		const call = Effect.tryPromise({
			try: () => fetchFn(url, { method: "GET", headers, signal: controller.signal }),
			catch: (err) => (err instanceof Error ? err.message : String(err)),
		}).pipe(
			Effect.flatMap((res) =>
				Effect.tryPromise({
					try: async () => ({
						status: res.status,
						ok: res.ok,
						body: await res.text().catch(() => ""),
					}),
					catch: (err) => (err instanceof Error ? err.message : String(err)),
				}),
			),
		);
		const timed = yield* Effect.timeoutOption(call, Duration.millis(timeoutMs)).pipe(
			Effect.ensuring(Effect.sync(() => controller.abort())),
			Effect.catch((msg) =>
				Effect.succeed(
					Option.some({
						status: 0,
						ok: false,
						body: typeof msg === "string" ? msg : String(msg),
					}),
				),
			),
		);
		if (Option.isNone(timed)) {
			return {
				ok: false,
				presetId: preset.id,
				status: "unreachable",
				focusField:
					preset.mechanism === "local" || preset.mechanism === "custom" ? "urlField" : null,
				message: `${preset.label} timed out while checking ${url}.`,
				modelsCount: 0,
				allowSaveAnyway: preset.allowSaveAnyway,
			};
		}
		const res = timed.value;
		if (res.status === 0) {
			return {
				ok: false,
				presetId: preset.id,
				status: "unreachable",
				focusField:
					preset.mechanism === "local" || preset.mechanism === "custom" ? "urlField" : null,
				message: `Could not reach ${preset.label}: ${res.body || "connection failed"}.`,
				modelsCount: 0,
				allowSaveAnyway: preset.allowSaveAnyway,
			};
		}
		if (res.status === 401 || res.status === 403) {
			return {
				ok: false,
				presetId: preset.id,
				status: "unauthorized",
				focusField: "keyField",
				message: `${preset.label} rejected this API key (HTTP ${res.status}).`,
				modelsCount: 0,
				allowSaveAnyway: preset.allowSaveAnyway,
			};
		}
		if (res.status === 404) {
			return {
				ok: false,
				presetId: preset.id,
				status: "invalid_url",
				focusField: "urlField",
				message: `Models endpoint not found at ${url} (HTTP 404).`,
				modelsCount: 0,
				allowSaveAnyway: preset.allowSaveAnyway,
			};
		}
		if (!res.ok) {
			return {
				ok: false,
				presetId: preset.id,
				status: "server_error",
				focusField: preset.mechanism === "custom" ? "urlField" : null,
				message: `${preset.label} returned HTTP ${res.status}.`,
				modelsCount: 0,
				allowSaveAnyway: preset.allowSaveAnyway,
			};
		}
		let modelsCount = 0;
		try {
			const parsed = Schema.decodeUnknownOption(ModelsListSchema)(JSON.parse(res.body));
			if (Option.isSome(parsed)) {
				modelsCount = parsed.value.data?.length ?? parsed.value.models?.length ?? 0;
			}
		} catch {}
		return {
			ok: true,
			presetId: preset.id,
			status: "ready",
			focusField: null,
			message:
				modelsCount > 0
					? `${preset.label} connected (${modelsCount} models available).`
					: `${preset.label} connected.`,
			modelsCount,
			allowSaveAnyway: preset.allowSaveAnyway,
		};
	});
}
