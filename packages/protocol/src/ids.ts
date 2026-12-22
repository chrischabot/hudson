import * as Schema from "effect/Schema";

const ULID_PATTERN = "[0-7][0-9A-HJKMNP-TV-Z]{25}";
const DIGEST_PATTERN = "[a-z2-7]{26}";
const PRINCIPAL_PATTERN = "[a-z2-7]{20}";
const UUIDV7_PATTERN =
	"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}";
const SPACE_SUFFIX_PATTERN = `(?:${UUIDV7_PATTERN}|${ULID_PATTERN})`;

export const ULID_REGEX = new RegExp(`^${ULID_PATTERN}$`, "u");
export const UUIDV7_REGEX = new RegExp(`^${UUIDV7_PATTERN}$`, "u");
export const DIGEST_REGEX = new RegExp(`^${DIGEST_PATTERN}$`, "u");

export const SafeInt = Schema.Int;
export type SafeInt = typeof SafeInt.Type;

export const NonNegativeInt = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));
export type NonNegativeInt = typeof NonNegativeInt.Type;

export const PositiveInt = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)));
export type PositiveInt = typeof PositiveInt.Type;

export const UuidV7 = Schema.String.pipe(Schema.check(Schema.isPattern(UUIDV7_REGEX)));
export type UuidV7 = typeof UuidV7.Type;

export const Ulid = Schema.String.pipe(Schema.check(Schema.isPattern(ULID_REGEX)));
export type Ulid = typeof Ulid.Type;

export function isSafeInt(value: unknown): value is SafeInt {
	return typeof value === "number" && Number.isSafeInteger(value);
}

export function isNonNegativeSafeInt(value: unknown): value is NonNegativeInt {
	return isSafeInt(value) && value >= 0;
}

export function isPositiveSafeInt(value: unknown): value is PositiveInt {
	return isSafeInt(value) && value >= 1;
}

export function isUuidV7(value: unknown): value is UuidV7 {
	return typeof value === "string" && UUIDV7_REGEX.test(value);
}

export function isUlid(value: unknown): value is Ulid {
	return typeof value === "string" && ULID_REGEX.test(value);
}

function prefixedPattern(prefix: string, form: string) {
	const pattern = new RegExp(`^${prefix}${form}$`, "u");
	return Schema.String.pipe(Schema.check(Schema.isPattern(pattern)));
}

export const RequestId = UuidV7.pipe(Schema.brand("RequestId"));
export type RequestId = typeof RequestId.Type;

export const AccountIdString = prefixedPattern("acct_", DIGEST_PATTERN);
export const AccountId = AccountIdString.pipe(Schema.brand("AccountId"));
export type AccountId = typeof AccountId.Type;

export const PrincipalIdString = prefixedPattern("p_", PRINCIPAL_PATTERN);
export const PrincipalId = PrincipalIdString.pipe(Schema.brand("PrincipalId"));
export type PrincipalId = typeof PrincipalId.Type;

export const OwnerPrincipalId = PrincipalIdString.pipe(Schema.brand("OwnerPrincipalId"));
export type OwnerPrincipalId = typeof OwnerPrincipalId.Type;

export const HostPrincipalId = PrincipalIdString.pipe(Schema.brand("HostPrincipalId"));
export type HostPrincipalId = typeof HostPrincipalId.Type;

export const DeviceId = prefixedPattern("p_", PRINCIPAL_PATTERN).pipe(Schema.brand("DeviceId"));
export type DeviceId = typeof DeviceId.Type;

export const HostIdString = prefixedPattern("host_", DIGEST_PATTERN);
export const HostId = HostIdString.pipe(Schema.brand("HostId"));
export type HostId = typeof HostId.Type;

export const ThreadIdString = prefixedPattern("thr_", ULID_PATTERN);
export const ThreadId = ThreadIdString.pipe(Schema.brand("ThreadId"));
export type ThreadId = typeof ThreadId.Type;

const THREAD_REF_REGEX = /^thr?_[A-Za-z0-9][A-Za-z0-9_-]{0,124}$/u;

export function isThreadRef(value: unknown): value is string {
	return typeof value === "string" && (THREAD_REF_REGEX.test(value) || UUIDV7_REGEX.test(value));
}

export const ThreadRefString = Schema.String.pipe(
	Schema.check(Schema.makeFilter((value: string) => isThreadRef(value))),
);

export const InteractionIdString = prefixedPattern("int_", ULID_PATTERN);
export const InteractionId = InteractionIdString.pipe(Schema.brand("InteractionId"));
export type InteractionId = typeof InteractionId.Type;

