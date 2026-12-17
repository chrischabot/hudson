import { base64UrlEncode } from "@hudson/protocol/crypto";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type {
	BindingRecord,
	CarrierAcceptance,
	CarrierPacket,
	ChannelAdapterService,
	HistoryMessage,
} from "../algebra.ts";
import { CarrierFailure } from "../algebra.ts";
import {
	channelProfile,
	formatCarrierMessage,
	outboundDisclosure,
	renderCardCopiesPlainText,
} from "../profiles.ts";
import { carrierHttpRequest, defaultFetch, type HttpCarrierAdapterOptions } from "./http.ts";
import {
	asObj,
	asStr,
	assertTransportMatchesRuntime,
	checkBindingGenerationForHttp,
	decodeUtf8Body,
	headerValue,
	parseJsonBody,
	utf8Encoder,
	verifyHmacHex,
} from "./shared.ts";

export function githubDisclosureFooter(markdown: string, threadLink?: string): string {
	const disclosure = outboundDisclosure("github") ?? "Posted by Hudson, an AI assistant.";
	const parts = [markdown.trim()];
	if (threadLink) parts.push(`[Open thread](${threadLink})`);
	if (!markdown.includes(disclosure)) parts.push(disclosure);
	return parts.filter(Boolean).join("\n\n");
}

function receiveGitHubPacket(
	binding: BindingRecord,
	packet: CarrierPacket,
): Effect.Effect<CarrierAcceptance, CarrierFailure> {
	return Effect.gen(function* () {
		yield* assertTransportMatchesRuntime(binding, packet);
		const secret = binding.credentials.webhookSecret ?? "";
		const sig = headerValue(packet.headers, "x-hub-signature-256") ?? "";
		if (!sig.startsWith("sha256=") || !verifyHmacHex(secret, packet.body, sig.slice(7))) {
			return yield* Effect.fail(
				new CarrierFailure({
					code: "invalid_signature",
					message: "Invalid GitHub webhook HMAC-SHA256 signature",
					platform: "github",
					statusCode: 401,
				}),
			);
		}
		const eventType = headerValue(packet.headers, "x-github-event") ?? "";
		const text = yield* decodeUtf8Body("github", packet.body);
		const payload = yield* parseJsonBody("github", text);
		if (eventType === "ping") {
			return {
				kind: "handshake" as const,
				response: { status: 200, body: "pong" },
				challengeId: asStr(payload.zen) ?? "ping",
			};
		}
		const expectedInstall = binding.credentials.installationId;
		const gotInstall =
			asObj(payload.installation)?.id !== undefined
				? String(asObj(payload.installation)?.id)
				: undefined;
		// invariant(AD-32): GitHub installation fence fails closed when expected installationId is missing or mismatched
		if (expectedInstall && gotInstall !== expectedInstall) {
			return yield* Effect.fail(
				new CarrierFailure({
					code: "rejected",
					message: `GitHub installation ${gotInstall ?? "missing"} does not match binding ${expectedInstall}`,
					platform: "github",
					statusCode: 403,
				}),
			);
		}
		const repo = asStr(asObj(payload.repository)?.full_name) ?? "";
		const comment = asObj(payload.comment);
		const issue = asObj(payload.issue) ?? asObj(payload.pull_request);
		const sender = asObj(payload.sender);
		const issueNum = issue?.number !== undefined ? String(issue.number) : "";
		if (!repo || !issueNum) {
			return { kind: "ignored" as const, reason: "github_non_thread_event" };
		}
		const bodyText = asStr(comment?.body) ?? asStr(issue?.body) ?? "";
		const botLogin = (binding.credentials.botLogin ?? "hudson-bot").toLowerCase();
		const addressed = bodyText.toLowerCase().includes(`@${botLogin}`);
		const deliveryId =
			headerValue(packet.headers, "x-github-delivery") ??
			String(comment?.id ?? issue?.id ?? packet.receivedAt);
		const conversationId = `github:${repo}#${issueNum}`;
		return {
			kind: "messages" as const,
			messages: [
				{
					kind: "message",
					platform: "github",
					platformMessageId: deliveryId,
					conversationId,
					channelId: `github:${repo}`,
					userId: asStr(sender?.login) ?? null,
					displayName: asStr(sender?.login),
					bot: sender?.type === "Bot",
					direct: false,
					addressed,
					text: bodyText,
					attachments: [],
					receivedAt: packet.receivedAt,
					rawEventType: eventType,
				},
			],
		};
	});
}

