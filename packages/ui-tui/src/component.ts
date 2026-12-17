import * as Command from "@effect/ui/Command";
import * as Component from "@effect/ui/Component";
import * as Head from "@effect/ui/Head";
import * as Subscription from "@effect/ui/Subscription";
import * as UiSchema from "@effect/ui/UiSchema";
import { OpenTui, OpenTuiCommand, OpenTuiSubscription } from "@effect/ui-opentui";
import type { KeyDispatchOutcome } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { TuiTerminalDimensions } from "./terminal-lifecycle.ts";
import { tuiThreadTitle } from "./view-text.ts";
import { HudsonTuiView, type HudsonTuiViewState } from "./views.ts";

export const TuiComponentMessage = UiSchema.TaggedEnum({
	StateSynced: { revision: Schema.Number },
	SelectedThread: { threadId: Schema.String },
	ComposerChanged: { value: Schema.String },
	ComposerSubmitted: { value: Schema.String },
	PaletteInputChanged: { value: Schema.String },
	PaletteClosed: {},
	HelpClosed: {},
	KeyPressed: {
		key: Schema.String,
		sequence: Schema.String,
		ctrl: Schema.Boolean,
		shift: Schema.Boolean,
		meta: Schema.Boolean,
		option: Schema.Boolean,
		repeat: Schema.Boolean,
		eventType: Schema.Literals(["press", "repeat", "release"]),
		editable: Schema.Boolean,
	},
	TerminalResized: { width: Schema.Number, height: Schema.Number },
	RequestedQuit: {},
});

