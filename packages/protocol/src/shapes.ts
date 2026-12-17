import * as Schema from "effect/Schema";
import {
	Base64Url32,
	ClockTime,
	CurrencyCode,
	GitObjectId,
	Hex64,
	HttpsUrl,
	HttpUrl,
	IsoDateTime,
	isValidIanaTimeZone,
	knownAnswerFailureReasons,
	knownOperationStatuses,
	NonEmptyText,
	NonNegInt,
} from "./fields.ts";
import {
	DecisionIdString,
	EventSourceIdString,
	HostIdString,
	InteractionIdString,
	ProjectIdString,
	RoleInstanceIdString,
	StaffIdString,
	ThreadIdString,
} from "./ids.ts";
import { args, stored } from "./schema.ts";

export const TrimmedText = Schema.String.pipe(
	Schema.check(
		Schema.makeFilter((value) => {
			const trimmed = value.trim();
			return trimmed.length >= 1;
		}),
	),
);

export const TrimmedName = Schema.String.pipe(
	Schema.check(
		Schema.makeFilter((value) => {
			const trimmed = value.trim();
			return trimmed.length >= 1 && trimmed.length <= 160;
		}),
	),
);

export const IntAboveZero = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

export const Money = stored({ minor: NonNegInt, currency: CurrencyCode });

export const UnitInterval = Schema.Finite.pipe(
	Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
);

export const ChannelPlatform = Schema.Literals([
	"telegram",
	"slack",
	"discord",
	"whatsapp",
	"imessage",
	"github",
]);

export const WorkKind = Schema.Literals([
	"personal",
	"coding",
	"research",
	"communications",
	"finance",
	"general",
]);

