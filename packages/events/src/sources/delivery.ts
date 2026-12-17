import type { EventDraft } from "../wire.ts";
import {
	decodeEventDraftSync,
	decodeInternalDraftContextSync,
	EventIngressError,
	malformedError,
} from "./core.ts";
import { eventTitle, wellFormedTypedFields } from "./helpers.ts";
import type {
	DraftContext,
	Identity,
	IngressRequest,
	IntakeHttpDisposition,
	PreparedDelivery,
	SourceAuthOutcome,
	SourceModule,
	VerifiedSource,
} from "./types.ts";

export async function normaliseDelivery(
	module: SourceModule,
	request: IngressRequest,
	auth: VerifiedSource,
	context: DraftContext,
	signal: AbortSignal,
): Promise<EventDraft[]> {
	const drafts: EventDraft[] = [];
	let sharedPayload: EventDraft["payload"] | undefined;
	for (const event of await module.normalise(request, auth, signal)) {
		signal.throwIfAborted();
		const severity = module.severity(event);
		const resolves = module.resolves(event);
		let payload: EventDraft["payload"];
		if (event.payload) {
			payload = await context.payload(event.payload, signal);
		} else {
			sharedPayload ??= await context.payload(request.body, signal);
			payload = sharedPayload;
		}
		const eventId = context.newEventId();
		decodeInternalDraftContextSync({
			eventId,
			targetId: context.targetId,
			sourceId: context.sourceId,
			sourceKind: context.sourceKind,
			provenance: context.provenance,
			receivedAt: request.receivedAt,
		});
		const fingerprint = await module.fingerprint(event);
		const candidate = {
			eventId,
			targetId: context.targetId,
			sourceId: context.sourceId,
			sourceKind: event.sourceKind ?? context.sourceKind,
			provider: (event.provider ?? module.provider).toWellFormed(),
			type: event.type.toWellFormed(),
			externalId: event.externalId.toWellFormed(),
			fingerprint: fingerprint.toWellFormed(),
			urgency: module.urgency(event, severity),
			severity,
			title: eventTitle(module.title(event)),
			titleSpecificity:
				module.titleSpecificity?.(event) ?? event.titleSpecificity ?? (event.title ? 1 : 0),
			typed: wellFormedTypedFields(event.typed),
			occurredAt: event.occurredAt ?? request.receivedAt,
			receivedAt: request.receivedAt,
			provenance: context.provenance,
			payload,
			...(event.sourceCursor === undefined
				? {}
				: { sourceCursor: event.sourceCursor.toWellFormed() }),
			...(event.entity === undefined ? {} : { entity: event.entity.toWellFormed() }),
			...(event.actor === undefined ? {} : { actor: event.actor.toWellFormed() }),
			...(event.url === undefined ? {} : { url: event.url.toWellFormed() }),
			...(event.principal === undefined ? {} : { principal: event.principal }),
			...(resolves === null ? {} : { resolves: resolves.toWellFormed() }),
		};
		let draft: EventDraft;
		try {
			draft = decodeEventDraftSync(candidate);
		} catch (error) {
			if (error instanceof EventIngressError) throw error;
			throw malformedError(error instanceof Error ? error.message : "invalid event draft");
		}
		drafts.push(draft);
	}
	signal.throwIfAborted();
	return drafts;
}

export async function authenticateSource(
	module: SourceModule,
	request: IngressRequest,
	credentials: readonly VerifiedSource[],
	signal: AbortSignal,
): Promise<SourceAuthOutcome> {
	let sawExpired = false;
	for (const credential of credentials) {
		signal.throwIfAborted();
		if (credential.expiresAt !== undefined && request.receivedAt >= credential.expiresAt) {
			sawExpired = true;
			continue;
		}
		const response = await module.handshake(request, credential, signal);
		if (response?.ok) return { kind: "handshake", response };
		if (response) continue;
		if (await module.verify(request, credential, signal)) {
			return { kind: "delivery", credential };
		}
	}
	return sawExpired ? { kind: "expired" } : { kind: "unauthorized" };
}

export async function prepareDelivery(
	module: SourceModule,
	request: IngressRequest,
	credential: VerifiedSource,
	context: DraftContext,
	signal: AbortSignal,
): Promise<PreparedDelivery> {
	const identity: Identity | null = await module.identity(request, credential, signal);
	const provenance = module.provider === "token" ? "token_only" : context.provenance;
	const drafts = await normaliseDelivery(
		module,
		request,
		credential,
		{ ...context, provenance },
		signal,
	);
	return { identity, drafts, successStatus: module.successStatus };
}

export function intakeDispositionResponse(disposition: IntakeHttpDisposition): Response {
	switch (disposition.kind) {
		case "handshake":
			return disposition.response;
		case "accepted":
		case "duplicate":
			return new Response(null, { status: disposition.status });
		case "unauthorized":
			return new Response(null, { status: 401 });
		case "unsupported_provider":
			return new Response("Not found", {
				status: 404,
				headers: { "content-type": "text/plain; charset=utf-8" },
			});
		case "malformed":
			return new Response("Bad request", {
				status: 400,
				headers: { "content-type": "text/plain; charset=utf-8" },
			});
		case "payload_too_large":
			return new Response("Payload too large", {
				status: 413,
				headers: { "content-type": "text/plain; charset=utf-8" },
			});
		case "transient_failure":
			return new Response("Service temporarily unavailable", {
				status: 503,
				headers: {
					"content-type": "text/plain; charset=utf-8",
					"retry-after": "5",
				},
			});
	}
}
