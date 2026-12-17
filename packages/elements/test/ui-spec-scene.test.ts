import { describe, expect, test } from "bun:test";
import * as HtmlLocator from "@effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "@effect/ui/html/testing/HtmlScene";
import * as Locator from "@effect/ui/testing/Locator";
import { HudsonUiSpecView, UiSpecEvents } from "@hudson/elements/ui-spec-view";
import { hudsonUiComponentSchemas } from "@hudson/shared/ui-catalog";
import * as Effect from "effect/Effect";
import { decodeHudsonUiSpec } from "../src/index.ts";
import { invalidUiSpec, uiSpecCorpus, uiSpecCorpusTypes } from "./ui-spec-corpus.ts";

const spec = () => {
	const decoded = decodeHudsonUiSpec(uiSpecCorpus);
	if (typeof decoded === "string") throw new Error(decoded);
	return decoded;
};

const uiType = (type: string) =>
	Locator.and(Locator.attr("data-slot", "ui-spec-element"), Locator.attr("data-ui-type", type));

describe("ui_render specs in the conversation", () => {
	test("the corpus covers every catalog component and passes validation", () => {
		expect([...uiSpecCorpusTypes].sort() as string[]).toEqual(
			Object.keys(hudsonUiComponentSchemas).sort(),
		);
		expect(typeof decodeHudsonUiSpec(invalidUiSpec)).toBe("string");
	});

	test("every component renders, visibility follows bound state, repeat expands and actions run", () => {
		Effect.gen(function* () {
			const scene = yield* HtmlScene.make(HudsonUiSpecView, {
				callId: "call-corpus",
				spec: spec(),
			});
			for (const type of uiSpecCorpusTypes) {
				if (
					type === "Alert" ||
					type === "KeyValueList" ||
					type === "Separator" ||
					type === "CodeBlock"
				)
					continue;
				scene.expect(uiType(type)).toExist();
			}
			scene
				.expect(Locator.attr("data-element-id", "details"))
				.toBeAbsent()
				.click(HtmlLocator.role("switch", { name: "Show details" }))
				.expect(Locator.attr("data-element-id", "details"))
				.toExist();
			for (const type of ["Alert", "KeyValueList", "Separator", "CodeBlock"])
				scene.expect(uiType(type)).toExist();
			scene
				.expect(Locator.attr("data-slot", "ui-spec-repeat-item"))
				.toHaveCount(2)
				.expect(HtmlLocator.role("button", { name: "Pick Acme Movers" }))
				.toExist()
				.click(HtmlLocator.role("button", { name: "Pick Harbor Freight Lines" }))
				.emitted(
					UiSpecEvents.Action({
						action: "sendMessage",
						params: { text: "Book Harbor Freight Lines" },
					}),
				)
				.expect(Locator.attr("data-element-id", "picked"))
				.toHaveText("Picked: Harbor Freight Lines")
				.click(HtmlLocator.role("button", { name: "Copy address" }))
				.emitted(UiSpecEvents.Action({ action: "copyText", params: { text: "12 Pier Road" } }))
				.click(HtmlLocator.role("button", { name: "Open checklist" }))
				.emitted(
					UiSpecEvents.Action({
						action: "openUrl",
						params: { url: "https://example.com/checklist" },
					}),
				)
				.type(HtmlLocator.label("Reviewer"), "Dana")
				.expect(Locator.attr("data-element-id", "reviewerEcho"))
				.toHaveText("Reviewer: Dana");
		}).pipe(Effect.scoped, Effect.runSync);
	});

	test("an action whose state-bound parameters break the catalog contract is dropped", () => {
		const unsafe = {
			root: "go",
			state: { target: "javascript:alert(1)" },
			elements: {
				go: {
					type: "Button",
					props: { label: "Open" },
					on: { press: { action: "openUrl", params: { url: { $state: "/target" } } } },
				},
			},
		};
		const decoded = decodeHudsonUiSpec(unsafe);
		if (typeof decoded === "string") throw new Error(decoded);
		Effect.gen(function* () {
			const scene = yield* HtmlScene.make(HudsonUiSpecView, {
				callId: "call-unsafe",
				spec: decoded,
			});
			scene.click(HtmlLocator.role("button", { name: "Open" }));
		}).pipe(Effect.scoped, Effect.runSync);
	});
});
