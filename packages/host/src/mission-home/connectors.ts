import type { ProjectGrantClaims } from "@hudson/project/home";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	ConnectorRead,
	ConnectorReceipt,
	Domain,
	type ExecutiveConnectors,
	PrepareConnector,
	PreparedConnector,
} from "@hudson/protocol/executive-connectors";
import { connectorAction } from "@hudson/protocol/executive-effects";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import type { HostCallError } from "../errors.ts";
import { meteredConnector, recordConnectorHandoff } from "../executive-ops.ts";
import type { MissionHomeContext } from "./context.ts";
import { forbidden, readTx, unavailable } from "./support.ts";

export function makeConfirmPayment(ctx: MissionHomeContext) {
	return (scope: string, receipt: typeof ConnectorReceipt.Type) =>
		Effect.scoped(
			Effect.gen(function* () {
				const service = yield* RcMap.get(ctx.registry, scope);
				const route = yield* readTx(service.connection, (tx) =>
					tx.get<{ policy_key: string; thread: string | null }>(
						"SELECT c.policy_key,x.thread FROM connector_effect_routes c JOIN executive_effects e USING(scope,effect_key) LEFT JOIN connector_executors x USING(scope,effect_key) WHERE scope=? AND effect_key=? AND e.digest=? AND c.policy_key IS NOT NULL",
						scope,
						receipt.effectKey,
						receipt.bindingDigest,
					),
				);
				if (!route) return false;
				const spend = yield* ctx.policy.spend
					.readSpend(route.policy_key)
					.pipe(Effect.mapError(unavailable));
				if (spend._tag === "None" || (route.thread && spend.value.thread !== route.thread))
					return false;
				const ack = yield* ctx.policy.spend
					.applySettlement(
						{
							thread: spend.value.thread,
							conversation: 0,
							task: 0,
							effectKey: route.policy_key,
							settlement: { kind: "done", receipt },
						},
						true,
					)
					.pipe(Effect.mapError(unavailable));
				return ack.state === "done" && ack.receiptDigest === sha256Hex(canonicalJson(receipt));
			}),
		);
}

