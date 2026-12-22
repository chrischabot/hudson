import type { LauncherServiceState } from "@hudson/protocol/release";

export interface HealerHostFacts {
	readonly daemonAlive: boolean;
	readonly daemonVersion: string | null;
	readonly launcherAlive: boolean | null;
	readonly unitExists: boolean;
	readonly migrating?: boolean;
}

export type TrialRecoveryDecision =
	| { readonly _tag: "Noop"; readonly reason: string }
	| { readonly _tag: "RestartManaged"; readonly reason: string }
	| { readonly _tag: "Wait"; readonly trialId: string; readonly reason: string }
	| { readonly _tag: "Commit"; readonly trialId: string; readonly reason: string }
	| { readonly _tag: "Abandon"; readonly trialId: string; readonly reason: string }
	| {
			readonly _tag: "Rollback";
			readonly trialId: string;
			readonly status: string;
			readonly reason: string;
	  };

export function decideTrialRecovery(
	state: LauncherServiceState,
	facts: HealerHostFacts,
	nowMs: number,
): TrialRecoveryDecision {
	const pending = state.pending;
	if (pending === null) {
		if (facts.migrating === true) {
			return { _tag: "Noop", reason: "store_migration_in_progress" };
		}
		if (
			!facts.daemonAlive &&
			(state.serviceManager === "launchd" || state.serviceManager === "systemd") &&
			state.unitPath !== null &&
			facts.unitExists
		) {
			return { _tag: "RestartManaged", reason: "managed_daemon_offline" };
		}
		return { _tag: "Noop", reason: "no_pending_trial" };
	}

	if (pending.phase === "committed") {
		return { _tag: "Commit", trialId: pending.trialId, reason: "pending_already_committed" };
	}
	if (pending.phase === "rolled_back") {
		return { _tag: "Abandon", trialId: pending.trialId, reason: "pending_already_rolled_back" };
	}

	const expired = nowMs > pending.deadlineAtMs;
	if (!expired && facts.migrating === true) {
		return { _tag: "Wait", trialId: pending.trialId, reason: "store_migration_in_progress" };
	}

	const candidateRunning = facts.daemonAlive && facts.daemonVersion === pending.toVersion;
	if (!expired && candidateRunning && (pending.phase === "trial" || pending.phase === "prepared")) {
		return { _tag: "Wait", trialId: pending.trialId, reason: "candidate_running_within_deadline" };
	}
	if (!expired && facts.launcherAlive === true) {
		return { _tag: "Wait", trialId: pending.trialId, reason: "launcher_still_running" };
	}
	if (!expired && pending.phase === "staged" && facts.daemonAlive && facts.launcherAlive === null) {
		return { _tag: "Wait", trialId: pending.trialId, reason: "staged_before_stop" };
	}

	const reason = expired
		? "Trial deadline elapsed before completion."
		: pending.phase === "trial" || pending.phase === "prepared"
			? "Candidate daemon stopped or became unresponsive during trial."
			: "Launcher exited before completing release swap.";
	return {
		_tag: "Rollback",
		trialId: pending.trialId,
		status: expired ? "healer_timeout" : "healer_interrupted",
		reason,
	};
}
