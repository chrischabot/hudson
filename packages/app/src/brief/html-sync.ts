const BRIEF_MD_TABLE_MAX_COLS = 64;
const BRIEF_MD_TABLE_MAX_CELLS = 20_000;

function isHtmlBrief(content: string): boolean {
	const trimmed = content.replace(/^\uFEFF/u, "").trimStart();
	if (trimmed.length === 0) return false;
	if (/^```/u.test(trimmed)) return false;
	if (/^<!doctype\s+html\b/iu.test(trimmed)) return true;
	if (/^<(?:html|head|body)\b/iu.test(trimmed)) return true;
	if (
		/^<style\b[\s\S]*?<\/style>\s*<(?:div|main|article|section|header|nav|html|body)\b/iu.test(
			trimmed,
		)
	) {
		return true;
	}
	return false;
}

export function detectBriefFormat(content: string): "html" | "markdown" {
	return isHtmlBrief(content) ? "html" : "markdown";
}

export function splitBriefBody(html: string): {
	readonly html: string;
	readonly markdown: string;
} {
	let md = html
		.replace(/<style\b[\s\S]*?<\/style>/giu, "")
		.replace(/<script\b[\s\S]*?<\/script>/giu, "")
		.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/giu, "\n# $1\n")
		.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/giu, "\n## $1\n")
		.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/giu, "\n### $1\n")
		.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu, "[$2]($1)")
		.replace(/<li[^>]*>([\s\S]*?)<\/li>/giu, "- $1\n");

	let totalCells = 0;
	md = md.replace(/<table\b[\s\S]*?<\/table>/giu, (tableHtml) => {
		const rows = [...tableHtml.matchAll(/<tr\b[\s\S]*?<\/tr>/giu)];
		const mdRows: string[] = [];
		for (let r = 0; r < rows.length; r += 1) {
			const cells = [...(rows[r]?.[0] ?? "").matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/giu)]
				.slice(0, BRIEF_MD_TABLE_MAX_COLS)
				.map((m) =>
					(m[1] ?? "")
						.replace(/<[^>]+>/gu, "")
						.replace(/\s+/gu, " ")
						.trim(),
				);
			totalCells += cells.length;
			if (totalCells > BRIEF_MD_TABLE_MAX_CELLS || cells.length === 0) break;
			mdRows.push(`| ${cells.join(" | ")} |`);
			if (r === 0) {
				mdRows.push(`| ${cells.map(() => "---").join(" | ")} |`);
			}
		}
		return `\n${mdRows.join("\n")}\n`;
	});

	md = md
		.replace(/<svg\b[\s\S]*?<\/svg>/giu, (svg) => {
			const labels = [...svg.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/giu)]
				.map((m) => (m[1] ?? "").replace(/<[^>]+>/gu, "").trim())
				.filter(Boolean);
			return labels.length > 0 ? `\n[Diagram: ${labels.join(" · ")}]\n` : "";
		})
		.replace(/<[^>]+>/gu, " ")
		.replace(/[ \t]+\n/gu, "\n")
		.replace(/\n{3,}/gu, "\n\n")
		.trim();

	return { html, markdown: md };
}

export function detectMarkdownRecoveryConflict(input: {
	readonly storedHtml?: string | undefined;
	readonly storedFallbackMarkdown?: string | undefined;
	readonly currentMarkdown?: string | undefined;
}): { readonly hasConflict: boolean; readonly recoveredHtml?: string | undefined } {
	if (!input.storedHtml || !input.currentMarkdown) return { hasConflict: false };
	if (
		input.storedFallbackMarkdown !== undefined &&
		input.currentMarkdown.trim() !== input.storedFallbackMarkdown.trim()
	) {
		return { hasConflict: true, recoveredHtml: input.storedHtml };
	}
	return { hasConflict: false };
}
