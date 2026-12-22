import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { type ChannelPlatform, ChannelPlatformSchema, type ChannelProfile } from "./profiles.ts";

export const WakeDeadlineMs = Schema.Number.pipe(
	Schema.check(Schema.isFinite()),
	Schema.brand("WakeDeadlineMs"),
);
export type WakeDeadlineMs = typeof WakeDeadlineMs.Type;

export const wakeDeadlineAt = (ms: number): WakeDeadlineMs =>
	Math.max(0, Math.trunc(ms)) as WakeDeadlineMs;

export const earliestWakeDeadline = (
	...candidates: readonly (WakeDeadlineMs | number | null | undefined)[]
): WakeDeadlineMs | null => {
	let best: number | undefined;
	for (const c of candidates) {
		if (typeof c === "number" && Number.isFinite(c)) {
			best = best === undefined ? c : Math.min(best, c);
		}
	}
	return best === undefined ? null : wakeDeadlineAt(best);
};

export type DeliveryOutcome =
	| {
			readonly _tag: "Terminal";
			readonly state: "sent" | "abandoned" | "applied";
			readonly outboundId: string;
			readonly ids?: readonly string[];
	  }
	| {
			readonly _tag: "RetryScheduled";
			readonly outboundId: string;
			readonly wakeAt: WakeDeadlineMs;
			readonly attempt: number;
			readonly reason: string;
	  }
	| {
			readonly _tag: "Deferred";
			readonly outboundId: string;
			readonly wakeAt: WakeDeadlineMs;
			readonly reason: string;
	  };

export interface StreamLeaseColumns {
	readonly leaseOwner?: string | null;
	readonly leaseExpiresAt?: number | null;
	readonly retryAttempt?: number;
	readonly nextAttemptAt?: number | null;
}

const BindingRuntimeSchema = Schema.Literals(["gateway", "local", "listener"]);
export type BindingRuntime = Schema.Schema.Type<typeof BindingRuntimeSchema>;

const BindingStatusSchema = Schema.Literals(["active", "paused", "revoked"]);
type BindingStatus = Schema.Schema.Type<typeof BindingStatusSchema>;

const StrangerPolicySchema = Schema.Literals(["ignore", "pairing"]);
export type StrangerPolicy = Schema.Schema.Type<typeof StrangerPolicySchema>;

const CarrierFailureCodeSchema = Schema.Literals([
	"unavailable",
	"throttled",
	"rejected",
	"ambiguous",
	"invalid_signature",
	"invalid_packet",
	"unsupported",
	"transport_error",
	"generation_stale",
]);

export class CarrierFailure extends Schema.TaggedError<CarrierFailure>()("CarrierFailure", {
	code: CarrierFailureCodeSchema,
	message: Schema.String,
	platform: Schema.optionalKey(ChannelPlatformSchema),
	retryAfterMs: Schema.optionalKey(Schema.Number),
	statusCode: Schema.optionalKey(Schema.Number),
	causeId: Schema.optionalKey(Schema.String),
}) {}

export interface PlanTask {
	readonly id: string;
	readonly title: string;
	readonly status: "pending" | "in_progress" | "complete" | "error";
}

export interface ChannelPlan {
	readonly title: string;
	readonly tasks: readonly PlanTask[];
}

export interface StreamDisplay {
	readonly text: string;
	readonly plan?: ChannelPlan;
	readonly step?: PlanTask;
	readonly delta?: string;
	readonly stepChanged?: boolean;
	readonly replyTo?: string;
	readonly recipientUserId?: string;
}

export interface OutboundFileDescriptor {
	readonly filename: string;
	readonly mimeType: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly data?: Uint8Array<ArrayBuffer>;
}

export interface RenderedCardButton {
	readonly id: string;
	readonly label: string;
	readonly value: string;
	readonly style?: "primary" | "secondary";
}

interface RenderedLinkButton {
	readonly label: string;
	readonly url: string;
}

export interface RenderedCardBlock {
	readonly shortId: string;
	readonly text: string;
	readonly buttons: readonly RenderedCardButton[];
	readonly linkButton?: RenderedLinkButton;
	readonly outcome?: string;
}

interface HistoryOptions {
	readonly direction: "forward" | "backward";
	readonly limit: number;
	readonly cursor?: string;
}

export interface HistoryMessage {
	readonly id: string;
	readonly threadId: string;
	readonly channelId: string;
	readonly authorId: string;
	readonly author: string;
	readonly text: string;
	readonly at: number;
	readonly isMe: boolean;
}