export const AnswerOutcome = Schema.Union([
	stored({
		ok: Schema.Literal(true),
		duplicate: Schema.optionalKey(Schema.Literal(true)),
		status: Schema.String,
		revision: NonNegInt,
	}),
	stored({
		ok: Schema.Literal(false),
		reason: Schema.Literal("already_resolved"),
		status: Schema.String,
		resolvedBy: Schema.String,
		resolvedVia: Schema.String,
		resolvedAt: NonNegInt,
		summary: Schema.String,
	}),
	stored({
		ok: Schema.Literal(false),
		reason: Schema.Literal("stale"),
		current: stored({
			id: InteractionIdString,
			threadId: ThreadIdString,
			kind: Schema.String,
			status: Schema.String,
			revision: NonNegInt,
			audience: Schema.String,
			canAnswer: Schema.Boolean,
			wait: Schema.Boolean,
			urgency: Schema.String,
			toolCallId: Schema.optionalKey(Schema.String),
			createdAt: NonNegInt,
			expiresAt: Schema.optionalKey(NonNegInt),
			title: Schema.String,
			context: Schema.optionalKey(Schema.String),
			askedBy: Schema.optionalKey(
				stored({
					name: Schema.String,
					role: Schema.optionalKey(Schema.String),
					threadId: Schema.optionalKey(ThreadIdString),
					project: Schema.optionalKey(stored({ id: ProjectIdString, name: Schema.String })),
				}),
			),
			payloadDigest: Schema.String,
			callDigest: Schema.optionalKey(Hex64),
			form: Schema.optionalKey(
				Schema.Array(
					stored({
						key: Schema.String,
						title: Schema.String,
						description: Schema.String,
						type: Schema.String,
						options: Schema.optionalKey(
							Schema.Array(
								stored({
									value: Schema.String,
									label: Schema.String,
									description: Schema.optionalKey(Schema.String),
									recommended: Schema.optionalKey(Schema.Boolean),
									preview: Schema.optionalKey(
										stored({
											type: Schema.String,
											language: Schema.optionalKey(Schema.String),
											content: Schema.String,
										}),
									),
								}),
							),
						),
						custom: Schema.Boolean,
						secret: Schema.optionalKey(Schema.Boolean),
						required: Schema.Boolean,
						placeholder: Schema.optionalKey(Schema.String),
						default: Schema.optionalKey(Schema.Unknown),
					}),
				),
			),
			defaultValue: Schema.optionalKey(Schema.Unknown),
			deadlineText: Schema.optionalKey(Schema.String),
			plan: Schema.optionalKey(
				stored({
					revision: NonNegInt,
					title: Schema.String,
					summary: Schema.String,
					stepCount: NonNegInt,
					assumptions: Schema.Array(Schema.String),
				}),
			),
			elicitation: Schema.optionalKey(
				stored({
					server: Schema.String,
					mode: Schema.String,
					message: Schema.String,
					url: Schema.optionalKey(Schema.String),
				}),
			),
			decision: Schema.optionalKey(
				stored({
					category: Schema.String,
					default: Schema.optionalKey(
						stored({ optionId: Schema.String, text: Schema.String, at: NonNegInt }),
					),
					limit: Schema.optionalKey(
						stored({ name: Schema.String, value: Schema.String, stopped: Schema.String }),
					),
					stalled: Schema.optionalKey(Schema.Boolean),
					waiting: Schema.optionalKey(Schema.String),
				}),
			),
			confirm: Schema.optionalKey(
				stored({
					why: Schema.String,
					reason: Schema.String,
					title: Schema.String,
					fields: Schema.Array(stored({ label: Schema.String, value: Schema.String })),
					text: Schema.optionalKey(Schema.String),
					purchase: Schema.optionalKey(
						stored({
							merchant: Schema.String,
							items: Schema.Array(
								stored({
									title: Schema.String,
									quantity: Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0))),
									unit: Schema.String,
								}),
							),
							totals: Schema.Array(stored({ label: Schema.String, value: Schema.String })),
							total: Schema.String,
							shipTo: Schema.optionalKey(Schema.String),
							delivery: Schema.optionalKey(Schema.String),
							cancellation: Schema.optionalKey(Schema.String),
							defaultsUsed: Schema.Array(Schema.String),
							modelRead: Schema.Array(Schema.String),
							previous: Schema.optionalKey(stored({ total: Schema.String })),
							screenshot: Schema.optionalKey(stored({ hash: Hex64, mediaType: Schema.String })),
						}),
					),
					rule: Schema.optionalKey(stored({ id: Schema.String, name: Schema.String })),
					allowAlways: Schema.optionalKey(stored({ label: Schema.String })),
				}),
			),
		}),
	}),
	stored({
		ok: Schema.Literal(false),
		reason: Schema.Literal("invalid"),
		errors: Schema.Record(Schema.String, Schema.String),
	}),
	stored({ ok: Schema.Literal(false), reason: Schema.Literals(["forbidden", "not_found"]) }),
	stored({
		ok: Schema.Literal(false),
		reason: Schema.String.pipe(
			Schema.check(Schema.makeFilter((reason) => !knownAnswerFailureReasons.has(reason))),
		),
	}),
]);

export const HarnessAvailability = stored({
	harness: Schema.String,
	status: Schema.String,
	installed: Schema.Boolean,
	enabled: Schema.Boolean,
	version: Schema.NullOr(NonEmptyText),
	binarySource: Schema.String,
	autonomy: Schema.String,
	authMode: Schema.String,
	requiresInferenceProfile: Schema.Boolean,
	auth: stored({
		status: Schema.String,
		canAuthenticate: Schema.Boolean,
		accountLabel: Schema.optionalKey(NonEmptyText),
		supportedMethods: Schema.optionalKey(Schema.Array(Schema.String)),
		terminalHint: Schema.optionalKey(NonEmptyText),
		detail: Schema.optionalKey(Schema.String),
	}),
	profiles: Schema.optionalKey(
		Schema.Array(
			stored({
				profileId: NonEmptyText,
				label: NonEmptyText,
				authMode: Schema.String,
				status: Schema.String,
				accountLabel: Schema.optionalKey(NonEmptyText),
			}),
		),
	),
	models: Schema.Array(
		stored({
			slug: NonEmptyText,
			displayName: NonEmptyText,
			description: Schema.optionalKey(Schema.String),
			efforts: Schema.optionalKey(Schema.Array(NonEmptyText)),
			defaultEffort: Schema.optionalKey(NonEmptyText),
			agentEligible: Schema.optionalKey(Schema.Boolean),
			contextWindow: Schema.optionalKey(IntAboveZero),
		}),
	),
	defaultModel: Schema.NullOr(NonEmptyText),
	modes: Schema.optionalKey(
		Schema.Array(
			stored({
				id: NonEmptyText,
				label: NonEmptyText,
				description: Schema.optionalKey(Schema.String),
			}),
		),
	),
	defaultMode: Schema.optionalKey(Schema.NullOr(NonEmptyText)),
	sandboxSupport: stored({ workspace: Schema.String, sealed: Schema.String }),
	probedAt: NonNegInt,
	error: Schema.optionalKey(Schema.String),
});

