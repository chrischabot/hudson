import { WebsiteProgram, type WebsiteProgramStep } from "@hudson/protocol/bp";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { compileJsonSchema } from "@hudson/protocol/json-schema-runtime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { WebsiteRecording } from "./browser/recording.ts";
import { brokerPreEffectFault } from "./errors.ts";
import type { BrokerLedgerService } from "./ledger.ts";
import {
	authenticWebsiteData,
	readWebsiteDocument,
	signWebsiteData,
	storeWebsiteDocument,
} from "./website-store.ts";

const Slot = Schema.Struct({
	name: Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_]*$/u)),
	step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	kind: Schema.optionalKey(Schema.Literals(["string", "integer", "number", "boolean"])),
});
const decodeSlots = Schema.decodeUnknownSync(Schema.Array(Slot));
const decodeProgram = Schema.decodeUnknownSync(WebsiteProgram);
type Args = Readonly<Record<string, unknown>>;
interface Revision {
	readonly name: string;
	readonly version: number;
	readonly owner_thread_id: string;
	readonly scope: string;
	readonly draft_id: string;
	readonly program_json: string;
	readonly digest: string;
	readonly signature: string;
}
function invalid(message: string): never {
	throw new Error(message);
}
function text(value: unknown, field: string) {
	if (typeof value !== "string" || !value.trim()) invalid(`A non-empty ${field} is required.`);
	return value.trim();
}
function matchSite(url: URL, site: string) {
	return [url.hostname, url.host, url.origin, `${url.origin}/`].some(
		(candidate) => candidate.toLowerCase() === site.toLowerCase(),
	);
}
function compileRecording(args: Args, record: unknown) {
	const recording = Schema.decodeUnknownSync(WebsiteRecording)(record);
	const start = new URL(recording.startedUrl);
	const site = text(args.site, "site");
	if (!matchSite(start, site)) invalid("The site must match the recorded origin.");
	const slots = new Map<number, typeof Slot.Type>();
	for (const slot of decodeSlots(args.slots ?? [])) {
		const action = recording.steps[slot.step];
		if (
			!action ||
			(action.kind !== "fill" && action.kind !== "select") ||
			(action.kind === "fill" && action.sensitive) ||
			slots.has(slot.step)
		)
			invalid("Each slot must refer to one distinct, non-private fill or select step.");
		slots.set(slot.step, slot);
	}
	const properties = new Map<string, { type: string }>();
	const steps: WebsiteProgramStep[] = [{ op: "navigate", url: { literal: start.href } }];
	const submit = args.submit_step;
	const hold = args.hold_before_step;
	if (
		submit !== undefined &&
		(typeof submit !== "number" || recording.steps[submit]?.kind !== "click")
	)
		invalid("The zero-based submit step must be a recorded click.");
	if (
		hold !== undefined &&
		(typeof hold !== "number" ||
			!recording.steps[hold] ||
			(typeof submit === "number" && hold > submit))
	)
		invalid("The hold must reference a step at or before submission.");
	if (args.payment)
		invalid(
			"Payment requires a separate owner-approved checkout. A recording cannot authorize a charge.",
		);
	let origin = start.origin;
	for (const [i, action] of recording.steps.entries()) {
		if (action.kind === "navigation") {
			origin = new URL(action.url).origin;
			if (origin !== start.origin) invalid("A recording cannot replay across site boundaries.");
			steps.push({ op: "navigate", url: { literal: action.url } });
			continue;
		}
		const target = { selectors: [{ literal: action.selector }] };
		if (action.kind === "click") {
			steps.push({ op: "click", target, ...(i === submit ? { submit: true as const } : {}) });
		} else if (action.kind === "check") {
			steps.push({ op: "check", target, checked: action.checked });
		} else if (action.kind === "fill" && action.sensitive) {
			if (action.sensitive === "card") invalid("Use the owner-approved checkout for card entry.");
			steps.push({ op: action.sensitive === "password" ? "login" : "code", origin });
		} else {
			const slot = slots.get(i) ?? { name: `field_${i}`, step: i };
			if (properties.has(slot.name) || Object.hasOwn(Object.prototype, slot.name))
				invalid("Use a distinct name for each input.");
			properties.set(slot.name, { type: slot.kind ?? "string" });
			steps.push({ op: action.kind, target, value: { slot: slot.name } });
		}
	}
	if (new URL(recording.endedUrl).origin !== start.origin)
		invalid("The final site is outside the recorded origin.");
	const input_schema = args.input_schema ?? {
		type: "object",
		properties: Object.fromEntries(properties),
		required: [...properties.keys()],
		additionalProperties: false,
	};
	const outputs = Schema.decodeUnknownSync(Schema.Array(Schema.String))(args.outputs ?? []).map(
		(raw) => {
			const name = text(raw, "output selector");
			return { name, selector: name };
		},
	);
	if (new Set(outputs.map((item) => item.name)).size !== outputs.length)
		invalid("Output selectors must be unique.");
	const output_schema = args.output_schema ?? {
		type: "object",
		properties: Object.fromEntries(outputs.map(({ name }) => [name, { type: "string" }])),
		required: outputs.map(({ name }) => name),
		additionalProperties: false,
	};
	if (!compileJsonSchema(input_schema).ok || !compileJsonSchema(output_schema).ok)
		invalid("Invalid input or output JSON schema.");
	const confirmation =
		args.confirmation !== undefined ? text(args.confirmation, "confirmation") : undefined;
	if (submit !== undefined && !confirmation)
		invalid("A submission must declare confirmation text.");
	const goal = text(args.goal, "goal");
	const digest = sha256Hex(canonicalJson(recording));
	const program = decodeProgram({
		format: "hudson.website-operation/1",
		name: text(args.name, "operation name"),
		site,
		goal,
		origins: [start.origin],
		input_schema,
		output_schema,
		effect: {
			summary: args.effect !== undefined ? text(args.effect, "effect") : goal,
			class: submit === undefined ? "A2" : "C1",
			audience: "self",
			reversible: submit === undefined ? "yes" : "no",
			principal: "owner",
			route: "browser",
		},
		steps,
		outputs,
		login: steps.some((step) => step.op === "login"),
		...(typeof submit === "number" ? { submit: submit + 1 } : {}),
		...(typeof hold === "number" ? { hold: hold + 1 } : {}),
		...(confirmation
			? {
					confirm: { text: { literal: confirmation }, timeoutMs: 10000 },
					...(typeof submit === "number" && recording.endedUrl !== recording.startedUrl
						? {
								reconcile: {
									prefix: 0,
									url: { literal: recording.endedUrl },
									text: { literal: confirmation },
								},
							}
						: {}),
				}
			: {}),
		recording: { steps: recording.steps.length, digest },
	});
	return program;
}

