import { mapSspStopCommand } from "@hudson/policy/halt";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { enforceAccountHalt } from "./account-halt.ts";
import { ownerOnly, type SspCall, type SspDeps, type SspHandlers } from "./context.ts";
import { decodeSsp } from "./policy.ts";

export const makeControlHandlers = (deps: SspDeps): SspHandlers => {
	const { policy, identity, deliveries, store, triggerDeliveryWake } = deps;
	const principal = { kind: "owner_device" as const, id: identity.principalId };

	const accountHalt = (call: SspCall, set: boolean) =>
		Effect.gen(function* () {
			const current = yield* policy.service.getSettings.pipe(policy.fail);
			if ((current.accountHalt?.set ?? false) === set) {
				yield* enforceAccountHalt(deps, set, { account: current.account, requestId: call.reqId });
				return { applied: false };
			}
			const at = new Date(yield* Clock.currentTimeMillis).toISOString();
			const written = yield* policy.service
				.putSettings({ ...current, rev: current.rev + 1, at, accountHalt: { set, at } }, call.reqId)
				.pipe(policy.fail);
			yield* enforceAccountHalt(deps, set, { account: current.account, requestId: call.reqId });
			deps.telemetry.auditQueue.offer([
				{
					requestId: `policy.halt:${call.reqId}`,
					record: {
						kind: set ? "halt" : "resume",
						reason: `${set ? "pause" : "resume"} account ${current.account}`,
						by: { kind: "owner_device", id: identity.principalId },
						outcome: "done",
						at,
					},
				},
			]);
			yield* deps.telemetry.auditQueue.flush().pipe(Effect.ignore);
			return { applied: written.applied };
		});

	const halt = (call: SspCall) =>
		Effect.gen(function* () {
			const params = yield* decodeSsp(call);
			if (params.scope === "account" && call.req.method === "control.halt")
				return yield* accountHalt(call, params.set === true);
			const command = yield* Effect.try({
				try: () =>
					mapSspStopCommand(call.req.method as "control.pause", params as Record<string, never>),
				catch: (error) =>
					new HostCallError({
						code: "invalid",
						message: error instanceof Error ? error.message : String(error),
					}),
			});
			const receipt = yield* policy.applyControl(command, call.reqId, principal);
			return { applied: receipt.applied };
		});

	return {
		"control.stop": ownerOnly((call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				return yield* policy.stop(String(params.threadId), call.reqId, principal);
			}),
		),
		"control.undo": ownerOnly((call) =>
			Effect.gen(function* () {
				const params = yield* decodeSsp(call);
				const threadId = String(params.threadId);
				const thread = yield* store
					.read((tx) =>
						tx.get<{ readonly placement_epoch: number }>(
							"SELECT placement_epoch FROM threads WHERE thread_id = ?",
							threadId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (!thread)
					return yield* new HostCallError({ code: "unknown_thread", message: "Unknown thread." });
				const sender = {
					type: "device",
					id: identity.principalId,
					...(call.req.isOwnerSocket ? { localOwner: true } : {}),
				};
				const result = yield* policy.undo(
					{ threadId, runId: String(params.runId), recordId: String(params.recordId) },
					call.reqId,
					principal,
					(binding, dispatchId) =>
						deliveries
							.admit({
								threadId,
								requestId: dispatchId,
								kind: "input",
								sender,
								payload: {
									content: [
										{
											type: "text",
											text: `The owner asked you to undo the stopped action recorded as entry ${binding.entry}.`,
										},
									],
									data: { kind: "undo", ...binding },
									uploads: [],
									whenBusy: "followUp",
								},
								placementEpoch: thread.placement_epoch,
								interactive: true,
							})
							.pipe(Effect.tap(() => Effect.sync(triggerDeliveryWake))),
				);
				return { applied: result.applied };
			}),
		),
		"control.pause": ownerOnly(halt),
		"control.resume": ownerOnly(halt),
		"control.halt": ownerOnly(halt),
	};
};