export const ProjectIdString = prefixedPattern("proj_", ULID_PATTERN);
export const ProjectId = ProjectIdString.pipe(Schema.brand("ProjectId"));
export type ProjectId = typeof ProjectId.Type;

export const StaffIdString = prefixedPattern("st_", ULID_PATTERN);
export const StaffId = StaffIdString.pipe(Schema.brand("StaffId"));
export type StaffId = typeof StaffId.Type;

export const RoleInstanceIdString = prefixedPattern("ri_", ULID_PATTERN);
export const RoleInstanceId = RoleInstanceIdString.pipe(Schema.brand("RoleInstanceId"));
export type RoleInstanceId = typeof RoleInstanceId.Type;

export const WorkItemIdString = prefixedPattern("wi_", ULID_PATTERN);
export const WorkItemId = WorkItemIdString.pipe(Schema.brand("WorkItemId"));
export type WorkItemId = typeof WorkItemId.Type;

export const DecisionIdString = prefixedPattern("dec_", ULID_PATTERN);
export const DecisionId = DecisionIdString.pipe(Schema.brand("DecisionId"));
export type DecisionId = typeof DecisionId.Type;

export const EventIdString = prefixedPattern("ev_", ULID_PATTERN);
export const EventId = EventIdString.pipe(Schema.brand("EventId"));
export type EventId = typeof EventId.Type;

export const ToolCallIdString = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
export const ToolCallId = ToolCallIdString.pipe(Schema.brand("ToolCallId"));
export type ToolCallId = typeof ToolCallId.Type;

export const PresentationKeyString = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(320),
);
export const PresentationKey = PresentationKeyString.pipe(Schema.brand("PresentationKey"));
export type PresentationKey = typeof PresentationKey.Type;

export type PresentationKeyKind =
	| "ui-spec"
	| "ui-spec-ref"
	| "html-render"
	| "html-ref"
	| "suggest-replies"
	| "app";

export function makePresentationKey(
	kind: PresentationKeyKind,
	callId: ToolCallId,
	suffix?: string,
): PresentationKey {
	const raw = suffix ? `${kind}:${callId}:${suffix}` : `${kind}:${callId}`;
	return Schema.decodeSync(PresentationKey)(raw);
}

export const EventGroupIdString = prefixedPattern("eg_", DIGEST_PATTERN);
export const EventGroupId = EventGroupIdString.pipe(Schema.brand("EventGroupId"));
export type EventGroupId = typeof EventGroupId.Type;

export const BatchIdString = prefixedPattern("eb_", DIGEST_PATTERN);
export const BatchId = BatchIdString.pipe(Schema.brand("BatchId"));
export type BatchId = typeof BatchId.Type;

export const MigrationIdString = prefixedPattern("mig_", UUIDV7_PATTERN);
export const MigrationId = MigrationIdString.pipe(Schema.brand("MigrationId"));
export type MigrationId = typeof MigrationId.Type;

export const RunnerInstanceIdString = prefixedPattern("rnr_", ULID_PATTERN);
export const RunnerInstanceId = RunnerInstanceIdString.pipe(Schema.brand("RunnerInstanceId"));
export type RunnerInstanceId = typeof RunnerInstanceId.Type;

export const DaemonInstanceId = prefixedPattern("dmn_", ULID_PATTERN).pipe(
	Schema.brand("DaemonInstanceId"),
);
export type DaemonInstanceId = typeof DaemonInstanceId.Type;

export const CommandIdString = prefixedPattern("cmd_", ULID_PATTERN);
export const CommandId = CommandIdString.pipe(Schema.brand("CommandId"));
export type CommandId = typeof CommandId.Type;

export const WorkspaceIdString = prefixedPattern("ws_", ULID_PATTERN);
export const WorkspaceId = WorkspaceIdString.pipe(Schema.brand("WorkspaceId"));
export type WorkspaceId = typeof WorkspaceId.Type;

export const SandboxIdString = prefixedPattern("sbx_", ULID_PATTERN);
export const SandboxId = SandboxIdString.pipe(Schema.brand("SandboxId"));
export type SandboxId = typeof SandboxId.Type;

export const UpdateId = prefixedPattern("upd_", ULID_PATTERN).pipe(Schema.brand("UpdateId"));
export type UpdateId = typeof UpdateId.Type;

export const KeeperId = prefixedPattern("kpr_", ULID_PATTERN).pipe(Schema.brand("KeeperId"));
export type KeeperId = typeof KeeperId.Type;

