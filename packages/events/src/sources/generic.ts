import {
	type CryptoBytes,
	constantTimeEqual,
	derivedKey,
	hexDecode,
	hexEncode,
	hmacSha256,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import type { Severity } from "../wire.ts";
import { decodeStrictBase64, malformedError, utf8Encoder, utf8LossyDecoder } from "./core.ts";
import {
	asObject,
	fresh,
	noHandshake,
	requiredText,
	signedBody,
	stringField,
	timestampMs,
	typedFields,
	urgencyFor,
} from "./helpers.ts";
import type { IngressRequest, SourceEvent, SourceModule, VerifiedSource } from "./types.ts";

async function genericId(req: IngressRequest, auth: VerifiedSource): Promise<string> {
	const header = stringField(auth.config.idHeader);
	const supplied = header ? req.headers.get(header) : null;
	return supplied || hexEncode(sha256(req.body));
}

function genericEvent(req: IngressRequest, externalId: string, defaultType: string): SourceEvent {
	const body = req.json();
	const type = stringField(body.type) || defaultType;
	return {
		type,
		externalId,
		title: stringField(body.title ?? body.subject),
		entity: stringField(body.entity ?? body.subjectId),
		actor: stringField(body.sender ?? body.actor),
		occurredAt: timestampMs(body.time),
		typed: typedFields({
			type,
			entity: body.entity,
			subject: body.subjectId,
			senderName: body.senderName,
			build: body.build,
		}),
	};
}

const genericBase = {
	successStatus: 202,
	handshake: noHandshake,
	async identity(req: IngressRequest, auth: VerifiedSource) {
		const deliveryId = await genericId(req, auth);
		const bodyDigest = hexEncode(sha256(req.body));
		return deliveryId === bodyDigest
			? { deliveryId }
			: { deliveryId, extraKeys: [`body:${bodyDigest}`] };
	},
	async normalise(req: IngressRequest, auth: VerifiedSource) {
		return [genericEvent(req, await genericId(req, auth), "webhook.event")];
	},
	fingerprint(d: SourceEvent) {
		return `webhook:${d.type}:${d.entity ?? d.externalId}`;
	},
	severity(): Severity {
		return 1;
	},
	urgency: urgencyFor,
	title(d: SourceEvent) {
		return d.title || d.type;
	},
	resolves() {
		return null;
	},
} satisfies Omit<SourceModule, "provider" | "verify">;

export const token = {
	...genericBase,
	provider: "token",
	async verify(_req, auth, signal) {
		signal.throwIfAborted();
		return auth.verifiedUrlToken === true;
	},
} satisfies SourceModule;

function decodeSignatureBytes(value: string, encoding: unknown): CryptoBytes | null {
	try {
		if (encoding === "base64") return decodeStrictBase64(value);
		if (encoding === "hex" || encoding === undefined) return hexDecode(value);
	} catch {
		return null;
	}
	return null;
}

export const genericHmac = {
	...genericBase,
	provider: "generic_hmac",
	async verify(req, auth, signal) {
		signal.throwIfAborted();
		const header = stringField(auth.config.header);
		const value = header ? req.headers.get(header) : null;
		const prefix = stringField(auth.config.prefix) ?? "";
		if (!value?.startsWith(prefix) || !auth.secret.length) return false;
		const stampHeader = stringField(auth.config.timestampHeader);
		if (stampHeader) {
			const stamp = req.headers.get(stampHeader);
			if (
				!stamp ||
				!/^\d+$/u.test(stamp) ||
				!fresh(req.receivedAt, Number(stamp) * 1000, 300_000)
			) {
				return false;
			}
		}
		const sig = decodeSignatureBytes(value.slice(prefix.length), auth.config.encoding);
		if (!sig) return false;
		const algorithm = String(auth.config.algorithm ?? "sha256")
			.toLowerCase()
			.replaceAll("-", "");
		if (algorithm === "sha256") {
			return constantTimeEqual(hmacSha256(auth.secret, req.body), sig);
		}
		const hash = algorithm === "sha512" ? "SHA-512" : algorithm === "sha384" ? "SHA-384" : null;
		if (!hash) return false;
		const key = await crypto.subtle.importKey("raw", auth.secret, { name: "HMAC", hash }, false, [
			"verify",
		]);
		return crypto.subtle.verify("HMAC", key, sig, req.body);
	},
} satisfies SourceModule;

export const eventbridge = {
	...genericBase,
	provider: "eventbridge",
	successStatus: 200,
	async verify(req, auth, signal) {
		signal.throwIfAborted();
		const header = stringField(auth.config.header);
		const value = header ? req.headers.get(header) : null;
		return Boolean(
			value && auth.secret.length && constantTimeEqual(utf8Encoder.encode(value), auth.secret),
		);
	},
	identity(req) {
		return { deliveryId: requiredText(req.json().id, "EventBridge id") };
	},
	normalise(req) {
		const envelope = req.json();
		const detail = asObject(envelope.detail);
		const type = requiredText(envelope["detail-type"], "EventBridge detail-type");
		return [
			{
				type,
				externalId: requiredText(envelope.id, "EventBridge id"),
				title: type,
				entity: stringField(detail.resource ?? envelope.source),
				occurredAt: timestampMs(envelope.time),
				typed: typedFields({
					source: envelope.source,
					region: envelope.region,
					state: asObject(detail.state).value,
				}),
			},
		];
	},
	fingerprint(d) {
		return `eventbridge:${d.entity ?? d.externalId}:${d.type}`;
	},
} satisfies SourceModule;

async function verifyStandardWebhook(
	req: IngressRequest,
	auth: VerifiedSource,
	signal: AbortSignal,
): Promise<boolean> {
	signal.throwIfAborted();
	const id = req.headers.get("webhook-id");
	const ts = req.headers.get("webhook-timestamp");
	const sig = req.headers.get("webhook-signature");
	if (
		!id ||
		!ts ||
		!sig ||
		!/^\d+$/u.test(ts) ||
		!fresh(req.receivedAt, Number(ts) * 1000, 300_000)
	) {
		return false;
	}
	const encoded = utf8LossyDecoder.decode(auth.secret);
	const key = encoded.startsWith("whsec_")
		? decodeSignatureBytes(encoded.slice(6), "base64")
		: auth.secret;
	if (!key?.length) return false;
	const expected = hmacSha256(key, signedBody(`${id}.${ts}.`, req.body));
	for (const signature of sig.split(/\s+/u)) {
		if (!signature.startsWith("v1,")) continue;
		const offered = decodeSignatureBytes(signature.slice(3), "base64");
		if (offered && constantTimeEqual(expected, offered)) return true;
	}
	return false;
}

export const stdwebhooks = {
	...genericBase,
	provider: "stdwebhooks",
	successStatus: 200,
	verify: verifyStandardWebhook,
	identity(req) {
		return { deliveryId: requiredText(req.headers.get("webhook-id"), "webhook-id") };
	},
	normalise(req) {
		return [
			genericEvent(req, requiredText(req.headers.get("webhook-id"), "webhook-id"), "webhook.event"),
		];
	},
} satisfies SourceModule;

async function verifyMcp(
	req: IngressRequest,
	auth: VerifiedSource,
	signal: AbortSignal,
): Promise<boolean> {
	const expected = stringField(auth.config.subscriptionId);
	let supplied: unknown;
	try {
		supplied = req.json().eventId;
	} catch {
		return false;
	}
	if (supplied !== undefined && supplied !== req.headers.get("webhook-id")) return false;
	return Boolean(
		!auth.config.pendingSubscription &&
			expected &&
			req.headers.get("x-mcp-subscription-id") === expected &&
			(await verifyStandardWebhook(req, auth, signal)),
	);
}

export const mcpEvents = {
	...stdwebhooks,
	provider: "mcp_events",
	verify: verifyMcp,
	async handshake(req, auth, signal) {
		let body: Record<string, unknown>;
		try {
			body = req.json();
		} catch {
			return null;
		}
		if (body.type !== "verification") return null;
		const id = req.headers.get("x-mcp-subscription-id");
		if (typeof body.challenge !== "string" || !body.challenge.length || !id || !id.trim()) {
			return new Response(null, { status: 401 });
		}
		const accepted =
			typeof auth.config.pendingSubscription === "string"
				? await verifyStandardWebhook(req, auth, signal)
				: await verifyMcp(req, auth, signal);
		if (!accepted) return new Response(null, { status: 401 });
		return Response.json({ challenge: requiredText(body.challenge, "MCP challenge") });
	},
	normalise(req, auth) {
		const body = req.json();
		const type = requiredText(body.type ?? body.name, "MCP event type");
		const externalId = requiredText(body.eventId ?? req.headers.get("webhook-id"), "MCP event id");
		const server =
			stringField(auth.config.server) ??
			requiredText(req.headers.get("x-mcp-subscription-id"), "MCP subscription");
		const name = stringField(body.name) ?? type;
		const payload = asObject(body.data ?? body.payload);
		const entityKey = stringField(auth.config.entityKey);
		return [
			{
				type,
				externalId,
				sourceKind: type === "gap" || type === "terminated" ? "control" : "mcp",
				occurredAt: timestampMs(body.timestamp),
				...(typeof body.cursor === "string" ? { sourceCursor: body.cursor } : {}),
				entity: entityKey ? stringField(payload[entityKey]) : undefined,
				title: stringField(body.title) ?? name,
				typed: typedFields({ server, name, uri: payload.uri }),
			},
		];
	},
	fingerprint(d) {
		return `mcp:${d.typed.server}:${d.typed.name}:${d.entity ?? d.externalId}`;
	},
} satisfies SourceModule;

function graphItems(req: IngressRequest) {
	const items = req.json().value;
	if (!Array.isArray(items) || !items.length) throw malformedError("expected Graph notifications");
	return items.map(asObject);
}

function graphKey(item: Record<string, unknown>): string {
	const id = requiredText(asObject(item.resourceData).id ?? item.resource, "Graph resource");
	return derivedKey(
		id,
		requiredText(item.changeType, "Graph changeType"),
		requiredText(item.subscriptionExpirationDateTime, "Graph expiration"),
	);
}

export const graph = {
	...genericBase,
	provider: "graph",
	handshake(req) {
		const challenge = req.url.searchParams.get("validationToken");
		return challenge === null
			? null
			: new Response(challenge, { headers: { "content-type": "text/plain; charset=utf-8" } });
	},
	async verify(req, auth, signal) {
		signal.throwIfAborted();
		if (!auth.secret.length) return false;
		let items: Record<string, unknown>[];
		try {
			items = graphItems(req);
		} catch {
			return false;
		}
		return items.every(
			(item) =>
				typeof item.clientState === "string" &&
				constantTimeEqual(utf8Encoder.encode(item.clientState), auth.secret) &&
				(timestampMs(item.subscriptionExpirationDateTime) ?? 0) >= req.receivedAt,
		);
	},
	identity(req) {
		const keys = graphItems(req).map(graphKey);
		return { deliveryId: derivedKey(...keys), extraKeys: keys };
	},
	normalise(req) {
		return graphItems(req).map((item) => {
			const entity = requiredText(item.resource, "Graph resource");
			const type = `graph.${requiredText(item.changeType, "Graph changeType")}`;
			const stripped: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(item)) {
				if (k !== "clientState") stripped[k] = v;
			}
			return {
				externalId: graphKey(item),
				type,
				entity,
				title: `${type} ${entity}`,
				typed: typedFields({
					resource: entity,
					changeType: item.changeType,
					subscriptionId: item.subscriptionId,
				}),
				payload: toOwnedBytes(utf8Encoder.encode(JSON.stringify(stripped))),
			};
		});
	},
	fingerprint(d) {
		return `graph:${d.entity}:${d.type}`;
	},
} satisfies SourceModule;
