import type { HudsonModelDescriptor } from "@hudson/inference/types";
import { newestFamily } from "@hudson/protocol/harness-models";

const LONGEST = 60;

export const TITLE_SCHEMA = {
	type: "object",
	properties: { title: { type: "string", maxLength: LONGEST } },
	required: ["title"],
	additionalProperties: false,
} as const;
export const TITLE_INSTRUCTION =
	"Give this conversation a title of at most 60 characters. Return just the title.";

export const utilityModel = (models: readonly HudsonModelDescriptor[], family = "pro") =>
	newestFamily(models, family, (model) => model.slug);

const plain = (text: string) =>
	text
		.replace(/```[\s\S]*?(?:```|$)/gu, " ")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
		.replace(/\bhttps?:\/\/\S+/gu, " ")
		.replace(/^[\s>#*\-\d.)]+/u, "")
		.replace(/[`*_~]/gu, "");

export function localTitle(firstInput: string): string | undefined {
	const line = plain(firstInput)
		.split("\n")
		.map((part) => part.replace(/\s+/gu, " ").trim())
		.find(Boolean);
	if (!line) return undefined;
	const sentence = /^.*?[.!?](?=\s|$)/u.exec(line)?.[0] ?? line;
	const letters = sentence.match(/\p{L}/gu)?.length ?? 0;
	if (letters < 3 || letters / sentence.length < 0.5) return undefined;
	const characters = Array.from(sentence.replace(/[.,;:]+$/u, ""));
	const whole = characters.slice(0, LONGEST).join("");
	const short =
		characters.length > LONGEST ? `${whole.slice(0, LONGEST - 1).replace(/\s+\S*$/u, "")}…` : whole;
	return short.charAt(0).toLocaleUpperCase() + short.slice(1);
}
