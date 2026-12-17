import { constantTimeEqual, toOwnedBytes } from "@hudson/protocol/crypto";
import {
	createLocalJWKSet,
	decodeProtectedHeader,
	importX509,
	type JWK,
	errors as joseErrors,
	jwtVerify,
} from "jose";
import type { Severity } from "../wire.ts";
import {
	decodeLooseBase64,
	decodeStrictBase64,
	parseUrlSafe,
	utf8Decoder,
	utf8Encoder,
} from "./core.ts";
import {
	asObject,
	fresh,
	noHandshake,
	requiredText,
	stringField,
	timestampMs,
	typedFields,
	urgencyFor,
} from "./helpers.ts";
import { logTemplateHash } from "./log-template.ts";
import type { IngressRequest, SourceFetch, SourceModule, VerifiedSource } from "./types.ts";

async function providerDocument(
	fetcher: SourceFetch,
	url: URL,
	limit: number,
	signal: AbortSignal,
): Promise<{ readonly text: string; readonly cacheMs: number }> {
	signal.throwIfAborted();
	const response = await fetcher(url, {
		method: "GET",
		redirect: "manual",
		credentials: "omit",
		referrerPolicy: "no-referrer",
		signal,
	});
	const body = response.body;
	if (
		response.status !== 200 ||
		response.redirected ||
		(response.url && response.url !== url.href) ||
		Number(response.headers.get("content-length")) > limit ||
		!body
	) {
		await body?.cancel();
		throw new Error("Provider key document unavailable");
	}
	const bytes = new Uint8Array(limit);
	const reader = body.getReader();
	let used = 0;
	try {
		while (true) {
			signal.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			if (value.byteLength > limit - used) {
				throw new Error("Provider key document exceeded its maximum size");
			}
			bytes.set(value, used);
			used += value.byteLength;
		}
	} catch (error) {
		await reader.cancel();
		throw error;
	} finally {
		reader.releaseLock();
	}
	const cache = response.headers.get("cache-control") ?? "";
	const maxAge = /\bmax-age=(\d+)/iu.exec(cache)?.[1];
	const age = Number(response.headers.get("age") ?? 0);
	const lifetime = /\bno-(?:cache|store)\b/iu.test(cache)
		? 0
		: Math.max(0, (Number(maxAge ?? 300) - (Number.isFinite(age) ? age : 0)) * 1000);
	return {
		text: utf8Decoder.decode(bytes.subarray(0, used)),
		cacheMs: Math.min(lifetime, 86_400_000),
	};
}

const googleKeysUrl = new URL("https://www.googleapis.com/oauth2/v3/certs");

const googleIssuers = ["https://accounts.google.com", "accounts.google.com"];

function decodePubsubData(value: unknown): Record<string, unknown> {
	if (typeof value !== "string" || !value) return {};
	const decoded = decodeLooseBase64(value);
	if (!decoded) return {};
	try {
		const json: unknown = JSON.parse(utf8Decoder.decode(decoded));
		return asObject(json);
	} catch {
		return {};
	}
}

function isPublicRsaKey(value: unknown): value is JWK {
	const key = asObject(value);
	return (
		key.kty === "RSA" &&
		(key.alg === undefined || key.alg === "RS256") &&
		(key.use === undefined || key.use === "sig") &&
		typeof key.kid === "string" &&
		typeof key.e === "string" &&
		typeof key.n === "string" &&
		key.d === undefined
	);
}

