import type { CryptoBytes } from "@hudson/protocol/crypto";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { EventDraft, Severity, Urgency } from "../wire.ts";
import type { EventIngressError } from "./core.ts";

export interface IngressRequest {
	readonly headers: Headers;
	readonly body: CryptoBytes;
	readonly url: URL;
	readonly method: string;
	readonly receivedAt: number;
	json(): Record<string, unknown>;
}

export interface VerifiedSource {
	readonly secret: CryptoBytes;
	readonly verifiedUrlToken?: boolean;
	readonly expiresAt?: number;
	readonly config: Readonly<Record<string, unknown>>;
}

export interface Identity {
	readonly deliveryId: string;
	readonly extraKeys?: readonly string[];
}

export interface SourceEvent {
	readonly provider?: string | undefined;
	readonly type: string;
	readonly externalId: string;
	readonly sourceCursor?: string | undefined;
	readonly typed: Record<string, string | number | boolean>;
	readonly occurredAt?: number | undefined;
	readonly entity?: string | undefined;
	readonly actor?: string | undefined;
	readonly url?: string | undefined;
	readonly title?: string | undefined;
	readonly titleSpecificity?: number;
	readonly sourceKind?: EventDraft["sourceKind"] | undefined;
	readonly principal?: EventDraft["principal"];
	readonly payload?: CryptoBytes;
}

type MaybePromise<T> = T | Promise<T>;

export interface SourceModule {
	readonly provider: string;
	readonly successStatus: number;
	handshake(
		request: IngressRequest,
		auth: VerifiedSource,
		signal: AbortSignal,
	): MaybePromise<Response | null>;
	verify(request: IngressRequest, auth: VerifiedSource, signal: AbortSignal): Promise<boolean>;
	identity(
		request: IngressRequest,
		auth: VerifiedSource,
		signal: AbortSignal,
	): MaybePromise<Identity | null>;
	normalise(
		request: IngressRequest,
		auth: VerifiedSource,
		signal: AbortSignal,
	): MaybePromise<SourceEvent[]>;
	fingerprint(draft: SourceEvent): MaybePromise<string>;
	severity(draft: SourceEvent): Severity;
	urgency(draft: SourceEvent, severity: Severity): Urgency;
	title(draft: SourceEvent): string;
	titleSpecificity?(draft: SourceEvent): number;
	resolves(draft: SourceEvent): string | null;
}

export interface DraftContext {
	readonly targetId: EventDraft["targetId"];
	readonly sourceId: EventDraft["sourceId"];
	readonly sourceKind: EventDraft["sourceKind"];
	readonly provenance: EventDraft["provenance"];
	newEventId(): EventDraft["eventId"];
	payload(bytes: CryptoBytes, signal: AbortSignal): Promise<EventDraft["payload"]>;
}

export type SourceFetch = (
	url: URL,
	init: RequestInit & { credentials?: "omit"; referrerPolicy?: "no-referrer" },
) => Promise<Response>;

export type SourceAuthOutcome =
	| { readonly kind: "handshake"; readonly response: Response }
	| { readonly kind: "delivery"; readonly credential: VerifiedSource }
	| { readonly kind: "expired" }
	| { readonly kind: "unauthorized" };

export interface PreparedDelivery {
	readonly identity: Identity | null;
	readonly drafts: readonly EventDraft[];
	readonly successStatus: number;
}

export type IntakeHttpDisposition =
	| { readonly kind: "handshake"; readonly response: Response }
	| { readonly kind: "accepted"; readonly status: number; readonly delivery: PreparedDelivery }
	| { readonly kind: "duplicate"; readonly status: number; readonly deliveryId: string }
	| { readonly kind: "unauthorized"; readonly status: 401; readonly reason: "invalid" | "expired" }
	| { readonly kind: "unsupported_provider"; readonly status: 404; readonly message: string }
	| { readonly kind: "malformed"; readonly status: 400; readonly message: string }
	| { readonly kind: "payload_too_large"; readonly status: 413; readonly message: string }
	| { readonly kind: "transient_failure"; readonly status: 503; readonly message: string };

export interface EventIngressRegistryService {
	readonly listProviders: () => readonly string[];
	readonly getModule: (provider: string) => Effect.Effect<SourceModule, EventIngressError>;
	readonly authenticate: (params: {
		readonly provider: string;
		readonly request: IngressRequest;
		readonly credentials: readonly VerifiedSource[];
		readonly signal?: AbortSignal;
	}) => Effect.Effect<SourceAuthOutcome, EventIngressError>;
	readonly prepare: (params: {
		readonly provider: string;
		readonly request: IngressRequest;
		readonly credential: VerifiedSource;
		readonly context: DraftContext;
		readonly signal?: AbortSignal;
	}) => Effect.Effect<PreparedDelivery, EventIngressError>;
	readonly handleRequest: (params: {
		readonly provider: string;
		readonly request: IngressRequest;
		readonly credentials: readonly VerifiedSource[];
		readonly context: DraftContext;
		readonly maxBodyBytes?: number;
		readonly isDuplicate?: (identity: Identity) => Effect.Effect<boolean, EventIngressError>;
		readonly signal?: AbortSignal;
	}) => Effect.Effect<IntakeHttpDisposition>;
}

export class EventIngressRegistry extends Context.Service<
	EventIngressRegistry,
	EventIngressRegistryService
>()("@hudson/events/EventIngressRegistry") {}

export interface EventIngressRegistryOptions {
	readonly fetcher?: SourceFetch;
	readonly includeLocal?: boolean;
	readonly extraModules?: readonly SourceModule[];
}
