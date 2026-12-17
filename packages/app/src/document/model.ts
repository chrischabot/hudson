import type { DocumentTrial, WorkingDocument } from "@hudson/protocol/ssp/document";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { encodeReview } from "../review/model.ts";
import { InstructionForm, type Instructions } from "./instructions.ts";

const Editing = Schema.Struct({
	blockId: Schema.NullOr(Schema.String),
	after: Schema.NullOr(Schema.String),
	was: Schema.String,
	text: Schema.String,
});
const Asking = Schema.Struct({
	blockId: Schema.String,
	text: Schema.String,
	asked: Schema.String,
});
const Typed = Schema.Struct({
	editing: Schema.NullOr(Editing),
	asking: Schema.NullOr(Asking),
	settling: Schema.NullOr(InstructionForm),
	why: Schema.String,
});
export type Typed = typeof Typed.Type;
const readTyped = Schema.decodeUnknownOption(Schema.fromJsonString(Typed));

const UNTYPED: Typed = { editing: null, asking: null, settling: null, why: "" };
export const typedIn = (text: string | undefined): Typed =>
	Option.getOrElse(readTyped(text), () => UNTYPED);
export const typedText = (typed: Typed): string =>
	Object.values(typed).every((value) => value === null || value === "")
		? ""
		: JSON.stringify(typed);

export interface DocumentView extends Typed {
	readonly scope: string;
	readonly document: WorkingDocument | null;
	readonly known: Instructions | null;
	readonly status: "loading" | "ready" | "failed";
	readonly other: string | null;
	readonly before: readonly string[];
	readonly comparing: string | null;
	readonly message: string | null;
}

export const openingDocument = (scope: string, typed: Typed): DocumentView => ({
	...typed,
	scope,
	document: null,
	known: null,
	status: "loading",
	other: null,
	before: [],
	comparing: null,
	message: null,
});

export const planHref = (href: string, scope: string | null): string => {
	const url = new URL(href, "http://hudson.invalid");
	url.searchParams.delete("item");
	if (scope === null) url.searchParams.delete("plan");
	else url.searchParams.set("plan", "1");
	return `${url.pathname}${url.search}`;
};

export const trialAddress = (trial: DocumentTrial, against?: string): string | null =>
	trial.artifact === null
		? null
		: encodeReview({
				source: trial.artifact.source,
				digest: trial.digest,
				view: "full",
				mode: "interact",
				...(against ? { against } : {}),
			});
