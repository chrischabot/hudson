import { ThreadHarnessSummarySchema } from "@hudson/protocol/harness-models";
import { openEnum, stored } from "@hudson/protocol/schema";
import * as Schema from "effect/Schema";
import { HudsonUiSpecSchema } from "./ui-spec-validation.ts";

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonEmptyString = Schema.String.check(Schema.isMinLength(1));

const RowKeySchema = Schema.String;
const TurnKeySchema = Schema.String;
const EntryIdSchema = NonNegativeInt;
const TimestampMsSchema = NonNegativeInt;

type EntryId = Schema.Schema.Type<typeof EntryIdSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const InteractionKindSchema = Schema.Literals([
	"question",
	"plan_review",
	"elicitation",
	"decision",
	"approval",
]);

const InteractionStatusSchema = Schema.Literals([
	"open",
	"answered",
	"defaulted",
	"expired",
	"withdrawn",
	"declined",
	"cancelled",
	"superseded",
]);
export type InteractionStatus = Schema.Schema.Type<typeof InteractionStatusSchema>;

const FormFieldPreviewSchema = Schema.Struct({
	type: Schema.Literals(["markdown", "code", "diff", "image"]),
	language: Schema.optionalKey(Schema.String),
	content: Schema.String,
});

const FormFieldOptionSchema = Schema.Struct({
	value: Schema.String,
	label: Schema.String,
	description: Schema.optionalKey(Schema.String),
	recommended: Schema.optionalKey(Schema.Boolean),
	preview: Schema.optionalKey(FormFieldPreviewSchema),
});

const FormFieldSchema = Schema.Struct({
	key: Schema.String,
	title: Schema.String,
	description: Schema.String,
	type: Schema.Literals(["single", "multi", "text", "number", "boolean", "external"]),
	options: Schema.optionalKey(Schema.Array(FormFieldOptionSchema)),
	custom: Schema.Boolean,
	required: Schema.Boolean,
	placeholder: Schema.optionalKey(Schema.String),
	default: Schema.optionalKey(Schema.Unknown),
});

const PurchaseViewSchema = Schema.Struct({
	merchant: Schema.String,
	items: Schema.Array(
		Schema.Struct({
			title: Schema.String,
			quantity: Schema.Finite,
			unit: Schema.String,
		}),
	),
	totals: Schema.Array(
		Schema.Struct({
			label: Schema.String,
			value: Schema.String,
		}),
	),
	total: Schema.String,
	shipTo: Schema.optionalKey(Schema.String),
	delivery: Schema.optionalKey(Schema.String),
	cancellation: Schema.optionalKey(Schema.String),
	defaultsUsed: Schema.Array(Schema.String),
	modelRead: Schema.Array(Schema.String),
	previous: Schema.optionalKey(Schema.Struct({ total: Schema.String })),
	screenshot: Schema.optionalKey(Schema.Struct({ hash: Schema.String, mediaType: Schema.String })),
});
export type PurchaseView = Schema.Schema.Type<typeof PurchaseViewSchema>;

const InteractionAudienceSchema = Schema.Union([
	Schema.Literal("owner"),
	Schema.Literal("chief"),
	Schema.TemplateLiteral(["manager:", Schema.String]),
]);

const InteractionViewSchema = Schema.Struct({
	id: Schema.String,
	threadId: Schema.String,
	kind: InteractionKindSchema,
	status: InteractionStatusSchema,
	revision: NonNegativeInt,
	audience: InteractionAudienceSchema,
	canAnswer: Schema.Boolean,
	wait: Schema.Boolean,
	urgency: Schema.Literals(["blocking", "soon", "whenever"]),
	toolCallId: Schema.optionalKey(Schema.String),
	createdAt: TimestampMsSchema,
	expiresAt: Schema.optionalKey(TimestampMsSchema),
	title: Schema.String,
	context: Schema.optionalKey(Schema.String),
	askedBy: Schema.optionalKey(
		Schema.Struct({
			name: Schema.String,
			role: Schema.optionalKey(Schema.String),
			threadId: Schema.optionalKey(Schema.String),
			project: Schema.optionalKey(Schema.Struct({ id: Schema.String, name: Schema.String })),
		}),
	),
	payloadDigest: Schema.String,
	form: Schema.optionalKey(Schema.Array(FormFieldSchema)),
	defaultValue: Schema.optionalKey(Schema.Unknown),
	deadlineText: Schema.optionalKey(Schema.String),
	plan: Schema.optionalKey(
		Schema.Struct({
			revision: NonNegativeInt,
			title: Schema.String,
			summary: Schema.String,
			stepCount: NonNegativeInt,
			assumptions: Schema.Array(Schema.String),
		}),
	),
	elicitation: Schema.optionalKey(
		Schema.Struct({
			server: Schema.String,
			mode: Schema.Literals(["form", "url"]),
			message: Schema.String,
			url: Schema.optionalKey(Schema.String),
		}),
	),
	decision: Schema.optionalKey(
		Schema.Struct({
			category: Schema.Literals([
				"method",
				"priority",
				"preference",
				"direction",
				"owner_fact",
				"owner_limit",
			]),
			default: Schema.optionalKey(
				Schema.Struct({
					optionId: Schema.String,
					text: Schema.String,
					at: TimestampMsSchema,
				}),
			),
			limit: Schema.optionalKey(
				Schema.Struct({
					name: Schema.String,
					value: Schema.String,
					stopped: Schema.String,
				}),
			),
			stalled: Schema.optionalKey(Schema.Boolean),
			waiting: Schema.optionalKey(Schema.String),
		}),
	),
	confirm: Schema.optionalKey(
		Schema.Struct({
			why: Schema.Literals(["payment", "new_contact", "email", "risky", "unchecked", "owner_rule"]),
			reason: Schema.String,
			title: Schema.String,
			fields: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
			text: Schema.optionalKey(Schema.String),
			purchase: Schema.optionalKey(PurchaseViewSchema),
			rule: Schema.optionalKey(Schema.Struct({ id: Schema.String, name: Schema.String })),
			allowAlways: Schema.optionalKey(Schema.Struct({ label: Schema.String })),
		}),
	),
});
export type InteractionView = Schema.Schema.Type<typeof InteractionViewSchema>;

const AuthorSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("owner"),
		deviceId: Schema.String,
		deviceName: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({
		kind: Schema.Literal("channel"),
		platform: Schema.String,
		identity: Schema.String,
	}),
	Schema.Struct({
		kind: Schema.Literal("agent"),
		threadId: Schema.String,
		name: Schema.String,
		role: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({
		kind: Schema.Literal("app"),
		name: Schema.String,
	}),
	Schema.Struct({
		kind: Schema.Literal("system"),
	}),
]);

