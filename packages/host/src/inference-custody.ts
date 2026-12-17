import { encodeUlidAt } from "@hudson/channels/profiles";
import type { ProtectedSessionStoreService } from "@hudson/inference/credstore";
import {
	type CustodyControllerService,
	makeCustodyController,
	makeDurableSandboxGenerationPort,
	type RefreshCoordinatorService,
	type SandboxGenerationAuthority,
	type SandboxGenerationPort,
} from "@hudson/inference/custody";
import { CredentialError } from "@hudson/inference/types";
import { type HostId, SandboxId } from "@hudson/protocol/ids";
import type { SqlExecutor } from "@hudson/shared/sql";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const CUSTODY_FENCE_DDL = `CREATE TABLE IF NOT EXISTS inference_custody_fence (
	host_id TEXT PRIMARY KEY,
	sandbox_id TEXT NOT NULL,
	epoch INTEGER NOT NULL CHECK (epoch >= 1),
	predecessor_epoch INTEGER CHECK (predecessor_epoch IS NULL OR predecessor_epoch < epoch),
	updated_at_ms INTEGER NOT NULL
)`;

interface FenceRow {
	readonly sandbox_id: string;
	readonly epoch: number;
	readonly predecessor_epoch: number | null;
}

type Attestation =
	| { readonly kind: "committed" | "gone"; readonly successorEpoch: number }
	| undefined;

interface CustodyStatus {
	readonly sandboxId: string;
	readonly epoch: number;
	readonly role: "active" | "successor";
	readonly state: "serving" | "frozen" | "retired";
	readonly awaitingFirstRotation: boolean;
	readonly readyUntilMs: number | null;
	readonly sessions: number;
}

const storageFailure = (error: { readonly message: string }) =>
	new CredentialError({
		code: "storage_failed",
		message: `Custody fence store failed: ${error.message}`,
	});

const refused = (detail: string, message: string) =>
	new CredentialError({ code: "frozen", detail, message });

