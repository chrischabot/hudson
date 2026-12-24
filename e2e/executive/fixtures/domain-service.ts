import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { Domains, PreparedConnector } from "@hudson/protocol/executive-connectors";

type Domain = keyof typeof Domains;
type Item = {
	id: string;
	title: string;
	revision: string;
	evidence: string;
	attributes: Record<string, string | number | boolean>;
};
export function domainService(stack: AsyncDisposableStack) {
	const records = new Map<Domain, Item[]>(),
		offers = new Map<
			string,
			{
				revision: string;
				merchant: string;
				amountMinor: number;
				fields: string[];
				terms: string;
				expiresMs: number;
				currency: string;
				block?: string;
			}
		>();
	type Receipt = {
		effectKey: string;
		bindingDigest: string;
		receipt: string;
		quote: PreparedConnector;
	};
	const dir = mkdtempSync(join(tmpdir(), "hudson-domain-"));
	stack.defer(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "destination.sqlite");
	let database = new Database(path);
	database.exec(
		"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE receipts(scope TEXT NOT NULL,domain TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,domain,key)) STRICT",
	);
	stack.defer(() => database.close());
	const inspect = (scope: string, domain: string, key: string) => {
		const row = database
			.query<{ payload: string }, [string, string, string]>(
				"SELECT payload FROM receipts WHERE scope=? AND domain=? AND key=?",
			)
			.get(scope, domain, key);
		return row ? (JSON.parse(row.payload) as Receipt) : undefined;
	};
	const reads: Domain[] = [];
	const requests: { domain: Domain; op: string }[] = [];
	let lostAck: Promise<unknown> | undefined;
	const commitRefusals = new Map<string, "stale" | "human_required" | "unavailable">();
	const endpoint = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			if (req.method !== "POST")
				return new Response(null, { status: 405, headers: { Allow: "POST" } });
			const [, domain, op] = new URL(req.url).pathname.split("/") as [string, Domain, string];
			const b = await req.json();
			requests.push({ domain, op });
			if (op === "read") {
				reads.push(domain);
				const all = records.get(domain) ?? [],
					start = Number(b.after ?? 0);
				return Response.json({
					records: all.slice(start, start + b.limit),
					...(start + b.limit < all.length ? { next: String(start + b.limit) } : {}),
				});
			}
			const offer = offers.get(`${domain}/${b.target ?? b.quote?.target}`);
			if (op === "reconcile") {
				const row = inspect(b.scope, domain, b.effectKey);
				return Response.json(row ?? { state: "unknown" });
			}
			if (!offer || offer.block)
				return Response.json({
					state: offer?.block ?? "stale",
					reason:
						offer?.block === "human_required"
							? "Complete CAPTCHA in the portal."
							: "The offer is no longer available.",
				});
			if (op === "prepare") {
				const { scope: _, ...input } = b;
				return Response.json({ ...input, ...offer });
			}
			if (
				op === "commit" &&
				req.headers.get("if-match") === JSON.stringify(offer.revision) &&
				req.headers.get("idempotency-key") === b.effectKey
			) {
				const disposition = commitRefusals.get(b.effectKey);
				if (disposition) {
					commitRefusals.delete(b.effectKey);
					return Response.json({ state: disposition, reason: "Destination refused this attempt." });
				}
				const { domain: qd, operation, target, recipients, body, ...actual } = b.quote;
				if (qd !== domain || canonicalJson(actual) !== canonicalJson(offer))
					return Response.json({ state: "stale", reason: "Quote changed." }, { status: 412 });
				let row = inspect(b.scope, domain, b.effectKey);
				if (!row) {
					row = {
						effectKey: b.effectKey,
						bindingDigest: b.bindingDigest,
						receipt: crypto.randomUUID(),
						quote: b.quote,
					};
					database.run(
						"INSERT INTO receipts VALUES(?,?,?,?)",
						b.scope,
						domain,
						b.effectKey,
						JSON.stringify(row),
					);
				}
				if (lostAck) {
					const held = lostAck;
					lostAck = undefined;
					await held;
					return new Response("unconfirmed", { status: 503 });
				}
				return Response.json(row);
			}
			return Response.json({ state: "stale", reason: "Offer revision changed." }, { status: 412 });
		},
	});
	stack.defer(() => endpoint.stop(true));
	return {
		get ledger() {
			return new Map(
				database
					.query<{ key: string; payload: string }, []>(
						"SELECT key,payload FROM receipts ORDER BY rowid",
					)
					.all()
					.map((r) => [r.key, JSON.parse(r.payload) as Receipt]),
			);
		},
		commitRefusals,
		reopenLedger: () => {
			database.close();
			database = new Database(path);
		},
		records,
		reads,
		requests,
		loseAck: (held: Promise<unknown> = Promise.resolve()) => {
			lostAck = held;
		},
		offer(
			domain: Domain,
			id: string,
			terms: Partial<NonNullable<ReturnType<typeof offers.get>>> = {},
		) {
			offers.set(`${domain}/${id}`, {
				revision: "v1",
				merchant: domain,
				fields: [],
				currency: "GBP",
				amountMinor: 0,
				terms: "Single fulfillment",
				expiresMs: Date.now() + 7 * 86400000,
				...terms,
			});
		},
		configure: (home: string, scope: string, domains: Domain[], audience = ["*"]) =>
			writeFile(
				join(home, "executive-connectors.json"),
				JSON.stringify(
					domains.map((domain) => ({
						scope,
						domain,
						audience,
						baseURL: `${endpoint.url.origin}/${domain}`,
					})),
				),
				{ mode: 0o600 },
			),
	};
}