const AttachmentViewSchema = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	mediaType: Schema.String,
	size: NonNegativeInt,
	role: Schema.Literals(["image", "file"]),
	state: Schema.Literals(["idle", "uploading", "processing", "error", "done"]),
	progress: Schema.optionalKey(Schema.Finite),
	error: Schema.optionalKey(Schema.String),
	previewUrl: Schema.optionalKey(Schema.String),
	width: Schema.optionalKey(NonNegativeInt),
	height: Schema.optionalKey(NonNegativeInt),
	thumbhash: Schema.optionalKey(Schema.String),
	source: Schema.optionalKey(
		Schema.Literals(["picker", "drop", "paste", "pasted-text", "screenshot"]),
	),
});
export type AttachmentView = Schema.Schema.Type<typeof AttachmentViewSchema>;

const FileRefSchema = Schema.Struct({
	availability: Schema.optionalKey(Schema.Literal("unavailable")),
	hash: Schema.String,
	mediaType: Schema.String,
	size: NonNegativeInt,
	name: Schema.optionalKey(Schema.String),
	width: Schema.optionalKey(NonNegativeInt),
	height: Schema.optionalKey(NonNegativeInt),
});

export const BodyRefSchema = Schema.Struct({
	hash: Schema.String,
	bytes: NonNegativeInt,
	lines: Schema.optionalKey(NonNegativeInt),
});
export type BodyRef = Schema.Schema.Type<typeof BodyRefSchema>;

const SourceSchema = Schema.Struct({
	id: Schema.String,
	url: Schema.String,
	title: Schema.optionalKey(Schema.String),
	host: Schema.String,
});

const CitationSchema = Schema.Struct({
	start: NonNegativeInt,
	end: NonNegativeInt,
	sourceId: Schema.String,
});
export type Citation = Schema.Schema.Type<typeof CitationSchema>;

const FileChangeSchema = Schema.Struct({
	path: Schema.String,
	status: Schema.Literals(["added", "modified", "deleted", "renamed"]),
	additions: NonNegativeInt,
	deletions: NonNegativeInt,
});

const AppCspSchema = Schema.Struct({
	connectDomains: Schema.optionalKey(Schema.Array(Schema.String)),
	resourceDomains: Schema.optionalKey(Schema.Array(Schema.String)),
	frameDomains: Schema.optionalKey(Schema.Array(Schema.String)),
	baseUriDomains: Schema.optionalKey(Schema.Array(Schema.String)),
});

const EmptyGrantSchema = Schema.Struct({});

const AppPermissionsSchema = Schema.Struct({
	camera: Schema.optionalKey(EmptyGrantSchema),
	microphone: Schema.optionalKey(EmptyGrantSchema),
	geolocation: Schema.optionalKey(EmptyGrantSchema),
	clipboardWrite: Schema.optionalKey(EmptyGrantSchema),
});

const AppViewRefSchema = Schema.Struct({
	digest: Schema.String,
	bytes: Schema.optionalKey(NonNegativeInt),
	appInstanceId: Schema.optionalKey(Schema.String),
	tool: Schema.optionalKey(Schema.String),
	toolDescription: Schema.optionalKey(Schema.String),
	input: Schema.optionalKey(Schema.String),
	result: Schema.optionalKey(Schema.String),
	prefersBorder: Schema.optionalKey(Schema.Boolean),
	resourceUri: Schema.String,
	server: Schema.String,
	title: Schema.String,
	csp: AppCspSchema,
	permissions: Schema.optionalKey(AppPermissionsSchema),
	displayModes: Schema.Array(Schema.Literals(["inline", "fullscreen", "pip"])),
});

const RunPhaseSchema = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("sending") }),
	Schema.Struct({ kind: Schema.Literal("queued") }),
	Schema.Struct({ kind: Schema.Literal("thinking") }),
	Schema.Struct({ kind: Schema.Literal("writing") }),
	Schema.Struct({ kind: Schema.Literal("tools"), title: Schema.optionalKey(Schema.String) }),
	Schema.Struct({
		kind: Schema.Literal("retrying"),
		at: TimestampMsSchema,
		error: Schema.String,
	}),
	Schema.Struct({ kind: Schema.Literal("deferred"), pollAt: TimestampMsSchema }),
	Schema.Struct({ kind: Schema.Literal("compacting") }),
	Schema.Struct({ kind: Schema.Literal("needs-user") }),
	Schema.Struct({ kind: Schema.Literal("finishing") }),
	Schema.Struct({ kind: Schema.Literal("reviewing") }),
]);
export type RunPhase = Schema.Schema.Type<typeof RunPhaseSchema>;

const ToolStateSchema = Schema.Literals([
	"input-streaming",
	"input-available",
	"queued",
	"running",
	"waiting",
	"input-requested",
	"held",
	"output-available",
	"output-error",
	"outcome-unknown",
	"interrupted",
	"cancelled",
]);
export type ToolState = Schema.Schema.Type<typeof ToolStateSchema>;

const ToolFamilySchema = Schema.Literals([
	"shell",
	"script",
	"edit",
	"read",
	"search",
	"fetch",
	"plan",
	"ask",
	"wait",
	"helper",
	"agent",
	"discover",
	"skill",
	"browser",
	"computer",
	"commerce",
	"memory",
	"channel",
	"mcp",
	"generic",
]);

const PaymentLookupSchema = Schema.Struct({
	effectKey: Schema.String,
	startedAt: TimestampMsSchema,
	confirmationId: Schema.optionalKey(Schema.String),
	via: Schema.optionalKey(Schema.String),
});

const NestedCallSchema = Schema.Struct({
	callId: Schema.String,
	name: Schema.String,
	input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
	title: Schema.optionalKey(Schema.String),
	status: Schema.Literals(["running", "ok", "error", "held", "unfinished"]),
	durationMs: Schema.optionalKey(NonNegativeInt),
	error: Schema.optionalKey(Schema.String),
});

const ReasoningStepSchema = Schema.Struct({
	kind: Schema.Literal("reasoning"),
	key: Schema.String,
	text: Schema.String,
	state: Schema.Literals(["streaming", "done"]),
	redacted: Schema.Boolean,
	durationMs: Schema.optionalKey(NonNegativeInt),
});

