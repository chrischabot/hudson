import * as Schema from "effect/Schema";
import { MAX_UI_SPEC_BYTES, MAX_UI_SPEC_DEPTH, MAX_UI_SPEC_ELEMENTS } from "./ui-catalog.ts";
import { type HudsonUiValidationResult, validateHudsonUiSpecPrefix } from "./ui-spec-validation.ts";

const MAX_ARGUMENT_CHARS = MAX_UI_SPEC_BYTES + 32 * 1024;
const MAX_NESTING = MAX_UI_SPEC_DEPTH + 52;
const MAX_KEY_CHARS = 1_024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type UiSpecStreamRecord =
	| { readonly part: "title" | "summary" | "root"; readonly value: string }
	| { readonly part: "state" | "element"; readonly key: string; readonly value: unknown };

type Target =
	| { readonly part: "title" | "summary" | "root" }
	| { readonly part: "state" | "element"; readonly key: string };

export class UiSpecStreamParser {
	readonly #open: ("{" | "[")[] = [];
	readonly #keys: string[] = [];
	readonly #seen = new Set<string>();
	#stopped = false;
	#chars = 0;
	#elements = 0;
	#inString = false;
	#escaped = false;
	#keyText: string | undefined;
	#expectKey = false;
	#expectValue = false;
	#scalar = false;
	#capture: { readonly target: Target; readonly depth: number; text: string } | undefined;

	get stopped(): boolean {
		return this.#stopped;
	}

