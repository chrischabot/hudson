import { RefusalSignal } from "@hudson/project/refusals";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { HostCallError } from "../errors.ts";
import type { SspCall, SspDeps } from "./context.ts";

export const homeRefusal = (error: { readonly message: string; readonly cause?: unknown }) =>
	error.cause instanceof RefusalSignal
		? new HostCallError({
				code: "conflict",
				message: error.cause.receipt.detail ?? "That no longer fits this project.",
			})
		: new HostCallError({ code: "unavailable", message: error.message });

export const ownerOf = ({ identity }: Pick<SspDeps, "identity">, call: SspCall): string => {
	const principal = (call.req as { readonly principalId?: unknown }).principalId;
	return typeof principal === "string" && principal.length > 0 ? principal : identity.principalId;
};

export const frontThread = (tx: SqliteReadSyncTx, scope: string): string | undefined =>
	tx.get<{ id: string }>(
		"SELECT thread_id AS id FROM executive_principals WHERE scope=? AND role IN ('manager','chief') AND active=1 ORDER BY role DESC LIMIT 1",
		scope,
	)?.id;

// invariant(mission-control-15): the owner's words reach the project's own conversation once, however often the request that carries them is repeated.
export const tellFront = (
	deps: SspDeps,
	thread: string | undefined,
	requestId: string,
	text: string,
) =>
	thread
		? deps
				.dispatchSspCall({
					method: "thread.submit",
					requestId,
					params: { thread, text },
					isOwnerSocket: true,
				} as Parameters<SspDeps["dispatchSspCall"]>[0])
				.pipe(Effect.as(thread))
		: Effect.fail(
				new HostCallError({
					code: "not_found",
					message: "This project has no conversation right now.",
				}),
			);
