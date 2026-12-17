import { cases } from "../driver/cases.ts";
export type CaseEvidence = readonly [
	name: string,
	receipt: string,
	browser?: "visible" | "submission" | "dispatch",
];
export const releaseJourneys: Readonly<Record<string, readonly CaseEvidence[]>> = {
	J00: [
		["J00", "mission_dispatch", "dispatch"],
		["P5-briefing-layout", "mission_dispatch", "submission"],
	],
	J01: [["J01-P4", "room_state", "submission"]],
	J02: [["J02-P4", "fast_path", "submission"]],
	J03: [["J03-P4", "effect_authorize", "submission"]],
	J04: [
		["J04-to-Ops", "mission_dispatch", "dispatch"],
		["P2-review", "work_close"],
		["J04-frontstage", "room_state", "submission"],
		["J04-private", "room_briefings"],
		["J04-chief-private", "room_briefings", "visible"],
	],
	J05: [["J05-P4", "memory_read", "submission"]],
	J06: [["J06-P4", "memory_read", "submission"]],
	J07: [["J07-P4", "room_state", "submission"]],
	J08: [
		["J08-P4", "fast_path", "submission"],
		["P4-watch-pages", "room_state"],
	],
	J09: [["J09-P4", "room_state", "submission"]],
	J10: [
		["J10-typing", "room_state"],
		["J10-spend", "fast_path", "submission"],
		["J10-five-rooms", "room_match"],
	],
	J11: [
		["J11-connectors", "fast_path_finish"],
		["J11-resume", "fast_path"],
		["J11-decision", "fast_path", "submission"],
		["J11-staged-tree", "fast_path"],
		["P4-quote-audience", "effect_receipts"],
	],
	J12: [["J12-P4", "fast_path", "submission"]],
	J13: [["J13-P4", "effect_receipts", "submission"]],
	J14: [["J14-P4", "decision_answer", "submission"]],
	J15: [["J15-P4", "guest_tracker", "submission"]],
	J16: [
		["J16-escalations", "decision_answer", "submission"],
		["J16-stall-cancel", "decision_answer", "submission"],
		["J16-telegram", "room_state", "visible"],
		["J16-progress", "room_state"],
		["J16-stalled-payment", "room_state"],
		["J16-dm-scope", "room_state"],
	],
	J17: [
		["J17-before-spawn_agent", "mission_dispatch", "dispatch"],
		["J17-after-spawn_agent", "mission_dispatch", "dispatch"],
		["J17-before-materialize", "mission_dispatch", "dispatch"],
		["J17-after-materialize", "mission_dispatch", "dispatch"],
		["J17-before-mission_member_result", "mission_dispatch", "dispatch"],
		["J17-after-mission_member_result", "mission_dispatch", "dispatch"],
		["J17-before-writer-wake", "mission_dispatch", "dispatch"],
		["J17-after-writer-wake", "mission_dispatch", "dispatch"],
		["J17-before-mission_settle", "mission_dispatch", "dispatch"],
		["J17-after-mission_settle", "mission_dispatch", "dispatch"],
		["J17-before-settlement-delivery", "mission_dispatch", "dispatch"],
		["J17-after-settlement-delivery", "mission_dispatch", "dispatch"],
		["J17-before-runner-delivery", "mission_dispatch", "dispatch"],
		["J17-after-runner-delivery", "mission_dispatch", "dispatch"],
		["J17-after-tool-receipt", "mission_dispatch", "dispatch"],
		["J17-file-ack", "mission_dispatch", "dispatch"],
		["J17-external-commit", "mission_dispatch", "dispatch"],
	],
	J18: [
		["J18-storm", "room_state", "visible"],
		["J18-fresh", "room_state"],
		["J18-independent", "room_state"],
	],
	J19: [
		["J19-direct-unknown", "effect_receipts"],
		["J19-malformed", "fast_path"],
		["J19-direct-calls", "project.read"],
		["J19-direct-bytes", "project.read"],
		["J19-direct-deadline", "project.read"],
		["J19-seat-fence", "thread.submit"],
		["J19-dispatch", "mission_dispatch"],
		["J19-quarantine", "executive_principal_revoke", "submission"],
	],
	J20: [
		["J20", "executive_principal_revoke", "submission"],
		["P5-setup", "thread.get", "submission"],
		["P5-room-supervision", "room.open"],
		["P5-setup-constraints", "room_setup_preview"],
		["P5-setup-consent", "room_setup_confirm"],
		["P5-lost-answer", "decision_open", "submission"],
		["J20-bridge-restart", "decision_open", "submission"],
		["J20-no-indexeddb", "room_state", "visible"],
		["J20-no-storage", "room_state", "visible"],
		["J20-decision-link", "room_state", "visible"],
	],
	J21: [["J21", "mission_dispatch", "dispatch"]],
	J22: [
		["J22-before", "mission_dispatch", "dispatch"],
		["J22-after", "mission_dispatch", "dispatch"],
	],
	J23: [["J23", "mission_dispatch", "dispatch"]],
	J24: [
		["J24", "mission_dispatch", "dispatch"],
		["P1-report-home-move", "thread.entries"],
		["P1-home-move", "project.read"],
	],
	J25: [
		["J25-account-adoption", "memory_read"],
		["J25-partial-publication", "thread.entries"],
		["J25-final-publication", "thread.entries"],
		["J25-dream-context", "memory_read"],
		["J25-midstream", "thread.entries"],
		["J25-private", "memory_read"],
		["J25-remote", "history_search"],
		["J25-proj", "memory_write"],
		["J25-acct", "memory_write"],
		["J25-P4", "investigator_status", "submission"],
		["P4-home-proj", "room_state"],
		["P4-home-acct", "room_state"],
		["P4-pin-backoff", "investigator_status"],
		["J25-drawer-revocation", "memory_write", "visible"],
	],
	J26: [
		["J26-proj", "room_state", "visible"],
		["J26-acct", "room_state", "visible"],
		["J26-moved-source-proj", "room_signal"],
		["J26-moved-source-acct", "room_signal"],
	],
	J27: [["J27-expired", "decision_open", "submission"]],
	J28: [
		["J28-mission", "mission_dispatch", "dispatch"],
		["J28-capacity", "mission_dispatch", "dispatch"],
		["P0-budget-ops", "ops-checkpoint"],
	],
};

export function planRelease(contracts: typeof releaseJourneys = releaseJourneys) {
	for (let i = 0; i < 29; i++) {
		const id = `J${String(i).padStart(2, "0")}`;
		if (!contracts[id]?.length) throw new Error(`Missing journey: ${id}`);
	}
	const requiredNames = new Set<string>();
	const matrix = Object.entries(contracts).flatMap(([id, requirements]) => {
		if (!requirements.some(([, , browser]) => browser))
			throw new Error(`Missing owner evidence contract for ${id}`);
		return requirements.map(([name, receipt, browser]) => {
			const matches = cases.filter((c) => c.name === name);
			const [match] = matches;
			if (
				!receipt.trim() ||
				matches.length !== 1 ||
				!match ||
				match.releaseJourney !== id ||
				requiredNames.has(name)
			)
				throw new Error(`Missing or repeated release case: ${name}`);
			requiredNames.add(name);
			return { ...match, id, receipt, browser };
		});
	});
	for (const c of cases)
		if (c.releaseJourney && !requiredNames.has(c.name))
			throw new Error(`Missing release contract for ${c.name}`);

	return matrix;
}
