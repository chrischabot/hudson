import * as Schema from "effect/Schema";

const decodeHistory = Schema.decodeUnknownSync(
	Schema.Struct({
		hits: Schema.Array(
			Schema.Struct({
				text: Schema.optionalKey(Schema.String),
				snippet: Schema.optionalKey(Schema.String),
				evidenceClass: Schema.optionalKey(Schema.String),
				writtenMs: Schema.optionalKey(Schema.Number),
			}),
		),
	}),
);

const SPEAKERS: Readonly<Record<string, string>> = {
	owner: "You",
	connector: "From a connector",
	specialist: "Reply",
};

export function roomHistoryText(result: unknown) {
	return decodeHistory(result)
		.hits.map((hit) => {
			const when =
				hit.writtenMs === undefined
					? ""
					: ` · ${new Date(hit.writtenMs).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`;
			return `${SPEAKERS[hit.evidenceClass ?? ""] ?? "Entry"}${when}\n${(hit.snippet ?? hit.text ?? "").trim()}`;
		})
		.join("\n\n");
}
