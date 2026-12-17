import * as Schema from "effect/Schema";
import {
	AnyObject,
	DecimalCounter,
	NonEmptyText,
	NonNegInt,
	NonNegNum,
	PosInt,
} from "../fields.ts";
import { HostIdString, ProjectIdString, UuidV7 } from "../ids.ts";
import { stored } from "../schema.ts";
import {
	IntAboveZero,
	LatestRun,
	ModelSelection,
	OptionalHarnessSelection,
	OptionalWorkerQuestions,
	UnitInterval,
} from "../shapes.ts";
import {
	RpCursor,
	RpDeliveryClass,
	RpPlacementState,
	RpRunnerMode,
	RpSubscription,
	RpWake,
} from "./common.ts";
import {
	AttentionCounts,
	OptionalActiveRuns,
	type RpMethodContract,
	RunnerCommands,
	RunState,
} from "./internal.ts";

export const RpRunnerSummary = stored({
	writerEpoch: NonNegInt,
	placementEpoch: NonNegInt,
	placementState: Schema.optionalKey(RpPlacementState),
	activeConversationId: NonNegInt,
	lastEntryId: NonNegInt,
	title: Schema.String,
	lifecycle: Schema.Literals(["creating", "live", "archived", "unknown"]),
	wake: RpWake,
	shortSleep: Schema.Boolean,
	run: RunState,
	waits: Schema.Array(
		stored({
			taskId: NonNegInt,
			signal: Schema.String,
			audience: Schema.Literals(["user", "external", "unknown"]),
			reason: Schema.optionalKey(Schema.String),
			until: Schema.optionalKey(NonNegInt),
			interactionId: Schema.optionalKey(Schema.String),
			interactionKind: Schema.optionalKey(Schema.String),
		}),
	),
	failure: Schema.NullOr(stored({ kind: Schema.String, message: Schema.String, at: NonNegInt })),
	queued: NonNegInt,
	context: stored({
		conversationId: NonNegInt,
		tokens: NonNegInt,
		soft: NonNegInt,
		hard: NonNegInt,
		cachedShare: NonNegNum,
	}),
	commands: RunnerCommands,
	pausedFor: Schema.NullOr(Schema.Literals(["move", "upgrade", "suspend", "turnover", "unknown"])),
	restore: Schema.NullOr(stored({ at: NonNegInt, headEntryId: NonNegInt })),
	titleSource: Schema.Literals(["none", "generated", "user"]),
	pin: Schema.NullOr(stored({ at: NonNegInt, orderKey: Schema.String })),
	lastVisitedMs: Schema.NullOr(NonNegInt),
	lastInputMs: Schema.NullOr(NonNegInt),
	latestRun: Schema.NullOr(
		stored({
			requestedAt: NonNegInt,
			startedAt: Schema.NullOr(NonNegInt),
			completedAt: Schema.NullOr(NonNegInt),
			outcome: Schema.NullOr(Schema.Literals(["answered", "interrupted", "failed", "unknown"])),
		}),
	),
	attention: AttentionCounts,
	model: Schema.NullOr(
		stored({
			modelClass: Schema.Literals(["deep", "standard", "utility", "unknown"]),
			pinnedBy: Schema.optionalKey(Schema.String),
			prefixEpoch: Schema.optionalKey(NonNegInt),
			id: Schema.String,
			effort: Schema.optionalKey(Schema.String),
		}),
	),
	inferenceProfileId: Schema.NullOr(Schema.String),
	harness: Schema.optionalKey(Schema.NullOr(AnyObject)),
	usage: stored({ inputTokens: NonNegInt, cachedTokens: NonNegInt, outputTokens: NonNegInt }),
});

export type RpRunnerSummary = typeof RpRunnerSummary.Type;

