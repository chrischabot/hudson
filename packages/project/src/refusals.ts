import type { JsonObject } from "@hudson/protocol/canonical";
import {
	PROJECT_REFUSAL_CODES,
	type ProjectRefusalCode,
	ProjectRefusalError,
} from "@hudson/protocol/errors";

interface RefusalCatalogEntry {
	readonly code: ProjectRefusalCode;
	readonly behaviour: "show-blocker-and-next-action";
	readonly docsAnchor: `project/refusals#${ProjectRefusalCode}`;
	readonly defaultDetail: string;
	readonly remedy: string;
	readonly suppliesCurrent: boolean;
	readonly suppliesSchema: boolean;
}

export interface ProjectRefusalReceipt {
	readonly status: "refused";
	readonly code: ProjectRefusalCode;
	readonly detail: string;
	readonly remedy: string;
	readonly behaviour: "show-blocker-and-next-action";
	readonly docsAnchor: `project/refusals#${ProjectRefusalCode}`;
	readonly current?: JsonObject;
	readonly schema?: JsonObject;
	readonly details?: JsonObject;
}

const REFUSAL_METADATA: Readonly<
	Record<
		ProjectRefusalCode,
		{
			readonly defaultDetail: string;
			readonly remedy: string;
			readonly suppliesCurrent?: boolean;
			readonly suppliesSchema?: boolean;
		}
	>