export const InferenceProfileIdString = prefixedPattern("prof_", DIGEST_PATTERN);
export const InferenceProfileId = InferenceProfileIdString.pipe(Schema.brand("InferenceProfileId"));
export type InferenceProfileId = typeof InferenceProfileId.Type;

export const ContainerHostIdString = prefixedPattern("cth_", ULID_PATTERN);

export const SessionId = prefixedPattern("ses_", ULID_PATTERN).pipe(Schema.brand("SessionId"));
export type SessionId = typeof SessionId.Type;

export const SignInAttemptIdString = prefixedPattern("att_", ULID_PATTERN);
export const SignInAttemptId = SignInAttemptIdString.pipe(Schema.brand("SignInAttemptId"));
export type SignInAttemptId = typeof SignInAttemptId.Type;

export const CredentialLeaseIdString = prefixedPattern("cl_", ULID_PATTERN);
export const CredentialLeaseId = CredentialLeaseIdString.pipe(Schema.brand("CredentialLeaseId"));
export type CredentialLeaseId = typeof CredentialLeaseId.Type;

export const PlanLeaseIdString = prefixedPattern("pl_", ULID_PATTERN);
export const PlanLeaseId = PlanLeaseIdString.pipe(Schema.brand("PlanLeaseId"));
export type PlanLeaseId = typeof PlanLeaseId.Type;

export const NotificationId = prefixedPattern("ntf_", ULID_PATTERN).pipe(
	Schema.brand("NotificationId"),
);
export type NotificationId = typeof NotificationId.Type;

export const MessageIdString = prefixedPattern("msg_", DIGEST_PATTERN);
export const MessageId = MessageIdString.pipe(Schema.brand("MessageId"));
export type MessageId = typeof MessageId.Type;

export const HookIdString = prefixedPattern("hk_", ULID_PATTERN);
export const HookId = HookIdString.pipe(Schema.brand("HookId"));
export type HookId = typeof HookId.Type;

export const EventSourceIdString = prefixedPattern("src_", ULID_PATTERN);
export const EventSourceId = EventSourceIdString.pipe(Schema.brand("EventSourceId"));
export type EventSourceId = typeof EventSourceId.Type;

export const RuleIdString = prefixedPattern("rl_", ULID_PATTERN);
export const RuleId = RuleIdString.pipe(Schema.brand("RuleId"));
export type RuleId = typeof RuleId.Type;

export const ScheduleId = prefixedPattern("sch_", ULID_PATTERN).pipe(Schema.brand("ScheduleId"));
export type ScheduleId = typeof ScheduleId.Type;

export const BindingIdString = prefixedPattern("bnd_", ULID_PATTERN);
export const BindingId = BindingIdString.pipe(Schema.brand("BindingId"));
export type BindingId = typeof BindingId.Type;
export type ChannelBindingId = BindingId;

export const InboxRowId = prefixedPattern("inb_", ULID_PATTERN).pipe(Schema.brand("InboxRowId"));
export type InboxRowId = typeof InboxRowId.Type;

export const OutboundMessageIdString = prefixedPattern("out_", ULID_PATTERN);
export const OutboundMessageId = OutboundMessageIdString.pipe(Schema.brand("OutboundMessageId"));
export type OutboundMessageId = typeof OutboundMessageId.Type;

export const ChannelAttachmentIdString = prefixedPattern("cat_", ULID_PATTERN);
export const ChannelAttachmentId = ChannelAttachmentIdString.pipe(
	Schema.brand("ChannelAttachmentId"),
);
export type ChannelAttachmentId = typeof ChannelAttachmentId.Type;

export const CapabilityConfigurationId = prefixedPattern("ccr_", ULID_PATTERN).pipe(
	Schema.brand("CapabilityConfigurationId"),
);
export type CapabilityConfigurationId = typeof CapabilityConfigurationId.Type;

export const ErrandId = prefixedPattern("er_", ULID_PATTERN).pipe(Schema.brand("ErrandId"));
export type ErrandId = typeof ErrandId.Type;

export const OpenLoopId = prefixedPattern("ol_", ULID_PATTERN).pipe(Schema.brand("OpenLoopId"));
export type OpenLoopId = typeof OpenLoopId.Type;

export const ActionRecordId = prefixedPattern("ar_", ULID_PATTERN).pipe(
	Schema.brand("ActionRecordId"),
);
export type ActionRecordId = typeof ActionRecordId.Type;

