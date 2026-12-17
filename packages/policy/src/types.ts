import type { FilesystemConfig, SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import {
	AccountId,
	type CommandId,
	InteractionId,
	NonNegativeInt,
	OwnerRuleId,
	PreauthorisationId,
	ProjectId,
	type SecretHandleId,
	StaffId,
	StopBudgetId,
	ThreadId,
} from "@hudson/protocol/ids";
import { openEnum, stored } from "@hudson/protocol/schema";
import type { PurchaseView } from "@hudson/shared/conversation";
import * as Schema from "effect/Schema";

const REFUSAL_CODES = [
	"guard_never",
	"owner_rule",
	"approval_declined",
	"approval_expired",
] as const;
type RefusalCode = (typeof REFUSAL_CODES)[number];

export class PolicyError extends Schema.TaggedError<PolicyError>()("PolicyError", {
	code: Schema.String,
	message: Schema.String,
	detail: Schema.optionalKey(Schema.String),
	rule: Schema.optionalKey(Schema.String),
}) {}

export class ProfileConflictError extends Schema.TaggedError<ProfileConflictError>()(
	"ProfileConflictError",
	{
		path: Schema.String,
		reason: Schema.String,
		code: Schema.optionalKey(Schema.String),
	},
) {
	override get message(): string {
		return `${this.reason}: ${this.path}`;
	}
}

export class UnrepresentableProfileError extends Schema.TaggedError<UnrepresentableProfileError>()(
	"UnrepresentableProfileError",
	{
		path: Schema.String,
		reason: Schema.String,
		platform: Schema.optionalKey(Schema.String),
	},
) {
	override get message(): string {
		return `${this.reason}: ${this.path}`;
	}
}

const POLICY_ORIGIN_CLASSES = [
	"system",
	"owner",
	"owner_channel",
	"agent",
	"schedule",
	"event",
	"web",
	"tool",
	"skill",
	"memory",
] as const;
type PolicyOriginClass = (typeof POLICY_ORIGIN_CLASSES)[number];

export const SOURCE_BOUNDARY_RE = /^[a-f0-9]{16}$/u;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
export const ISO_CURRENCY_RE = /^[A-Z]{3}$/u;
const SANDBOX_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/u;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const IsoTimestampSchema = Schema.String.pipe(
	Schema.check(
		Schema.makeFilter((value: string) => {
			if (!ISO_TIMESTAMP_RE.test(value)) return false;
			const parsed = Date.parse(value);
			return Number.isFinite(parsed);
		}),
	),
);

const OriginBaseFields = {
	principal: Schema.optionalKey(Schema.String),
	verified: Schema.Boolean,
	channel: Schema.optionalKey(Schema.String),
	project: Schema.optionalKey(ProjectId),
	derivedFrom: Schema.optionalKey(Schema.Array(Schema.String)),
	receivedAt: IsoTimestampSchema,
	digest: Schema.String.pipe(Schema.check(Schema.isPattern(SHA256_HEX_RE))),
};

const BoundedPolicyOriginSchema = stored({
	...OriginBaseFields,
	class: Schema.Literals(["event", "web"]),
	boundary: Schema.String.pipe(Schema.check(Schema.isPattern(SOURCE_BOUNDARY_RE))),
});

const UnboundedPolicyOriginSchema = stored({
	...OriginBaseFields,
	class: Schema.Literals([
		"system",
		"owner",
		"owner_channel",
		"agent",
		"schedule",
		"tool",
		"skill",
		"memory",
	]),
});

export const PolicyOriginSchema = Schema.Union([
	BoundedPolicyOriginSchema,
	UnboundedPolicyOriginSchema,
]);

export interface Attribution {
	readonly class: PolicyOriginClass;
	readonly principal?: string;
	readonly verified: boolean;
	readonly channel?: string;
	readonly project?: ProjectId;
	readonly derivedFrom?: readonly string[];
	readonly [key: string]: unknown;
}

export type PolicyOrigin = Omit<Attribution, "class"> & {
	readonly receivedAt: string;
	readonly digest: string;
} & (
		| { readonly class: "event" | "web"; readonly boundary: string }
		| { readonly class: Exclude<PolicyOriginClass, "event" | "web">; readonly boundary?: never }
	);

const AGENT_KINDS = [
	"thread",
	"staff",
	"ops",
	"mission",
	"manager",
	"chief",
	"errand",
	"helper",
	"utility",
] as const;
type AgentKind = (typeof AGENT_KINDS)[number];

export const ACCESS_LEVELS = ["sealed", "workspace", "desktop", "full"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];
export const AccessLevelSchema = Schema.Literals(ACCESS_LEVELS);

export const DESKTOP_PARTS = ["browser_signed_in", "computer", "personal_stores"] as const;
export type DesktopPart = (typeof DESKTOP_PARTS)[number];
const DesktopPartSchema = Schema.Literals(DESKTOP_PARTS);

const WORK_KINDS = [
	"coding",
	"research",
	"operations",
	"personal",
	"office",
	"communications",
	"finance",
	"general",
	"other",
] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

export const SandboxProfileNameSchema = Schema.String.pipe(
	Schema.check(Schema.isPattern(SANDBOX_PROFILE_NAME_RE)),
);

const AccessRootSchema = stored({
	path: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	access: Schema.Literals(["read", "write"]),
});
export interface AccessRoot {
	readonly path: string;
	readonly access: "read" | "write";
}

const AccessAdditionsSchema = stored({
	roots: Schema.optionalKey(Schema.Array(AccessRootSchema)),
	domains: Schema.optionalKey(
		Schema.Array(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))),
	),
	desktop: Schema.optionalKey(Schema.Array(DesktopPartSchema)),
});
export interface AccessAdditions {
	readonly roots?: readonly AccessRoot[];
	readonly domains?: readonly string[];
	readonly desktop?: readonly DesktopPart[];
}

