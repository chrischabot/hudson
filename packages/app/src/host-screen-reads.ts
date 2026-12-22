import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HostScreenTarget } from "./workspace-views.ts";

type Read = readonly [method: string, params: Readonly<Record<string, unknown>>];

const DAY = 86_400_000;
export const sourceTarget = (id: string) =>
	id.startsWith("acct_") ? { kind: "account", id } : { kind: "project", id };

export const keyOf = (target: HostScreenTarget) =>
	target.kind === "settings"
		? `settings:${target.screenId}`
		: target.kind === "hosts"
			? `hosts:${target.hostId ?? ""}`
			: target.kind === "spaces"
				? `spaces:${target.slug ?? ""}`
				: `sources:${target.projectId}`;

export const reads = (target: HostScreenTarget, hostId: string): Readonly<Record<string, Read>> => {
	const now = Effect.runSync(Clock.currentTimeMillis);
	switch (target.kind) {
		case "hosts":
			return target.hostId
				? { fleet: ["host.list", {}], logs: ["host.logs", { hostId: target.hostId, limit: 200 }] }
				: { fleet: ["host.list", {}] };
		case "spaces":
			return target.slug
				? { space: ["spaces.get", { slug: target.slug }] }
				: { list: ["spaces.list", {}] };
		case "sources":
			return { sources: ["events.sources.list", { target: sourceTarget(target.projectId) }] };
		case "settings":
			switch (target.screenId) {
				case "account":
					return { overview: ["account.read", { view: "overview" }] };
				case "advanced":
					return { settings: ["host.settings.get", {}] };
				case "browser":
					return {
						browsers: ["browser.hosts.list", { hostId }],
						pairing: ["browser.pair.list", {}],
					};
				case "tools":
					return {
						secrets: ["secrets.list", {}],
						providers: ["secrets.providers.status", {}],
						capabilities: ["capability.list", {}],
						history: ["capability.history", { limit: 10 }],
					};
				case "channels":
					return { bindings: ["channel.bindings.list", {}] };
				case "models":
					return {
						profiles: ["inference.profiles.list", {}],
						policy: ["inference.policy.get", {}],
						agents: ["agents.list", {}],
					};
				case "notifications":
					return {
						prefs: ["channel.notify.preferences.get", {}],
					};
				case "payments":
					return { payments: ["payments.status", { hostId }] };
				case "preauthorisations":
					return {
						preauths: ["preauth.list", {}],
						notices: ["preauth.hireNotices", {}],
						guardStats: ["guard.stats", {}],
						projects: ["project.list", {}],
					};
				case "privacy":
					return {
						settings: ["host.settings.get", {}],
						overview: ["account.read", { view: "overview" }],
					};
				case "projects":
					return { projects: ["project.list", {}] };
				case "storage":
					return { storage: ["host.storage", {}], threads: ["thread.list", { limit: 200 }] };
				case "usage":
					return {
						usage: [
							"inference.usage.query",
							{
								scope: { kind: "host" },
								range: { from: now - 30 * DAY, to: now },
								bucket: "day",
								groupBy: "model",
							},
						],
					};
				default:
					return {};
			}
	}
};
