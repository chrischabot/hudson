import { randomBytes } from "@hudson/protocol/crypto";
import { encodeUlidAt } from "@hudson/shared/identity";
import { HostCallError, type HostStoreError } from "./errors.ts";

export const utf8Encoder = new TextEncoder();

export function generateDaemonUlid(nowMs: number): string {
	return encodeUlidAt(nowMs, randomBytes(16));
}

export function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

export function mapStoreErr(err: HostStoreError | HostCallError): HostCallError {
	if (err._tag === "HostCallError") return err;
	let cur: unknown = err.cause;
	for (let depth = 0; depth < 6 && cur !== undefined && cur !== null; depth++) {
		if (cur instanceof HostCallError) return cur;
		cur =
			typeof cur === "object" && "cause" in cur
				? (cur as { readonly cause?: unknown }).cause
				: undefined;
	}
	return new HostCallError({ code: "unavailable", message: err.message });
}

export function composeHandlers<H>(
	tables: readonly Readonly<Record<string, H>>[],
): ReadonlyMap<string, H> {
	const handlers = new Map<string, H>();
	for (const table of tables)
		for (const [method, handler] of Object.entries(table)) {
			if (handlers.has(method)) throw new Error(`Two handlers registered for ${method}`);
			handlers.set(method, handler);
		}
	return handlers;
}