function signatureData(row: Omit<Revision, "signature">) {
	return [row.name, row.version, row.owner_thread_id, row.scope, row.draft_id, row.digest];
}

export function makeWebsiteCatalogue(
	ledger: BrokerLedgerService,
	key: Uint8Array,
	allowProgram: boolean,
) {
	const verified = (row: Revision) =>
		Effect.try({
			try: () => {
				if (
					sha256Hex(row.program_json) !== row.digest ||
					!authenticWebsiteData(key, signatureData(row), row.signature)
				)
					invalid("The operation signature could not be verified.");
				return decodeProgram(JSON.parse(row.program_json));
			},
			catch: () =>
				brokerPreEffectFault(
					"denied",
					{ reason: "website_signature_invalid" },
					"The website revision could not be verified.",
				),
		});
	const read = (threadId: string, name: string, version?: unknown) =>
		Effect.gen(function* () {
			if (version !== undefined && !/^[1-9]\d*$/u.test(String(version)))
				return yield* Effect.fail(brokerPreEffectFault("invalid", { path: "args.version" }));
			const row = ledger.db
				.query<Revision, [string, string | null, string | null]>(
					"SELECT * FROM broker_website_revision WHERE name=? AND (? IS NULL OR version=?) ORDER BY version DESC LIMIT 1",
				)
				.get(
					name,
					version === undefined ? null : String(version),
					version === undefined ? null : String(version),
				);
			if (!row)
				return yield* Effect.fail(
					brokerPreEffectFault(
						"not_found",
						{ operation: name },
						"Published operation or version not found.",
					),
				);
			if (row.owner_thread_id !== threadId)
				return yield* Effect.fail(
					brokerPreEffectFault("denied", { reason: "recipe_owned_by_another_thread" }),
				);
			return { ...row, program: yield* verified(row) };
		});
	const search = (threadId: string, args: Args) =>
		Effect.gen(function* () {
			const rows = ledger.db
				.query<Revision, [string]>(
					"SELECT * FROM broker_website_revision WHERE owner_thread_id=? ORDER BY name, version DESC",
				)
				.all(threadId);
			const query = typeof args.query === "string" ? args.query.toLowerCase().trim() : "";
			const operations = [];
			for (const row of rows) {
				const p = yield* verified(row);
				if (
					typeof args.site === "string" &&
					p.site !== args.site &&
					!p.origins.some((origin) => matchSite(new URL(origin), args.site as string))
				)
					continue;
				if (
					query &&
					![p.name, p.site, p.goal, p.effect.summary].some((value) =>
						value.toLowerCase().includes(query),
					)
				)
					continue;
				operations.push({
					name: p.name,
					operation: p.name,
					site: p.site,
					goal: p.goal,
					summary: p.effect.summary,
					version: row.version,
					digest: row.digest,
					scope: row.scope,
					input_schema: p.input_schema,
					output_schema: p.output_schema,
					requires_login: p.login,
				});
			}
			return { operations };
		});
	const build = (threadId: string, args: Args) =>
		Effect.gen(function* () {
			const recording = readWebsiteDocument(ledger, key, threadId, "recording", args.demonstration);
			if (!recording)
				return yield* Effect.fail(
					brokerPreEffectFault(
						"not_found",
						{ reason: "recording_missing" },
						"Use a completed demonstration from this thread.",
					),
				);
			const program = yield* Effect.try({
				try: () => compileRecording(args, recording),
				catch: (cause) =>
					brokerPreEffectFault(
						"invalid",
						{ reason: "invalid_website_draft" },
						cause instanceof Error ? cause.message : "Invalid website draft.",
					),
			});
			const draft_id = yield* storeWebsiteDocument(ledger, key, threadId, "draft", program);
			return {
				built: true,
				draft_id,
				name: program.name,
				digest: sha256Hex(canonicalJson(program)),
				steps: program.steps,
				input_schema: program.input_schema,
				output_schema: program.output_schema,
				validation: { ok: true, mode: "static", executed: false },
				hasReconcile: !!program.reconcile,
			};
		});
	const publish = (threadId: string, args: Args, now: number, fromTool: boolean) =>
		Effect.gen(function* () {
			if (args.scope !== undefined && args.scope !== "thread")
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ reason: "website_scope_unavailable" },
						"This connection can publish to its own thread only.",
					),
				);
			const internal = allowProgram && !fromTool && args.program !== undefined;
			const value = internal
				? args.program
				: readWebsiteDocument(ledger, key, threadId, "draft", args.draft_id);
			if (!value)
				return yield* Effect.fail(
					brokerPreEffectFault(
						"not_found",
						{ reason: "draft_missing" },
						"Build a draft in this thread first.",
					),
				);
			const program = yield* Effect.try({
				try: () => decodeProgram(value),
				catch: () => brokerPreEffectFault("invalid", { reason: "invalid_program" }),
			});
			const program_json = canonicalJson(
				args.summary === undefined
					? program
					: {
							...program,
							effect: {
								...program.effect,
								summary: String(args.summary).trim() || program.effect.summary,
							},
						},
			);
			const digest = sha256Hex(program_json);
			const draft_id = internal
				? sha256Hex(canonicalJson([threadId, digest]))
				: String(args.draft_id);
			const name = program.name;
			const created = yield* ledger.withTx((db) => {
				const previous = db
					.query<Revision, [string]>(
						"SELECT * FROM broker_website_revision WHERE name=? ORDER BY version DESC LIMIT 1",
					)
					.get(name);
				if (previous && previous.owner_thread_id !== threadId) return "denied" as const;
				const replay = db
					.query<Revision, [string]>("SELECT * FROM broker_website_revision WHERE draft_id=?")
					.get(draft_id);
				if (replay) return replay.digest === digest ? replay : ("conflict" as const);
				const version = (previous?.version ?? 0) + 1;
				const row = {
					name,
					version,
					owner_thread_id: threadId,
					scope: "thread",
					draft_id,
					program_json,
					digest,
				};
				const signature = signWebsiteData(key, signatureData(row));
				db.query(
					"INSERT INTO broker_website_revision(name,version,owner_thread_id,draft_id,scope,program_json,digest,signature,published_at) VALUES(?,?,?,?,?,?,?,?,?)",
				).run(name, version, threadId, draft_id, "thread", program_json, digest, signature, now);
				return { ...row, signature };
			});
			if (typeof created === "string")
				return yield* Effect.fail(
					brokerPreEffectFault(created, { operation: name, reason: "website_revision_conflict" }),
				);
			yield* verified(created);
			return {
				published: true,
				operation: name,
				name,
				version: created.version,
				digest,
				scope: created.scope,
			};
		});
	return { build, publish, search, read };
}