const ToolStepSchema = Schema.Struct({
	originLabel: Schema.optionalKey(Schema.String),
	kind: Schema.Literal("tool"),
	key: Schema.String,
	callId: Schema.String,
	taskId: Schema.optionalKey(NonNegativeInt),
	name: Schema.String,
	namespace: Schema.optionalKey(Schema.String),
	server: Schema.optionalKey(Schema.String),
	family: ToolFamilySchema,
	title: Schema.optionalKey(Schema.String),
	state: ToolStateSchema,
	input: Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown)),
	inputComplete: Schema.Boolean,
	inputError: Schema.optionalKey(Schema.String),
	live: Schema.optionalKey(
		Schema.Struct({
			output: Schema.String,
			droppedBytes: Schema.optionalKey(NonNegativeInt),
			droppedLines: Schema.optionalKey(NonNegativeInt),
			details: Schema.optionalKey(Schema.Unknown),
		}),
	),
	resultEntryId: Schema.optionalKey(EntryIdSchema),
	paymentLookup: Schema.optionalKey(PaymentLookupSchema),
	result: Schema.optionalKey(
		Schema.Struct({
			text: Schema.String,
			body: Schema.optionalKey(BodyRefSchema),
			images: Schema.Array(FileRefSchema),
			details: Schema.optionalKey(Schema.Unknown),
			isError: Schema.Boolean,
		}),
	),
	startedAt: Schema.optionalKey(TimestampMsSchema),
	durationMs: Schema.optionalKey(NonNegativeInt),
	interaction: Schema.optionalKey(
		Schema.Struct({
			id: Schema.String,
			kind: InteractionKindSchema,
			status: InteractionStatusSchema,
		}),
	),
	nested: Schema.optionalKey(Schema.Array(NestedCallSchema)),
	nestedComplete: Schema.optionalKey(Schema.Boolean),
	sources: Schema.optionalKey(Schema.Array(SourceSchema)),
	hidden: Schema.optionalKey(Schema.Boolean),
	latestInput: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type ToolStep = Schema.Schema.Type<typeof ToolStepSchema>;

const StepSchema = Schema.Union([ReasoningStepSchema, ToolStepSchema]);
export type Step = Schema.Schema.Type<typeof StepSchema>;

export const BlockSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("steps"),
		key: Schema.String,
		steps: Schema.Array(StepSchema),
	}),
	Schema.Struct({
		kind: Schema.Literal("text"),
		key: Schema.String,
		markdown: Schema.String,
		state: Schema.Literals(["streaming", "done"]),
		phase: Schema.optionalKey(Schema.Literals(["commentary", "final_answer"])),
		citations: Schema.optionalKey(Schema.Array(CitationSchema)),
	}),
	Schema.Struct({
		kind: Schema.Literal("app"),
		key: Schema.String,
		callId: Schema.String,
		view: AppViewRefSchema,
	}),
	Schema.Struct({
		kind: Schema.Literal("html-render"),
		key: Schema.String,
		callId: Schema.String,
		title: Schema.String,
		initialHeight: NonNegativeInt,
		html: Schema.optionalKey(Schema.String),
		htmlRef: Schema.optionalKey(BodyRefSchema),
	}),
	Schema.Struct({
		kind: Schema.Literal("ui-spec"),
		key: Schema.String,
		callId: Schema.String,
		title: Schema.String,
		summary: Schema.String,
		spec: Schema.optionalKey(HudsonUiSpecSchema),
		specRef: Schema.optionalKey(BodyRefSchema),
	}),
	Schema.Struct({
		kind: Schema.Literal("files"),
		key: Schema.String,
		attachments: Schema.Array(AttachmentViewSchema),
	}),
	Schema.Struct({
		kind: Schema.Literal("plan-doc"),
		key: Schema.String,
		callId: Schema.String,
		revision: NonNegativeInt,
		title: Schema.String,
		markdown: Schema.String,
		state: Schema.Literals(["streaming", "done"]),
	}),
]);
export type Block = Schema.Schema.Type<typeof BlockSchema>;

const TurnFooterSchema = Schema.Struct({
	copyText: Schema.String,
	sources: Schema.Array(SourceSchema),
	files: Schema.Array(FileChangeSchema),
	canRetry: Schema.Boolean,
	canFork: Schema.Boolean,
	canRewind: Schema.Boolean,
});

const rowBaseFields = {
	key: RowKeySchema,
	turn: Schema.NullOr(TurnKeySchema),
	at: TimestampMsSchema,
	dimmed: Schema.optionalKey(Schema.Boolean),
};

const UserTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("user"),
	entryId: Schema.optionalKey(EntryIdSchema),
	requestId: Schema.optionalKey(Schema.String),
	author: AuthorSchema,
	text: Schema.String,
	attachments: Schema.Array(AttachmentViewSchema),
	status: Schema.Literals(["pending", "placed", "failed"]),
	deliveryLabel: Schema.optionalKey(Schema.String),
	delivery: Schema.Literals(["start", "steer"]),
	anchor: Schema.Boolean,
	failure: Schema.optionalKey(
		Schema.Struct({
			reason: Schema.Literals(["transport", "refused", "not_delivered"]),
			text: Schema.String,
			retryable: Schema.Boolean,
		}),
	),
	branch: Schema.optionalKey(
		Schema.Struct({
			index: NonNegativeInt,
			count: PositiveInt,
			conversations: Schema.Array(Schema.String),
		}),
	),
});
export type UserTranscriptRow = Schema.Schema.Type<typeof UserTranscriptRowSchema>;

const ResponseTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("response"),
	entryId: Schema.optionalKey(EntryIdSchema),
	streaming: Schema.Boolean,
	model: Schema.String,
	blocks: Schema.Array(BlockSchema),
	taskHeading: Schema.optionalKey(Schema.String),
	suggestedReplies: Schema.optionalKey(Schema.Array(Schema.String)),
	suggestedRepliesPrompt: Schema.optionalKey(Schema.String),
	stop: Schema.optionalKey(
		Schema.Struct({
			kind: Schema.Literals(["length", "error", "aborted", "deferred"]),
			text: Schema.String,
			canContinue: Schema.Boolean,
		}),
	),
	usage: Schema.optionalKey(
		Schema.Struct({
			input: Schema.optionalKey(NonNegativeInt),
			cachedInput: Schema.optionalKey(NonNegativeInt),
			cacheWrite: Schema.optionalKey(NonNegativeInt),
			output: Schema.optionalKey(NonNegativeInt),
			reasoning: Schema.optionalKey(NonNegativeInt),
		}),
	),
	final: Schema.Boolean,
	footer: Schema.optionalKey(TurnFooterSchema),
});
export type ResponseTranscriptRow = Schema.Schema.Type<typeof ResponseTranscriptRowSchema>;

const TurnHeadTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("turn-head"),
	outward: Schema.optionalKey(
		Schema.Struct({
			sent: NonNegativeInt,
			public: NonNegativeInt,
			paid: NonNegativeInt,
		}),
	),
	state: Schema.Literals(["live", "ended", "failed", "stopped"]),
	phase: Schema.NullOr(RunPhaseSchema),
	stepCount: NonNegativeInt,
	errorCount: NonNegativeInt,
	filesChanged: NonNegativeInt,
	startedAt: Schema.optionalKey(TimestampMsSchema),
	durationMs: Schema.optionalKey(NonNegativeInt),
	needsUser: Schema.Boolean,
});
export type TurnHeadTranscriptRow = Schema.Schema.Type<typeof TurnHeadTranscriptRowSchema>;

const ToolGroupTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("tool-group"),
	entryId: Schema.optionalKey(EntryIdSchema),
	groupId: Schema.String,
	steps: Schema.Array(ToolStepSchema),
	collapsed: Schema.Boolean,
	activeCount: NonNegativeInt,
	errorCount: NonNegativeInt,
	orphan: Schema.optionalKey(Schema.Boolean),
});
export type ToolGroupTranscriptRow = Schema.Schema.Type<typeof ToolGroupTranscriptRowSchema>;

const compactionDetailFields = {
	method: Schema.optionalKey(Schema.String),
	profile: Schema.optionalKey(Schema.String),
	reason: Schema.optionalKey(Schema.String),
	tokensBefore: Schema.optionalKey(NonNegativeInt),
	tokensAfter: Schema.optionalKey(NonNegativeInt),
};

const CompactionTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	...compactionDetailFields,
	kind: Schema.Literal("compaction"),
	entryId: Schema.optionalKey(EntryIdSchema),
	state: Schema.Literals(["running", "done", "failed"]),
	summary: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.String),
});
export type CompactionTranscriptRow = Schema.Schema.Type<typeof CompactionTranscriptRowSchema>;

const ResetTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	...compactionDetailFields,
	kind: Schema.Literal("reset"),
	entryId: Schema.optionalKey(EntryIdSchema),
	handoff: Schema.optionalKey(Schema.String),
});
export type ResetTranscriptRow = Schema.Schema.Type<typeof ResetTranscriptRowSchema>;

const DayDividerTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("day-divider"),
	dayKey: Schema.String,
	label: Schema.String,
});
export type DayDividerTranscriptRow = Schema.Schema.Type<typeof DayDividerTranscriptRowSchema>;

const UnreadMarkerTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("unread-marker"),
	entryId: Schema.optionalKey(EntryIdSchema),
	unreadCount: Schema.optionalKey(NonNegativeInt),
});
export type UnreadMarkerTranscriptRow = Schema.Schema.Type<typeof UnreadMarkerTranscriptRowSchema>;

const GapTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("gap"),
	after: EntryIdSchema,
	upTo: EntryIdSchema,
	loading: Schema.Boolean,
	offline: Schema.optionalKey(Schema.Boolean),
});
export type GapTranscriptRow = Schema.Schema.Type<typeof GapTranscriptRowSchema>;

const EarlierTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("earlier"),
	beforeEntryId: Schema.optionalKey(EntryIdSchema),
	loading: Schema.Boolean,
	hasMore: Schema.Boolean,
});
export type EarlierTranscriptRow = Schema.Schema.Type<typeof EarlierTranscriptRowSchema>;

const LaterTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("later"),
	afterEntryId: Schema.optionalKey(EntryIdSchema),
	loading: Schema.Boolean,
	hasMore: Schema.Boolean,
});
export type LaterTranscriptRow = Schema.Schema.Type<typeof LaterTranscriptRowSchema>;

const WakeTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("wake"),
	entryId: EntryIdSchema,
	anchor: Schema.Literal(true),
	cause: Schema.Literals(["event_batch", "timer", "duty"]),
	batchId: Schema.optionalKey(Schema.String),
	sourceTests: Schema.optionalKey(Schema.Array(Schema.String)),
	originLabel: Schema.optionalKey(Schema.String),
	timer: Schema.optionalKey(
		Schema.Struct({
			id: Schema.String,
			note: Schema.String,
			setAt: Schema.optionalKey(TimestampMsSchema),
			occurrence: Schema.optionalKey(NonNegativeInt),
			modelText: Schema.optionalKey(Schema.String),
		}),
	),
	title: Schema.String,
	groupIds: Schema.optionalKey(Schema.Array(Schema.String)),
	groups: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			source: Schema.String,
			severity: Schema.String,
			count: Schema.optionalKey(NonNegativeInt),
			title: Schema.String,
			uri: Schema.String,
		}),
	),
});
export type WakeTranscriptRow = Schema.Schema.Type<typeof WakeTranscriptRowSchema>;

const NoticeKindSchema = Schema.Literals([
	"info",
	"warning",
	"error",
	"system",
	"run-end",
	"rewind",
	"fork",
	"moved",
	"failure",
	"agent-message",
	"project-presentation",
	"unsupported",
]);

const NoticeToneSchema = Schema.Literals(["info", "warning", "destructive"]);

const ProjectPresentationKindSchema = Schema.Literals([
	"routing_receipt",
	"staff_reference",
	"work_item_reference",
	"report",
	"needs_you",
	"memory_receipt",
	"project_proposal",
	"role_proposal",
	"setup_plan",
	"fyi",
	"unknown",
]);

const ProjectPresentationSchema = Schema.Struct({
	kind: ProjectPresentationKindSchema,
	id: NonEmptyString,
	projectId: Schema.optionalKey(NonEmptyString),
	fallback: NonEmptyString,
});

