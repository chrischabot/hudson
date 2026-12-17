import { base32Encode, sha256, toOwnedBytes } from "@hudson/protocol/crypto";
import { parseUrlSafe, utf8Encoder } from "./core.ts";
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
	verifyHex,
} from "./helpers.ts";
import type { IngressRequest, SourceEvent, SourceModule, VerifiedSource } from "./types.ts";

function verifySentry(req: IngressRequest, auth: VerifiedSource, signal: AbortSignal) {
	const stamp = req.headers.get("Sentry-Hook-Timestamp");
	if (
		!stamp ||
		!/^\d+(?:\.\d+)?$/u.test(stamp) ||
		!fresh(req.receivedAt, Math.trunc(Number(stamp) * 1000), 300_000)
	) {
		return Promise.resolve(false);
	}
	return verifyHex(auth.secret, req.body, req.headers.get("Sentry-Hook-Signature"), signal);
}

function sentryDelivery(req: IngressRequest) {
	return requiredText(req.headers.get("Request-ID"), "Request-ID");
}

function sentryFingerprint(event: SourceEvent) {
	const f = event.typed;
	if (f.metricRuleId !== undefined) return `sentry:metric:${f.metricRuleId}`;
	return `sentry:${f.organization}/${f.issueId ?? event.externalId}`;
}

function sentryOrgFromUrl(input: unknown): string | undefined {
	if (typeof input !== "string") return undefined;
	const url = parseUrlSafe(input);
	if (!url) return undefined;
	const segments = url.pathname.split("/");
	for (let i = 0; i < segments.length - 2; i++) {
		if ((segments[i] === "organizations" || segments[i] === "projects") && segments[i + 1]) {
			return segments[i + 1];
		}
	}
	return /^(?!www\.)([^.]+)\.sentry\.io$/u.exec(url.hostname)?.[1];
}

export const sentry = {
	provider: "sentry",
	successStatus: 200,
	verify: verifySentry,
	async handshake(req, auth, signal) {
		if (
			req.headers.get("Sentry-Hook-Resource") !== "installation" ||
			!(await verifySentry(req, auth, signal))
		) {
			return null;
		}
		return new Response(null, { status: 200 });
	},
	async identity(req, _auth, signal) {
		signal.throwIfAborted();
		const signature = requiredText(
			req.headers.get("Sentry-Hook-Signature"),
			"Sentry-Hook-Signature",
		).toLowerCase();
		const digest = sha256(toOwnedBytes(utf8Encoder.encode(signature)));
		signal.throwIfAborted();
		return { deliveryId: sentryDelivery(req), extraKeys: [`sig:${base32Encode(digest)}`] };
	},
	normalise(req, auth) {
		const resource = requiredText(req.headers.get("Sentry-Hook-Resource"), "Sentry-Hook-Resource");
		if (resource === "installation") return [];
		const body = req.json();
		const data = asObject(body.data);
		const issue = asObject(data.issue);
		const event = asObject(data.event ?? data.error);
		const metric = asObject(data.metric_alert);
		const rule = asObject(metric.alert_rule);
		const action = requiredText(body.action, "action");
		const org =
			stringField(
				asObject(body.organization).slug ??
					asObject(data.organization).slug ??
					auth.config?.organizationSlug ??
					auth.config?.organization,
			) ??
			sentryOrgFromUrl(issue.web_url ?? issue.project_url) ??
			sentryOrgFromUrl(event.url) ??
			stringField(asObject(body.installation).uuid);
		const issueId = stringField(issue.id ?? event.issue_id ?? event.groupID ?? event.group_id);
		const count = Number(issue.count);
		const firstAt = timestampMs(issue.firstSeen ?? issue.first_seen);
		const lastAt = timestampMs(issue.lastSeen ?? issue.last_seen) ?? req.receivedAt;
		const threshold = auth.config?.issueCountThreshold;
		const newIssueSpike =
			resource === "issue" &&
			action === "created" &&
			typeof threshold === "number" &&
			threshold > 0 &&
			Number.isFinite(count) &&
			count >= threshold &&
			firstAt !== undefined &&
			lastAt >= firstAt &&
			lastAt - firstAt <= 600_000;
		const typed = typedFields({
			resource,
			action,
			organization: org,
			issueId,
			metricRuleId: rule.id,
			level: issue.level ?? event.level,
			count: Number.isFinite(count) ? count : undefined,
			newIssueSpike,
			project: asObject(issue.project).slug ?? event.project,
			environment: event.environment,
		});
		return [
			{
				externalId: sentryDelivery(req),
				type: `${resource}.${action}`,
				typed,
				titleSpecificity:
					typeof (issue.title ?? event.title ?? rule.name ?? metric.title) === "string" ? 1 : 0,
				title:
					stringField(issue.title ?? event.title ?? rule.name ?? metric.title) ??
					`${resource} ${action}`,
				entity: issueId ? `sentry:${issueId}` : stringField(rule.id),
				actor: stringField(asObject(body.actor).name ?? asObject(body.actor).id),
				url: stringField(
					issue.web_url ?? issue.permalink ?? event.web_url ?? event.issue_url ?? metric.web_url,
				),
				occurredAt:
					typeof event.timestamp === "number"
						? Math.trunc(event.timestamp * 1000)
						: timestampMs(
								event.datetime ?? event.timestamp ?? issue.lastSeen ?? metric.date_started,
							),
			},
		];
	},
	fingerprint: sentryFingerprint,
	severity(event) {
		const f = event.typed;
		if (f.action === "resolved" || f.action === "archived") return 1;
		if (
			f.level === "fatal" ||
			f.newIssueSpike ||
			(f.resource === "metric_alert" && f.action === "critical")
		) {
			return 5;
		}
		if (f.level === "error") return 4;
		if (f.level === "warning" || (f.resource === "metric_alert" && f.action === "warning")) {
			return 3;
		}
		return event.type === "issue.created" ? 2 : 1;
	},
	urgency: urgencyFor,
	title(event) {
		return event.title ?? event.type;
	},
	resolves(event) {
		return event.type === "issue.resolved" || event.type === "metric_alert.resolved"
			? sentryFingerprint(event)
			: null;
	},
} satisfies SourceModule;