export const RpHello = stored({
	features: Schema.optionalKey(Schema.Record(NonEmptyText, NonEmptyText)),
	brokerDemand: Schema.optionalKey(Schema.Boolean),
	prepareKeepsLoaded: Schema.optionalKey(Schema.Literal(true)),
	boundaryDrain: Schema.optionalKey(Schema.Literal(true)),
	projectGrants: Schema.optionalKey(Schema.Literal(true)),
	namedInterrupt: Schema.optionalKey(Schema.Literal(true)),
	conversationProjections: Schema.optionalKey(Schema.Literal(true)),
	secret: NonEmptyText,
	runnerInstanceId: NonEmptyText,
	threadId: NonEmptyText,
	mode: RpRunnerMode,
	pid: PosInt,
	identity: stored({ bootId: Schema.String, processStart: Schema.String }),
	version: Schema.String,
	rp: Schema.Array(Schema.String).pipe(Schema.check(Schema.isMinLength(1))),
	writerEpoch: NonNegInt,
	placementEpoch: NonNegInt,
	wake: RpWake,
	summary: RpRunnerSummary,
});

export type RpHello = typeof RpHello.Type;

export const RpHelloResult = stored({
	features: Schema.optionalKey(Schema.Record(NonEmptyText, NonEmptyText)),
	rp: Schema.String,
	daemonInstanceId: Schema.String,
	subscriptions: Schema.Array(RpSubscription),
	policyRecordCursor: Schema.optionalKey(DecimalCounter),
	hold: Schema.Boolean,
});

export type RpHelloResult = typeof RpHelloResult.Type;

export const RpRunnerUpdateStream = Schema.Union([
	Schema.Literal("view"),
	Schema.String.pipe(Schema.check(Schema.isPattern(/^doc:[\s\S]+$/u))),
]);

export type RpRunnerUpdateStream = typeof RpRunnerUpdateStream.Type;

export const RpRunnerUpdateParams = stored({
	conversationId: NonNegInt,
	class: RpDeliveryClass,
	projectionId: Schema.optionalKey(NonEmptyText),
	stream: RpRunnerUpdateStream,
	cursor: RpCursor,
	body: Schema.Literals(["value", "ops"]),
});

export type RpRunnerUpdateParams = typeof RpRunnerUpdateParams.Type;