export function createHudsonTuiComponent(controller: {
	readonly state: SubscriptionRef.SubscriptionRef<HudsonTuiViewState>;
	readonly getCurrentSync: () => HudsonTuiViewState;
	readonly selectThread: (threadId: string) => Effect.Effect<HudsonTuiViewState>;
	readonly setComposerText: (text: string) => Effect.Effect<HudsonTuiViewState>;
	readonly submitComposerInput: (text: string) => Effect.Effect<void>;
	readonly setPaletteInput: (input: string) => Effect.Effect<HudsonTuiViewState>;
	readonly closePalette: () => Effect.Effect<HudsonTuiViewState>;
	readonly closeHelp: () => Effect.Effect<HudsonTuiViewState>;
	readonly handleKeyPress: (
		payload: OpenTui.KeyPayload,
	) => Effect.Effect<{ readonly outcome: KeyDispatchOutcome; readonly quit: boolean }>;
	readonly resize: (cols: number, rows: number) => Effect.Effect<TuiTerminalDimensions>;
	readonly onQuit?: (() => void) | undefined;
}) {
	const SelectThreadCmd = Command.make(
		"hudson.tui.selectThread",
		{ args: { threadId: Schema.String } },
		({ threadId }) => controller.selectThread(threadId).pipe(Effect.as(Component.noop)),
	);
	const ComposerInputCmd = Command.make(
		"hudson.tui.composerInput",
		{ args: { value: Schema.String } },
		({ value }) => controller.setComposerText(value).pipe(Effect.as(Component.noop)),
	);
	const ComposerSubmitCmd = Command.make(
		"hudson.tui.composerSubmit",
		{ args: { value: Schema.String } },
		({ value }) => controller.submitComposerInput(value).pipe(Effect.as(Component.noop)),
	);
	const PaletteInputCmd = Command.make(
		"hudson.tui.paletteInput",
		{ args: { value: Schema.String } },
		({ value }) => controller.setPaletteInput(value).pipe(Effect.as(Component.noop)),
	);
	const PaletteCloseCmd = Command.make("hudson.tui.paletteClose", { args: {} }, () =>
		controller.closePalette().pipe(Effect.as(Component.noop)),
	);
	const HelpCloseCmd = Command.make("hudson.tui.helpClose", { args: {} }, () =>
		controller.closeHelp().pipe(Effect.as(Component.noop)),
	);
	const KeyPressCmd = Command.make(
		"hudson.tui.keyPress",
		{
			args: {
				key: Schema.String,
				sequence: Schema.String,
				ctrl: Schema.Boolean,
				shift: Schema.Boolean,
				meta: Schema.Boolean,
				option: Schema.Boolean,
				repeat: Schema.Boolean,
				eventType: Schema.Literals(["press", "repeat", "release"]),
				editable: Schema.Boolean,
			},
		},
		(payload) =>
			controller
				.handleKeyPress(payload)
				.pipe(
					Effect.map((res) => (res.quit ? TuiComponentMessage.RequestedQuit() : Component.noop)),
				),
	);
	const ResizeCmd = Command.make(
		"hudson.tui.resize",
		{ args: { width: Schema.Number, height: Schema.Number } },
		({ width, height }) => controller.resize(width, height).pipe(Effect.as(Component.noop)),
	);

	return OpenTui.component({
		name: "HudsonTuiApp",
		model: Schema.Struct({
			revision: Schema.Number,
		}),
		message: TuiComponentMessage,
	}).make({
		init: () => ({ revision: controller.getCurrentSync().revision }),
		update: {
			StateSynced: ($, { revision }) => $.evolve({ revision }),
			SelectedThread: ($, { threadId }) => $.run(SelectThreadCmd.make({ threadId })),
			ComposerChanged: ($, { value }) => $.run(ComposerInputCmd.make({ value })),
			ComposerSubmitted: ($, { value }) => $.run(ComposerSubmitCmd.make({ value })),
			PaletteInputChanged: ($, { value }) => $.run(PaletteInputCmd.make({ value })),
			PaletteClosed: ($) => $.run(PaletteCloseCmd.make({})),
			HelpClosed: ($) => $.run(HelpCloseCmd.make({})),
			KeyPressed: ($, payload) => $.run(KeyPressCmd.make(payload)),
			TerminalResized: ($, { width, height }) => $.run(ResizeCmd.make({ width, height })),
			RequestedQuit: ($) => {
				controller.onQuit?.();
				return $.run(OpenTuiCommand.quit());
			},
		},
		subscriptions: () => [
			Subscription.make(
				"hudson-tui-state",
				SubscriptionRef.changes(controller.state).pipe(
					Stream.map((next) => TuiComponentMessage.StateSynced({ revision: next.revision })),
				),
			),
			OpenTuiSubscription.onResize(({ width, height }) =>
				TuiComponentMessage.TerminalResized({ width, height }),
			),
			OpenTuiSubscription.onKeyPress(
				(payload) =>
					TuiComponentMessage.KeyPressed({
						key: payload.key,
						sequence: payload.sequence,
						ctrl: payload.ctrl,
						shift: payload.shift,
						meta: payload.meta,
						option: payload.option,
						repeat: payload.repeat,
						eventType: payload.eventType,
						editable: payload.editable,
					}),
				{ preventDefault: false },
			),
		],
		head: () => {
			const snap = controller.getCurrentSync();
			return [
				Head.title(
					`Hudson — ${tuiThreadTitle(snap.activeThreadId ? snap.directory.threads.get(snap.activeThreadId) : undefined)}`,
				),
			];
		},
		view: (h) =>
			HudsonTuiView(h, {
				state: controller.getCurrentSync(),
				callbacks: {
					onSelectThread: (threadId) => TuiComponentMessage.SelectedThread({ threadId }),
					onComposerInput: (value) => TuiComponentMessage.ComposerChanged({ value }),
					onComposerSubmit: (value) => TuiComponentMessage.ComposerSubmitted({ value }),
					onPaletteInput: (value) => TuiComponentMessage.PaletteInputChanged({ value }),
					onPaletteClose: () => TuiComponentMessage.PaletteClosed(),
					onHelpClose: () => TuiComponentMessage.HelpClosed(),
				},
			}),
	});
}
