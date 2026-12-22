import * as Schema from "effect/Schema";
import { CurrencyCode, NameSlug, NonEmptyText, NonNegInt, SettingSlug } from "../fields.ts";
import {
	AccountIdString,
	HostIdString,
	ProjectIdString,
	RoleInstanceIdString,
	StaffIdString,
	ThreadIdString,
	ThreadRefString,
	UuidV7,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	IntAboveZero,
	OperationReceipt,
	OptionalWindow200,
	StaffBinding,
	TrimmedText,
	ViewRowsPage,
	WorkKind,
	WorkspacePolicy,
} from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

const HomeScopeId = Schema.String.pipe(
	Schema.check(Schema.isPattern(/^(?:proj_[0-7][0-9A-HJKMNP-TV-Z]{25}|acct_[a-z2-7]{26})$/u)),
);

const HostProjectRecord = stored({
	projectId: NonEmptyText,
	name: Schema.optionalKey(NonEmptyText),
	slug: Schema.optionalKey(NonEmptyText),
	status: Schema.optionalKey(Schema.String),
	createdAtMs: Schema.optionalKey(NonNegInt),
	updatedAtMs: NonNegInt,
});

const StaffEffectParams = args({
	effectId: NonEmptyText,
	homeEpoch: IntAboveZero,
	effect: stored({
		op: Schema.Literals([
			"staff.retiring",
			"segment_start",
			"staff.replace_checkpoint",
			"staff.retired",
			"staff.revoke",
			"thread.read_only",
			"thread.writable",
		]),
		projectId: ProjectIdString,
		staffId: StaffIdString,
		threadId: ThreadIdString,
		generation: IntAboveZero,
	}),
});