export function applyConnectorOp(
	ctx: MissionHomeContext,
	confirmPayment: (
		scope: string,
		receipt: typeof ConnectorReceipt.Type,
	) => Effect.Effect<boolean, HostCallError>,
	db: SqliteConnection,
	grant: ProjectGrantClaims,
	projectId: string,
	op: string,
	args: Record<string, unknown>,
	requestId: string,
) {
	return Effect.gen(function* () {
		const applied = <A>(result: A) => ({ status: "applied" as const, result });
		const { validateOnly, effectKey, ...withoutMeta } = args;
		const validation = op === "connector_read" && validateOnly === true;
		const input = op === "connector_prepare" || validation ? withoutMeta : args;
		const strict = <S extends Schema.Top>(schema: S, value: unknown) =>
			Schema.decodeUnknownEffect(schema)(value, { onExcessProperty: "error" }).pipe(
				Effect.mapError(forbidden),
			);
		const audienceCheck = Effect.gen(function* () {
			const domain = yield* Schema.decodeUnknownEffect(Domain)(input.domain).pipe(
				Effect.mapError(forbidden),
			);
			return ctx.connectors
				? yield* ctx.connectors.checkAudience(projectId, domain, [grant.seat])
				: { state: "unavailable" };
		});
		if (validation) {
			yield* ctx.homeRead(db, grant, op, () => undefined);
			yield* strict(ConnectorRead, input);
			return applied(yield* audienceCheck);
		}
		const reconcile = (live: ExecutiveConnectors) =>
			Effect.gen(function* (): Effect.fn.Return<Record<string, unknown>, HostCallError> {
				const q = yield* strict(
					Schema.Struct({ domain: Domain, effectKey: Schema.NonEmptyString }),
					args,
				);
				const stored = yield* readTx(
					db,
					(tx) =>
						tx.get<{
							digest: string;
							state: string;
							result: string | null;
							policy_key: string | null;
							origin: string | null;
						}>(
							"SELECT e.digest,e.state,e.result,c.policy_key,o.host AS origin FROM executive_effects e JOIN connector_effect_routes c USING(scope,effect_key) LEFT JOIN connector_payment_origins o USING(scope,effect_key) JOIN executive_direct_runs r ON r.id=e.run WHERE e.scope=? AND e.effect_key=? AND c.domain=? AND (? OR r.thread=? OR r.mission_thread=?)",
							grant.projectId,
							q.effectKey,
							q.domain,
							Number(grant.seat === "owner"),
							grant.threadId,
							grant.threadId,
						),
					forbidden,
				);
				if (!stored) return yield* forbidden();
				const allowed = yield* audienceCheck;
				if (allowed.state !== "authorized") return allowed;
				if (stored.state === "committed")
					return { state: "committed", result: JSON.parse(stored.result ?? "{}") };
				if (stored.state !== "unknown") return { state: stored.state };
				const value = yield* live.reconcile(projectId, q.domain, q.effectKey, stored.digest, [
					grant.seat,
				]);
				if (value.state !== "committed") return value;
				if (stored.origin || stored.policy_key) {
					const proof = yield* Schema.decodeUnknownEffect(ConnectorReceipt)(value.result).pipe(
						Effect.mapError(forbidden),
					);
					if (proof.effectKey !== q.effectKey || proof.bindingDigest !== stored.digest)
						return yield* forbidden();
					const hosts = stored.origin
						? [stored.origin]
						: yield* readTx(db, (tx) =>
								tx
									.all<{ host: string }>(
										"SELECT DISTINCT source_host_id AS host FROM move_migrations WHERE state IN ('activated','released')",
									)
									.map((r) => r.host),
							);
					let settled = false;
					for (const host of new Set(stored.origin ? hosts : [ctx.issuer, ...hosts]))
						if (!settled)
							settled = yield* (
								host === ctx.issuer
									? confirmPayment(grant.projectId, proof)
									: ctx.transport.confirmRemotePayment(
											grant.projectId,
											host,
											grant.homeEpoch,
											proof,
										)
							).pipe(Effect.orElseSucceed(() => false));
					if (!settled)
						return {
							state: "unknown",
							reason: "Awaiting confirmation from the host holding the payment reservation.",
						};
				}
				yield* ctx.homeWrite(db, grant, op, (tx) =>
					tx.run(
						"UPDATE executive_effects SET state='committed',result=?,bytes=? WHERE scope=? AND effect_key=? AND digest=? AND state='unknown'",
						canonicalJson(value.result),
						Buffer.byteLength(canonicalJson(value)),
						grant.projectId,
						q.effectKey,
						stored.digest,
					),
				);
				return value;
			});
		const prepare = (live: ExecutiveConnectors) =>
			Effect.gen(function* () {
				const res = yield* live.prepare(projectId, yield* strict(PrepareConnector, input), [
					grant.seat,
				]);
				if (res.state === "human_required") {
					const at = yield* Clock.currentTimeMillis;
					const occurrence = yield* Schema.decodeUnknownEffect(
						Schema.NonEmptyString.check(Schema.isMaxLength(160)),
					)(effectKey ?? requestId).pipe(Effect.mapError(forbidden));
					yield* ctx.homeWrite(db, grant, op, (tx) =>
						recordConnectorHandoff(
							tx,
							projectId,
							{ domain: String(input.domain), target: String(input.target) },
							occurrence,
							String(res.reason),
							at,
						),
					);
				}
				return res.state === "prepared"
					? {
							...res,
							action: connectorAction(Schema.decodeUnknownSync(PreparedConnector)(res.quote)),
						}
					: res;
			});
		const liveConnectors = ctx.connectors;
		const work = !liveConnectors
			? Effect.succeed({
					state: "unavailable",
					reason: "Configure the executive connector service on this Home host.",
				})
			: op === "connector_read"
				? strict(ConnectorRead, input).pipe(
						Effect.flatMap((q) => liveConnectors.read(projectId, q, [grant.seat])),
					)
				: op === "connector_prepare"
					? prepare(liveConnectors)
					: reconcile(liveConnectors);
		return applied(yield* meteredConnector(db, grant, op, args, requestId, audienceCheck, work));
	});
}