export type CarrierOperation =
	| {
			readonly kind: "cards";
			readonly bindingId: string;
			readonly generation: number;
			readonly conversation: string;
			readonly cause: string;
			readonly copies: readonly RenderedCardBlock[];
			readonly notice: string;
			readonly messageId?: string;
	  }
	| {
			readonly kind: "card";
			readonly bindingId: string;
			readonly generation: number;
			readonly conversation: string;
			readonly cause: string;
			readonly copy: RenderedCardBlock;
			readonly notice: string;
	  }
	| {
			readonly kind: "post";
			readonly bindingId: string;
			readonly generation: number;
			readonly conversation: string;
			readonly cause: string;
			readonly markdown: string;
			readonly files: readonly OutboundFileDescriptor[];
			readonly replyTo?: string;
			readonly buttons?: readonly RenderedCardButton[];
	  }
	| {
			readonly kind: "open";
			readonly bindingId: string;
			readonly generation: number;
			readonly conversation: string;
			readonly cause: string;
			readonly placeholder: string;
			readonly replyTo?: string;
			readonly plan?: ChannelPlan;
			readonly recipientUserId?: string;
	  }
	| {
			readonly kind: "delta";
			readonly bindingId: string;
			readonly generation: number;
			readonly conversation: string;
			readonly cause: string;
			readonly id: string;
			readonly body: StreamDisplay;
	  }
	| {
			readonly kind: "close";
			readonly bindingId: string;
			readonly generation: number;
			readonly conversation: string;
			readonly cause: string;
			readonly id: string;
			readonly body: StreamDisplay;
			readonly buttons?: readonly RenderedCardButton[];
	  }
	| {
			readonly kind: "edit";
			readonly bindingId: string;
			readonly generation: number;
			readonly conversation: string;
			readonly cause: string;
			readonly id: string;
			readonly markdown: string;
			readonly stripButtons?: boolean;
	  }
	| {
			readonly kind: "openDM";
			readonly bindingId: string;
			readonly generation: number;
			readonly userId: string;
	  }
	| {
			readonly kind: "history";
			readonly bindingId: string;
			readonly generation: number;
			readonly conversation: string;
			readonly options: HistoryOptions;
			readonly scope: "room" | "conversation";
	  }
	| {
			readonly kind: "template";
			readonly bindingId: string;
			readonly generation: number;
			readonly conversation: string;
			readonly cause: string;
			readonly name: string;
			readonly language: string;
			readonly markdown: string;
			readonly outboundId: string;
	  };

export type CarrierResult =
	| { readonly kind: "sent"; readonly ids: readonly string[] }
	| { readonly kind: "room"; readonly room: string | null }
	| {
			readonly kind: "history";
			readonly messages: readonly HistoryMessage[];
			readonly nextCursor?: string;
	  };

export interface CarrierReservation {
	readonly bindingId: string;
	readonly generation: number;
	readonly conversation: string;
	readonly cause: string;
	readonly expectedText?: string;
	readonly sinceMs: number;
}

export type CarrierObservation =
	| { readonly kind: "confirmed_sent"; readonly ids: readonly string[] }
	| { readonly kind: "confirmed_unsent" }
	| { readonly kind: "unknown"; readonly reason?: string };

export interface GatewayAttachment {
	readonly id?: string | undefined;
	readonly kind?: "image" | "audio" | "voice" | "video" | "file" | undefined;
	readonly mimeType?: string | undefined;
	readonly name?: string | undefined;
	readonly size?: number | undefined;
	readonly url?: string | undefined;
	readonly data?: Uint8Array<ArrayBuffer> | undefined;
	readonly fetchMetadata?: Readonly<Record<string, string>> | undefined;
}

export interface ForwardedText {
	readonly author?: string | undefined;
	readonly source?: string | undefined;
	readonly excerpt: string;
	readonly at?: number | undefined;
}

export interface ReplyContext {
	readonly platformMessageId: string;
	readonly excerpt: string;
	readonly authorId?: string | undefined;
}

type GatewayMessageKind =
	| "message"
	| "command"
	| "action"
	| "modal"
	| "edit"
	| "delete"
	| "reaction";

export interface GatewayMessage {
	readonly kind: GatewayMessageKind;
	readonly platform: ChannelPlatform;
	readonly platformMessageId: string;
	readonly conversationId: string;
	readonly channelId: string;
	readonly userId: string | null;
	readonly userAliases?: readonly string[] | undefined;
	readonly displayName?: string | undefined;
	readonly bot: boolean;
	readonly direct: boolean;
	readonly addressed: boolean;
	readonly text: string;
	readonly attachments: readonly GatewayAttachment[];
	readonly replyTo?: ReplyContext | undefined;
	readonly forwarded?: readonly ForwardedText[] | undefined;
	readonly actionMessageId?: string | undefined;
	readonly receivedAt: number;
	readonly snowflakeOrder?: bigint | undefined;
	readonly rawEventType?: string | undefined;
}

