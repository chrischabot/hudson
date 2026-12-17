import { ChannelError, type StagedAttachmentRef } from "@hudson/channels";
import { BP1_MAX_ENCODED_BYTES } from "@hudson/protocol/limits";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { HostBrokerSupervisorService } from "../runners.ts";
import type { LocalBlobStoreService } from "../session.ts";
import type { DaemonRuntimeOptions } from "./types.ts";

interface DaemonSpeechTranscriber {
	readonly transcribe: (request: {
		readonly audio: Uint8Array<ArrayBuffer>;
		readonly language?: string;
		readonly mimeType?: string;
	}) => Effect.Effect<
		{ readonly unavailable: true; readonly reason?: string } | { readonly text: string },
		HostCallError
	>;
}

export const makeHostVoiceTranscriber = ({
	blobs,
	broker,
	daemonInstanceId,
	brokerCall,
	speechTranscriber,
}: {
	readonly blobs: LocalBlobStoreService;
	readonly broker: HostBrokerSupervisorService;
	readonly daemonInstanceId: string;
	readonly brokerCall: DaemonRuntimeOptions["brokerCall"];
	readonly speechTranscriber: DaemonSpeechTranscriber | undefined;
}):
	| ((attachment: StagedAttachmentRef) => Effect.Effect<string | null, ChannelError>)
	| undefined =>
	speechTranscriber !== undefined || brokerCall !== undefined
		? (attachment: StagedAttachmentRef): Effect.Effect<string | null, ChannelError> =>
				Effect.gen(function* () {
					const blob = blobs.stat(attachment.sha256);
					if (!blob || blob.bytes <= 0 || blob.bytes > BP1_MAX_ENCODED_BYTES) {
						return null;
					}
					const audio = yield* blobs.readRange(attachment.sha256, 0, blob.bytes).pipe(
						Effect.mapError(
							(error) =>
								new ChannelError({
									code: "destination_unavailable",
									message: error.message,
								}),
						),
					);
					if (audio.byteLength === 0) return null;
					if (speechTranscriber) {
						const res = yield* speechTranscriber
							.transcribe({ audio, mimeType: attachment.mimeType })
							.pipe(Effect.result);
						if (res._tag === "Success" && "text" in res.success) {
							return res.success.text;
						}
						return null;
					}
					const call = brokerCall;
					if (!call) return null;
					const { socketPath } = yield* broker.ensureRunning().pipe(Effect.mapError(mapStoreErr));
					const { ticket, payload } = yield* broker
						.issueTicket({
							threadId: "host",
							runnerInstanceId: daemonInstanceId,
							placementEpoch: 0,
							principal: "host",
						})
						.pipe(
							Effect.mapError((error) =>
								error instanceof HostCallError ? error : mapStoreErr(error),
							),
						);
					const reply = asRecord(
						yield* call({
							socketPath,
							hello: {
								ticket,
								threadId: payload.threadId,
								runnerInstanceId: payload.runnerInstanceId,
								placementEpoch: 0,
							},
							method: "transcribe",
							params: { mimeType: attachment.mimeType, blob: "" },
							body: audio,
						}),
					);
					return typeof reply.text === "string" && reply.text.length > 0 ? reply.text : null;
				}).pipe(Effect.catch(() => Effect.succeed(null)))
		: undefined;