const NoticeTranscriptRowSchema = Schema.Struct({
	...rowBaseFields,
	kind: Schema.Literal("notice"),
	entryId: Schema.optionalKey(EntryIdSchema),
	noticeKind: NoticeKindSchema,
	tone: NoticeToneSchema,
	text: Schema.String,
	presentation: Schema.optionalKey(ProjectPresentationSchema),
	durationMs: Schema.optionalKey(NonNegativeInt),
	checkpointId: Schema.optionalKey(Schema.String),
	canRestore: Schema.optionalKey(Schema.Boolean),
	keptTurns: Schema.optionalKey(NonNegativeInt),
	restoredFiles: Schema.optionalKey(Schema.Boolean),
	fromThreadId: Schema.optionalKey(Schema.String),
	fromTitle: Schema.optionalKey(Schema.String),
	fromHost: Schema.optionalKey(Schema.String),
	toHost: Schema.optionalKey(Schema.String),
	lostEffects: Schema.optionalKey(Schema.Array(Schema.String)),
	checkReports: Schema.optionalKey(
		Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String })),
	),
	action: Schema.optionalKey(Schema.Struct({ label: Schema.String, uri: Schema.String })),
	pendingReview: Schema.optionalKey(
		Schema.Struct({
			reviewId: Schema.String,
			text: Schema.String,
			senderLabel: Schema.String,
		}),
	),
	reason: Schema.optionalKey(Schema.String),
	canContinue: Schema.optionalKey(Schema.Boolean),
	from: Schema.optionalKey(
		Schema.Struct({
			threadId: Schema.String,
			name: Schema.String,
			role: Schema.optionalKey(Schema.String),
		}),
	),
	authority: Schema.optionalKey(Schema.String),
	entryKind: Schema.optionalKey(Schema.String),
});
export type NoticeTranscriptRow = Schema.Schema.Type<typeof NoticeTranscriptRowSchema>;

const TranscriptRowSchema = Schema.Union([
	UserTranscriptRowSchema,
	ResponseTranscriptRowSchema,
	TurnHeadTranscriptRowSchema,
	ToolGroupTranscriptRowSchema,
	CompactionTranscriptRowSchema,
	ResetTranscriptRowSchema,
	DayDividerTranscriptRowSchema,
	UnreadMarkerTranscriptRowSchema,
	GapTranscriptRowSchema,
	EarlierTranscriptRowSchema,
	LaterTranscriptRowSchema,
	WakeTranscriptRowSchema,
	NoticeTranscriptRowSchema,
]);
export type TranscriptRow = Schema.Schema.Type<typeof TranscriptRowSchema>;

const LeftBoundarySummarySchema = Schema.Struct({
	activeOpenerKey: Schema.NullOr(RowKeySchema),
	latestResetEntryId: Schema.NullOr(EntryIdSchema),
	priorLocalizedDayKey: Schema.NullOr(Schema.String),
	stickyFirstUnreadEntryId: Schema.NullOr(EntryIdSchema),
	activeRunTurnKey: Schema.NullOr(TurnKeySchema),
	compactionInFlight: Schema.Boolean,
	crossedHole: Schema.Boolean,
});
export type LeftBoundarySummary = Schema.Schema.Type<typeof LeftBoundarySummarySchema>;

const RightSideEvidenceSchema = Schema.Struct({
	callId: Schema.optionalKey(Schema.String),
	openerEntryId: Schema.optionalKey(EntryIdSchema),
	taskId: Schema.optionalKey(NonNegativeInt),
	interactionId: Schema.optionalKey(Schema.String),
	toolStatus: Schema.optionalKey(ToolStateSchema),
	toolSummary: Schema.optionalKey(Schema.String),
	runEnded: Schema.optionalKey(Schema.Boolean),
	filesChanged: Schema.optionalKey(NonNegativeInt),
	interactionOutcome: Schema.optionalKey(InteractionStatusSchema),
	latestPlanRevision: Schema.optionalKey(NonNegativeInt),
	settledByEntryId: EntryIdSchema,
});
export type RightSideEvidence = Schema.Schema.Type<typeof RightSideEvidenceSchema>;

const RightBoundarySummarySchema = Schema.Struct({
	hasNewerAnsweredResponse: Schema.Boolean,
	latestPlanRevision: Schema.NullOr(NonNegativeInt),
	settledCalls: Schema.Record(Schema.String, RightSideEvidenceSchema),
	settledOpeners: Schema.Record(Schema.String, RightSideEvidenceSchema),
	settledTasks: Schema.Record(Schema.String, RightSideEvidenceSchema),
	settledInteractions: Schema.Record(Schema.String, RightSideEvidenceSchema),
});
export type RightBoundarySummary = Schema.Schema.Type<typeof RightBoundarySummarySchema>;

const TwoSidedDepSummarySchema = Schema.Struct({
	conversationId: NonEmptyString,
	historyGeneration: NonNegativeInt,
	windowStartEntryId: Schema.NullOr(EntryIdSchema),
	windowEndEntryId: Schema.NullOr(EntryIdSchema),
	dependencyRevision: NonNegativeInt,
	left: LeftBoundarySummarySchema,
	right: RightBoundarySummarySchema,
});
export type TwoSidedDepSummary = Schema.Schema.Type<typeof TwoSidedDepSummarySchema>;

const LogicalSelectionEndpointSchema = Schema.Struct({
	entryId: EntryIdSchema,
	utf16Offset: NonNegativeInt,
	rowKey: Schema.optionalKey(RowKeySchema),
	chunkIndex: Schema.optionalKey(NonNegativeInt),
});
type LogicalSelectionEndpoint = Schema.Schema.Type<typeof LogicalSelectionEndpointSchema>;

const LogicalSelectionDirectionSchema = Schema.Literals(["forward", "backward"]);

const LogicalSelectionSchema = Schema.Struct({
	anchor: LogicalSelectionEndpointSchema,
	focus: LogicalSelectionEndpointSchema,
	direction: LogicalSelectionDirectionSchema,
	historyGeneration: NonNegativeInt,
});
export type LogicalSelection = Schema.Schema.Type<typeof LogicalSelectionSchema>;

export function compareSelectionEndpoints(
	a: LogicalSelectionEndpoint,
	b: LogicalSelectionEndpoint,
): number {
	if (a.entryId !== b.entryId) return a.entryId - b.entryId;
	const aChunk = a.chunkIndex ?? 0;
	const bChunk = b.chunkIndex ?? 0;
	if (aChunk !== bChunk) return aChunk - bChunk;
	return a.utf16Offset - b.utf16Offset;
}

export function orderedSelectionRange(selection: LogicalSelection): {
	readonly start: LogicalSelectionEndpoint;
	readonly end: LogicalSelectionEndpoint;
} {
	return compareSelectionEndpoints(selection.anchor, selection.focus) <= 0
		? { start: selection.anchor, end: selection.focus }
		: { start: selection.focus, end: selection.anchor };
}

const HostReachSchema = Schema.Literals(["reachable", "paused", "unreachable"]);
export type HostReach = Schema.Schema.Type<typeof HostReachSchema>;

