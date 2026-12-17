import { basename, resolve } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import type { PlacementState } from "@hudson/store/errors";
import type { JournalOp, ThreadJournalService } from "@hudson/store/journal";
import type { RunnerLockIdentity } from "@hudson/store/lock";
import type { ThreadLifecycle, ThreadTitleSource } from "@hudson/store/schema-v1";
import * as Effect from "effect/Effect";
import { type MaintSpawnRecord, SHA256_HEX_RE } from "./types.ts";

export function matchesThreadDirectory(directory: string, thread: string, epoch: number) {
	return (
		basename(directory) === thread ||
		(basename(directory) === `e${epoch}` && basename(resolve(directory, "..")) === thread)
	);
}

export async function readStdinText(
	stdin: ReadableStream<Uint8Array> | Uint8Array | string,
): Promise<string> {
	if (typeof stdin === "string") {
		return stdin;
	}
	if (stdin instanceof Uint8Array) {
		return new TextDecoder().decode(stdin);
	}
	return new Response(stdin).text();
}

export function parseRestoredTimestamp(raw: string): number | undefined {
	if (/^\d+$/u.test(raw)) {
		const parsed = Number(raw);
		return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
	}
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
}

export function buildRunnerIdentity(record: MaintSpawnRecord, version: string): RunnerLockIdentity {
	return {
		hostId: record.hostId,
		runnerInstanceId: record.runnerInstanceId,
		runnerVersion: version,
	};
}

export function mapMaintErrorExitCode(error: unknown): number {
	if (error !== null && typeof error === "object") {
		const tagged = error as {
			readonly _tag?: string;
			readonly code?: string;
			readonly name?: string;
		};
		if (tagged._tag === "ThreadLockedError" || tagged._tag === "LockHeldError") {
			return processExitCodes.threadLocked;
		}
		if (
			tagged._tag === "FenceSupersededError" ||
			tagged._tag === "ThreadIncompatibleError" ||
			tagged.code === "epoch_regression" ||
			tagged.code === "incompatible"
		) {
			return processExitCodes.incompatible;
		}
		if (tagged.code === "usage") {
			return processExitCodes.usage;
		}
	}
	return processExitCodes.storageFailure;
}

export function resolveMaintStreamKey(threadId: string, streamKeyHex?: string): Uint8Array {
	const hex =
		streamKeyHex !== undefined && SHA256_HEX_RE.test(streamKeyHex)
			? streamKeyHex
			: sha256Hex(`hudson/maint/snapshot-stream-key/v1:${threadId}`);
	const bytes = new Uint8Array(32);
	for (let i = 0; i < 32; i += 1) {
		bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

export function makeTaggedMaintError(
	code: "usage" | "epoch_regression" | "incompatible" | "storage",
	message: string,
): Error & { readonly code: string } {
	const err = new Error(message) as Error & { code: string };
	err.code = code;
	return err;
}

export function normalizePlacementState(raw: string): PlacementState {
	switch (raw) {
		case "here":
		case "active":
			return "active";
		case "quiescing":
			return "quiescing";
		case "migrating_out":
		case "migrating":
			return "migrating";
		case "released":
		case "moved":
			return "released";
		case "forked":
			return "forked";
		default:
			return "active";
	}
}

export function normalizeLifecycle(raw: string): ThreadLifecycle {
	switch (raw) {
		case "live":
		case "active":
			return "active";
		case "parked":
			return "parked";
		case "archived":
			return "archived";
		case "erasing":
			return "erasing";
		case "deleted":
		case "erased":
			return "erased";
		default:
			return "active";
	}
}

export function normalizeTitleSource(raw: string | null): ThreadTitleSource | null {
	if (raw === null) return null;
	switch (raw) {
		case "user":
		case "owner":
			return "owner";
		case "generated":
		case "auto":
			return "auto";
		case "project":
			return "project";
		default:
			return "auto";
	}
}

export function commitOrFail(journal: ThreadJournalService, ops: readonly JournalOp[]) {
	return journal
		.commitBatch(ops, () => undefined)
		.pipe(
			Effect.flatMap((result) =>
				result._tag === "PartialPrefix"
					? Effect.fail(makeTaggedMaintError("storage", result.reason.message))
					: Effect.void,
			),
		);
}

export function wakeOf(deadline: number | null) {
	return deadline === null ? { active: false as const } : { active: true as const, at: deadline };
}