export function makeHostCustody(input: {
	readonly db: SqlExecutor;
	readonly hostId: HostId;
	readonly sessionStore: ProtectedSessionStoreService;
	readonly refresher: RefreshCoordinatorService;
}) {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const readFence = () =>
			input.db
				.transaction((tx) =>
					tx.get<FenceRow>(
						"SELECT sandbox_id, epoch, predecessor_epoch FROM inference_custody_fence WHERE host_id = ?",
						input.hostId,
					),
				)
				.pipe(Effect.mapError(storageFailure));

		const initial = yield* input.db
			.transaction((tx) =>
				Effect.gen(function* () {
					yield* tx.run(CUSTODY_FENCE_DDL);
					const existing = yield* tx.get<FenceRow>(
						"SELECT sandbox_id, epoch, predecessor_epoch FROM inference_custody_fence WHERE host_id = ?",
						input.hostId,
					);
					if (Option.isSome(existing)) return existing.value;
					const nowMs = clock.currentTimeMillisUnsafe();
					const row: FenceRow = {
						sandbox_id: `sbx_${encodeUlidAt(nowMs)}`,
						epoch: 1,
						predecessor_epoch: null,
					};
					yield* tx.run(
						"INSERT INTO inference_custody_fence(host_id, sandbox_id, epoch, predecessor_epoch, updated_at_ms) VALUES(?, ?, ?, NULL, ?)",
						input.hostId,
						row.sandbox_id,
						row.epoch,
						nowMs,
					);
					return row;
				}),
			)
			.pipe(Effect.mapError(storageFailure));
		const sandboxId = Schema.decodeUnknownSync(SandboxId)(initial.sandbox_id);

		let attestation: Attestation;
		const attested = (kind: "committed" | "gone", epoch: number) =>
			Effect.sync(
				() =>
					attestation !== undefined &&
					attestation.kind === kind &&
					attestation.successorEpoch > epoch,
			);

		const authorityFor = (epoch: number): SandboxGenerationAuthority => ({
			claim: () =>
				readFence().pipe(
					Effect.map((row) =>
						Option.isSome(row) && row.value.epoch === epoch && row.value.predecessor_epoch !== null
							? ("successor" as const)
							: ("active" as const),
					),
				),
			commitTurnover: () =>
				input.db
					.transaction((tx) =>
						tx.run(
							"UPDATE inference_custody_fence SET predecessor_epoch = NULL, updated_at_ms = ? WHERE host_id = ? AND epoch = ?",
							clock.currentTimeMillisUnsafe(),
							input.hostId,
							epoch,
						),
					)
					.pipe(Effect.mapError(storageFailure)),
			confirmSuccessorCommitted: () => attested("committed", epoch),
			confirmSuccessorGone: () => attested("gone", epoch),
		});

		const open = (epoch: number) =>
			Effect.gen(function* () {
				const port: SandboxGenerationPort = yield* makeDurableSandboxGenerationPort({
					db: input.db,
					fence: { hostId: input.hostId, sandboxId, epoch },
					authority: authorityFor(epoch),
				});
				const controller = yield* makeCustodyController({
					port,
					sessionStore: input.sessionStore,
					refresher: input.refresher,
				});
				return { port, controller };
			});

		let generation = yield* open(initial.epoch);
		const transitions = Semaphore.makeUnsafe(1);

		const custody: CustodyControllerService = {
			state: () => Effect.suspend(() => generation.controller.state()),
			assertEpoch: () => Effect.suspend(() => generation.controller.assertEpoch()),
			assertActive: () => Effect.suspend(() => generation.controller.assertActive()),
			observeRotation: (ref, rotation) =>
				Effect.suspend(() => generation.controller.observeRotation(ref, rotation)),
			freeze: () => Effect.suspend(() => generation.controller.freeze()),
			retire: () => Effect.suspend(() => generation.controller.retire()),
			unfreeze: () => Effect.suspend(() => generation.controller.unfreeze()),
		};

		const refresher: RefreshCoordinatorService = {
			refresh: (ref, options) =>
				custody.assertActive().pipe(
					Effect.andThen(input.refresher.refresh(ref, options)),
					Effect.tap((record) => custody.observeRotation(ref, record.generation)),
				),
			recoverPending: (ref) =>
				custody.assertActive().pipe(
					Effect.andThen(input.refresher.recoverPending(ref)),
					Effect.tap((record) =>
						record === null ? Effect.void : custody.observeRotation(ref, record.generation),
					),
				),
			drain: () => input.refresher.drain(),
			backoffUntilMs: (ref) => input.refresher.backoffUntilMs(ref),
		};

		const status = (): Effect.Effect<CustodyStatus> =>
			Effect.gen(function* () {
				const snapshot = yield* custody.state();
				const superseded = (yield* Effect.result(custody.assertEpoch()))._tag === "Failure";
				return {
					sandboxId,
					epoch: snapshot.fence.epoch,
					role: snapshot.role,
					state: superseded ? "retired" : snapshot.frozen ? "frozen" : "serving",
					awaitingFirstRotation: snapshot.needsFirstRefresh,
					readyUntilMs: snapshot.readyUntilMs,
					sessions: Object.keys(snapshot.capturedGenerations).length,
				};
			});

		const underAttestation = <A>(
			kind: "committed" | "gone",
			successorEpoch: number,
			run: Effect.Effect<A, CredentialError>,
		) =>
			Effect.gen(function* () {
				const epoch = generation.port.fence.epoch;
				if (!Number.isSafeInteger(successorEpoch) || successorEpoch <= epoch)
					return yield* refused(
						"successor_epoch_invalid",
						`A successor of custody generation ${epoch} must carry a later epoch, not ${String(successorEpoch)}`,
					);
				attestation = { kind, successorEpoch };
				return yield* run.pipe(
					Effect.ensuring(
						Effect.sync(() => {
							attestation = undefined;
						}),
					),
				);
			});

		const adopt = (epoch: number) =>
			Effect.gen(function* () {
				const current = generation;
				const snapshot = yield* current.controller.state();
				if (!Number.isSafeInteger(epoch) || epoch <= current.port.fence.epoch)
					return yield* refused(
						"successor_epoch_invalid",
						`Custody generation ${current.port.fence.epoch} can only be adopted at a later epoch, not ${String(epoch)}`,
					);
				yield* current.controller.assertEpoch();
				if (snapshot.role !== "active" || !(yield* current.port.turnoverInProgress()))
					return yield* refused(
						"adopt_requires_frozen_copy",
						"Only a copy of a custodian frozen for turnover can be adopted as its successor",
					);
				yield* input.db
					.transaction((tx) =>
						tx.run(
							"UPDATE inference_custody_fence SET epoch = ?, predecessor_epoch = ?, updated_at_ms = ? WHERE host_id = ? AND epoch = ?",
							epoch,
							current.port.fence.epoch,
							clock.currentTimeMillisUnsafe(),
							input.hostId,
							current.port.fence.epoch,
						),
					)
					.pipe(Effect.mapError(storageFailure));
				generation = yield* open(epoch);
				const refs = yield* input.sessionStore.list().pipe(Effect.mapError(storageFailure));
				for (const ref of refs) {
					const row = yield* input.sessionStore.read(ref).pipe(Effect.mapError(storageFailure));
					if (row?.state !== "ok") continue;
					yield* refresher.refresh(ref, { expectedGeneration: row.generation, force: true });
				}
			});

		const serialized = <A>(run: Effect.Effect<A, CredentialError>) =>
			transitions.withPermit(run).pipe(Effect.andThen(status()));

		return {
			custody,
			refresher,
			status,
			freeze: () => serialized(custody.freeze()),
			unfreeze: (successorEpoch: number) =>
				serialized(underAttestation("gone", successorEpoch, custody.unfreeze())),
			retire: (successorEpoch: number) =>
				serialized(underAttestation("committed", successorEpoch, custody.retire())),
			adopt: (epoch: number) => serialized(adopt(epoch)),
		};
	});
}
