import ts from "typescript-ast";

const CUSTODY_RAW_SQL_RE =
	/\b(?:placement_state|project_meta\s*\.\s*status|(?:SELECT|UPDATE)[^"'`]*\bstatus\b[^"'`]*\bproject_meta\b|UPDATE\s+project_meta\s+SET\s+[^"'`]*\bstatus\b)/iu;

const LEGACY_CUSTODY_SQL_ALLOWLIST = new Set([
	"packages/host/src/custody-authority.ts",
	"packages/host/src/admission.ts",
	"packages/host/src/agent-connections.ts",
	"packages/host/src/bridges.ts",
	"packages/host/src/broker-authority.ts",
	"packages/host/src/channels-runtime.ts",
	"packages/host/src/daemon-dream.ts",
	"packages/host/src/daemon/dispatch.ts",
	"packages/host/src/daemon/loops.ts",
	"packages/host/src/daemon/missions.ts",
	"packages/host/src/daemon/rooms.ts",
	"packages/host/src/daemon/uplink.ts",
	"packages/host/src/deliveries.ts",
	"packages/host/src/directory-publisher.ts",
	"packages/host/src/environments.ts",
	"packages/host/src/event-tools.ts",
	"packages/host/src/executive-history.ts",
	"packages/host/src/executive-ops.ts",
	"packages/host/src/inbox/local.ts",
	"packages/host/src/inbox/peers.ts",
	"packages/host/src/inference.ts",
	"packages/host/src/inline-decisions.ts",
	"packages/host/src/mission-carry.ts",
	"packages/host/src/mission-home/asks.ts",
	"packages/host/src/mission-home/dream.ts",
	"packages/host/src/mission-home/seats.ts",
	"packages/host/src/mission-home/support.ts",
	"packages/host/src/mission-investigator.ts",
	"packages/host/src/mission-move.ts",
	"packages/host/src/mission-runtime.ts",
	"packages/host/src/mission-tools.ts",
	"packages/host/src/placement-undo.ts",
	"packages/host/src/project-setup.ts",
	"packages/host/src/recovery.ts",
	"packages/host/src/removal-scrub.ts",
	"packages/host/src/removal.ts",
	"packages/host/src/rp/change-watch.ts",
	"packages/host/src/rp/commerce.ts",
	"packages/host/src/rp/runner.ts",
	"packages/host/src/rp/sandbox.ts",
	"packages/host/src/rp/workspace.ts",
	"packages/host/src/runners.ts",
	"packages/host/src/ssp/continuity.ts",
	"packages/host/src/ssp/diagnostics.ts",
	"packages/host/src/ssp/document.ts",
	"packages/host/src/ssp/inbox.ts",
	"packages/host/src/ssp/media.ts",
	"packages/host/src/ssp/membership.ts",
	"packages/host/src/ssp/pages.ts",
	"packages/host/src/ssp/project.ts",
	"packages/host/src/ssp/room.ts",
	"packages/host/src/ssp/runner-call.ts",
	"packages/host/src/ssp/studio.ts",
	"packages/host/src/ssp/terminal.ts",
	"packages/host/src/ssp/thread-diff.ts",
	"packages/host/src/ssp/thread-fork.ts",
	"packages/host/src/ssp/thread-lifecycle.ts",
	"packages/host/src/ssp/thread-turns.ts",
	"packages/host/src/ssp/thread.ts",
	"packages/host/src/ssp/workspace.ts",
	"packages/host/src/store.ts",
	"packages/host/src/team-sharing-hooks.ts",
	"packages/host/src/team-sharing/projection.ts",
	"packages/host/src/uplink.ts",
	"packages/host/src/work-delivery.ts",
	"packages/host/src/worktree-reaper.ts",
]);

export function checkCustodySqlNode(
	rel: string,
	node: ts.Node,
	report: (node: ts.Node, message: string) => void,
): void {
	if (rel.startsWith("packages/elements/src/") && ts.isVoidExpression(node)) {
		const inner = node.expression;
		if (
			ts.isCallExpression(inner) &&
			ts.isPropertyAccessExpression(inner.expression) &&
			inner.expression.name.text === "then"
		) {
			report(
				node,
				"fire-and-forget `void promise.then(...)` is forbidden in packages/elements; bind async work to Mount Scope via Effect FiberHandle",
			);
		}
	}
	if (!rel.startsWith("packages/host/src/") || LEGACY_CUSTODY_SQL_ALLOWLIST.has(rel)) return;
	if (
		ts.isStringLiteral(node) ||
		ts.isNoSubstitutionTemplateLiteral(node) ||
		ts.isTemplateHead(node) ||
		ts.isTemplateMiddle(node) ||
		ts.isTemplateTail(node)
	) {
		if (CUSTODY_RAW_SQL_RE.test(node.text)) {
			report(
				node,
				"raw placement_state/project_meta.status SQL outside CustodyAuthority is forbidden; route writes through CustodyAuthority.withHomeWrite",
			);
		}
	}
}
