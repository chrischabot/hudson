import * as Schema from "effect/Schema";
import {
	Base64Url16,
	Base64Url32,
	CurrencyCode,
	Hex64,
	IsoUtcDateTime,
	NonEmptyText,
	NonNegInt,
} from "../fields.ts";
import {
	HostIdString,
	InferenceProfileIdString,
	InteractionIdString,
	ProjectIdString,
	StaffIdString,
	ThreadIdString,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	IntAboveZero,
	LatestRun,
	ModelSelection,
	Money,
	OptionalHarnessSelection,
	OptionalWorkerQuestions,
	TrimmedText,
	UnitInterval,
} from "../shapes.ts";
import { MembershipEntryEnvelopeSchema } from "../trust.ts";
import {
	blobPartCount,
	knownActivityKinds,
	knownContainerKinds,
	knownDepartureReasons,
} from "./primitives.ts";

export const AccountLogEntry = MembershipEntryEnvelopeSchema;

export const SandboxSpec = args({
	mode: Schema.optionalKey(Schema.Literals(["host", "tools"])),
	provider: Schema.String,
	image: Schema.optionalKey(
		Schema.Union([
			args({ kind: Schema.Literal("oci"), ref: Schema.String }),
			args({ kind: Schema.Literals(["template", "snapshot"]), id: Schema.String }),
		]),
	),
	cpu: Schema.optionalKey(Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)))),
	memoryMb: Schema.optionalKey(IntAboveZero),
	diskGb: Schema.optionalKey(Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)))),
	region: Schema.optionalKey(Schema.String),
	keptBy: Schema.optionalKey(Schema.Literals(["host", "self"])),
	inferenceCustody: Schema.optionalKey(Schema.Literals(["own_session", "lease", "relay"])),
	sessionStore: Schema.optionalKey(Schema.Literals(["disk", "memory"])),
});

export const ProjectTarget = args({ kind: Schema.Literal("project"), id: ProjectIdString });

export const ThreadActivity = Schema.Union([
	stored({ kind: Schema.Literal("idle") }),
	stored({
		kind: Schema.Literal("queued"),
		since: NonNegInt,
		position: Schema.optionalKey(IntAboveZero),
		reason: Schema.optionalKey(Schema.String),
	}),
	stored({
		kind: Schema.Literal("running"),
		since: NonNegInt,
		flags: stored({
			streaming: Schema.Boolean,
			tool: Schema.Boolean,
			compacting: Schema.Boolean,
			retrying: Schema.Boolean,
			needsUser: Schema.Boolean,
		}),
	}),
	stored({ kind: Schema.Literal("waiting_user"), since: NonNegInt, wait: Schema.String }),
	stored({
		kind: Schema.Literal("waiting_external"),
		since: NonNegInt,
		until: Schema.optionalKey(NonNegInt),
		reason: Schema.optionalKey(Schema.String),
	}),
	stored({ kind: Schema.Literal("sleeping"), until: NonNegInt }),
	stored({
		kind: Schema.Literal("suspended"),
		detail: Schema.optionalKey(Schema.String),
		since: NonNegInt,
		reason: Schema.String,
	}),
	stored({
		kind: Schema.Literal("failed"),
		at: NonNegInt,
		errorClass: Schema.optionalKey(Schema.String),
	}),
	stored({
		kind: Schema.String.pipe(
			Schema.check(Schema.makeFilter((value) => !knownActivityKinds.has(value))),
		),
	}),
]);

export const ProjectTotals = Schema.optionalKey(
	stored({
		committedSpend: Schema.optionalKey(
			Schema.Array(
				stored({
					hostId: HostIdString,
					window: Schema.Literals(["hour", "day", "month", "run", "total"]),
					from: IsoUtcDateTime,
					until: Schema.optionalKey(IsoUtcDateTime),
					currency: CurrencyCode,
					minor: NonNegInt,
					unpriced: NonNegInt,
					observedAt: NonNegInt,
					revision: IntAboveZero,
					threadId: Schema.optionalKey(ThreadIdString),
					runId: Schema.optionalKey(TrimmedText),
				}),
			),
		),
		projectId: ProjectIdString,
		credits: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
		tokens: NonNegInt,
		money: Schema.optionalKey(Money),
		asOf: NonNegInt,
	}),
);

export const OptionalRelay = Schema.optionalKey(
	args({
		v: Schema.Literal(1),
		id: Base64Url16,
		key: Base64Url32,
		manifest: args({
			bytes: Schema.Int.pipe(
				Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(8589934592)),
			),
			partHashes: Schema.Array(Hex64).pipe(Schema.check(Schema.isMaxLength(512))),
		}).pipe(
			Schema.check(
				Schema.makeFilter(
					(manifest) => manifest.partHashes.length === blobPartCount(manifest.bytes),
				),
			),
		),
	}),
);

export const TrimmedTitle = Schema.String.pipe(
	Schema.check(
		Schema.makeFilter((value) => {
			const trimmed = value.trim();
			return trimmed.length >= 1 && trimmed.length <= 120;
		}),
	),
);

