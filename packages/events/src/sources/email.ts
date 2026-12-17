import { type CryptoBytes, hexEncode, sha256, toOwnedBytes } from "@hudson/protocol/crypto";
import type { Email } from "postal-mime";
import type { Severity } from "../wire.ts";
import { utf8Encoder } from "./core.ts";
import {
	ingressRequest,
	noHandshake,
	sliceCodeUnitsWellFormed,
	timestampMs,
	urgencyFor,
} from "./helpers.ts";
import type { IngressRequest, SourceModule } from "./types.ts";

export interface EmailRoutingEnvelope {
	readonly from: string;
	readonly to: string;
	readonly headers: Headers;
}

type MailAuthMethod = "spf" | "dkim" | "dmarc";

type MailAuthClaims = Record<MailAuthMethod, string[]>;

interface EmailReceipt {
	readonly from: string;
	readonly to: string;
	readonly claims: MailAuthClaims;
}

const emailReceipts = new WeakMap<IngressRequest, EmailReceipt>();

const emailParsedCache = new WeakMap<
	IngressRequest,
	Promise<{ readonly message: Email; readonly digest: string }>
>();

async function parseMailMime(
	input: Parameters<typeof import("postal-mime").default.parse>[0],
	options: Parameters<typeof import("postal-mime").default.parse>[1],
	signal: AbortSignal,
): Promise<Email> {
	signal.throwIfAborted();
	const { default: PostalMime } = await import("postal-mime");
	signal.throwIfAborted();
	return PostalMime.parse(input, options);
}

function mailClaimsFromReceiver(value: string | null, authority: string | null): MailAuthClaims {
	const claims: MailAuthClaims = { spf: [], dkim: [], dmarc: [] };
	let clean = "";
	let comment = 0;
	let quoted = false;
	let escaped = false;
	for (const ch of value ?? "") {
		if (escaped) {
			escaped = false;
			continue;
		}
		if ((comment || quoted) && ch === "\\") {
			escaped = true;
			continue;
		}
		if (!quoted && ch === "(") {
			comment++;
			continue;
		}
		if (comment) {
			if (ch === ")") comment--;
			continue;
		}
		if (ch === '"') {
			quoted = !quoted;
			clean += " ";
			continue;
		}
		if (quoted) continue;
		if (ch === ",") break;
		clean += ch;
	}
	const [server, ...parts] = clean.split(";");
	const id = /^(\S+)(?:\s+\d+)?$/u.exec(server?.trim() ?? "")?.[1];
	if (!authority || id?.toLowerCase() !== authority.toLowerCase()) return claims;
	for (const part of parts) {
		const match = /^\s*(spf|dkim|dmarc)(?:\/\d+)?\s*=\s*([a-z][\w-]*)\b/iu.exec(part);
		const method = match?.[1]?.toLowerCase();
		const result = match?.[2]?.toLowerCase();
		if ((method === "spf" || method === "dkim" || method === "dmarc") && result) {
			claims[method].push(result);
		}
	}
	return claims;
}

function mailboxSourceRequest(
	message: EmailRoutingEnvelope,
	raw: CryptoBytes,
	receivedAt: number,
	authenticationAuthority: string | null,
): IngressRequest {
	const request = ingressRequest(
		new Request("https://hudson.invalid/email", { method: "POST" }),
		raw,
		receivedAt,
	);
	emailReceipts.set(request, {
		from: message.from,
		to: message.to,
		claims: mailClaimsFromReceiver(
			message.headers.get("Authentication-Results"),
			authenticationAuthority,
		),
	});
	return request;
}

export function emailRoutingRequest(
	message: EmailRoutingEnvelope,
	raw: CryptoBytes,
	receivedAt: number,
): IngressRequest {
	return mailboxSourceRequest(message, raw, receivedAt, "mx.cloudflare.net");
}

function requireEmailReceipt(request: IngressRequest): EmailReceipt {
	const receipt = emailReceipts.get(request);
	if (!receipt) throw new TypeError("Email Routing receipt required");
	return receipt;
}

function parseEmailRequest(request: IngressRequest, signal: AbortSignal) {
	signal.throwIfAborted();
	requireEmailReceipt(request);
	let work = emailParsedCache.get(request);
	if (!work) {
		work = parseMailMime(request.body, { forceRfc822Attachments: true }, signal).then(
			(message) => ({
				message,
				digest: `sha256:${hexEncode(sha256(request.body))}`,
			}),
		);
		emailParsedCache.set(request, work);
	}
	return work;
}

function firstMessageId(input: string | undefined): string | undefined {
	return input?.match(/<[^<>\s]+>/u)?.[0] ?? input?.trim().split(/\s+/u)[0];
}

export const email = {
	provider: "email",
	successStatus: 202,
	handshake: noHandshake,
	async verify(request, _auth, signal) {
		signal.throwIfAborted();
		return emailReceipts.has(request);
	},
	async identity(request, _auth, signal) {
		const { message, digest } = await parseEmailRequest(request, signal);
		return message.messageId
			? { deliveryId: message.messageId, extraKeys: [digest] }
			: { deliveryId: digest };
	},
	async normalise(request, auth, signal) {
		const { message, digest } = await parseEmailRequest(request, signal);
		const receipt = requireEmailReceipt(request);
		const externalId = message.messageId ?? digest;
		const listHeader = message.headers.find((header) => header.key === "list-id")?.value;
		const listId = listHeader?.match(/<([^<>]+)>/u)?.[1]?.trim() ?? listHeader?.trim();
		const root =
			firstMessageId(message.references) || firstMessageId(message.inReplyTo) || externalId;
		const preview = [...sliceCodeUnitsWellFormed(message.text ?? message.html ?? "", 4002)]
			.slice(0, 2000)
			.join("");
		const attachments = message.attachments.map(({ content, ...metadata }) => ({
			...metadata,
			bytes: typeof content === "string" ? utf8Encoder.encode(content).length : content.byteLength,
		}));
		const payload =
			auth.config.fullBodies === true
				? request.body
				: toOwnedBytes(
						utf8Encoder.encode(
							JSON.stringify({
								headers: message.headers.map((h) => [h.originalKey, h.value]),
								preview,
								attachments,
								envelope: { from: receipt.from, to: receipt.to },
								authentication: receipt.claims,
							}),
						),
					);
		signal.throwIfAborted();
		return [
			{
				type: "email.received",
				externalId,
				title: message.subject ?? `Mail from ${receipt.from}`,
				actor: receipt.from,
				entity: listId || root,
				sourceKind: "email" as const,
				occurredAt: timestampMs(message.date),
				payload,
				typed: {
					groupKind: listId ? "list" : "thread",
					attachmentCount: attachments.length,
					spf: [...new Set(receipt.claims.spf)].join(",") || "unknown",
					dkim: [...new Set(receipt.claims.dkim)].join(",") || "unknown",
					dmarc: [...new Set(receipt.claims.dmarc)].join(",") || "unknown",
				},
			},
		];
	},
	fingerprint: (event) => `mail:${event.typed.groupKind}:${event.entity}`,
	severity: (): Severity => 1,
	urgency: urgencyFor,
	title: (event) => event.title ?? "Email received",
	resolves: () => null,
} satisfies SourceModule;