export const OptionalDelayMs = Schema.optionalKey(
	Schema.Int.pipe(
		Schema.check(Schema.isGreaterThanOrEqualTo(300), Schema.isLessThanOrEqualTo(8000)),
	),
);

export const EventPolicySettings = args({
	timezone: Schema.optionalKey(
		Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.makeFilter(isValidIanaTimeZone))),
	),
	baseIntervalMs: Schema.optionalKey(
		Schema.Int.pipe(
			Schema.check(Schema.isGreaterThanOrEqualTo(30000), Schema.isLessThanOrEqualTo(86400000)),
		),
	),
	coalesceWindowMs: Schema.optionalKey(NonNegInt),
	expediteMs: Schema.optionalKey(NonNegInt),
	repeatIntervalMs: Schema.optionalKey(NonNegInt),
	maxIntervalMs: Schema.optionalKey(NonNegInt),
	offHoursMaxIntervalMs: Schema.optionalKey(NonNegInt),
	fullBatchItems: Schema.optionalKey(IntAboveZero),
	digestMaxWaitMs: Schema.optionalKey(NonNegInt),
	maxDeliveries: Schema.optionalKey(IntAboveZero),
	adaptive: Schema.optionalKey(
		args({
			backoffFactor: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
			idleBatchesBeforeBackoff: IntAboveZero,
		}),
	),
	quietHours: Schema.optionalKey(Schema.NullOr(args({ start: ClockTime, end: ClockTime }))),
	activeHours: Schema.optionalKey(Schema.NullOr(args({ start: ClockTime, end: ClockTime }))),
	digestBudgetTokens: Schema.optionalKey(
		args({ routine: OptionalDelayMs, immediate: OptionalDelayMs }),
	),
});

export const WorkspacePolicy = stored({
	isolation: Schema.optionalKey(
		Schema.NullOr(Schema.Literals(["shared", "worktree", "clone", "sandbox"])),
	),
	branchPolicy: Schema.optionalKey(
		Schema.NullOr(Schema.Literals(["detached", "thread-branch", "named"])),
	),
	branchPrefix: Schema.optionalKey(Schema.NullOr(NonEmptyText)),
	baseRef: Schema.optionalKey(
		Schema.NullOr(
			Schema.Union([
				Schema.Literals(["fresh-default", "local-head"]),
				stored({ ref: NonEmptyText }),
			]),
		),
	),
	publish: Schema.optionalKey(Schema.NullOr(Schema.Literals(["direct", "branch", "pull_request"]))),
	draftPullRequests: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
	mergeMethod: Schema.optionalKey(Schema.NullOr(Schema.Literals(["squash", "merge", "rebase"]))),
	allowForcePush: Schema.optionalKey(Schema.NullOr(Schema.Literals(["never", "own-branch"]))),
	pushToDefaultBranch: Schema.optionalKey(
		Schema.NullOr(Schema.Literals(["never", "ask", "allow"])),
	),
	submodules: Schema.optionalKey(
		Schema.NullOr(Schema.Literals(["recursive", "top-level", "none"])),
	),
	sparsePatternsPath: Schema.optionalKey(Schema.NullOr(NonEmptyText)),
	watchAfterPublish: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
	autoMerge: Schema.optionalKey(Schema.NullOr(Schema.Literals(["off", "when-ready"]))),
});

