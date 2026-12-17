import { toOwnedBytes } from "@hudson/protocol/crypto";
import type { Severity, Urgency } from "../wire.ts";
import { utf8Encoder } from "./core.ts";
import { ingressRequest, noHandshake, typedFields, urgencyFor } from "./helpers.ts";
import type { IngressRequest, SourceEvent, SourceModule } from "./types.ts";

type AgentReportKind =
	| "observation"
	| "project.blocked"
	| "project.decision_needed"
	| "project.incident"
	| "project.milestone";

type LocalDetails = Readonly<Record<string, string | boolean | number>>;

type LocalOccurrence = {
	readonly externalId: string;
	readonly occurredAt: number;
	readonly title: string;
	readonly details?: LocalDetails | undefined;
} & (
	| {
			readonly provider: "http_check";
			readonly type: "site.down" | "site.recovered" | "site.slow";
			readonly url: string;
			readonly responseMs: number;
			readonly failures: number;
			readonly status?: number | undefined;
	  }
	| {
			readonly provider: "watch";
			readonly scheduleId: string;
			readonly change: string | null;
			readonly url?: string | undefined;
			readonly entity?: string | undefined;
	  }
	| {
			readonly provider: "timer";
			readonly timerId: string;
			readonly runNumber: number;
			readonly slot: number;
			readonly exact: boolean;
			readonly expired?: boolean;
	  }
	| {
			readonly provider: "agent_report";
			readonly source: string;
			readonly kind: AgentReportKind;
			readonly to: "chief" | "self";
			readonly severity?: Severity;
			readonly url?: string;
			readonly resolves?: string;
	  }
	| {
			readonly provider: "control";
			readonly source: string;
			readonly type: string;
			readonly severity?: Severity;
			readonly entity?: string;
	  }
	| {
			readonly provider: "channel";
			readonly platform: string;
			readonly channelId: string;
			readonly threadId?: string;
			readonly platformMessageId: string;
			readonly senderId: string;
			readonly principal: "owner" | "known_contact" | "third_party";
			readonly disposition: "ambient" | "conversation";
			readonly isQuestion?: boolean;
	  }
);

type LocalProvider = LocalOccurrence["provider"];

const localOccurrences = new WeakMap<IngressRequest, LocalOccurrence>();

export function localSourceRequest(
	occurrence: LocalOccurrence,
	receivedAt: number,
): IngressRequest {
	if (
		!occurrence.externalId.trim() ||
		!Number.isSafeInteger(occurrence.occurredAt) ||
		occurrence.occurredAt < 0
	) {
		throw new TypeError("local event requires a stable external identity and observation time");
	}
	const bytes = toOwnedBytes(utf8Encoder.encode(JSON.stringify(occurrence)));
	const request = ingressRequest(
		new Request("https://hudson.invalid/local-events", { method: "POST" }),
		bytes,
		receivedAt,
	);
	localOccurrences.set(request, structuredClone(occurrence));
	return request;
}

function occurrenceFor(request: IngressRequest, provider: LocalProvider): LocalOccurrence {
	const occurrence = localOccurrences.get(request);
	if (occurrence?.provider !== provider) {
		throw new TypeError(`a trusted ${provider} occurrence is required`);
	}
	return occurrence;
}

const agentReportSeverity: Readonly<Record<AgentReportKind, Severity>> = {
	observation: 1,
	"project.blocked": 3,
	"project.decision_needed": 3,
	"project.incident": 4,
	"project.milestone": 2,
};