const DisplayStatusSchema = Schema.Literals([
	"input",
	"unreachable",
	"starting",
	"running",
	"waiting",
	"failed",
	"limited",
	"suspended",
	"done",
	"idle",
]);
export type DisplayStatus = Schema.Schema.Type<typeof DisplayStatusSchema>;

const StatusColourSchema = Schema.NullOr(
	Schema.Literals(["warning", "muted-foreground", "info", "destructive", "success"]),
);
type StatusColour = Schema.Schema.Type<typeof StatusColourSchema>;

const UnreadStateSchema = Schema.Struct({
	unread: Schema.Boolean,
	lastVisitedAt: TimestampMsSchema,
	latestCompletedAt: Schema.NullOr(TimestampMsSchema),
	firstUnreadEntryId: Schema.NullOr(EntryIdSchema),
	unreadCount: NonNegativeInt,
	explicitlyMarkedUnread: Schema.Boolean,
});
type UnreadState = Schema.Schema.Type<typeof UnreadStateSchema>;

const ThreadStatusSchema = Schema.Struct({
	status: DisplayStatusSchema,
	label: Schema.String,
	colour: StatusColourSchema,
	rank: PositiveInt,
	recede: Schema.Boolean,
	paused: Schema.Boolean,
	detail: Schema.String,
	since: Schema.NullOr(TimestampMsSchema),
	unread: Schema.Boolean,
	offline: Schema.Boolean,
	elapsed: Schema.String,
});
export type ThreadStatus = Schema.Schema.Type<typeof ThreadStatusSchema>;

const KNOWN_THREAD_ACTIVITY_KINDS = new Set([
	"idle",
	"queued",
	"running",
	"waiting_user",
	"waiting_external",
	"sleeping",
	"suspended",
	"failed",
]);

const FutureThreadActivityKindSchema = openEnum(["unknown"], "unknown").check(
	Schema.makeFilter(({ raw }) => !KNOWN_THREAD_ACTIVITY_KINDS.has(raw)),
);

export const ThreadActivitySchema = Schema.Union([
	stored({ kind: Schema.Literal("idle") }),
	stored({
		kind: Schema.Literal("queued"),
		since: TimestampMsSchema,
		position: Schema.optionalKey(PositiveInt),
		reason: Schema.optionalKey(Schema.String),
	}),
	stored({
		kind: Schema.Literal("running"),
		since: TimestampMsSchema,
		flags: stored({
			streaming: Schema.Boolean,
			tool: Schema.Boolean,
			compacting: Schema.Boolean,
			retrying: Schema.Boolean,
			needsUser: Schema.Boolean,
		}),
	}),
	stored({
		kind: Schema.Literal("waiting_user"),
		since: TimestampMsSchema,
		wait: openEnum(["approval", "question", "secret", "plan_review", "unknown"]),
	}),
	stored({
		kind: Schema.Literal("waiting_external"),
		since: TimestampMsSchema,
		until: Schema.optionalKey(TimestampMsSchema),
		reason: Schema.optionalKey(Schema.String),
	}),
	stored({
		kind: Schema.Literal("sleeping"),
		until: TimestampMsSchema,
	}),
	stored({
		kind: Schema.Literal("suspended"),
		since: TimestampMsSchema,
		detail: Schema.optionalKey(Schema.String),
		reason: openEnum([
			"user",
			"budget",
			"auth_required",
			"usage_limit",
			"crash_loop",
			"checkpoint_overflow",
			"sandbox_unavailable",
			"host_pressure",
			"host_stopping",
			"host_paused",
			"migrating",
			"damaged",
			"incompatible",
			"unknown",
		]),
	}),
	stored({
		kind: Schema.Literal("failed"),
		at: TimestampMsSchema,
		errorClass: Schema.optionalKey(Schema.String),
	}),
	stored({ kind: FutureThreadActivityKindSchema }),
]);

const ThreadDepartureSchema = stored({
	reason: openEnum(["archived", "deleted", "unknown"]),
	deviceName: NonEmptyString,
});

const WorkerQuestionSchema = stored({
	id: NonEmptyString,
	createdAt: TimestampMsSchema,
});

const KNOWN_THREAD_CONTAINER_KINDS = new Set(["ordinary", "chief", "project", "unknown"]);

const FutureThreadContainerKindSchema = openEnum(["unknown"], "unknown").check(
	Schema.makeFilter(({ raw }) => !KNOWN_THREAD_CONTAINER_KINDS.has(raw)),
);

const ThreadContainerSchema = Schema.Union([
	stored({ kind: Schema.Literal("ordinary") }),
	stored({ kind: Schema.Literal("chief"), errand: Schema.Boolean }),
	stored({
		kind: Schema.Literal("project"),
		projectId: NonEmptyString,
		member: openEnum(["manager", "staff", "side", "unknown"]),
		membershipRevision: Schema.optionalKey(PositiveInt),
		workerQuestions: Schema.optionalKey(Schema.Array(WorkerQuestionSchema)),
		staffId: Schema.optionalKey(NonEmptyString),
		roleTitle: Schema.optionalKey(Schema.String),
	}),
	stored({ kind: Schema.Literal("unknown") }),
	stored({ kind: FutureThreadContainerKindSchema }),
]);

const ThreadPlacementSchema = stored({
	state: openEnum(["here", "migrating_out", "released", "migrating_in", "moved", "unknown"]),
	arbiter: openEnum(["settled", "migrating", "stored", "unknown"]),
	epoch: NonNegativeInt,
	toHostId: Schema.optionalKey(NonEmptyString),
});

const ThreadAttentionSchema = stored({
	note: Schema.optionalKey(Schema.String),
	approvals: NonNegativeInt,
	questions: NonNegativeInt,
	planReviews: NonNegativeInt,
	secrets: NonNegativeInt,
	decisions: NonNegativeInt,
	oldestPendingAt: Schema.NullOr(TimestampMsSchema),
	nextInteractionId: Schema.NullOr(NonEmptyString),
});

const ThreadAccessSchema = stored({
	level: openEnum(["sealed", "workspace", "desktop", "full", "unknown"]),
	additions: Schema.Array(Schema.String),
	absent: Schema.optionalKey(Schema.Array(Schema.String)),
});

const ThreadLatestRunSchema = stored({
	requestedAt: TimestampMsSchema,
	startedAt: Schema.NullOr(TimestampMsSchema),
	completedAt: Schema.NullOr(TimestampMsSchema),
	outcome: Schema.NullOr(openEnum(["answered", "interrupted", "failed", "unknown"])),
});

