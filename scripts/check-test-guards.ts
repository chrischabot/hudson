import ts from "typescript-ast";

const SAFE_DOM_MATCHERS = new Set([
	"toBeNull",
	"toBeDefined",
	"toBeUndefined",
	"toBeTruthy",
	"toBeFalsy",
	"toBe",
]);

function isQuerySelectorCall(node: ts.Expression): boolean {
	if (!ts.isCallExpression(node)) return false;
	if (!ts.isPropertyAccessExpression(node.expression)) return false;
	const name = node.expression.name.text;
	return name === "querySelector" || name === "getElementById";
}

function unwrapExpectOfQuerySelector(expr: ts.Expression): ts.CallExpression | undefined {
	let cur: ts.Expression = expr;
	while (ts.isPropertyAccessExpression(cur) && cur.name.text === "not") {
		cur = cur.expression;
	}
	if (
		ts.isCallExpression(cur) &&
		ts.isIdentifier(cur.expression) &&
		cur.expression.text === "expect" &&
		cur.arguments[0] &&
		isQuerySelectorCall(cur.arguments[0])
	) {
		return cur;
	}
	return undefined;
}

const LEGACY_FLUSH_WAIT_ALLOWLIST = new Set(["packages/app/test/app-invariants.test.ts"]);

export function checkTestAstNode(
	sf: ts.SourceFile,
	rel: string,
	node: ts.Node,
	report: (node: ts.Node, message: string) => void,
): void {
	const isTest = /\.(?:test|spec)\.(?:ts|tsx|mts|mjs)$/u.test(rel);
	if (!isTest) return;

	if (ts.isPropertyAccessExpression(node)) {
		const matcher = node.name.text;
		if (matcher !== "not" && !SAFE_DOM_MATCHERS.has(matcher)) {
			const expectCall = unwrapExpectOfQuerySelector(node.expression);
			if (expectCall) {
				report(
					expectCall,
					`raw expect(querySelector(...)).${matcher}(...) can dump huge happy-dom trees on failure; assert on .textContent, .getAttribute(...), or .tagName instead`,
				);
			}
		}
	}

	if (ts.isBlock(node) && !LEGACY_FLUSH_WAIT_ALLOWLIST.has(rel)) {
		let sawFlushMicrotasks = false;
		for (const stmt of node.statements) {
			const text = stmt.getText(sf);
			if (/\bflushMicrotasks\s*\(/u.test(text)) {
				sawFlushMicrotasks = true;
				continue;
			}
			if (sawFlushMicrotasks && /\b(?:setTimeout|Bun\.sleep)\s*\(/u.test(text)) {
				report(
					stmt,
					"mixing flushMicrotasks() with setTimeout/Bun.sleep in the same test block is forbidden; use until() or Clock.adjust()",
				);
				sawFlushMicrotasks = false;
			}
		}
	}
}
