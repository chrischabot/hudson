import { describe, expect, test } from "bun:test";
import {
	checkUiSpecPrefix,
	EMPTY_UI_SPEC_PREFIX,
	extendUiSpecPrefix,
	MAX_UI_SPEC_BYTES,
	MAX_UI_SPEC_ELEMENTS,
	type UiSpecPrefix,
	UiSpecStreamParser,
	type UiSpecStreamRecord,
	validateHudsonUiSpec,
} from "@hudson/shared";
import * as fc from "fast-check";
import { invalidUiSpec, uiSpecCorpus } from "./ui-spec-corpus.ts";

const TITLE = 'Plan "B" \u2014 r\u00e9sum\u00e9 \\ {draft}';
const SUMMARY = "Every component, [once]";

function chunks(text: string, sizes: readonly number[]): string[] {
	const out: string[] = [];
	for (let at = 0, turn = 0; at < text.length; turn += 1) {
		const size = Math.max(1, sizes[turn % Math.max(1, sizes.length)] ?? 1);
		out.push(text.slice(at, at + size));
		at += size;
	}
	return out;
}

function stream(
	text: string,
	sizes: readonly number[],
	onPrefix: (prefix: UiSpecPrefix) => void = () => {},
): { readonly prefix: UiSpecPrefix; readonly records: readonly UiSpecStreamRecord[] } {
	const parser = new UiSpecStreamParser();
	const records: UiSpecStreamRecord[] = [];
	let prefix = EMPTY_UI_SPEC_PREFIX;
	for (const chunk of chunks(text, sizes))
		for (const record of parser.push(chunk)) {
			records.push(record);
			prefix = extendUiSpecPrefix(prefix, record);
			onPrefix(prefix);
		}
	return { prefix, records };
}

const sizesArb = fc.array(fc.integer({ min: 1, max: 90 }), { minLength: 1, maxLength: 12 });

describe("ui_render arguments read while they are written", () => {
	test("every prefix of a valid view is valid, in any order and split anywhere, and ends as the whole view", () => {
		const whole = validateHudsonUiSpec(uiSpecCorpus);
		if (!whole.ok) throw new Error(whole.errors.join("; "));
		const keys = Object.keys(uiSpecCorpus.elements);
		fc.assert(
			fc.property(
				sizesArb,
				fc.shuffledSubarray(["title", "summary", "spec"], { minLength: 3 }),
				fc.shuffledSubarray(["root", "state", "elements"], { minLength: 3 }),
				fc.shuffledSubarray(keys, { minLength: keys.length }),
				fc.constantFrom(undefined, 2, "\t"),
				(sizes, top, fields, order, indent) => {
					const elements = Object.fromEntries(
						order.map((key) => [key, Reflect.get(uiSpecCorpus.elements, key)]),
					);
					const source = { ...uiSpecCorpus, elements };
					const spec = Object.fromEntries(fields.map((key) => [key, Reflect.get(source, key)]));
					const args = { title: TITLE, summary: SUMMARY, spec };
					const text = JSON.stringify(
						Object.fromEntries(top.map((key) => [key, Reflect.get(args, key)])),
						null,
						indent,
					);
					const { prefix, records } = stream(text, sizes, (step) => {
						const checked = checkUiSpecPrefix(step);
						if (checked && !checked.ok) throw new Error(checked.errors.join("; "));
					});
					expect(prefix.title).toBe(TITLE);
					expect(prefix.summary).toBe(SUMMARY);
					expect(records.filter((record) => record.part === "element")).toHaveLength(keys.length);
					const last = checkUiSpecPrefix(prefix);
					expect(last?.ok && last.spec).toEqual(whole.spec);
				},
			),
			{ numRuns: 60 },
		);
	});

	test("an element that the finished check refuses is refused as soon as it arrives", () => {
		const { prefix } = stream(JSON.stringify({ spec: invalidUiSpec }), [7]);
		expect(checkUiSpecPrefix(prefix)?.ok).toBe(false);
	});

	test("whatever arrives, only finished parts of the real arguments come out", () => {
		const names = fc.constantFrom(
			"title",
			"summary",
			"spec",
			"root",
			"state",
			"elements",
			"__proto__",
			"constructor",
			"prototype",
			"a",
			'q"\\',
		);
		const { value } = fc.letrec((tie) => ({
			value: fc.oneof(
				{ maxDepth: 6 },
				fc.string(),
				fc.double(),
				fc.boolean(),
				fc.constant(null),
				fc.array(tie("value"), { maxLength: 4 }),
				fc.dictionary(names, tie("value"), { maxKeys: 6 }),
			),
		}));
		fc.assert(
			fc.property(
				fc.record({
					title: value,
					summary: value,
					spec: fc.record({ root: value, state: value, elements: value }),
				}),
				sizesArb,
				fc.option(fc.tuple(fc.nat(), fc.string({ maxLength: 3 }))),
				(args, sizes, damage) => {
					const clean = JSON.stringify(args);
					const at = damage ? damage[0] % clean.length : 0;
					const text = damage ? clean.slice(0, at) + damage[1] + clean.slice(at + 1) : clean;
					const { records } = stream(text, sizes);
					let parsed: unknown;
					try {
						parsed = JSON.parse(text);
					} catch {
						return;
					}
					const own = (from: unknown, key: string): unknown =>
						typeof from === "object" && from !== null
							? Object.getOwnPropertyDescriptor(from, key)?.value
							: undefined;
					for (const record of records) {
						const spec = own(parsed, "spec");
						if (record.part === "title" || record.part === "summary")
							expect(own(parsed, record.part)).toEqual(record.value);
						else if (record.part === "root") expect(own(spec, "root")).toEqual(record.value);
						else if ("key" in record) {
							expect(["__proto__", "constructor", "prototype"]).not.toContain(record.key);
							const parts = own(spec, record.part === "state" ? "state" : "elements");
							expect(own(parts, record.key)).toEqual(record.value);
						}
					}
				},
			),
			{ numRuns: 400 },
		);
		expect(Reflect.ownKeys(Object.prototype)).not.toContain("polluted");
	});

	test("text past the limits ends the stream and is not kept", () => {
		const parser = new UiSpecStreamParser();
		parser.push('{"spec":{"root":"a","elements":{"a":{"type":"Text","props":{"text":"');
		const block = "x".repeat(64 * 1024);
		for (let at = 0; at < 160; at += 1) expect(parser.push(block)).toEqual([]);
		expect(parser.stopped).toBe(true);
		expect(block.length * 160).toBeGreaterThan(MAX_UI_SPEC_BYTES);

		const deep = new UiSpecStreamParser();
		deep.push(`{"spec":{"elements":{"a":${"[".repeat(10_000)}`);
		expect(deep.stopped).toBe(true);

		const many = Object.fromEntries(
			Array.from({ length: MAX_UI_SPEC_ELEMENTS + 50 }, (_, at) => [
				`e${at}`,
				{ type: "Separator" },
			]),
		);
		const { records } = stream(JSON.stringify({ spec: { root: "e0", elements: many } }), [512]);
		expect(records.filter((record) => record.part === "element")).toHaveLength(
			MAX_UI_SPEC_ELEMENTS,
		);
	});

	test("a repeated part ends the stream instead of contradicting what was shown", () => {
		const { records } = stream(
			'{"title":"One","title":"Two","spec":{"root":"a","elements":{"a":{"type":"Separator"}}}}',
			[5],
		);
		expect(records).toEqual([{ part: "title", value: "One" }]);
	});
});
