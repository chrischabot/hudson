import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { SecretHandleId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as fc from "fast-check";
import {
	containsCredentialPattern,
	containsSecretOrIdentifier,
	createRedactor,
	credentialRanges,
	type RedactionValue,
	RedactorError,
	type RedactorService,
	scrubActionPreview,
	scrubHomePaths,
	type ThreadDisplayMessage,
} from "../src/index.ts";

const RUNS = { numRuns: 150 };
const HANDLES = [
	"sh_01J9MANT000000000000000001",
	"sh_01J9MANT000000000000000002",
	"sh_01J9MANT000000000000000003",
] as SecretHandleId[];
const MASK = "[REDACTED]";

function forms(value: string): string[] {
	const bytes = Buffer.from(value, "utf8");
	const hex = bytes.toString("hex");
	const base64 = bytes.toString("base64");
	const out = new Set([
		value,
		hex,
		hex.toUpperCase(),
		base64,
		base64.replace(/=+$/u, ""),
		bytes.toString("base64url"),
	]);
	for (const encoded of [
		encodeURIComponent(value),
		new URLSearchParams([["v", value]]).toString().slice(2),
	]) {
		if (encoded.length > 0) {
			out.add(encoded);
			out.add(encoded.replace(/%[0-9A-F]{2}/gu, (pct) => pct.toLowerCase()));
		}
	}
	return [...out];
}

function modelThread(
	text: string,
	secrets: readonly (readonly [SecretHandleId, string])[],
): string {
	const candidates: { form: string; placeholder: string; generation: number }[] = [];
	secrets.forEach(([handle, value], generation) => {
		for (const form of forms(value))
			candidates.push({ form, placeholder: `{{secret:${handle}}}`, generation });
	});
	let out = "";
	let end = 0;
	for (let start = 0; start < text.length; start++) {
		let best: (typeof candidates)[number] | undefined;
		for (const candidate of candidates) {
			if (!text.startsWith(candidate.form, start)) continue;
			if (
				best === undefined ||
				candidate.form.length > best.form.length ||
				(candidate.form.length === best.form.length && candidate.generation >= best.generation)
			) {
				best = candidate;
			}
		}
		if (best === undefined || start + best.form.length <= end) continue;
		if (end < start) out += text.slice(end, start);
		out += best.placeholder;
		end = start + best.form.length;
	}
	return out + text.slice(end);
}

async function withSecrets<T>(
	secrets: readonly (readonly [SecretHandleId, string])[],
	run: (redactor: RedactorService) => T | Promise<T>,
): Promise<T> {
	const redactor = createRedactor();
	try {
		for (const [handle, value] of secrets)
			await Effect.runPromise(redactor.register(handle, Redacted.make(value)));
		return await run(redactor);
	} finally {
		await Effect.runPromise(redactor.dispose());
	}
}

const secretAlphabet = fc.constantFrom(..."abAB+/=?& é");
const secretArb = fc
	.array(secretAlphabet, { minLength: 2, maxLength: 7 })
	.map((chars) => chars.join(""))
	.filter((value) => value.trim().length > 0);
const secretsArb = fc
	.uniqueArray(secretArb, { minLength: 1, maxLength: 3 })
	.map((values) =>
		values.map((value, index) => [HANDLES[index] as SecretHandleId, value] as const),
	);

function textFrom(secrets: readonly (readonly [SecretHandleId, string])[]) {
	const pieces = secrets.flatMap(([, value]) => forms(value));
	return fc
		.array(
			fc.oneof(
				fc.constantFrom(...pieces),
				fc
					.constantFrom(...pieces)
					.chain((piece) => fc.nat(piece.length).map((cut) => piece.slice(0, cut))),
				fc.string({ unit: fc.constantFrom(..."abAB+/=% 6\u{1F680}"), maxLength: 4 }),
			),
			{ maxLength: 10 },
		)
		.map((parts) => parts.join(""));
}

function chunked(text: string, sizes: readonly number[]): string[] {
	const out: string[] = [];
	let pos = 0;
	let index = 0;
	while (pos < text.length) {
		const size = sizes[index % sizes.length] ?? 1;
		out.push(text.slice(pos, pos + size));
		pos += size;
		index++;
	}
	return out;
}

describe("registered secret redaction", () => {
	test("thread() replaces the leftmost-longest registered form, preferring the newest registration on ties", async () => {
		await fc.assert(
			fc.asyncProperty(
				secretsArb.chain((secrets) =>
					fc.tuple(fc.constant(secrets), textFrom(secrets), fc.boolean()),
				),
				async ([secrets, text, long]) => {
					const input = long ? `${"z".repeat(4100)}${text}` : text;
					await withSecrets(secrets, (redactor) => {
						expect(redactor.thread(input)).toBe(modelThread(input, secrets));
						expect(redactor.thread({ k: [input] })).toEqual({ k: [modelThread(input, secrets)] });
					});
				},
			),
			RUNS,
		);
	});

	test("streaming byte and text redaction equals whole-text redaction for any chunking", async () => {
		await fc.assert(
			fc.asyncProperty(
				secretsArb.chain((secrets) =>
					fc.tuple(
						fc.constant(secrets),
						textFrom(secrets),
						fc.array(fc.integer({ min: 1, max: 9 }), { minLength: 1, maxLength: 6 }),
					),
				),
				async ([secrets, text, sizes]) => {
					await withSecrets(secrets, (redactor) => {
						const expected = modelThread(text, secrets);
						const textStream = redactor.threadTextStream();
						let viaText = "";
						for (const piece of chunked(text, sizes)) viaText += textStream.push(piece);
						viaText += textStream.flush();
						expect(viaText).toBe(expected);
						const bytes = Buffer.from(text, "utf8");
						const byteStream = redactor.threadByteStream();
						const out: Uint8Array[] = [];
						let pos = 0;
						let index = 0;
						while (pos < bytes.length) {
							const size = sizes[index % sizes.length] ?? 1;
							out.push(Uint8Array.from(byteStream.push(bytes.subarray(pos, pos + size))));
							pos += size;
							index++;
						}
						out.push(Uint8Array.from(byteStream.flush()));
						expect(Buffer.concat(out).toString("utf8")).toBe(expected);
						const again = redactor.threadTextStream();
						expect(again.push(text) + again.flush()).toBe(expected);
					});
				},
			),
			RUNS,
		);
	});

	test("without registered secrets thread redaction and streams are identities", async () => {
		const redactor = createRedactor();
		const value = { token: "sk-live", nested: ["Bearer abc"] };
		expect(redactor.thread(value)).toBe(value);
		expect(redactor.thread("ghp_abcdef")).toBe("ghp_abcdef");
		expect(redactor.hasRegisteredValues()).toBe(false);
		const stream = redactor.threadTextStream();
		expect(stream.push("abc\ud83d")).toBe("abc");
		expect(stream.push("\ude80!")).toBe("\u{1F680}!");
		expect(stream.push("x\ud83d")).toBe("x");
		expect(stream.flush()).toBe("\ud83d");
		const bytes = Uint8Array.from([1, 2, 3]);
		expect(redactor.threadByteStream().push(bytes)).toBe(bytes);
		const result = { output: [{ type: "text" as const, text: "x" }] };
		expect(redactor.redactToolResult(result)).toBe(result);
		const message = { role: "assistant", content: [{ type: "text" as const, text: "x" }] };
		expect(redactor.redactThreadMessage(message as unknown as ThreadDisplayMessage)).toBe(
			message as unknown as ThreadDisplayMessage,
		);
		await Effect.runPromise(redactor.dispose());
	});

	test("unregister, re-register and dispose change exactly which values are redacted", async () => {
		const redactor = createRedactor();
		const [first, second] = HANDLES as [SecretHandleId, SecretHandleId];
		await Effect.runPromise(redactor.register(first, "alpha-secret"));
		await Effect.runPromise(redactor.register(second, Redacted.make("beta-secret")));
		expect(redactor.thread("alpha-secret beta-secret")).toBe(
			`{{secret:${first}}} {{secret:${second}}}`,
		);
		await Effect.runPromise(redactor.register(first, "gamma-secret"));
		expect(redactor.thread("alpha-secret gamma-secret")).toBe(`alpha-secret {{secret:${first}}}`);
		await Effect.runPromise(redactor.unregister(second));
		expect(redactor.thread("beta-secret")).toBe("beta-secret");
		expect(redactor.hasRegisteredValues()).toBe(true);
		await Effect.runPromise(redactor.unregister(second));
		await Effect.runPromise(redactor.dispose());
		expect(redactor.hasRegisteredValues()).toBe(false);
		expect(redactor.thread("gamma-secret")).toBe("gamma-secret");
	});

	test("registration returns a digest receipt and rejects empty, malformed and aborted secrets", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.string({ unit: "binary", minLength: 1, maxLength: 12 }),
				async (value) => {
					const redactor = createRedactor();
					const receipt = await Effect.runPromise(
						redactor.register(HANDLES[0] as SecretHandleId, value),
					);
					expect(receipt.sha256).toBe(createHash("sha256").update(value, "utf8").digest("hex"));
					expect(receipt.length).toBe(Buffer.byteLength(value, "utf8"));
					expect(receipt.handle).toBe(HANDLES[0] as SecretHandleId);
					await Effect.runPromise(redactor.dispose());
				},
			),
			{ numRuns: 50 },
		);
		const redactor = createRedactor();
		const codeOf = async (value: string, signal?: AbortSignal) => {
			const exit = await Effect.runPromiseExit(
				redactor.register(HANDLES[0] as SecretHandleId, value, signal),
			);
			if (Exit.isSuccess(exit)) return "ok";
			const reason = exit.cause.reasons[0];
			const error = reason?._tag === "Fail" ? reason.error : undefined;
			expect(error).toBeInstanceOf(RedactorError);
			return (error as RedactorError).code;
		};
		expect(await codeOf("")).toBe("invalid_secret");
		expect(await codeOf("a\ud800")).toBe("invalid_secret");
		const controller = new AbortController();
		controller.abort("stop");
		expect(await codeOf("fine", controller.signal)).toBe("aborted");
		expect(await codeOf("fine", new AbortController().signal)).toBe("ok");
		expect(redactor.hasRegisteredValues()).toBe(true);
		await Effect.runPromise(redactor.dispose());
	});

	test("tool results and thread messages scrub their text fields only when secrets exist", async () => {
		await withSecrets([[HANDLES[0] as SecretHandleId, "s3cr3t-value"]], (redactor) => {
			const placeholder = `{{secret:${HANDLES[0]}}}`;
			const result = redactor.redactToolResult({
				output: [
					{ type: "text", text: "x s3cr3t-value", textSignature: "sig" },
					{ type: "image", data: "s3cr3t-value", mimeType: "image/png" },
				],
				details: { k: "s3cr3t-value" },
				structuredOutput: ["s3cr3t-value"],
				diagnostics: [{ code: "s3cr3t-value", message: "m" }],
				control: { handoff: "s3cr3t-value", addTools: ["s3cr3t-value", "ok"] },
			} as never) as unknown as Record<string, unknown>;
			expect(JSON.stringify(result)).not.toContain("s3cr3t-value");
			expect(JSON.stringify(result)).toContain(placeholder);
			expect((result.output as { textSignature?: string }[])[0]?.textSignature).toBe("sig");
			const untouched = { output: [{ type: "text" as const, text: "clean" }] };
			const same = redactor.redactToolResult(untouched);
			expect(same.output).toBe(untouched.output);
			const message = redactor.redactThreadMessage({
				role: "assistant",
				errorMessage: "s3cr3t-value",
				content: [
					{ type: "text", text: "s3cr3t-value" },
					{ type: "thinking", thinking: "s3cr3t-value" },
					{ type: "image", data: "s3cr3t-value", mimeType: "image/png" },
					{ type: "toolCall", id: "1", name: "s3cr3t-value", arguments: { a: "s3cr3t-value" } },
				],
				diagnostics: [
					{ type: "s3cr3t-value", error: { message: "s3cr3t-value" }, details: ["s3cr3t-value"] },
				],
			} as never);
			expect(JSON.stringify(message)).not.toContain("s3cr3t-value");
			expect(JSON.stringify(message).split(placeholder).length - 1).toBe(9);
		});
	});
});

