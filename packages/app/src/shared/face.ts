import type * as Html from "@effect/ui/html/Html";
import { hueOf } from "./words.ts";

export const face = <Msg>(
	h: Html.H<Msg>,
	person: { readonly key: string; readonly name: string },
	size = 22,
) =>
	h.span
		.attrs({ "data-slot": "shared-face", "aria-hidden": "true" })
		.style({ "--hue": String(hueOf(person.key)), width: `${size}px`, height: `${size}px` })
		.children(person.name.slice(0, 1).toUpperCase());