export const projectContracts = {
	"account.op": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			op: NonEmptyText,
			args: Schema.Record(Schema.String, Schema.Json),
			expected: Schema.optionalKey(
				Schema.Array(args({ table: NonEmptyText, id: NonEmptyText, version: NonNegInt })),
			),
		}),
		result: OperationReceipt,
	},
	"account.read": {
		mutation: false,
		replay: "safe",
		params: args({
			view: NonEmptyText,
			version: Schema.optionalKey(IntAboveZero),
			id: Schema.optionalKey(NonEmptyText),
			query: Schema.optionalKey(Schema.String),
			subject: Schema.optionalKey(NonEmptyText),
			period: Schema.optionalKey(NonEmptyText),
			cursor: Schema.optionalKey(NonEmptyText),
			limit: OptionalWindow200,
		}),
		result: ViewRowsPage,
	},
	"project.staff.lifecycle.apply": {
		mutation: true,
		replay: "idempotent_receipt",
		params: StaffEffectParams,
		result: stored({
			state: Schema.Literals(["done", "absent", "unknown", "failed"]),
			reason: Schema.optionalKey(Schema.String),
		}),
	},
	"project.staff.lifecycle.observe": {
		mutation: false,
		replay: "safe",
		params: StaffEffectParams,
		result: stored({
			state: Schema.Literals(["done", "absent", "unknown", "failed"]),
			reason: Schema.optionalKey(Schema.String),
		}),
	},
	"account.coverage.observe": {
		mutation: true,
		replay: "idempotent_receipt",
		params: stored({
			account: AccountIdString,
			host: HostIdString,
			kind: Schema.Literals(["mcp.silent", "connector.refresh_failed"]),
			name: NonEmptyText,
			available: Schema.Boolean,
			observedAt: NonNegInt,
		}),
		result: stored({ accepted: Schema.Literal(true) }),
	},
	"project.hire.catalogue": {
		mutation: false,
		replay: "safe",
		params: args({ hostId: HostIdString }),
		result: stored({
			hostId: HostIdString,
			namespaces: Schema.Array(NonEmptyText),
			tools: Schema.Array(NonEmptyText),
			skills: Schema.Array(NonEmptyText),
			connectors: Schema.Array(NonEmptyText),
			connected: Schema.Array(NonEmptyText),
			alwaysOn: Schema.optionalKey(Schema.Boolean),
		}),
	},
	"project.op": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			projectId: HomeScopeId,
			grantToken: Schema.optionalKey(NonEmptyText),
			op: NonEmptyText,
			args: Schema.Record(Schema.String, Schema.Json),
			expected: Schema.optionalKey(
				Schema.Array(args({ table: NonEmptyText, id: NonEmptyText, version: NonNegInt })),
			),
		}),
		result: OperationReceipt,
	},
	"project.read": {
		mutation: false,
		replay: "safe",
		params: args({
			projectId: HomeScopeId,
			view: Schema.Literals([
				"overview",
				"missions",
				"mission_team",
				"self",
				"staff",
				"staff_profile",
				"work",
				"work_item",
				"decisions",
				"board",
				"reports",
				"report",
				"usage",
				"metrics",
				"memory",
				"events",
				"ops",
				"tool_failures",
			]),
			version: Schema.optionalKey(IntAboveZero),
			id: Schema.optionalKey(NonEmptyText),
			query: Schema.optionalKey(Schema.String),
			subject: Schema.optionalKey(NonEmptyText),
			period: Schema.optionalKey(NonEmptyText),
			cursor: Schema.optionalKey(NonEmptyText),
			limit: OptionalWindow200,
		}),
		result: ViewRowsPage,
	},
	"project.staff.activity": {
		mutation: false,
		replay: "safe",
		params: args({
			homeEpoch: Schema.optionalKey(IntAboveZero),
			includeActivity: Schema.optionalKey(Schema.Boolean),
			projectId: ProjectIdString,
			threadId: ThreadIdString,
			staffId: StaffIdString,
			generation: IntAboveZero,
			nonce: UuidV7,
		}),
		result: stored({
			activity: Schema.optionalKey(Schema.String),
			nonce: UuidV7,
			observedAt: NonNegInt,
		}),
	},
	"project.staff.grant.renew": {
		mutation: false,
		replay: "safe",
		params: args({
			projectId: ProjectIdString,
			threadId: ThreadIdString,
			seat: StaffIdString,
			homeEpoch: IntAboveZero,
			generation: IntAboveZero,
		}),
		result: stored({ binding: StaffBinding }),
	},
	"project.staff.create": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			repository: Schema.optionalKey(
				stored({
					projectSlug: Schema.String.pipe(
						Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/u)),
					),
					repositoryId: NonEmptyText,
					policy: Schema.optionalKey(WorkspacePolicy),
				}),
			),
			repositoryBindings: Schema.optionalKey(
				Schema.Array(
					stored({
						projectSlug: Schema.String.pipe(
							Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/u)),
						),
						repositoryId: NonEmptyText,
						policy: Schema.optionalKey(WorkspacePolicy),
					}),
				),
			),
			hostId: HostIdString,
			binding: stored({
				projectId: ProjectIdString,
				staffId: StaffIdString,
				threadId: ThreadIdString,
				roleInstanceId: RoleInstanceIdString,
				roleRev: IntAboveZero,
				generation: IntAboveZero,
				roleDigest: NonEmptyText,
				homeHostId: HostIdString,
				homeEpoch: IntAboveZero,
			}),
			role: args({
				codemode: Schema.optionalKey(args({ enabled: Schema.Boolean })),
				workKind: Schema.optionalKey(WorkKind),
				schema: Schema.Literal("hudson.role.v1"),
				id: NameSlug,
				kind: Schema.Literals(["chief", "manager", "staff"]),
				title: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(60))),
				template: Schema.optionalKey(Schema.String),
				summary: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
				identity: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(600))),
				mandate: args({
					outcome: TrimmedText,
					owns: Schema.Array(TrimmedText).pipe(Schema.check(Schema.isMaxLength(12))),
					notOwned: Schema.Array(args({ thing: Schema.String, owner: NameSlug })),
					measures: Schema.Array(
						args({
							name: Schema.String,
							target: Schema.String,
							source: Schema.optionalKey(Schema.String),
						}),
					),
					duties: Schema.Array(
						args({
							id: TrimmedText,
							what: TrimmedText,
							cadence: Schema.optionalKey(
								Schema.Union([args({ cron: Schema.String }), args({ everyMinutes: IntAboveZero })]),
							),
							deadline: Schema.optionalKey(args({ workingDaysAfterPeriod: NonNegInt })),
							precheck: Schema.optionalKey(args({ source: Schema.String, query: Schema.String })),
							evidence: args({
								kind: Schema.Literals(["record", "artifact", "post"]),
								name: Schema.optionalKey(Schema.String),
								titlePrefix: Schema.optionalKey(Schema.String),
							}),
						}),
					),
				}),
				decisionRights: args({
					alone: Schema.Array(TrimmedText),
					manager: Schema.Array(TrimmedText),
					owner: Schema.Array(TrimmedText),
				}),
				preauthRequests: Schema.optionalKey(
					Schema.Array(
						Schema.Union([
							args({
								kind: Schema.Literal("spend"),
								why: TrimmedText,
								merchants: Schema.optionalKey(
									Schema.Array(
										Schema.String.pipe(
											Schema.check(
												Schema.isStartingWith("merchant:"),
												Schema.makeFilter((value) => {
													const trimmed = value.trim();
													return trimmed.length >= 1;
												}),
											),
										),
									),
								),
								perAction: Schema.optionalKey(args({ minor: NonNegInt, currency: CurrencyCode })),
								total: Schema.optionalKey(
									args({
										minor: NonNegInt,
										currency: CurrencyCode,
										per: Schema.Literals(["day", "week", "month", "ever"]),
									}),
								),
							}),
							args({
								kind: Schema.Literal("send"),
								why: TrimmedText,
								channel: Schema.optionalKey(TrimmedText),
								recipients: Schema.optionalKey(
									Schema.Array(
										Schema.String.pipe(Schema.check(Schema.isPattern(/^(?:email|chan):.+$/u))),
									),
								),
							}),
						]),
					),
				),
				access: Schema.optionalKey(
					args({
						profile: Schema.optionalKey(SettingSlug),
						level: Schema.Literals(["sealed", "workspace", "desktop", "full"]),
						why: Schema.String,
					}),
				),
				tools: args({
					namespaces: Schema.Array(TrimmedText),
					preload: Schema.Array(TrimmedText).pipe(Schema.check(Schema.isMaxLength(12))),
					connectors: Schema.Array(
						args({ id: TrimmedText, scopes: Schema.optionalKey(Schema.Array(TrimmedText)) }),
					),
					skills: Schema.Array(TrimmedText),
					deny: Schema.optionalKey(Schema.Array(TrimmedText)),
				}),
				model: Schema.optionalKey(
					args({
						class: Schema.optionalKey(Schema.Literals(["deep", "standard", "utility"])),
						effort: Schema.optionalKey(Schema.Literals(["low", "medium", "high", "xhigh", "max"])),
						harness: Schema.optionalKey(
							Schema.Literals(["native", "antigravity", "claude", "codex"]),
						),
						model: Schema.optionalKey(NonEmptyText),
						byDuty: Schema.optionalKey(
							Schema.Record(
								Schema.String,
								args({ class: Schema.Literals(["deep", "standard", "utility"]) }),
							),
						),
						reviewer: Schema.optionalKey(
							args({
								class: Schema.Literals(["deep", "standard", "utility"]),
								independent: Schema.Literals(["preferred", "required"]),
							}),
						),
					}),
				),
				wake: Schema.optionalKey(
					args({
						subscriptions: Schema.optionalKey(
							Schema.Array(args({ source: Schema.String, events: Schema.Array(TrimmedText) })),
						),
						batchWindowMinutes: Schema.optionalKey(NonNegInt),
					}),
				),
				limits: Schema.optionalKey(
					args({
						runWallClockMinutes: Schema.optionalKey(NonNegInt),
						attemptsBeforeStepBack: Schema.optionalKey(NonNegInt),
						attemptsBeforeStop: Schema.optionalKey(NonNegInt),
					}),
				),
				reporting: args({
					to: Schema.Literals(["manager", "chief", "owner"]),
					opening: Schema.String,
					evidence: Schema.Array(TrimmedText),
					style: Schema.String,
					ownerDigest: Schema.optionalKey(
						args({
							cadence: Schema.Literals(["weekly", "monthly"]),
							afterDuty: Schema.optionalKey(Schema.String),
						}),
					),
				}),
				memory: args({
					remember: Schema.Array(TrimmedText),
					neverStore: Schema.Array(TrimmedText),
				}),
				dataHandling: args({
					private: Schema.Array(TrimmedText),
					rules: Schema.Array(TrimmedText),
				}),
				handbook: Schema.String,
				onboarding: Schema.Array(TrimmedText),
				checks: Schema.Array(TrimmedText),
				segmentPolicy: Schema.Literals(["per_item", "on_threshold"]),
				provenance: args({
					createdBy: Schema.String,
					createdAt: Schema.String,
					approvedBy: Schema.optionalKey(Schema.String),
					requestRef: Schema.optionalKey(Schema.String),
				}),
			}),
			hirePrompt: Schema.optionalKey(
				stored({
					roleDigest: Schema.String,
					pin: stored({
						epoch: NonNegInt,
						release: Schema.String,
						digest: Schema.String,
						model: Schema.String,
						effort: Schema.String,
						mount: Schema.Array(Schema.String),
						sections: Schema.Record(
							Schema.String,
							stored({ sha256: Schema.String, text: Schema.String }),
						),
					}),
					leading: Schema.Array(
						stored({
							tag: Schema.Literals(["hudson_context", "hudson_notice"]),
							kind: Schema.String,
							rev: Schema.optionalKey(NonNegInt),
							replaces: Schema.optionalKey(NonNegInt),
							role: Schema.Literals(["developer", "user"]),
							text: Schema.String,
							placement: Schema.Literals(["run_boundary", "before_next_request"]),
						}),
					),
					context: Schema.Record(Schema.String, stored({ rev: NonNegInt, text: Schema.String })),
					sectionOrder: Schema.Array(Schema.String),
				}),
			),
			repositories: Schema.Array(Schema.String),
			workKind: Schema.String,
			access: Schema.optionalKey(
				args({
					profile: Schema.optionalKey(SettingSlug),
					level: Schema.Literals(["sealed", "workspace", "desktop", "full"]),
					why: Schema.String,
				}),
			),
			selfChange: Schema.optionalKey(Schema.Literals(["allow", "fixed"])),
			grantToken: NonEmptyText,
		}),
		result: stored({ thread: Schema.optionalKey(ThreadIdString) }),
	},
	"project.staff.creation": {
		mutation: false,
		replay: "safe",
		params: args({
			requestId: UuidV7,
			binding: stored({
				projectId: ProjectIdString,
				staffId: StaffIdString,
				threadId: ThreadIdString,
				roleInstanceId: RoleInstanceIdString,
				roleRev: IntAboveZero,
				generation: IntAboveZero,
				roleDigest: NonEmptyText,
				homeHostId: HostIdString,
				homeEpoch: IntAboveZero,
			}),
		}),
		result: stored({ thread: Schema.optionalKey(ThreadIdString) }),
	},
	"project.staff.grant.install": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ requestId: NonEmptyText, binding: StaffBinding }),
		result: stored({ installed: Schema.Boolean }),
	},
	"project.staff.grant.observe": {
		mutation: false,
		replay: "safe",
		params: args({ threadId: ThreadIdString, requestId: NonEmptyText }),
		result: stored({ installed: Schema.Boolean }),
	},
	"project.list": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({ projects: Schema.Array(HostProjectRecord) }),
	},
	"project.create": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			name: NonEmptyText,
			projectId: Schema.optionalKey(ProjectIdString),
			slug: Schema.optionalKey(NonEmptyText),
			accountId: Schema.optionalKey(AccountIdString),
		}),
		result: stored({ projectId: ProjectIdString, project: HostProjectRecord }),
	},
	"project.get": {
		mutation: false,
		replay: "safe",
		params: args({ projectId: ProjectIdString }),
		result: stored({
			project: HostProjectRecord,
			threads: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
		}),
	},
	"project.wake": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ projectId: ProjectIdString, payload: Schema.optionalKey(Schema.Json) }),
		result: stored({
			projectId: ProjectIdString,
			threadId: NonEmptyText,
			deliveryId: NonEmptyText,
		}),
	},
	"chief.status": {
		mutation: false,
		replay: "safe",
		params: args({ accountId: Schema.optionalKey(AccountIdString) }),
		result: stored({
			hostId: HostIdString,
			chiefThread: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
			halted: Schema.Boolean,
			projectsCount: NonNegInt,
			generatedAtMs: NonNegInt,
		}),
	},
	"chief.halt": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ reason: Schema.optionalKey(NonEmptyText) }),
		result: stored({ halted: Schema.Literal(true), threadIds: Schema.Array(ThreadRefString) }),
	},
	"chief.resume": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({}),
		result: stored({ halted: Schema.Literal(false), threadIds: Schema.Array(ThreadRefString) }),
	},
	"mission.network.configure": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			projectId: NonEmptyText,
			homeHostId: NonEmptyText,
			profileId: NonEmptyText,
			ops: Schema.optionalKey(Schema.Json),
			peers: Schema.Array(Schema.Json),
		}),
		result: stored({ hostId: NonEmptyText, projectId: NonEmptyText }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
