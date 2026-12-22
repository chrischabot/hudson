import { type HostQueryCallFn, QueryError } from "@hudson/client";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

export interface AuditedRpcRecord {
	readonly callId: string;
	readonly hostId: string;
	readonly method: string;
	readonly params: unknown;
	readonly startedAtMs: number;
	readonly settledAtMs: number | null;
	readonly status: "pending" | "answered" | "failed";
	readonly error?: string;
}

export interface RpcAuditor {
	readonly hostQueryCall: HostQueryCallFn;
	readonly holdMethod: (method: string) => void;
	readonly releaseMethod: (method: string) => number;
	readonly getRecords: () => readonly AuditedRpcRecord[];
	readonly getUnanswered: () => readonly AuditedRpcRecord[];
	readonly clear: () => void;
}

function defaultOfflineReply(method: string, params: unknown): unknown {
	const rec = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
	switch (method) {
		case "thread.placeWithUndo":
			return {
				ok: true,
				undoToken: `undo_lab_${Date.now()}`,
				expiresAtMs: Date.now() + 300_000,
				previousPlacement: "active",
			};
		case "thread.undoPlacement":
			return { ok: true, restored: true };
		case "thread.create":
			return {
				threadId: typeof rec.threadId === "string" ? rec.threadId : `thr_lab_${Date.now()}`,
			};
		case "thread.send":
		case "thread.interrupt":
		case "thread.continue":
		case "thread.rename":
		case "thread.archive":
		case "thread.delete":
		case "host.halt":
		case "host.resume":
		case "settings.save":
		case "pair.open":
		case "inbox.decide":
		case "plan.build":
			return { ok: true, method, offline: true };
		case "provider.list":
			return {
				providers: [
					{ id: "openai", name: "OpenAI", status: "ready" },
					{ id: "anthropic", name: "Anthropic", status: "ready" },
				],
			};
		default:
			return { ok: true, method, echo: rec };
	}
}

export function createRpcAuditor(options?: {
	readonly customHandlers?: Readonly<Record<string, (params: unknown) => unknown>>;
}): RpcAuditor {
	let seq = 0;
	const records = new Map<string, AuditedRpcRecord>();
	const heldMethods = new Set<string>();
	const waiters = new Map<string, Array<Deferred.Deferred<unknown, QueryError>>>();

	const hostQueryCall: HostQueryCallFn = (hostId, method, params, signal) =>
		Effect.gen(function* () {
			const callId = `rpc_${++seq}`;
			const startedAtMs = Date.now();
			const pending: AuditedRpcRecord = {
				callId,
				hostId,
				method,
				params,
				startedAtMs,
				settledAtMs: null,
				status: "pending",
			};
			records.set(callId, pending);

			const settle = (status: "answered" | "failed", error?: string) => {
				records.set(callId, {
					...pending,
					settledAtMs: Date.now(),
					status,
					...(error !== undefined ? { error } : {}),
				});
			};

			if (heldMethods.has(method)) {
				const d = yield* Deferred.make<unknown, QueryError>();
				const list = waiters.get(method) ?? [];
				list.push(d);
				waiters.set(method, list);
				const abortedErr = new QueryError({
					code: "aborted",
					message: "aborted",
					hostId,
					method,
				});
				const onAbort = () => {
					settle("failed", "aborted");
					Effect.runSync(Deferred.fail(d, abortedErr));
				};
				if (signal.aborted) {
					onAbort();
					return yield* Effect.fail(abortedErr);
				}
				signal.addEventListener("abort", onAbort, { once: true });
				try {
					const val = yield* Deferred.await(d);
					settle("answered");
					return val;
				} finally {
					signal.removeEventListener("abort", onAbort);
				}
			}

			try {
				const custom = options?.customHandlers?.[method];
				const reply = custom ? custom(params) : defaultOfflineReply(method, params);
				settle("answered");
				return reply;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				settle("failed", msg);
				return yield* Effect.fail(
					new QueryError({
						code: "rpc_failed",
						message: msg,
						hostId,
						method,
					}),
				);
			}
		});

	return {
		hostQueryCall,
		holdMethod: (method) => {
			heldMethods.add(method);
		},
		releaseMethod: (method) => {
			heldMethods.delete(method);
			const list = waiters.get(method) ?? [];
			waiters.delete(method);
			for (const d of list) {
				Effect.runSync(Deferred.succeed(d, defaultOfflineReply(method, {})));
			}
			return list.length;
		},
		getRecords: () => Array.from(records.values()),
		getUnanswered: () => Array.from(records.values()).filter((r) => r.status === "pending"),
		clear: () => {
			records.clear();
		},
	};
}