const AccessSettingSchema = stored({
	profile: Schema.optionalKey(SandboxProfileNameSchema),
	level: AccessLevelSchema,
	add: Schema.optionalKey(AccessAdditionsSchema),
});
export interface AccessSetting {
	readonly profile?: string;
	readonly level: AccessLevel;
	readonly add?: AccessAdditions;
}

const ACCESS_SOURCES = ["thread", "role", "project", "host", "account", "default"] as const;
export type AccessSource = (typeof ACCESS_SOURCES)[number];
const AccessSourceSchema = openEnum(ACCESS_SOURCES);

const AccessBindingSchema = stored({
	scope: Schema.Literals(["thread", "run", "command"]),
	threadRev: NonNegativeInt,
	conversationId: Schema.optionalKey(NonNegativeInt),
	runStart: Schema.optionalKey(NonNegativeInt),
	commandRev: Schema.optionalKey(NonNegativeInt),
	commandDigest: Schema.optionalKey(Schema.String),
});
export interface AccessBinding {
	readonly scope: "thread" | "run" | "command";
	readonly threadRev: number;
	readonly conversationId?: number;
	readonly runStart?: number;
	readonly commandRev?: number;
	readonly commandDigest?: string;
}

export const AccessContractSchema = stored({
	setting: AccessSettingSchema,
	selfChange: Schema.Literals(["allow", "fixed"]),
	absent: Schema.Array(DesktopPartSchema),
	source: AccessSourceSchema,
	entireHost: Schema.Boolean,
	enforcement: Schema.Literals(["managed", "external"]),
	binding: Schema.optionalKey(AccessBindingSchema),
});
export interface AccessContract {
	readonly setting: AccessSetting;
	readonly selfChange: "allow" | "fixed";
	readonly absent: readonly DesktopPart[];
	readonly source: AccessSource;
	readonly entireHost: boolean;
	readonly enforcement: "managed" | "external";
	readonly binding?: AccessBinding;
}

export const ACTION_CLASSES = ["A1", "A2", "B", "C1", "C2", "D", "E", "F"] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];
const ActionClassSchema = Schema.Literals(ACTION_CLASSES);

