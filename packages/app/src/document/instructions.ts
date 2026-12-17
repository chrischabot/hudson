import type * as Html from "@effect/ui/html/Html";
import type { InstructionWords } from "@hudson/protocol/decision-view";
import type { SspResult } from "@hudson/protocol/ssp";
import type { Instruction } from "@hudson/protocol/ssp/instruction";
import * as Schema from "effect/Schema";
import { instructionTerms } from "../inbox/instruction.ts";
import type { Emit } from "../inbox/rows.ts";

export const InstructionForm = Schema.Struct({
	instructionId: Schema.NullOr(Schema.String),
	version: Schema.Int,
	words: Schema.String,
	example: Schema.String,
	except: Schema.String,
	until: Schema.String,
});
export type InstructionForm = typeof InstructionForm.Type;

export type Instructions = SspResult<"instruction.list">;

const local = (at: number) => {
	const date = new Date(at);
	date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
	return date.toISOString().slice(0, 10);
};

export const instructionForm = (entry: Instruction | undefined): InstructionForm => ({
	instructionId: entry?.instructionId ?? null,
	version: entry?.version ?? 0,
	words: entry?.words ?? "",
	example: entry?.example ?? "",
	except: entry?.except ?? "",
	until:
		entry?.until == null
			? ""
			: "mission" in entry.until
				? entry.until.mission
				: local(entry.until.at),
});

export const editInstruction = (
	form: InstructionForm,
	field: string,
	value: string,
): InstructionForm =>
	field === "words" || field === "example" || field === "except" || field === "until"
		? { ...form, [field]: value }
		: form;

const isDay = (until: string) => /^\d{4}-\d{2}-\d{2}$/u.test(until);

export const instructionBody = ({
	except,
	example,
	until,
	words,
}: InstructionForm): InstructionWords => ({
	words: words.trim(),
	example: example.trim(),
	except: except.trim(),
	until:
		until === ""
			? null
			: isDay(until)
				? { at: new Date(`${until}T23:59:00`).getTime() }
				: { mission: until },
});

const complete = ({ except, example, words }: InstructionForm) =>
	[words, example, except].every((text) => text.trim() !== "");

type Act<Msg> = (id: string, value?: string) => Msg;

function formView<Msg>(
	h: Html.H<Msg>,
	form: InstructionForm,
	missions: Instructions["missions"],
	act: Act<Msg>,
) {
	const change =
		(field: string) =>
		({ value }: { readonly value: string }) =>
			act("write", `${field}=${value}`);
	const field = (name: "words" | "example" | "except", label: string, focus?: string) =>
		h.label.key(name).children(
			h.span.children(label),
			h.textarea
				.attrs({
					rows: "1",
					maxlength: "300",
					...(focus ? { "data-document-focus": focus } : {}),
				})
				.value(form[name])
				.on("input", change(name)),
		);
	return h.form
		.key("form")
		.attrs({ "data-slot": "document-editor", "aria-label": "Instruction" })
		.on("submit", () => act("save"), { preventDefault: true })
		.children(
			field("words", "From now on", "instruction"),
			field("example", "For example"),
			field("except", "Still ask when"),
			h.div.children(
				h.select
					.attr("aria-label", "Until")
					.value(isDay(form.until) ? "day" : form.until)
					.on("change", ({ value }) =>
						act("write", `until=${value === "day" ? local(Date.now() + 7 * 86_400_000) : value}`),
					)
					.children(
						h.option.attr("value", "").children("Until I end it"),
						h.option.attr("value", "day").children("Until a day"),
						missions.map(({ missionId, title }) =>
							h.option.key(missionId).attr("value", missionId).children(`Until “${title}” is done`),
						),
					),
				isDay(form.until)
					? h.input
							.attrs({ type: "date", "aria-label": "Last day" })
							.value(form.until)
							.on("change", change("until"))
					: null,
				h.button
					.attrs({ type: "button", "data-slot": "brief-link", "data-quiet": "true" })
					.on("click", () => act("cancel"))
					.children("Cancel"),
				h.button
					.attrs({
						type: "submit",
						"data-slot": "inbox-send",
						...(complete(form) ? {} : { disabled: "" }),
					})
					.children("Save"),
			),
		);
}

function usesView<Msg>(h: Html.H<Msg>, { uses }: Instruction, scope: string, emit: Emit<Msg>) {
	return uses.length === 0
		? null
		: h.details.children(
				h.summary.children(
					`Settled ${uses.length === 1 ? "1 question" : `${uses.length} questions`}`,
				),
				h.ul.children(
					uses.map(({ answer, decisionId, question, refused }) =>
						h.li.key(decisionId).children(
							h.button
								.attrs({ type: "button", "data-slot": "brief-link", "data-quiet": "true" })
								.on("click", () => emit({ kind: "beside", id: `decision:${scope}/${decisionId}` }))
								.children(question),
							h.span.children(refused ? "You took this one back" : answer),
						),
					),
				),
			);
}

export function instructionsView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly scope: string;
		readonly known: Instructions;
		readonly form: InstructionForm | null;
		readonly emit: Emit<Msg>;
	},
) {
	const { emit, form, known, scope } = options;
	const act: Act<Msg> = (id, value) =>
		emit({ kind: "instruction", id, ...(value === undefined ? {} : { value }) });
	const live = known.instructions.filter(({ active }) => active);
	const past = known.instructions.filter(({ active, uses }) => !active && uses.length > 0);
	const button = (label: string, name: string, id: string, value: string) =>
		h.button
			.attrs({
				type: "button",
				"data-slot": "brief-link",
				"data-quiet": "true",
				"aria-label": `${label} “${name}”`,
			})
			.on("click", () => act(id, value))
			.children(label);
	return h.section
		.key("instructions")
		.attrs({ "data-slot": "document-instructions", "aria-label": "Settled in advance" })
		.children(
			h.h2.children("Settled in advance"),
			live.map((entry) =>
				form?.instructionId === entry.instructionId
					? formView(h, form, known.missions, act)
					: h.article
							.key(entry.instructionId)
							.attr("aria-label", entry.words)
							.children(
								instructionTerms(h, entry),
								usesView(h, entry, scope, emit),
								h.div.children(
									button("Change", entry.words, "edit", entry.instructionId),
									button("End", entry.words, "end", entry.instructionId),
								),
							),
			),
			form && form.instructionId === null
				? formView(h, form, known.missions, act)
				: h.button
						.key("add")
						.attrs({
							type: "button",
							"data-slot": "document-write",
							"data-document-focus": "add-instruction",
						})
						.on("click", () => act("edit", ""))
						.children("Settle something in advance…"),
			past.length === 0
				? null
				: h.details.key("past").children(
						h.summary.children("Ended"),
						past.map((entry) =>
							h.article
								.key(entry.instructionId)
								.attr("aria-label", entry.words)
								.children(h.p.children(entry.words), usesView(h, entry, scope, emit)),
						),
					),
		);
}