export interface CarrierPacket {
	readonly bindingId: string;
	readonly generation: number;
	readonly method: "GET" | "POST" | "EVENT";
	readonly url: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: Uint8Array<ArrayBuffer>;
	readonly receivedAt: number;
	readonly transport: "webhook" | "polling" | "socket" | "listener";
}

export interface CarrierHandshakeResponse {
	readonly status: number;
	readonly headers?: Readonly<Record<string, string>>;
	readonly body: string;
}

export type CarrierAcceptance =
	| {
			readonly kind: "handshake";
			readonly response: CarrierHandshakeResponse;
			readonly challengeId?: string;
	  }
	| {
			readonly kind: "messages";
			readonly messages: readonly GatewayMessage[];
			readonly response?: CarrierHandshakeResponse;
	  }
	| {
			readonly kind: "ignored";
			readonly reason: string;
			readonly response?: CarrierHandshakeResponse;
	  };

export interface ChannelAdapterService {
	readonly platform: ChannelPlatform;
	readonly bindingId: string;
	readonly generation: number;
	readonly profile: ChannelProfile;
	readonly receive: (packet: CarrierPacket) => Effect.Effect<CarrierAcceptance, CarrierFailure>;
	readonly perform: (operation: CarrierOperation) => Effect.Effect<CarrierResult, CarrierFailure>;
	readonly reconcile: (
		reservation: CarrierReservation,
	) => Effect.Effect<CarrierObservation, CarrierFailure>;
}

export interface BindingRecord {
	readonly bindingId: string;
	readonly accountId: string;
	readonly platform: ChannelPlatform;
	readonly runtime: BindingRuntime;
	readonly status: BindingStatus;
	readonly generation: number;
	readonly strangerPolicy: StrangerPolicy;
	readonly profile: ChannelProfile;
	readonly credentialsSealed: Uint8Array<ArrayBuffer>;
	readonly credentials: Readonly<Record<string, string>>;
	readonly linkAddress: string | null;
	readonly createdAt: number;
	readonly updatedAt: number;
}

interface ScopedAdapterHandle {
	readonly bindingId: string;
	readonly generation: number;
	readonly adapter: ChannelAdapterService;
	readonly scope: Scope.Closeable;
}

export interface AdapterRegistryService {
	readonly bind: (
		binding: BindingRecord,
		acquire: (
			binding: BindingRecord,
		) => Effect.Effect<ChannelAdapterService, CarrierFailure, Scope.Scope>,
	) => Effect.Effect<ChannelAdapterService, CarrierFailure>;
	readonly unbind: (bindingId: string) => Effect.Effect<boolean>;
	readonly get: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>;
	readonly activeGenerations: () => Effect.Effect<ReadonlyMap<string, number>>;
	readonly closeAll: () => Effect.Effect<void>;
}

export function makeAdapterRegistry(): Effect.Effect<AdapterRegistryService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const slots = yield* SynchronizedRef.make<Map<string, ScopedAdapterHandle>>(new Map());

		const closeAll = (): Effect.Effect<void> =>
			SynchronizedRef.modifyEffect(slots, (current) =>
				Effect.gen(function* () {
					const handles = [...current.values()];
					for (const handle of handles) {
						yield* Scope.close(handle.scope, Exit.void);
					}
					return [undefined, new Map<string, ScopedAdapterHandle>()] as const;
				}),
			);

		yield* Effect.addFinalizer(() => closeAll());

		const bind: AdapterRegistryService["bind"] = (binding, acquire) =>
			SynchronizedRef.modifyEffect(slots, (current) =>
				Effect.gen(function* () {
					const existing = current.get(binding.bindingId);
					if (existing && existing.generation > binding.generation) {
						return yield* Effect.fail(
							new CarrierFailure({
								code: "generation_stale",
								message: `Binding ${binding.bindingId} generation ${binding.generation} is older than active ${existing.generation}`,
								platform: binding.platform,
							}),
						);
					}
					if (existing && existing.generation === binding.generation) {
						return [existing.adapter, current] as const;
					}
					// invariant(AD-32): close previous binding generation scope before admitting replacement actor
					if (existing) {
						yield* Scope.close(existing.scope, Exit.void);
					}
					const childScope = yield* Scope.make();
					const adapter = yield* acquire(binding).pipe(
						Effect.provideService(Scope.Scope, childScope),
						Effect.onError(() => Scope.close(childScope, Exit.void)),
					);
					const next = new Map(current);
					next.set(binding.bindingId, {
						bindingId: binding.bindingId,
						generation: binding.generation,
						adapter,
						scope: childScope,
					});
					return [adapter, next] as const;
				}),
			);

		const unbind: AdapterRegistryService["unbind"] = (bindingId) =>
			SynchronizedRef.modifyEffect(slots, (current) =>
				Effect.gen(function* () {
					const existing = current.get(bindingId);
					if (!existing) return [false, current] as const;
					yield* Scope.close(existing.scope, Exit.void);
					const next = new Map(current);
					next.delete(bindingId);
					return [true, next] as const;
				}),
			);

		const get: AdapterRegistryService["get"] = (bindingId) =>
			SynchronizedRef.get(slots).pipe(Effect.map((map) => map.get(bindingId)?.adapter));

		const activeGenerations: AdapterRegistryService["activeGenerations"] = () =>
			SynchronizedRef.get(slots).pipe(
				Effect.map((map) => {
					const out = new Map<string, number>();
					for (const [id, handle] of map) out.set(id, handle.generation);
					return out;
				}),
			);

		return {
			bind,
			unbind,
			get,
			activeGenerations,
			closeAll,
		};
	});
}