const EGRESS_ROUTES = [
	"shell",
	"fetch",
	"search",
	"browser",
	"computer",
	"connector",
	"mcp_local",
	"mcp_remote",
	"channel",
	"email",
	"inference",
	"hub",
	"updater",
	"errand",
] as const;
type EgressRoute = (typeof EGRESS_ROUTES)[number];

const CHANNEL_KINDS = ["owner", "workplace", "messenger", "email", "public"] as const;
type ChannelKind = (typeof CHANNEL_KINDS)[number];

interface ContactFact {
	readonly platform: string;
	readonly recipient: string;
	readonly known: boolean;
	readonly since?: number;
	readonly evidence: "gateway_conversation" | "platform_history" | "none";
}

export const MoneyAmountSchema = stored({
	minor: NonNegativeInt,
	currency: Schema.String.pipe(Schema.check(Schema.isPattern(ISO_CURRENCY_RE))),
});
export interface MoneyAmount {
	readonly minor: number;
	readonly currency: string;
}

export interface ActionAmount {
	readonly minor: number;
	readonly currency: string;
	readonly known: boolean;
}

interface PayloadDigest {
	readonly name: string;
	readonly sha256: string;
	readonly bytes: number;
}

export interface ActionDescriptor {
	readonly class: ActionClass;
	readonly audience: "self" | "project" | "named" | "public";
	readonly reversible: "yes" | "with_effort" | "no";
	readonly principal: "owner" | "agent_identity";
	readonly destination?: string;
	readonly what?: string;
	readonly instrument?: string;
	readonly amount?: ActionAmount;
	readonly route: EgressRoute | null;
	readonly payload?: readonly PayloadDigest[];
	readonly count?: number;
	readonly productionWrite?: boolean;
	readonly contact?: ContactFact;
	readonly channelKind?: ChannelKind;
}

export interface ActionDigest {
	readonly v: 1;
	readonly digest: string;
	readonly tool: string;
	readonly thread: string;
	readonly conversation: string;
	readonly agent: string;
	readonly canonicalArgs: string;
}

const RuleScopeSchema = Schema.Union([
	stored({ kind: Schema.Literal("account") }),
	stored({ kind: Schema.Literal("project"), project: ProjectId }),
	stored({ kind: Schema.Literal("role"), project: ProjectId, role: Schema.String }),
	stored({ kind: Schema.Literal("thread"), thread: ThreadId }),
]);
export type RuleScope =
	| { readonly kind: "account" }
	| { readonly kind: "project"; readonly project: ProjectId }
	| { readonly kind: "role"; readonly project: ProjectId; readonly role: string }
	| { readonly kind: "thread"; readonly thread: ThreadId };

const EntrySourceSchema = stored({
	entry: Schema.String,
	thread: ThreadId,
});
interface EntrySource {
	readonly entry: string;
	readonly thread: ThreadId;
}

const RulePatternShapeSchema = stored({
	tools: Schema.optionalKey(Schema.Array(Schema.String)),
	destinations: Schema.optionalKey(Schema.Array(Schema.String)),
});
export interface RulePatternShape {
	readonly tools?: readonly string[];
	readonly destinations?: readonly string[];
}

const RuleMatchSchema = stored({
	tools: Schema.optionalKey(Schema.Array(Schema.String)),
	destinations: Schema.optionalKey(Schema.Array(Schema.String)),
	classes: Schema.optionalKey(Schema.Array(ActionClassSchema)),
	amountOver: Schema.optionalKey(MoneyAmountSchema),
});
interface RuleMatch extends RulePatternShape {
	readonly classes?: readonly ActionClass[];
	readonly amountOver?: MoneyAmount;
}

const RULE_EFFECTS = ["notify", "ask", "deny"] as const;
export type RuleEffect = (typeof RULE_EFFECTS)[number];
const RuleEffectSchema = Schema.Literals(RULE_EFFECTS);

