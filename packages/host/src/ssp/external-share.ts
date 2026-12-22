import type { SspParams } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import { HostCallError } from "../errors.ts";
import type { ExternalShareApprovalBroker } from "../external-share/approval.ts";
import type { ExternalShareServiceApi } from "../external-share/index.ts";
import { contracted, type SspDeps, type SspHandlers } from "./context.ts";
import { getHostWaveServices } from "./host-services-registry.ts";

export const makeExternalShareHandlers = (deps: SspDeps): SspHandlers => {
	const requireExternalShare = (): Effect.Effect<
		{
			readonly externalShare: ExternalShareServiceApi;
			readonly broker: ExternalShareApprovalBroker | undefined;
		},
		HostCallError
	> => {
		const services = getHostWaveServices(deps.store);
		if (!services?.externalShare) {
			return Effect.fail(
				new HostCallError({
					code: "unavailable",
					message: "External share service is unavailable on this host.",
				}),
			);
		}
		return Effect.succeed({
			externalShare: services.externalShare,
			broker: services.externalShareApprovalBroker,
		});
	};

	return {
		"externalShare.list": contracted(
			({ params }) =>
				requireExternalShare().pipe(
					Effect.flatMap(({ externalShare }) => {
						const p = params as SspParams<"externalShare.list">;
						return externalShare.listShares(p.sourceId).pipe(Effect.map((shares) => ({ shares })));
					}),
				),
			deps.store,
		),
		"externalShare.preflight": contracted(
			({ params }) =>
				requireExternalShare().pipe(
					Effect.flatMap(({ externalShare }) => {
						const p = params as SspParams<"externalShare.preflight">;
						return externalShare.preflight(p);
					}),
				),
			deps.store,
		),
		"externalShare.publish": contracted(
			({ params }) =>
				requireExternalShare().pipe(
					Effect.flatMap(({ externalShare }) => {
						const p = params as SspParams<"externalShare.publish">;
						return externalShare.publish(p).pipe(Effect.map((share) => ({ share })));
					}),
				),
			deps.store,
		),
		"externalShare.revoke": contracted(
			({ params }) =>
				requireExternalShare().pipe(
					Effect.flatMap(({ externalShare }) => {
						const p = params as SspParams<"externalShare.revoke">;
						const op = p.cancel
							? externalShare.cancelRevoke(p.shareId)
							: p.now
								? externalShare.revokeNow(p.shareId)
								: externalShare.requestRevoke(p.shareId, p.graceMs);
						return op.pipe(Effect.map((share) => ({ share })));
					}),
				),
			deps.store,
		),
		"externalShare.approvals.list": contracted(
			() =>
				requireExternalShare().pipe(
					Effect.map(({ broker }) => ({
						pending: broker ? broker.listPendingAsks() : [],
					})),
				),
			deps.store,
		),
		"externalShare.approvals.resolve": contracted(
			({ params }) =>
				requireExternalShare().pipe(
					Effect.map(({ broker }) => {
						const p = params as SspParams<"externalShare.approvals.resolve">;
						const resolved = broker
							? broker.resolvePending(p.shareId, {
									approved: p.approved,
									...(p.approvalReceiptId !== undefined
										? { approvalReceiptId: p.approvalReceiptId }
										: {}),
									...(p.payloadSha256 !== undefined ? { payloadSha256: p.payloadSha256 } : {}),
									...(p.audience !== undefined ? { audience: p.audience } : {}),
									...(p.reason !== undefined ? { reason: p.reason } : {}),
								})
							: false;
						return { resolved, shareId: p.shareId };
					}),
				),
			deps.store,
		),
	};
};
