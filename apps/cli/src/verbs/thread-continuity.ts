import { resolveHostLayout } from "@hudson/host/layout";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { usageText } from "../usage.ts";
import { OwnerRefusal, ownerCall } from "./audit.ts";
import {
	type CliIo,
	emitOutput,
	hasFlag,
	readFlagValue,
	writeErrLine,
	writeOutLine,
} from "./support.ts";

export const THREAD_MOVE_VALUE_FLAGS = [
	"--to",
	"--bridge",
	"--exclude",
	"--migration",
	"--timeout",
] as const;
export const THREAD_MOVE_BOOL_FLAGS = ["--cancel", "--detach"] as const;

type Call = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
interface MoveRow {
	readonly phase: string;
	readonly last_error: string | null;
}

const repeated = (args: readonly string[], flag: string) =>
	args.flatMap((arg, i) =>
		arg === flag && args[i + 1] !== undefined
			? [args[i + 1] as string]
			: arg.startsWith(`${flag}=`)
				? [arg.slice(flag.length + 1)]
				: [],
	);

const bridgeCall = (call: Call, threadId: string, peerHostId: string, params: object) =>
	call("thread.move.bridge", { threadId, peerHostId, ...params });

async function openMoveBridge(source: Call, target: Call, threadId: string, toHostId: string) {
	const from = await bridgeCall(source, threadId, toHostId, { op: "identity" });
	const sourceHostId = String(from.hostId);
	const to = await bridgeCall(target, threadId, sourceHostId, { op: "identity" });
	if (to.hostId !== toHostId)
		throw new OwnerRefusal(
			"invalid",
			`The bridged daemon is ${String(to.hostId)}, not the destination ${toHostId}.`,
		);
	const open = async (
		call: Call,
		peer: string,
		identity: Record<string, unknown>,
		network?: unknown,
	) => {
		const { bridgeId } = await bridgeCall(call, threadId, peer, {
			op: "open",
			peerSigningKey: identity.signingKey,
			peerRoute: identity.route,
			...(network ? { network } : {}),
		});
		if (typeof bridgeId !== "string")
			throw new OwnerRefusal("unavailable", "The host did not identify its move bridge.");
		return (op: "next" | "close") => bridgeCall(call, threadId, peer, { op, bridgeId });
	};
	const outgoing = await open(source, toHostId, to);
	const incoming = await open(target, sourceHostId, from, from.network).catch(async (error) => {
		await outgoing("close").catch(() => undefined);
		throw error;
	});
	let running = true;
	let relayed = 0;
	const forwarding = new Set<Promise<void>>();
	const pump = async (
		here: Call,
		there: Call,
		hereId: string,
		peerId: string,
		poll: Awaited<ReturnType<typeof open>>,
	) => {
		while (running) {
			const next = await poll("next").catch(() => undefined);
			const packet = next?.packet as { readonly message?: { readonly nonce?: unknown } } | null;
			if (!packet) {
				if (!next) await Bun.sleep(250);
				continue;
			}
			const nonce = packet.message?.nonce;
			const delivered: Promise<void> = bridgeCall(there, threadId, hereId, { op: "apply", packet })
				.then(async (applied) => {
					relayed++;
					await bridgeCall(here, threadId, peerId, {
						op: "reply",
						packet: { ...(applied.packet as object), nonce },
					});
				})
				.catch(() => undefined)
				.finally(() => forwarding.delete(delivered));
			forwarding.add(delivered);
		}
	};
	const pumps = Promise.all([
		pump(source, target, sourceHostId, toHostId, outgoing),
		pump(target, source, toHostId, sourceHostId, incoming),
	]);
	return {
		relayed: () => relayed,
		stop: async () => {
			running = false;
			const closed = await Promise.allSettled([outgoing("close"), incoming("close")]);
			await pumps;
			await Promise.all(forwarding);
			for (const result of closed) if (result.status === "rejected") throw result.reason;
		},
	};
}