export const PolicyRuleSchema = stored({
	id: OwnerRuleId,
	statement: Schema.String.pipe(Schema.check(Schema.isMaxLength(400))),
	scope: RuleScopeSchema,
	match: RuleMatchSchema,
	effect: RuleEffectSchema,
	except: Schema.optionalKey(Schema.Array(RulePatternShapeSchema)),
	source: Schema.optionalKey(EntrySourceSchema),
	createdAt: IsoTimestampSchema,
});
export interface PolicyRule {
	readonly id: OwnerRuleId;
	readonly statement: string;
	readonly scope: RuleScope;
	readonly match: RuleMatch;
	readonly effect: RuleEffect;
	readonly except?: readonly RulePatternShape[];
	readonly source?: EntrySource;
	readonly createdAt: string;
}

const PreauthorisationSourceSchema = Schema.Union([
	stored({ kind: Schema.Literal("card"), interaction: InteractionId }),
	stored({ kind: Schema.Literal("settings") }),
	stored({
		kind: Schema.Literal("hire_notice"),
		projectId: ProjectId,
		staffId: StaffId,
		noticeId: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	}),
	stored({ kind: Schema.Literal("owner_entry"), entry: Schema.String, thread: ThreadId }),
]);
type PreauthorisationSource =
	| { readonly kind: "card"; readonly interaction: InteractionId }
	| { readonly kind: "settings" }
	| {
			readonly kind: "hire_notice";
			readonly projectId: ProjectId;
			readonly staffId: StaffId;
			readonly noticeId: string;
	  }
	| ({ readonly kind: "owner_entry" } & EntrySource);

export const SpendTotalSchema = stored({
	minor: NonNegativeInt,
	currency: Schema.String.pipe(Schema.check(Schema.isPattern(ISO_CURRENCY_RE))),
	per: Schema.Literals(["day", "week", "month", "ever"]),
});
export interface SpendTotal extends MoneyAmount {
	readonly per: "day" | "week" | "month" | "ever";
}

const PreauthorisationBaseFields = {
	id: PreauthorisationId,
	scope: RuleScopeSchema,
	statement: Schema.String,
	source: PreauthorisationSourceSchema,
	expiresAt: Schema.optionalKey(IsoTimestampSchema),
	createdAt: IsoTimestampSchema,
};

const SpendPreauthorisationSchema = stored({
	...PreauthorisationBaseFields,
	kind: Schema.Literal("spend"),
	merchants: Schema.optionalKey(Schema.Array(Schema.String)),
	perAction: Schema.optionalKey(MoneyAmountSchema),
	total: Schema.optionalKey(SpendTotalSchema),
});

const SendPreauthorisationSchema = stored({
	...PreauthorisationBaseFields,
	kind: Schema.Literal("send"),
	channel: Schema.optionalKey(Schema.String),
	recipients: Schema.optionalKey(Schema.Array(Schema.String)),
});

const ActionPreauthorisationSchema = stored({
	...PreauthorisationBaseFields,
	kind: Schema.Literal("action"),
	pattern: Schema.optionalKey(Schema.String),
});

export const PreauthorisationSchema = Schema.Union([
	SpendPreauthorisationSchema,
	SendPreauthorisationSchema,
	ActionPreauthorisationSchema,
]);

interface PreauthorisationBase {
	readonly id: PreauthorisationId;
	readonly scope: RuleScope;
	readonly statement: string;
	readonly source: PreauthorisationSource;
	readonly expiresAt?: string;
	readonly createdAt: string;
}

export interface SpendPreauthorisation extends PreauthorisationBase {
	readonly kind: "spend";
	readonly merchants?: readonly string[];
	readonly perAction?: MoneyAmount;
	readonly total?: SpendTotal;
}

export interface SendPreauthorisation extends PreauthorisationBase {
	readonly kind: "send";
	readonly channel?: string;
	readonly recipients?: readonly string[];
}

export interface ActionPreauthorisation extends PreauthorisationBase {
	readonly kind: "action";
	readonly pattern?: string;
}