> = {
	account_scope: {
		defaultDetail: "This operation applies only to the account scope.",
		remedy: "Route the operation to the account home rather than a project home.",
	},
	ambiguous_project: {
		defaultDetail: "Multiple projects match the supplied reference.",
		remedy: "Specify the exact projectId from the account directory.",
	},
	area_conflict: {
		defaultDetail: "Another active seat already owns the requested area.",
		remedy: "Release or transfer the conflicting area claim before assigning it.",
		suppliesCurrent: true,
	},
	area_unclaimed: {
		defaultDetail: "The requested area is not currently claimed by the seat.",
		remedy: "Claim the area for the seat before updating or releasing it.",
		suppliesCurrent: true,
	},
	cannot_wait: {
		defaultDetail: "The caller cannot park on this wait condition.",
		remedy: "Choose a valid decision, review, or dependency wait condition.",
	},
	cascade_depth: {
		defaultDetail: "Delegation or consultation cascade depth exceeded the allowed limit.",
		remedy: "Resolve the request directly at this level instead of delegating further.",
	},
	channel_exists: {
		defaultDetail: "A channel with that identifier already exists.",
		remedy: "Use the existing channel binding or select a distinct identifier.",
		suppliesCurrent: true,
	},
	channel_unavailable: {
		defaultDetail: "The target channel is unavailable for delivery.",
		remedy: "Verify the channel binding health or choose another authorized destination.",
	},
	closed_work_item: {
		defaultDetail: "The work item is already closed and cannot accept further mutations.",
		remedy: "Open a follow-up work item or inspect the closed work item revision.",
		suppliesCurrent: true,
	},
	conflict: {
		defaultDetail: "The operation conflicts with current project state.",
		remedy: "Read the latest project snapshot and retry against the current state.",
		suppliesCurrent: true,
	},
	consultation_closed: {
		defaultDetail: "The consultation round has already closed.",
		remedy: "Read the recorded consultation outcome or open a new round if allowed.",
		suppliesCurrent: true,
	},
	consultation_operation: {
		defaultDetail: "This operation is not valid during a consultation.",
		remedy: "Use the consultation-specific post or close operation instead.",
	},
	consultation_pending: {
		defaultDetail: "A consultation round is already open for this decision.",
		remedy: "Collect remaining positions or close the active consultation round first.",
		suppliesCurrent: true,
	},
	consultation_round: {
		defaultDetail: "The supplied consultation round does not match the active round.",
		remedy: "Read the active consultation round number and retry.",
		suppliesCurrent: true,
	},
	contribute_without_owner: {
		defaultDetail: "A contributor cannot act on an unowned area or work item.",
		remedy: "Assign an owner for the area or work item before contributing.",
	},
	decision_changed: {
		defaultDetail: "The referenced decision changed since it was read.",
		remedy: "Read the updated decision revision and resubmit.",
		suppliesCurrent: true,
	},
	decision_closed: {
		defaultDetail: "The decision is already closed.",
		remedy: "Inspect the final decision outcome or file a superseding decision.",
		suppliesCurrent: true,
	},
	duplicate_finding: {
		defaultDetail: "An identical review finding has already been recorded.",
		remedy: "Reference the existing finding identifier instead of creating a duplicate.",
		suppliesCurrent: true,
	},
	duty_evidence_mismatch: {
		defaultDetail: "Supplied duty evidence does not match the duty's required evidence contract.",
		remedy: "Attach evidence matching the duty's declared kind and prefix.",
		suppliesCurrent: true,
	},
	fails_hiring_test: {
		defaultDetail: "The proposed seat failed hiring validation checks.",
		remedy: "Fix the role profile, area ownership, or charter alignment and retry.",
	},
	forgotten_source: {
		defaultDetail: "The referenced memory source was hard-forgotten and is excluded.",
		remedy: "Do not re-ingest forgotten material; use an authorized active source.",
	},
	goal_required: {
		defaultDetail: "A non-empty project goal is required.",
		remedy: "Provide a concise goal statement describing the desired project outcome.",
		suppliesSchema: true,
	},
	handover_closed: {
		defaultDetail: "The handover record is already closed.",
		remedy: "Read the closed handover record or start a new replacement if needed.",
		suppliesCurrent: true,
	},
	host_unavailable: {
		defaultDetail: "The target host is unavailable or unreachable.",
		remedy: "Wait for the host to reconnect or select an available target host.",
	},
	idempotency_conflict: {
		defaultDetail:
			"A request with this idempotency key already ran with different caller or payload.",
		remedy: "Use a new requestId for distinct inputs or replay the original request unchanged.",
		suppliesCurrent: true,
	},
	imperative: {
		defaultDetail: "An imperative instruction cannot bypass the required owner decision.",
		remedy: "Submit the change as a proposal or decision card for approval.",
	},
	inactive_area: {
		defaultDetail: "The referenced area is inactive.",
		remedy: "Reactivate the area or select an active area.",
		suppliesCurrent: true,
	},
	inactive_assignee: {
		defaultDetail: "The target assignee seat is not active.",
		remedy: "Assign the work item to an active seat or resume the seat first.",
		suppliesCurrent: true,
	},
	inactive_command: {
		defaultDetail: "The referenced bus command is no longer active.",
		remedy: "Inspect the command's terminal state before issuing a new command.",
		suppliesCurrent: true,
	},
	inactive_staff: {
		defaultDetail: "The referenced staff seat is not active.",
		remedy: "Activate, resume, or reinstate the seat before performing this action.",
		suppliesCurrent: true,
	},
	incomplete_handover: {
		defaultDetail: "The handover artifact is missing required fields.",
		remedy: "Provide the complete handover summary, open work, and artifact reference.",
	},
	invalid_area: {
		defaultDetail: "The supplied area definition is invalid.",
		remedy: "Provide a valid non-empty area name within length bounds.",
		suppliesSchema: true,
	},
	invalid_area_lease: {
		defaultDetail: "The area lease parameters or ownership are invalid.",
		remedy: "Verify the owning seat and lease duration before retrying.",
	},
	invalid_args: {
		defaultDetail: "Operation arguments failed schema validation.",
		remedy: "Correct the payload fields to match the operation schema and retry.",
		suppliesSchema: true,
	},
	invalid_deadline: {
		defaultDetail: "The supplied deadline is invalid or in the past.",
		remedy: "Supply a valid future timestamp or working-day deadline.",
		suppliesSchema: true,
	},
	invalid_decision: {
		defaultDetail: "The decision payload is malformed or violates policy.",
		remedy: "Provide a valid question, options, and authority scope.",
		suppliesSchema: true,
	},
	invalid_domain: {
		defaultDetail: "The specified domain identifier is invalid.",
		remedy: "Provide a valid RFC domain name.",
		suppliesSchema: true,
	},
	invalid_expected: {
		defaultDetail: "The expected version or state precondition is malformed.",
		remedy: "Supply a non-negative integer expected version from the latest read.",
		suppliesSchema: true,
	},
	invalid_goal: {
		defaultDetail: "The supplied project goal is invalid.",
		remedy: "Provide a valid non-empty goal within the allowed character limit.",
		suppliesSchema: true,
	},
	invalid_grant: {
		defaultDetail:
			"The caller's signed grant is invalid, expired, or unauthorized for this operation.",
		remedy: "Re-authenticate or request a valid scoped grant for the operation.",
	},
	invalid_handover: {
		defaultDetail: "The handover payload is invalid.",
		remedy: "Supply valid handover metadata matching the active replacement.",
		suppliesSchema: true,
	},
	invalid_handover_recipient: {
		defaultDetail: "The specified handover recipient does not match the successor seat.",
		remedy: "Target the reserved successor seat generation for this handover.",
		suppliesCurrent: true,
	},
	invalid_headline: {
		defaultDetail: "The status report headline is missing or violates formatting rules.",
		remedy: "Provide a concise, single-line factual headline.",
		suppliesSchema: true,
	},
	invalid_incident_key: {
		defaultDetail: "The incident key format is invalid.",
		remedy: "Use a stable non-empty incident key matching the project convention.",
		suppliesSchema: true,
	},
	invalid_interaction: {
		defaultDetail: "The interaction identifier or state is invalid.",
		remedy: "Read the open interaction state and retry with a valid interactionId.",
		suppliesCurrent: true,
	},
	invalid_memory: {
		defaultDetail: "The memory write payload is invalid.",
		remedy: "Ensure category, subject, text, and code-point limits are valid.",
		suppliesSchema: true,
	},
	invalid_option: {
		defaultDetail: "The selected decision option is not among the declared options.",
		remedy: "Choose one of the valid option keys listed on the decision.",
		suppliesCurrent: true,
	},
	invalid_origin: {
		defaultDetail: "The declared message or event origin is invalid.",
		remedy: "Provide a valid authenticated origin descriptor.",
	},
	invalid_patch: {
		defaultDetail: "The supplied patch cannot be applied cleanly.",
		remedy: "Inspect the current revision and supply a valid patch.",
		suppliesSchema: true,
	},
	invalid_replacement: {
		defaultDetail: "The seat replacement parameters are invalid.",
		remedy: "Ensure the seat is active and specify a valid replacement reason and successor.",
		suppliesCurrent: true,
	},
	invalid_repo_path: {
		defaultDetail: "The repository path escapes the workspace root or is invalid.",
		remedy: "Supply a normalized relative path inside the repository root.",
	},
	invalid_review: {
		defaultDetail: "The review submission is invalid or self-reviewed.",
		remedy: "Submit an independent review with a valid disposition and evidence.",
	},
	invalid_role: {
		defaultDetail: "The specified role definition or template is invalid.",
		remedy: "Use one of the 17 authored roles or a validated custom role template.",
		suppliesSchema: true,
	},
	invalid_scope: {
		defaultDetail: "The requested memory or operation scope is invalid.",
		remedy: "Specify an authorized account or project scope identifier.",
	},
	invalid_sequence: {
		defaultDetail: "The supplied sequence number is invalid or out of order.",
		remedy: "Read the current head sequence and retry.",
		suppliesCurrent: true,
	},
	invalid_time: {
		defaultDetail: "The supplied timestamp or timezone is invalid.",
		remedy: "Provide a valid epoch millisecond timestamp and IANA timezone.",
		suppliesSchema: true,
	},
	invalid_transition: {
		defaultDetail: "The requested state transition is not permitted from the current state.",
		remedy: "Read the current entity state and follow the allowed lifecycle transition.",
		suppliesCurrent: true,
	},
	maintenance_only: {
		defaultDetail: "This operation is restricted to scheduled maintenance actors.",
		remedy: "Allow the maintenance scheduler or owner-authorized maintenance job to run it.",
	},
	manager_recipient: {
		defaultDetail: "This message type cannot target the Manager directly.",
		remedy: "Use the designated staff report or decision path when communicating with the Manager.",
	},
	message_too_long: {
		defaultDetail: "The message body exceeds the maximum allowed byte or character limit.",
		remedy: "Shorten the message or store details in a living document and link it.",
	},
	missing_charter: {
		defaultDetail: "The project has no active charter.",
		remedy: "Provision or set the project charter before running this operation.",
	},
	missing_decision: {
		defaultDetail: "A required prior decision is missing.",
		remedy: "Record or link the required decision before proceeding.",
	},
	missing_evidence: {
		defaultDetail: "Required verifiable evidence is missing.",
		remedy: "Attach verifiable evidence entries before marking the work done or closing it.",
	},
	missing_goal: {
		defaultDetail: "The project does not have a defined goal.",
		remedy: "Set the project goal first.",
	},
	missing_handover: {
		defaultDetail: "No handover record exists for this seat replacement.",
		remedy: "Create the handover record before completing seat replacement.",
	},
	missing_handover_artifact: {
		defaultDetail: "The handover requires an attached artifact reference.",
		remedy: "Attach the frozen handover artifact before submitting.",
	},
	missing_lineage: {
		defaultDetail: "Required source lineage is missing from the memory write.",
		remedy: "Include the verified source thread, entry, or tool provenance.",
	},
	missing_repository: {
		defaultDetail: "The project has no configured repository.",
		remedy: "Bind a repository to the project before performing workspace operations.",
	},
	missing_thread: {
		defaultDetail: "The referenced thread does not exist or is not bound.",
		remedy: "Reserve or bind the thread before sending commands or work.",
	},
	not_asker: {
		defaultDetail: "Only the original asker may withdraw or update this decision.",
		remedy: "Have the original asker or owner perform the update.",
	},
	not_consulted: {
		defaultDetail: "The caller is not a listed participant in this consultation.",
		remedy: "Only seats invited to the consultation round may post a position.",
	},
	not_due: {
		defaultDetail: "The duty or scheduled slot is not yet due.",
		remedy: "Wait until the scheduled due window before triggering execution.",
		suppliesCurrent: true,
	},
	not_found: {
		defaultDetail: "The requested resource was not found or is not visible to this caller.",
		remedy: "Verify the identifier and caller audience.",
	},
	not_retired: {
		defaultDetail: "Only a retired seat may be reinstated or archived.",
		remedy: "Retire the seat first or inspect its current lifecycle state.",
		suppliesCurrent: true,
	},
	not_reviewing: {
		defaultDetail: "The work item is not currently in review.",
		remedy: "Submit the work item for review before recording findings or dispositions.",
		suppliesCurrent: true,
	},
	notes_too_long: {
		defaultDetail: "Working notes exceed the 32,000-code-point limit.",
		remedy: "Trim working notes to 32,000 code points or move durable facts to memory.",
	},
	one_recipient: {
		defaultDetail: "This operation requires exactly one recipient.",
		remedy: "Specify a single recipient seat or thread identifier.",
	},
	out_of_scope: {
		defaultDetail: "The target resource lies outside the caller's authorized scope.",
		remedy: "Operate within your granted project or request cross-project read access.",
	},
	owner_constraint: {
		defaultDetail: "The operation violates an explicit owner constraint.",
		remedy: "Adjust the proposal to respect owner constraints or ask the owner for an exception.",
	},
	owner_limit: {
		defaultDetail: "The operation exceeds an owner-configured seat, budget, or rate limit.",
		remedy: "Stay within the configured limit or ask the owner to raise it.",
		suppliesCurrent: true,
	},
	peer_request_only: {
		defaultDetail: "This bus message kind is restricted to peer-to-peer requests.",
		remedy: "Use the standard assignment or report channel instead.",
	},
	position_already_posted: {
		defaultDetail: "This participant has already posted a position for the current round.",
		remedy: "Wait for the consultation round to close or read the posted position.",
		suppliesCurrent: true,
	},
	positions_pending: {
		defaultDetail: "Required consultation positions have not all been received.",
		remedy: "Wait for remaining consulted seats to respond or force-close after deadline.",
		suppliesCurrent: true,
	},
	post_too_long: {
		defaultDetail: "The board post exceeds the maximum length.",
		remedy: "Condense the post or attach a living document for full details.",
	},
	project_deleted: {
		defaultDetail: "The project has been deleted.",
		remedy: "Recover the project within the 30-day recovery window or target an active project.",
		suppliesCurrent: true,
	},
	quote_mismatch: {
		defaultDetail: "The quoted text does not match the referenced source entry.",
		remedy: "Quote the exact verbatim span from the source entry.",
	},
	reinstate_expired: {
		defaultDetail: "The reinstatement window for this retired seat has expired.",
		remedy: "Propose and onboard a new seat instead of reinstating.",
		suppliesCurrent: true,
	},
	review_pending: {
		defaultDetail: "An independent review is still pending on this work item.",
		remedy: "Complete the pending review before closing or accepting the work item.",
		suppliesCurrent: true,
	},
	role_never_store: {
		defaultDetail: "The content matches a category forbidden by this role's never-store policy.",
		remedy: "Remove restricted fields before saving to standing memory.",
	},
	role_path_taken: {
		defaultDetail: "Another role already owns that exclusive path or namespace.",
		remedy: "Choose a non-overlapping path or coordinate ownership transfer.",
		suppliesCurrent: true,
	},
	run_identity_mismatch: {
		defaultDetail: "The supplied run identity does not match the active pinned run.",
		remedy: "Submit receipts using the exact runId pinned on the assignment.",
		suppliesCurrent: true,
	},
	run_required: {
		defaultDetail: "An active run identity is required for this operation.",
		remedy: "Provide the active runId associated with the executing turn.",
	},
	scope_unavailable: {
		defaultDetail: "The requested memory scope is unavailable or revoked.",
		remedy: "Check scope authorization and home availability before retrying.",
	},
	seat_closed: {
		defaultDetail: "The staff seat is permanently archived or rejected.",
		remedy: "Propose a new seat rather than mutating a closed seat.",
		suppliesCurrent: true,
	},
	secret_rejected: {
		defaultDetail: "Secret or credential material was detected and rejected.",
		remedy: "Strip credentials and secrets before persisting memory, posts, or reports.",
	},
	sensitive_preference: {
		defaultDetail: "Sensitive personal preferences require owner-private scope and authority.",
		remedy: "Write sensitive personal details to owner_private memory via an authorized seat.",
	},
	setup_applied: {
		defaultDetail: "The project setup plan has already been applied.",
		remedy: "Make further staffing changes via standard staff lifecycle operations.",
		suppliesCurrent: true,
	},
	setup_closed: {
		defaultDetail: "The project setup plan is closed and can no longer be edited.",
		remedy: "Inspect the applied setup plan or submit a standard change.",
		suppliesCurrent: true,
	},
	source_required: {
		defaultDetail: "A verified source reference is required.",
		remedy: "Attach the source thread, event, or document identifier.",
	},
	source_unavailable: {
		defaultDetail: "The referenced source is unavailable or offline.",
		remedy: "Retry once the source is reachable or inspect partial results.",
	},
	staff_thread_unavailable: {
		defaultDetail: "The staff member's thread is not ready or reachable.",
		remedy: "Wait for thread provisioning or replacement before delivering work.",
	},
	stale_acceptance: {
		defaultDetail: "The acceptance targets an outdated work revision.",
		remedy: "Read the latest Manager-closed work revision and re-confirm acceptance.",
		suppliesCurrent: true,
	},
	stale_context: {
		defaultDetail: "The caller acted on a stale context epoch or snapshot.",
		remedy: "Refresh the project snapshot and retry with the current revision.",
		suppliesCurrent: true,
	},
	stale_duty_evidence: {
		defaultDetail: "The duty evidence predates the current duty period.",
		remedy: "Produce fresh evidence for the active duty period.",
		suppliesCurrent: true,
	},
	stale_evidence: {
		defaultDetail: "The attached evidence targets a superseded revision.",
		remedy: "Attach evidence verified against the current revision.",
		suppliesCurrent: true,
	},
	stale_grant: {
		defaultDetail: "The caller's grant generation or epoch has been superseded.",
		remedy: "Fetch a fresh grant for the current seat generation and home epoch.",
		suppliesCurrent: true,
	},
	stale_handover: {
		defaultDetail: "The handover version is stale.",
		remedy: "Read the latest handover record and retry.",
		suppliesCurrent: true,
	},
	stale_review: {
		defaultDetail: "The review targets a superseded work revision.",
		remedy: "Re-review the current head revision of the work item.",
		suppliesCurrent: true,
	},
	stale_revision: {
		defaultDetail: "The supplied revision does not match the current head revision.",
		remedy: "Read the current revision returned in current and retry.",
		suppliesCurrent: true,
	},
	stale_source: {
		defaultDetail: "The source cursor or watermark is behind the committed source head.",
		remedy: "Advance the source watermark from the latest read and retry.",
		suppliesCurrent: true,
	},
	stale_state: {
		defaultDetail: "The entity state changed since it was observed.",
		remedy: "Inspect the current entity state and choose a valid transition.",
		suppliesCurrent: true,
	},
	stale_version: {
		defaultDetail: "The expected row version does not match the stored version.",
		remedy: "Read the current row returned in current and retry with its version.",
		suppliesCurrent: true,
	},
	subject_exists: {
		defaultDetail: "An active memory item with the same subject already exists in this scope.",
		remedy: "Edit or append to the existing memory entry instead of creating a duplicate.",
		suppliesCurrent: true,
	},
	target_required: {
		defaultDetail: "A target project, host, or recipient is required.",
		remedy: "Specify the target identifier explicitly.",
		suppliesSchema: true,
	},
	text_too_long: {
		defaultDetail:
			"The text exceeds the maximum allowed code-point limit (1,024 for memory items).",
		remedy: "Condense the text or store extended material in a linked wiki page or document.",
	},
	unassigned_work: {
		defaultDetail: "The work item has no assigned seat.",
		remedy: "Assign an active seat before requesting execution or progress updates.",
		suppliesCurrent: true,
	},
	unknown_acceptance: {
		defaultDetail: "The referenced acceptance record does not exist.",
		remedy: "Inspect the work item's acceptance list for a valid acceptanceId.",
	},
	unknown_area_claim: {
		defaultDetail: "The referenced area claim does not exist.",
		remedy: "List active area claims before attempting to modify or release one.",
	},
	unknown_board_thread: {
		defaultDetail: "The referenced board thread does not exist.",
		remedy: "Create the board thread or verify the thread identifier.",
	},
	unknown_command: {
		defaultDetail: "The referenced bus command does not exist.",
		remedy: "Verify the commandId from the project snapshot.",
	},
	unknown_decision: {
		defaultDetail: "The referenced decision does not exist.",
		remedy: "Verify the decisionId from the project snapshot.",
	},
	unknown_duty: {
		defaultDetail: "The referenced duty does not exist.",
		remedy: "Verify the dutyId on the seat or project.",
	},
	unknown_evidence: {
		defaultDetail: "The referenced evidence record does not exist.",
		remedy: "Verify the evidenceId or attach the evidence first.",
	},
	unknown_finding: {
		defaultDetail: "The referenced review finding does not exist.",
		remedy: "Read the review record to obtain valid finding identifiers.",
	},
	unknown_message: {
		defaultDetail: "The referenced bus message does not exist.",
		remedy: "Verify the messageId from the project bus.",
	},
	unknown_message_cause: {
		defaultDetail: "The referenced message cause does not exist.",
		remedy: "Provide the original committed message or request cause.",
	},
	unknown_operation: {
		defaultDetail: "The requested operation is not registered in the project catalogue.",
		remedy: "Check the supported operation names in the project catalogue.",
	},
	unknown_owner_decision: {
		defaultDetail: "The referenced owner decision does not exist.",
		remedy: "Read the Needs You queue for valid open owner decision identifiers.",
	},
	unknown_project: {
		defaultDetail: "The referenced project does not exist.",
		remedy: "Read the account directory for valid project identifiers.",
	},
	unknown_recommendation: {
		defaultDetail: "The referenced recommendation does not exist.",
		remedy: "Read the decision or report to locate a valid recommendationId.",
	},
	unknown_run_thread: {
		defaultDetail: "The referenced run thread does not exist.",
		remedy: "Verify the threadId from active staff or affiliated workers.",
	},
	unknown_seat: {
		defaultDetail: "The referenced staff seat does not exist.",
		remedy: "List project seats to obtain a valid seatId.",
	},
	unknown_setup_plan: {
		defaultDetail: "The referenced setup plan does not exist.",
		remedy: "Verify the setupPlanId on the project.",
	},
	unknown_staff: {
		defaultDetail: "The referenced staff member does not exist.",
		remedy: "List active project staff to obtain a valid staffId.",
	},
	unknown_template: {
		defaultDetail: "The referenced role template does not exist.",
		remedy: "Choose one of the registered role template identifiers.",
	},
	unknown_work_item: {
		defaultDetail: "The referenced work item does not exist.",
		remedy: "List project work items to obtain a valid workItemId.",
	},
	unobserved_head: {
		defaultDetail: "The caller has not observed the latest committed head.",
		remedy: "Read the latest project snapshot before applying a head-dependent change.",
		suppliesCurrent: true,
	},
	unresolved_caveat: {
		defaultDetail: "An unresolved review caveat blocks closure.",
		remedy: "Address or explicitly accept the caveat before closing the work item.",
		suppliesCurrent: true,
	},
	update_too_detailed: {
		defaultDetail:
			"The owner status update contains low-level implementation detail or exceeds structure bounds.",
		remedy: "Lead with outcome, trade-off, and recommendation without raw internal jargon.",
	},
	update_too_long: {
		defaultDetail: "The status update prose exceeds the 120-word owner-update budget.",
		remedy: "Keep owner-facing status prose to 120 words or fewer and link details in evidence.",
	},
	use_operation: {
		defaultDetail: "Use the dedicated typed operation for this mutation.",
		remedy: "Invoke the specific catalogue operation instead of a generic update.",
	},
	work_not_delivered: {
		defaultDetail: "The work item has not been delivered for review or acceptance.",
		remedy: "Deliver the completed work with evidence before requesting review or acceptance.",
		suppliesCurrent: true,
	},
	working_state: {
		defaultDetail: "The entity is currently in an active working state that forbids this action.",
		remedy: "Wait for the active run to settle or pause it before retrying.",
		suppliesCurrent: true,
	},
	wrong_assignee: {
		defaultDetail: "The caller is not the assigned seat for this work item.",
		remedy: "Have the assigned seat submit the update or reassign the work item first.",
		suppliesCurrent: true,
	},
	wrong_command_target: {
		defaultDetail: "The bus command targets a different seat or thread.",
		remedy: "Send the command to the intended target seat or thread.",
	},
	wrong_home: {
		defaultDetail: "This home does not currently own the requested project or epoch.",
		remedy: "Refresh the account directory and route the request to the authoritative home host.",
		suppliesCurrent: true,
	},
	wrong_message_type: {
		defaultDetail: "The message type is incompatible with the target operation or channel.",
		remedy: "Send a message matching the expected bus message type.",
	},
	wrong_seat: {
		defaultDetail: "The caller's seat does not have authority for this operation.",
		remedy:
			"Invoke the operation from the authorized seat (owner, Chief, Manager, or assigned staff).",
	},
};