export const TrimmedLabel = Schema.String.pipe(
	Schema.check(
		Schema.makeFilter((value) => {
			const trimmed = value.trim();
			return trimmed.length >= 1 && trimmed.length <= 200;
		}),
	),
);

export const ThreadSummaryRecord = stored({
	departure: Schema.optionalKey(
		Schema.Union([
			stored({
				reason: Schema.Literal("archived"),
				deviceName: Schema.String.pipe(
					Schema.check(Schema.makeFilter((name) => name.trim().length > 0)),
				),
			}),
			stored({
				reason: Schema.Literal("deleted"),
				deviceName: Schema.String.pipe(
					Schema.check(Schema.makeFilter((name) => name.trim().length > 0)),
				),
			}),
			stored({
				reason: Schema.String.pipe(
					Schema.check(Schema.makeFilter((value) => !knownDepartureReasons.has(value))),
				),
				deviceName: Schema.String.pipe(
					Schema.check(Schema.makeFilter((name) => name.trim().length > 0)),
				),
			}),
		]),
	),
	threadId: ThreadIdString,
	hostId: HostIdString,
	rev: NonNegInt,
	title: Schema.String,
	titleSource: Schema.String,
	kind: Schema.String,
	workKind: Schema.String,
	access: stored({
		level: Schema.String,
		additions: Schema.Array(Schema.String),
		absent: Schema.optionalKey(Schema.Array(Schema.String)),
	}),
	lifecycle: Schema.String,
	placement: stored({
		state: Schema.String,
		arbiter: Schema.String,
		epoch: NonNegInt,
		toHostId: Schema.optionalKey(HostIdString),
	}),
	residency: Schema.String,
	runnerVersion: Schema.optionalKey(Schema.NullOr(NonEmptyText)),
	activity: ThreadActivity,
	attention: stored({
		note: Schema.optionalKey(Schema.String),
		approvals: NonNegInt,
		questions: NonNegInt,
		planReviews: NonNegInt,
		secrets: NonNegInt,
		decisions: NonNegInt,
		oldestPendingAt: Schema.NullOr(NonNegInt),
		nextInteractionId: Schema.NullOr(InteractionIdString),
	}),
	container: Schema.Union([
		stored({ kind: Schema.Literal("ordinary") }),
		stored({ kind: Schema.Literal("chief"), errand: Schema.Boolean }),
		stored({
			kind: Schema.Literal("project"),
			projectId: ProjectIdString,
			member: Schema.String,
			membershipRevision: Schema.optionalKey(IntAboveZero),
			workerQuestions: OptionalWorkerQuestions,
			staffId: Schema.optionalKey(StaffIdString),
			roleTitle: Schema.optionalKey(Schema.String),
		}),
		stored({
			kind: Schema.String.pipe(
				Schema.check(Schema.makeFilter((value) => !knownContainerKinds.has(value))),
			),
		}),
	]),
	custodianHostId: Schema.optionalKey(HostIdString),
	parentThreadId: Schema.optionalKey(ThreadIdString),
	forkedFrom: Schema.optionalKey(stored({ threadId: ThreadIdString, entryId: NonNegInt })),
	workspace: Schema.optionalKey(stored({ label: Schema.String, path: Schema.String })),
	model: Schema.optionalKey(ModelSelection),
	inferenceProfileId: Schema.optionalKey(InferenceProfileIdString),
	harness: OptionalHarnessSelection,
	createdAt: NonNegInt,
	lastInputAt: Schema.NullOr(NonNegInt),
	lastActivityAt: NonNegInt,
	latestRun: LatestRun,
	lastVisitedAt: NonNegInt,
	queued: NonNegInt,
	activeConversation: Schema.String,
	head: Schema.NullOr(NonNegInt),
	restore: Schema.optionalKey(stored({ at: NonNegInt, headEntryId: NonNegInt })),
	pinnedAt: Schema.NullOr(NonNegInt),
	pinOrderKey: Schema.NullOr(Schema.String),
	snoozedUntil: Schema.NullOr(NonNegInt),
	settledAt: Schema.NullOr(NonNegInt),
	usage: Schema.optionalKey(
		stored({
			inputTokens: NonNegInt,
			cachedTokens: NonNegInt,
			contextTokens: Schema.optionalKey(Schema.NullOr(NonNegInt)),
			cachedShare: Schema.optionalKey(Schema.NullOr(UnitInterval)),
			estimatedCreditsToday: Schema.optionalKey(
				Schema.NullOr(Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
			),
			budget: Schema.optionalKey(
				stored({
					remaining: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
					unit: Schema.Literals(["credits", "tokens"]),
				}),
			),
			lastCacheMiss: Schema.optionalKey(Schema.NullOr(Schema.String)),
			contextWindow: Schema.optionalKey(Schema.NullOr(NonNegInt)),
			outputTokens: NonNegInt,
		}),
	),
});
