import { constantTimeEqual, hexDecode, hmacSha256 } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import type {
	BindingRecord,
	CarrierPacket,
	ChannelAdapterService,
	RenderedCardBlock,
} from "../algebra.ts";
import { CarrierFailure } from "../algebra.ts";
import { type ChannelPlatform, channelProfile } from "../profiles.ts";

export const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const EMPTY_OWNER_ALLOW_LIST: ReadonlySet<string> = new Set();
export const bindingOwnerAllowLists = new WeakMap<BindingRecord, () => ReadonlySet<string>>();
export const adapterOwnerAllowListBinders = new WeakMap<
	ChannelAdapterService,
	(resolve: () => ReadonlySet<string>) => void
>();

export function attachDerivedOwnerAllowList(
	binding: BindingRecord,
	resolve: () => ReadonlySet<string>,
): void {
	bindingOwnerAllowLists.set(binding, resolve);
}

export function bindDerivedOwnerAllowList(
	adapter: ChannelAdapterService,
	resolve: () => ReadonlySet<string>,
): void {
	adapterOwnerAllowListBinders.get(adapter)?.(resolve);
}

export function parseOwnerAllowListCredential(
	raw: string | undefined,
): ReadonlySet<string> | undefined {
	if (!raw) return undefined;
	const entries = raw
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	return entries.length > 0 ? new Set(entries) : undefined;
}

export function assertTransportMatchesRuntime(
	binding: BindingRecord,
	packet: CarrierPacket,
): Effect.Effect<void, CarrierFailure> {
	// invariant(AD-32): packet transport must match binding.runtime so callers cannot spoof polling/socket on a webhook binding
	if (binding.runtime === "gateway") {
		if (packet.transport !== "webhook") {
			return Effect.fail(
				new CarrierFailure({
					code: "invalid_signature",
					message: `Gateway binding ${binding.bindingId} requires webhook transport, got ${packet.transport}`,
					platform: binding.platform,
					statusCode: 403,
				}),
			);
		}
		return Effect.void;
	}
	if (binding.runtime === "listener") {
		const ok =
			packet.transport === "listener" ||
			(binding.platform === "slack" && packet.transport === "socket");
		if (!ok) {
			return Effect.fail(
				new CarrierFailure({
					code: "invalid_signature",
					message: `Listener binding ${binding.bindingId} rejected transport ${packet.transport}`,
					platform: binding.platform,
					statusCode: 403,
				}),
			);
		}
		return Effect.void;
	}
	const localAllowed =
		binding.platform === "telegram"
			? packet.transport === "polling" || packet.transport === "webhook"
			: binding.platform === "slack" || binding.platform === "discord"
				? packet.transport === "socket" || packet.transport === "listener"
				: binding.platform === "imessage"
					? packet.transport === "listener"
					: packet.transport === "webhook" || packet.transport === "listener";
	if (!localAllowed) {
		return Effect.fail(
			new CarrierFailure({
				code: "invalid_signature",
				message: `Local binding ${binding.bindingId} rejected transport ${packet.transport}`,
				platform: binding.platform,
				statusCode: 403,
			}),
		);
	}
	return Effect.void;
}

export function headerValue(
	headers: Readonly<Record<string, string>>,
	name: string,
): string | undefined {
	const target = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === target) return v;
	}
	return undefined;
}

export function decodeUtf8Body(
	platform: ChannelPlatform,
	body: Uint8Array<ArrayBuffer>,
): Effect.Effect<string, CarrierFailure> {
	return Effect.try({
		try: () => utf8Decoder.decode(body),
		catch: () =>
			new CarrierFailure({
				code: "invalid_packet",
				message: "Packet body is not valid UTF-8",
				platform,
				statusCode: 400,
			}),
	});
}

export function parseJsonBody(
	platform: ChannelPlatform,
	text: string,
): Effect.Effect<Record<string, unknown>, CarrierFailure> {
	return Effect.try({
		try: () => {
			const parsed: unknown = JSON.parse(text);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error("Expected JSON object");
			}
			return parsed as Record<string, unknown>;
		},
		catch: () =>
			new CarrierFailure({
				code: "invalid_packet",
				message: "Packet body is not a valid JSON object",
				platform,
				statusCode: 400,
			}),
	});
}

export function asObj(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function asStr(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export function asNum(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asArr(value: unknown): readonly unknown[] {
	return Array.isArray(value) ? value : [];
}

export function verifyHmacHex(secret: string, body: Uint8Array, signatureHex: string): boolean {
	if (!secret || !/^[0-9a-f]{64}$/iu.test(signatureHex)) return false;
	const mac = hmacSha256(utf8Encoder.encode(secret), body);
	return constantTimeEqual(mac, hexDecode(signatureHex));
}

export function checkBindingGenerationForHttp(
	binding: BindingRecord,
	opBindingId: string,
	opGeneration: number,
): Effect.Effect<void, CarrierFailure> {
	if (opBindingId !== binding.bindingId || opGeneration !== binding.generation) {
		return Effect.fail(
			new CarrierFailure({
				code: "generation_stale",
				message: `Adapter bound to ${binding.bindingId}@${binding.generation}, got ${opBindingId}@${opGeneration}`,
				platform: binding.platform,
			}),
		);
	}
	return Effect.void;
}

export function validateCardButtonsForPlatform(
	platform: ChannelPlatform,
	copies: readonly RenderedCardBlock[],
): Effect.Effect<void, CarrierFailure> {
	const profile = channelProfile(platform);
	for (const copy of copies) {
		if (copy.buttons.length > profile.buttons && profile.buttons > 0) {
			return Effect.fail(
				new CarrierFailure({
					code: "rejected",
					message: `Card exceeds ${platform} button limit of ${profile.buttons}`,
					platform,
				}),
			);
		}
		for (const button of copy.buttons) {
			if (profile.callbackBytes > 0) {
				const bytes = utf8Encoder.encode(button.value).byteLength;
				if (bytes > profile.callbackBytes) {
					return Effect.fail(
						new CarrierFailure({
							code: "rejected",
							message: `Button callback data (${bytes}B) exceeds ${platform} limit (${profile.callbackBytes}B)`,
							platform,
						}),
					);
				}
			}
		}
	}
	return Effect.void;
}
