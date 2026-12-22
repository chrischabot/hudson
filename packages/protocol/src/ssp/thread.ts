import * as Schema from "effect/Schema";
import { Hex64, NonEmptyText, NonNegInt, ProfileSlug, Sha256Hex } from "../fields.ts";
import { HarnessKindSchema } from "../harness-models.ts";
import {
	HostIdString,
	InferenceProfileIdString,
	InteractionIdString,
	ProjectIdString,
	RunnerInstanceIdString,
	SecretHandleIdString,
	ThreadIdString,
	ThreadRefString,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	AnswerOutcome,
	ConversationPageParams,
	EventScheduleRows,
	IntAboveZero,
	InteractionResolution,
	OptionalLimit50,
	RewindPreview,
	ThreadInferenceParams,
	ThreadParams,
} from "../shapes.ts";
import { SandboxSpec, ThreadSummaryRecord } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";
import { TranscriptPageEntry } from "./transcript.ts";

const HostThreadRow = stored({
	thread_id: Schema.String,
	account_id: Schema.NullOr(Schema.String),
	project_id: Schema.NullOr(Schema.String),
	staff_id: Schema.NullOr(Schema.String),
	kind: Schema.String,
	lifecycle: Schema.String,
	title: Schema.String,
	title_source: Schema.String,
	role: Schema.String,
	harness: Schema.String,
	model_id: Schema.NullOr(Schema.String),
	directory_path: Schema.optionalKey(Schema.String),
	placement_state: Schema.String,
	placement_epoch: IntAboveZero,
	writer_epoch: NonNegInt,
	host_id: Schema.String,
	moved_to_host_id: Schema.NullOr(Schema.String),
	active_conversation_id: IntAboveZero,
	last_entry_id: NonNegInt,
	pinned: Schema.Int,
	pin_order_key: Schema.NullOr(Schema.String),
	summary_rev: IntAboveZero,
	published_rev: NonNegInt,
	interactive_score: Schema.Int,
	crash_count: NonNegInt,
	crash_window_start_ms: Schema.NullOr(Schema.Int),
	retry_after_ms: Schema.NullOr(Schema.Int),
	summary_json: Schema.String,
	created_ms: NonNegInt,
	updated_ms: NonNegInt,
});

const HostPlacementRow = stored({
	thread_id: Schema.String,
	account_id: Schema.NullOr(Schema.String),
	host_id: Schema.String,
	placement_epoch: IntAboveZero,
	writer_epoch: NonNegInt,
	state: Schema.String,
	migration_id: Schema.NullOr(Schema.String),
	peer_host_id: Schema.NullOr(Schema.String),
	snapshot_digest: Schema.NullOr(Schema.String),
	deadline_ms: Schema.NullOr(Schema.Int),
	arbiter_json: Schema.String,
	updated_ms: NonNegInt,
});

const HostRunnerRow = stored({
	runner_instance_id: Schema.String,
	thread_id: Schema.String,
	mode: Schema.String,
	pid: Schema.optionalKey(NonNegInt),
	boot_id: Schema.optionalKey(Schema.String),
	process_start: Schema.optionalKey(Schema.String),
	writer_epoch: NonNegInt,
	placement_epoch: IntAboveZero,
	secret_hash: Schema.optionalKey(Schema.String),
	state: Schema.String,
	release_version: Schema.String,
	started_ms: NonNegInt,
	detached_ms: Schema.NullOr(Schema.Int),
	updated_ms: NonNegInt,
});

const threadCreateFields = {
	threadId: Schema.optionalKey(ThreadRefString),
	title: Schema.optionalKey(Schema.String),
	kind: Schema.optionalKey(Schema.Literals(["direct", "project", "chief", "errand", "helper"])),
	role: Schema.optionalKey(NonEmptyText),
	harness: Schema.optionalKey(HarnessKindSchema),
	harnessProfileId: Schema.optionalKey(ProfileSlug),
	inferenceProfileId: Schema.optionalKey(InferenceProfileIdString),
	modelId: Schema.optionalKey(NonEmptyText),
	accountId: Schema.optionalKey(NonEmptyText),
	projectId: Schema.optionalKey(NonEmptyText),
	staffId: Schema.optionalKey(NonEmptyText),
	directoryPath: Schema.optionalKey(Schema.String),
	placement: Schema.optionalKey(
		args({ host: Schema.optionalKey(Schema.String), sandbox: Schema.optionalKey(SandboxSpec) }),
	),
};

