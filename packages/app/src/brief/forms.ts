import type * as Html from "@effect/ui/html/Html";
import type { Place } from "@hudson/protocol/ssp/inbox";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Emit } from "../inbox/rows.ts";
import { link } from "./entry.ts";

const Within = Schema.Literals(["", "today", "tomorrow", "week"]);
const PlaceForm = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("direct"), goal: Schema.String, evidence: Schema.String }),
	Schema.Struct({
		kind: Schema.Literal("follow"),
		missionId: Schema.String,
		question: Schema.String,
		within: Within,
	}),
]);
type PlaceForm = typeof PlaceForm.Type;
const readForm = Schema.decodeUnknownOption(Schema.fromJsonString(PlaceForm));

export interface OwnerForm {
	readonly form: PlaceForm;
	readonly requestId: string | null;
	readonly sending: boolean;
	readonly message: string | null;
}

export const openForm = (form: PlaceForm): OwnerForm => ({
	form,
	requestId: null,
	sending: false,
	message: null,
});

export const heldForm = (text: string | undefined): OwnerForm | null =>
	Option.match(readForm(text), { onNone: () => null, onSome: openForm });

export const emptyForm = (kind: string, place: Place): PlaceForm | null => {
	if (kind === "direct") return { kind, goal: place.goal ?? "", evidence: "" };
	const [first] = place.others;
	return first ? { kind: "follow", missionId: first.missionId, question: "", within: "" } : null;
};

export const editForm = (form: PlaceForm, field: string, value: string): PlaceForm => {
	if (!Object.hasOwn(form, field) || field === "kind") return form;
	return Option.getOrElse(
		Schema.decodeUnknownOption(PlaceForm)({ ...form, [field]: value }),
		() => form,
	);
};

const DAYS = { "": 0, today: 0, tomorrow: 1, week: 7 } as const;
const dueAt = (within: typeof Within.Type, nowMs: number): number | null => {
	if (within === "") return null;
	const due = new Date(nowMs);
	due.setDate(due.getDate() + DAYS[within]);
	due.setHours(23, 59, 0, 0);
	return due.getTime();
};

export const formCall = (place: Place, form: PlaceForm, nowMs: number) => {
	const at = { scope: place.scope, placeId: place.placeId };
	return form.kind === "direct"
		? {
				method: "studio.direct",
				params: { ...at, goal: form.goal.trim(), evidence: form.evidence.trim() },
				sent: "Sent to the orchestrator.",
			}
		: {
				method: "studio.follow",
				params: {
					...at,
					missionId: form.missionId,
					question: form.question.trim(),
					dueMs: dueAt(form.within, nowMs),
				},
				sent: "Asked.",
			};
};

export const canSend = (place: Place, form: PlaceForm): boolean =>
	form.kind === "direct"
		? form.goal.trim() !== "" && form.goal.trim() !== place.goal
		: form.question.trim() !== "";

type Change<Msg> = (field: string, value: string) => Msg;

function directFields<Msg>(
	h: Html.H<Msg>,
	form: Extract<PlaceForm, { kind: "direct" }>,
	change: Change<Msg>,
) {
	return [
		h.textarea
			.attrs({ rows: "2", maxlength: "400", "aria-label": "Goal", "data-brief-id": "direct" })
			.value(form.goal)
			.on("input", ({ value }) => change("goal", value)),
		h.textarea
			.attrs({
				rows: "1",
				maxlength: "200",
				"aria-label": "What would show you it worked?",
				placeholder: "What would show you it worked?",
			})
			.value(form.evidence)
			.on("input", ({ value }) => change("evidence", value)),
	];
}

function followFields<Msg>(
	h: Html.H<Msg>,
	place: Place,
	form: Extract<PlaceForm, { kind: "follow" }>,
	change: Change<Msg>,
) {
	return [
		h.select
			.attr("aria-label", "Team")
			.value(form.missionId)
			.on("change", ({ value }) => change("missionId", value))
			.children(
				place.others.map(({ missionId, title }) =>
					h.option.key(missionId).attr("value", missionId).children(title),
				),
			),
		h.textarea
			.attrs({
				rows: "2",
				maxlength: "800",
				"aria-label": "Question",
				placeholder: "Your question",
				"data-brief-id": "follow",
			})
			.value(form.question)
			.on("input", ({ value }) => change("question", value)),
	];
}