function normaliseLocalOccurrence(o: LocalOccurrence): SourceEvent[] {
	const base = { externalId: o.externalId, title: o.title, occurredAt: o.occurredAt };
	switch (o.provider) {
		case "http_check":
			return [
				{
					...base,
					sourceKind: "check",
					type: o.type,
					url: o.url,
					entity: o.url,
					typed: typedFields({
						...o.details,
						responseMs: o.responseMs,
						failures: o.failures,
						status: o.status,
					}),
				},
			];
		case "watch":
			return o.change === null
				? []
				: [
						{
							...base,
							sourceKind: "watch",
							type: o.change,
							entity: o.entity ?? o.url,
							url: o.url,
							typed: { ...o.details, scheduleId: o.scheduleId },
						},
					];
		case "timer":
			return [
				{
					...base,
					sourceKind: "timer",
					type: o.expired ? "timer.expired" : "timer.fired",
					entity: o.timerId,
					typed: { ...o.details, slot: o.slot, runNumber: o.runNumber, exact: o.exact },
				},
			];
		case "agent_report":
			return [
				{
					...base,
					sourceKind: "agent_report",
					type: o.kind,
					actor: o.source,
					url: o.url,
					typed: typedFields({
						...o.details,
						to: o.to,
						level:
							o.to === "chief"
								? agentReportSeverity[o.kind]
								: (o.severity ?? agentReportSeverity[o.kind]),
						resolves: o.resolves,
					}),
				},
			];
		case "control":
			return [
				{
					...base,
					sourceKind: "control",
					type: o.type,
					actor: o.source,
					entity: o.entity,
					typed: { ...o.details, level: o.severity ?? 1 },
				},
			];
		case "channel":
			return o.disposition === "conversation"
				? []
				: [
						{
							...base,
							provider: o.platform,
							sourceKind: "channel",
							type: "channel.message",
							actor: o.senderId,
							principal: o.principal,
							entity: o.channelId,
							typed: typedFields({
								...o.details,
								platform: o.platform,
								channel: o.channelId,
								thread: o.threadId,
								messageId: o.platformMessageId,
								day: new Date(o.occurredAt).toISOString().slice(0, 10),
								question: o.isQuestion ?? false,
							}),
						},
					];
	}
}

function localSeverity(event: SourceEvent): Severity {
	if (event.sourceKind === "check" && event.type === "site.down") return 5;
	if (event.sourceKind === "check" && event.type === "site.slow") return 3;
	const value = event.typed.level;
	if (
		(event.sourceKind === "agent_report" || event.sourceKind === "control") &&
		(value === 2 || value === 3 || value === 4 || value === 5)
	) {
		return value;
	}
	if (event.sourceKind === "watch" || event.sourceKind === "timer") return 2;
	return 1;
}

function localUrgency(event: SourceEvent, severity: Severity): Urgency {
	if (event.sourceKind === "control") {
		if (event.type === "routing.unmatched") return "digest";
		if (event.type === "escalation.offline_target") return "expedite";
		return "silent";
	}
	if (event.sourceKind === "timer") return event.typed.exact === true ? "expedite" : "routine";
	if (
		event.sourceKind === "channel" &&
		event.principal === "known_contact" &&
		event.typed.question === true
	) {
		return "expedite";
	}
	return urgencyFor(event, severity);
}

function localFingerprint(event: SourceEvent): string {
	switch (event.sourceKind) {
		case "check":
			return `site:${event.entity}`;
		case "watch":
			return `watch:${event.typed.scheduleId}:${event.type}:${event.entity ?? ""}`;
		case "timer":
			return `timer:${event.entity}:${event.typed.slot}`;
		case "agent_report":
			return `agent:${event.actor}:${event.externalId}`;
		case "control":
			return `control:${event.actor}:${event.type}:${event.entity ?? event.externalId}`;
		case "channel":
			return `chat:${event.typed.platform}:${event.entity}:${event.typed.thread ?? event.typed.day}`;
		default:
			throw new TypeError("expected local event source");
	}
}

function makeLocalModule(provider: LocalProvider): SourceModule {
	return {
		provider,
		successStatus: 202,
		handshake: noHandshake,
		async verify(request, _auth, signal) {
			signal.throwIfAborted();
			return localOccurrences.get(request)?.provider === provider;
		},
		identity: (request) => ({ deliveryId: occurrenceFor(request, provider).externalId }),
		normalise: (request) => normaliseLocalOccurrence(occurrenceFor(request, provider)),
		fingerprint: localFingerprint,
		severity: localSeverity,
		urgency: localUrgency,
		title: (event) => event.title ?? event.type,
		resolves: (event) =>
			event.sourceKind === "check" && event.type === "site.recovered"
				? localFingerprint(event)
				: event.sourceKind === "agent_report" && typeof event.typed.resolves === "string"
					? event.typed.resolves
					: null,
	};
}

export const localSources = {
	http_check: makeLocalModule("http_check"),
	watch: makeLocalModule("watch"),
	timer: makeLocalModule("timer"),
	agent_report: makeLocalModule("agent_report"),
	control: makeLocalModule("control"),
	channel: makeLocalModule("channel"),
} satisfies Record<LocalProvider, SourceModule>;