export const ThreadCreateResult = stored({
	threadId: ThreadRefString,
	hostId: Schema.String,
	placementEpoch: IntAboveZero,
	thread: HostThreadRow,
});

const ThreadCreateContract = {
	mutation: true,
	replay: "idempotent_receipt",
	params: args(threadCreateFields),
	result: ThreadCreateResult,
} satisfies SspMethodContract;

export const HarnessThreadCreateParams = args({
	...threadCreateFields,
	harness: HarnessKindSchema,
});

const ThreadTaskContract = {
	mutation: true,
	replay: "idempotent_receipt",
	params: ThreadParams,
	result: stored({ task: Schema.String }),
} satisfies SspMethodContract;

const ThreadLifecycleContract = (lifecycle: "archived" | "live") =>
	({
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ threadId: ThreadRefString }),
		result: stored({ threadId: ThreadRefString, lifecycle: Schema.Literal(lifecycle) }),
	}) satisfies SspMethodContract;

const DeliveryState = Schema.Literals([
	"received",
	"held",
	"pending",
	"handed",
	"settled",
	"withdrawn",
]);

const HostDeliveryRow = stored({
	seq: IntAboveZero,
	delivery_id: Schema.String,
	thread_id: Schema.String,
	request_id: Schema.String,
	request_digest: Schema.String,
	kind: Schema.Literals(["input", "wake", "message", "write", "signal", "answer", "abort"]),
	state: DeliveryState,
	hold_reason: Schema.NullOr(Schema.String),
	priority: Schema.Int,
	interactive: Schema.Literals([0, 1]),
	sender_json: Schema.String,
	payload_json: Schema.String,
	runner_instance_id: Schema.NullOr(Schema.String),
	placement_epoch: IntAboveZero,
	result_json: Schema.NullOr(Schema.String),
	received_ms: NonNegInt,
	handed_ms: Schema.NullOr(NonNegInt),
	settled_ms: Schema.NullOr(NonNegInt),
	updated_ms: NonNegInt,
});

const ThreadInputContent = Schema.Array(
	Schema.Union([
		args({ type: Schema.Literal("text"), text: Schema.String }),
		args({ type: Schema.Literal("image"), data: Schema.String, mimeType: Schema.String }),
		args({ type: Schema.Literal("skill"), name: NonEmptyText, rev: Sha256Hex }),
	]),
);

const ThreadInputAttachments = Schema.Array(
	args({
		hash: Sha256Hex,
		name: Schema.optionalKey(Schema.String),
		mediaType: Schema.String,
		size: NonNegInt,
		width: Schema.optionalKey(NonNegInt),
		height: Schema.optionalKey(NonNegInt),
		role: Schema.optionalKey(Schema.Literals(["image", "file"])),
		source: Schema.optionalKey(Schema.String),
	}),
);

const WhenBusy = Schema.Literals(["steer", "followUp"]);

const threadInputFields = {
	content: Schema.optionalKey(ThreadInputContent),
	text: Schema.optionalKey(Schema.String),
	attachments: Schema.optionalKey(ThreadInputAttachments),
	data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
	conversationId: Schema.optionalKey(NonNegInt),
	receipt: Schema.optionalKey(Schema.Literal("settled")),
};

const busyFields = { whenBusy: Schema.optionalKey(WhenBusy) };

const exactlyOneBody = Schema.makeFilter(
	(input: { readonly content?: unknown; readonly text?: unknown }) =>
		(input.content === undefined) !== (input.text === undefined),
	{ expected: "exactly one of content or text" },
);