	push(delta: string): readonly UiSpecStreamRecord[] {
		if (this.#stopped) return [];
		this.#chars += delta.length;
		if (this.#chars > MAX_ARGUMENT_CHARS) return this.#stop([]);
		const out: UiSpecStreamRecord[] = [];
		let from = 0;
		const keep = (to: number) => {
			if (this.#capture) this.#capture.text += delta.slice(from, to);
			from = to;
		};
		for (let at = 0; at < delta.length; at += 1) {
			const char = delta[at];
			if (this.#inString) {
				if (this.#keyText !== undefined) {
					this.#keyText += char;
					if (this.#keyText.length > MAX_KEY_CHARS) return this.#stop(out);
				}
				if (this.#escaped) this.#escaped = false;
				else if (char === "\\") this.#escaped = true;
				else if (char === '"') {
					this.#inString = false;
					if (this.#keyText !== undefined) {
						if (!this.#nameKey()) return this.#stop(out);
					} else {
						keep(at + 1);
						if (!this.#finishValue(out)) return this.#stop(out);
					}
				}
				continue;
			}
			if (char === " " || char === "\n" || char === "\t" || char === "\r") continue;
			if (this.#scalar && (char === "," || char === "}" || char === "]")) {
				this.#scalar = false;
				keep(at);
				if (!this.#finishValue(out)) return this.#stop(out);
			}
			if (this.#scalar) continue;
			if (this.#expectValue && char !== "]") {
				if (!this.#capture) from = at;
				if (!this.#beginValue()) return this.#stop(out);
			}
			if (char === '"') {
				this.#inString = true;
				if (this.#expectKey) this.#keyText = '"';
			} else if (char === "{" || char === "[") {
				this.#open.push(char);
				if (this.#open.length > MAX_NESTING) return this.#stop(out);
				this.#expectKey = char === "{";
				this.#expectValue = char === "[";
			} else if (char === "}" || char === "]") {
				if (this.#open.pop() !== (char === "}" ? "{" : "[")) return this.#stop(out);
				this.#keys.length = Math.min(this.#keys.length, this.#open.length);
				this.#expectKey = false;
				this.#expectValue = false;
				keep(at + 1);
				if (!this.#finishValue(out)) return this.#stop(out);
				if (this.#open.length === 0) return this.#stop(out);
			} else if (char === ",") {
				this.#expectKey = this.#open.at(-1) === "{";
				this.#expectValue = !this.#expectKey;
			} else if (char === ":") this.#expectValue = true;
			else this.#scalar = true;
		}
		keep(delta.length);
		return out;
	}

	#stop(out: readonly UiSpecStreamRecord[]): readonly UiSpecStreamRecord[] {
		this.#stopped = true;
		this.#capture = undefined;
		this.#keyText = undefined;
		return out;
	}

	#nameKey(): boolean {
		const text = this.#keyText;
		this.#keyText = undefined;
		this.#expectKey = false;
		try {
			this.#keys[this.#open.length - 1] = JSON.parse(text ?? "");
			this.#keys.length = this.#open.length;
			return true;
		} catch {
			return false;
		}
	}

	#beginValue(): boolean {
		this.#expectValue = false;
		if (this.#capture || this.#open.some((kind) => kind === "[")) return true;
		const [top, field, key] = this.#keys;
		const depth = this.#open.length;
		if (depth <= 2) {
			// invariant(07-streaming-ui-spec §5): JSON keeps the last value of a repeated key, so a second copy of a part that was already shown ends the stream instead of contradicting it.
			const path = this.#keys.join("\0");
			if (this.#seen.has(path)) return false;
			this.#seen.add(path);
		}
		if (depth === 1 && (top === "title" || top === "summary"))
			this.#capture = { target: { part: top }, depth, text: "" };
		if (depth === 2 && top === "spec" && field === "root")
			this.#capture = { target: { part: "root" }, depth, text: "" };
		if (depth === 3 && top === "spec" && key !== undefined && !FORBIDDEN_KEYS.has(key)) {
			if (field === "state") this.#capture = { target: { part: "state", key }, depth, text: "" };
			if (field === "elements") {
				this.#elements += 1;
				if (this.#elements > MAX_UI_SPEC_ELEMENTS) return false;
				this.#capture = { target: { part: "element", key }, depth, text: "" };
			}
		}
		return true;
	}

	#finishValue(out: UiSpecStreamRecord[]): boolean {
		const capture = this.#capture;
		if (!capture || capture.depth !== this.#open.length) return true;
		this.#capture = undefined;
		let value: unknown;
		try {
			value = JSON.parse(capture.text);
		} catch {
			return false;
		}
		const { target } = capture;
		if ("key" in target) out.push({ ...target, value });
		else if (typeof value === "string") out.push({ ...target, value });
		else return false;
		return true;
	}
}

const UiSpecParts = Schema.Record(Schema.String, Schema.Unknown);

export const UiSpecPrefix = Schema.Struct({
	title: Schema.String,
	summary: Schema.String,
	root: Schema.String,
	state: UiSpecParts,
	elements: UiSpecParts,
});
export type UiSpecPrefix = typeof UiSpecPrefix.Type;

export const PartialUiView = Schema.Struct({ callId: Schema.String, ...UiSpecPrefix.fields });
export type PartialUiView = typeof PartialUiView.Type;

export const EMPTY_UI_SPEC_PREFIX: UiSpecPrefix = {
	title: "",
	summary: "",
	root: "",
	state: {},
	elements: {},
};

export function extendUiSpecPrefix(prefix: UiSpecPrefix, record: UiSpecStreamRecord): UiSpecPrefix {
	switch (record.part) {
		case "state":
			return { ...prefix, state: { ...prefix.state, [record.key]: record.value } };
		case "element":
			return { ...prefix, elements: { ...prefix.elements, [record.key]: record.value } };
		default:
			return { ...prefix, [record.part]: record.value };
	}
}

export function checkUiSpecPrefix(prefix: UiSpecPrefix): HudsonUiValidationResult | undefined {
	if (prefix.root === "" || Object.keys(prefix.elements).length === 0) return undefined;
	return validateHudsonUiSpecPrefix({
		root: prefix.root,
		elements: prefix.elements,
		...(Object.keys(prefix.state).length > 0 ? { state: prefix.state } : {}),
	});
}