export const InteractionResolution = Schema.Union([
	args({
		kind: Schema.Literals(["question", "decision"]),
		outcome: Schema.Literals(["answered", "partial"]),
		answers: Schema.Record(
			Schema.String,
			args({
				selected: Schema.optionalKey(Schema.Array(Schema.String)),
				text: Schema.optionalKey(Schema.String),
				note: Schema.optionalKey(Schema.String),
				skipped: Schema.optionalKey(Schema.Literal(true)),
			}),
		),
		remember: Schema.optionalKey(Schema.Literals(["project", "account"])),
	}),
	args({
		kind: Schema.Literals(["question", "decision"]),
		outcome: Schema.Literal("responded"),
		text: Schema.String,
	}),
	args({
		kind: Schema.Literals(["question", "decision", "plan_review"]),
		outcome: Schema.Literal("declined"),
	}),
	args({
		kind: Schema.Literal("approval"),
		decision: Schema.Literals(["allow_once", "deny", "allow_always"]),
		note: Schema.optionalKey(Schema.String),
	}),
	args({
		kind: Schema.Literal("plan_review"),
		outcome: Schema.Literals(["approve", "request_changes", "reject"]),
		feedback: Schema.optionalKey(Schema.String),
		planRevision: NonNegInt,
	}),
	args({
		kind: Schema.Literal("elicitation"),
		action: Schema.Literals(["accept", "decline", "cancel"]),
		content: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
	}),
]);

export const resolutionApproves = (resolution: unknown): boolean =>
	Schema.is(InteractionResolution)(resolution) &&
	resolution.kind === "approval" &&
	resolution.decision !== "deny";

export const OptionalMemorySources = Schema.optionalKey(
	Schema.Array(
		Schema.NullOr(
			stored({
				writerOrigin: Schema.optionalKey(
					stored({
						class: NonEmptyText,
						sourceEntryId: NonEmptyText,
						scope: NonEmptyText,
						principal: Schema.optionalKey(NonEmptyText),
						channel: Schema.optionalKey(NonEmptyText),
						verified: Schema.Boolean,
					}),
				),
				ref: Schema.String,
				at: NonNegInt,
				origin: Schema.String,
				surface: Schema.String,
				verified: Schema.Boolean,
				relayed: Schema.Boolean,
				intent: Schema.String,
				classification: Schema.optionalKey(
					Schema.Literals([
						"status",
						"plan",
						"repository_fact",
						"raw_payload",
						"procedure",
						"owner_rule",
						"setting",
						"character_inference",
						"generalised_one_off",
					]),
				),
				matchesQuote: Schema.Boolean,
				matchesText: Schema.Boolean,
			}),
		),
	),
);

export const OptionalHarnessSelection = Schema.optionalKey(
	Schema.NullOr(
		stored({
			harness: Schema.String,
			harnessProfileId: Schema.optionalKey(NonEmptyText),
			model: Schema.optionalKey(NonEmptyText),
			mode: Schema.optionalKey(NonEmptyText),
			effort: Schema.optionalKey(NonEmptyText),
			authMode: Schema.optionalKey(Schema.String),
			autonomy: Schema.optionalKey(Schema.String),
			pendingReviews: Schema.optionalKey(NonNegInt),
			lastError: Schema.optionalKey(
				Schema.NullOr(
					stored({
						code: Schema.String,
						recoverable: Schema.Boolean,
						ctaKind: Schema.String,
						message: NonEmptyText,
						at: NonNegInt,
					}),
				),
			),
		}),
	),
);

export const OperationReceipt = Schema.Union([
	Schema.Union([
		stored({ status: Schema.Literal("applied"), seq: IntAboveZero, result: Schema.Json }),
		stored({
			status: Schema.Literal("refused"),
			code: NonEmptyText,
			detail: NonEmptyText,
			next: NonEmptyText,
			schema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
		}),
		stored({
			status: Schema.Literal("needs_owner"),
			decisionId: DecisionIdString,
			limit: Schema.String,
		}),
	]),
	stored({
		status: Schema.String.pipe(
			Schema.check(Schema.makeFilter((raw) => !knownOperationStatuses.has(raw))),
		),
	}),
]);