const ThreadInputParams = Schema.Union([
	args({ thread: ThreadRefString, ...threadInputFields, ...busyFields }),
	args({ threadId: ThreadRefString, ...threadInputFields, ...busyFields }),
]).pipe(Schema.check(exactlyOneBody));

const ThreadInputModeParams = Schema.Union([
	args({ thread: ThreadRefString, ...threadInputFields }),
	args({ threadId: ThreadRefString, ...threadInputFields }),
]).pipe(Schema.check(exactlyOneBody));

const ThreadInputResult = stored({
	threadId: ThreadRefString,
	deliveryId: NonEmptyText,
	submissionId: NonEmptyText,
	duplicate: Schema.Boolean,
	state: DeliveryState,
	entryId: Schema.optionalKey(IntAboveZero),
	submissionDigest: Schema.optionalKey(Sha256Hex),
});

const ThreadInputContract = {
	mutation: true,
	replay: "idempotent_receipt",
	params: ThreadInputParams,
	result: ThreadInputResult,
} satisfies SspMethodContract;

const ThreadInputModeContract = {
	mutation: true,
	replay: "idempotent_receipt",
	params: ThreadInputModeParams,
	result: ThreadInputResult,
} satisfies SspMethodContract;

const ThreadQueueWithdrawContract = {
	mutation: true,
	replay: "idempotent_receipt",
	params: args({
		threadId: ThreadRefString,
		targetRequestId: NonEmptyText,
		reason: Schema.optionalKey(NonEmptyText),
	}),
	result: stored({ threadId: ThreadRefString, requestId: NonEmptyText, withdrawn: Schema.Boolean }),
} satisfies SspMethodContract;

