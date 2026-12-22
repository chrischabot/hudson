import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type {
	ExternalShareAudience,
	ExternalSharePreflightResult,
	ExternalShareTargetKind,
} from "./preflight.ts";

const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;

export interface ShareApprovalAsk {
	readonly reason: "share";
	readonly forThread: false;
	readonly shareId: string;
	readonly sourceType: "brief" | "artifact" | "thread" | "review";
	readonly sourceId: string;
	readonly artifactDigest: string;
	readonly targetKind: ExternalShareTargetKind;
	readonly targetLabel: string;
	readonly audience: ExternalShareAudience;
	readonly audienceWidens: boolean;
	readonly payloadSha256: string;
	readonly byteCount: number;
	readonly fileCount: number;
	readonly warning: boolean;
}

interface ShareApprovalVerdict {
	readonly approved: boolean;
	readonly approvalReceiptId?: string | undefined;
	readonly payloadSha256?: string | undefined;
	readonly audience?: ExternalShareAudience | undefined;
	readonly reason?: string | undefined;
}

export interface ExternalShareApprovalPort {
	readonly requestApproval: (
		ask: ShareApprovalAsk,
	) => Effect.Effect<ShareApprovalVerdict, ExternalShareApprovalError>;
}

export interface ExternalShareApprovalBroker {
	readonly port: ExternalShareApprovalPort;
	readonly setHandler: (handler: ExternalShareApprovalPort | null) => void;
	readonly listPendingAsks: () => readonly ShareApprovalAsk[];
	readonly resolvePending: (shareId: string, verdict: ShareApprovalVerdict) => boolean;
}

export function createExternalShareApprovalBroker(
	initialHandler?: ExternalShareApprovalPort,
	options?: { readonly timeoutMs?: number | undefined },
): ExternalShareApprovalBroker {
	let activeHandler: ExternalShareApprovalPort | null = initialHandler ?? null;
	const timeoutMs = options?.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
	const pending = new Map<
		string,
		{
			readonly ask: ShareApprovalAsk;
			readonly deferred: Deferred.Deferred<ShareApprovalVerdict, ExternalShareApprovalError>;
		}
	>();

	return {
		port: {
			requestApproval: (ask) => {
				if (activeHandler !== null) {
					return activeHandler.requestApproval(ask);
				}
				return Effect.gen(function* () {
					const deferred = yield* Deferred.make<ShareApprovalVerdict, ExternalShareApprovalError>();
					pending.set(ask.shareId, { ask, deferred });
					return yield* Deferred.await(deferred).pipe(
						Effect.timeoutOrElse({
							duration: Duration.millis(timeoutMs),
							orElse: () =>
								Effect.fail(
									new ExternalShareApprovalError({
										code: "unavailable",
										message: `External share approval timed out for ${ask.shareId}.`,
									}),
								),
						}),
						Effect.ensuring(
							Effect.sync(() => {
								pending.delete(ask.shareId);
							}),
						),
					);
				});
			},
		},
		setHandler: (handler) => {
			activeHandler = handler;
		},
		listPendingAsks: () => [...pending.values()].map((entry) => entry.ask),
		resolvePending: (shareId, verdict) => {
			const entry = pending.get(shareId);
			if (!entry) return false;
			pending.delete(shareId);
			Effect.runSync(Deferred.succeed(entry.deferred, verdict));
			return true;
		},
	};
}

class ExternalShareApprovalError extends Data.TaggedError("ExternalShareApprovalError")<{
	readonly code: "declined" | "mismatch" | "unavailable";
	readonly message: string;
}> {}

export function buildShareApprovalAsk(input: {
	readonly shareId: string;
	readonly sourceType: "brief" | "artifact" | "thread" | "review";
	readonly sourceId: string;
	readonly artifactDigest: string;
	readonly preflight: ExternalSharePreflightResult;
}): ShareApprovalAsk {
	const { preflight } = input;
	return {
		reason: "share",
		forThread: false,
		shareId: input.shareId,
		sourceType: input.sourceType,
		sourceId: input.sourceId,
		artifactDigest: input.artifactDigest,
		targetKind: preflight.targetKind,
		targetLabel: preflight.targetLabel,
		audience: preflight.audience,
		audienceWidens: preflight.audienceWidens,
		payloadSha256: preflight.payloadSha256,
		byteCount: preflight.byteCount,
		fileCount: preflight.fileCount,
		warning:
			preflight.audience === "anyone_with_link" ||
			preflight.audience === "public" ||
			preflight.audienceWidens,
	};
}

export function verifyShareApprovalVerdict(
	ask: ShareApprovalAsk,
	verdict: ShareApprovalVerdict,
): Effect.Effect<{ readonly approvalReceiptId: string }, ExternalShareApprovalError> {
	if (!verdict.approved) {
		return Effect.fail(
			new ExternalShareApprovalError({
				code: "declined",
				message: verdict.reason ?? "External share approval was declined.",
			}),
		);
	}
	if (verdict.payloadSha256 !== undefined && verdict.payloadSha256 !== ask.payloadSha256) {
		return Effect.fail(
			new ExternalShareApprovalError({
				code: "mismatch",
				message: "Approval digest mismatch: external payload changed before publish.",
			}),
		);
	}
	if (verdict.audience !== undefined && verdict.audience !== ask.audience) {
		return Effect.fail(
			new ExternalShareApprovalError({
				code: "mismatch",
				message: "Approval audience mismatch: external share audience changed.",
			}),
		);
	}
	return Effect.succeed({
		approvalReceiptId: verdict.approvalReceiptId ?? `apr_${ask.shareId}`,
	});
}
