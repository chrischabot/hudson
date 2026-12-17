import { closeSync, constants, fstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import {
	ConnectorReceipt,
	type ConnectorReply,
	Domain,
	Domains,
	type ExecutiveConnectors,
	PreparedConnector,
} from "@hudson/protocol/executive-connectors";
import { openPrivateFileSync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Routes = Schema.Array(
	Schema.Struct({
		scope: Schema.NonEmptyString,
		domain: Domain,
		baseURL: Schema.NonEmptyString,
		audience: Schema.optionalKey(Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(64))),
		socket: Schema.optionalKey(Schema.NonEmptyString),
	}),
).check(Schema.isMaxLength(512));
const Key = Schema.NonEmptyString.check(Schema.isMaxLength(160));
const Text = Schema.String.check(Schema.isMaxLength(1024));
const Value = Schema.Union([Text, Schema.Finite, Schema.Boolean]);
const ReadPage = Schema.Struct({
	records: Schema.Array(
		Schema.Struct({
			id: Key,
			title: Text,
			revision: Key,
			evidence: Text,
			attributes: Schema.Record(Schema.String, Value),
		}),
	).check(Schema.isMaxLength(16)),
	next: Schema.optionalKey(Key),
});
const Blocked = Schema.Struct({
	state: Schema.Literals(["unavailable", "stale", "human_required"]),
	reason: Text,
});
const attributes: Record<keyof typeof Domains, readonly string[]> = {
	ferrite_metrics: ["metric", "value", "unit", "period", "severity", "cluster"],
	backup_proof: ["lastVerified", "ageDays", "failure", "failureCode", "restoreDigest"],
	launch_board: ["owner", "status", "stalledDays", "revision"],
	sentiment: ["reach", "sentiment", "author", "mentions"],
	venues: ["location", "capacity", "deposit", "currency", "available"],
	calendar: ["start", "end", "timezone", "conflict", "attendees", "showAs", "status", "allDay"],
	lectures: ["speaker", "venue", "start", "end", "fee", "currency", "available"],
	inventory: ["sku", "taste", "size", "stock", "price", "currency", "discount"],
	stores: ["merchant", "sku", "stock", "price", "currency", "discount"],
	email: ["from", "to", "subject", "order", "excerpt"],
	returns: ["order", "deadline", "fee", "currency", "label", "captcha"],
	dhl: ["tracking", "start", "end", "postcode", "status"],
	vacancies: ["employer", "location", "role", "salary", "deadline", "status"],
	transport: ["from", "to", "departure", "arrival", "fare", "currency", "service"],
	weather: ["location", "at", "temperature", "precipitation", "warning"],
};
function readRoutes(home: string) {
	const fd = openPrivateFileSync(join(home, "executive-connectors.json"), constants.O_RDONLY, home);
	try {
		if (fstatSync(fd).size > 131072) throw new Error("Configuration too large");
		return Schema.decodeUnknownSync(Routes)(JSON.parse(readFileSync(fd, "utf8")));
	} finally {
		closeSync(fd);
	}
}
function route(home: string, scope: string, domain: keyof typeof Domains) {
	const [r, ...others] = readRoutes(home).filter((r) => r.scope === scope && r.domain === domain);
	if (!r || others.length) throw new Error("Expected one scope-bound connector");
	const url = new URL(r.baseURL);
	if (
		(url.protocol !== "https:" &&
			!(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(r.socket && !isAbsolute(r.socket))
	)
		throw new Error("Invalid connector route");
	return { ...r, audience: r.audience ?? ["owner"], baseURL: url.href.replace(/\/$/u, "") };
}
export function refreshExecutiveConnectorCoverage(home: string, connectors: ExecutiveConnectors) {
	return Effect.gen(function* () {
		const routes = yield* Effect.try(() => readRoutes(home)).pipe(Effect.orElseSucceed(() => []));
		for (const r of routes)
			yield* connectors.read(r.scope, { domain: r.domain, limit: 1 }, r.audience ?? ["owner"]);
	});
}
type Route = ReturnType<typeof route>;
function enrolled(allowed: readonly string[], audience: readonly string[]) {
	return audience.length > 0 && audience.every((a) => allowed.includes("*") || allowed.includes(a));
}
async function bounded(response: Response) {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Missing connector response");
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		while (true) {
			const part = await reader.read();
			if (part.done) break;
			bytes += part.value.byteLength;
			if (bytes > 65536) throw new Error("Response too large");
			chunks.push(part.value);
		}
		return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
	} finally {
		await reader.cancel();
	}
}
function invoke(
	r: Route,
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
	timeout = 8000,
) {
	return fetch(`${r.baseURL}/${path}`, {
		method: "POST",
		redirect: "error",
		signal: AbortSignal.timeout(Math.max(1, Math.min(8000, timeout))),
		...(r.socket ? { unix: r.socket } : {}),
		headers: { "content-type": "application/json", ...headers },
		body: canonicalJson(body),
	}).then(async (res) => {
		const value: unknown = await bounded(res);
		if (!res.ok && !Schema.is(Blocked)(value)) throw new Error("Connector did not respond");
		return value;
	});
}
export interface ConnectorCoverageObservation {
	readonly scope: string;
	readonly kind: "connector.refresh_failed";
	readonly name: string;
	readonly available: boolean;
	readonly observedAt: number;
}

interface ExecutiveConnectorsOptions {
	readonly onCoverage?: (observation: ConnectorCoverageObservation) => void;
}

export function makeExecutiveConnectors(
	home: string,
	options?: ExecutiveConnectorsOptions,
): ExecutiveConnectors {
	const notifyCoverage = (scope: string, domain: keyof typeof Domains, available: boolean) => {
		options?.onCoverage?.({
			scope,
			kind: "connector.refresh_failed",
			name: domain,
			available,
			observedAt: Date.now(),
		});
	};
	const inspect = (
		scope: string,
		domain: keyof typeof Domains,
		audience: readonly string[],
		fn: (r: Route) => Promise<ConnectorReply>,
		reportCoverage = true,
	) =>
		Effect.promise(async (): Promise<ConnectorReply> => {
			let r: Route;
			try {
				r = route(home, scope, domain);
			} catch {
				return {
					state: "unavailable",
					reason: `Configure a private executive-connectors.json route for ${domain} in ${scope}.`,
				};
			}
			if (!enrolled(r.audience, audience))
				return { state: "unavailable", reason: "Enroll this source for the requested audience." };
			try {
				const reply = await fn(r);
				if (reportCoverage) {
					if (
						reply.state === "unavailable" ||
						reply.state === "stale" ||
						reply.state === "human_required"
					) {
						notifyCoverage(scope, domain, false);
					} else if (
						reply.state === "ready" ||
						reply.state === "prepared" ||
						reply.state === "committed"
					) {
						notifyCoverage(scope, domain, true);
					}
				}
				return reply;
			} catch {
				if (reportCoverage) notifyCoverage(scope, domain, false);
				return {
					state: "unavailable",
					reason: `Check the configured ${domain} endpoint and its response schema.`,
				};
			}
		});
	return {
		permitsReceipt: (scope, domain, audience) => {
			try {
				return enrolled(route(home, scope, domain).audience, audience);
			} catch {
				return false;
			}
		},
		checkAudience: (scope, domain, audience) =>
			inspect(
				scope,
				domain,
				audience,
				async (r) => ({
					state: "authorized",
					audience: r.audience,
				}),
				false,
			),
		read: (scope, input, audience) =>
			inspect(scope, input.domain, audience, async (r) => {
				const limit = input.limit ?? 8;
				const result = await invoke(r, "read", { scope, ...input, limit });
				if (Schema.is(Blocked)(result)) return Schema.decodeUnknownSync(Blocked)(result);
				const page = Schema.decodeUnknownSync(ReadPage)(result);
				if (
					(page.next !== undefined && page.next === input.after) ||
					page.records.length > limit ||
					new Set(page.records.map((record) => record.id)).size !== page.records.length
				)
					throw new Error("Invalid result page");
				const records = page.records.map((record) => ({
					...record,
					attributes: Object.fromEntries(
						Object.entries(record.attributes).filter(([key]) =>
							attributes[input.domain].includes(key),
						),
					),
				}));
				return {
					state: "ready",
					audience: r.audience,
					records,
					reviewAudience: ["owner", "chief", "manager"].filter((a) => enrolled(r.audience, [a])),
					...(page.next ? { next: page.next } : {}),
				};
			}),
		prepare: (scope, input, audience) =>
			inspect(scope, input.domain, audience, async (r) => {
				if (!(Domains[input.domain] as readonly string[]).includes(input.operation))
					return { state: "unavailable", reason: `Unsupported ${input.domain} operation.` };
				const result = await invoke(r, "prepare", { scope, ...input });
				if (Schema.is(Blocked)(result)) return Schema.decodeUnknownSync(Blocked)(result);
				const quote = Schema.decodeUnknownSync(PreparedConnector)(result, {
					onExcessProperty: "error",
				});
				if (
					quote.domain !== input.domain ||
					quote.operation !== input.operation ||
					quote.target !== input.target ||
					quote.body !== input.body ||
					canonicalJson(quote.recipients) !== canonicalJson(input.recipients) ||
					quote.expiresMs <= Date.now()
				)
					return { state: "stale", reason: "Refresh the offer and its exact recipients." };
				return { state: "prepared", quote };
			}),
		commit: async (scope, quote, effectKey, bindingDigest, remainingMs, audience) => {
			let r: Route | undefined;
			try {
				r = route(home, scope, quote.domain);
			} catch {}
			if (!r || !enrolled(r.audience, audience))
				return {
					state: "failed",
					result: {
						committed: false,
						disposition: "unavailable",
						reason: "The acting seat has no enrolled route for this connector.",
					},
				};
			try {
				const raw = await invoke(
					r,
					"commit",
					{ scope, quote, effectKey, bindingDigest },
					{ "if-match": JSON.stringify(quote.revision), "idempotency-key": effectKey },
					remainingMs,
				);
				if (Schema.is(Blocked)(raw))
					return {
						state: "failed",
						result: { committed: false, reason: raw.reason, disposition: raw.state },
					};
				const receipt = Schema.decodeUnknownSync(ConnectorReceipt)(raw);
				if (receipt.effectKey === effectKey && receipt.bindingDigest === bindingDigest)
					return { state: "committed", result: { ...receipt } };
			} catch {}
			return { state: "unknown", result: { reason: "Destination confirmation unavailable." } };
		},
		reconcile: (scope, domain, effectKey, bindingDigest, audience) =>
			inspect(scope, domain, audience, async (r) => {
				const raw = await invoke(r, "reconcile", { scope, domain, effectKey, bindingDigest });
				const receipt = Schema.decodeUnknownOption(ConnectorReceipt)(raw);
				return receipt._tag === "Some" &&
					receipt.value.effectKey === effectKey &&
					receipt.value.bindingDigest === bindingDigest
					? { state: "committed", result: receipt.value }
					: { state: "unknown", reason: "No matching destination receipt." };
			}),
	};
}
