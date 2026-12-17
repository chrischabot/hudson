import { canonicalBytes } from "@hudson/protocol/canonical";
import { AppsUpdateHostFeedEnvelopeSchema } from "@hudson/protocol/release";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeHostFeedEnvelope = Schema.decodeUnknownOption(AppsUpdateHostFeedEnvelopeSchema);

function decodeBase64Signature(signature: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(signature), (char) => char.charCodeAt(0));
}

export function hostFeed(
	request: Request,
	value: ReadableStream<Uint8Array>,
	channel: string,
	signature: boolean,
	etag: string,
): Effect.Effect<Response, unknown> {
	return Effect.gen(function* () {
		const rawText = yield* Effect.tryPromise(() => new Response(value).text());
		const parsedJson = yield* Effect.try({
			try: () => JSON.parse(rawText) as unknown,
			catch: (error) => error,
		}).pipe(Effect.option);
		if (Option.isNone(parsedJson)) {
			return new Response(null, { status: 503 });
		}
		const envelope = parsedJson.value;
		const decoded = decodeHostFeedEnvelope(envelope);
		if (
			Option.isNone(decoded) ||
			decoded.value.feed.channel !== channel ||
			typeof envelope !== "object" ||
			envelope === null ||
			!("feed" in envelope)
		) {
			return new Response(null, { status: 503 });
		}
		const bytesOption = yield* Effect.try({
			try: () =>
				signature ? decodeBase64Signature(decoded.value.signature) : canonicalBytes(envelope.feed),
			catch: (error) => error,
		}).pipe(Effect.option);
		if (Option.isNone(bytesOption)) {
			return new Response(null, { status: 503 });
		}
		const bytes = bytesOption.value;
		return new Response(request.method === "HEAD" ? null : bytes, {
			headers: {
				"Content-Type": signature ? "application/octet-stream" : "application/json",
				"Content-Length": String(bytes.byteLength),
				"Cache-Control": "no-cache",
				ETag: etag,
			},
		});
	});
}
