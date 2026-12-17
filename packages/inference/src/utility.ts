import { utf8ByteLength } from "@hudson/protocol/codec";
import type { ModelProviderKind, ThinkingLevel } from "@hudson/protocol/harness-models";
import type { InferenceProfileId, ProjectId, StaffId, ThreadId } from "@hudson/protocol/ids";
import { compileJsonSchema, type JsonSchemaIssue } from "@hudson/protocol/json-schema-runtime";
import { offeredEffort, PURPOSE_EFFORT } from "@hudson/protocol/model-roles";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import {
	BACKGROUND_CONSENT_TEXT_VERSION,
	type GovernorError,
	type HudsonModelDescriptor,
	type InferenceContentPart,
	type InferenceMessage,
	InferenceProvider,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceRequest,
	type ModelCapabilities,
	PlanGovernor,
	type PlanGovernorService,
	type UsageMeasurement,
	UtilityError,
} from "./types.ts";

const UTILITY_CACHE_MIN_TOKENS = 1_024;

const UTILITY_PURPOSES = [
	"guard",
	"memory",
	"triage",
	"summary",
	"title",
	"probe",
	"mcp_sampling",
] as const;

type UtilityPurpose = (typeof UTILITY_PURPOSES)[number];

type UtilityContentPart =
	| { readonly type: "input_text"; readonly text: string }
	| { readonly type: "input_json"; readonly data: unknown }
	| {
			readonly type: "input_image";
			readonly image_url: string;
			readonly mediaType?: string;
			readonly detail?: "auto" | "low" | "high";
	  }
	| { readonly type: "text"; readonly text: string }
	| {
			readonly type: "image";
			readonly mediaType: string;
			readonly dataBase64?: string;
			readonly url?: string;
			readonly detail?: "auto" | "low" | "high";
	  };

export interface UtilityMessage {
	readonly role: "system" | "developer" | "user" | "assistant";
	readonly content: string | readonly UtilityContentPart[];
	readonly name?: string;
}

interface UtilityConsentContext {
	readonly purpose: UtilityPurpose;
	readonly profileId?: InferenceProfileId;
	readonly threadId?: ThreadId;
	readonly projectId?: ProjectId;
	readonly staffId?: StaffId;
	readonly backgroundConsentVersion?: number;
}

type UtilityConsentChecker = (
	context: UtilityConsentContext,
) => Effect.Effect<boolean, UtilityError>;

interface UtilityCompletionRequest {
	readonly requestId?: string;
	readonly purpose: UtilityPurpose;
	readonly formatName: string;
	readonly schema: Record<string, unknown>;
	readonly messages: readonly UtilityMessage[];
	readonly model?: HudsonModelDescriptor;
	readonly profileId?: InferenceProfileId;
	readonly threadId?: ThreadId;
	readonly projectId?: ProjectId;
	readonly staffId?: StaffId;
	readonly runId?: string;
	readonly cacheKey?: string;
	readonly maxOutputTokens?: number;
	readonly capabilities?: Partial<ModelCapabilities>;
	readonly backgroundConsentVersion?: number;
	readonly signal?: AbortSignal;
}

interface UtilityCompletionResult<T = unknown> {
	readonly output: T;
	readonly rawText: string;
	readonly purpose: UtilityPurpose;
	readonly formatName: string;
	readonly model: string;
	readonly provider: ModelProviderKind;
	readonly responseId: string;
	readonly reasoningEffort?: ThinkingLevel;
	readonly usage: UsageMeasurement;
}

export interface PictureRequest {
	readonly requestId: string;
	readonly prompt: string;
	readonly from?: { readonly mediaType: string; readonly dataBase64: string };
	readonly threadId?: ThreadId;
}

interface PictureResult {
	readonly bytes: Uint8Array;
	readonly format: string;
	readonly model: string;
	readonly tokens: number | null;
}

const PICTURE_MODEL = "gpt-image-2.5-flare";
const PICTURE_FORMAT = "webp";

interface UtilityInferenceOptions {
	readonly provider: InferenceProviderService;
	readonly defaultModel: HudsonModelDescriptor;
	readonly defaultProfileId?: InferenceProfileId;
	readonly capabilities?: () => Partial<ModelCapabilities>;
	readonly governor?: PlanGovernorService;
	readonly checkConsent?: UtilityConsentChecker;
	readonly requireBackgroundConsent?: boolean;
}

export interface UtilityInferenceServiceShape {
	readonly complete: <T = unknown>(
		request: UtilityCompletionRequest,
	) => Effect.Effect<UtilityCompletionResult<T>, UtilityError>;
	readonly picture: (request: PictureRequest) => Effect.Effect<PictureResult, UtilityError>;
}

