import type { P256PublicJwk } from "@hudson/protocol/crypto";
import { jkt } from "@hudson/protocol/dpop";

interface PublicDeploymentJwk extends P256PublicJwk {
	readonly kid: string;
	readonly use: "sig" | "enc";
	readonly alg?: "ES256";
}

interface SigningKeyMaterial {
	readonly kid: string;
	readonly key: CryptoKey;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractP256Public(value: unknown): P256PublicJwk {
	if (
		!isRecord(value) ||
		value.kty !== "EC" ||
		value.crv !== "P-256" ||
		typeof value.x !== "string" ||
		typeof value.y !== "string"
	) {
		throw new TypeError("Invalid configured P-256 key");
	}
	return { kty: "EC", crv: "P-256", x: value.x, y: value.y };
}

async function publicDeploymentKey(raw: unknown, use: "sig" | "enc"): Promise<PublicDeploymentJwk> {
	const jwk = extractP256Public(raw);
	await crypto.subtle.importKey(
		"jwk",
		jwk,
		{ name: use === "sig" ? "ECDSA" : "ECDH", namedCurve: "P-256" },
		false,
		use === "sig" ? ["verify"] : [],
	);
	return {
		...jwk,
		kid: jkt(jwk),
		use,
		...(use === "sig" ? { alg: "ES256" as const } : {}),
	};
}

export class TokenSigningKeys {
	readonly #active: unknown;
	readonly #previous: readonly unknown[];

	constructor(secret: string) {
		const parsed: unknown = JSON.parse(secret);
		if (isRecord(parsed) && "active" in parsed) {
			if (!Array.isArray(parsed.previous)) {
				throw new TypeError("Invalid previous signing keys");
			}
			this.#active = parsed.active;
			this.#previous = parsed.previous;
		} else {
			this.#active = parsed;
			this.#previous = [];
		}
	}

	async signingKey(): Promise<SigningKeyMaterial> {
		const value = this.#active;
		const jwk = extractP256Public(value);
		if (!isRecord(value) || typeof value.d !== "string") {
			throw new TypeError("Missing active signing key private scalar d");
		}
		const key = await crypto.subtle.importKey(
			"jwk",
			{ ...jwk, d: value.d },
			{ name: "ECDSA", namedCurve: "P-256" },
			false,
			["sign"],
		);
		return { kid: jkt(jwk), key };
	}

	async publicKeys(nowSeconds: number): Promise<readonly PublicDeploymentJwk[]> {
		const keys: PublicDeploymentJwk[] = [await publicDeploymentKey(this.#active, "sig")];
		for (const retired of this.#previous) {
			if (
				!isRecord(retired) ||
				typeof retired.verifyUntil !== "number" ||
				!Number.isSafeInteger(retired.verifyUntil) ||
				!isRecord(retired.publicKey) ||
				"d" in retired.publicKey
			) {
				throw new TypeError("Invalid retired public signing key");
			}
			if (nowSeconds >= retired.verifyUntil) continue;
			const key = await publicDeploymentKey(retired.publicKey, "sig");
			if (keys.some((existing) => existing.kid === key.kid)) {
				throw new TypeError("Duplicate signing key kid");
			}
			keys.push(key);
		}
		return keys;
	}

	async verificationKey(kid: string, nowSeconds: number): Promise<CryptoKey | undefined> {
		const jwk = (await this.publicKeys(nowSeconds)).find((candidate) => candidate.kid === kid);
		if (!jwk) return undefined;
		return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, [
			"verify",
		]);
	}
}

export async function keeperDeploymentKeys(secret: string): Promise<CryptoKeyPair> {
	const raw: unknown = JSON.parse(secret);
	const jwk = extractP256Public(raw);
	if (!isRecord(raw) || typeof raw.d !== "string") {
		throw new TypeError("Missing keeper deployment private scalar d");
	}
	const algorithm = { name: "ECDH", namedCurve: "P-256" };
	const [publicKey, privateKey] = await Promise.all([
		crypto.subtle.importKey("jwk", jwk, algorithm, true, []),
		crypto.subtle.importKey("jwk", { ...jwk, d: raw.d }, algorithm, false, ["deriveBits"]),
	]);
	return { publicKey, privateKey };
}