export async function moveThread(
	call: Call,
	threadId: string,
	args: readonly string[],
	io: CliIo,
	json: boolean,
): Promise<number> {
	const migration = readFlagValue(args, "--migration");
	if (hasFlag(args, "--cancel")) {
		const cancelled = await call("thread.move.cancel", {
			threadId,
			...(migration ? { migrationId: migration } : {}),
		});
		emitOutput(
			io,
			json,
			{ threadId, ...cancelled },
			`Cancelled move ${String(cancelled.migrationId)}; ${threadId} stays on this host.`,
		);
		return processExitCodes.clean;
	}
	const toHostId = readFlagValue(args, "--to");
	const timeoutSeconds = Number(readFlagValue(args, "--timeout") ?? 600);
	if (!toHostId || !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1) {
		writeErrLine(io, usageText("thread move"));
		return processExitCodes.usage;
	}
	const bridgeHome = readFlagValue(args, "--bridge");
	if (bridgeHome && hasFlag(args, "--detach")) {
		writeErrLine(io, "A bridged move needs this command to relay it; drop --detach.");
		return processExitCodes.usage;
	}
	const bridge = bridgeHome
		? await openMoveBridge(
				call,
				(method, params) => ownerCall(resolveHostLayout(bridgeHome), method, params),
				threadId,
				toHostId,
			)
		: undefined;
	try {
		return await followMove(
			call,
			threadId,
			toHostId,
			args,
			io,
			json,
			timeoutSeconds,
			migration,
			() => (bridge ? { relayedExchanges: bridge.relayed() } : {}),
		);
	} finally {
		await bridge?.stop();
	}
}

async function followMove(
	call: Call,
	threadId: string,
	toHostId: string,
	args: readonly string[],
	io: CliIo,
	json: boolean,
	timeoutSeconds: number,
	migration: string | undefined,
	relay: () => Record<string, unknown>,
): Promise<number> {
	const migrationId = migration ?? Bun.randomUUIDv7();
	const excluded = repeated(args, "--exclude");
	const begun = await call("thread.move", {
		threadId,
		toHostId,
		migrationId,
		...(excluded.length ? { excludedSecretPaths: excluded } : {}),
	});
	if (hasFlag(args, "--detach")) {
		emitOutput(
			io,
			json,
			{ threadId, toHostId, ...begun },
			`Moving ${threadId} to ${toHostId} (migration ${migrationId}, ${String(begun.phase)}).`,
		);
		return processExitCodes.clean;
	}
	const deadline = Date.now() + timeoutSeconds * 1000;
	let shown = "";
	for (;;) {
		const status = await call("move.status", { migrationId });
		const row = (status.migrations as readonly MoveRow[] | undefined)?.[0];
		const line = row ? `${row.phase}${row.last_error ? ` (retrying: ${row.last_error})` : ""}` : "";
		if (!json && line && line !== shown) writeOutLine(io, `${threadId}: ${line}`);
		shown = line;
		if (row?.phase === "complete" || row?.phase === "cancelled") {
			emitOutput(
				io,
				json,
				{ threadId, toHostId, migrationId, phase: row.phase, ...relay() },
				row.phase === "complete"
					? `Moved ${threadId} to ${toHostId}.`
					: `Move ${migrationId} was cancelled; ${threadId} stays on this host.`,
			);
			return row.phase === "complete" ? processExitCodes.clean : processExitCodes.failed;
		}
		if (Date.now() >= deadline) {
			emitOutput(
				io,
				json,
				{ threadId, toHostId, migrationId, phase: row?.phase ?? null, error: row?.last_error },
				`Move ${migrationId} is still ${row?.phase ?? "pending"}; the daemon keeps retrying. Cancel with: hudson thread move ${threadId} --cancel --migration ${migrationId}`,
			);
			return processExitCodes.temporaryFailure;
		}
		await Bun.sleep(250);
	}
}

export async function recoverThread(
	call: Call,
	threadId: string,
	io: CliIo,
	json: boolean,
): Promise<number> {
	const restored = await call("thread.recover", { threadId });
	emitOutput(
		io,
		json,
		restored,
		`Restored ${threadId} from ${String(restored.source)}; its held messages are released.`,
	);
	return processExitCodes.clean;
}
