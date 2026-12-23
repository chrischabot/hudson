import { expect, test } from "bun:test";
import { announceLiveView, liveRedaction } from "@hudson/cli/runner-live";
import type { HudsonLiveViewState } from "@hudson/runner/types";
import { createRedactor } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";

const SECRET = 'vault"value-\\u00e9-4417';
const handle = Schema.decodeUnknownSync(Schema.Any)("scr_live_view");

test("a secret written anywhere in a view that is still being written never leaves the runner", async () => {
	const redactor = createRedactor();
	await Effect.runPromise(redactor.register(handle, SECRET));
	const text = fc.oneof(
		fc.string({ maxLength: 12 }),
		fc
			.tuple(fc.string({ maxLength: 6 }), fc.string({ maxLength: 6 }))
			.map((ends) => ends.join(SECRET)),
	);
	const { value } = fc.letrec((tie) => ({
		value: fc.oneof(
			{ maxDepth: 4 },
			text,
			fc.integer(),
			fc.array(tie("value"), { maxLength: 3 }),
			fc.dictionary(text, tie("value"), { maxKeys: 3 }),
		),
	}));
	const parts = fc.dictionary(text, value, { maxKeys: 4 });
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				callId: text,
				title: text,
				summary: text,
				root: text,
				state: parts,
				elements: parts,
			}),
			text,
			async (view, partialText) => {
				const sent: string[] = [];
				const state = {
					threadId: Schema.decodeUnknownSync(Schema.Any)("thr_01J9MANT000000000000000601"),
					conversationId: Schema.decodeUnknownSync(Schema.Any)(1),
					rev: 1,
					cursor: { epoch: 1, live: 1, head: 1 },
					streaming: true,
					activeToolCount: 0,
					compacting: false,
					retrying: false,
					partialText,
					partialThinking: "",
					partialViews: [view],
					queuedCount: 0,
					openInteractionCount: 0,
				} satisfies HudsonLiveViewState;
				await Effect.runPromise(
					announceLiveView(
						state,
						{
							notify: (_method, _params, body) =>
								Effect.sync(() => {
									sent.push(new TextDecoder().decode(body));
								}),
						},
						liveRedaction(redactor),
					),
				);
				expect(sent).toHaveLength(1);
				const strings: string[] = [];
				JSON.parse(sent[0] ?? "", (key, inner) => {
					strings.push(key, typeof inner === "string" ? inner : "");
					return inner;
				});
				expect(strings.filter((inner) => inner.includes(SECRET))).toEqual([]);
			},
		),
		{ numRuns: 200 },
	);
});
