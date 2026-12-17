import { base64UrlEncode, randomBytes } from "@hudson/protocol/crypto";
import type { VerifiedDpopProof } from "@hudson/protocol/dpop";
import {
	applyKeeperOp,
	type KeeperMachineState,
	type KeeperOp,
	type KeeperTransitionResult,
	type ProviderObservedState,
	type SandboxHandle,
} from "@hudson/protocol/keeper";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { AuthServiceApi } from "./auth.ts";
import { type HubError, hubError, hubErrorResponse, jsonNoStore } from "./errors.ts";
import type { SealedRegistryService } from "./sealed-registry.ts";
import { type DurableStoragePort, execRun, queryAll, queryOne, runTx } from "./storage.ts";

type KeeperJobKind =
	| "guest_pause"
	| "inspect"
	| "start"
	| "resize"
	| "resume"
	| "destroy"
	| "capture"
	| "restore"
	| "lost";

export interface FlyGrantPayload {
	readonly provider: "fly";
	readonly token: string;
	readonly appName: string;
	readonly region: string;
	readonly machineId?: string;
	readonly volumeId?: string;
	readonly ownerLabel: string;
	readonly sandboxLabel: string;
}

export interface FlyProviderPort {
	readonly inspect: (params: {
		readonly grant: FlyGrantPayload;
		readonly machineId: string;
	}) => Effect.Effect<
		{ readonly state: ProviderObservedState; readonly diskIntact: boolean },
		HubError
	>;
	readonly start: (params: {
		readonly grant: FlyGrantPayload;
		readonly machineId: string;
	}) => Effect.Effect<{ readonly handle: SandboxHandle }, HubError>;
	readonly pause: (params: {
		readonly grant: FlyGrantPayload;
		readonly machineId: string;
	}) => Effect.Effect<{ readonly paused: boolean }, HubError>;
	readonly resume: (params: {
		readonly grant: FlyGrantPayload;
		readonly machineId: string;
	}) => Effect.Effect<{ readonly handle: SandboxHandle }, HubError>;
	readonly resize: (params: {
		readonly grant: FlyGrantPayload;
		readonly machineId: string;
		readonly cpu: number;
		readonly memoryMb: number;
	}) => Effect.Effect<{ readonly receipt: string }, HubError>;
	readonly capture: (params: {
		readonly grant: FlyGrantPayload;
		readonly machineId: string;
	}) => Effect.Effect<{ readonly checkpointId: string }, HubError>;
	readonly restore: (params: {
		readonly grant: FlyGrantPayload;
		readonly checkpointId?: string;
		readonly volumeId?: string;
	}) => Effect.Effect<
		{ readonly handle: SandboxHandle; readonly restoredFrom: "checkpoint" | "disk" },
		HubError
	>;
	readonly destroy: (params: {
		readonly grant: FlyGrantPayload;
		readonly machineId: string;
	}) => Effect.Effect<{ readonly destroyed: boolean }, HubError>;
}

interface KeeperJobRecord {
	readonly jobId: string;
	readonly keeperId: string;
	readonly kind: KeeperJobKind;
	readonly effectKey: string;
	readonly sourceEpoch: number;
	readonly targetEpoch: number;
	readonly status: "queued" | "running" | "completed" | "failed";
	readonly attempt: number;
	readonly payload: Readonly<Record<string, unknown>>;
	readonly result?: Readonly<Record<string, unknown>>;
	readonly nextAt: number;
}

interface GenerationLedgerRecord {
	readonly sandboxId: string;
	readonly generation: number;
	readonly epoch: number;
	readonly bootKey: string;
	readonly certificate: Readonly<Record<string, unknown>>;
	readonly restoreSource?: string;
	readonly checkpointId?: string;
	readonly turnoverState: "started" | "created" | "destroyed" | "active";
	readonly evidence: Readonly<Record<string, unknown>>;
	readonly createdAt: number;
}