export const runnerContracts = {
	"runner.hello": { kind: "request", mutation: false, params: RpHello, result: RpHelloResult },
	"runner.unloading": {
		kind: "request",
		mutation: false,
		params: stored({
			wake: stored({ active: Schema.Boolean, at: Schema.optionalKey(NonNegInt) }),
			liveCommands: Schema.Array(
				stored({ cmdId: Schema.String, pid: IntAboveZero, ttlAt: NonNegInt }),
			),
			cleanClose: Schema.Boolean,
		}),
		result: stored({ ok: Schema.Literal(true) }),
	},
	"runner.unload": {
		kind: "request",
		mutation: true,
		params: stored({ requestId: UuidV7, reason: Schema.String }),
		result: Schema.Union([
			stored({ ok: Schema.Literal(true) }),
			stored({ busy: Schema.Literal(true) }),
		]),
	},
	"placement.check": {
		kind: "request",
		mutation: false,
		params: stored({}),
		result: stored({
			generation: NonNegInt,
			state: Schema.String,
			arbiter: Schema.optionalKey(
				stored({ epoch: NonNegInt, state: Schema.String, hostId: Schema.String }),
			),
		}),
	},
	"runner.wake": {
		kind: "notification",
		mutation: false,
		params: stored({
			wake: stored({ active: Schema.Boolean, at: Schema.optionalKey(NonNegInt) }),
			shortSleep: Schema.Boolean,
		}),
	},
	"runner.update": {
		kind: "notification",
		mutation: false,
		params: stored({
			conversationId: NonNegInt,
			class: Schema.String,
			projectionId: Schema.optionalKey(NonEmptyText),
			stream: Schema.Union([
				Schema.Literal("view"),
				Schema.String.pipe(Schema.check(Schema.isPattern(/^doc:[\s\S]+$/u))),
			]),
			cursor: stored({ epoch: NonNegInt, live: NonNegInt, head: NonNegInt }),
			body: Schema.Union([Schema.Literal("value"), Schema.Literal("ops")]),
		}),
	},
	"runner.heartbeat": {
		kind: "notification",
		mutation: false,
		params: stored({
			rssBytes: NonNegInt,
			childRssBytes: NonNegInt,
			eventLoopLagMs: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
			liveCommands: NonNegInt,
			store: stored({
				dbBytes: NonNegInt,
				walBytes: NonNegInt,
				blobBytes: NonNegInt,
				commitP95Ms: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
				busyRetries: NonNegInt,
			}),
			errors: stored({ hook: NonNegInt, storage: NonNegInt, rpc: NonNegInt }),
		}),
	},
	"runner.summary": {
		kind: "notification",
		mutation: false,
		params: stored({
			workerCompletion: Schema.optionalKey(
				stored({
					binding: stored({
						projectId: ProjectIdString,
						hostId: HostIdString,
						placementEpoch: IntAboveZero,
						bindingRevision: IntAboveZero,
					}),
					runStart: IntAboveZero,
				}),
			),
			workerQuestions: OptionalWorkerQuestions,
			workerMembership: Schema.optionalKey(
				Schema.NullOr(stored({ projectId: ProjectIdString, revision: IntAboveZero })),
			),
			writerEpoch: Schema.optionalKey(NonNegInt),
			placementEpoch: Schema.optionalKey(NonNegInt),
			placementState: Schema.optionalKey(Schema.String),
			activeConversationId: Schema.optionalKey(NonNegInt),
			activeRuns: OptionalActiveRuns,
			lastEntryId: Schema.optionalKey(NonNegInt),
			title: Schema.optionalKey(Schema.String),
			lifecycle: Schema.optionalKey(Schema.String),
			wake: Schema.optionalKey(
				stored({ active: Schema.Boolean, at: Schema.optionalKey(NonNegInt) }),
			),
			activityWake: Schema.optionalKey(
				Schema.NullOr(
					stored({
						active: Schema.Boolean,
						at: Schema.optionalKey(NonNegInt),
						shortSleep: Schema.Boolean,
					}),
				),
			),
			shortSleep: Schema.optionalKey(Schema.Boolean),
			run: Schema.optionalKey(RunState),
			waits: Schema.optionalKey(
				Schema.Array(
					stored({
						taskId: NonNegInt,
						signal: Schema.String,
						audience: Schema.String,
						reason: Schema.optionalKey(Schema.String),
						until: Schema.optionalKey(NonNegInt),
						interactionId: Schema.optionalKey(Schema.String),
						interactionKind: Schema.optionalKey(Schema.String),
					}),
				),
			),
			failure: Schema.optionalKey(
				Schema.NullOr(stored({ kind: Schema.String, message: Schema.String, at: NonNegInt })),
			),
			queued: Schema.optionalKey(NonNegInt),
			context: Schema.optionalKey(
				stored({
					conversationId: NonNegInt,
					tokens: NonNegInt,
					soft: NonNegInt,
					hard: NonNegInt,
					cachedShare: UnitInterval,
				}),
			),
			commands: Schema.optionalKey(RunnerCommands),
			pausedFor: Schema.optionalKey(Schema.NullOr(Schema.String)),
			restore: Schema.optionalKey(Schema.NullOr(stored({ at: NonNegInt, headEntryId: NonNegInt }))),
			titleSource: Schema.optionalKey(Schema.String),
			pin: Schema.optionalKey(Schema.NullOr(stored({ at: NonNegInt, orderKey: Schema.String }))),
			lastVisitedMs: Schema.optionalKey(Schema.NullOr(NonNegInt)),
			lastInputMs: Schema.optionalKey(Schema.NullOr(NonNegInt)),
			latestRun: Schema.optionalKey(LatestRun),
			attention: Schema.optionalKey(AttentionCounts),
			model: Schema.optionalKey(Schema.NullOr(ModelSelection)),
			inferenceProfileId: Schema.optionalKey(Schema.NullOr(Schema.String)),
			harness: OptionalHarnessSelection,
			usage: Schema.optionalKey(
				stored({ inputTokens: NonNegInt, cachedTokens: NonNegInt, outputTokens: NonNegInt }),
			),
		}),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;
