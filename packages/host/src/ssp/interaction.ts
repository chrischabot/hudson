import type { Preauthorisation } from "@hudson/policy/types";
import { canonicalJson } from "@hudson/protocol/canonical";
import { mcpAnswerProblem } from "@hudson/protocol/mcp";
import { resolutionApproves } from "@hudson/protocol/shapes";
import type { SspParams } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { kvPrefixBounds } from "../store.ts";
import type { SspDeps, SspHandlers } from "./context.ts";
import { getHostWaveServices } from "./host-services-registry.ts";
import { decodeSspParams } from "./settings.ts";

const ANSWER_KINDS: Readonly<Record<string, readonly string[]>> = {
	question: ["question"],
	decision: ["question", "decision"],
	approval: ["approval"],
	"policy.confirm": ["approval"],
	"payment.approve": ["approval"],
	plan_review: ["plan_review"],
	elicitation: ["elicitation"],
	"mcp.elicitation": ["elicitation"],
};

export const makeInteractionHandlers = (deps: SspDeps): SspHandlers => {
	const { deliveries, identity, publisher, store, triggerDeliveryWake } = deps;
	const withRevision = (value: unknown) => {
		const record = asRecord(value);
		return { ...record, revision: typeof record.revision === "number" ? record.revision : 1 };
	};
	return {
		"interaction.list": ({ params }) =>
			Effect.gen(function* () {
				const threadId =
					typeof params.threadId === "string" && params.threadId.length > 0
						? params.threadId
						: undefined;
				if (threadId) {
					const mapObj = asRecord(
						yield* store.getKv(`interactions:${threadId}`).pipe(Effect.mapError(mapStoreErr)),
					);
					return { interactions: Object.values(mapObj).map(withRevision) };
				}
				const rows = yield* store
					.read((tx) =>
						tx.all<{ readonly value_json: string }>(
							"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
							...kvPrefixBounds("interactions:"),
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				const all: unknown[] = [];
				for (const row of rows) {
					try {
						all.push(...Object.values(asRecord(JSON.parse(row.value_json))).map(withRevision));
					} catch {}
				}
				return { interactions: all };
			}),
		"interaction.answer": ({ req, params, nowMs, reqId }) =>
			Effect.gen(function* () {
				const rawPrincipal = (req as { readonly principalId?: string }).principalId;
				const callerPrincipal =
					typeof rawPrincipal === "string" && rawPrincipal.trim().length > 0
						? rawPrincipal.trim()
						: identity.principalId;
				const { threadId, interactionId, revision, resolution } = (yield* decodeSspParams(
					"interaction.answer",
					params,
				)) as SspParams<"interaction.answer">;
				const key = `interactions:${threadId}`;
				const existing = asRecord(yield* store.getKv(key).pipe(Effect.mapError(mapStoreErr)));
				const prev = asRecord(existing[interactionId]);
				if (prev.status !== undefined && prev.status !== "open") {
					if (canonicalJson(prev.resolution ?? null) === canonicalJson(resolution))
						return { ok: true, interactionId, interaction: prev };
					return yield* new HostCallError({
						code: "conflict",
						message: "This request was already answered.",
					});
				}
				const payload = asRecord(prev.payload);
				if (
					resolution.kind === "plan_review" &&
					(payload.kind !== "plan_review" ||
						revision !== (prev.revision ?? 1) ||
						(resolution.outcome !== "declined" && resolution.planRevision !== payload.planRevision))
				)
					return yield* new HostCallError({
						code: "conflict",
						message: "This review does not match the open plan revision.",
					});
				const fits = ANSWER_KINDS[String(payload.kind)];
				if (fits && !fits.includes(resolution.kind))
					return yield* new HostCallError({
						code: "invalid",
						message: "This answer does not fit the request it answers.",
					});
				if (resolution.kind === "elicitation") {
					if (
						(payload.kind !== "mcp.elicitation" && payload.kind !== "elicitation") ||
						revision !== (prev.revision ?? 1)
					)
						return yield* new HostCallError({
							code: "conflict",
							message: "This response does not match the open request revision.",
						});
					if (payload.kind === "mcp.elicitation") {
						const issue = mcpAnswerProblem(
							payload.elicitation,
							resolution.action,
							resolution.content,
						);
						if (issue) return yield* new HostCallError({ code: "invalid", message: issue });
					}
				}
				const updated = {
					...prev,
					id: interactionId,
					threadId,
					status: "answered",
					resolution,
					resolvedBy: callerPrincipal,
					resolvedAtMs: nowMs,
				};
				yield* store
					.setKv(key, { ...existing, [interactionId]: updated })
					.pipe(Effect.mapError(mapStoreErr));
				yield* deps.policy.auditAnswer(
					threadId,
					updated,
					resolutionApproves(resolution),
					callerPrincipal,
					nowMs,
				);
				const offer = asRecord(asRecord(prev.payload).offer);
				if (
					resolution.kind === "approval" &&
					resolution.decision === "allow_always" &&
					typeof offer.id === "string"
				) {
					yield* deps.policy.service
						.setPreauth({
							preauth: {
								...offer,
								source: { kind: "card", interaction: interactionId },
							} as Preauthorisation,
							requestId: reqId,
						})
						.pipe(deps.policy.fail);
				}
				const threadRow = yield* store
					.read((tx) =>
						tx.get<{ readonly placement_epoch: number }>(
							"SELECT placement_epoch FROM threads WHERE thread_id = ?",
							threadId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (threadRow) {
					yield* deliveries
						.admit({
							threadId,
							requestId: reqId,
							kind: "answer",
							sender: { type: "device", id: callerPrincipal },
							payload: {
								interactionId,
								revision,
								answerId: reqId,
								resolution: updated.resolution,
								resolvedBy: callerPrincipal,
								resolvedVia: "device",
							},
							placementEpoch: threadRow.placement_epoch,
							interactive: true,
						})
						.pipe(Effect.ignore);
					triggerDeliveryWake();
				}
				publisher.publish(
					`thread:${threadId}`,
					{ kind: "interaction.answered", threadId, interaction: updated },
					{ nowMs },
				);
				const firewall = getHostWaveServices(store)?.attentionFirewall;
				if (firewall) yield* firewall.markCompleted(threadId, nowMs);
				publisher.publish("host:threads", { kind: "thread.attention", threadId }, { nowMs });
				return { ok: true, interactionId, interaction: updated };
			}),
		"interaction.secrets.put": ({ params, nowMs }) =>
			Effect.gen(function* () {
				const interactionId = String(params.interactionId ?? "");
				if (!interactionId) {
					return yield* Effect.fail(
						new HostCallError({
							code: "invalid",
							message: "interaction.secrets.put requires interactionId",
						}),
					);
				}
				const handleMap =
					params.handles !== null &&
					typeof params.handles === "object" &&
					!Array.isArray(params.handles)
						? (params.handles as Record<string, string>)
						: undefined;
				const handles = Array.isArray(params.handles)
					? params.handles.map(String)
					: handleMap !== undefined
						? Object.values(handleMap).map(String)
						: typeof params.handle === "string"
							? [params.handle]
							: [];
				yield* store
					.setKv(`interaction_secrets:${interactionId}`, {
						interactionId,
						handles,
						...(handleMap !== undefined ? { handleMap } : {}),
						storedAtMs: nowMs,
					})
					.pipe(Effect.mapError(mapStoreErr));
				return {
					ok: true,
					interactionId,
					handlesCount: handles.length,
					...(handleMap !== undefined ? { handles: handleMap } : {}),
				};
			}),
	};
};
