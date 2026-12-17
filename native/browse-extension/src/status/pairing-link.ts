// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/status/pairing-link.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import { relayPortHint } from "../agent-relay/protocol";

export type PairingLink = { readonly code: string; readonly port?: number };

export function pairingLink(hash: string): PairingLink | undefined {
	const fragment = new URLSearchParams(hash.replace(/^#/, ""));
	const code = fragment.get("code");
	if (code === null || !/^[0-9A-Za-z-]{8,9}$/.test(code)) return undefined;
	const port = relayPortHint(Number(fragment.get("port")));
	return { code, ...(port !== undefined ? { port } : {}) };
}
