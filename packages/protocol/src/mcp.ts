import * as Schema from "effect/Schema";
import { NonEmptyText, ValidUrl } from "./fields.ts";
import { validateJsonSchema } from "./json-schema-runtime.ts";
import { BP1_MAX_DECODED_BYTES } from "./limits.ts";
import { args, stored } from "./schema.ts";

export const McpCatalogueFields = {
	name: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,128}$/u))),
	namespace: Schema.optionalKey(Schema.String),
	title: Schema.optionalKey(Schema.String),
	summary: Schema.String.pipe(Schema.check(Schema.isMaxLength(160))),
	description: Schema.optionalKey(
		Schema.String.pipe(Schema.check(Schema.isMaxLength(BP1_MAX_DECODED_BYTES))),
	),
	tags: Schema.Array(Schema.String).pipe(Schema.check(Schema.isMaxLength(12))),
	examples: Schema.optionalKey(Schema.Array(Schema.String)),
	params: Schema.optionalKey(
		stored({
			names: Schema.Array(Schema.String),
			text: Schema.String,
			signature: Schema.String.pipe(Schema.check(Schema.isMaxLength(300))),
		}),
	),
} as const;

export const McpNativeSearchCards = Schema.Array(
	args({
		id: Schema.String.check(Schema.isPattern(/^(?:builtin|local):[A-Za-z0-9_.:-]+$/u)),
		name: NonEmptyText,
		namespace: Schema.String,
		tags: Schema.Array(Schema.String),
		summary: Schema.String,
		description: Schema.String,
		parameterText: Schema.String,
	}),
).check(Schema.isMaxLength(512));

export const McpWebSearch = args({
	tool: NonEmptyText,
	queryParameter: Schema.optionalKey(NonEmptyText),
	limitParameter: Schema.optionalKey(NonEmptyText),
});

export const CodexProfileTransport = args({
	type: Schema.Literal("codex"),
	server: NonEmptyText,
	command: NonEmptyText,
});

const McpHttpUrl = Schema.Union([
	ValidUrl,
	Schema.String.pipe(
		Schema.check(Schema.isPattern(/\$\{(?:env:[A-Za-z_][A-Za-z0-9_]*|workspace|home)\}/u)),
	),
]);

export const McpStoredTransport = Schema.Union([
	CodexProfileTransport,
	stored({
		type: Schema.Literal("stdio"),
		command: NonEmptyText,
		args: Schema.optionalKey(Schema.Array(Schema.String)),
		env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		cwd: Schema.optionalKey(Schema.String),
	}),
	stored({
		type: Schema.Literal("http"),
		url: McpHttpUrl,
		headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	}),
]);

export const McpStoredAuth = stored({
	mode: Schema.Literals(["oauth", "client_credentials", "ema", "bearer", "none"]),
	scopes: Schema.optionalKey(Schema.Array(Schema.String)),
	clientId: Schema.optionalKey(Schema.NullOr(Schema.String)),
	credential: Schema.optionalKey(Schema.String),
});

export function mcpPrivateField(
	key: string,
	field: {
		readonly title?: unknown;
		readonly secret?: unknown;
		readonly format?: unknown;
		readonly writeOnly?: unknown;
	},
): boolean {
	return (
		field.secret === true ||
		field.writeOnly === true ||
		field.format === "password" ||
		/(?:password|passphrase|token|api[ _-]?key|credential|secret|one[ _-]?time[ _-]?(?:code|password))/iu.test(
			`${key} ${typeof field.title === "string" ? field.title : ""}`,
		)
	);
}

const dictionary = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export function mcpAnswerProblem(
	question: unknown,
	action: "accept" | "decline" | "cancel",
	content?: Readonly<Record<string, unknown>>,
): string | undefined {
	if (action !== "accept")
		return content === undefined
			? undefined
			: "A declined or cancelled request cannot include answers.";
	if (!dictionary(question)) return "This request has no form.";
	if (question.mode === "url")
		return content === undefined ? undefined : "A link confirmation cannot include answers.";
	if (question.mode !== "form" || !dictionary(question.fields))
		return "This request is not a form.";
	const fields = question.fields;
	for (const key of Object.keys(content ?? {})) {
		const field = fields[key];
		if (!Object.hasOwn(fields, key) || !dictionary(field))
			return "This field is not part of the request.";
		if (mcpPrivateField(key, field)) return "Use the server’s sign-in flow for private fields.";
	}
	const checked = validateJsonSchema(
		{
			type: "object",
			properties: fields,
			required: question.required ?? [],
			additionalProperties: false,
		},
		content ?? {},
		{ assertFormats: true },
	);
	if (!checked.ok) {
		const issue = checked.issues[0];
		const key = issue?.segments[0];
		const field = typeof key === "string" ? fields[key] : undefined;
		const label = dictionary(field) && typeof field.title === "string" ? field.title : key;
		return label
			? `Check the answer for ${label}.`
			: "Check the required answers for this request.";
	}
}
