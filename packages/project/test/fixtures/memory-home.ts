import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { OwnerSubmissionRef, SourceSpan } from "@hudson/protocol/executive";
import type { SqliteConnection } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
	type MemoryEntryRecord,
	type MemoryWriteArgs,
	makeProjectHomeService,
	type ProjectGrantClaims,
	RefusalSignal,
	type StandingMemoryCache,
	signProjectGrantToken,
} from "../../src/index.ts";

const key = crypto.getRandomValues(new Uint8Array(32));
const ownerThread = "thr_01J1ABCDEFGHJKMNPQRSTVWXYZ";
const managerThread = "thr_01J1ABCDEFGHJKMNPQRSTVWXY1";
type Change =
	| MemoryWriteArgs
	| { maintenance: Record<string, unknown>; scope: string; seat: "owner" }
	| { action: "forget"; entryId: string; scope: string; seat: "owner"; nowMs: number };
function submit(conn: SqliteConnection, change: Change) {
	return Effect.scoped(
		Effect.gen(function* () {
			const meta = yield* conn.readQueryOnly((tx) =>
				tx.get<{ id: string; home_epoch: number; home_host_id: string }>(
					"SELECT * FROM project_meta",
				),
			);
			if (!meta || meta.id !== change.scope)
				return yield* Effect.fail(new RefusalSignal("wrong_home"));
			const home = yield* makeProjectHomeService(conn, { grantVerifyKey: key });
			const owner: ProjectGrantClaims = {
				issuer: "hudson:host:primary",
				actorId: "owner_1",
				seat: "owner",
				threadId: ownerThread,
				projectId: meta.id,
				homeEpoch: meta.home_epoch,
				hostId: meta.home_host_id,
				audience: ["owner"],
				allowedOps: ["executive_principal_set", "memory_write"],
			};
			const call = (op: string, args: Record<string, unknown>, grant: ProjectGrantClaims) =>
				Effect.gen(function* () {
					const grantToken = yield* Effect.promise(() => signProjectGrantToken(grant, key));
					const requestId = Bun.randomUUIDv7();
					if (op === "executive_principal_set")
						yield* conn.writeImmediate((tx) => {
							if (
								!tx.get(
									"SELECT 1 FROM executive_principals WHERE scope=? AND seat_id=?",
									meta.id,
									`manager:${meta.id}`,
								)
							)
								tx.run(
									"INSERT INTO seat_changes(scope,seat,thread,request_id,command,generation,ready,source_args,fence_plan,operation) VALUES(?,?,?,?,?,1,1,?,'[]','executive_principal_set')",
									meta.id,
									`manager:${meta.id}`,
									managerThread,
									requestId,
									canonicalJson({
										...args,
										placement: { hostId: "host_aaaaaaaaaaaaaaaaaaaaaaaaaa", epoch: 1 },
									}),
									canonicalJson(args),
								);
						});
					const result = yield* home.apply({
						op,
						args,
						requestId,
						grant,
						grantToken,
					});
					if (result.status === "refused")
						return yield* Effect.fail(new RefusalSignal(result.code, { detail: result.detail }));
					return result.result;
				});
			if ("maintenance" in change)
				return yield* call("memory_write", { ...change.maintenance, source_spans: [] }, owner);
			let actor = owner;
			if (change.seat === "manager") {
				const audience = ["manager"];
				const enrollment = yield* call(
					"executive_principal_set",
					{ role: "manager", threadId: managerThread, audience },
					owner,
				);
				actor = {
					...owner,
					seat: "manager",
					actorId: "manager",
					seatId: String(enrollment.seatId),
					generation: Number(enrollment.generation),
					workspace: `threads/${managerThread}/workspace`,
					threadId: managerThread,
					audience,
				};
			} else if (change.seat !== "owner")
				actor = { ...owner, seat: "staff", actorId: "staff", audience: ["staff"] };
			const entryId = change.entryId ?? Bun.randomUUIDv7();
			const revision = yield* conn.readQueryOnly(
				(tx) =>
					tx.get<{ revision: number }>(
						"SELECT revision FROM mem_entry WHERE id=? AND scope=?",
						entryId,
						meta.id,
					)?.revision ?? 0,
			);
			const args = { ...change, entryId, expectedRevision: revision };
			if (change.action === "forget") {
				const digest = sha256Hex(
					canonicalJson({ scope: meta.id, entryId, expectedRevision: revision }),
				);
				const submission = Schema.decodeUnknownSync(OwnerSubmissionRef)({
					threadId: ownerThread,
					entryId: change.nowMs,
					submissionDigest: digest,
				});
				return yield* call(
					"memory_write",
					{ ...args, source_spans: [], owner_submission_ref: submission },
					{
						...actor,
						ownerObjective: {
							submission,
							operation: "memory_forget",
							target: entryId,
							payloadDigest: digest,
						},
					},
				);
			}
			const text = change.text ?? "";
			const sources = text
				? [
						{
							audience: actor.audience,
							span: Schema.decodeUnknownSync(SourceSpan)({
								sourceHome: meta.id,
								threadId: actor.threadId,
								entryId: change.nowMs,
								entryDigest: sha256Hex(text),
								start: 0,
								end: Buffer.byteLength(text),
							}),
						},
					]
				: [];
			return yield* call(
				"memory_write",
				{ ...args, source_spans: sources.map((o) => o.span) },
				{ ...actor, memoryOrigins: sources },
			);
		}),
	);
}
export function writeHomeMemory(conn: SqliteConnection, args: MemoryWriteArgs) {
	return Effect.gen(function* () {
		const outcome = yield* submit(conn, args);
		const entry = yield* conn.readQueryOnly((tx) =>
			tx.get<MemoryEntryRecord>("SELECT * FROM mem_entry WHERE id=?", String(outcome.entryId)),
		);
		if (!entry) return yield* Effect.fail(new RefusalSignal("not_found"));
		return { entry };
	});
}
export function forgetHomeMemory(
	conn: SqliteConnection,
	args: { scope: string; entryId: string; nowMs: number; cache?: StandingMemoryCache },
) {
	return submit(conn, {
		scope: args.scope,
		entryId: args.entryId,
		nowMs: args.nowMs,
		action: "forget",
		seat: "owner",
	});
}

export function maintainHomeMemory(
	conn: SqliteConnection,
	scope: string,
	maintenance: Record<string, unknown>,
) {
	return submit(conn, { scope, seat: "owner", maintenance });
}