function parseGitHubConversation(conversation: string): {
	readonly owner: string;
	readonly repo: string;
	readonly issueNumber: string;
} | null {
	const match = /^github:([^/#]+)\/([^#]+)#(\d+)$/u.exec(conversation);
	if (!match?.[1] || !match[2] || !match[3]) return null;
	return { owner: match[1], repo: match[2], issueNumber: match[3] };
}

const GITHUB_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1_000;
const GITHUB_DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1_000;

function decodeBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
	const binary = globalThis.atob(b64);
	const out = new Uint8Array(new ArrayBuffer(binary.length));
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

function encodeDerLength(length: number): readonly number[] {
	if (length < 0x80) return [length];
	const octets: number[] = [];
	let remaining = length;
	while (remaining > 0) {
		octets.unshift(remaining & 0xff);
		remaining >>>= 8;
	}
	return [0x80 | octets.length, ...octets];
}

function wrapPkcs1AsPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
	const version = [0x02, 0x01, 0x00];
	const rsaAlgId = [
		0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
	];
	const octetHeader = [0x04, ...encodeDerLength(pkcs1.byteLength)];
	const innerLen = version.length + rsaAlgId.length + octetHeader.length + pkcs1.byteLength;
	const seqHeader = [0x30, ...encodeDerLength(innerLen)];
	const out = new Uint8Array(new ArrayBuffer(seqHeader.length + innerLen));
	let offset = 0;
	out.set(seqHeader, offset);
	offset += seqHeader.length;
	out.set(version, offset);
	offset += version.length;
	out.set(rsaAlgId, offset);
	offset += rsaAlgId.length;
	out.set(octetHeader, offset);
	offset += octetHeader.length;
	out.set(pkcs1, offset);
	return out;
}

function parseGitHubPrivateKeyPem(pem: string): Uint8Array<ArrayBuffer> | null {
	const pkcs8Match = /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/u.exec(pem);
	if (pkcs8Match?.[1]) {
		const cleaned = pkcs8Match[1].replace(/\s+/gu, "");
		if (!cleaned) return null;
		return decodeBase64ToBytes(cleaned);
	}
	const pkcs1Match = /-----BEGIN RSA PRIVATE KEY-----([\s\S]+?)-----END RSA PRIVATE KEY-----/u.exec(
		pem,
	);
	if (pkcs1Match?.[1]) {
		const cleaned = pkcs1Match[1].replace(/\s+/gu, "");
		if (!cleaned) return null;
		return wrapPkcs1AsPkcs8(decodeBase64ToBytes(cleaned));
	}
	return null;
}

function importGitHubAppPrivateKey(pem: string): Effect.Effect<CryptoKey, CarrierFailure> {
	return Effect.tryPromise({
		try: async () => {
			const pkcs8 = parseGitHubPrivateKeyPem(pem);
			if (!pkcs8) {
				throw new CarrierFailure({
					code: "rejected",
					message: "GitHub App privateKey must be a valid PKCS#8 or PKCS#1 RSA PEM",
					platform: "github",
				});
			}
			return await globalThis.crypto.subtle.importKey(
				"pkcs8",
				pkcs8,
				{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
				false,
				["sign"],
			);
		},
		catch: (error) =>
			error instanceof CarrierFailure
				? error
				: new CarrierFailure({
						code: "rejected",
						message: "Failed to import GitHub App RSA private key",
						platform: "github",
					}),
	});
}

function signGitHubAppJwt(
	appId: string,
	privateKey: CryptoKey,
	nowMs: number,
): Effect.Effect<string, CarrierFailure> {
	return Effect.tryPromise({
		try: async () => {
			const nowSec = Math.floor(nowMs / 1_000);
			const headerB64 = base64UrlEncode(
				utf8Encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })),
			);
			const payloadB64 = base64UrlEncode(
				utf8Encoder.encode(
					JSON.stringify({
						iss: appId,
						iat: nowSec - 60,
						exp: nowSec + 540,
					}),
				),
			);
			const signingInput = `${headerB64}.${payloadB64}`;
			const signature = await globalThis.crypto.subtle.sign(
				{ name: "RSASSA-PKCS1-v1_5" },
				privateKey,
				utf8Encoder.encode(signingInput),
			);
			return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
		},
		catch: () =>
			new CarrierFailure({
				code: "unavailable",
				message: "Failed to sign GitHub App JWT",
				platform: "github",
			}),
	});
}

interface CachedGitHubToken {
	readonly token: string;
	readonly expiresAtMs: number;
}