function formView<Msg>(h: Html.H<Msg>, place: Place, owner: OwnerForm, emit: Emit<Msg>) {
	const { form, message, sending } = owner;
	const direct = form.kind === "direct";
	const change: Change<Msg> = (field, value) =>
		emit({ kind: "brief", id: "write", value: `${field}=${value}` });
	return h.form
		.key(form.kind)
		.attrs({
			"data-slot": "brief-form",
			"aria-label": direct ? "Change the goal" : "Ask another team",
			"aria-busy": sending ? "true" : "false",
		})
		.on("submit", () => emit({ kind: "brief", id: "send" }), { preventDefault: true })
		.children(
			...(form.kind === "direct"
				? directFields(h, form, change)
				: followFields(h, place, form, change)),
			message ? h.p.attr("role", "alert").children(message) : null,
			h.div.children(
				form.kind === "follow"
					? h.select
							.attr("aria-label", "Answer by")
							.value(form.within)
							.on("change", ({ value }) => change("within", value))
							.children(
								h.option.attr("value", "").children("No deadline"),
								h.option.attr("value", "today").children("Answer today"),
								h.option.attr("value", "tomorrow").children("Answer by tomorrow"),
								h.option.attr("value", "week").children("Answer within a week"),
							)
					: null,
				link(h, {
					id: "form/cancel",
					onPress: emit({ kind: "brief", id: "cancel" }),
					children: "Cancel",
					quiet: true,
				}),
				h.button
					.attrs({
						type: "submit",
						"data-slot": "inbox-send",
						...(sending || !canSend(place, form) ? { disabled: "" } : {}),
					})
					.children(direct ? "Tell the orchestrator" : "Ask"),
			),
		);
}

const day = (ms: number, nowMs: number) =>
	new Date(ms).toDateString() === new Date(nowMs).toDateString()
		? "today"
		: `by ${new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" }).format(ms)}`;

export function goalView<Msg>(
	h: Html.H<Msg>,
	place: Place,
	owner: OwnerForm | null,
	emit: Emit<Msg>,
) {
	if (owner?.form.kind === "direct") return formView(h, place, owner, emit);
	const pending = place.directions.find(({ state }) => state === "sent" || state === "delivered");
	return h.div
		.key("goal")
		.attr("data-slot", "brief-goal")
		.children(
			place.goal ? h.p.children(place.goal) : null,
			pending
				? h.p
						.attrs({ role: "status", "data-slot": "brief-pending" })
						.children(
							h.span.children(pending.goal),
							pending.state === "sent"
								? " On its way to the orchestrator."
								: " The orchestrator has this and will say if it works.",
						)
				: place.missionId === null
					? null
					: link(h, {
							id: "direct",
							onPress: emit({ kind: "brief", id: "form", value: "direct" }),
							children: "Change the goal",
							quiet: true,
						}),
		);
}

export function askingView<Msg>(
	h: Html.H<Msg>,
	place: Place,
	owner: OwnerForm | null,
	nowMs: number,
	emit: Emit<Msg>,
) {
	const open = place.follows.filter(({ state }) => state === "waiting");
	const asking = owner?.form.kind === "follow" ? owner : null;
	const canAsk = place.missionId !== null && place.others.length > 0;
	if (open.length === 0 && !canAsk) return null;
	return h.section.key("other-teams").children(
		h.h2.children("Other teams"),
		open.length === 0
			? null
			: h.ul.children(
					open.map(({ asked, dueAt: due, followId, question }) =>
						h.li
							.key(followId)
							.children(
								h.strong.children(question),
								h.p.children(
									`${asked} will answer you and this team${due === null ? "" : ` ${day(due, nowMs)}`}.`,
								),
							),
					),
				),
		asking
			? formView(h, place, asking, emit)
			: canAsk
				? link(h, {
						id: "follow",
						onPress: emit({ kind: "brief", id: "form", value: "follow" }),
						children: "Ask another team",
					})
				: null,
	);
}
