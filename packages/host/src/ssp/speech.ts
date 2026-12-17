import { BP1_MAX_ENCODED_BYTES } from "@hudson/protocol/limits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { asRecord } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { ownerBrokerCall } from "./broker-owner.ts";
import type { SspDeps, SspHandlers } from "./context.ts";
import { decodeSspParams } from "./settings.ts";

export const SPEECH_UNAVAILABLE_REASON =
	"This host has no speech-to-text engine; dictate on the device instead.";

type HostSpeechTranscribeResult =
	| { readonly unavailable: true; readonly reason?: string }
	| {
			readonly text: string;
			readonly language?: string;
			readonly segments?: readonly {
				readonly startMs: number;
				readonly endMs: number;
				readonly text: string;
			}[];
	  };

export interface HostSpeechTranscriberService {
	readonly transcribe: (request: {
		readonly audio: Uint8Array<ArrayBuffer>;
		readonly language?: string;
		readonly mimeType?: string;
	}) => Effect.Effect<HostSpeechTranscribeResult, HostCallError>;
}

export class HostSpeechTranscriber extends Context.Service<
	HostSpeechTranscriber,
	HostSpeechTranscriberService
>()("@hudson/host/HostSpeechTranscriber") {}

export const makeSpeechHandlers = (deps: SspDeps): SspHandlers => ({
	"speech.transcribe": ({ req, params }) =>
		Effect.gen(function* () {
			const decoded = yield* decodeSspParams("speech.transcribe", params);
			const language = typeof decoded.language === "string" ? decoded.language : undefined;
			const mimeType = typeof decoded.mimeType === "string" ? decoded.mimeType : undefined;
			const body = req.body;
			if (body !== undefined && body.byteLength > BP1_MAX_ENCODED_BYTES) {
				return yield* new HostCallError({
					code: "too_large",
					message: "Audio payload exceeds 16 MiB limit.",
				});
			}

			const liveTranscriber = Option.getOrUndefined(
				yield* Effect.serviceOption(HostSpeechTranscriber),
			);
			const customTranscriber = liveTranscriber ?? deps.speechTranscriber;
			if (customTranscriber) {
				if (body === undefined || body.byteLength === 0) {
					return yield* new HostCallError({
						code: "invalid",
						message: "speech.transcribe requires a non-empty audio body.",
					});
				}
				const result = yield* customTranscriber.transcribe({
					audio: body,
					...(language !== undefined ? { language } : {}),
					...(mimeType !== undefined ? { mimeType } : {}),
				});
				if ("unavailable" in result && result.unavailable) {
					return {
						unavailable: true as const,
						reason: result.reason ?? SPEECH_UNAVAILABLE_REASON,
					};
				}
				return result;
			}

			if (!deps.options.brokerCall) {
				return {
					unavailable: true as const,
					reason: SPEECH_UNAVAILABLE_REASON,
				};
			}

			const brokerResult = asRecord(
				yield* ownerBrokerCall(
					deps,
					"transcribe",
					{
						blob: "",
						...(language !== undefined ? { language } : {}),
						...(mimeType !== undefined ? { mimeType } : {}),
					},
					body !== undefined && body.byteLength > 0 ? body : undefined,
				),
			);

			if (brokerResult.unavailable === true) {
				return {
					unavailable: true as const,
					reason: SPEECH_UNAVAILABLE_REASON,
				};
			}

			return {
				text: String(brokerResult.text ?? ""),
				...(typeof brokerResult.language === "string" ? { language: brokerResult.language } : {}),
				...(Array.isArray(brokerResult.segments) ? { segments: brokerResult.segments } : {}),
			};
		}),
});