function linearDelivery(req: IngressRequest) {
	return requiredText(req.headers.get("Linear-Delivery"), "Linear-Delivery");
}

function linearFingerprint(event: SourceEvent) {
	return event.typed.issueIdentifier
		? `linear:${event.typed.issueIdentifier}`
		: `linear:${event.typed.resource}:${event.typed.objectId ?? event.externalId}`;
}

export const linear = {
	provider: "linear",
	successStatus: 200,
	handshake: noHandshake,
	async verify(req, auth, signal) {
		if (!(await verifyHex(auth.secret, req.body, req.headers.get("Linear-Signature"), signal))) {
			return false;
		}
		try {
			const stamp = req.json().webhookTimestamp;
			return typeof stamp === "number" && fresh(req.receivedAt, stamp, 60_000);
		} catch {
			return false;
		}
	},
	async identity(req, _auth, signal) {
		signal.throwIfAborted();
		const signedPayload = base32Encode(sha256(req.body));
		signal.throwIfAborted();
		return { deliveryId: linearDelivery(req), extraKeys: [`body:${signedPayload}`] };
	},
	normalise(req) {
		const body = req.json();
		const resource = requiredText(body.type, "resource type").toLowerCase();
		const action = requiredText(body.action, "action");
		const data = asObject(body.data);
		const issue = resource === "issue" ? data : asObject(data.issue);
		const team = asObject(issue.team);
		const identifier =
			stringField(issue.identifier) ??
			(team.key && issue.number ? `${team.key}-${issue.number}` : undefined) ??
			stringField(data.issueId ?? issue.id);
		const actor = asObject(body.actor);
		const state = asObject(issue.state);
		const typed = typedFields({
			resource,
			action,
			issueIdentifier: identifier,
			objectId: data.id,
			team: team.key ?? issue.teamId,
			priority: issue.priority,
			stateType: state.type,
			completed: Boolean(issue.completedAt),
			cancelled: Boolean(issue.canceledAt),
			projectId: data.projectId,
			cycleId: data.cycleId,
			organizationId: body.organizationId,
		});
		const type = `${resource}.${action}`;
		return [
			{
				type,
				externalId: linearDelivery(req),
				typed,
				entity: identifier ?? stringField(data.id),
				titleSpecificity: typeof (issue.title ?? data.name ?? data.body) === "string" ? 1 : 0,
				title:
					stringField(issue.title ?? data.name ?? data.body) ??
					`${type} ${identifier ?? data.id ?? ""}`,
				actor: stringField(actor.name ?? actor.id),
				url: stringField(body.url ?? data.url),
				occurredAt: timestampMs(body.createdAt ?? data.updatedAt ?? data.createdAt),
			},
		];
	},
	fingerprint: linearFingerprint,
	severity(event) {
		if (event.type === "issue.create") {
			return event.typed.priority === 1 || event.typed.priority === 2 ? 3 : 2;
		}
		return 1;
	},
	urgency: urgencyFor,
	title(event) {
		return event.title ?? event.type;
	},
	resolves(event) {
		const f = event.typed;
		return f.resource === "issue" &&
			(["completed", "canceled", "cancelled"].includes(String(f.stateType)) ||
				f.completed ||
				f.cancelled)
			? linearFingerprint(event)
			: null;
	},
} satisfies SourceModule;

