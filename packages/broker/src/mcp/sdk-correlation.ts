import { AsyncLocalStorage } from "node:async_hooks";
import type { Transport } from "@modelcontextprotocol/client";
import { attachWireEnvelopeTap } from "./wire-envelope-tap.ts";

const pageCursors = new AsyncLocalStorage<Set<string>>();

export const readMcpPages = <T>(read: () => Promise<T>) => pageCursors.run(new Set(), read);

export function correlateRequests(
	transport: Transport,
	pendingCalls: string[],
	callIds: Map<string, string>,
): () => void {
	const cursors = new Map<string, Set<string>>();
	return attachWireEnvelopeTap(transport, {
		onOutgoing: (message) => {
			if ("method" in message && "id" in message) {
				const id = String(message.id);
				if (message.method === "tools/call") {
					const callId = pendingCalls.shift();
					if (callId !== undefined) callIds.set(id, callId);
				} else if (message.method.endsWith("/list") && typeof message.params?.cursor === "string") {
					const seen = pageCursors.getStore() ?? new Set<string>();
					seen.add(message.params.cursor);
					cursors.set(id, seen);
				}
			}
			if ("method" in message && message.method === "notifications/cancelled") {
				cursors.delete(String(message.params?.requestId));
			}
		},
		onIncoming: (message) => {
			if ("id" in message) {
				const id = String(message.id);
				const seen = cursors.get(id);
				cursors.delete(id);
				if (
					seen &&
					"result" in message &&
					typeof message.result.nextCursor === "string" &&
					seen.has(message.result.nextCursor)
				) {
					return {
						_tag: "Replace",
						message: {
							jsonrpc: "2.0",
							id: message.id,
							error: { code: -32603, message: "The MCP server repeated its pagination cursor." },
						},
					};
				}
			}
			return undefined;
		},
	});
}
