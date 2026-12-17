function isSnapshotRefToken(token: string): boolean {
	return /^(?:f\d+)?[ea]\d+$/u.test(token);
}

function isLikelyTargetToken(token: string): boolean {
	return (
		isSnapshotRefToken(token) ||
		token.startsWith("#") ||
		token.startsWith(".") ||
		token.startsWith("[") ||
		token.startsWith("role=") ||
		token.startsWith("text=") ||
		token.startsWith("label=") ||
		token.startsWith("placeholder=") ||
		token.startsWith("testid=") ||
		token.startsWith("xpath=")
	);
}

function refOrSelectorArg(token: string): Record<string, unknown> {
	return isSnapshotRefToken(token) ? { ref: token } : { selector: token };
}

function tokenizeBatchArgs(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let hasToken = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (ch === undefined) continue;
		if (quote !== null) {
			if (ch === "\\" && i + 1 < input.length) {
				const next = input[++i];
				if (next === "n") current += "\n";
				else if (next === "r") current += "\r";
				else if (next === "t") current += "\t";
				else current += next ?? "";
				continue;
			}
			if (ch === quote) {
				quote = null;
				continue;
			}
			current += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			hasToken = true;
			continue;
		}
		if (ch === " " || ch === "\t") {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			continue;
		}
		current += ch;
		hasToken = true;
	}
	if (hasToken) {
		tokens.push(current);
	}
	return tokens;
}

function parseJsonObjectPayload(raw: string): Record<string, unknown> | undefined {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {}
	return undefined;
}

