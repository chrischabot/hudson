import { describe, expect, test } from "bun:test";
import {
	PresentationArtifactSchema,
	PresentationProjector,
	PresentationProjectorLive,
	presentationArtifactsToBlocks,
	projectRoomPresentations,
	roomTranscriptEntries,
} from "@hudson/client";
import { applyStateOverlay, resolveControlBinding } from "@hudson/elements/ui-spec-state";
import { makeChannelPublisher } from "@hudson/host/session";
import { HudsonUiSpecSchema } from "@hudson/shared/ui-catalog";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const SAMPLE_SPEC = {
	root: "root",
	state: { plan: { name: "Launch", auto: true }, serverRev: 1 },
	elements: {
		root: { type: "Stack", props: { gap: "sm" }, children: ["nameInput", "autoToggle"] },
		nameInput: { type: "Input", props: { label: "Name", bindPath: "/plan/name" } },
		autoToggle: { type: "Switch", props: { label: "Auto", bindPath: "/plan/auto" } },
	},
};

const SPEC_HASH = "a".repeat(64);
const HTML_HASH = "b".repeat(64);

describe("Slice 4 presentation pipeline & cross-harness matrix", () => {
	test("projects direct, Claude, Codex, and Antigravity ui_render/html_render payloads into identical PresentationArtifacts", async () => {
		const specJson = JSON.stringify(SAMPLE_SPEC);
		const harnesses = [
			{
				name: "direct",
				row: {
					id: 11,
					kind: "tool_result",
					createdMs: 1_700_000_000_000,
					payload: {
						callId: "call_direct_ui",
						toolName: "ui_render",
						result: {
							structured: {
								presentation: "ui_render",
								title: "Launch Plan",
								summary: "Review schedule",
								spec: specJson,
							},
						},
					},
				},
			},
			{
				name: "claude",
				row: {
					id: 12,
					kind: "tool_result",
					createdMs: 1_700_000_000_100,
					payload: {
						toolCallId: "call_claude_ui",
						toolName: "mcp__hudson__ui_render",
						result: {
							details: {
								uiSpec: {
									title: "Launch Plan",
									summary: "Review schedule",
									spec: `blob:${SPEC_HASH}`,
									bytes: specJson.length,
								},
							},
						},
					},
				},
			},
			{
				name: "codex",
				row: {
					id: 13,
					kind: "tool_result",
					createdMs: 1_700_000_000_200,
					payload: {
						callId: "call_codex_ui",
						toolName: "hudson_render_ui",
						result: {
							details: {
								uiSpec: {
									title: "Launch Plan",
									summary: "Review schedule",
									spec: `blob:${SPEC_HASH}`,
									bytes: specJson.length,
								},
							},
						},
					},
				},
			},
			{
				name: "antigravity",
				row: {
					id: 14,
					kind: "tool_result",
					createdMs: 1_700_000_000_300,
					payload: {
						callId: "call_ag_html",
						toolName: "html_render",
						result: {
							details: {
								htmlRender: {
									title: "Timeline",
									html: `blob:${HTML_HASH}`,
									bytes: 2048,
									height: 420,
								},
							},
						},
					},
				},
			},
		] as const;

		const rows = harnesses.map((entry) => entry.row);
		const roomProjected = await Effect.runPromise(
			Effect.gen(function* () {
				const projector = yield* PresentationProjector;
				return yield* projector.projectRoomRows(rows);
			}).pipe(Effect.provide(PresentationProjectorLive)),
		);

		expect(roomProjected).toHaveLength(4);
		for (const item of roomProjected) {
			const validated = Schema.decodeUnknownSync(PresentationArtifactSchema)(item.artifact);
			expect(validated.callId).toBe(item.callId);
			expect(validated.key).toBe(item.key);
		}
		expect(roomProjected[0]?.artifact._tag).toBe("UiRender");
		expect(roomProjected[1]?.artifact._tag).toBe("UiRender");
		expect(roomProjected[2]?.artifact._tag).toBe("UiRender");
		expect(roomProjected[3]?.artifact._tag).toBe("HtmlRender");

		const transcript = roomTranscriptEntries(rows);
		expect(transcript).toHaveLength(4);
		for (const entry of transcript) {
			if (entry.kind !== "tool_result") continue;
			const artifacts = projectRoomPresentations([
				rows.find((r) => r.id === Number(entry.entryId)),
			]);
			expect(artifacts.length).toBe(1);
		}

		const claudeArtifact = roomProjected[1]?.artifact;
		expect(claudeArtifact?._tag).toBe("UiRender");
		const blocks = presentationArtifactsToBlocks(claudeArtifact ? [claudeArtifact] : []);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toMatchObject({
			kind: "ui-spec",
			key: "ui-spec:call_claude_ui",
			callId: "call_claude_ui",
			specRef: { hash: SPEC_HASH, bytes: specJson.length },
		});
	});

	test("normalizes bindPath to $bindState at schema decode and preserves server updates under overlay state", () => {
		const decoded = Schema.decodeUnknownSync(HudsonUiSpecSchema)(SAMPLE_SPEC);
		const inputProps = decoded.elements.nameInput?.props ?? {};
		const switchProps = decoded.elements.autoToggle?.props ?? {};
		expect("bindPath" in inputProps).toBe(false);
		expect(inputProps.value).toEqual({ $bindState: "/plan/name" });
		expect("bindPath" in switchProps).toBe(false);
		expect(switchProps.checked).toEqual({ $bindState: "/plan/auto" });

		const initialState = applyStateOverlay(decoded.state, {});
		const inputBinding = resolveControlBinding(
			inputProps,
			{ label: "Name", value: "Launch" },
			{ state: initialState, item: undefined, index: undefined, itemPath: undefined },
			"value",
		);
		expect(inputBinding.writePath).toBe("/plan/name");
		expect(inputBinding.read()).toBe("Launch");

		const updatedFromParent = { plan: { name: "Launch", auto: false }, serverRev: 2 };
		const merged = applyStateOverlay(updatedFromParent, { "/plan/name": "Edited by user" });
		expect(merged).toEqual({
			plan: { name: "Edited by user", auto: false },
			serverRev: 2,
		});
	});

	test("publishes ephemeral live updates to thread.live without waking thread.committed subscribers", () => {
		const basePublisher = makeChannelPublisher("epoch-test");
		const committedEvents: Uint8Array[] = [];
		const liveEvents: Uint8Array[] = [];
		const threadId = "thr_01J00000000000000000000001";

		const committedSub = basePublisher.subscribe({
			channel: `thread.committed:${threadId}`,
			sid: 1,
			sink: {
				write: (frame) => {
					committedEvents.push(frame);
					return frame.byteLength;
				},
			},
		});
		const liveSub = basePublisher.subscribe({
			channel: `thread.live:${threadId}`,
			sid: 2,
			sink: {
				write: (frame) => {
					liveEvents.push(frame);
					return frame.byteLength;
				},
			},
		});
		try {
			const liveBefore = liveEvents.length;
			const committedBefore = committedEvents.length;
			for (let i = 0; i < 20; i++) {
				const seq = basePublisher.publish(`thread.live:${threadId}`, {
					kind: "runner.update",
					class: "live",
					cursor: { head: 5 },
					delta: `chunk-${i}`,
				});
				basePublisher.ack(liveSub.subscriber.id, seq.seq, liveSub.subscriber.generation);
			}
			expect(liveEvents.length - liveBefore).toBe(20);
			expect(committedEvents.length - committedBefore).toBe(0);

			basePublisher.publish(`thread.committed:${threadId}`, {
				kind: "runner.update",
				class: "live",
				cursor: { head: 6 },
			});
			expect(committedEvents.length - committedBefore).toBe(1);
		} finally {
			basePublisher.unsubscribe(committedSub.subscriber.id);
			basePublisher.unsubscribe(liveSub.subscriber.id);
		}
	});
});