export const StaffBinding = stored({
	projectId: ProjectIdString,
	threadId: ThreadIdString,
	homeHostId: HostIdString,
	homeEpoch: NonNegInt,
	seat: Schema.Union([Schema.Literals(["chief", "manager"]), StaffIdString]),
	roleInstanceId: Schema.NullOr(RoleInstanceIdString),
	roleRev: NonNegInt,
	generation: NonNegInt,
	grantToken: Schema.String,
	grantIssuedAt: Schema.optionalKey(NonNegInt),
	grantReceipt: Schema.optionalKey(Schema.String),
});

export const OptionalAccessGrant = Schema.optionalKey(
	args({
		roots: Schema.optionalKey(
			Schema.Array(args({ path: Schema.String, access: Schema.Literals(["read", "write"]) })),
		),
		domains: Schema.optionalKey(Schema.Array(Schema.String)),
		desktop: Schema.optionalKey(
			Schema.Array(Schema.Literals(["browser_signed_in", "computer", "personal_stores"])),
		),
	}),
);

export const RuleScope = Schema.Union([
	stored({ kind: Schema.Literal("account") }),
	stored({ kind: Schema.Literal("project"), project: ProjectIdString }),
	stored({ kind: Schema.Literal("role"), project: ProjectIdString, role: Schema.String }),
	stored({ kind: Schema.Literal("thread"), thread: ThreadIdString }),
]);

export const OptionalLimit200 = Schema.optionalKey(
	Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200))),
);

export const ConversationPageParams = Schema.Union([
	args({
		thread: ThreadIdString,
		conversation: Schema.String,
		limit: OptionalLimit200,
		bodies: Schema.optionalKey(Schema.Literals(["preview", "full"])),
		previewChars: Schema.optionalKey(NonNegInt),
		before: Schema.optionalKey(NonNegInt),
	}),
	args({
		thread: ThreadIdString,
		conversation: Schema.String,
		limit: OptionalLimit200,
		bodies: Schema.optionalKey(Schema.Literals(["preview", "full"])),
		previewChars: Schema.optionalKey(NonNegInt),
		after: NonNegInt,
	}),
]);

export const RewindPreview = stored({
	omitted: Schema.optionalKey(NonNegInt),
	text: Schema.String,
	attachments: Schema.Array(
		stored({
			sha256: Hex64,
			bytes: NonNegInt,
			mediaType: Schema.String,
			name: Schema.optionalKey(Schema.String),
			width: Schema.optionalKey(NonNegInt),
			height: Schema.optionalKey(NonNegInt),
		}),
	),
	entriesLeft: NonNegInt,
	checkpoint: Schema.NullOr(Schema.String),
	files: Schema.Array(Schema.String),
	effects: Schema.Array(
		stored({
			tool: Schema.String,
			class: Schema.String,
			summary: Schema.String,
			requestId: Schema.optionalKey(Schema.String),
		}),
	).pipe(Schema.check(Schema.isMaxLength(20))),
});

export const EventScheduleRows = stored({
	rows: Schema.Array(
		stored({
			id: NonEmptyText,
			name: Schema.String,
			creator: Schema.String,
			state: Schema.String,
			schedule: Schema.Union([
				stored({ in: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))) }),
				stored({ at: NonEmptyText }),
				stored({ every: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))) }),
				stored({ cron: NonEmptyText }),
				stored({ rrule: NonEmptyText }),
			]),
			timezone: Schema.String,
			nextAt: Schema.optionalKey(NonNegInt),
		}),
	).pipe(Schema.check(Schema.isMaxLength(50))),
	next: Schema.optionalKey(Schema.String),
});

export const AppCallRequest = Schema.Union([
	args({
		threadId: ThreadIdString,
		appInstanceId: NonEmptyText,
		params: Schema.Json,
		method: Schema.Literal("tools/call"),
		callId: NonEmptyText,
	}),
	args({
		threadId: ThreadIdString,
		appInstanceId: NonEmptyText,
		params: Schema.Json,
		method: Schema.Literals([
			"resources/read",
			"resources/list",
			"resources/templates/list",
			"prompts/list",
			"ui/message",
			"ui/update-model-context",
		]),
		callId: Schema.optionalKey(NonEmptyText),
	}),
]);