export const threadContracts = {
	"thread.submit": ThreadInputContract,
	"thread.send": ThreadInputContract,
	"thread.steer": ThreadInputModeContract,
	"thread.followUp": ThreadInputModeContract,
	"thread.queue.list": {
		mutation: false,
		replay: "safe",
		params: args({ threadId: ThreadRefString }),
		result: stored({ threadId: ThreadRefString, items: Schema.Array(HostDeliveryRow) }),
	},
	"thread.queue.cancel": ThreadQueueWithdrawContract,
	"thread.queue.withdraw": ThreadQueueWithdrawContract,
	"thread.queue.edit": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadRefString,
			submission: NonEmptyText,
			content: Schema.optionalKey(ThreadInputContent),
			text: Schema.optionalKey(Schema.String),
			attachments: Schema.optionalKey(ThreadInputAttachments),
			whenBusy: Schema.optionalKey(WhenBusy),
			newRequestId: Schema.optionalKey(NonEmptyText),
		}).pipe(
			Schema.check(
				Schema.makeFilter(({ content, text }) => content === undefined || text === undefined, {
					expected: "at most one of content or text",
				}),
			),
		),
		result: stored({
			ok: Schema.Boolean,
			status: NonEmptyText,
			requestId: Schema.optionalKey(NonEmptyText),
			submitted: Schema.optionalKey(ThreadInputResult),
		}),
	},
	"thread.list": {
		mutation: false,
		replay: "safe",
		params: args({
			limit: Schema.optionalKey(IntAboveZero),
			lifecycle: Schema.optionalKey(Schema.String),
			projectId: Schema.optionalKey(ProjectIdString),
		}),
		result: stored({
			threads: Schema.Array(ThreadSummaryRecord),
			nextCursor: Schema.NullOr(Schema.String),
		}),
	},
	"thread.interrupt": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			thread: ThreadIdString,
			queue: Schema.Literals(["keep", "withdraw"]),
		}),
		result: stored({ status: Schema.Literal("queued"), deliveryId: Schema.String }),
	},
	"thread.withdraw": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ thread: ThreadIdString, submission: Schema.String }),
		result: stored({ status: Schema.String }),
	},
	"thread.continue": {
		mutation: true,
		replay: "safe",
		params: args({ thread: ThreadIdString }),
		result: stored({ status: Schema.String, submission: Schema.String }),
	},
	"thread.visit": {
		mutation: true,
		replay: "idempotent_receipt",
		params: Schema.Union([
			args({ thread: ThreadIdString, at: NonNegInt }),
			args({ threadId: ThreadIdString, at: NonNegInt }),
			args({ threadId: ThreadIdString, unread: Schema.Literal(true) }),
		]),
		result: stored({}),
	},
	"thread.entries": {
		mutation: false,
		replay: "safe",
		params: ConversationPageParams,
		result: stored({
			entries: Schema.Array(TranscriptPageEntry),
			before: Schema.NullOr(NonNegInt),
			more: Schema.Boolean,
		}),
	},
	"thread.search": {
		mutation: false,
		replay: "safe",
		params: args({
			threadId: Schema.optionalKey(ThreadIdString),
			conversationId: Schema.optionalKey(Schema.String),
			query: Schema.String,
			limit: OptionalLimit50,
			before: Schema.optionalKey(NonNegInt),
		}),
		result: stored({
			hits: Schema.Array(
				stored({
					threadId: Schema.optionalKey(ThreadIdString),
					entryId: NonNegInt,
					conversationId: Schema.String,
					kind: Schema.String,
					snippet: Schema.String,
				}),
			),
			hasMore: Schema.Boolean,
		}),
	},
	"thread.runner": {
		mutation: false,
		replay: "safe",
		sinceMinor: 2,
		params: ThreadParams,
		result: stored({
			threadId: ThreadIdString,
			hostId: HostIdString,
			instanceId: RunnerInstanceIdString,
			placementEpoch: NonNegInt,
			pid: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(1))),
			bootId: NonEmptyText,
			processStart: NonEmptyText,
		}),
	},
	"thread.prepare": {
		mutation: true,
		replay: "idempotent_receipt",
		params: ThreadParams,
		result: stored({}),
	},
	"thread.get": {
		mutation: false,
		replay: "safe",
		params: args({ threadId: ThreadRefString }),
		result: stored({
			thread: HostThreadRow,
			placement: Schema.NullOr(HostPlacementRow),
			activeRunner: Schema.NullOr(HostRunnerRow),
			pendingCount: NonNegInt,
			recovery: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
		}),
	},
	"thread.rename": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ threadId: ThreadRefString, title: Schema.String }),
		result: stored({ threadId: ThreadRefString, title: Schema.String }),
	},
	"thread.title.regenerate": ThreadTaskContract,
	"thread.archive": ThreadLifecycleContract("archived"),
	"thread.unarchive": ThreadLifecycleContract("live"),
	"thread.tool.stop": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadIdString,
			conversationId: IntAboveZero,
			taskId: IntAboveZero,
			callId: NonEmptyText,
		}),
		result: stored({ outcome: Schema.String }),
	},
	"thread.compact": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ threadId: ThreadIdString, mode: Schema.optionalKey(Schema.Literal("refresh")) }),
		result: stored({
			task: Schema.String,
			status: Schema.optionalKey(Schema.String),
			detail: Schema.optionalKey(Schema.String),
		}),
	},
	"thread.rewind": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadIdString,
			toEntryId: NonNegInt,
			conversationId: Schema.optionalKey(IntAboveZero),
			restoreFiles: Schema.Boolean,
			mode: Schema.optionalKey(Schema.Literal("regenerate")),
			continueFromHere: Schema.optionalKey(Schema.Literal(true)),
		}),
		result: stored({ task: Schema.String }),
	},
	"thread.timers.list": {
		mutation: false,
		replay: "safe",
		params: args({ threadId: ThreadIdString, after: Schema.optionalKey(NonEmptyText) }),
		result: EventScheduleRows,
	},
	"thread.timers.control": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadIdString,
			id: NonEmptyText,
			control: Schema.Literals(["pause", "resume", "remove"]),
		}),
		result: stored({ state: Schema.String }),
	},
	"thread.create": ThreadCreateContract,
	"interaction.list": {
		mutation: false,
		replay: "safe",
		params: args({ threadId: Schema.optionalKey(ThreadIdString) }),
		result: stored({
			interactions: Schema.Array(
				stored({
					id: Schema.String,
					threadId: Schema.optionalKey(Schema.String),
					status: Schema.String,
					revision: NonNegInt,
					updatedAtMs: Schema.optionalKey(NonNegInt),
					payload: Schema.optionalKey(Schema.Unknown),
				}),
			),
		}),
	},
	"interaction.answer": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadIdString,
			interactionId: InteractionIdString,
			revision: NonNegInt,
			resolution: InteractionResolution,
		}),
		result: AnswerOutcome,
	},
	"thread.pin": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadRefString,
			pinned: Schema.Boolean,
			pinOrderKey: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({
			threadId: ThreadRefString,
			pinned: Schema.Boolean,
			pinOrderKey: Schema.NullOr(Schema.String),
		}),
	},
	"thread.delete": ThreadTaskContract,
	"thread.skill.undo": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ threadId: ThreadIdString, conversationId: IntAboveZero, callId: NonEmptyText }),
		result: stored({ applied: Schema.Boolean }),
	},
	"thread.configure": {
		mutation: true,
		replay: "idempotent_receipt",
		params: ThreadInferenceParams,
		result: stored({ appliesAt: Schema.String }),
	},
	"thread.suspend": {
		mutation: true,
		replay: "idempotent_receipt",
		params: ThreadParams,
		result: stored({}),
	},
	"thread.recover": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({ threadId: ThreadIdString, peerHostId: Schema.optionalKey(HostIdString) }),
		result: stored({
			threadId: ThreadIdString,
			outcome: Schema.String,
			source: Schema.String,
			path: Schema.optionalKey(NonEmptyText),
			sha256: Schema.optionalKey(Hex64),
		}),
	},
	"thread.resume": {
		mutation: true,
		replay: "idempotent_receipt",
		params: ThreadParams,
		result: stored({}),
	},
	"thread.setInference": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadIdString,
			pending: args({
				profileId: Schema.optionalKey(InferenceProfileIdString),
				model: Schema.optionalKey(Schema.String),
				modelClass: Schema.optionalKey(Schema.Literals(["deep", "standard", "utility"])),
				effort: Schema.optionalKey(Schema.String),
				verbosity: Schema.optionalKey(Schema.Literals(["low", "medium", "high"])),
				reasoningSummary: Schema.optionalKey(Schema.Literals(["off", "auto"])),
			}),
			applyNow: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({}),
	},
	"thread.rewind.preview": {
		mutation: false,
		replay: "safe",
		params: args({
			threadId: ThreadIdString,
			toEntryId: NonNegInt,
			conversationId: Schema.optionalKey(IntAboveZero),
		}),
		result: RewindPreview,
	},
	"thread.fork": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadIdString,
			atEntryId: NonNegInt,
			title: Schema.String,
			hostId: Schema.optionalKey(HostIdString),
			workspace: Schema.Literals(["shared", "worktree"]),
		}),
		result: stored({ task: Schema.String, thread: ThreadIdString }),
	},
	"directory.page": {
		mutation: false,
		replay: "safe",
		params: args({
			hostId: HostIdString,
			before: Schema.optionalKey(args({ sortMinute: NonNegInt, threadId: ThreadIdString })),
			limit: OptionalLimit50,
		}),
		result: stored({
			threads: Schema.Array(ThreadSummaryRecord).pipe(Schema.check(Schema.isMaxLength(50))),
			before: Schema.optionalKey(stored({ sortMinute: NonNegInt, threadId: ThreadIdString })),
			remaining: NonNegInt,
		}),
	},
	"interaction.secrets.put": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			threadId: ThreadIdString,
			interactionId: InteractionIdString,
			remember: Schema.Boolean,
		}),
		result: stored({ handles: Schema.Record(NonEmptyText, SecretHandleIdString) }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
