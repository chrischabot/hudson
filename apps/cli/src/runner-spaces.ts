import { type RegisteredTool, ToolExecutionError } from "@hudson/agent/types";
import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";

const slug = {
	type: "string",
	pattern: "^[a-z0-9][a-z0-9-]{0,63}$",
	description: "Lowercase Space slug.",
};
const sqlParams = (maxItems: number) => ({
	type: "array",
	items: { type: ["string", "number", "null"] },
	maxItems,
	description: "Positional ? parameters.",
});
const description = { type: "string", maxLength: 500, description: "Short description." };
const kind = { type: "string", enum: ["ui_spec", "html"] };
const refreshScheduleId = {
	type: ["string", "null"],
	minLength: 1,
	maxLength: 120,
	description: "timer_create ID that refreshes this Space, or null.",
};

const object = (properties: Record<string, unknown>, required: readonly string[] = []) => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});

const TOOLS = {
	space_list: {
		method: "spaces.list",
		readOnly: true,
		description:
			"List Spaces (persistent SQLite boards); call before creating to avoid duplicates.",
		parameters: object({ pinnedOnly: { type: "boolean" } }),
		tags: ["space", "board", "tracker", "dashboard", "list"],
		signature: "space_list(args: { pinnedOnly?: boolean }): Promise<{ spaces: SpaceSummary[] }>;",
	},
	space_get: {
		method: "spaces.get",
		readOnly: true,
		description: "Read one Space: metadata, tables and current spec or html.",
		parameters: object({ slug }, ["slug"]),
		tags: ["space", "board", "read"],
		signature: "space_get(args: { slug: string }): Promise<Space>;",
	},
	space_create: {
		method: "spaces.create",
		readOnly: false,
		description:
			"Create a Space from a template or STRICT schemaSql, seed rows, and render a ui_spec or html view.",
		parameters: object(
			{
				slug,
				title: { type: "string", minLength: 1, maxLength: 120 },
				description,
				kind,
				template: { type: "string", enum: ["tracker", "comparison", "itinerary", "blank"] },
				schemaSql: { type: "string", maxLength: 16000 },
				seedSql: { type: "string", maxLength: 32000 },
				spec: { type: "string", description: "Hudson UI spec as a JSON object string." },
				html: { type: "string", maxLength: 200000 },
				pinned: { type: "boolean" },
				refreshScheduleId,
			},
			["slug", "title"],
		),
		tags: ["space", "board", "tracker", "create", "dashboard"],
		signature:
			"space_create(args: { slug: string; title: string; description?: string; kind?: 'ui_spec' | 'html'; template?: 'tracker' | 'comparison' | 'itinerary' | 'blank'; schemaSql?: string; seedSql?: string; spec?: string; html?: string; pinned?: boolean; refreshScheduleId?: string | null }): Promise<Space>;",
	},
	space_update: {
		method: "spaces.update",
		readOnly: false,
		description: "Update a Space's metadata or rebuild its spec/html from live query results.",
		parameters: object(
			{
				slug,
				title: { type: "string", minLength: 1, maxLength: 120 },
				description,
				kind,
				spec: {
					type: ["string", "null"],
					description: "Hudson UI spec as a JSON object string, or null to clear.",
				},
				html: { type: ["string", "null"], maxLength: 200000 },
				pinned: { type: "boolean" },
				refreshScheduleId,
				asOf: { type: ["integer", "null"], minimum: 0, description: "Epoch ms of the data." },
			},
			["slug"],
		),
		tags: ["space", "board", "update", "refresh"],
		signature:
			"space_update(args: { slug: string; title?: string; description?: string; kind?: 'ui_spec' | 'html'; spec?: string | null; html?: string | null; pinned?: boolean; refreshScheduleId?: string | null; asOf?: number | null }): Promise<Space>;",
	},
	space_query: {
		method: "spaces.query",
		readOnly: true,
		description: "Run a read-only SELECT/WITH against a Space's SQLite database.",
		parameters: object(
			{
				slug,
				sql: { type: "string", minLength: 1, maxLength: 8000 },
				params: sqlParams(100),
				limit: { type: "integer", minimum: 1, maximum: 1000 },
			},
			["slug", "sql"],
		),
		tags: ["space", "query", "select", "sql"],
		signature:
			"space_query(args: { slug: string; sql: string; params?: (string | number | null)[]; limit?: number }): Promise<{ columns: string[]; rows: object[] }>;",
	},
	space_mutate: {
		method: "spaces.mutate",
		readOnly: false,
		description: "Run a parameterized write against a Space's SQLite database.",
		parameters: object(
			{ slug, sql: { type: "string", minLength: 1, maxLength: 16000 }, params: sqlParams(200) },
			["slug", "sql"],
		),
		tags: ["space", "mutate", "insert", "update", "sql"],
		signature:
			"space_mutate(args: { slug: string; sql: string; params?: (string | number | null)[] }): Promise<{ changes: number; updatedAt: number }>;",
	},
	space_delete: {
		method: "spaces.delete",
		readOnly: false,
		description: "Permanently delete a Space and its SQLite file; only on explicit owner request.",
		parameters: object({ slug }, ["slug"]),
		tags: ["space", "delete", "remove"],
		signature: "space_delete(args: { slug: string }): Promise<{ slug: string; deleted: boolean }>;",
	},
} as const;

