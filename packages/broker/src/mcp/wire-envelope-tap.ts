import type { JSONRPCMessage, MessageExtraInfo, Transport } from "@modelcontextprotocol/client";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

type WireIncomingDecision =
	| { readonly _tag: "Pass"; readonly message: JSONRPCMessage }
	| { readonly _tag: "Replace"; readonly message: JSONRPCMessage }
	| { readonly _tag: "Drop" };

interface WireEnvelopeHooks {
	readonly onIncoming?: (
		message: JSONRPCMessage,
		extra?: MessageExtraInfo,
	) => WireIncomingDecision | undefined;
	readonly onOutgoing?: (message: JSONRPCMessage) => void;
}

interface TapEntry {
	readonly id: number;
	readonly hooks: WireEnvelopeHooks;
}

interface TransportTapState {
	readonly originalOnMessage: Transport["onmessage"];
	readonly originalSend: Transport["send"];
	readonly entries: TapEntry[];
}

const transportTaps = new WeakMap<Transport, TransportTapState>();
let nextTapId = 1;

function ensureTapState(transport: Transport): TransportTapState {
	const existing = transportTaps.get(transport);
	if (existing !== undefined) return existing;
	const state: TransportTapState = {
		originalOnMessage: transport.onmessage,
		originalSend: transport.send.bind(transport),
		entries: [],
	};
	transportTaps.set(transport, state);

	transport.send = async (message, options) => {
		for (const entry of state.entries) {
			entry.hooks.onOutgoing?.(message);
		}
		return state.originalSend(message, options);
	};

	transport.onmessage = (message, extra) => {
		let current: JSONRPCMessage = message;
		for (const entry of state.entries) {
			const decision = entry.hooks.onIncoming?.(current, extra);
			if (decision === undefined) continue;
			if (decision._tag === "Drop") return;
			current = decision.message;
		}
		state.originalOnMessage?.(current, extra);
	};

	return state;
}

export function attachWireEnvelopeTap(transport: Transport, hooks: WireEnvelopeHooks): () => void {
	const state = ensureTapState(transport);
	const id = nextTapId++;
	state.entries.push({ id, hooks });
	let detached = false;
	return () => {
		if (detached) return;
		detached = true;
		const idx = state.entries.findIndex((entry) => entry.id === id);
		if (idx >= 0) state.entries.splice(idx, 1);
		if (state.entries.length === 0 && transportTaps.get(transport) === state) {
			transport.onmessage = state.originalOnMessage;
			transport.send = state.originalSend;
			transportTaps.delete(transport);
		}
	};
}

export function acquireWireEnvelopeTap(
	transport: Transport,
	hooks: WireEnvelopeHooks,
): Effect.Effect<void, never, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.sync(() => attachWireEnvelopeTap(transport, hooks)),
		(detach) => Effect.sync(detach),
	).pipe(Effect.asVoid);
}
