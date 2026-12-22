import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hexEncode, randomBytes, zeroize } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { type BrokerFault, brokerFault, brokerPreEffectFault } from "../errors.ts";
import type { RawA11yInputNode } from "./a11y-tree.ts";

const ANDROID_GRPC_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const ANDROID_STUDIO_ISSUER = "android-studio";

const EMULATOR_SERIAL_RE = /^emulator-(\d+)$/u;

export function validateEmulatorSerial(serial: string): Effect.Effect<string, BrokerFault> {
	if (!EMULATOR_SERIAL_RE.test(serial)) {
		return Effect.fail(
			brokerPreEffectFault(
				"denied",
				{ reason: "physical_android_device_forbidden", serial },
				`Only local emulator-<digits> serials are allowed (got ${serial}).`,
			),
		);
	}
	return Effect.succeed(serial);
}

export function resolveLoopbackAdbEndpoint(
	rawSocket?: string,
): Effect.Effect<{ readonly host: string; readonly port: number }, BrokerFault> {
	const value = rawSocket?.trim();
	if (!value) {
		return Effect.succeed({ host: "127.0.0.1", port: 5037 });
	}
	const stripped = value.startsWith("tcp:") ? value.slice(4) : value;
	const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/u.exec(stripped);
	if (!match) {
		return Effect.fail(
			brokerPreEffectFault(
				"denied",
				{ reason: "invalid_adb_socket", value },
				"Invalid ADB socket.",
			),
		);
	}
	const host = (match[1] ?? match[2] ?? "").toLowerCase();
	const port = Number(match[3]);
	const isLoopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
	if (!isLoopback || !Number.isInteger(port) || port <= 0 || port > 65535) {
		return Effect.fail(
			brokerPreEffectFault(
				"denied",
				{ reason: "non_loopback_adb_socket", host, port },
				"Non-loopback ADB_SERVER_SOCKET is forbidden.",
			),
		);
	}
	return Effect.succeed({ host: host === "localhost" ? "127.0.0.1" : host, port });
}

export function posixShellQuote(arg: string): string {
	return `'${arg.replaceAll("'", "'\\''")}'`;
}

export function encodeGrpcLengthPrefixed(payload: Uint8Array): Uint8Array<ArrayBuffer> {
	if (payload.byteLength > ANDROID_GRPC_MAX_MESSAGE_BYTES) {
		throw new RangeError(`gRPC message exceeds ${ANDROID_GRPC_MAX_MESSAGE_BYTES} bytes`);
	}
	const out = new Uint8Array(new ArrayBuffer(5 + payload.byteLength));
	out[0] = 0;
	new DataView(out.buffer).setUint32(1, payload.byteLength, false);
	out.set(payload, 5);
	return out;
}

export function decodeGrpcLengthPrefixed(frame: Uint8Array): Uint8Array<ArrayBuffer> {
	if (frame.byteLength < 5) {
		throw new RangeError("Truncated gRPC frame");
	}
	if (frame[0] !== 0) {
		throw new RangeError("Unsupported compressed gRPC frame");
	}
	const len = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1, false);
	if (len > ANDROID_GRPC_MAX_MESSAGE_BYTES || 5 + len > frame.byteLength) {
		throw new RangeError("Invalid gRPC frame length");
	}
	const out = new Uint8Array(new ArrayBuffer(len));
	out.set(frame.subarray(5, 5 + len));
	return out;
}

interface EphemeralAndroidJwkSigner {
	readonly publicJwk: {
		readonly kty: "EC";
		readonly crv: "P-256";
		readonly x: string;
		readonly y: string;
		readonly kid: string;
		readonly use: "sig";
		readonly alg: "ES256";
	};
	readonly jwkPath: string;
	readonly signMethodToken: (methodPath: string, nowSecs: number, ttlSecs?: number) => string;
}

export function acquireEphemeralAndroidJwkSigner(
	jwksDir: string,
): Effect.Effect<EphemeralAndroidJwkSigner, BrokerFault, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.try({
			try: () => {
				mkdirSync(jwksDir, { recursive: true, mode: 0o700 });
				const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
				const rawPub = publicKey.export({ format: "jwk" }) as {
					readonly x?: string;
					readonly y?: string;
				};
				const x = rawPub.x ?? "";
				const y = rawPub.y ?? "";
				const thumb = createHash("sha256")
					.update(JSON.stringify({ crv: "P-256", kty: "EC", x, y }))
					.digest("base64url");
				const publicJwk = {
					kty: "EC" as const,
					crv: "P-256" as const,
					x,
					y,
					kid: thumb,
					use: "sig" as const,
					alg: "ES256" as const,
				};
				const suffix = hexEncode(randomBytes(16));
				const jwkPath = join(jwksDir, `hudson-${process.pid}-${suffix}.jwk`);
				writeFileSync(jwkPath, JSON.stringify(publicJwk, null, "\t"), { mode: 0o600, flag: "wx" });
				chmodSync(jwkPath, 0o600);

				const signMethodToken = (methodPath: string, nowSecs: number, ttlSecs = 60): string => {
					const hdr = Buffer.from(
						JSON.stringify({ alg: "ES256", kid: publicJwk.kid }),
						"utf8",
					).toString("base64url");
					const claims = Buffer.from(
						JSON.stringify({
							iss: ANDROID_STUDIO_ISSUER,
							aud: [methodPath],
							iat: nowSecs,
							exp: nowSecs + ttlSecs,
							jti: crypto.randomUUID(),
						}),
						"utf8",
					).toString("base64url");
					const signingInput = `${hdr}.${claims}`;
					const signer = createSign("SHA256");
					signer.update(signingInput);
					signer.end();
					const sig = signer
						.sign({ key: privateKey, dsaEncoding: "ieee-p1363" })
						.toString("base64url");
					return `${signingInput}.${sig}`;
				};

				return { publicJwk, jwkPath, signMethodToken };
			},
			catch: (cause) => brokerFault("internal", { reason: "android_jwk_init_failed" }, { cause }),
		}),
		(signer) =>
			Effect.sync(() => {
				try {
					unlinkSync(signer.jwkPath);
				} catch {}
			}),
	);
}

export function createA11yStdinSecret(): {
	readonly secretHex: string;
	readonly zeroizeSecret: () => void;
} {
	const raw = randomBytes(32);
	const secretHex = hexEncode(raw);
	return {
		secretHex,
		zeroizeSecret: () => {
			zeroize(raw);
		},
	};
}

export function redactAndroidPasswordFields(node: RawA11yInputNode): RawA11yInputNode {
	const children = node.children?.map(redactAndroidPasswordFields);
	if (node.password) {
		const txtLen =
			typeof node.txtLen === "number"
				? node.txtLen
				: typeof node.txt === "string"
					? node.txt.length
					: 0;
		const { txt: _t, desc: _d, hint: _h, value: _v, ...rest } = node;
		return {
			...rest,
			txtLen,
			...(children !== undefined ? { children } : {}),
		};
	}
	return {
		...node,
		...(children !== undefined ? { children } : {}),
	};
}

export function defaultAndroidAccessibilityRoot(serial: string, appName: string): RawA11yInputNode {
	return {
		windowId: 1,
		sourceNodeId: `android:${serial}:root`,
		cls: "android.widget.FrameLayout",
		pkg: appName,
		resId: `${appName}:id/content`,
		txt: appName,
		clickable: false,
		enabled: true,
		bounds: { x: 0, y: 0, w: 412, h: 915 },
		children: [],
	};
}