export const PROJECT_REFUSAL_CATALOG: readonly RefusalCatalogEntry[] = Object.freeze(
	PROJECT_REFUSAL_CODES.map((code) => {
		const meta = REFUSAL_METADATA[code];
		return Object.freeze({
			code,
			behaviour: "show-blocker-and-next-action" as const,
			docsAnchor: `project/refusals#${code}` as const,
			defaultDetail: meta.defaultDetail,
			remedy: meta.remedy,
			suppliesCurrent: meta.suppliesCurrent === true,
			suppliesSchema: meta.suppliesSchema === true,
		});
	}),
);

const PROJECT_REFUSAL_MAP: ReadonlyMap<ProjectRefusalCode, RefusalCatalogEntry> = new Map(
	PROJECT_REFUSAL_CATALOG.map((entry) => [entry.code, entry]),
);

function getRefusalCatalogEntry(code: ProjectRefusalCode): RefusalCatalogEntry {
	const entry = PROJECT_REFUSAL_MAP.get(code);
	if (entry === undefined) {
		throw new Error(`Unregistered refusal code: ${String(code)}`);
	}
	return entry;
}

interface MakeRefusalOptions {
	readonly detail?: string;
	readonly remedy?: string;
	readonly current?: JsonObject;
	readonly schema?: JsonObject;
	readonly details?: JsonObject;
}