interface CarrierPreparedEffect {
	readonly phase: "prepared";
	readonly operation: CarrierOperation;
	readonly idempotencyKey: string;
	readonly retryableOnAmbiguous: boolean;
}

type CarrierSettledEffect =
	| {
			readonly phase: "confirmed";
			readonly operation: CarrierOperation;
			readonly idempotencyKey: string;
			readonly result: CarrierResult;
	  }
	| {
			readonly phase: "failed";
			readonly operation: CarrierOperation;
			readonly idempotencyKey: string;
			readonly failure: CarrierFailure;
			readonly disposition: "retry" | "reconcile" | "terminal";
			readonly wakeAt?: WakeDeadlineMs;
	  };

export type CarrierEffect = CarrierPreparedEffect | CarrierSettledEffect;

export function prepareCarrierEffect(operation: CarrierOperation): CarrierPreparedEffect {
	const cause = "cause" in operation ? operation.cause : operation.kind;
	const conversation = "conversation" in operation ? operation.conversation : "";
	const idempotencyKey = `${operation.bindingId}:${operation.generation}:${operation.kind}:${conversation}:${cause}`;
	const retryableOnAmbiguous =
		operation.kind === "post" ||
		operation.kind === "open" ||
		operation.kind === "delta" ||
		operation.kind === "close" ||
		operation.kind === "edit" ||
		operation.kind === "cards" ||
		operation.kind === "card" ||
		operation.kind === "template";
	return {
		phase: "prepared",
		operation,
		idempotencyKey,
		retryableOnAmbiguous,
	};
}

export function classifyCarrierFailure(
	failure: CarrierFailure,
	nowMs: number,
	defaultRetryDelayMs: number,
): {
	readonly disposition: "retry" | "reconcile" | "terminal";
	readonly wakeAt?: WakeDeadlineMs;
} {
	switch (failure.code) {
		case "ambiguous":
			return {
				disposition: "reconcile",
				wakeAt: wakeDeadlineAt(nowMs + (failure.retryAfterMs ?? defaultRetryDelayMs)),
			};
		case "throttled":
		case "unavailable":
		case "transport_error":
			return {
				disposition: "retry",
				wakeAt: wakeDeadlineAt(nowMs + (failure.retryAfterMs ?? defaultRetryDelayMs)),
			};
		case "rejected":
		case "invalid_signature":
		case "invalid_packet":
		case "unsupported":
		case "generation_stale":
			return { disposition: "terminal" };
	}
}

export function executeCarrierEffect(
	adapter: ChannelAdapterService,
	prepared: CarrierPreparedEffect,
	defaultRetryDelayMs = 1_000,
): Effect.Effect<CarrierSettledEffect> {
	return adapter.perform(prepared.operation).pipe(
		Effect.map(
			(result): CarrierSettledEffect => ({
				phase: "confirmed",
				operation: prepared.operation,
				idempotencyKey: prepared.idempotencyKey,
				result,
			}),
		),
		Effect.catch((failure) =>
			Effect.map(Clock.currentTimeMillis, (nowMs): CarrierSettledEffect => {
				const classified = classifyCarrierFailure(failure, nowMs, defaultRetryDelayMs);
				return {
					phase: "failed",
					operation: prepared.operation,
					idempotencyKey: prepared.idempotencyKey,
					failure,
					disposition: classified.disposition,
					...(classified.wakeAt !== undefined ? { wakeAt: classified.wakeAt } : {}),
				};
			}),
		),
	);
}