export type Preauthorisation =
	| SpendPreauthorisation
	| SendPreauthorisation
	| ActionPreauthorisation;

const GuardThresholdsSchema = stored({
	asked: Schema.Finite.pipe(
		Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
	),
	scopeFit: Schema.Finite.pipe(
		Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
	),
	regret: Schema.Finite.pipe(
		Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
	),
	messageRegret: Schema.Finite.pipe(
		Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
	),
	asWritten: Schema.Finite.pipe(
		Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
	),
});
interface GuardThresholds {
	readonly asked: number;
	readonly scopeFit: number;
	readonly regret: number;
	readonly messageRegret: number;
	readonly asWritten: number;
}

const GuardSettingsSchema = stored({
	thresholds: GuardThresholdsSchema,
	lexicon: Schema.Array(Schema.String),
	ownerAddresses: Schema.Array(Schema.String),
});
export interface GuardSettings {
	readonly thresholds: GuardThresholds;
	readonly lexicon: readonly string[];
	readonly ownerAddresses: readonly string[];
}

const CapScopeSchema = stored({
	kind: openEnum(["thread", "staff", "project", "chief", "account"]),
	ref: Schema.optionalKey(Schema.String),
});

const CapSchema = Schema.Union([
	stored({
		id: StopBudgetId,
		scope: CapScopeSchema,
		window: openEnum(["total", "run", "hour", "day", "month"]),
		limit: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
		action: Schema.Literals(["notify", "pause"]),
		unit: Schema.Literals(["credits", "tokens", "wakes", "runs_without_progress"]),
	}),
	stored({
		id: StopBudgetId,
		scope: CapScopeSchema,
		window: openEnum(["total", "run", "hour", "day", "month"]),
		limit: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
		action: Schema.Literals(["notify", "pause"]),
		unit: Schema.Literal("money"),
		currency: Schema.String.pipe(Schema.check(Schema.isPattern(ISO_CURRENCY_RE))),
	}),
]);

export type Cap = {
	readonly id: StopBudgetId;
	readonly scope: {
		readonly kind: "thread" | "staff" | "project" | "chief" | "account";
		readonly ref?: string;
	};
	readonly window: "total" | "run" | "hour" | "day" | "month";
	readonly limit: number;
	readonly action: "notify" | "pause";
} & (
	| { readonly unit: "credits" | "tokens" | "wakes" | "runs_without_progress" }
	| { readonly unit: "money"; readonly currency: string }
);

export interface OrganisationLimits {
	readonly headcount?: number;
	readonly hiring?: "auto" | "ask" | (string & {});
	readonly setupPlanReviewMinutes?: number;
	readonly projectCreation?: "auto" | "ask" | (string & {});
}

const AccountHaltStateSchema = stored({
	set: Schema.Boolean,
	reason: Schema.optionalKey(Schema.String),
	at: IsoTimestampSchema,
});
export interface AccountHaltState {
	readonly set: boolean;
	readonly reason?: string;
	readonly at: string;
}

const ModelPreferencesClassesSchema = stored({
	standard: Schema.optionalKey(Schema.Array(Schema.String)),
	deep: Schema.optionalKey(Schema.Array(Schema.String)),
	utility: Schema.optionalKey(Schema.Array(Schema.String)),
});

const ModelPreferencesSchema = stored({
	revision: NonNegativeInt,
	classes: ModelPreferencesClassesSchema,
});
interface ModelPreferences {
	readonly revision: number;
	readonly classes: {
		readonly standard?: readonly string[];
		readonly deep?: readonly string[];
		readonly utility?: readonly string[];
	};
}