export const ToolContent = Schema.Union([
	stored({ type: Schema.Literal("text"), text: Schema.String }),
	stored({ type: Schema.Literal("image"), blob: Schema.String, mediaType: Schema.String }),
	stored({
		type: Schema.Literal("resource_link"),
		uri: Schema.String,
		title: Schema.optionalKey(Schema.String),
	}),
]);

export const McpPromptMessages = stored({
	messages: Schema.Array(
		stored({
			role: Schema.Union([Schema.Literal("user"), Schema.Literal("assistant")]),
			content: Schema.Array(ToolContent),
		}),
	),
});

export const InferenceProxyUrl = HttpUrl.pipe(
	Schema.check(
		Schema.isMaxLength(2048),
		Schema.makeFilter((value) => {
			const url = URL.parse(value);
			return (
				url !== null &&
				!url.username &&
				!url.password &&
				url.pathname === "/" &&
				!url.search &&
				!url.hash
			);
		}),
	),
);

export const RuleExceptions = Schema.optionalKey(
	Schema.Array(
		stored({
			tools: Schema.optionalKey(Schema.Array(Schema.String)),
			destinations: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
	),
);

export const CommerceToolKinds = Schema.Record(
	Schema.String,
	Schema.Literals([
		"stripe_http",
		"stripe_refund",
		"stripe_charge",
		"stripe_payment_intent",
		"shopify_graphql",
		"execute",
	]),
);

export const OptionalLimit100 = Schema.optionalKey(
	Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
);

export const OptionalLimit50 = Schema.optionalKey(
	Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50))),
);

export const OptionalAccess = Schema.optionalKey(
	args({
		level: Schema.Literals(["sealed", "workspace", "desktop", "full"]),
		add: OptionalAccessGrant,
	}),
);

export const PortNumber = Schema.Int.pipe(
	Schema.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65535)),
);

export const OptionalNonNegNum = Schema.optionalKey(
	Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
);

export const ThreadParams = args({ threadId: ThreadIdString });

export const ThreadInferenceParams = args({
	threadId: ThreadIdString,
	model: Schema.optionalKey(Schema.String),
	modelClass: Schema.optionalKey(Schema.Literals(["deep", "standard", "utility"])),
	effort: Schema.optionalKey(Schema.String),
	instructions: Schema.optionalKey(Schema.String),
	tools: Schema.optionalKey(
		args({
			add: Schema.optionalKey(Schema.Array(Schema.String)),
			remove: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
	),
	planMode: Schema.optionalKey(Schema.Boolean),
	codemode: Schema.optionalKey(args({ enabled: Schema.Boolean })),
	harness: Schema.optionalKey(Schema.Literals(["native", "antigravity", "claude", "codex"])),
	harnessProfileId: Schema.optionalKey(NonEmptyText),
	mode: Schema.optionalKey(NonEmptyText),
	options: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

export const ProbeState = stored({
	state: Schema.String,
	code: Schema.optionalKey(NonEmptyText),
	since: Schema.optionalKey(NonNegInt),
	lastProbeAt: Schema.optionalKey(NonNegInt),
	nextProbeAt: Schema.optionalKey(NonNegInt),
	primary: Schema.optionalKey(
		stored({
			usedPercent: Schema.optionalKey(Schema.Finite),
			windowMinutes: Schema.optionalKey(NonNegInt),
			resetsAt: Schema.optionalKey(NonNegInt),
		}),
	),
	secondary: Schema.optionalKey(
		stored({
			usedPercent: Schema.optionalKey(Schema.Finite),
			windowMinutes: Schema.optionalKey(NonNegInt),
			resetsAt: Schema.optionalKey(NonNegInt),
		}),
	),
});

export const OptionalEventFilter = Schema.optionalKey(
	args({
		source: Schema.optionalKey(EventSourceIdString),
		provider: Schema.optionalKey(Schema.String),
		type: Schema.optionalKey(Schema.String),
		entity: Schema.optionalKey(Schema.String),
		severity_min: Schema.optionalKey(Schema.Literals([1, 2, 3, 4, 5])),
		state: Schema.optionalKey(
			Schema.Literals(["open", "snoozed", "assigned", "resolved", "muted"]),
		),
		since: Schema.optionalKey(NonNegInt),
		until: Schema.optionalKey(NonNegInt),
		query: Schema.optionalKey(Schema.String),
	}),
);

export const DirectoryProfile = stored({
	profileUrl: HttpsUrl,
	directoryUrl: HttpsUrl,
	keyId: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u))),
	tags: Schema.optionalKey(
		Schema.Record(
			HttpsUrl.pipe(Schema.check(Schema.makeFilter((value) => URL.parse(value)?.origin === value))),
			Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-zA-Z0-9_.-]{1,64}$/u))),
		),
	),
});