export interface SandboxKeeperServiceApi {
	readonly armSandbox: (params: {
		readonly keeperId: string;
		readonly state: KeeperMachineState;
	}) => Effect.Effect<KeeperMachineState, HubError>;
	readonly getState: (keeperId: string) => Effect.Effect<KeeperMachineState | undefined, HubError>;
	readonly applyOp: (params: {
		readonly keeperId: string;
		readonly op: KeeperOp;
	}) => Effect.Effect<KeeperTransitionResult, HubError>;
	readonly openProviderGrant: (params: {
		readonly recipientKey: CryptoKeyPair | CryptoKey | Uint8Array;
		readonly accountId: string;
		readonly keeperId: string;
		readonly sealedGrant: Uint8Array;
	}) => Effect.Effect<FlyGrantPayload, HubError>;
	readonly enqueueJob: (params: {
		readonly keeperId: string;
		readonly kind: KeeperJobKind;
		readonly effectKey: string;
		readonly sourceEpoch: number;
		readonly targetEpoch: number;
		readonly payload?: Readonly<Record<string, unknown>>;
	}) => Effect.Effect<KeeperJobRecord, HubError>;
	readonly executeJob: (params: {
		readonly jobId: string;
		readonly grant: FlyGrantPayload;
		readonly provider: FlyProviderPort;
	}) => Effect.Effect<KeeperJobRecord, HubError>;
	readonly recordGeneration: (
		entry: Omit<GenerationLedgerRecord, "createdAt">,
	) => Effect.Effect<GenerationLedgerRecord, HubError>;
	readonly listGenerations: (
		sandboxId: string,
	) => Effect.Effect<readonly GenerationLedgerRecord[], HubError>;
}

interface KeeperStateRow extends Record<string, unknown> {
	readonly keeper_id: string;
	readonly account_id: string;
	readonly sandbox_id: string;
	readonly host_id: string;
	readonly provider: string;
	readonly epoch: number;
	readonly generation: number;
	readonly state_json: string;
}

interface KeeperJobRow extends Record<string, unknown> {
	readonly job_id: string;
	readonly keeper_id: string;
	readonly kind: string;
	readonly effect_key: string;
	readonly source_epoch: number;
	readonly target_epoch: number;
	readonly status: string;
	readonly attempt: number;
	readonly payload_json: string;
	readonly result_json: string | null;
	readonly next_at: number;
}

interface GenerationRow extends Record<string, unknown> {
	readonly sandbox_id: string;
	readonly generation: number;
	readonly epoch: number;
	readonly boot_key: string;
	readonly certificate_json: string;
	readonly restore_source: string | null;
	readonly checkpoint_id: string | null;
	readonly turnover_state: string;
	readonly evidence_json: string;
	readonly created_at: number;
}

function rowToJob(row: KeeperJobRow): KeeperJobRecord {
	return {
		jobId: row.job_id,
		keeperId: row.keeper_id,
		kind: row.kind as KeeperJobKind,
		effectKey: row.effect_key,
		sourceEpoch: row.source_epoch,
		targetEpoch: row.target_epoch,
		status: row.status as KeeperJobRecord["status"],
		attempt: row.attempt,
		payload: JSON.parse(row.payload_json) as Readonly<Record<string, unknown>>,
		...(row.result_json !== null
			? { result: JSON.parse(row.result_json) as Readonly<Record<string, unknown>> }
			: {}),
		nextAt: row.next_at,
	};
}

function rowToGeneration(row: GenerationRow): GenerationLedgerRecord {
	return {
		sandboxId: row.sandbox_id,
		generation: row.generation,
		epoch: row.epoch,
		bootKey: row.boot_key,
		certificate: JSON.parse(row.certificate_json) as Readonly<Record<string, unknown>>,
		...(row.restore_source !== null ? { restoreSource: row.restore_source } : {}),
		...(row.checkpoint_id !== null ? { checkpointId: row.checkpoint_id } : {}),
		turnoverState: row.turnover_state as GenerationLedgerRecord["turnoverState"],
		evidence: JSON.parse(row.evidence_json) as Readonly<Record<string, unknown>>,
		createdAt: row.created_at,
	};
}