describe("diagnostic redaction", () => {
	const keyArb = fc.constantFrom(
		"token",
		"Token",
		"API_KEY",
		"password",
		"Set-Cookie",
		"name",
		"count",
		"authorization",
	);
	const sensitive = new Set(["token", "api_key", "password", "set-cookie", "authorization"]);
	const tree = fc.letrec<{ node: unknown }>((tie) => ({
		node: fc.oneof(
			{ depthSize: "small" },
			fc.constant(null),
			fc.boolean(),
			fc.integer(),
			fc.string({ unit: fc.constantFrom(..."ab c"), maxLength: 5 }),
			fc.array(tie("node"), { maxLength: 3 }),
			fc.dictionary(keyArb, tie("node"), { maxKeys: 3 }),
		),
	})).node;

	function model(value: unknown): unknown {
		if (Array.isArray(value)) return value.map(model);
		if (value === null || typeof value !== "object") return value;
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				sensitive.has(key.toLowerCase()) ? MASK : model(item),
			]),
		);
	}

	test("diagnostic() masks sensitive keys case-insensitively at any depth and preserves everything else", () => {
		const redactor = createRedactor();
		fc.assert(
			fc.property(tree, (value) => {
				expect(redactor.diagnostic(value as never)).toEqual(model(value) as never);
			}),
			RUNS,
		);
		redactor.registerDiagnosticKey("Name");
		expect(
			redactor.diagnostic({ NAME: "x", other: { name: 1 } } as Record<string, RedactionValue>),
		).toEqual({
			NAME: MASK,
			other: { name: MASK },
		});
		redactor.registerPattern(/zz\d+/u);
		expect(redactor.diagnostic("a zz12 b zz3")).toBe(`a ${MASK} b ${MASK}`);
		expect(redactor.containsCredentialPattern("zz9")).toBe(true);
		expect(redactor.containsCredentialPattern("plain words")).toBe(false);
	});

	test("thread-mode redaction keeps sensitive key values but scrubs secrets in keys and values", async () => {
		await withSecrets([[HANDLES[0] as SecretHandleId, "keysecret"]], (redactor) => {
			const placeholder = `{{secret:${HANDLES[0]}}}`;
			expect(
				redactor.thread({ token: "visible", keysecret: ["keysecret", 3, null, true] } as Record<
					string,
					RedactionValue
				>),
			).toEqual({
				token: "visible",
				[placeholder]: [placeholder, 3, null, true],
			});
			expect(
				redactor.diagnostic({ token: "visible", keysecret: "x" } as Record<string, RedactionValue>),
			).toEqual({
				token: MASK,
				[placeholder]: "x",
			});
		});
	});
});