export function makeProjectRefusal(
	code: ProjectRefusalCode,
	options: MakeRefusalOptions = {},
): ProjectRefusalReceipt {
	const entry = getRefusalCatalogEntry(code);
	return {
		status: "refused",
		code,
		detail: options.detail ?? entry.defaultDetail,
		remedy: options.remedy ?? entry.remedy,
		behaviour: entry.behaviour,
		docsAnchor: entry.docsAnchor,
		...(options.current !== undefined ? { current: options.current } : {}),
		...(options.schema !== undefined ? { schema: options.schema } : {}),
		...(options.details !== undefined ? { details: options.details } : {}),
	};
}

export function toProjectRefusalError(receipt: ProjectRefusalReceipt): ProjectRefusalError {
	return new ProjectRefusalError({
		code: receipt.code,
		message: receipt.detail,
		nextAction: receipt.remedy,
		details: {
			behaviour: receipt.behaviour,
			docsAnchor: receipt.docsAnchor,
			...(receipt.current !== undefined ? { current: receipt.current } : {}),
			...(receipt.schema !== undefined ? { schema: receipt.schema } : {}),
			...(receipt.details !== undefined ? receipt.details : {}),
		},
	});
}

export class RefusalSignal extends Error {
	readonly receipt: ProjectRefusalReceipt;
	constructor(code: ProjectRefusalCode, options: MakeRefusalOptions = {}) {
		const receipt = makeProjectRefusal(code, options);
		super(receipt.detail);
		this.name = "RefusalSignal";
		this.receipt = receipt;
	}
}
