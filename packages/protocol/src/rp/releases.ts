import * as Schema from "effect/Schema";
import { UuidV7 } from "../ids.ts";
import { stored } from "../schema.ts";
import type { RpMethodContract } from "./internal.ts";

const InstalledCapability = stored({
	kind: Schema.Literals(["package", "skill", "mcp"]),
	name: Schema.String.pipe(Schema.check(Schema.isPattern(/^[^\p{C}\p{Zl}\p{Zp}]{1,256}$/u))),
	version: Schema.optionalKey(
		Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9@._/+:-]{1,256}$/u))),
	),
});

export const releasesContracts = {
	"release.advisories.match": {
		kind: "request",
		mutation: true,
		params: stored({
			capabilities: Schema.Array(InstalledCapability).pipe(Schema.check(Schema.isMaxLength(2048))),
			installed: Schema.optionalKey(
				Schema.Array(InstalledCapability).pipe(Schema.check(Schema.isMaxLength(2048))),
			),
			requestId: UuidV7,
		}),
		result: stored({
			advisories: Schema.Array(
				InstalledCapability.pipe(
					Schema.check(
						Schema.makeFilter(({ kind, version }) => kind !== "package" || version !== undefined),
					),
				),
			).pipe(Schema.check(Schema.isMaxLength(2048))),
		}),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