export const PurchaseEnvelopeId = prefixedPattern("pe_", ULID_PATTERN).pipe(
	Schema.brand("PurchaseEnvelopeId"),
);
export type PurchaseEnvelopeId = typeof PurchaseEnvelopeId.Type;

export const OwnerRuleIdString = prefixedPattern("rs_", ULID_PATTERN);
export const OwnerRuleId = OwnerRuleIdString.pipe(Schema.brand("OwnerRuleId"));
export type OwnerRuleId = typeof OwnerRuleId.Type;

export const PreauthorisationIdString = prefixedPattern("pa_", ULID_PATTERN);
export const PreauthorisationId = PreauthorisationIdString.pipe(Schema.brand("PreauthorisationId"));
export type PreauthorisationId = typeof PreauthorisationId.Type;

export const StopBudgetIdString = prefixedPattern("cap_", ULID_PATTERN);
export const StopBudgetId = StopBudgetIdString.pipe(Schema.brand("StopBudgetId"));
export type StopBudgetId = typeof StopBudgetId.Type;

export const SecretHandleIdString = prefixedPattern("sh_", ULID_PATTERN);
export const SecretHandleId = SecretHandleIdString.pipe(Schema.brand("SecretHandleId"));
export type SecretHandleId = typeof SecretHandleId.Type;

export const AppInstanceId = prefixedPattern("app_", ULID_PATTERN).pipe(
	Schema.brand("AppInstanceId"),
);
export type AppInstanceId = typeof AppInstanceId.Type;

export const ReviewIdString = prefixedPattern("rev_", ULID_PATTERN);
export const ReviewId = ReviewIdString.pipe(Schema.brand("ReviewId"));
export type ReviewId = typeof ReviewId.Type;

export const SpaceId = prefixedPattern("spc_", SPACE_SUFFIX_PATTERN).pipe(Schema.brand("SpaceId"));
export type SpaceId = typeof SpaceId.Type;

export const StreamId = Schema.String.pipe(
	Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	Schema.brand("StreamId"),
);
export type StreamId = typeof StreamId.Type;

export const ConversationId = PositiveInt.pipe(Schema.brand("ConversationId"));
export type ConversationId = typeof ConversationId.Type;

export const EntryId = PositiveInt.pipe(Schema.brand("EntryId"));
export type EntryId = typeof EntryId.Type;

export const TaskId = PositiveInt.pipe(Schema.brand("TaskId"));
export type TaskId = typeof TaskId.Type;

export const SubmissionId = PositiveInt.pipe(Schema.brand("SubmissionId"));
export type SubmissionId = typeof SubmissionId.Type;

export const DocumentId = PositiveInt.pipe(Schema.brand("DocumentId"));
export type DocumentId = typeof DocumentId.Type;

export const ROOT_CONVERSATION_ID: ConversationId = Schema.decodeSync(ConversationId)(1);

export const idSchemas = {
	acct_: AccountId,
	p_: PrincipalId,
	host_: HostId,
	thr_: ThreadId,
	int_: InteractionId,
	proj_: ProjectId,
	st_: StaffId,
	ri_: RoleInstanceId,
	wi_: WorkItemId,
	dec_: DecisionId,
	ev_: EventId,
	eg_: EventGroupId,
	eb_: BatchId,
	mig_: MigrationId,
	rnr_: RunnerInstanceId,
	dmn_: DaemonInstanceId,
	cmd_: CommandId,
	ws_: WorkspaceId,
	sbx_: SandboxId,
	upd_: UpdateId,
	kpr_: KeeperId,
	prof_: InferenceProfileId,
	ses_: SessionId,
	att_: SignInAttemptId,
	cl_: CredentialLeaseId,
	pl_: PlanLeaseId,
	ntf_: NotificationId,
	msg_: MessageId,
	hk_: HookId,
	src_: EventSourceId,
	rl_: RuleId,
	sch_: ScheduleId,
	bnd_: BindingId,
	inb_: InboxRowId,
	out_: OutboundMessageId,
	cat_: ChannelAttachmentId,
	ccr_: CapabilityConfigurationId,
	er_: ErrandId,
	ol_: OpenLoopId,
	ar_: ActionRecordId,
	pe_: PurchaseEnvelopeId,
	rs_: OwnerRuleId,
	pa_: PreauthorisationId,
	cap_: StopBudgetId,
	sh_: SecretHandleId,
	app_: AppInstanceId,
	rev_: ReviewId,
	spc_: SpaceId,
} as const;

export type IdPrefix = keyof typeof idSchemas;
export type Id<P extends IdPrefix> = (typeof idSchemas)[P]["Type"];