export class UtilityInferenceService extends Context.Service<
	UtilityInferenceService,
	UtilityInferenceServiceShape
>()("@hudson/inference/UtilityInferenceService") {}

const VALID_PURPOSES = new Set<string>(UTILITY_PURPOSES);
const FORMAT_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/u;
const DATA_URL_RE = /^data:([^;,]+);base64,(.+)$/u;

const purposeEffort = (purpose: UtilityPurpose, model: HudsonModelDescriptor): ThinkingLevel =>
	offeredEffort(model.reasoningLevels, PURPOSE_EFFORT[purpose], false) ??
	model.defaultReasoningLevel;

function utilityPrefixEligibleForCache(messages: readonly UtilityMessage[]): boolean {
	let bytes = 0;
	for (const message of messages) {
		if (message.role !== "system" && message.role !== "developer") {
			break;
		}
		if (typeof message.content === "string") {
			bytes += utf8ByteLength(message.content);
		} else {
			for (const part of message.content) {
				if (part.type === "input_text" || part.type === "text") {
					bytes += utf8ByteLength(part.text);
				} else if (part.type === "input_json") {
					bytes += utf8ByteLength(JSON.stringify(part.data));
				}
			}
		}
	}
	return Math.ceil(bytes / 4) >= UTILITY_CACHE_MIN_TOKENS;
}

function inferImageMediaType(url: string): string {
	const lowered = url.toLowerCase();
	if (lowered.endsWith(".jpg") || lowered.endsWith(".jpeg")) return "image/jpeg";
	if (lowered.endsWith(".webp")) return "image/webp";
	if (lowered.endsWith(".gif")) return "image/gif";
	return "image/png";
}

function mapContentPart(part: UtilityContentPart): InferenceContentPart {
	if (part.type === "input_text" || part.type === "text") {
		return { type: "text", text: part.text };
	}
	if (part.type === "input_json") {
		return { type: "text", text: JSON.stringify(part.data) };
	}
	if (part.type === "image") {
		return {
			type: "image",
			mediaType: part.mediaType,
			...(part.dataBase64 !== undefined ? { dataBase64: part.dataBase64 } : {}),
			...(part.url !== undefined ? { url: part.url } : {}),
			...(part.detail !== undefined ? { detail: part.detail } : {}),
		};
	}
	const dataMatch = DATA_URL_RE.exec(part.image_url);
	if (dataMatch !== null) {
		const mediaType = part.mediaType ?? dataMatch[1] ?? "image/png";
		const dataBase64 = dataMatch[2] ?? "";
		return {
			type: "image",
			mediaType,
			dataBase64,
			...(part.detail !== undefined ? { detail: part.detail } : {}),
		};
	}
	return {
		type: "image",
		mediaType: part.mediaType ?? inferImageMediaType(part.image_url),
		url: part.image_url,
		...(part.detail !== undefined ? { detail: part.detail } : {}),
	};
}

function mapUtilityMessages(messages: readonly UtilityMessage[]): readonly InferenceMessage[] {
	return messages.map((message): InferenceMessage => {
		const role: InferenceMessage["role"] = message.role === "system" ? "developer" : message.role;
		const content: InferenceMessage["content"] =
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => mapContentPart(part));
		return {
			role,
			content,
			...(message.name !== undefined ? { name: message.name } : {}),
		};
	});
}

function formatSchemaIssues(issues: readonly JsonSchemaIssue[]): string {
	return issues
		.slice(0, 5)
		.map((issue) => `${issue.path} (${issue.keyword}): ${issue.message}`)
		.join("; ");
}

function mapGovernorError(error: GovernorError): UtilityError {
	if (error.code === "consent_required") {
		return new UtilityError({
			code: "consent_required",
			message: error.message,
		});
	}
	return new UtilityError({
		code: "provider_failed",
		message: `Plan governor rejected utility lease (${error.code}): ${error.message}`,
	});
}

function mapProviderError(error: InferenceProviderError): UtilityError {
	return new UtilityError({
		code: "provider_failed",
		message: `Utility inference provider failed (${error._tag}): ${error.message}`,
	});
}