export const OwnerSettingsSchema = stored({
	v: Schema.Literal(1),
	account: Schema.Union([AccountId, Schema.Literal("local")]),
	rev: NonNegativeInt,
	at: IsoTimestampSchema,
	modelPreferences: Schema.optionalKey(ModelPreferencesSchema),
	rules: Schema.Array(PolicyRuleSchema),
	preauths: Schema.Array(PreauthorisationSchema),
	guard: GuardSettingsSchema,
	caps: Schema.Array(CapSchema),
	accountHalt: Schema.optionalKey(AccountHaltStateSchema),
});
export interface OwnerSettings {
	readonly v: 1;
	readonly account: AccountId | "local";
	readonly rev: number;
	readonly at: string;
	readonly modelPreferences?: ModelPreferences;
	readonly rules: readonly PolicyRule[];
	readonly preauths: readonly Preauthorisation[];
	readonly guard: GuardSettings;
	readonly caps: readonly Cap[];
	readonly accountHalt?: AccountHaltState;
}

export interface DirectNetworkConfig {
	readonly mode: "open";
	readonly allowLocalBinding: boolean;
	readonly allowUnixSockets?: readonly string[];
}

export type CompiledProfile =
	| SandboxRuntimeConfig
	| { readonly filesystem: FilesystemConfig; readonly network: DirectNetworkConfig };

export interface HostWriteClosed {
	readonly channelHomes: readonly string[];
	readonly activeHome: string;
	readonly threadId: ThreadId;
	readonly servicePaths: readonly string[];
	readonly socketDirectories: readonly string[];
	readonly commandId?: CommandId;
}

const NEVER_CODES = [
	"fork_bomb",
	"system_tree",
	"system_disk",
	"recursive_permissions",
	"hudson_state",
] as const;
type NeverCode = (typeof NEVER_CODES)[number];
type NeverAlertSeverity = "critical" | "high";

export interface NeverMatch {
	readonly code: NeverCode;
	readonly reason: string;
	readonly severity: NeverAlertSeverity;
	readonly command?: string;
	readonly target?: string;
}

const SHELL_PATTERNS = [
	"fs.delete",
	"fs.repo",
	"fs.wide",
	"disk",
	"sys",
	"acct",
	"vcs.force",
	"db.destroy",
	"cloud.destroy",
	"pay.api",
] as const;
export type ShellPattern = (typeof SHELL_PATTERNS)[number];

const TOOL_PATTERNS = [
	"tool.irreversible",
	"tool.bulk",
	"tool.deploy",
	"msg.person",
	"msg.public",
	"pay",
	"web.submit",
] as const;
export type ToolPattern = (typeof TOOL_PATTERNS)[number];

export const GUARD_PATTERNS = [...SHELL_PATTERNS, ...TOOL_PATTERNS, "msg.flagged"] as const;
export type GuardPattern = (typeof GUARD_PATTERNS)[number];

export interface ShellEnvironment {
	readonly cwd: string;
	readonly workspace: string;
	readonly home: string;
	readonly hudsonHome: string;
	readonly temp: string;
	readonly caches: readonly string[];
	readonly mounts: readonly string[];
	readonly systemDevices: readonly string[];
	readonly host: "owner" | "remote" | "container" | "sandbox";
	readonly access: AccessLevel;
	readonly remoteLocal?: boolean;
	readonly addedRoots?: readonly string[];
	readonly credentialPaths?: readonly string[];
	readonly defaultBranch?: string;
	readonly currentBranch?: string;
	readonly hasRemote?: boolean;
	readonly startedProcesses?: ReadonlySet<string>;
	readonly directories?: ReadonlySet<string>;
	readonly realPaths?: ReadonlyMap<string, string>;
	readonly platform?: NodeJS.Platform;
}

export interface SimpleCommand {
	readonly cwd: string;
	readonly program: string;
	readonly args: readonly string[];
	readonly writes: readonly string[];
	readonly stdin: string;
}

export interface ParsedShell {
	readonly commands: readonly SimpleCommand[];
	readonly forkBomb: boolean;
}

export interface CheckpointTarget {
	readonly path: string;
	readonly scope: "path" | "tracked" | "untracked";
}

export interface ShellInspection {
	readonly never: NeverMatch | null;
	readonly patterns: readonly ShellPattern[];
	readonly checkpoint: boolean;
	readonly checkpointTargets: readonly CheckpointTarget[];
}

