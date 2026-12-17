import { mcpAnswerProblem, mcpPrivateField } from "@hudson/protocol/mcp";
import type { QuestionnaireQuestion } from "@hudson/ui";
import type { QuestionnaireState } from "@hudson/ui-logic";
import type { McpForm } from "./room-questions.ts";

type Row = Readonly<Record<string, unknown>>;
type Field = {
	readonly name: string;
	readonly type: string;
	readonly question: QuestionnaireQuestion;
};
export type McpQuestionnaire = {
	readonly form: typeof McpForm.Type;
	readonly prompt: QuestionnaireQuestion;
	readonly fields: readonly Field[];
};

const row = (value: unknown): value is Row =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const choices = (schema: Row) => {
	if (Array.isArray(schema.enum) && schema.enum.every((value) => typeof value === "string")) {
		const labels = Array.isArray(schema.enumNames) ? schema.enumNames : [];
		return schema.enum.map((value, index) => ({
			value,
			label: typeof labels[index] === "string" ? labels[index] : value,
		}));
	}
	const values = schema.oneOf ?? schema.anyOf;
	if (!Array.isArray(values)) return;
	const options = values.flatMap((value) =>
		row(value) && typeof value.const === "string"
			? [{ value: value.const, label: typeof value.title === "string" ? value.title : value.const }]
			: [],
	);
	return options.length === values.length ? options : undefined;
};

const formField = (name: string, def: Row, index: number, required: boolean): Field | undefined => {
	const type = def.type;
	if (
		type !== "string" &&
		type !== "array" &&
		type !== "number" &&
		type !== "integer" &&
		type !== "boolean"
	)
		return;
	const options =
		type === "boolean"
			? [
					{ value: "true", label: "Yes" },
					{ value: "false", label: "No" },
				]
			: choices(type === "array" && row(def.items) ? def.items : def);
	if (type === "array" && !options?.length) return;
	const title = typeof def.title === "string" && def.title ? def.title : name;
	return {
		name,
		type,
		question: {
			id: `mcp_field_${index}`,
			kind: type === "array" ? "multi" : options?.length ? "single" : "text",
			title,
			required,
			options,
			description: typeof def.description === "string" ? def.description : undefined,
		},
	};
};

export function mcpQuestions(form: typeof McpForm.Type, server: string, tool: string | undefined) {
	const fields: Field[] = [];
	const note = [tool ? `${server} · ${tool}` : server];
	let blocked: string | undefined;
	if (form.mode === "form" && row(form.fields)) {
		for (const [key, def] of Object.entries(form.fields)) {
			if (!row(def) || mcpPrivateField(key, def)) {
				blocked = "This request includes a private field. Use the server’s sign-in flow instead.";
				break;
			}
			const field = formField(key, def, fields.length, form.required?.includes(key) ?? false);
			if (!field) {
				blocked = "This server requested a field Hudson cannot display.";
				break;
			}
			fields.push(field);
		}
	} else if (
		form.mode === "url" &&
		form.url &&
		URL.canParse(form.url) &&
		new URL(form.url).protocol === "https:"
	) {
		note.push("Open this link in your browser and confirm when you have finished.", form.url);
	} else blocked = "This server requested a form Hudson cannot display.";
	if (blocked) note.push(blocked);
	const prompt: QuestionnaireQuestion = {
		id: "mcp_action",
		title: form.message,
		kind: "single",
		required: true,
		description: note.join("\n\n"),
		options: [
			...(blocked
				? []
				: [{ value: "accept", label: form.mode === "url" ? "I’ve finished" : "Answer" }]),
			{ value: "decline", label: "Decline" },
			{ value: "cancel", label: "Cancel request" },
		],
	};
	return { mcp: { form, fields: blocked ? [] : fields, prompt }, questions: [prompt] };
}

export function mcpReply(data: McpQuestionnaire, answers: QuestionnaireState["answers"]) {
	const action = answers.mcp_action;
	if (action !== "cancel" && action !== "accept" && action !== "decline")
		return { error: "Choose how to respond." };
	if (action !== "accept" || data.form.mode === "url")
		return { resolution: { kind: "elicitation", action } as const };
	const content = Object.fromEntries(
		data.fields.flatMap(({ name, type, question }) => {
			const raw = answers[question.id];
			if (raw === undefined || raw === "" || raw.length === 0) return [];
			const value =
				type === "boolean"
					? raw === "true"
					: type === "number" || type === "integer"
						? Number(raw)
						: raw;
			return [[name, value]];
		}),
	);
	const error = mcpAnswerProblem(data.form, action, content);
	return error ? { error } : { resolution: { kind: "elicitation", action, content } as const };
}