export function makeUtilityInferenceService(
	options: UtilityInferenceOptions,
): Effect.Effect<UtilityInferenceServiceShape> {
	return Effect.gen(function* () {
		const seqRef = yield* Ref.make(0);

		const dispatched = (
			inferenceRequest: InferenceRequest,
			request: Pick<
				UtilityCompletionRequest,
				"threadId" | "projectId" | "staffId" | "runId" | "backgroundConsentVersion"
			>,
			profileId: InferenceProfileId | undefined,
		) => {
			const dispatch = options.provider
				.complete(inferenceRequest)
				.pipe(Effect.mapError(mapProviderError));
			const { governor } = options;
			if (governor === undefined || profileId === undefined) return dispatch;
			return Effect.scoped(
				Effect.gen(function* () {
					const lease = yield* governor
						.acquireLease({
							requestId: inferenceRequest.requestId,
							profileId,
							priority: "utility",
							...(request.threadId !== undefined ? { threadId: request.threadId } : {}),
							...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
							...(request.staffId !== undefined ? { staffId: request.staffId } : {}),
							...(request.runId !== undefined ? { runId: request.runId } : {}),
							...(request.backgroundConsentVersion !== undefined
								? { backgroundConsentVersion: request.backgroundConsentVersion }
								: {}),
						})
						.pipe(Effect.mapError(mapGovernorError));
					yield* lease.markActiveRequest(true);
					return yield* dispatch.pipe(Effect.ensuring(lease.markActiveRequest(false)));
				}),
			);
		};

		// invariant(mission-control-10): one request asks one named picture model for one picture. If the account cannot use it, the request fails and nothing else is tried.
		const picture = (request: PictureRequest) =>
			Effect.gen(function* () {
				const model = options.defaultModel;
				const response = yield* dispatched(
					{
						requestId: request.requestId,
						model: model.slug,
						provider: model.provider,
						instructions: "Make exactly one picture of what is asked. Do not write anything.",
						messages: [
							{
								role: "user",
								content: [
									{ type: "text", text: request.prompt },
									...(request.from ? [{ type: "image" as const, ...request.from }] : []),
								],
							},
						],
						tools: [
							{
								kind: "hosted",
								name: "image_generation",
								description: "Make a picture.",
								hostedType: "image_generation",
								hostedOptions: { model: PICTURE_MODEL, output_format: PICTURE_FORMAT },
							},
						],
						toolChoice: "auto",
						capabilities: { ...(options.capabilities?.() ?? {}), hostedTools: "yes" },
						purpose: "utility",
					},
					request,
					options.defaultProfileId,
				);
				const [made] = response.pictures ?? [];
				if (made === undefined)
					return yield* new UtilityError({
						code: "invalid_output",
						message: "This account did not return a picture.",
					});
				return {
					bytes: Uint8Array.from(Buffer.from(made, "base64")),
					format: PICTURE_FORMAT,
					model: PICTURE_MODEL,
					tokens: response.usage.totalTokens,
				};
			});

		const complete = <T = unknown>(
			request: UtilityCompletionRequest,
		): Effect.Effect<UtilityCompletionResult<T>, UtilityError> =>
			Effect.gen(function* () {
				if (!VALID_PURPOSES.has(request.purpose)) {
					return yield* new UtilityError({
						code: "invalid_output",
						message: `Unsupported utility purpose: ${String(request.purpose)}`,
					});
				}
				if (!FORMAT_NAME_RE.test(request.formatName)) {
					return yield* new UtilityError({
						code: "schema_mismatch",
						message: `Invalid utility formatName: ${request.formatName}`,
					});
				}
				if (request.messages.length === 0) {
					return yield* new UtilityError({
						code: "invalid_output",
						message: "Utility completion requires at least one message",
					});
				}
				if (request.signal?.aborted) {
					return yield* new UtilityError({
						code: "provider_failed",
						message: "Utility completion aborted before dispatch",
					});
				}

				const compiledSchema = compileJsonSchema(request.schema);
				if (!compiledSchema.ok) {
					return yield* new UtilityError({
						code: "schema_mismatch",
						message: `Invalid utility JSON schema: ${formatSchemaIssues(compiledSchema.schemaIssues)}`,
					});
				}

				const resolvedProfileId = request.profileId ?? options.defaultProfileId;
				const consentContext: UtilityConsentContext = {
					purpose: request.purpose,
					...(resolvedProfileId !== undefined ? { profileId: resolvedProfileId } : {}),
					...(request.threadId !== undefined ? { threadId: request.threadId } : {}),
					...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
					...(request.staffId !== undefined ? { staffId: request.staffId } : {}),
					...(request.backgroundConsentVersion !== undefined
						? { backgroundConsentVersion: request.backgroundConsentVersion }
						: {}),
				};

				if (options.checkConsent !== undefined) {
					const allowed = yield* options.checkConsent(consentContext);
					if (!allowed) {
						return yield* new UtilityError({
							code: "consent_required",
							message: `Consent required for utility inference purpose "${request.purpose}"`,
						});
					}
				} else if (
					options.requireBackgroundConsent === true &&
					(request.backgroundConsentVersion === undefined ||
						request.backgroundConsentVersion < BACKGROUND_CONSENT_TEXT_VERSION)
				) {
					return yield* new UtilityError({
						code: "consent_required",
						message: `Background consent version ${BACKGROUND_CONSENT_TEXT_VERSION} required for utility purpose "${request.purpose}"`,
					});
				}

				const caps: Partial<ModelCapabilities> = {
					...(options.capabilities?.() ?? {}),
					...(request.capabilities ?? {}),
				};
				if (caps.textFormatStrict === "no") {
					return yield* new UtilityError({
						code: "provider_failed",
						message: "Strict JSON schema output is not supported by active model capabilities",
					});
				}

				const model = request.model ?? options.defaultModel;
				const reasoningEffort =
					caps.reasoningEffort === "no" ? undefined : purposeEffort(request.purpose, model);
				const mappedMessages = mapUtilityMessages(request.messages);
				const cacheEligible = utilityPrefixEligibleForCache(request.messages);
				const cacheTtl: "30m" | "12h" | undefined = cacheEligible
					? caps.promptCacheOptionsTtl12h === "yes"
						? "12h"
						: caps.promptCacheOptionsTtl === "yes"
							? "30m"
							: undefined
					: undefined;

				const seq = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
				const requestId = request.requestId ?? `util-${request.purpose}-${seq}`;
				const cacheKey = request.cacheKey ?? `util:${request.purpose}:${request.formatName}`;

				const inferenceRequest: InferenceRequest = {
					requestId,
					model: model.slug,
					provider: model.provider,
					messages: mappedMessages,
					tools: [],
					toolChoice: "none",
					...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
					textFormat: {
						type: "json_schema",
						name: request.formatName,
						schema: request.schema,
						strict: true,
					},
					...(request.maxOutputTokens !== undefined
						? { maxOutputTokens: request.maxOutputTokens }
						: {}),
					...(caps.promptCacheKey !== "no" ? { promptCacheKey: cacheKey } : {}),
					...(cacheTtl !== undefined ? { promptCacheTtl: cacheTtl } : {}),
					...(Object.keys(caps).length > 0 ? { capabilities: caps } : {}),
					purpose: "utility",
					...(request.signal !== undefined ? { signal: request.signal } : {}),
				};

				const response = yield* dispatched(inferenceRequest, request, resolvedProfileId);

				if (response.stopReason !== "stop") {
					return yield* new UtilityError({
						code: "incomplete_stop",
						message: `Utility completion stopped with reason "${response.stopReason}" instead of "stop"`,
					});
				}

				const trimmed = response.text.trim();
				if (trimmed.length === 0) {
					return yield* new UtilityError({
						code: "invalid_output",
						message: "Utility completion returned empty output",
					});
				}

				const parsed = yield* Effect.try({
					try: () => JSON.parse(trimmed) as unknown,
					catch: (error) =>
						new UtilityError({
							code: "invalid_output",
							message: `Utility completion returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});

				const validation = compiledSchema.validate(parsed);
				if (!validation.ok) {
					return yield* new UtilityError({
						code: "schema_mismatch",
						message: `Utility completion failed JSON schema validation: ${formatSchemaIssues(validation.issues)}`,
					});
				}

				return {
					output: validation.value as T,
					rawText: response.text,
					purpose: request.purpose,
					formatName: request.formatName,
					model: response.model,
					provider: response.provider,
					responseId: response.responseId,
					...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
					usage: response.usage,
				};
			});

		return { complete, picture };
	});
}

interface UtilityInferenceLayerOptions {
	readonly defaultModel: HudsonModelDescriptor;
	readonly defaultProfileId?: InferenceProfileId;
	readonly capabilities?: () => Partial<ModelCapabilities>;
	readonly checkConsent?: UtilityConsentChecker;
	readonly requireBackgroundConsent?: boolean;
}

export function UtilityInferenceServiceLive(
	options: UtilityInferenceLayerOptions,
): Layer.Layer<UtilityInferenceService, never, InferenceProvider> {
	return Layer.effect(
		UtilityInferenceService,
		Effect.gen(function* () {
			const provider = yield* InferenceProvider;
			const maybeGovernor = yield* Effect.serviceOption(PlanGovernor);
			const governor = Option.isSome(maybeGovernor) ? maybeGovernor.value : undefined;
			return yield* makeUtilityInferenceService({
				provider,
				defaultModel: options.defaultModel,
				...(options.defaultProfileId !== undefined
					? { defaultProfileId: options.defaultProfileId }
					: {}),
				...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
				...(governor !== undefined ? { governor } : {}),
				...(options.checkConsent !== undefined ? { checkConsent: options.checkConsent } : {}),
				...(options.requireBackgroundConsent !== undefined
					? { requireBackgroundConsent: options.requireBackgroundConsent }
					: {}),
			});
		}),
	);
}