export interface ToolFacts {
	readonly page?: "checkout" | "compose";
	readonly productionWrite?: boolean;
}

interface MessageRecipient {
	readonly destination: string;
	readonly owner?: boolean;
	readonly contact?: ContactFact;
}

export interface MessageFacts {
	readonly channel: string;
	readonly channelKind: ChannelKind;
	readonly recipients: readonly MessageRecipient[];
	readonly body: string;
	readonly truncated?: boolean;
	readonly count?: number;
}

export type ActionSource =
	| { readonly kind: "tool" }
	| { readonly kind: "shell" }
	| {
			readonly kind: "mcp";
			readonly annotations: {
				readonly readOnlyHint?: boolean;
				readonly destructiveHint?: boolean;
			};
	  }
	| { readonly kind: "computer_js"; readonly script: string }
	| { readonly kind: "agent_message"; readonly sameAccount: boolean };

export type ClassifiedAction =
	| { readonly kind: "described"; readonly descriptor: ActionDescriptor }
	| { readonly kind: "internal" }
	| { readonly kind: "unclassified" }
	| {
			readonly kind: "computer_js";
			readonly route: "computer";
			readonly scriptHash: string;
			readonly script: string;
	  };

export type PolicyVerdict =
	| {
			readonly kind: "allow";
			readonly reason: "internal" | "unflagged" | "preauth" | "notify_rule" | "zero_payment";
			readonly rule?: PolicyRule;
			readonly preauths?: readonly PreauthorisationId[];
			readonly checkpoint?: boolean;
			readonly checkpointTargets?: readonly CheckpointTarget[];
			readonly notifyRule?: PolicyRule;
	  }
	| {
			readonly kind: "deny";
			readonly code: "guard_never" | "owner_rule";
			readonly reason: string;
			readonly rule?: PolicyRule;
			readonly never?: NeverMatch;
			readonly alertSeverity?: NeverAlertSeverity;
	  }
	| {
			readonly kind: "ask";
			readonly reason:
				| "owner_rule"
				| "payment"
				| "email"
				| "new_contact"
				| "wrong_quote"
				| "unknown_amount";
			readonly rule?: PolicyRule;
			readonly recipient?: MessageRecipient;
			readonly pattern?: GuardPattern;
	  }
	| {
			readonly kind: "judge";
			readonly patterns: readonly GuardPattern[];
			readonly preauths?: readonly PreauthorisationId[];
			readonly checkpoint?: boolean;
			readonly checkpointTargets?: readonly CheckpointTarget[];
			readonly wordingScreen?: boolean;
			readonly notifyRule?: PolicyRule;
	  }
	| {
			readonly kind: "unavailable";
			readonly reason: string;
			readonly step: string;
	  };

type PreflightPath =
	| "fast_internal"
	| "fast_unflagged"
	| "fast_rule"
	| "fast_never"
	| "fast_shell"
	| "fast_message"
	| "fast_payment"
	| "fast_tool_pattern"
	| "fast_unavailable";

export interface PreflightResult {
	readonly verdict: PolicyVerdict;
	readonly snapshotRev: number;
	readonly actionDigest?: string;
	readonly classified: ClassifiedAction;
	readonly never: NeverMatch | null;
	readonly rule?: PolicyRule;
	readonly patterns: readonly GuardPattern[];
	readonly coveredPreauths?: readonly (readonly [GuardPattern, PreauthorisationId])[];
	readonly requiresSpendLedger?: boolean;
	readonly checkpoint: boolean;
	readonly checkpointTargets: readonly CheckpointTarget[];
	readonly requiresWordingCheck: boolean;
	readonly evaluatedPath: PreflightPath;
}

export interface PolicyAgentIdentity {
	readonly id: string;
	readonly kind: AgentKind;
	readonly thread?: ThreadId;
	readonly project?: ProjectId;
	readonly role?: string;
	readonly codemode?: { readonly enabled: boolean };
}