export function makeGitHubAdapter(
	binding: BindingRecord,
	options?: HttpCarrierAdapterOptions,
): ChannelAdapterService {
	const profile = channelProfile("github");
	const fetchImpl = options?.fetch ?? defaultFetch();
	const base = (options?.apiBaseUrl ?? "https://api.github.com").replace(/\/$/u, "");
	const staticToken =
		binding.credentials.installationToken?.trim() || binding.credentials.accessToken?.trim() || "";
	const appId = binding.credentials.appId?.trim() || "";
	const installationId = binding.credentials.installationId?.trim() || "";
	const privateKeyPem = binding.credentials.privateKey ?? "";

	let importedKey: CryptoKey | null = null;
	let cachedToken: CachedGitHubToken | null = null;
	let inFlightRefresh: Deferred.Deferred<CachedGitHubToken, CarrierFailure> | null = null;

	// invariant(AD-32): GitHub App privateKey is only used to sign RS256 JWTs for installation token exchange and never sent as a Bearer token
	const resolveGitHubToken = (): Effect.Effect<string, CarrierFailure> =>
		Effect.gen(function* () {
			if (staticToken) {
				return staticToken;
			}
			if (!privateKeyPem.trim()) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "rejected",
						message: "GitHub binding missing installationToken, accessToken, or privateKey",
						platform: "github",
					}),
				);
			}
			if (!appId || !installationId) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "rejected",
						message: "GitHub App authentication requires appId, installationId, and privateKey",
						platform: "github",
					}),
				);
			}

			const nowMs = yield* Clock.currentTimeMillis;
			if (cachedToken && nowMs + GITHUB_TOKEN_REFRESH_MARGIN_MS < cachedToken.expiresAtMs) {
				return cachedToken.token;
			}

			if (inFlightRefresh) {
				const shared = yield* Deferred.await(inFlightRefresh);
				return shared.token;
			}

			const deferred = yield* Deferred.make<CachedGitHubToken, CarrierFailure>();
			inFlightRefresh = deferred;

			const refreshEffect = Effect.gen(function* () {
				const key = importedKey ?? (yield* importGitHubAppPrivateKey(privateKeyPem));
				importedKey = key;
				const jwtNowMs = yield* Clock.currentTimeMillis;
				const jwt = yield* signGitHubAppJwt(appId, key, jwtNowMs);
				const { json } = yield* carrierHttpRequest({
					platform: "github",
					fetchImpl,
					url: `${base}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
					init: {
						method: "POST",
						headers: {
							authorization: `Bearer ${jwt}`,
							accept: "application/vnd.github+json",
							"x-github-api-version": "2022-11-28",
						},
					},
					mutating: false,
				});
				const exchanged = asStr(json.token);
				if (!exchanged) {
					return yield* Effect.fail(
						new CarrierFailure({
							code: "unavailable",
							message: "GitHub installation access_tokens response missing token",
							platform: "github",
						}),
					);
				}
				const parsedExp = asStr(json.expires_at)
					? Date.parse(asStr(json.expires_at) ?? "")
					: Number.NaN;
				const expiresAtMs = Number.isFinite(parsedExp)
					? parsedExp
					: jwtNowMs + GITHUB_DEFAULT_TOKEN_TTL_MS;
				const entry: CachedGitHubToken = { token: exchanged, expiresAtMs };
				cachedToken = entry;
				return entry;
			}).pipe(
				Effect.onExit((exit) =>
					Effect.sync(() => {
						if (inFlightRefresh === deferred) {
							inFlightRefresh = null;
						}
					}).pipe(
						Effect.andThen(
							Exit.isSuccess(exit)
								? Deferred.succeed(deferred, exit.value)
								: Deferred.fail(
										deferred,
										(() => {
											const failed = Cause.findErrorOption(exit.cause);
											if (failed._tag === "Some") return failed.value;
											return new CarrierFailure({
												code: "unavailable",
												message: "GitHub installation token refresh interrupted before completion",
												platform: "github",
											});
										})(),
									),
						),
					),
				),
			);

			const entry = yield* refreshEffect;
			return entry.token;
		});

	const callGitHub = (
		method: "GET" | "POST" | "PATCH",
		path: string,
		body?: Record<string, unknown>,
		causeId?: string,
	) =>
		Effect.gen(function* () {
			const token = yield* resolveGitHubToken();
			return yield* carrierHttpRequest({
				platform: "github",
				fetchImpl,
				url: `${base}${path}`,
				init: {
					method,
					headers: {
						authorization: `Bearer ${token}`,
						accept: "application/vnd.github+json",
						"x-github-api-version": "2022-11-28",
						...(body ? { "content-type": "application/json" } : {}),
					},
					...(body ? { body: JSON.stringify(body) } : {}),
				},
				mutating: method !== "GET",
				...(causeId ? { causeId } : {}),
			});
		});

	const fetchComments = (conversation: string, limit: number) =>
		Effect.gen(function* () {
			const parsed = parseGitHubConversation(conversation);
			if (!parsed) {
				return yield* Effect.fail(
					new CarrierFailure({
						code: "rejected",
						message: `Invalid GitHub conversation identifier: ${conversation}`,
						platform: "github",
					}),
				);
			}
			const { json } = yield* callGitHub(
				"GET",
				`/repos/${parsed.owner}/${parsed.repo}/issues/${parsed.issueNumber}/comments?per_page=${Math.min(100, Math.max(1, limit))}`,
			);
			const list = Array.isArray(json.data) ? json.data : [];
			const botLogin = (binding.credentials.botLogin ?? "").toLowerCase();
			const messages: HistoryMessage[] = list.flatMap((entry) => {
				const c = asObj(entry);
				if (!c) return [];
				const user = asObj(c.user);
				const login = asStr(user?.login) ?? "";
				const at = asStr(c.created_at) ? Date.parse(asStr(c.created_at) ?? "") : 0;
				return [
					{
						id: c.id !== undefined ? String(c.id) : "",
						threadId: conversation,
						channelId: `github:${parsed.owner}/${parsed.repo}`,
						authorId: login,
						author: login,
						text: asStr(c.body) ?? "",
						at: Number.isFinite(at) ? at : 0,
						isMe: Boolean(botLogin && login.toLowerCase() === botLogin) || user?.type === "Bot",
					},
				];
			});
			return { messages };
		});

	return {
		platform: "github",
		bindingId: binding.bindingId,
		generation: binding.generation,
		profile,
		receive: (packet) =>
			checkBindingGenerationForHttp(binding, packet.bindingId, packet.generation).pipe(
				Effect.flatMap(() => receiveGitHubPacket(binding, packet)),
			),
		perform: (operation) =>
			Effect.gen(function* () {
				yield* checkBindingGenerationForHttp(binding, operation.bindingId, operation.generation);
				switch (operation.kind) {
					case "openDM":
					case "template":
					case "open":
					case "delta":
					case "close":
						return yield* Effect.fail(
							new CarrierFailure({
								code: "unsupported",
								message: `GitHub does not support ${operation.kind}`,
								platform: "github",
							}),
						);
					case "history": {
						const hist = yield* fetchComments(operation.conversation, operation.options.limit);
						return { kind: "history", messages: hist.messages } as const;
					}
					case "edit": {
						const parsed = parseGitHubConversation(operation.conversation);
						if (!parsed) {
							return yield* Effect.fail(
								new CarrierFailure({
									code: "rejected",
									message: `Invalid GitHub conversation identifier: ${operation.conversation}`,
									platform: "github",
								}),
							);
						}
						yield* callGitHub(
							"PATCH",
							`/repos/${parsed.owner}/${parsed.repo}/issues/comments/${encodeURIComponent(operation.id)}`,
							{ body: operation.markdown },
							operation.cause,
						);
						return { kind: "sent", ids: [operation.id] } as const;
					}
					case "post":
					case "cards":
					case "card": {
						const parsed = parseGitHubConversation(operation.conversation);
						if (!parsed) {
							return yield* Effect.fail(
								new CarrierFailure({
									code: "rejected",
									message: `Invalid GitHub conversation identifier: ${operation.conversation}`,
									platform: "github",
								}),
							);
						}
						const rawText =
							operation.kind === "post"
								? operation.markdown
								: renderCardCopiesPlainText(
										operation.kind === "cards" ? operation.copies : [operation.copy],
										operation.notice,
									);
						const chunks = formatCarrierMessage("github", rawText);
						const parts = chunks.length > 0 ? chunks : [rawText];
						const ids: string[] = [];
						for (const part of parts) {
							const { json } = yield* callGitHub(
								"POST",
								`/repos/${parsed.owner}/${parsed.repo}/issues/${parsed.issueNumber}/comments`,
								{ body: part },
								operation.cause,
							);
							if (json.id !== undefined) ids.push(String(json.id));
						}
						return { kind: "sent", ids } as const;
					}
				}
			}),
		reconcile: (reservation) =>
			Effect.gen(function* () {
				yield* checkBindingGenerationForHttp(
					binding,
					reservation.bindingId,
					reservation.generation,
				);
				const hist = yield* fetchComments(reservation.conversation, 30);
				const found = hist.messages.filter(
					(m) =>
						m.isMe &&
						m.at >= Math.floor(reservation.sinceMs / 1_000) * 1_000 &&
						reservation.expectedText !== undefined &&
						m.text.includes(reservation.expectedText),
				);
				if (found.length > 0) {
					return { kind: "confirmed_sent", ids: found.map((m) => m.id) } as const;
				}
				return { kind: "unknown", reason: "no_matching_github_comment" } as const;
			}),
	};
}