export const WorkspaceDiffResult = stored({
	files: Schema.Array(
		stored({
			path: NonEmptyText,
			previousPath: Schema.optionalKey(NonEmptyText),
			status: Schema.String,
		}),
	),
	patch: stored({ hash: Hex64, size: NonNegInt, mime: NonEmptyText }),
	review: Schema.optionalKey(
		stored({ bindingId: NonEmptyText, baseSha: GitObjectId, headSha: GitObjectId }),
	),
});

export const PersonalCollection = Schema.Union([
	args({ kind: Schema.Literal("mail"), folder: Schema.optionalKey(NonEmptyText) }),
	args({ kind: Schema.Literal("calendar"), start: IsoDateTime, end: IsoDateTime }),
	args({ kind: Schema.Literal("contacts"), folder: Schema.optionalKey(NonEmptyText) }),
]);

export const OptionalReferences = Schema.optionalKey(
	Schema.Array(
		args({
			kind: Schema.Literals(["file", "folder", "thread", "agent", "project", "skill"]),
			range: Schema.Tuple([NonNegInt, NonNegInt]).pipe(
				Schema.check(Schema.makeFilter(([start, end]) => end > start)),
			),
			target: NonEmptyText,
		}),
	),
);

export const CheckpointResult = Schema.Union([
	stored({
		commit: NonEmptyText,
		tree: NonEmptyText,
		seq: NonNegInt,
		takenAt: NonNegInt,
		base: Schema.String,
		skipped: Schema.Array(stored({ path: Schema.String, bytes: NonNegInt, reason: Schema.String })),
	}),
	stored({ unavailable: Schema.String }),
]);

export const ModelSelection = stored({
	modelClass: Schema.String,
	pinnedBy: Schema.optionalKey(Schema.String),
	prefixEpoch: Schema.optionalKey(NonNegInt),
	id: Schema.String,
	effort: Schema.optionalKey(Schema.String),
});

export const ViewRowsPage = stored({
	view: NonEmptyText,
	asOf: NonNegInt,
	seq: NonNegInt,
	rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
	nextCursor: Schema.optionalKey(NonEmptyText),
});

export const LatestRun = Schema.NullOr(
	stored({
		requestedAt: NonNegInt,
		startedAt: Schema.NullOr(NonNegInt),
		completedAt: Schema.NullOr(NonNegInt),
		outcome: Schema.NullOr(Schema.String),
	}),
);

export const MailServer = stored({
	host: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(253))),
	port: PortNumber,
	security: Schema.Literals(["tls", "starttls"]),
});

export const OptionalCardHint = Schema.optionalKey(
	stored({
		brand: Schema.optionalKey(Schema.String),
		last4: Schema.optionalKey(Schema.String),
		exp: Schema.optionalKey(Schema.String),
	}),
);

export const P256PublicJwk = stored({
	kty: Schema.Literal("EC"),
	crv: Schema.Literal("P-256"),
	x: Base64Url32,
	y: Base64Url32,
	d: Schema.optionalKey(Schema.Never),
});

export const OptionalWindow200 = Schema.optionalKey(
	Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(200))),
);

export const OptionalBodyView = Schema.optionalKey(
	stored({ bodies: Schema.Literals(["preview", "full"]), previewChars: NonNegInt }),
);

export const OptionalWorkerQuestions = Schema.optionalKey(
	Schema.Array(stored({ id: InteractionIdString, createdAt: NonNegInt })),
);