function stripeObjectFields(body: Record<string, unknown>) {
	const data = asObject(asObject(body.data).object ?? body.related_object);
	return { data, id: stringField(data.id), type: requiredText(body.type, "event type") };
}

export const stripe = {
	provider: "stripe",
	successStatus: 200,
	handshake: noHandshake,
	async verify(req, auth, signal) {
		const values = (req.headers.get("Stripe-Signature") ?? "")
			.split(",")
			.map((value) => value.trim());
		const stamps = values.filter((value) => value.startsWith("t="));
		const raw = stamps[0]?.slice(2);
		if (
			stamps.length !== 1 ||
			!raw ||
			!/^\d+$/u.test(raw) ||
			!fresh(req.receivedAt, Number(raw) * 1000, 300_000)
		) {
			return false;
		}
		const message = signedBody(`${raw}.`, req.body);
		for (const value of values) {
			if (
				value.startsWith("v1=") &&
				(await verifyHex(auth.secret, message, value.slice(3), signal))
			) {
				return true;
			}
		}
		return false;
	},
	identity(req) {
		const body = req.json();
		const { id, type } = stripeObjectFields(body);
		return {
			deliveryId: requiredText(body.id, "event id"),
			extraKeys: id ? [JSON.stringify([id, type])] : [],
		};
	},
	normalise(req) {
		const body = req.json();
		const { data, id, type } = stripeObjectFields(body);
		const eventId = requiredText(body.id, "event id");
		const created = typeof body.created === "number" ? body.created * 1000 : body.created;
		const typed = typedFields({
			objectId: id,
			family: type.split(".").slice(0, -1).join(".") || type,
			objectType: data.object ?? data.type,
			amount: data.amount ?? data.amount_due ?? data.amount_total,
			currency: data.currency,
			status: data.status,
			livemode: body.livemode,
			account: body.account ?? body.context,
		});
		return [
			{
				externalId: eventId,
				type,
				typed,
				entity: id,
				titleSpecificity: typeof data.description === "string" ? 1 : 0,
				title: stringField(data.description) ?? `${type} ${id ?? eventId}`,
				occurredAt: timestampMs(created),
				url: stringField(data.receipt_url ?? data.hosted_invoice_url),
			},
		];
	},
	fingerprint(event) {
		return `stripe:${event.typed.family}:${event.typed.objectId ?? event.externalId}`;
	},
	severity(event) {
		if (
			event.type === "charge.dispute.created" ||
			event.type === "invoice.payment_failed" ||
			event.type === "payment_intent.payment_failed"
		) {
			return 4;
		}
		if (
			event.type === "checkout.session.completed" ||
			event.type.startsWith("customer.subscription.")
		) {
			return 2;
		}
		return 1;
	},
	urgency: urgencyFor,
	title(event) {
		return event.title ?? event.type;
	},
	resolves() {
		return null;
	},
} satisfies SourceModule;