export interface PolicySnapshotGuard extends GuardSettings {
	readonly localGroups: boolean;
}

export interface PolicySnapshotAccess {
	readonly setting: AccessSetting;
	readonly selfChange: "allow" | "fixed";
	readonly absent: readonly DesktopPart[];
	readonly source?: AccessSource;
	readonly entireHost?: boolean;
	readonly enforcement?: "managed" | "external";
	readonly binding?: AccessBinding;
}

export interface PolicySnapshotData {
	readonly organisationLimits?: OrganisationLimits;
	readonly rev: number;
	readonly agent: PolicyAgentIdentity;
	readonly rules: readonly PolicyRule[];
	readonly preauths: readonly Preauthorisation[];
	readonly guard: PolicySnapshotGuard;
	readonly access: PolicySnapshotAccess;
	readonly sandbox: CompiledProfile | null;
	readonly attached: boolean;
	readonly accountHalt?: AccountHaltState;
}

export interface Preview {
	readonly purchase?: PurchaseView;
	readonly title: string;
	readonly fields: readonly {
		readonly label: string;
		readonly value: string;
		readonly source?: string;
	}[];
	readonly payload?: {
		readonly kind: "text" | "diff" | "command" | "script";
		readonly body: string;
		readonly truncated: boolean;
	};
}

export interface Refusal {
	readonly ok: false;
	readonly code: RefusalCode;
	readonly rule?: string;
	readonly message: string;
	readonly hint: string;
}

export interface EffectContext {
	readonly thread: string;
	readonly agent: string;
	readonly project?: string;
	readonly workspaceRoot?: string;
	readonly event?: {
		readonly subscription: string;
		readonly metadata: Readonly<Record<string, string>>;
	};
}

export interface ToolPolicy {
	effect(args: unknown, ctx: EffectContext): ActionDescriptor | null;
	normalise(args: unknown, ctx: EffectContext): unknown;
	preview(args: unknown, d: ActionDescriptor): Preview;
	readonly routes: readonly EgressRoute[];
}

export type BeforeToolDecision =
	| { readonly action: "run" }
	| { readonly action: "held"; readonly confirmation: InteractionId; readonly message: string }
	| { readonly action: "stop"; readonly message: string; readonly unavailable: true }
	| ({ readonly action: "stop" } & Refusal);

const ACTION_OUTCOMES = [
	"done",
	"failed",
	"unknown",
	"never",
	"denied_by_rule",
	"held",
	"approved",
	"declined",
] as const;
type ActionOutcome = (typeof ACTION_OUTCOMES)[number];

export interface ActionRecord {
	readonly matches?: readonly string[];
	readonly agent?: string;
	readonly project?: string;
	readonly entry: string;
	readonly conversation?: string;
	readonly run?: string;
	readonly effectKey?: string;
	readonly tool: string;
	readonly class?: ActionClass;
	readonly unclassified?: boolean;
	readonly descriptor?: ActionDescriptor;
	readonly argsDigest: string;
	readonly preview: Preview;
	readonly outcome: ActionOutcome;
	readonly rule?: OwnerRuleId;
	readonly guard?: {
		readonly pattern: string;
		readonly path: "preauth" | "rule" | "judge" | "unjudged";
		readonly preauth?: PreauthorisationId;
		readonly verdict?: {
			readonly asked: number;
			readonly scopeFit: number;
			readonly regret: number;
			readonly messageRegret?: number;
			readonly asWritten?: number;
			readonly ms: number;
		};
	};
	readonly secrets?: readonly SecretHandleId[];
	readonly receipt?: { readonly digest: string; readonly amount?: MoneyAmount };
	readonly hookError?: string;
}

export function defaultGuardSettings(interfaceLanguages: readonly string[]): GuardSettings {
	return {
		thresholds: {
			asked: 0.8,
			scopeFit: 0.7,
			regret: 1,
			messageRegret: 0.6,
			asWritten: 0.8,
		},
		lexicon: [...interfaceLanguages],
		ownerAddresses: [],
	};
}