export function createPubsubSource(
	fetcher: SourceFetch = (url, init) => fetch(url, init),
): SourceModule {
	let cache:
		| {
				readonly resolver: ReturnType<typeof createLocalJWKSet>;
				readonly at: number;
				readonly expires: number;
		  }
		| undefined;

	async function refresh(at: number, signal: AbortSignal) {
		const doc = await providerDocument(fetcher, googleKeysUrl, 65_536, signal);
		const value: unknown = JSON.parse(doc.text);
		const raw = asObject(value).keys;
		if (!Array.isArray(raw)) throw new Error("Invalid Google signing key set");
		const keys = raw.filter(isPublicRsaKey);
		if (!keys.length) throw new Error("Google returned no RSA signing keys");
		const next = { resolver: createLocalJWKSet({ keys }), at, expires: at + doc.cacheMs };
		cache = next;
		return next;
	}

	return {
		provider: "pubsub",
		successStatus: 204,
		handshake: noHandshake,
		async verify(req, auth, signal) {
			const expectedEmail = stringField(auth.config.serviceAccountEmail);
			const bearer = /^Bearer ([^\s,]+)$/iu.exec(req.headers.get("Authorization") ?? "")?.[1];
			if (!bearer || !expectedEmail) return false;
			let header: ReturnType<typeof decodeProtectedHeader>;
			try {
				header = decodeProtectedHeader(bearer);
			} catch {
				return false;
			}
			if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) return false;
			try {
				const at = req.receivedAt;
				const prior = cache && at >= cache.at && at < cache.expires ? cache : undefined;
				const active = prior ?? (await refresh(at, signal));
				const options = {
					issuer: googleIssuers,
					audience: req.url.href,
					algorithms: ["RS256"],
					currentDate: new Date(at),
					requiredClaims: ["sub", "iat", "exp", "email", "email_verified"],
				};
				async function tokenClaims(tokenValue: string) {
					try {
						return (await jwtVerify(tokenValue, active.resolver, options)).payload;
					} catch (cause) {
						if (
							!(cause instanceof joseErrors.JWKSNoMatchingKey) ||
							!prior ||
							at - prior.at < 30_000
						) {
							throw cause;
						}
						return (await jwtVerify(tokenValue, (await refresh(at, signal)).resolver, options))
							.payload;
					}
				}
				const claims = await tokenClaims(bearer);
				signal.throwIfAborted();
				return (
					claims.email === expectedEmail &&
					claims.email_verified === true &&
					claims.aud === req.url.href &&
					typeof claims.sub === "string" &&
					Boolean(claims.sub) &&
					typeof claims.iat === "number" &&
					Number.isSafeInteger(claims.iat) &&
					claims.iat <= at / 1000 &&
					typeof claims.exp === "number" &&
					claims.exp > claims.iat
				);
			} catch (error) {
				signal.throwIfAborted();
				if (error instanceof joseErrors.JOSEError) return false;
				throw error;
			}
		},
		identity(req) {
			const message = asObject(req.json().message);
			return { deliveryId: requiredText(message.messageId, "Pub/Sub message id") };
		},
		async normalise(req, _auth, signal) {
			const body = req.json();
			const message = asObject(body.message);
			const data = decodePubsubData(message.data);
			const id = requiredText(message.messageId, "Pub/Sub message id");
			const logName = stringField(data.logName);
			const resource = stringField(asObject(data.resource).type);
			const level = stringField(data.severity)?.toUpperCase() ?? "DEFAULT";
			const gmail = typeof data.emailAddress === "string" && data.historyId !== undefined;
			const logMessage = stringField(
				data.textPayload ??
					asObject(data.jsonPayload).message ??
					asObject(data.protoPayload).methodName,
			);
			const type = logName
				? `log.${level.toLowerCase()}`
				: gmail
					? "gmail.history"
					: "pubsub.message";
			const typed = typedFields({
				logName,
				resource,
				level,
				insertId: data.insertId,
				emailAddress: data.emailAddress,
				historyId: data.historyId,
				subscription: body.subscription,
				orderingKey: message.orderingKey,
				templateHash: logName ? await logTemplateHash(logMessage ?? logName, signal) : undefined,
			});
			return [
				{
					type,
					externalId: id,
					typed,
					title: logMessage ?? (gmail ? "Gmail history updated" : "Pub/Sub message received"),
					entity: gmail ? stringField(data.emailAddress) : logName,
					occurredAt: timestampMs(data.timestamp ?? message.publishTime),
				},
			];
		},
		fingerprint(d) {
			return d.typed.logName
				? `gcp:${d.typed.resource ?? "global"}:${d.typed.logName}:${d.typed.level}:${d.typed.templateHash}`
				: d.type === "gmail.history"
					? `gmail:${d.entity}`
					: `pubsub:${d.typed.subscription}:${d.externalId}`;
		},
		severity(d): Severity {
			switch (d.typed.level) {
				case "EMERGENCY":
				case "ALERT":
				case "CRITICAL":
					return 5;
				case "ERROR":
					return 4;
				case "WARNING":
					return 3;
				case "NOTICE":
					return 2;
				default:
					return 1;
			}
		},
		urgency: urgencyFor,
		title(d) {
			return d.title ?? d.type;
		},
		resolves() {
			return null;
		},
	};
}