export function parseBrowserBatchStep(line: string): {
	readonly verb: string;
	readonly args: Record<string, unknown>;
} {
	const trimmedStart = line.trimStart();
	const verbMatch = /^(\S+)(.*)$/su.exec(trimmedStart);
	if (!verbMatch) {
		return { verb: "", args: {} };
	}
	const verb = verbMatch[1] ?? "";
	const rawTail = verbMatch[2] ?? "";
	const afterVerb =
		rawTail.startsWith(" ") || rawTail.startsWith("\t") ? rawTail.slice(1) : rawTail;
	const jsonPayload = parseJsonObjectPayload(afterVerb);
	if (jsonPayload) {
		return { verb, args: jsonPayload };
	}

	const tokens = tokenizeBatchArgs(afterVerb);
	const out: Record<string, unknown> = {};

	switch (verb) {
		case "navigate": {
			const pos: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok === undefined) continue;
				if (tok === "--waitUntil" && tokens[i + 1] !== undefined) {
					out.waitUntil = tokens[++i];
				} else if (tok === "--timeout" && tokens[i + 1] !== undefined) {
					const n = Number(tokens[++i]);
					if (Number.isFinite(n)) out.timeout = n;
				} else if (tok === "--ignoreCache") {
					out.ignoreCache = true;
				} else {
					pos.push(tok);
				}
			}
			const first = pos[0];
			if (first === "back" || first === "forward" || first === "reload") {
				out.action = first;
			} else if (first !== undefined) {
				out.url = first;
			}
			return { verb, args: out };
		}
		case "click":
		case "hover": {
			const pos: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok === undefined) continue;
				if (tok === "--force") {
					out.force = true;
				} else if (tok === "--button" && tokens[i + 1] !== undefined) {
					out.button = tokens[++i];
				} else if (tok === "--clickCount" && tokens[i + 1] !== undefined) {
					const n = Number(tokens[++i]);
					if (Number.isFinite(n)) out.clickCount = n;
				} else {
					pos.push(tok);
				}
			}
			if (
				pos.length >= 2 &&
				/^-?\d+(?:\.\d+)?$/u.test(pos[0] ?? "") &&
				/^-?\d+(?:\.\d+)?$/u.test(pos[1] ?? "")
			) {
				out.x = Number(pos[0]);
				out.y = Number(pos[1]);
			} else if (pos[0] !== undefined) {
				Object.assign(out, refOrSelectorArg(pos[0]));
			}
			return { verb, args: out };
		}
		case "fill": {
			const pos: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok === undefined) continue;
				if (tok === "--submit" || tok === "submit=true") {
					out.submit = true;
				} else if (tok === "--force") {
					out.force = true;
				} else {
					pos.push(tok);
				}
			}
			if (pos[0] !== undefined) {
				Object.assign(out, refOrSelectorArg(pos[0]));
			}
			if (pos.length > 1) {
				out.value = pos.slice(1).join(" ");
			}
			return { verb, args: out };
		}
		case "type": {
			const pos: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok === undefined) continue;
				if (tok === "--submit" || tok === "submit=true") {
					out.submit = true;
				} else if (tok === "--delay" && tokens[i + 1] !== undefined) {
					const n = Number(tokens[++i]);
					if (Number.isFinite(n)) out.delay = n;
				} else {
					pos.push(tok);
				}
			}
			if (pos.length >= 2 && pos[0] !== undefined && isLikelyTargetToken(pos[0])) {
				Object.assign(out, refOrSelectorArg(pos[0]));
				out.text = pos.slice(1).join(" ");
			} else if (pos.length > 0) {
				out.text = pos.join(" ");
			} else if (afterVerb.length > 0) {
				out.text = afterVerb;
			}
			return { verb, args: out };
		}
		case "press": {
			if (afterVerb === " " || afterVerb === "\n" || afterVerb === "\r" || afterVerb === "\r\n") {
				return { verb, args: { key: afterVerb } };
			}
			const pos: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok === undefined) continue;
				if (tok === "--count" && tokens[i + 1] !== undefined) {
					const n = Number(tokens[++i]);
					if (Number.isFinite(n)) out.count = n;
				} else {
					pos.push(tok);
				}
			}
			if (pos.length >= 2 && pos[0] !== undefined && isLikelyTargetToken(pos[0])) {
				Object.assign(out, refOrSelectorArg(pos[0]));
				const keyItems = pos.slice(1);
				out.key = keyItems.length === 1 ? keyItems[0] : keyItems;
			} else if (pos.length === 1) {
				out.key = pos[0];
			} else if (pos.length > 1) {
				out.key = pos;
			}
			return { verb, args: out };
		}
		case "select": {
			const pos: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok === undefined) continue;
				if (tok === "--by" && tokens[i + 1] !== undefined) {
					out.by = tokens[++i];
				} else {
					pos.push(tok);
				}
			}
			if (pos[0] !== undefined) {
				Object.assign(out, refOrSelectorArg(pos[0]));
			}
			const vals = pos.slice(1);
			if (vals.length === 1) {
				out.values = vals[0];
			} else if (vals.length > 1) {
				out.values = vals;
			}
			return { verb, args: out };
		}
		case "drag": {
			const pos: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok === undefined) continue;
				if (tok === "--force") {
					out.force = true;
				} else if (tok === "--steps" && tokens[i + 1] !== undefined) {
					const n = Number(tokens[++i]);
					if (Number.isFinite(n)) out.steps = n;
				} else {
					pos.push(tok);
				}
			}
			if (pos[0] !== undefined) out.from = pos[0];
			if (pos[1] !== undefined) out.to = pos[1];
			return { verb, args: out };
		}
		case "scroll": {
			const pos = tokens;
			const first = pos[0];
			if (first === "top" || first === "bottom" || first === "left" || first === "right") {
				out.to = first;
			} else if (
				pos.length >= 2 &&
				/^-?\d+(?:\.\d+)?$/u.test(pos[0] ?? "") &&
				/^-?\d+(?:\.\d+)?$/u.test(pos[1] ?? "")
			) {
				out.deltaX = Number(pos[0]);
				out.deltaY = Number(pos[1]);
			} else if (first !== undefined && /^-?\d+(?:\.\d+)?$/u.test(first)) {
				out.deltaY = Number(first);
			} else if (first !== undefined) {
				Object.assign(out, refOrSelectorArg(first));
				const second = pos[1];
				if (second === "top" || second === "bottom" || second === "left" || second === "right") {
					out.to = second;
				} else if (second !== undefined && /^-?\d+(?:\.\d+)?$/u.test(second)) {
					out.deltaY = Number(second);
				}
			}
			return { verb, args: out };
		}
		case "wait_for": {
			const pos: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok === undefined) continue;
				if (tok === "--url" && tokens[i + 1] !== undefined) out.url = tokens[++i];
				else if (tok === "--urlRegex" && tokens[i + 1] !== undefined) out.urlRegex = tokens[++i];
				else if (tok === "--text" && tokens[i + 1] !== undefined) out.text = tokens[++i];
				else if (tok === "--textGone" && tokens[i + 1] !== undefined) out.textGone = tokens[++i];
				else if (tok === "--load" && tokens[i + 1] !== undefined) out.load = tokens[++i];
				else if (tok === "--state" && tokens[i + 1] !== undefined) out.state = tokens[++i];
				else if (tok === "--selector" && tokens[i + 1] !== undefined) out.selector = tokens[++i];
				else if (tok === "--ref" && tokens[i + 1] !== undefined) out.ref = tokens[++i];
				else if (tok === "--exact") out.exact = true;
				else if (tok === "--ms" && tokens[i + 1] !== undefined) {
					const n = Number(tokens[++i]);
					if (Number.isFinite(n)) out.ms = n;
				} else if (tok === "--timeout" && tokens[i + 1] !== undefined) {
					const n = Number(tokens[++i]);
					if (Number.isFinite(n)) out.timeout = n;
				} else {
					pos.push(tok);
				}
			}
			if (pos.length > 0 && Object.keys(out).length === 0) {
				const target = pos.join(" ");
				if (/^\d+$/u.test(target)) {
					out.ms = Number(target);
				} else if (
					target.startsWith("http://") ||
					target.startsWith("https://") ||
					target.startsWith("/")
				) {
					out.url = target;
				} else if (pos.length === 1 && pos[0] !== undefined && isLikelyTargetToken(pos[0])) {
					Object.assign(out, refOrSelectorArg(pos[0]));
				} else {
					out.text = target;
				}
			}
			return { verb, args: out };
		}
		case "snapshot": {
			const pos: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok === undefined) continue;
				if (tok === "--interactive") out.interactive = true;
				else if (tok === "--compact") out.compact = true;
				else if (tok === "--diff") out.diff = true;
				else if (tok === "--delta") out.delta = true;
				else if (tok === "--find" && tokens[i + 1] !== undefined) out.find = tokens[++i];
				else if (tok === "--within" && tokens[i + 1] !== undefined) out.within = tokens[++i];
				else if (tok === "--mode" && tokens[i + 1] !== undefined) out.mode = tokens[++i];
				else if (tok === "--depth" && tokens[i + 1] !== undefined) {
					const n = Number(tokens[++i]);
					if (Number.isFinite(n)) out.depth = n;
				} else if (tok === "--maxItems" && tokens[i + 1] !== undefined) {
					const n = Number(tokens[++i]);
					if (Number.isFinite(n)) out.maxItems = n;
				} else {
					pos.push(tok);
				}
			}
			if (pos[0] !== undefined && out.within === undefined) {
				out.within = pos[0];
			}
			return { verb, args: out };
		}
		case "screenshot": {
			const pos: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok === undefined) continue;
				if (tok === "--fullPage") out.fullPage = true;
				else if (tok === "--selector" && tokens[i + 1] !== undefined) out.selector = tokens[++i];
				else if (tok === "--ref" && tokens[i + 1] !== undefined) out.ref = tokens[++i];
				else if (tok === "--format" && tokens[i + 1] !== undefined) out.format = tokens[++i];
				else if (tok === "--quality" && tokens[i + 1] !== undefined) {
					const n = Number(tokens[++i]);
					if (Number.isFinite(n)) out.quality = n;
				} else {
					pos.push(tok);
				}
			}
			if (pos[0] !== undefined && out.ref === undefined && out.selector === undefined) {
				Object.assign(out, refOrSelectorArg(pos[0]));
			}
			return { verb, args: out };
		}
		case "eval": {
			if (afterVerb.trim().length > 0) {
				out.expression = afterVerb.trim();
			}
			return { verb, args: out };
		}
		case "execute": {
			if (afterVerb.trim().length > 0) {
				out.code = afterVerb.trim();
			}
			return { verb, args: out };
		}
		case "dialog": {
			const action = tokens[0];
			if (action === "accept" || action === "dismiss" || action === "status") {
				out.action = action;
				if (action === "accept" && tokens.length > 1) {
					out.promptText = tokens.slice(1).join(" ");
				}
			} else {
				out.action = "status";
			}
			return { verb, args: out };
		}
		case "upload": {
			if (tokens[0] !== undefined) {
				Object.assign(out, refOrSelectorArg(tokens[0]));
			}
			if (tokens.length > 1) {
				out.files = tokens.slice(1);
			}
			return { verb, args: out };
		}
		default: {
			if (tokens.length > 0) {
				for (let i = 0; i < tokens.length; i++) {
					const tok = tokens[i];
					if (tok === undefined) continue;
					if (tok.startsWith("--") && tok.length > 2) {
						const key = tok.slice(2);
						const next = tokens[i + 1];
						if (next !== undefined && !next.startsWith("--")) {
							out[key] = next;
							i++;
						} else {
							out[key] = true;
						}
					} else if (out.target === undefined) {
						out.target = tok;
					}
				}
			}
			return { verb, args: out };
		}
	}
}
