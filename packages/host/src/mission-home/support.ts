import type { ProjectOutcome } from "@hudson/project/home";
import { RefusalSignal } from "@hudson/project/refusals";
import { AccountId } from "@hudson/protocol/ids";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "../errors.ts";
import { EVENT_REFUSAL_CODES } from "./constants.ts";
import type { ErrorMap } from "./types.ts";

export const homeMeta = (tx: SqliteReadSyncTx, scope: string) =>
	tx.get<{ homeHostId: string; homeEpoch: number; status: string }>(
		Schema.is(AccountId)(scope)
			? "SELECT chief_host_id AS homeHostId,home_epoch AS homeEpoch,status FROM account_meta WHERE account_id=?"
			: "SELECT home_host_id AS homeHostId,home_epoch AS homeEpoch,status FROM project_meta WHERE id=?",
		scope,
	);

export const homeEpochOf = (tx: SqliteReadSyncTx, scope: string) => homeMeta(tx, scope)?.homeEpoch;

export function wireOutcome(outcome: ProjectOutcome) {
	switch (outcome.status) {
		case "ok":
			return { status: "applied" as const, seq: outcome.opSeq, result: outcome.result };
		case "needs_owner":
			return { status: outcome.status, decisionId: outcome.decisionId, limit: "owner" };
		case "refused":
			return {
				status: outcome.status,
				code: outcome.code,
				...(outcome.code === "wrong_home" && outcome.current ? { current: outcome.current } : {}),
				detail: outcome.detail,
				next: outcome.remedy,
			};
	}
}

export const unavailable = (err: { readonly message: string }) =>
	new HostCallError({ code: "unavailable", message: err.message });

export const forbidden = () =>
	new HostCallError({
		code: "forbidden",
		message: "This operation requires a current project grant.",
	});

export const eventRefusal = (err: { readonly message: string; readonly cause?: unknown }) =>
	err.cause instanceof RefusalSignal
		? new HostCallError({
				code: EVENT_REFUSAL_CODES[err.cause.receipt.code] ?? "invalid",
				message: err.cause.receipt.detail,
				details: { refusal: err.cause.receipt.code, next: err.cause.receipt.remedy },
			})
		: unavailable(err);

const rethrow =
	(error: ErrorMap) => (err: { readonly message: string; readonly cause?: unknown }) =>
		err.cause instanceof HostCallError ? err.cause : error(err);

export const readTx = <A>(
	db: SqliteConnection,
	f: (tx: SqliteReadSyncTx) => A,
	error: ErrorMap = unavailable,
) => db.readQueryOnly(f).pipe(Effect.mapError(rethrow(error)));

export const writeTx = <A>(
	db: SqliteConnection,
	f: (tx: SqliteSyncTx) => A,
	error: ErrorMap = unavailable,
) => db.writeImmediate(f).pipe(Effect.mapError(rethrow(error)));

export const scopeAudience = (scope: string) =>
	`${Schema.is(AccountId)(scope) ? "hudson:account:" : "hudson:project:"}${scope}`;