export const pubsub: SourceModule = createPubsubSource();

const snsNotificationFields = [
	"Message",
	"MessageId",
	"Subject",
	"Timestamp",
	"TopicArn",
	"Type",
] as const;

const snsConfirmationFields = [
	"Message",
	"MessageId",
	"SubscribeURL",
	"Timestamp",
	"Token",
	"TopicArn",
	"Type",
] as const;

function parseSnsEnvelope(req: IngressRequest, auth: VerifiedSource) {
	let body: Record<string, unknown>;
	try {
		body = req.json();
	} catch {
		return null;
	}
	const {
		TopicArn: topic,
		Type: type,
		Timestamp: stamp,
		SigningCertURL: cert,
		Signature: encoded,
	} = body;
	if (
		body.SignatureVersion !== "2" ||
		typeof topic !== "string" ||
		topic !== auth.config.topicArn ||
		typeof stamp !== "string" ||
		!fresh(req.receivedAt, Date.parse(stamp), 3_600_000) ||
		typeof cert !== "string" ||
		typeof encoded !== "string"
	) {
		return null;
	}
	const arn =
		/^arn:(?:aws|aws-us-gov):sns:([a-z]{2}-(?:[a-z0-9]+-)+[1-9]\d*):\d{12}:[A-Za-z0-9_-]+(?:\.fifo)?$/u.exec(
			topic,
		);
	if (
		!arn ||
		(type !== "Notification" &&
			type !== "SubscriptionConfirmation" &&
			type !== "UnsubscribeConfirmation")
	) {
		return null;
	}
	const host = `sns.${arn[1]}.amazonaws.com`;
	const certUrl = parseUrlSafe(cert);
	if (
		!certUrl ||
		certUrl.origin !== `https://${host}` ||
		certUrl.username ||
		certUrl.password ||
		certUrl.search ||
		certUrl.hash ||
		!/^\/SimpleNotificationService-[0-9a-f]{32,64}\.pem$/iu.test(certUrl.pathname) ||
		cert !== certUrl.href
	) {
		return null;
	}
	const fields = type === "Notification" ? snsNotificationFields : snsConfirmationFields;
	let signed = "";
	for (const field of fields) {
		const value = body[field];
		if (field === "Subject" && value === undefined) continue;
		if (
			typeof value !== "string" ||
			(field !== "Message" && field !== "Subject" && (!value || /[\r\n]/u.test(value)))
		) {
			return null;
		}
		signed += `${field}\n${value}\n`;
	}
	let confirmation: URL | undefined;
	if (type === "SubscriptionConfirmation") {
		if (typeof body.SubscribeURL !== "string" || typeof body.Token !== "string") return null;
		const url = parseUrlSafe(body.SubscribeURL);
		if (
			!url ||
			url.origin !== `https://${host}` ||
			url.username ||
			url.password ||
			url.hash ||
			url.pathname !== "/" ||
			url.href !== body.SubscribeURL ||
			url.searchParams.getAll("Action").length !== 1 ||
			url.searchParams.get("Action") !== "ConfirmSubscription" ||
			url.searchParams.getAll("TopicArn").length !== 1 ||
			url.searchParams.get("TopicArn") !== topic ||
			url.searchParams.getAll("Token").length !== 1 ||
			!constantTimeEqual(
				utf8Encoder.encode(url.searchParams.get("Token") ?? ""),
				utf8Encoder.encode(body.Token),
			)
		) {
			return null;
		}
		confirmation = url;
	}
	const signature = decodeStrictBase64(encoded);
	if (!signature) return null;
	return {
		type,
		bytes: toOwnedBytes(utf8Encoder.encode(signed)),
		signature,
		certUrl,
		confirmation,
	};
}

