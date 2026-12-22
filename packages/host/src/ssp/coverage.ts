import { encodeUlidAt } from "@hudson/channels/profiles";
import { webhookAttestation } from "@hudson/project/executive-room";
import { canonicalBytes, canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";
import { decodeSspParams } from "./settings.ts";

interface Observation {
	readonly account: string;
	readonly host: string;
	readonly kind: "mcp.silent" | "connector.refresh_failed";
	readonly name: string;
	readonly available: boolean;
	readonly observedAt: number;
}

interface CoverageState {
	readonly available: boolean;
	readonly observedAt: number;
	readonly generation: number;
	readonly since: number;
	readonly delivered: boolean;
}

const coverageKey = (o: Observation) =>
	`account_coverage:${canonicalJson([o.account, o.kind, o.host, o.name])}`;

const failure: Record<Observation["kind"], string> = {
	"mcp.silent": "stopped answering",
	"connector.refresh_failed": "could not refresh its connection",
};

export const makeCoverageHandlers = ({
	identity,
	missionHome,
	missions,
	store,
}: SspDeps): SspHandlers => {
	const record = (o: Observation, nowMs: number) =>
		store
			.write((tx) => {
				const key = coverageKey(o);
				const row = tx.get<{ value_json: string }>("SELECT value_json FROM kv WHERE key=?", key);
				const prior = row ? (JSON.parse(row.value_json) as CoverageState) : undefined;
				if (prior && prior.observedAt > o.observedAt) return prior;
				const opened = !o.available && (prior?.available ?? true);
				const next: CoverageState = {
					available: o.available,
					observedAt: o.observedAt,
					generation: (prior?.generation ?? 0) + (opened ? 1 : 0),
					since: opened ? o.observedAt : (prior?.since ?? o.observedAt),
					delivered: o.available || (!opened && (prior?.delivered ?? false)),
				};
				tx.run(
					`INSERT INTO kv(key,value_json,updated_ms) VALUES(?,?,?)
					 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_ms=excluded.updated_ms,revision=kv.revision+1`,
					key,
					JSON.stringify(next),
					nowMs,
				);
				return next;
			})
			.pipe(Effect.mapError(mapStoreErr));

	const offerFor = (o: Observation, state: CoverageState) => {
		const subject = `${o.name} ${failure[o.kind]}`;
		const id = sha256Hex(
			canonicalJson([
				"hudson/account-coverage/v1",
				o.account,
				o.kind,
				o.host,
				o.name,
				state.generation,
			]),
		);
		const facts = {
			provider: "control",
			type: o.kind,
			sourceKind: "control",
			provenance: "host",
			entity: `${o.host}/${o.name}`,
			typed: { host: o.host, name: o.name, since: state.since },
		};
		const offer = {
			thread: "",
			room: true,
			id,
			source: `src_${encodeUlidAt(0, Buffer.from(sha256Hex(canonicalJson(["hudson/coverage-source/v1", o.host])), "hex").subarray(0, 16))}`,
			group: `${o.kind}:${o.host}/${o.name}`,
			subject,
			severity: 4 as const,
			offerDigest: sha256Hex(canonicalJson({ id, subject, facts })),
			externalId: id,
			excerpt: `${o.name} on host ${o.host} ${failure[o.kind]} at ${new Date(state.since).toISOString()}.`,
			evidenceDigest: sha256Hex(canonicalJson(o)),
			verification: "host" as const,
			facts,
		};
		return {
			...offer,
			verifierSignature: base64UrlEncode(
				identity.signEs256(canonicalBytes(webhookAttestation(o.account, identity.hostId, offer))),
			),
		};
	};

	const deliver = (o: Observation, state: CoverageState, nowMs: number) =>
		Effect.gen(function* () {
			const offer = offerFor(o, state);
			const local = yield* missionHome.homeRoute(o.account);
			if (local?.homeHostId === identity.hostId)
				return (yield* missionHome.roomOffer(
					o.account,
					identity.hostId,
					offer,
					identity.signingPublicJwk,
					nowMs,
				)).handled;
			const route = yield* missions.network.lookup(o.account).pipe(
				Effect.mapError(
					() =>
						new HostCallError({
							code: "not_found",
							message: `This host does not know where the account Home for ${o.account} lives.`,
						}),
				),
			);
			return (
				(
					(yield* missions.network.send(o.account, route.homeHostId, "room-offer", offer)) as {
						readonly handled?: boolean;
					}
				).handled === true
			);
		});

	const isObservation = (value: unknown): value is Observation =>
		typeof value === "object" &&
		value !== null &&
		typeof (value as Record<string, unknown>).account === "string" &&
		typeof (value as Record<string, unknown>).host === "string" &&
		((value as Record<string, unknown>).kind === "mcp.silent" ||
			(value as Record<string, unknown>).kind === "connector.refresh_failed") &&
		typeof (value as Record<string, unknown>).name === "string" &&
		typeof (value as Record<string, unknown>).available === "boolean" &&
		typeof (value as Record<string, unknown>).observedAt === "number";

	return {
		"account.coverage.observe": ownerOnly(({ params, nowMs }) =>
			Effect.gen(function* () {
				const raw = yield* decodeSspParams("account.coverage.observe", params);
				if (!isObservation(raw))
					return yield* new HostCallError({
						code: "invalid",
						message: "Malformed account coverage observation.",
					});
				const o = raw;
				if (o.host !== identity.hostId)
					return yield* new HostCallError({
						code: "forbidden",
						message: "A host reports coverage only for its own capabilities.",
					});
				const state = yield* record(o, nowMs);
				if (state.available || state.delivered || state.observedAt !== o.observedAt)
					return { accepted: true as const };
				if (!(yield* deliver(o, state, nowMs)))
					return yield* new HostCallError({
						code: "unavailable",
						message: `The account Home for ${o.account} has no Chief seat to tell yet.`,
					});
				yield* store
					.write((tx) =>
						tx.run(
							"UPDATE kv SET value_json=json_set(value_json,'$.delivered',json('true')) WHERE key=? AND json_extract(value_json,'$.generation')=?",
							coverageKey(o),
							state.generation,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				return { accepted: true as const };
			}),
		),
	};
};