const filler = fc.string({ unit: fc.constantFrom(..."qwrtz QWRTZ,;"), maxLength: 12 });
const tokenChars = (n: number) =>
	fc
		.array(fc.constantFrom(..."ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789"), {
			minLength: n,
			maxLength: n,
		})
		.map((c) => c.join(""));
const credentialArb = fc.oneof(
	tokenChars(20).map((t) => `sk-${t}`),
	tokenChars(16).map((t) => `sk_live_${t}`),
	tokenChars(16).map((t) => `whsec_${t}`),
	tokenChars(16).map((t) => `AKIA${t.toUpperCase()}`),
	tokenChars(24).map((t) => `ghp_${t}`),
	tokenChars(24).map((t) => `github_pat_${t}`),
	tokenChars(12).map((t) => `xoxb-${t}`),
	tokenChars(24).map((t) => `ya29.${t}`),
	tokenChars(35).map((t) => `AIza${t}`),
	fc.tuple(tokenChars(10), tokenChars(12), tokenChars(8)).map(([a, b, c]) => `eyJ${a}.${b}.${c}`),
	fc.tuple(tokenChars(5), tokenChars(9)).map(([u, p]) => `https://${u}:${p}@example.com/x`),
	fc
		.tuple(fc.integer({ min: 1, max: 65535 }), tokenChars(8))
		.map(([port, code]) => `http://localhost:${port}/cb?code=${code}`),
	fc
		.tuple(fc.constantFrom("RSA PRIVATE KEY", "CERTIFICATE", "EC KEY"), tokenChars(40))
		.map(([label, body]) => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`),
);

describe("credential pattern detection", () => {
	test("credential ranges are sorted, disjoint, in bounds, and cover every planted credential", () => {
		fc.assert(
			fc.property(
				fc.array(fc.tuple(filler, credentialArb), { maxLength: 4 }),
				filler,
				(parts, tail) => {
					let text = "";
					const planted: { start: number; end: number; credential: string }[] = [];
					for (const [lead, credential] of parts) {
						text += `${lead} `;
						planted.push({ start: text.length, end: text.length + credential.length, credential });
						text += `${credential} `;
					}
					text += tail;
					const ranges = credentialRanges(text);
					for (let i = 0; i < ranges.length; i++) {
						const range = ranges[i] as { start: number; end: number };
						expect(range.start).toBeGreaterThanOrEqual(0);
						expect(range.end).toBeLessThanOrEqual(text.length);
						expect(range.start).toBeLessThan(range.end);
						if (i > 0)
							expect(range.start).toBeGreaterThanOrEqual((ranges[i - 1] as { end: number }).end);
					}
					const redactor = createRedactor();
					const scrubbed = redactor.diagnostic(text);
					for (const { start, end, credential } of planted) {
						const secretPart =
							credential.includes("://") && credential.includes("@")
								? credential.slice(8, credential.indexOf("@"))
								: credential;
						expect(scrubbed).not.toContain(secretPart);
						expect(ranges.some((range) => range.start < end && range.end > start)).toBe(true);
					}
					expect(containsCredentialPattern(text)).toBe(planted.length > 0);
					expect(ranges.length > 0).toBe(planted.length > 0);
				},
			),
			{ numRuns: 300 },
		);
	});

	test("benign text passes through diagnostic redaction unchanged", () => {
		const redactor = createRedactor();
		fc.assert(
			fc.property(filler, (text) => {
				expect(credentialRanges(text)).toEqual([]);
				expect(redactor.diagnostic(text)).toBe(text);
				expect(containsCredentialPattern(text)).toBe(false);
				expect(containsSecretOrIdentifier(text)).toBe(false);
			}),
			RUNS,
		);
	});

	test("token boundaries: word-prefixed tokens, short JWTs, colon-free userinfo and non-loopback callbacks are not credentials", () => {
		const negatives = [
			"xeyJabc.def.ghi",
			"eyJabc.def",
			"eyJabc..ghi",
			"https://user@example.com/x",
			"https://example.com:8080/x@y",
			"https://localhost:8080/cb?code=abc",
			"http://localhost:80a/cb?code=abc",
			"http://localhost:/cb?code=abc",
			"http://localhost:8080/cb?code=",
			"http://example.com:8080/cb?code=abc",
			"http://localhost:8080/cb?other=1",
			"http://localhost:8080",
			"Xsk-abc",
			"AKIA123",
			"-----BEGIN lowercase-----",
		];
		for (const text of negatives) expect([text, credentialRanges(text)]).toEqual([text, []]);
		expect(credentialRanges("x eyJa.b.c y")).toEqual([{ start: 2, end: 10 }]);
		expect(credentialRanges("eyJa.b.")).toEqual([{ start: 0, end: 7 }]);
		expect(credentialRanges("see https://u:p@h.example/x")).toEqual([{ start: 12, end: 15 }]);
		expect(credentialRanges("go http://127.0.0.1:9/cb?x=1&state=zz now")).toEqual([
			{ start: 3, end: 37 },
		]);
		expect(credentialRanges("Bearer abc.def")).toEqual([{ start: 7, end: 14 }]);
		const pem = "a -----BEGIN EC KEY-----\nAAAA\nBBBB\n-----END EC KEY----- z";
		expect(credentialRanges(pem)).toEqual([{ start: 2, end: pem.length - 2 }]);
		const open =
			"-----BEGIN EC KEY-----\nQUJDREVGR0hJSktMTU5P\nUFFSU1RVVldYWVo=\nnot base64 here!\nmore";
		expect(credentialRanges(open)).toEqual([{ start: 0, end: open.indexOf("\nnot") }]);
		const headered =
			"-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES\n\nQUJDREVGR0hJSktMTU5P\nend.";
		expect(credentialRanges(headered)).toEqual([{ start: 0, end: headered.indexOf("\nend.") }]);
		const escaped =
			'{"k":"-----BEGIN EC KEY-----\\nQUJDREVGR0hJSktMTU5P\\nUFFSU1RVVldYWVo=\\n","n":1}';
		const escapedRange = credentialRanges(escaped)[0];
		expect(escapedRange?.start).toBe(escaped.indexOf("-----BEGIN"));
		expect(escaped.slice(escapedRange?.end ?? 0)).toBe('\\n","n":1}');
		const two =
			"-----BEGIN A-----\nQUJD\n-----END A----- mid -----BEGIN B-----\nREVG\n-----END B-----";
		expect(credentialRanges(two)).toEqual([
			{ start: 0, end: two.indexOf(" mid") },
			{ start: two.indexOf("-----BEGIN B"), end: two.length },
		]);
	});
});

function luhnDigit(body: string): string {
	let sum = 0;
	let twice = true;
	for (let i = body.length - 1; i >= 0; i--) {
		let digit = body.charCodeAt(i) - 48;
		if (twice) {
			digit *= 2;
			if (digit > 9) digit -= 9;
		}
		sum += digit;
		twice = !twice;
	}
	return String((10 - (sum % 10)) % 10);
}

function ibanFor(country: string, bban: string): string {
	const rearranged = `${bban}${country}00`;
	let remainder = 0;
	for (const ch of rearranged) {
		const code = ch.charCodeAt(0);
		remainder = code >= 65 ? (remainder * 100 + code - 55) % 97 : (remainder * 10 + code - 48) % 97;
	}
	return `${country}${String(98 - remainder).padStart(2, "0")}${bban}`;
}

describe("identifier detection", () => {
	test("Luhn-valid card numbers of 13 to 19 digits are identifiers and corrupted ones are not", () => {
		fc.assert(
			fc.property(
				fc
					.array(fc.integer({ min: 0, max: 9 }), { minLength: 12, maxLength: 18 })
					.filter((d) => new Set(d).size > 1),
				fc.integer({ min: 1, max: 9 }),
				fc.boolean(),
				(digits, bump, spaced) => {
					const body = digits.join("");
					const valid = body + luhnDigit(body);
					const show = (number: string) =>
						spaced ? (number.match(/.{1,4}/gu) ?? []).join(" ") : number;
					expect(containsSecretOrIdentifier(`card ${show(valid)} end`)).toBe(true);
					const last = Number(valid.at(-1));
					const corrupt = valid.slice(0, -1) + String((last + bump) % 10);
					expect(containsSecretOrIdentifier(`card ${show(corrupt)} end`)).toBe(false);
				},
			),
			RUNS,
		);
		expect(containsSecretOrIdentifier("4111111111111111")).toBe(true);
		expect(containsSecretOrIdentifier("0000000000000")).toBe(false);
		expect(containsSecretOrIdentifier("411111111111")).toBe(false);
		expect(containsSecretOrIdentifier("ssn 123-45-6789")).toBe(true);
		expect(containsSecretOrIdentifier("ver 123-456-789")).toBe(false);
		expect(containsSecretOrIdentifier("password: hunter2")).toBe(true);
	});

	test("IBANs with a valid mod-97 checksum are identifiers and altered ones are not", () => {
		fc.assert(
			fc.property(
				fc.constantFrom("DE", "GB", "NL", "FR"),
				fc.array(fc.constantFrom(..."0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"), {
					minLength: 11,
					maxLength: 24,
				}),
				(country, chars) => {
					const iban = ibanFor(country, chars.join(""));
					expect(containsSecretOrIdentifier(`pay ${iban} now`)).toBe(true);
					const check = Number(iban.slice(2, 4));
					const altered = `${iban.slice(0, 2)}${String(check === 2 ? 3 : check - 1).padStart(2, "0")}${iban.slice(4)}`;
					expect(containsSecretOrIdentifier(`pay ${altered} now`)).toBe(false);
				},
			),
			RUNS,
		);
		expect(containsSecretOrIdentifier("GB82 WEST 1234 5698 7654 32")).toBe(true);
		expect(containsSecretOrIdentifier("GB82 WEST 1234 5698 7654 33")).toBe(false);
	});
});

describe("preview and path scrubbing", () => {
	test("action previews keep at most maxCodePoints whole code points after diagnostic scrubbing", () => {
		const redactor = createRedactor();
		fc.assert(
			fc.property(
				fc.string({ unit: "grapheme", maxLength: 30 }),
				fc.integer({ min: 0, max: 40 }),
				(text, max) => {
					const scrubbed = redactor.diagnostic(text);
					const points = Array.from(scrubbed);
					const result = scrubActionPreview(text, redactor, max);
					expect(result).toEqual(
						points.length <= max
							? { text: scrubbed, truncated: false }
							: { text: points.slice(0, max).join(""), truncated: true },
					);
					expect(redactor.scrubActionPreview(text, max)).toEqual(result);
				},
			),
			RUNS,
		);
		expect(Array.from(scrubActionPreview("x".repeat(600), redactor).text).length).toBe(512);
		expect(scrubActionPreview("x".repeat(512), redactor).truncated).toBe(false);
		expect(() => scrubActionPreview("x", redactor, -1)).toThrow(RangeError);
		expect(() => scrubActionPreview("x", redactor, 1.5)).toThrow(RangeError);
		expect(scrubActionPreview("ab", redactor, 0)).toEqual({ text: "", truncated: true });
	});

	test("home directories collapse to ~ while workspace-relative paths stay relative", () => {
		const nameArb = fc.string({
			unit: fc.constantFrom(..."abcxyz.-_"),
			minLength: 1,
			maxLength: 8,
		});
		const restArb = fc.array(
			fc.string({ unit: fc.constantFrom(..."abc.-"), minLength: 1, maxLength: 5 }),
			{ maxLength: 3 },
		);
		fc.assert(
			fc.property(fc.constantFrom("/Users/", "/home/"), nameArb, restArb, (root, name, rest) => {
				const suffix = rest.map((part) => `/${part}`).join("");
				expect(scrubHomePaths(`${root}${name}${suffix}`)).toBe(`~${suffix}`);
				expect(scrubHomePaths(`see "${root}${name}${suffix}" here`)).toBe(`see "~${suffix}" here`);
				expect(scrubHomePaths(`C:\\Users\\${name}\\x`)).toBe("~\\x");
			}),
			RUNS,
		);
		expect(scrubHomePaths("/Users/John Smith/Documents")).toBe("~/Documents");
		expect(scrubHomePaths("moved /Users/alice to /tmp/x")).toBe("moved ~ to /tmp/x");
		expect(scrubHomePaths("/home/alice for/x")).toBe("~ for/x");
		expect(scrubHomePaths("C:\\Users\\alice for\\x")).toBe("~ for\\x");
		expect(scrubHomePaths("C:\\\\Users\\\\alice\\\\x")).toBe("~\\\\x");
		expect(scrubHomePaths("C:\\Users\\alice")).toBe("~");
		expect(scrubHomePaths("/usr/local/bin")).toBe("/usr/local/bin");
		const redactor = createRedactor();
		expect(redactor.scrubPath("/srv/ws/src/a.ts", "/srv/ws")).toBe("src/a.ts");
		expect(redactor.scrubPath("/srv/ws", "/srv/ws")).toBe(".");
		expect(redactor.scrubPath("/Users/alice/ws2/a.ts", "/Users/alice/ws")).toBe("~/ws2/a.ts");
		expect(redactor.scrubPath("/srv/wsx/a.ts", "/srv/ws")).toBe("/srv/wsx/a.ts");
		expect(redactor.scrubPath("/srv/a.ts")).toBe("/srv/a.ts");
	});
});

describe("mail text", () => {
	test("one-time codes are masked next to their labels and standalone only in authentication mail", () => {
		const redactor = createRedactor();
		expect(redactor.scrubMailText("Your verification code is 482913.")).not.toContain("482913");
		expect(redactor.scrubMailText("482913 is your login code")).not.toContain("482913");
		expect(redactor.scrubMailText("Order 482913 shipped")).toContain("482913");
		expect(redactor.scrubMailText("Hello\n482913\nThanks", "Your sign-in code")).not.toContain(
			"482913",
		);
		expect(redactor.scrubMailText("Hello\n482913\nThanks", "Lunch")).toContain("482913");
		expect(redactor.scrubMailText("Hello\n  AB1-C2D  \nThanks", "verification code")).not.toContain(
			"AB1-C2D",
		);
		expect(redactor.scrubMailText("Hello\n123\nThanks", "verification code")).toContain("123");
		expect(
			redactor.scrubMailText("Reset: https://x.example/reset-password?u=1", "Hi"),
		).not.toContain("x.example");
		expect(redactor.scrubMailText("Docs: https://x.example/docs", "Hi")).toContain("x.example");
		expect(
			redactor.scrubMailText("Docs: https://x.example/docs", "Reset your password"),
		).not.toContain("x.example");
		fc.assert(
			fc.property(fc.integer({ min: 1000, max: 9_999_999_999 }), (code) => {
				expect(redactor.scrubMailText(`Your OTP: ${code}`)).not.toContain(String(code));
			}),
			{ numRuns: 50 },
		);
	});
});

describe("URL credential detection", () => {
	const isScheme = (c: string) => /^[A-Za-z0-9+.-]$/u.test(c);
	const isBoundary = (c: string) =>
		c <= " " || c === '"' || c === "'" || c === "<" || c === ">" || c === "`";

	function modelUrlRanges(text: string): { start: number; end: number }[] {
		const ranges: { start: number; end: number }[] = [];
		let pos = 0;
		for (;;) {
			const sep = text.indexOf("://", pos);
			if (sep === -1) return ranges;
			let start = sep;
			while (start > pos && sep - start < 16 && isScheme(text[start - 1] as string)) start--;
			if (start === sep) {
				pos = sep + 3;
				continue;
			}
			let end = sep + 3;
			while (end < text.length && !isBoundary(text[end] as string)) end++;
			const url = text.slice(sep + 3, end);
			const authority = url.split(/[/?#]/u)[0] as string;
			const at = authority.lastIndexOf("@");
			const colon = authority.indexOf(":");
			if (at > 0 && colon > 0 && colon < at) {
				ranges.push({ start: sep + 3, end: sep + 3 + at });
				pos = end;
				continue;
			}
			const scheme = text.slice(start, sep).toLowerCase();
			const rest = url.slice(authority.length);
			const host = /^(?:localhost|127\.0\.0\.1):([0-9]+)$/u.exec(authority.toLowerCase());
			if (scheme === "http" && rest.startsWith("/") && host !== null) {
				const query = rest.toLowerCase().slice(rest.indexOf("?") + 1);
				const hasParam =
					rest.includes("?") &&
					query
						.split("&")
						.some((part, index, parts) =>
							["code=", "state=", "token=", "access_token=", "id_token="].some(
								(param) =>
									part.startsWith(param) &&
									(part.length > param.length || index < parts.length - 1),
							),
						);
				if (hasParam) ranges.push({ start, end });
			}
			pos = end;
		}
	}

	const segmentArb = fc
		.record({
			prefix: fc.constantFrom("", " ", "x", '"', "(", "a1+.-", "é", "://"),
			scheme: fc.constantFrom(
				"",
				"http",
				"HTTP",
				"https",
				"git+ssh",
				"a.b-c",
				"s3",
				"x".repeat(15),
				"x".repeat(16),
				"y".repeat(17),
				"ht_tp",
				"ht@p",
			),
			authority: fc.constantFrom(
				"",
				"u:p@h",
				":p@h",
				"u:@h",
				"u@h",
				"u:p@h:1",
				"a:b:c@h",
				"u@p:h",
				"u:p@q@h",
				"localhost:8080",
				"LOCALHOST:1",
				"localhost:",
				"localhost:80a",
				"localhost",
				"127.0.0.1:1",
				"127.0.0.2:1",
			),
			path: fc.constantFrom("", "/", "/cb", "/u:p@h"),
			query: fc.constantFrom(
				"",
				"?",
				"?code=1",
				"?code=",
				"?code=&x",
				"?state=x&a=1",
				"?a=1&token=z",
				"?access_token=t",
				"?x=1&id_token=",
				"?codes=1",
				"?a&&state=1",
				"#?code=1",
			),
			suffix: fc.constantFrom("", " tail", '"', "<", ">", "`", "'", "\n", "\t"),
		})
		.map(
			({ prefix, scheme, authority, path, query, suffix }) =>
				`${prefix}${scheme}://${authority}${path}${query}${suffix}`,
		);

	test("userinfo and loopback OAuth callbacks are found exactly where the URL grammar says", () => {
		fc.assert(
			fc.property(
				fc.array(segmentArb, { minLength: 1, maxLength: 3 }),
				fc.constantFrom("", " ", "x"),
				(segments, glue) => {
					const text = segments.join(glue);
					expect(credentialRanges(text)).toEqual(modelUrlRanges(text));
				},
			),
			{ numRuns: 3000 },
		);
	});

	test("every ASCII character is classified as scheme or not, and as a URL boundary or not", () => {
		for (let code = 0; code < 128; code++) {
			const c = String.fromCharCode(code);
			for (const text of [
				`z${c}abc://u:p@h/x${c}y`,
				`${c}://u:p@h`,
				` ${c}http://localhost:1/?code=1 `,
				`http://u${c}:p@h`,
				`http://localhost:1/?code=1${c}x`,
				`http://localhost:1/?code=${c}`,
			]) {
				expect([code, text, credentialRanges(text)]).toEqual([code, text, modelUrlRanges(text)]);
			}
		}
	});
});