function parseCloudWatchMessage(message: unknown): Record<string, unknown> {
	if (typeof message !== "string") return {};
	try {
		return asObject(JSON.parse(message));
	} catch {
		return {};
	}
}

export function createSnsSource(
	fetcher: SourceFetch = (url, init) => fetch(url, init),
): SourceModule {
	const keys = new Map<
		string,
		{ readonly key: CryptoKey; readonly expires: number; readonly at: number }
	>();

	async function verify(req: IngressRequest, auth: VerifiedSource, signal: AbortSignal) {
		signal.throwIfAborted();
		const info = parseSnsEnvelope(req, auth);
		if (!info) return false;
		const id = info.certUrl.href;
		const cached = keys.get(id);
		let key: CryptoKey;
		if (cached && req.receivedAt >= cached.at && req.receivedAt < cached.expires) {
			key = cached.key;
		} else {
			const cert = await providerDocument(fetcher, info.certUrl, 65_536, signal);
			key = await importX509(cert.text, "RS256");
			if (
				!("modulusLength" in key.algorithm) ||
				typeof key.algorithm.modulusLength !== "number" ||
				key.algorithm.modulusLength < 2048
			) {
				return false;
			}
			keys.delete(id);
			if (keys.size >= 32) {
				const first = keys.keys().next();
				if (!first.done) keys.delete(first.value);
			}
			keys.set(id, { key, at: req.receivedAt, expires: req.receivedAt + cert.cacheMs });
		}
		const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, info.signature, info.bytes);
		signal.throwIfAborted();
		return valid;
	}

	return {
		provider: "sns",
		successStatus: 200,
		verify,
		async handshake(req, auth, signal) {
			const envelope = parseSnsEnvelope(req, auth);
			if (!envelope || envelope.type === "Notification") return null;
			if (!(await verify(req, auth, signal))) return new Response(null, { status: 401 });
			if (envelope.type === "SubscriptionConfirmation" && envelope.confirmation) {
				const reply = await fetcher(envelope.confirmation, {
					method: "GET",
					redirect: "manual",
					credentials: "omit",
					referrerPolicy: "no-referrer",
					signal,
				});
				await reply.body?.cancel();
				if (
					!reply.ok ||
					reply.redirected ||
					(reply.url && reply.url !== envelope.confirmation.href)
				) {
					throw new Error("SNS confirmation unavailable");
				}
			}
			return new Response(null, { status: 200 });
		},
		identity(req) {
			return { deliveryId: requiredText(req.json().MessageId, "MessageId") };
		},
		normalise(req, auth) {
			const body = req.json();
			if (body.Type !== "Notification") return [];
			const msg = parseCloudWatchMessage(body.Message);
			const alarm = stringField(msg.AlarmName);
			const state = stringField(msg.NewStateValue);
			const externalId = requiredText(body.MessageId, "MessageId");
			const critical =
				auth.config.critical === true ||
				(Array.isArray(auth.config.criticalAlarms) && auth.config.criticalAlarms.includes(alarm));
			return [
				{
					externalId,
					type: alarm && state ? `alarm.${state.toLowerCase()}` : "sns.notification",
					typed: typedFields({
						topicArn: body.TopicArn,
						alarm,
						state,
						critical,
						previousState: msg.OldStateValue,
						region: msg.Region,
					}),
					title:
						stringField(body.Subject) ?? (alarm ? `${alarm}: ${state}` : stringField(body.Message)),
					entity: alarm,
					occurredAt: timestampMs(msg.StateChangeTime ?? body.Timestamp),
				},
			];
		},
		fingerprint(d) {
			return d.typed.alarm
				? `aws:alarm:${d.typed.alarm}`
				: `sns:${d.typed.topicArn}:${d.externalId}`;
		},
		severity(d): Severity {
			if (d.typed.state === "ALARM") return d.typed.critical ? 5 : 4;
			return d.typed.state === "INSUFFICIENT_DATA" ? 3 : 1;
		},
		urgency: urgencyFor,
		title(d) {
			return d.title ?? d.type;
		},
		resolves(d) {
			return d.typed.alarm && d.typed.state === "OK" ? `aws:alarm:${d.typed.alarm}` : null;
		},
	};
}

export const sns: SourceModule = createSnsSource();
