import * as UiSchema from "@effect/ui/UiSchema";
import * as Schema from "effect/Schema";
import { ElementsEvent } from "../elements-state.ts";
import { InboxEvent } from "../inbox/model.ts";
import type { TranscriptRowAction } from "../workspace-views.ts";

export const AppRootMsg = UiSchema.TaggedEnum({
	Refresh: {},
	Navigate: { href: Schema.String },
	OpenSettings: { screenId: Schema.String, triggerId: Schema.optionalKey(Schema.String) },
	CloseSettings: {},
	OpenSessionDetails: {},
	CloseCompactPanel: {},
	ToggleSidebar: { open: Schema.Boolean },
	SidebarResizeKey: { key: Schema.String },
	SplitDrag: {
		region: Schema.Literals(["inspector", "bottom"]),
		size: Schema.Number,
		container: Schema.Number,
	},
	SplitKey: { region: Schema.Literals(["inspector", "bottom"]), key: Schema.String },
	OpenPalette: {},
	ClosePalette: {},
	PaletteInput: { input: Schema.String },
	PaletteSelect: { value: Schema.String },
	PaletteRetry: { sourceName: Schema.String },
	SelectDirectoryRow: { threadId: Schema.String },
	BulkArchive: { threadIds: Schema.Array(Schema.String) },
	UndoArchive: {},
	Scroller: {
		threadId: Schema.String,
		change: Schema.Union([
			Schema.Struct({
				kind: Schema.Literal("geometry"),
				width: Schema.Number,
				height: Schema.Number,
				sizes: Schema.Array(Schema.Struct({ key: Schema.String, height: Schema.Number })),
			}),
			Schema.Struct({
				kind: Schema.Literal("interrupt"),
				input: Schema.Literals(["wheel", "pointerdown", "touchstart", "keydown"]),
				key: Schema.optional(Schema.String),
			}),
			Schema.Struct({ kind: Schema.Literal("scroll"), top: Schema.Number }),
			Schema.Struct({ kind: Schema.Literal("bottom") }),
		]),
	},
	ThreadAction: { threadId: Schema.String, action: Schema.String },
	ThreadActionConfirm: { threadId: Schema.String, confirmed: Schema.Boolean },
	ThreadRename: { threadId: Schema.String, title: Schema.String },
	ThreadApproval: {
		threadId: Schema.String,
		interactionId: Schema.String,
		decision: Schema.Literals(["allow_once", "deny"]),
	},
	TranscriptAction: {
		threadId: Schema.String,
		action: Schema.Union([
			Schema.Struct({ kind: Schema.Literal("copy"), rowKey: Schema.String, text: Schema.String }),
			Schema.Struct({ kind: Schema.Literal("copy-code"), code: Schema.String }),
			Schema.Struct({
				kind: Schema.Literals(["regenerate", "fork", "rewind", "continue", "retry", "load-gap"]),
				rowKey: Schema.String,
			}),
			Schema.Struct({
				kind: Schema.Literal("branch"),
				rowKey: Schema.String,
				index: Schema.Int,
			}),
			Schema.Struct({ kind: Schema.Literal("restore"), checkpointId: Schema.String }),
			Schema.Struct({ kind: Schema.Literal("suggested-reply"), reply: Schema.String }),
		]),
	},
	ComposerChange: {
		threadId: Schema.String,
		value: Schema.String,
		caret: Schema.optionalKey(Schema.Int),
	},
	ComposerSubmit: { threadId: Schema.String, whenBusy: Schema.Literals(["steer", "followUp"]) },
	ComposerStop: { threadId: Schema.String },
	ComposerWhenBusy: { threadId: Schema.String, mode: Schema.Literals(["steer", "followUp"]) },
	ThreadSearchChange: { threadId: Schema.String, query: Schema.String },
	ThreadSearchStep: { threadId: Schema.String, direction: Schema.Literals(["next", "prev"]) },
	ThreadSearchClose: { threadId: Schema.String },
	PageThread: { threadId: Schema.String, direction: Schema.Literals(["earlier", "later"]) },
	DismissToast: { id: Schema.String },
	ToggleToolDisclosure: {
		threadId: Schema.String,
		key: Schema.String,
		kind: Schema.Literals(["group", "output"]),
	},
	ChangeDiffMode: {
		threadId: Schema.String,
		viewerId: Schema.String,
		mode: Schema.Literals(["unified", "split"]),
	},
	ChangePdfView: {
		threadId: Schema.String,
		viewerId: Schema.String,
		change: Schema.Union([
			Schema.Struct({ kind: Schema.Literal("page"), value: Schema.Number }),
			Schema.Struct({ kind: Schema.Literal("zoom"), value: Schema.Number }),
		]),
	},
	QuestionnaireSingle: {
		interactionId: Schema.String,
		questionId: Schema.String,
		value: Schema.String,
	},
	QuestionnaireMulti: {
		interactionId: Schema.String,
		questionId: Schema.String,
		values: Schema.Array(Schema.String),
	},
	QuestionnaireText: {
		interactionId: Schema.String,
		questionId: Schema.String,
		value: Schema.String,
	},
	QuestionnaireStep: { interactionId: Schema.String, delta: Schema.Literals([-1, 1]) },
	QuestionnaireSubmit: { interactionId: Schema.String },
	HostHalt: { hostId: Schema.String },
	AccountHalt: { set: Schema.Boolean },
	MemoryForget: { memoryId: Schema.String },
	DirectorySearch: { query: Schema.String },
	Inbox: { event: InboxEvent },
	RoomDrawerChange: { open: Schema.Boolean },
	MemoryCorrect: { memoryId: Schema.String },
	SpaceSqlChange: { sql: Schema.String },
	EventToggle: { ruleId: Schema.String, enabled: Schema.Boolean },
	PairLinkChange: { link: Schema.String },
	PairSubmit: { link: Schema.String },
	ProductTelemetryChange: { usage: Schema.Boolean, crashes: Schema.Boolean },
	SettingsTheme: { theme: Schema.Literals(["light", "dark", "system"]) },
	SettingsFieldChange: {
		field: Schema.String,
		value: Schema.Union([Schema.String, Schema.Boolean, Schema.Number]),
	},
	SettingsSave: { screenId: Schema.String },
	ViewerPlacementChange: {
		viewerId: Schema.String,
		placement: Schema.Literals(["inline", "dock", "parked", "maximised", "sheet"]),
	},
	ViewerClose: { viewerId: Schema.String },
	PlanDecision: {
		planId: Schema.String,
		revision: Schema.Int,
		decision: Schema.Literals(["approve", "request_changes", "reject"]),
	},
	Workbench: { payload: Schema.Unknown },
	Noop: {},
	Elements: { threadId: Schema.String, event: ElementsEvent },
});

export type AppRootMessage = Schema.Schema.Type<typeof AppRootMsg>;

export const toggleToolGroup = (threadId: string, key: string) =>
	AppRootMsg.ToggleToolDisclosure({ threadId, key, kind: "group" });
export const toggleToolOutput = (threadId: string, key: string) =>
	AppRootMsg.ToggleToolDisclosure({ threadId, key, kind: "output" });
export const elementsEvent = (threadId: string, event: ElementsEvent) =>
	AppRootMsg.Elements({ threadId, event });
export const pageThread = (threadId: string, direction: "earlier" | "later") =>
	AppRootMsg.PageThread({ threadId, direction });
export const transcriptAction = (threadId: string, action: TranscriptRowAction) =>
	AppRootMsg.TranscriptAction({ threadId, action });
export const dismissToast = (id: string) => AppRootMsg.DismissToast({ id });
