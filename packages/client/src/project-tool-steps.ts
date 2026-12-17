type Rec = Readonly<Record<string, unknown>>;

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const brief = (text: string) => {
	const line =
		text
			.split("\n")
			.find((part) => part.trim().length > 0)
			?.trim() ?? "";
	return line.length > 80 ? `“${line.slice(0, 80).trimEnd()}…”` : `“${line}”`;
};
const DOCUMENTS: Readonly<Record<string, string>> = {
	prd_update: "the plan",
	goal_update: "the project goals",
	checklist_update: "the project checklist",
};
const DISPOSITIONS: Readonly<Record<string, string>> = {
	accepted: "Hudson accepted the mission and handed it to Backstage Ops.",
	duplicate: "This mission was already running, so Hudson did not start it twice.",
	obsolete: "The mission had already moved on, so nothing changed.",
	settled: "The mission had already finished.",
	cancelled: "The mission is cancelled.",
};

export function projectToolTitle(name: string, input: Rec | undefined): string | undefined {
	const terms = input?.terms;
	switch (name) {
		case "mission_dispatch": {
			const goal = typeof terms === "object" && terms !== null ? str((terms as Rec).brief) : "";
			return goal ? `Started a mission: ${brief(goal)}` : "Started a mission";
		}
		case "mission_steer":
			return str(input?.brief)
				? `Sent new directions to a mission: ${brief(str(input?.brief))}`
				: "Sent new directions to a mission";
		case "mission_cancel":
			return "Stopped a mission";
		case "work_find":
			return str(input?.query)
				? `Looked for work about ${brief(str(input?.query))}`
				: "Looked through current work";
		case "board_read":
			return str(input?.digest) ? "Looked at a picture" : "Looked at the board";
		case "board_edit":
			return str(input?.sketch)
				? `Drew ${brief(str(input?.label) || "a sketch")}`
				: input?.undo === true || str(input?.remove)
					? "Took something off the board"
					: str(input?.note)
						? `Left a note: ${brief(str(input?.note))}`
						: "Added to the board";
		case "picture_make":
			return `Made a picture: ${brief(str(input?.label) || "Study")}`;
		case "brief_update":
			return str(input?.place)
				? `Updated your brief: ${brief(str(input?.place))}`
				: "Updated your brief";
		case "plan_page":
			return str(input?.passageId) && str(input?.detail)
				? "Suggested a change to your plan"
				: "Read the plan";
		case "work_message":
			return input?.withdraw === true
				? "Dropped a question"
				: `${input?.askId === undefined ? "Asked" : "Answered"} another mission: ${brief(str(input?.text))}`;
		case "mission_settle":
			return "Sent the mission report to the project manager";
		case "staff_hire":
			return `Hired a ${
				str(input?.title) ||
				str(input?.roleId)
					.replace(/^custom:/u, "")
					.replace(/[-_]+/gu, " ") ||
				"specialist"
			}`;
		case "staff_charter_update":
			return "Updated a specialist's charter";
		case "prd_update":
		case "goal_update":
		case "checklist_update":
			return `Updated ${DOCUMENTS[name]}`;
		case "owner_status_update":
			return str(input?.headline)
				? `Sent you a status update: ${brief(str(input?.headline))}`
				: "Sent you a status update";
		case "requested_briefing":
			return "Sent the briefing you asked for";
		case "decision_propose":
			return str(input?.detail).includes('"settledBy"')
				? `Settled for you: ${brief(str(input?.question))}`
				: str(input?.question)
					? `Asked you: ${brief(str(input?.question))}`
					: "Asked for your decision";
		case "schedule_set":
			return "Updated the check-in schedule";
		case "project_snapshot":
			return "Checked the project state";
		case "account_snapshot":
			return "Checked the account state";
		case "inspect_backstage":
			return "Checked running missions";
		case "mission_artifact_read":
			return "Read a mission attachment";
		case "mission_artifact_publish":
			return str(input?.path)
				? `Shared ${str(input?.path)} with the mission report`
				: "Shared a file with the mission report";
		default:
			return undefined;
	}
}

function parsed(text: string): Rec | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Rec)
			: undefined;
	} catch {
		return undefined;
	}
}

function hitCount(text: string): number | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return Array.isArray(value) ? value.length : undefined;
	} catch {
		return undefined;
	}
}

export function projectToolResult(name: string, text: string): string | undefined {
	if (name === "history_search") {
		const hits = hitCount(text);
		return hits === undefined
			? undefined
			: hits === 0
				? "Nothing matched."
				: `Found ${hits} matching ${hits === 1 ? "message" : "messages"}.`;
	}
	const result = parsed(text);
	if (!result) return undefined;
	switch (name) {
		case "mission_dispatch":
		case "mission_steer":
		case "mission_cancel":
			return DISPOSITIONS[str(result.disposition)];
		case "staff_hire":
			return result.state === "active"
				? "The specialist is on the team and can take work."
				: "The hire is waiting for approval.";
		case "staff_charter_update":
			return "The charter is saved.";
		case "decision_propose":
			return typeof result.settled === "object"
				? "Your instruction covers this. You can take it back in Closed."
				: result.disposition === "needs_owner"
					? "It is waiting in your Inbox."
					: undefined;
		case "brief_update":
			return Array.isArray(result.news) ? "It is in your brief." : undefined;
		case "plan_page":
			return typeof result.shown === "number"
				? "It is beside your plan."
				: typeof result.version === "number"
					? `Read version ${result.version}.`
					: undefined;
		case "board_read":
			return typeof result.place === "string" ? `Read the board for ${result.place}.` : "Opened.";
		case "board_edit":
			return "It is on the board.";
		case "picture_make":
			return result.state === "ready"
				? "It is on the board, marked as generated."
				: str(result.detail) || undefined;
		case "prd_update":
		case "goal_update":
		case "checklist_update":
			return typeof result.version === "number" ? `Saved as version ${result.version}.` : undefined;
		default:
			return undefined;
	}
}
