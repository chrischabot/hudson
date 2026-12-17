import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

type JsonPrimitive = null | boolean | number | string;
export type JsonObject = { readonly [key: string]: JsonValue };
type JsonArray = readonly JsonValue[];
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;

export type CanonicalJsonErrorCode =
	| "unsupported_value"
	| "non_finite_number"
	| "lone_surrogate"
	| "circular_reference"
	| "non_plain_object"
	| "accessor_or_hole"
	| "custom_to_json"
	| "invalid_domain";

export class CanonicalJsonError extends Data.TaggedError("CanonicalJsonError")<{
	readonly code: CanonicalJsonErrorCode;
	readonly message: string;
}> {}

const textEncoder = new TextEncoder();

function compareUtf16(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function assertValidObject(node: object, parents: Set<object>): boolean {
	if (parents.has(node)) {
		throw new CanonicalJsonError({
			code: "circular_reference",
			message: "Circular reference in canonical JSON input",
		});
	}
	const isArray = Array.isArray(node);
	const proto: unknown = Object.getPrototypeOf(node);
	if (
		(!isArray && proto !== null && proto !== Object.prototype) ||
		(isArray && proto !== Array.prototype)
	) {
		throw new CanonicalJsonError({
			code: "non_plain_object",
			message: "Canonical JSON requires plain objects and arrays",
		});
	}
	if (Object.hasOwn(node, "toJSON")) {
		const desc = Object.getOwnPropertyDescriptor(node, "toJSON");
		if (!desc || !("value" in desc) || typeof desc.value === "function") {
			throw new CanonicalJsonError({
				code: "custom_to_json",
				message: "Canonical JSON forbids custom toJSON serialization",
			});
		}
	}
	return isArray;
}

function serializeNode(node: unknown, parents: Set<object>): string {
	if (node === null) return "null";
	switch (typeof node) {
		case "boolean":
			return node ? "true" : "false";
		case "number":
			if (!Number.isFinite(node)) {
				throw new CanonicalJsonError({
					code: "non_finite_number",
					message: "Canonical JSON forbids NaN and Infinity",
				});
			}
			return Object.is(node, -0) ? "0" : JSON.stringify(node);
		case "string":
			if (!node.isWellFormed()) {
				throw new CanonicalJsonError({
					code: "lone_surrogate",
					message: "Canonical JSON forbids lone UTF-16 surrogates",
				});
			}
			return JSON.stringify(node);
		case "object": {
			const isArray = assertValidObject(node, parents);
			parents.add(node);
			try {
				if (isArray) {
					const arr = node as readonly unknown[];
					const parts = new Array<string>(arr.length);
					for (let i = 0; i < arr.length; i++) {
						const desc = Object.getOwnPropertyDescriptor(arr, String(i));
						if (!desc || !("value" in desc)) {
							throw new CanonicalJsonError({
								code: "accessor_or_hole",
								message: "Canonical JSON forbids array holes and getters",
							});
						}
						parts[i] = serializeNode(desc.value, parents);
					}
					return `[${parts.join(",")}]`;
				}
				const keys = Object.keys(node).sort(compareUtf16);
				const parts = new Array<string>(keys.length);
				for (let i = 0; i < keys.length; i++) {
					const key = keys[i] as string;
					if (!key.isWellFormed()) {
						throw new CanonicalJsonError({
							code: "lone_surrogate",
							message: "Canonical JSON forbids lone UTF-16 surrogates in object keys",
						});
					}
					const desc = Object.getOwnPropertyDescriptor(node, key);
					if (!desc || !("value" in desc)) {
						throw new CanonicalJsonError({
							code: "accessor_or_hole",
							message: "Canonical JSON forbids object getters",
						});
					}
					parts[i] = `${JSON.stringify(key)}:${serializeNode(desc.value, parents)}`;
				}
				return `{${parts.join(",")}}`;
			} finally {
				parents.delete(node);
			}
		}
		default:
			throw new CanonicalJsonError({
				code: "unsupported_value",
				message: `Value of type ${typeof node} is outside the JSON data model`,
			});
	}
}

function validateNode(node: unknown, parents: Set<object>): boolean {
	if (node === null || typeof node === "boolean") return true;
	if (typeof node === "number") return Number.isFinite(node);
	if (typeof node === "string") return node.isWellFormed();
	if (typeof node !== "object") return false;
	if (parents.has(node)) return false;
	const isArray = Array.isArray(node);
	const proto: unknown = Object.getPrototypeOf(node);
	if (
		(!isArray && proto !== null && proto !== Object.prototype) ||
		(isArray && proto !== Array.prototype)
	) {
		return false;
	}
	if (Object.hasOwn(node, "toJSON")) {
		const desc = Object.getOwnPropertyDescriptor(node, "toJSON");
		if (!desc || !("value" in desc) || typeof desc.value === "function") return false;
	}
	parents.add(node);
	try {
		if (isArray) {
			const arr = node as readonly unknown[];
			for (let i = 0; i < arr.length; i++) {
				const desc = Object.getOwnPropertyDescriptor(arr, String(i));
				if (!desc || !("value" in desc) || !validateNode(desc.value, parents)) return false;
			}
			return true;
		}
		for (const key of Object.keys(node)) {
			if (!key.isWellFormed()) return false;
			const desc = Object.getOwnPropertyDescriptor(node, key);
			if (!desc || !("value" in desc) || !validateNode(desc.value, parents)) return false;
		}
		return true;
	} finally {
		parents.delete(node);
	}
}

function cloneNode(node: unknown, parents: Set<object>): JsonValue {
	if (node === null || typeof node === "boolean") return node;
	if (typeof node === "number") {
		if (!Number.isFinite(node)) {
			throw new CanonicalJsonError({
				code: "non_finite_number",
				message: "Canonical JSON forbids NaN and Infinity",
			});
		}
		return Object.is(node, -0) ? 0 : node;
	}
	if (typeof node === "string") {
		if (!node.isWellFormed()) {
			throw new CanonicalJsonError({
				code: "lone_surrogate",
				message: "Canonical JSON forbids lone UTF-16 surrogates",
			});
		}
		return node;
	}
	if (typeof node !== "object") {
		throw new CanonicalJsonError({
			code: "unsupported_value",
			message: `Value of type ${typeof node} is outside the JSON data model`,
		});
	}
	const isArray = assertValidObject(node, parents);
	parents.add(node);
	try {
		if (isArray) {
			const arr = node as readonly unknown[];
			const out = new Array<JsonValue>(arr.length);
			for (let i = 0; i < arr.length; i++) {
				const desc = Object.getOwnPropertyDescriptor(arr, String(i));
				if (!desc || !("value" in desc)) {
					throw new CanonicalJsonError({
						code: "accessor_or_hole",
						message: "Canonical JSON forbids array holes and getters",
					});
				}
				out[i] = cloneNode(desc.value, parents);
			}
			return out;
		}
		const out: Record<string, JsonValue> = {};
		for (const key of Object.keys(node)) {
			if (!key.isWellFormed()) {
				throw new CanonicalJsonError({
					code: "lone_surrogate",
					message: "Canonical JSON forbids lone UTF-16 surrogates in object keys",
				});
			}
			const desc = Object.getOwnPropertyDescriptor(node, key);
			if (!desc || !("value" in desc)) {
				throw new CanonicalJsonError({
					code: "accessor_or_hole",
					message: "Canonical JSON forbids object getters",
				});
			}
			Object.defineProperty(out, key, {
				value: cloneNode(desc.value, parents),
				writable: true,
				enumerable: true,
				configurable: true,
			});
		}
		return out;
	} finally {
		parents.delete(node);
	}
}

export function isJsonValue(value: unknown): value is JsonValue {
	return validateNode(value, new Set());
}

export function copyJson<T extends JsonValue>(value: T): T {
	return cloneNode(value, new Set()) as T;
}

export function canonicalJson(value: unknown): string {
	return serializeNode(value, new Set());
}

export function canonicalJsonEffect(value: unknown): Effect.Effect<string, CanonicalJsonError> {
	return Effect.try({
		try: () => canonicalJson(value),
		catch: (error) =>
			error instanceof CanonicalJsonError
				? error
				: new CanonicalJsonError({
						code: "unsupported_value",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

export function equalCanonicalJson(left: unknown, right: unknown): boolean {
	return canonicalJson(left) === canonicalJson(right);
}

export function textRepresentsJson(text: string, value: unknown): boolean {
	try {
		return equalCanonicalJson(JSON.parse(text), value);
	} catch {
		return false;
	}
}

export function canonicalBytes(value: unknown): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(textEncoder.encode(canonicalJson(value)));
}

export function signedBytes(tag: string, record: unknown): Uint8Array<ArrayBuffer> {
	if (!tag || tag.includes("\0") || !tag.isWellFormed()) {
		throw new CanonicalJsonError({
			code: "invalid_domain",
			message: "Signature domain tag must be a non-empty well-formed string without NUL",
		});
	}
	return Uint8Array.from(textEncoder.encode(`${tag}\0${canonicalJson(record)}`));
}

export function sha256Bytes(input: Uint8Array | string): Uint8Array<ArrayBuffer> {
	const data = typeof input === "string" ? textEncoder.encode(input) : input;
	const digest = nobleSha256(data);
	const owned = new Uint8Array(digest.byteLength);
	owned.set(digest);
	return owned;
}

export function createSha256(): {
	update(bytes: Uint8Array): void;
	digest(): Uint8Array<ArrayBuffer>;
} {
	const hasher = nobleSha256.create();
	return {
		update(bytes: Uint8Array) {
			hasher.update(bytes);
		},
		digest() {
			const digest = hasher.digest();
			const owned = new Uint8Array(digest.byteLength);
			owned.set(digest);
			return owned;
		},
	};
}

export function sha256Hex(input: Uint8Array | string): string {
	const digest = sha256Bytes(input);
	let hex = "";
	for (let i = 0; i < digest.length; i++) {
		hex += (digest[i] as number).toString(16).padStart(2, "0");
	}
	return hex;
}

export function canonicalStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
	const keys = Object.keys(value as Record<string, unknown>)
		.filter((key) => (value as Record<string, unknown>)[key] !== undefined)
		.sort();
	const parts = keys.map(
		(key) =>
			`${JSON.stringify(key)}:${canonicalStringify((value as Record<string, unknown>)[key])}`,
	);
	return `{${parts.join(",")}}`;
}
