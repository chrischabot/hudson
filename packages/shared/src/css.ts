function isWhitespace(ch: string): boolean {
	return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isIdentChar(ch: string): boolean {
	const code = ch.charCodeAt(0);
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 45
	);
}

function scanQuoted(css: string, start: number): number {
	const quote = css[start];
	let i = start + 1;
	while (i < css.length) {
		const ch = css[i] ?? "";
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === quote) return i + 1;
		i += 1;
	}
	return css.length;
}

function isDeclarationColon(css: string, colonIndex: number, currentParenDepth: number): boolean {
	let i = colonIndex + 1;
	let depth = currentParenDepth;
	while (i < css.length) {
		const ch = css[i] ?? "";
		if (ch === '"' || ch === "'") {
			i = scanQuoted(css, i);
			continue;
		}
		if (ch === "/" && css[i + 1] === "*") {
			const end = css.indexOf("*/", i + 2);
			i = end === -1 ? css.length : end + 2;
			continue;
		}
		if (ch === "(") {
			depth += 1;
		} else if (ch === ")") {
			if (depth > 0) depth -= 1;
		} else if (depth === 0) {
			if (ch === ";") return true;
			if (ch === "}") return true;
			if (ch === "{") return false;
		}
		i += 1;
	}
	return false;
}

export function minifyCss(css: string): string {
	let out = "";
	let i = 0;
	let parenDepth = 0;
	let inDeclValue = false;
	let inAtRulePrelude = false;
	let pendingSpace = false;

	const lastChar = (): string => (out.length > 0 ? (out[out.length - 1] ?? "") : "");

	while (i < css.length) {
		const ch = css[i] ?? "";

		if (isWhitespace(ch)) {
			pendingSpace = true;
			i += 1;
			continue;
		}

		if (ch === "/" && css[i + 1] === "*") {
			const end = css.indexOf("*/", i + 2);
			i = end === -1 ? css.length : end + 2;
			pendingSpace = true;
			continue;
		}

		if (ch === '"' || ch === "'") {
			if (pendingSpace) {
				const prev = lastChar();
				if (
					prev !== "" &&
					prev !== "{" &&
					prev !== "}" &&
					prev !== ";" &&
					prev !== "," &&
					prev !== "(" &&
					prev !== ":"
				) {
					out += " ";
				}
				pendingSpace = false;
			}
			const end = scanQuoted(css, i);
			out += css.slice(i, end);
			i = end;
			continue;
		}

		if (
			(ch === "u" || ch === "U") &&
			css.slice(i, i + 4).toLowerCase() === "url(" &&
			(i === 0 || !isIdentChar(css[i - 1] ?? ""))
		) {
			let j = i + 4;
			while (j < css.length && isWhitespace(css[j] ?? "")) j += 1;
			const next = css[j] ?? "";
			if (next !== '"' && next !== "'") {
				if (pendingSpace) {
					const prev = lastChar();
					if (
						prev !== "" &&
						prev !== "{" &&
						prev !== "}" &&
						prev !== ";" &&
						prev !== "," &&
						prev !== "(" &&
						prev !== ":"
					) {
						out += " ";
					}
					pendingSpace = false;
				}
				let end = j;
				while (end < css.length && css[end] !== ")") {
					if (css[end] === "\\") end += 2;
					else end += 1;
				}
				const inner = css.slice(j, end).trim();
				out += `url(${inner})`;
				i = end < css.length ? end + 1 : end;
				continue;
			}
		}

		if (ch === "{") {
			pendingSpace = false;
			out += "{";
			inDeclValue = false;
			inAtRulePrelude = false;
			i += 1;
			continue;
		}

		if (ch === "}") {
			pendingSpace = false;
			if (lastChar() === ";") out = out.slice(0, -1);
			out += "}";
			inDeclValue = false;
			inAtRulePrelude = false;
			i += 1;
			continue;
		}

		if (ch === ";") {
			pendingSpace = false;
			out += ";";
			inDeclValue = false;
			inAtRulePrelude = false;
			i += 1;
			continue;
		}

		if (ch === ",") {
			pendingSpace = false;
			out += ",";
			i += 1;
			continue;
		}

		if (ch === "(") {
			if (pendingSpace) {
				const prev = lastChar();
				if (
					prev !== "" &&
					prev !== "{" &&
					prev !== "}" &&
					prev !== ";" &&
					prev !== "," &&
					prev !== "(" &&
					prev !== ":"
				) {
					out += " ";
				}
				pendingSpace = false;
			}
			out += "(";
			parenDepth += 1;
			i += 1;
			continue;
		}

		if (ch === ")") {
			pendingSpace = false;
			out += ")";
			if (parenDepth > 0) parenDepth -= 1;
			i += 1;
			continue;
		}

		if (ch === "@" && !inDeclValue && parenDepth === 0) {
			if (pendingSpace) {
				const prev = lastChar();
				if (
					prev !== "" &&
					prev !== "{" &&
					prev !== "}" &&
					prev !== ";" &&
					prev !== "," &&
					prev !== "("
				) {
					out += " ";
				}
				pendingSpace = false;
			}
			inAtRulePrelude = true;
			out += "@";
			i += 1;
			continue;
		}

		if (
			(ch === ">" || ch === "+" || ch === "~") &&
			!inDeclValue &&
			!inAtRulePrelude &&
			parenDepth === 0
		) {
			pendingSpace = false;
			out += ch;
			i += 1;
			while (i < css.length && isWhitespace(css[i] ?? "")) i += 1;
			continue;
		}

		if (ch === ":") {
			const isDecl = !inDeclValue && isDeclarationColon(css, i, parenDepth);
			const isAtFeature = inAtRulePrelude && parenDepth > 0;
			if (isDecl || isAtFeature) {
				if (isDecl) {
					pendingSpace = false;
				} else if (pendingSpace) {
					const prev = lastChar();
					if (
						prev !== "" &&
						prev !== "{" &&
						prev !== "}" &&
						prev !== ";" &&
						prev !== "," &&
						prev !== "("
					) {
						out += " ";
					}
					pendingSpace = false;
				}
				out += ":";
				i += 1;
				while (i < css.length && isWhitespace(css[i] ?? "")) i += 1;
				if (isDecl) {
					inDeclValue = true;
					if (css[i] === ";") {
						const declStart = Math.max(out.lastIndexOf(";"), out.lastIndexOf("{")) + 1;
						if (out.slice(declStart).startsWith("--")) out += " ";
					}
				}
				continue;
			}
			if (pendingSpace) {
				const prev = lastChar();
				if (
					prev !== "" &&
					prev !== "{" &&
					prev !== "}" &&
					prev !== ";" &&
					prev !== "," &&
					prev !== "("
				) {
					out += " ";
				}
				pendingSpace = false;
			}
			out += ":";
			i += 1;
			continue;
		}

		if (pendingSpace) {
			const prev = lastChar();
			if (
				prev !== "" &&
				prev !== "{" &&
				prev !== "}" &&
				prev !== ";" &&
				prev !== "," &&
				prev !== "(" &&
				prev !== ":"
			) {
				const prevCombinator =
					!inDeclValue &&
					!inAtRulePrelude &&
					parenDepth === 0 &&
					(prev === ">" || prev === "+" || prev === "~");
				if (!prevCombinator) out += " ";
			}
			pendingSpace = false;
		}

		out += ch;
		i += 1;
	}

	return out;
}
