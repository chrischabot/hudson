import { readFileSync } from "node:fs";
import { randomBytes } from "@hudson/protocol/crypto";
import { encodeUlidAt } from "@hudson/shared/identity";
import type { GuestParentPin, SignedContainerEnrollment } from "./environments.ts";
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

function parseGuestParentPin(raw: unknown): GuestParentPin | undefined {
	const rec = asRecord(raw);
	if (
		typeof rec.parentHostId !== "string" ||
		typeof rec.parentKeyPem !== "string" ||
		typeof rec.containerHostId !== "string"
	)
		return undefined;
	return {
		parentHostId: rec.parentHostId,
		parentKeyPem: rec.parentKeyPem,
		containerHostId: rec.containerHostId,
		...(typeof rec.parentNoiseKey === "string" ? { parentNoiseKey: rec.parentNoiseKey } : {}),
	};
}

export function readGuestParentPin(path: string): GuestParentPin {
	const parsed = parseGuestParentPin(JSON.parse(readFileSync(path, "utf8")));
	if (!parsed) throw new Error("malformed");
	return parsed;
}

export function parseSignedContainerEnrollment(
	raw: unknown,
): SignedContainerEnrollment | undefined {
	const g = asRecord(raw);
	if (
		g.v !== 2 ||
		typeof g.accountId !== "string" ||
		typeof g.parentHostId !== "string" ||
		typeof g.containerHostId !== "string" ||
		typeof g.guestPrincipal !== "string" ||
		typeof g.epoch !== "number" ||
		typeof g.issuedAtMs !== "number" ||
		typeof g.expiresAtMs !== "number" ||
		typeof g.signatureB64Url !== "string"
	)
		return undefined;
	return {
		v: 2,
		accountId: g.accountId,
		parentHostId: g.parentHostId,
		containerHostId: g.containerHostId,
		guestPrincipal: g.guestPrincipal,
		epoch: g.epoch,
		issuedAtMs: g.issuedAtMs,
		expiresAtMs: g.expiresAtMs,
		signatureB64Url: g.signatureB64Url,
	};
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