export const ThreadSummarySchema = stored({
	departure: Schema.optionalKey(ThreadDepartureSchema),
	threadId: NonEmptyString,
	hostId: NonEmptyString,
	rev: NonNegativeInt,
	title: Schema.String,
	titleSource: openEnum(["none", "generated", "user"]),
	kind: openEnum(["thread", "staff", "manager", "chief", "errand", "unknown"]),
	workKind: openEnum(["personal", "coding", "research", "communications", "finance", "general"]),
	access: ThreadAccessSchema,
	lifecycle: openEnum(["creating", "live", "archived", "deleted", "unknown"]),
	placement: ThreadPlacementSchema,
	residency: openEnum(["unloaded", "loading", "loaded", "unloading", "detached", "unknown"]),
	runnerVersion: Schema.optionalKey(Schema.NullOr(NonEmptyString)),
	activity: ThreadActivitySchema,
	attention: ThreadAttentionSchema,
	container: ThreadContainerSchema,
	custodianHostId: Schema.optionalKey(NonEmptyString),
	parentThreadId: Schema.optionalKey(NonEmptyString),
	forkedFrom: Schema.optionalKey(
		stored({
			threadId: NonEmptyString,
			entryId: EntryIdSchema,
		}),
	),
	workspace: Schema.optionalKey(
		stored({
			label: Schema.String,
			path: Schema.String,
		}),
	),
	model: Schema.optionalKey(
		stored({
			modelClass: openEnum(["deep", "standard", "utility", "unknown"]),
			pinnedBy: Schema.optionalKey(Schema.String),
			prefixEpoch: Schema.optionalKey(NonNegativeInt),
			id: Schema.String,
			effort: Schema.optionalKey(Schema.String),
		}),
	),
	inferenceProfileId: Schema.optionalKey(NonEmptyString),
	harness: Schema.optionalKey(Schema.NullOr(ThreadHarnessSummarySchema)),
	createdAt: TimestampMsSchema,
	lastInputAt: Schema.NullOr(TimestampMsSchema),
	lastActivityAt: TimestampMsSchema,
	latestRun: Schema.NullOr(ThreadLatestRunSchema),
	lastVisitedAt: TimestampMsSchema,
	queued: NonNegativeInt,
	activeConversation: Schema.String,
	head: Schema.NullOr(EntryIdSchema),
	restore: Schema.optionalKey(
		stored({
			at: TimestampMsSchema,
			headEntryId: EntryIdSchema,
		}),
	),
	pinnedAt: Schema.NullOr(TimestampMsSchema),
	pinOrderKey: Schema.NullOr(Schema.String),
	snoozedUntil: Schema.NullOr(TimestampMsSchema),
	settledAt: Schema.NullOr(TimestampMsSchema),
	usage: Schema.optionalKey(
		stored({
			inputTokens: NonNegativeInt,
			cachedTokens: NonNegativeInt,
			outputTokens: NonNegativeInt,
			contextTokens: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
			contextWindow: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
			cachedShare: Schema.optionalKey(
				Schema.NullOr(
					Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
				),
			),
			estimatedCreditsToday: Schema.optionalKey(
				Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
			),
			budget: Schema.optionalKey(
				stored({
					remaining: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
					unit: openEnum(["credits", "tokens"]),
				}),
			),
			lastCacheMiss: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	),
});
export type ThreadSummary = Schema.Schema.Type<typeof ThreadSummarySchema>;

const GroupMarkSchema = Schema.Struct({
	status: DisplayStatusSchema,
	inputCount: NonNegativeInt,
});
type GroupMark = Schema.Schema.Type<typeof GroupMarkSchema>;

const DirectoryGroupKindSchema = Schema.Literals([
	"pinned",
	"activity",
	"host",
	"project",
	"chief",
	"archived",
]);

const DirectoryGroupSchema = Schema.Struct({
	id: NonEmptyString,
	kind: DirectoryGroupKindSchema,
	hostId: Schema.NullOr(NonEmptyString),
	projectId: Schema.optionalKey(NonEmptyString),
	label: Schema.String,
	rows: Schema.Array(NonEmptyString),
	hiddenProjectThreads: NonNegativeInt,
	mark: GroupMarkSchema,
	hasMore: Schema.Boolean,
	collapsed: Schema.optionalKey(Schema.Boolean),
});
export type DirectoryGroup = Schema.Schema.Type<typeof DirectoryGroupSchema>;

const DirectoryListModelSchema = Schema.Struct({
	pinned: Schema.Array(NonEmptyString),
	groups: Schema.Array(DirectoryGroupSchema),
});
export type DirectoryListModel = Schema.Schema.Type<typeof DirectoryListModelSchema>;

const QueuedInputSchema = Schema.Struct({
	submissionId: Schema.optionalKey(Schema.String),
	requestId: Schema.String,
	mode: Schema.Literals(["steer", "followUp"]),
	text: Schema.String,
	attachments: Schema.Array(AttachmentViewSchema),
	author: AuthorSchema,
	status: Schema.Literals(["pending", "queued"]),
	deliveryLabel: Schema.optionalKey(Schema.String),
	at: TimestampMsSchema,
});
export type QueuedInput = Schema.Schema.Type<typeof QueuedInputSchema>;

const MIB = 1024 * 1024;

export const conversationLimits = Object.freeze({
	maxMessageChars: 120_000,
	maxAttachments: 100,
	maxImageBytes: 10 * MIB,
	maxTotalImageBytes: 80 * MIB,
	maxFileBytes: 50 * MIB,
	minFileBytes: 1,
	maxAttachmentNameChars: 255,
	maxModelImages: 20,
});

export type ConversationLimits = Readonly<Record<keyof typeof conversationLimits, number>>;
export type HostConversationMaxima = Partial<Omit<ConversationLimits, "minFileBytes">>;

export function effectiveConversationLimits(host: HostConversationMaxima = {}): ConversationLimits {
	function bounded(key: keyof HostConversationMaxima): number {
		const value = host[key] ?? conversationLimits[key];
		if (!Number.isSafeInteger(value) || value < 0) {
			throw new RangeError(`Invalid host limit: ${key}`);
		}
		return Math.min(conversationLimits[key], value);
	}
	const maxAttachments = bounded("maxAttachments");
	const maxTotalImageBytes = bounded("maxTotalImageBytes");
	return {
		maxMessageChars: bounded("maxMessageChars"),
		maxAttachments,
		maxImageBytes: Math.min(bounded("maxImageBytes"), maxTotalImageBytes),
		maxTotalImageBytes,
		maxFileBytes: bounded("maxFileBytes"),
		minFileBytes: conversationLimits.minFileBytes,
		maxAttachmentNameChars: bounded("maxAttachmentNameChars"),
		maxModelImages: Math.min(bounded("maxModelImages"), maxAttachments),
	};
}

const MAX_SUGGESTED_REPLIES = 3;
const MAX_SUGGESTED_REPLY_LENGTH = 80;
const MAX_SUGGESTED_REPLY_PROMPT_LENGTH = 160;

const catchallReplyOptions = new Set([
	"other",
	"none",
	"none of the above",
	"no thanks",
	"never mind",
	"dismiss",
	"cancel",
]);

function canonicalReplyOption(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[.!?…]+$/u, "")
		.replace(/\s+/gu, " ")
		.trim();
}

export function validateSuggestedReplies(
	input: unknown,
):
	| { readonly ok: true; readonly options: readonly string[]; readonly prompt?: string }
	| { readonly ok: false; readonly error: string } {
	if (!isRecord(input)) {
		return { ok: false, error: "Provide an options array with 1 to 3 reply choices." };
	}
	const rawOptions = input.options;
	if (
		!Array.isArray(rawOptions) ||
		rawOptions.length < 1 ||
		rawOptions.length > MAX_SUGGESTED_REPLIES
	) {
		return { ok: false, error: "Provide between 1 and 3 reply options." };
	}
	const options: string[] = [];
	const seen = new Set<string>();
	for (const entry of rawOptions) {
		if (typeof entry !== "string") {
			return { ok: false, error: "Every reply option must be a string." };
		}
		const clean = entry.trim();
		if (!clean) {
			return { ok: false, error: "Reply options must not be empty." };
		}
		if (clean.length > MAX_SUGGESTED_REPLY_LENGTH) {
			return {
				ok: false,
				error: `Reply option exceeds the ${MAX_SUGGESTED_REPLY_LENGTH} character limit.`,
			};
		}
		const lower = clean.toLowerCase();
		if (seen.has(lower)) {
			return { ok: false, error: `Duplicate reply option "${clean}".` };
		}
		if (catchallReplyOptions.has(canonicalReplyOption(clean))) {
			return { ok: false, error: `Avoid generic catchall reply option "${clean}".` };
		}
		seen.add(lower);
		options.push(clean);
	}
	let prompt: string | undefined;
	if (input.prompt !== undefined) {
		if (typeof input.prompt !== "string") {
			return { ok: false, error: "prompt must be a string when provided." };
		}
		const cleanPrompt = input.prompt.trim();
		if (cleanPrompt.length > MAX_SUGGESTED_REPLY_PROMPT_LENGTH) {
			return {
				ok: false,
				error: `prompt exceeds the ${MAX_SUGGESTED_REPLY_PROMPT_LENGTH} character limit.`,
			};
		}
		if (cleanPrompt) prompt = cleanPrompt;
	}
	return prompt !== undefined ? { ok: true, options, prompt } : { ok: true, options };
}

export const DISPLAY_STATUS_RANK: Readonly<Record<DisplayStatus, number>> = {
	input: 1,
	unreachable: 2,
	starting: 3,
	running: 4,
	waiting: 5,
	failed: 6,
	limited: 6,
	suspended: 7,
	done: 8,
	idle: 9,
};

export const DISPLAY_STATUS_COLOUR: Readonly<Record<DisplayStatus, StatusColour>> = {
	input: "warning",
	unreachable: "muted-foreground",
	starting: "info",
	running: "info",
	waiting: "muted-foreground",
	failed: "destructive",
	limited: "warning",
	suspended: "muted-foreground",
	done: "success",
	idle: null,
};

export function activityBand(status: DisplayStatus): number {
	if (status === "input" || status === "failed" || status === "limited") return 0;
	if (status === "starting" || status === "running") return 1;
	return 2;
}

export function activityTime(
	thread: Pick<ThreadSummary, "latestRun" | "lastInputAt" | "createdAt">,
): number {
	const { latestRun, lastInputAt, createdAt } = thread;
	const latest = Math.max(
		lastInputAt ?? -Infinity,
		latestRun?.requestedAt ?? -Infinity,
		latestRun?.startedAt ?? -Infinity,
		latestRun?.completedAt ?? -Infinity,
	);
	return latest === -Infinity ? createdAt : latest;
}

export function computeUnreadState(
	thread: Pick<ThreadSummary, "latestRun" | "lastVisitedAt">,
	options?: {
		readonly firstUnreadEntryId?: EntryId | null;
		readonly unreadCount?: number;
		readonly explicitlyMarkedUnread?: boolean;
	},
): UnreadState {
	const latestCompletedAt = thread.latestRun?.completedAt ?? null;
	const explicitlyMarkedUnread = options?.explicitlyMarkedUnread ?? false;
	const completedUnread =
		latestCompletedAt !== null &&
		latestCompletedAt > thread.lastVisitedAt &&
		thread.latestRun?.outcome !== "interrupted";
	const unread = explicitlyMarkedUnread || completedUnread;
	return {
		unread,
		lastVisitedAt: thread.lastVisitedAt,
		latestCompletedAt,
		firstUnreadEntryId: unread ? (options?.firstUnreadEntryId ?? null) : null,
		unreadCount: unread ? Math.max(1, options?.unreadCount ?? 1) : 0,
		explicitlyMarkedUnread,
	};
}

export function resolveGroupMark(statuses: Iterable<Pick<ThreadStatus, "status">>): GroupMark {
	let status: DisplayStatus = "idle";
	let inputCount = 0;
	for (const member of statuses) {
		if (member.status === "input") inputCount += 1;
		if (
			DISPLAY_STATUS_RANK[member.status] < DISPLAY_STATUS_RANK[status] ||
			(member.status === "failed" && status === "limited")
		) {
			status = member.status;
		}
	}
	return { status, inputCount };
}

function threadListTitle(thread: Pick<ThreadSummary, "title" | "kind" | "container">): string {
	const name =
		thread.container.kind === "project" && thread.kind === "staff"
			? thread.container.roleTitle?.trim() || thread.title
			: thread.title;
	return name.trim() || "Untitled thread";
}

export function rowAccessibleName(
	thread: Pick<ThreadSummary, "title" | "kind" | "container">,
	status: Pick<ThreadStatus, "label">,
	hostName: string,
	projectName?: string,
): string {
	const container =
		thread.container.kind === "project"
			? (projectName ?? "Project")
			: thread.container.kind === "chief"
				? "Chief"
				: "";
	return [threadListTitle(thread), status.label, hostName, container].filter(Boolean).join(", ");
}