const decodeSpec = (args: Record<string, unknown>) =>
	Effect.try({
		try: () => {
			if (typeof args.spec !== "string") return args;
			const spec: unknown = JSON.parse(args.spec);
			if (typeof spec !== "object" || spec === null || Array.isArray(spec))
				throw new Error("spec must be a JSON object.");
			return { ...args, spec };
		},
		catch: (error) => `Invalid spec: ${error instanceof Error ? error.message : String(error)}`,
	});

export const makeSpaceTools = (input: {
	readonly threadId: string;
	readonly journal: ThreadJournalService;
	readonly call: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<unknown, { readonly message: string }>;
}): readonly RegisteredTool[] =>
	Object.entries(TOOLS).map(
		([name, spec]): RegisteredTool => ({
			name,
			description: spec.description,
			parameters: spec.parameters,
			policy: {
				namespace: "spaces",
				replay: "idempotent",
				readOnly: spec.readOnly,
				untrusted: false,
				deferred: true,
				tags: [...spec.tags],
				signature: spec.signature,
			},
			execute: (args, ctx) =>
				Effect.gen(function* () {
					const fail = (code: "unavailable" | "failed", message: string) =>
						new ToolExecutionError({ code, toolName: name, message });
					const createdMs = yield* input.journal
						.read((tx) => tx.getTask(ctx.taskId)?.created_ms)
						.pipe(Effect.mapError((error) => fail("failed", error.message)));
					const requestId = yield* deriveUuidv7ForCause(
						createdMs ?? 0,
						"hudson/space-tool/v1",
						input.threadId,
						String(ctx.taskId),
						ctx.callId,
					).pipe(Effect.mapError((error) => fail("failed", error.message)));
					const decoded = yield* decodeSpec(args).pipe(
						Effect.mapError((message) => fail("failed", message)),
					);
					const value = yield* input
						.call("spaces.agent", {
							threadId: input.threadId,
							taskId: String(ctx.taskId),
							toolCallId: ctx.callId,
							method: spec.method,
							input: decoded,
							requestId,
						})
						.pipe(Effect.mapError((error) => fail("failed", error.message)));
					if (value === undefined || value === null || typeof value !== "object")
						return yield* fail("unavailable", "The host returned no result.");
					return {
						content: [{ type: "text" as const, text: JSON.stringify(value) }],
						structured: value as Record<string, unknown>,
					};
				}),
		}),
	);