export function makeSandboxKeeperService(
	storage: DurableStoragePort,
	sealedRegistry: SealedRegistryService,
): SandboxKeeperServiceApi {
	return {
		armSandbox(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO keeper_state (
							keeper_id, account_id, sandbox_id, host_id, provider, epoch, generation, state_json, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						params.keeperId,
						params.state.accountId,
						params.state.sandboxId,
						params.state.hostId,
						params.state.provider,
						params.state.epoch,
						params.state.generation,
						JSON.stringify(params.state),
						nowMs,
					);
					return params.state;
				});
			});
		},

		getState(keeperId) {
			return runTx(storage, () => {
				const row = queryOne<KeeperStateRow>(
					storage.sql,
					`SELECT * FROM keeper_state WHERE keeper_id = ?`,
					keeperId,
				);
				return row ? (JSON.parse(row.state_json) as KeeperMachineState) : undefined;
			});
		},

		applyOp(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const row = queryOne<KeeperStateRow>(
						storage.sql,
						`SELECT * FROM keeper_state WHERE keeper_id = ?`,
						params.keeperId,
					);
					if (!row) {
						throw hubError("not_found", 404, "Keeper state not found");
					}
					const current = JSON.parse(row.state_json) as KeeperMachineState;
					const result = applyKeeperOp(current, params.op);
					if (result._tag === "Applied") {
						execRun(
							storage.sql,
							`UPDATE keeper_state
							 SET epoch = ?, generation = ?, state_json = ?, updated_at = ?
							 WHERE keeper_id = ?`,
							result.state.epoch,
							result.state.generation,
							JSON.stringify(result.state),
							nowMs,
							params.keeperId,
						);
					}
					return result;
				});
			});
		},

		openProviderGrant(params) {
			return Effect.gen(function* () {
				const plaintext = yield* sealedRegistry.openKeeperGrant({
					recipientKey: params.recipientKey,
					accountId: params.accountId,
					keeperId: params.keeperId,
					provider: "fly",
					sealed: params.sealedGrant,
				});
				let parsed: FlyGrantPayload;
				try {
					parsed = JSON.parse(
						new TextDecoder("utf-8", { fatal: true }).decode(plaintext),
					) as FlyGrantPayload;
				} catch {
					return yield* Effect.fail(
						hubError("invalid_request", 400, "Malformed Fly provider grant"),
					);
				}
				if (
					parsed.provider !== "fly" ||
					!parsed.token ||
					!parsed.appName ||
					!parsed.ownerLabel ||
					!parsed.sandboxLabel
				) {
					return yield* Effect.fail(
						hubError("forbidden", 403, "Fly grant missing required labels or credentials"),
					);
				}
				return parsed;
			});
		},

		enqueueJob(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					const existing = queryOne<KeeperJobRow>(
						storage.sql,
						`SELECT * FROM keeper_jobs WHERE effect_key = ?`,
						params.effectKey,
					);
					if (existing) return rowToJob(existing);
					const jobId = `kjob_${base64UrlEncode(randomBytes(12))}`;
					execRun(
						storage.sql,
						`INSERT INTO keeper_jobs (
							job_id, keeper_id, kind, effect_key, source_epoch, target_epoch, status,
							attempt, payload_json, result_json, next_at, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, NULL, ?, ?, ?)`,
						jobId,
						params.keeperId,
						params.kind,
						params.effectKey,
						params.sourceEpoch,
						params.targetEpoch,
						JSON.stringify(params.payload ?? {}),
						nowMs,
						nowMs,
						nowMs,
					);
					const row = queryOne<KeeperJobRow>(
						storage.sql,
						`SELECT * FROM keeper_jobs WHERE job_id = ?`,
						jobId,
					);
					if (!row) throw hubError("storage_error", 500, "Missing enqueued keeper job");
					return rowToJob(row);
				});
			});
		},

		executeJob(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const job = yield* runTx(storage, () => {
					const row = queryOne<KeeperJobRow>(
						storage.sql,
						`SELECT * FROM keeper_jobs WHERE job_id = ?`,
						params.jobId,
					);
					if (!row) throw hubError("not_found", 404, "Keeper job not found");
					if (row.status === "completed") return rowToJob(row);
					execRun(
						storage.sql,
						`UPDATE keeper_jobs SET status = 'running', attempt = attempt + 1, updated_at = ? WHERE job_id = ?`,
						nowMs,
						params.jobId,
					);
					const running = queryOne<KeeperJobRow>(
						storage.sql,
						`SELECT * FROM keeper_jobs WHERE job_id = ?`,
						params.jobId,
					);
					if (!running) throw hubError("storage_error", 500, "Missing running keeper job");
					return rowToJob(running);
				});

				if (job.status === "completed") return job;

				const machineId =
					typeof job.payload.machineId === "string"
						? job.payload.machineId
						: (params.grant.machineId ?? "");

				const outcome = yield* ((): Effect.Effect<Readonly<Record<string, unknown>>, HubError> => {
					switch (job.kind) {
						case "inspect":
							return params.provider.inspect({ grant: params.grant, machineId });
						case "start":
							return params.provider.start({ grant: params.grant, machineId });
						case "guest_pause":
							return params.provider.pause({ grant: params.grant, machineId });
						case "resume":
							return params.provider.resume({ grant: params.grant, machineId });
						case "resize":
							return params.provider.resize({
								grant: params.grant,
								machineId,
								cpu: typeof job.payload.cpu === "number" ? job.payload.cpu : 2,
								memoryMb: typeof job.payload.memoryMb === "number" ? job.payload.memoryMb : 4096,
							});
						case "capture":
							return params.provider.capture({ grant: params.grant, machineId });
						case "restore":
							return params.provider.restore({
								grant: params.grant,
								...(typeof job.payload.checkpointId === "string"
									? { checkpointId: job.payload.checkpointId }
									: {}),
								...(typeof job.payload.volumeId === "string"
									? { volumeId: job.payload.volumeId }
									: params.grant.volumeId !== undefined
										? { volumeId: params.grant.volumeId }
										: {}),
							});
						case "destroy":
							return params.provider.destroy({ grant: params.grant, machineId });
						case "lost":
							return Effect.succeed({ declaredLost: true, sourceEpoch: job.sourceEpoch });
					}
				})().pipe(Effect.result);

				const finishedAt = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					// invariant(AD-19/AD-49): verify job identity still exists before committing provider outcome
					const current = queryOne<KeeperJobRow>(
						storage.sql,
						`SELECT * FROM keeper_jobs WHERE job_id = ?`,
						params.jobId,
					);
					if (!current) throw hubError("not_found", 404, "Keeper job vanished before commit");
					if (outcome._tag === "Success") {
						execRun(
							storage.sql,
							`UPDATE keeper_jobs SET status = 'completed', result_json = ?, updated_at = ? WHERE job_id = ?`,
							JSON.stringify(outcome.success),
							finishedAt,
							params.jobId,
						);
					} else {
						execRun(
							storage.sql,
							`UPDATE keeper_jobs
							 SET status = 'failed', result_json = ?, next_at = ?, updated_at = ?
							 WHERE job_id = ?`,
							JSON.stringify({ error: outcome.failure.code, message: outcome.failure.message }),
							finishedAt + 60_000,
							finishedAt,
							params.jobId,
						);
					}
					const updated = queryOne<KeeperJobRow>(
						storage.sql,
						`SELECT * FROM keeper_jobs WHERE job_id = ?`,
						params.jobId,
					);
					if (!updated) throw hubError("storage_error", 500, "Missing keeper job after commit");
					return rowToJob(updated);
				});
			});
		},

		recordGeneration(entry) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					execRun(
						storage.sql,
						`INSERT OR REPLACE INTO generation_ledger (
							sandbox_id, generation, epoch, boot_key, certificate_json,
							restore_source, checkpoint_id, turnover_state, evidence_json, created_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						entry.sandboxId,
						entry.generation,
						entry.epoch,
						entry.bootKey,
						JSON.stringify(entry.certificate),
						entry.restoreSource ?? null,
						entry.checkpointId ?? null,
						entry.turnoverState,
						JSON.stringify(entry.evidence),
						nowMs,
					);
					return { ...entry, createdAt: nowMs };
				});
			});
		},

		listGenerations(sandboxId) {
			return runTx(storage, () => {
				const rows = queryAll<GenerationRow>(
					storage.sql,
					`SELECT * FROM generation_ledger WHERE sandbox_id = ? ORDER BY generation ASC`,
					sandboxId,
				);
				return rows.map(rowToGeneration);
			});
		},
	};
}

export function handleKeeperHttpRequest(
	keeper: SandboxKeeperServiceApi,
	request: Request,
	options?: { readonly auth?: AuthServiceApi },
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const url = new URL(request.url);
		const keeperMatch =
			/^\/v1\/keeper\/([^/]+)\/([a-z]+)$/u.exec(url.pathname) ??
			/^\/v1\/accounts\/[^/]+\/keepers\/([^/]+)\/([a-z]+)$/u.exec(url.pathname);
		const rawKeeperId = keeperMatch?.[1];
		const action = keeperMatch?.[2];
		if (!rawKeeperId || !action) {
			return hubErrorResponse(hubError("not_found", 404, "Unknown keeper route"));
		}

		const accountHeader = request.headers.get("x-hudson-account");
		const proofHeader = request.headers.get("x-hudson-proof");
		if (!accountHeader || !proofHeader) {
			return hubErrorResponse(hubError("unauthorized", 401, "Missing trusted keeper headers"));
		}
		const proof = yield* Effect.try({
			try: () => JSON.parse(proofHeader) as VerifiedDpopProof,
			catch: () => hubError("invalid_dpop", 401, "Malformed trusted DPoP proof header"),
		});
		const authorityPreVerified = request.headers.get("x-hudson-authority-verified") === "1";
		if (options?.auth && !authorityPreVerified) {
			yield* options.auth.consumeDpopProof({ proof, requireNonce: false });
		}

		const keeperId = rawKeeperId.startsWith(`${accountHeader}:`)
			? rawKeeperId
			: `${accountHeader}:${rawKeeperId}`;

		if (action === "status") {
			const state = yield* keeper.getState(keeperId);
			if (!state) {
				return hubErrorResponse(hubError("not_found", 404, "Keeper state not found"));
			}
			if (state.accountId !== accountHeader) {
				return hubErrorResponse(hubError("forbidden", 403, "Keeper belongs to another account"));
			}
			return jsonNoStore({ keeperId, state }, 200);
		}

		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { Allow: "POST" } });
		}

		const body = (yield* Effect.tryPromise({
			try: () => request.json(),
			catch: () => hubError("invalid_request", 400, "Invalid keeper JSON body"),
		})) as { readonly state?: KeeperMachineState; readonly op?: KeeperOp };

		if (action === "arm") {
			if (!body.state) {
				return hubErrorResponse(hubError("invalid_request", 400, "Missing keeper state"));
			}
			if (body.state.accountId !== accountHeader) {
				return hubErrorResponse(
					hubError("forbidden", 403, "Keeper state account does not match caller"),
				);
			}
			const existing = yield* keeper.getState(keeperId);
			if (existing && existing.accountId !== accountHeader) {
				return hubErrorResponse(hubError("forbidden", 403, "Keeper belongs to another account"));
			}
			const armed = yield* keeper.armSandbox({ keeperId, state: body.state });
			return jsonNoStore({ keeperId, state: armed }, 200);
		}

		const existing = yield* keeper.getState(keeperId);
		if (!existing) {
			return hubErrorResponse(hubError("not_found", 404, "Keeper state not found"));
		}
		if (existing.accountId !== accountHeader) {
			return hubErrorResponse(hubError("forbidden", 403, "Keeper belongs to another account"));
		}
		if (!body.op) {
			return hubErrorResponse(hubError("invalid_request", 400, "Missing keeper op"));
		}
		const result = yield* keeper.applyOp({ keeperId, op: body.op });
		if (result._tag === "Rejected") {
			const status =
				result.code === "not_authorised" ? 403 : result.code === "stale_epoch" ? 409 : 400;
			return jsonNoStore(result, status);
		}
		return jsonNoStore(result, 200);
	}).pipe(Effect.catch((error) => Effect.succeed(hubErrorResponse(error))));
}
