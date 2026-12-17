import { canonicalJson } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { containerJournal } from "../environments.ts";
import { HostCallError } from "../errors.ts";
import { guestName } from "../guests.ts";
import { ownerBrokerCall } from "./broker-owner.ts";
import type { SspDeps, SspHandlers } from "./context.ts";
import { decodeSspParams } from "./settings.ts";

export const makeDeviceHandlers = (deps: SspDeps): SspHandlers => ({
	"device.call": ({ params, nowMs }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeSspParams("device.call", params)) as {
				readonly method: string;
				readonly params: Record<string, unknown>;
				readonly threadId: string;
				readonly callId: string;
				readonly deadlineMs: number;
			};
			yield* deps.store
				.write((tx, txNowMs) => {
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						`device_call_route:${decoded.threadId}`,
						canonicalJson({
							hostId: deps.identity.hostId,
							threadId: decoded.threadId,
							lastCallId: decoded.callId,
							lastMethod: decoded.method,
							updatedAtMs: txNowMs,
						}),
						txNowMs,
					);
				})
				.pipe(Effect.mapError(mapStoreErr));

			if (!deps.options.brokerCall) {
				if (decoded.method === "computer.status") {
					return {
						hosts: [
							{
								host: deps.identity.hostId,
								state: "not_installed",
								reason: "This host daemon has no local broker client for device calls",
							},
						],
					};
				}
				return {
					state: "not_installed" as const,
					host: deps.identity.hostId,
					reason: "This host daemon has no local broker client for device calls",
				};
			}

			return yield* ownerBrokerCall(deps, decoded.method, {
				...decoded.params,
				threadId: decoded.threadId,
				callId: decoded.callId,
				deadlineMs: decoded.deadlineMs,
			}).pipe(
				Effect.catch((error): Effect.Effect<unknown, HostCallError> => {
					if (error.code === "not_authorised" || error.code === "forbidden") {
						return Effect.succeed({
							state: "needs_grant" as const,
							host: deps.identity.hostId,
							reason: error.message,
						});
					}
					if (error.code === "unavailable") {
						return Effect.succeed({
							state: "host_offline" as const,
							host: deps.identity.hostId,
							reason: error.message,
						});
					}
					return Effect.fail(
						new HostCallError({
							code: error.code,
							message: error.message,
							details: { host: deps.identity.hostId, atMs: nowMs },
						}),
					);
				}),
			);
		}),
	"host.resolveDependent": ({ params }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeSspParams("host.resolveDependent", params)) as {
				readonly hostId: string;
			};
			const fleetHosts = yield* deps.environment.fleet.list();
			const matchedFleet = fleetHosts.find((host) => host.hostId === decoded.hostId);
			const containers = yield* deps.environment.containers
				.list()
				.pipe(Effect.mapError(mapStoreErr));
			const sandboxes = yield* deps.environment.sandboxes.list().pipe(Effect.mapError(mapStoreErr));
			const storedEnrollment = yield* deps.store
				.getKv(`dependent_enrollment:${decoded.hostId}`)
				.pipe(Effect.mapError(mapStoreErr));

			const fleetEndpoint =
				matchedFleet && matchedFleet.route.length > 0 ? matchedFleet.route.join(" ") : null;

			for (const container of containers) {
				if (container.observed_state === "destroyed") continue;
				const journal = containerJournal(container);
				const name = guestName(container);
				const isMatch =
					container.container_host_id === decoded.hostId ||
					matchedFleet?.name === name ||
					asRecord(journal).hostId === decoded.hostId;
				if (!isMatch) continue;
				const enrollmentRecord =
					storedEnrollment !== undefined
						? asRecord(storedEnrollment)
						: matchedFleet?.facts.enrolment !== undefined
							? asRecord(matchedFleet.facts.enrolment)
							: undefined;
				const hasFullEnrollment =
					enrollmentRecord !== undefined &&
					typeof enrollmentRecord.parentHostId === "string" &&
					typeof enrollmentRecord.accountId === "string" &&
					typeof enrollmentRecord.guestPrincipal === "string" &&
					typeof enrollmentRecord.epoch === "number" &&
					enrollmentRecord.certificate !== undefined;
				return {
					dependent: {
						kind: "container",
						engine: container.engine,
						endpoint: fleetEndpoint,
						handle: container.engine_object_id ?? container.container_host_id,
						...(hasFullEnrollment ? { enrollment: enrollmentRecord } : {}),
					},
				};
			}

			for (const sandbox of sandboxes) {
				if (sandbox.state === "destroyed") continue;
				let journal: Record<string, unknown> = {};
				try {
					journal = asRecord(JSON.parse(sandbox.journal_json));
				} catch {}
				const isMatch =
					sandbox.provider_handle === decoded.hostId ||
					journal.hostId === decoded.hostId ||
					(matchedFleet !== undefined &&
						(matchedFleet.name === sandbox.sandbox_id ||
							matchedFleet.name === sandbox.provider_handle));
				if (!isMatch) continue;
				const enrollmentRecord =
					storedEnrollment !== undefined ? asRecord(storedEnrollment) : undefined;
				const hasFullEnrollment =
					enrollmentRecord !== undefined &&
					typeof enrollmentRecord.parentHostId === "string" &&
					typeof enrollmentRecord.accountId === "string" &&
					typeof enrollmentRecord.guestPrincipal === "string" &&
					typeof enrollmentRecord.epoch === "number" &&
					enrollmentRecord.certificate !== undefined;
				return {
					dependent: {
						kind: "sandbox",
						engine: sandbox.provider,
						endpoint: fleetEndpoint,
						handle: sandbox.provider_handle ?? sandbox.sandbox_id,
						...(hasFullEnrollment ? { enrollment: enrollmentRecord } : {}),
					},
				};
			}

			if (matchedFleet && (matchedFleet.mode === "container" || matchedFleet.mode === "sandbox")) {
				return {
					dependent: {
						kind: matchedFleet.mode,
						engine:
							typeof matchedFleet.facts.engine === "string" && matchedFleet.facts.engine.length > 0
								? matchedFleet.facts.engine
								: matchedFleet.mode,
						endpoint: fleetEndpoint,
						handle: matchedFleet.name,
					},
				};
			}

			return { dependent: null };
		}),
});
