import ts from "typescript-ast";

const BANNED_MODEL_HELPERS = new Set([
	"MODEL_FAMILIES",
	"parseModelVersion",
	"NATIVE_OPENAI_MODELS",
]);

const HARDCODED_MODEL_SLUG_RE = /^(?:gpt-live-1\.2-codex|gpt-5(?:\.\d+)?(?:-[a-z0-9-]+)?)$/u;

export function checkModelSelectorGuard(
	rel: string,
	node: ts.Node,
	report: (node: ts.Node, message: string) => void,
): void {
	const isGuardedRuntime =
		rel.startsWith("packages/host/src/") || rel.startsWith("apps/desktop/src/");
	if (!isGuardedRuntime) return;

	if (ts.isImportDeclaration(node) && node.importClause?.namedBindings) {
		const bindings = node.importClause.namedBindings;
		if (ts.isNamedImports(bindings)) {
			for (const spec of bindings.elements) {
				const imported = spec.propertyName?.text ?? spec.name.text;
				if (BANNED_MODEL_HELPERS.has(imported)) {
					report(
						spec,
						`importing closed-world "${imported}" in ${rel} is forbidden; route model selection through @hudson/inference/model-selector`,
					);
				}
			}
		}
	}

	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
		if (HARDCODED_MODEL_SLUG_RE.test(node.text)) {
			report(
				node,
				`hardcoded model slug "${node.text}" in ${rel} is forbidden; query live catalogue capabilities via ModelSelector`,
			);
		}
	}
}
