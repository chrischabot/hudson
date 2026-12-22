const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const links = `Array.from(document.querySelectorAll("a[href]"), link => ({ text: (link.innerText ?? link.textContent ?? "").trim(), url: link.href })).filter(link => /^https?:/.test(link.url))`;
const summary = `({ title:document.title, url:location.href, description:document.querySelector('meta[name="description"]')?.content ?? "", headings:Array.from(document.querySelectorAll("h1,h2,h3"),h=>h.innerText.trim()).filter(Boolean) })`;

const resolvedDocGen = (schema: unknown, docGen?: number): number | undefined => {
	const candidate = docGen !== undefined ? docGen : record(schema) ? schema.docGen : undefined;
	return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0
		? candidate
		: undefined;
};

export function extractionArguments(schema: unknown, selector?: string, docGen?: number) {
	const expectedDocGen = resolvedDocGen(schema, docGen);
	const docGenField = expectedDocGen !== undefined ? { docGen: expectedDocGen } : {};
	if (!record(schema) || !schema.mode)
		return {
			tool: "snapshot" as const,
			args: { ...(selector ? { within: selector } : {}), ...docGenField },
		};
	let expression: string;
	switch (schema.mode) {
		case "summary":
			expression = summary;
			break;
		case "links":
			expression = links;
			break;
		case "text":
			expression = 'document.body?.innerText ?? ""';
			break;
		case "selector":
			if (!selector?.trim()) return;
			expression = `Array.from(document.querySelectorAll(${JSON.stringify(selector)}),el=>(el.innerText ?? el.textContent ?? "").trim())`;
			break;
		default:
			return;
	}
	return {
		tool: "eval" as const,
		args: {
			expression,
			world: "isolated",
			...(typeof schema.timeoutMs === "number" ? { timeout: schema.timeoutMs } : {}),
			...docGenField,
		},
	};
}
