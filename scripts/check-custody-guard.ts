import ts from "typescript-ast";

const CUSTODY_RAW_SQL_RE =
	/\b(?:INSERT|UPDATE|DELETE|REPLACE)\b[^;]*(?:\bplacement_state\b|\bproject_meta\b[^;]*\bstatus\b|\bproject_meta\s*\.\s*status\b)/iu;

const LEGACY_CUSTODY_SQL_ALLOWLIST = new Set([
	"packages/host/src/custody-authority.ts",
	"packages/host/src/bridges.ts",
	"packages/host/src/mission-investigator.ts",
	"packages/host/src/mission-move.ts",
	"packages/host/src/recovery.ts",
	"packages/host/src/removal.ts",
	"packages/host/src/ssp/thread-fork.ts",
	"packages/host/src/ssp/thread.ts",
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
