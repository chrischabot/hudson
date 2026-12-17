type JsonSchemaDialect = "draft-07" | "draft-2020-12";

export const MAX_JSON_SCHEMA_DEPTH = 64;
const MAX_REGEX_PATTERN_LENGTH = 1024;
const MAX_REGEX_GROUP_DEPTH = 16;
const MAX_REGEX_QUANTIFIERS = 64;
const MAX_REGEX_REPEAT_BOUND = 1000;

export interface JsonSchemaIssue {
	readonly path: string;
	readonly segments: ReadonlyArray<string | number>;
	readonly keyword: string;
	readonly message: string;
}

interface JsonSchemaValidationOptions {
	readonly coerce?: boolean;
	readonly assertFormats?: boolean;
	readonly maxDepth?: number;
	readonly dialect?: JsonSchemaDialect;
}

type JsonSchemaValidationResult =
	| { readonly ok: true; readonly value: unknown }
	| { readonly ok: false; readonly issues: ReadonlyArray<JsonSchemaIssue> };

export interface CompiledJsonSchema {
	readonly ok: boolean;
	readonly dialect: JsonSchemaDialect;
	readonly schemaIssues: ReadonlyArray<JsonSchemaIssue>;
	readonly validate: (
		input: unknown,
		options?: JsonSchemaValidationOptions,
	) => JsonSchemaValidationResult;
}

type JsonPrimitiveType = "null" | "boolean" | "object" | "array" | "number" | "integer" | "string";

const VALID_JSON_TYPES: ReadonlySet<string> = new Set<JsonPrimitiveType>([
	"null",
	"boolean",
	"object",
	"array",
	"number",
	"integer",
	"string",
]);

const IDENTIFIER_SEGMENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/u;
const DATE_TIME_RE =
	/^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/u;
const HOSTNAME_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const URI_FORBIDDEN_CHARS = new Set(["<", ">", '"', "{", "}", "|", "\\", "^", "`"]);
const EMAIL_ATOM_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/u;
const NUMERIC_COERCE_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;
const INTEGER_COERCE_RE = /^[+-]?\d+$/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function isSchemaNode(value: unknown): value is boolean | Record<string, unknown> {
	return typeof value === "boolean" || isPlainObject(value);
}

function isNonNegativeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHexDigit(code: number): boolean {
	return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

function formatJsonSchemaPath(segments: ReadonlyArray<string | number>): string {
	if (segments.length === 0) return "$";
	let out = "$";
	for (const segment of segments) {
		if (typeof segment === "number") {
			out += `[${segment}]`;
		} else if (IDENTIFIER_SEGMENT_RE.test(segment)) {
			out += `.${segment}`;
		} else {
			out += `[${JSON.stringify(segment)}]`;
		}
	}
	return out;
}

function makeIssue(
	segments: ReadonlyArray<string | number>,
	keyword: string,
	message: string,
): JsonSchemaIssue {
	return { path: formatJsonSchemaPath(segments), segments: [...segments], keyword, message };
}

interface CharSummary {
	readonly wildcard: boolean;
	readonly chars: ReadonlySet<number>;
}

const WILDCARD_SUMMARY: CharSummary = { wildcard: true, chars: new Set() };
const EMPTY_SUMMARY: CharSummary = { wildcard: false, chars: new Set() };

function asciiRangeSet(ranges: ReadonlyArray<readonly [number, number]>): CharSummary {
	const chars = new Set<number>();
	for (const [start, end] of ranges) {
		for (let c = start; c <= end; c++) chars.add(c);
	}
	return { wildcard: false, chars };
}

const DIGIT_SUMMARY = asciiRangeSet([[48, 57]]);
const WORD_SUMMARY = asciiRangeSet([
	[48, 57],
	[65, 90],
	[95, 95],
	[97, 122],
]);
const SPACE_SUMMARY = asciiRangeSet([
	[9, 13],
	[32, 32],
]);

function singleCharSummary(ch: string): CharSummary {
	const code = ch.charCodeAt(0);
	if (code > 127) return WILDCARD_SUMMARY;
	return { wildcard: false, chars: new Set([code]) };
}

function unionCharSummaries(a: CharSummary, b: CharSummary): CharSummary {
	if (a.wildcard || b.wildcard) return WILDCARD_SUMMARY;
	const chars = new Set<number>(a.chars);
	for (const code of b.chars) chars.add(code);
	return { wildcard: false, chars };
}

function summariesOverlap(a: CharSummary, b: CharSummary): boolean {
	if (a.wildcard || b.wildcard) return true;
	for (const code of a.chars) {
		if (b.chars.has(code)) return true;
	}
	return false;
}

interface RegexSafetyResult {
	readonly safe: boolean;
	readonly reason?: string;
}

interface ParsedAtomSummary {
	readonly hasVariableQuantifier: boolean;
	readonly maxFixedExpansion: number;
	readonly nullable: boolean;
	readonly first: CharSummary;
}

interface ParsedQuantifier {
	readonly min: number;
	readonly max: number;
	readonly nextIndex: number;
}

function readEscapeSummary(
	pattern: string,
	slashIndex: number,
): { readonly nextIndex: number; readonly summary: CharSummary; readonly error?: string } {
	const next = pattern[slashIndex + 1];
	if (next === undefined) {
		return { nextIndex: slashIndex + 1, summary: EMPTY_SUMMARY, error: "Dangling escape in regex" };
	}
	if (next >= "1" && next <= "9") {
		return {
			nextIndex: slashIndex + 2,
			summary: WILDCARD_SUMMARY,
			error: "Backreferences are forbidden in untrusted JSON Schema patterns",
		};
	}
	if (next === "k") {
		return {
			nextIndex: slashIndex + 2,
			summary: WILDCARD_SUMMARY,
			error: "Named backreferences are forbidden in untrusted JSON Schema patterns",
		};
	}
	if (next === "d") return { nextIndex: slashIndex + 2, summary: DIGIT_SUMMARY };
	if (next === "w") return { nextIndex: slashIndex + 2, summary: WORD_SUMMARY };
	if (next === "s") return { nextIndex: slashIndex + 2, summary: SPACE_SUMMARY };
	if (next === "D" || next === "W" || next === "S" || next === "p" || next === "P") {
		if ((next === "p" || next === "P") && pattern[slashIndex + 2] === "{") {
			const close = pattern.indexOf("}", slashIndex + 3);
			return { nextIndex: close === -1 ? pattern.length : close + 1, summary: WILDCARD_SUMMARY };
		}
		return { nextIndex: slashIndex + 2, summary: WILDCARD_SUMMARY };
	}
	if (next === "b" || next === "B") {
		return { nextIndex: slashIndex + 2, summary: EMPTY_SUMMARY };
	}
	if (next === "x") {
		const hex = pattern.slice(slashIndex + 2, slashIndex + 4);
		if (hex.length === 2 && /^[0-9A-Fa-f]{2}$/u.test(hex)) {
			const code = Number.parseInt(hex, 16);
			return {
				nextIndex: slashIndex + 4,
				summary: code <= 127 ? { wildcard: false, chars: new Set([code]) } : WILDCARD_SUMMARY,
			};
		}
		return { nextIndex: slashIndex + 2, summary: singleCharSummary("x") };
	}
	if (next === "u") {
		if (pattern[slashIndex + 2] === "{") {
			const close = pattern.indexOf("}", slashIndex + 3);
			return { nextIndex: close === -1 ? pattern.length : close + 1, summary: WILDCARD_SUMMARY };
		}
		const hex = pattern.slice(slashIndex + 2, slashIndex + 6);
		if (hex.length === 4 && /^[0-9A-Fa-f]{4}$/u.test(hex)) {
			const code = Number.parseInt(hex, 16);
			return {
				nextIndex: slashIndex + 6,
				summary: code <= 127 ? { wildcard: false, chars: new Set([code]) } : WILDCARD_SUMMARY,
			};
		}
		return { nextIndex: slashIndex + 2, summary: singleCharSummary("u") };
	}
	if (next === "t") return { nextIndex: slashIndex + 2, summary: singleCharSummary("\t") };
	if (next === "n") return { nextIndex: slashIndex + 2, summary: singleCharSummary("\n") };
	if (next === "r") return { nextIndex: slashIndex + 2, summary: singleCharSummary("\r") };
	if (next === "f") return { nextIndex: slashIndex + 2, summary: singleCharSummary("\f") };
	if (next === "v") return { nextIndex: slashIndex + 2, summary: singleCharSummary("\v") };
	if (next === "0") return { nextIndex: slashIndex + 2, summary: singleCharSummary("\0") };
	return { nextIndex: slashIndex + 2, summary: singleCharSummary(next) };
}

function readCharClass(
	pattern: string,
	openIndex: number,
): { readonly nextIndex: number; readonly summary: CharSummary; readonly error?: string } {
	let i = openIndex + 1;
	const negated = pattern[i] === "^";
	if (negated) i++;
	const chars = new Set<number>();
	let wildcard = negated;
	let prevCode: number | undefined;
	while (i < pattern.length) {
		const ch = pattern[i];
		if (ch === undefined) break;
		if (ch === "]") {
			return {
				nextIndex: i + 1,
				summary: wildcard ? WILDCARD_SUMMARY : { wildcard: false, chars },
			};
		}
		let currentCode: number | undefined;
		if (ch === "\\") {
			const esc = readEscapeSummary(pattern, i);
			i = esc.nextIndex;
			if (esc.summary.wildcard) {
				wildcard = true;
			} else if (esc.summary.chars.size === 1) {
				for (const code of esc.summary.chars) {
					currentCode = code;
					chars.add(code);
				}
			} else {
				for (const code of esc.summary.chars) chars.add(code);
			}
		} else {
			const code = ch.charCodeAt(0);
			if (code <= 127) {
				currentCode = code;
				chars.add(code);
			} else {
				wildcard = true;
			}
			i++;
		}
		if (pattern[i] === "-" && pattern[i + 1] !== undefined && pattern[i + 1] !== "]") {
			i++;
			let endCode: number | undefined;
			if (pattern[i] === "\\") {
				const esc = readEscapeSummary(pattern, i);
				i = esc.nextIndex;
				if (esc.summary.wildcard) {
					wildcard = true;
				} else if (esc.summary.chars.size === 1) {
					for (const code of esc.summary.chars) endCode = code;
				} else {
					for (const code of esc.summary.chars) chars.add(code);
				}
			} else {
				const chEnd = pattern[i];
				if (chEnd !== undefined) {
					const code = chEnd.charCodeAt(0);
					if (code <= 127) endCode = code;
					else wildcard = true;
				}
				i++;
			}
			if (currentCode !== undefined && endCode !== undefined && endCode >= currentCode) {
				for (let c = currentCode; c <= endCode; c++) chars.add(c);
			} else if (prevCode !== undefined && endCode !== undefined) {
				wildcard = true;
			}
			prevCode = undefined;
		} else {
			prevCode = currentCode;
		}
	}
	return {
		nextIndex: pattern.length,
		summary: WILDCARD_SUMMARY,
		error: "Unterminated character class",
	};
}

function readQuantifier(pattern: string, index: number): ParsedQuantifier | undefined {
	const ch = pattern[index];
	if (ch === "*") {
		const lazy = pattern[index + 1] === "?" ? 1 : 0;
		return { min: 0, max: Number.POSITIVE_INFINITY, nextIndex: index + 1 + lazy };
	}
	if (ch === "+") {
		const lazy = pattern[index + 1] === "?" ? 1 : 0;
		return { min: 1, max: Number.POSITIVE_INFINITY, nextIndex: index + 1 + lazy };
	}
	if (ch === "?") {
		const lazy = pattern[index + 1] === "?" ? 1 : 0;
		return { min: 0, max: 1, nextIndex: index + 1 + lazy };
	}
	if (ch === "{") {
		const match = /^\{(\d+)(?:,(\d*))?\}(\??)/u.exec(pattern.slice(index));
		if (match !== null) {
			const min = Number(match[1]);
			const maxPart = match[2];
			const max =
				maxPart === undefined ? min : maxPart === "" ? Number.POSITIVE_INFINITY : Number(maxPart);
			return { min, max, nextIndex: index + match[0].length };
		}
	}
	return undefined;
}

export function analyzeRegexSafety(pattern: string): RegexSafetyResult {
	if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
		return {
			safe: false,
			reason: `Regex pattern length ${pattern.length} exceeds limit of ${MAX_REGEX_PATTERN_LENGTH}`,
		};
	}

	let index = 0;
	let quantifierCount = 0;
	let failureReason: string | undefined;

	function parseBranches(
		depth: number,
		stopAtParen: boolean,
	): {
		readonly branches: ReadonlyArray<ParsedAtomSummary>;
		readonly combined: ParsedAtomSummary;
	} {
		if (depth > MAX_REGEX_GROUP_DEPTH) {
			failureReason = `Regex nesting depth exceeds limit of ${MAX_REGEX_GROUP_DEPTH}`;
			return {
				branches: [],
				combined: {
					hasVariableQuantifier: false,
					maxFixedExpansion: 1,
					nullable: true,
					first: EMPTY_SUMMARY,
				},
			};
		}

		const branches: Array<ParsedAtomSummary> = [];

		while (index <= pattern.length && failureReason === undefined) {
			let branchHasVariableQuantifier = false;
			let branchFixedExpansion = 0;
			let branchNullable = true;
			let branchFirst: CharSummary = EMPTY_SUMMARY;
			let prevUnbounded: CharSummary | undefined;

			while (index < pattern.length && failureReason === undefined) {
				const ch = pattern[index];
				if (ch === undefined) break;
				if (ch === "|" || (stopAtParen && ch === ")")) break;

				let atom: ParsedAtomSummary;
				let isLookaround = false;
				let groupBranches: ReadonlyArray<ParsedAtomSummary> | undefined;

				if (ch === "(") {
					index++;
					if (pattern[index] === "?") {
						const marker = pattern[index + 1];
						if (marker === ":") {
							index += 2;
						} else if (marker === "=" || marker === "!") {
							isLookaround = true;
							index += 2;
						} else if (marker === "<") {
							const next2 = pattern[index + 2];
							if (next2 === "=" || next2 === "!") {
								isLookaround = true;
								index += 3;
							} else {
								const closeAngle = pattern.indexOf(">", index + 2);
								if (closeAngle === -1) {
									failureReason = "Malformed named capture group in regex";
									break;
								}
								index = closeAngle + 1;
							}
						} else {
							const colon = pattern.indexOf(":", index + 1);
							if (colon === -1) {
								failureReason = "Malformed group modifier in regex";
								break;
							}
							index = colon + 1;
						}
					}
					const inner = parseBranches(depth + 1, true);
					if (failureReason !== undefined) break;
					if (pattern[index] !== ")") {
						failureReason = "Unclosed group in regex";
						break;
					}
					index++;
					if (isLookaround && inner.combined.hasVariableQuantifier) {
						failureReason = "Lookaround containing quantifiers is forbidden in untrusted regex";
						break;
					}
					groupBranches = inner.branches;
					atom = isLookaround
						? {
								hasVariableQuantifier: false,
								maxFixedExpansion: 1,
								nullable: true,
								first: EMPTY_SUMMARY,
							}
						: inner.combined;
				} else if (ch === "[") {
					const cls = readCharClass(pattern, index);
					if (cls.error !== undefined) {
						failureReason = cls.error;
						break;
					}
					index = cls.nextIndex;
					atom = {
						hasVariableQuantifier: false,
						maxFixedExpansion: 1,
						nullable: false,
						first: cls.summary,
					};
				} else if (ch === "\\") {
					const esc = readEscapeSummary(pattern, index);
					if (esc.error !== undefined) {
						failureReason = esc.error;
						break;
					}
					index = esc.nextIndex;
					const isZeroWidth =
						esc.summary === EMPTY_SUMMARY &&
						(pattern[index - 1] === "b" || pattern[index - 1] === "B");
					atom = {
						hasVariableQuantifier: false,
						maxFixedExpansion: isZeroWidth ? 0 : 1,
						nullable: isZeroWidth,
						first: esc.summary,
					};
				} else if (ch === ".") {
					index++;
					atom = {
						hasVariableQuantifier: false,
						maxFixedExpansion: 1,
						nullable: false,
						first: WILDCARD_SUMMARY,
					};
				} else if (ch === "^" || ch === "$") {
					index++;
					atom = {
						hasVariableQuantifier: false,
						maxFixedExpansion: 0,
						nullable: true,
						first: EMPTY_SUMMARY,
					};
				} else if (ch === "*" || ch === "+" || ch === "?") {
					failureReason = "Unexpected quantifier without target atom in regex";
					break;
				} else {
					index++;
					atom = {
						hasVariableQuantifier: false,
						maxFixedExpansion: 1,
						nullable: false,
						first: singleCharSummary(ch),
					};
				}

				const quant = readQuantifier(pattern, index);
				if (quant !== undefined) {
					index = quant.nextIndex;
					quantifierCount++;
					if (quantifierCount > MAX_REGEX_QUANTIFIERS) {
						failureReason = `Regex quantifier count exceeds limit of ${MAX_REGEX_QUANTIFIERS}`;
						break;
					}
					if (
						quant.min > MAX_REGEX_REPEAT_BOUND ||
						(Number.isFinite(quant.max) && quant.max > MAX_REGEX_REPEAT_BOUND)
					) {
						failureReason = `Regex quantifier bound exceeds limit of ${MAX_REGEX_REPEAT_BOUND}`;
						break;
					}
					if (isLookaround) {
						failureReason = "Quantified lookaround is forbidden in untrusted regex";
						break;
					}
					const repeatsMultiple = quant.max > 1;
					const variableLength = quant.min !== quant.max;
					if (repeatsMultiple) {
						if (atom.hasVariableQuantifier) {
							failureReason = "Nested quantifier detected (ReDoS risk)";
							break;
						}
						if (atom.nullable) {
							failureReason = "Quantified nullable subexpression detected (ReDoS risk)";
							break;
						}
						if (groupBranches !== undefined && groupBranches.length > 1) {
							for (let a = 0; a < groupBranches.length; a++) {
								const left = groupBranches[a];
								if (left === undefined) continue;
								if (left.nullable) {
									failureReason = "Quantified alternation contains empty branch (ReDoS risk)";
									break;
								}
								for (let b = a + 1; b < groupBranches.length; b++) {
									const right = groupBranches[b];
									if (right !== undefined && summariesOverlap(left.first, right.first)) {
										failureReason = "Quantified alternation has overlapping branches (ReDoS risk)";
										break;
									}
								}
								if (failureReason !== undefined) break;
							}
							if (failureReason !== undefined) break;
						}
					}
					const multiplier = Number.isFinite(quant.max) ? quant.max : Math.max(1, quant.min);
					const expandedAtom = Math.max(1, atom.maxFixedExpansion) * multiplier;
					if (expandedAtom > MAX_REGEX_REPEAT_BOUND) {
						failureReason = `Regex expanded repetition count exceeds limit of ${MAX_REGEX_REPEAT_BOUND}`;
						break;
					}
					branchFixedExpansion += expandedAtom;
					if (branchFixedExpansion > MAX_REGEX_REPEAT_BOUND) {
						failureReason = `Regex expanded repetition count exceeds limit of ${MAX_REGEX_REPEAT_BOUND}`;
						break;
					}
					const isUnbounded =
						quant.max === Number.POSITIVE_INFINITY || (repeatsMultiple && variableLength);
					if (
						isUnbounded &&
						prevUnbounded !== undefined &&
						summariesOverlap(prevUnbounded, atom.first)
					) {
						failureReason = "Adjacent overlapping quantifiers detected (ReDoS risk)";
						break;
					}
					prevUnbounded = isUnbounded ? atom.first : undefined;
					if (variableLength) {
						branchHasVariableQuantifier = true;
					}
					if (branchNullable) {
						branchFirst = unionCharSummaries(branchFirst, atom.first);
					}
					if (quant.min > 0 && !atom.nullable) {
						branchNullable = false;
					}
				} else {
					branchFixedExpansion += atom.maxFixedExpansion;
					if (branchFixedExpansion > MAX_REGEX_REPEAT_BOUND) {
						failureReason = `Regex expanded repetition count exceeds limit of ${MAX_REGEX_REPEAT_BOUND}`;
						break;
					}
					if (atom.hasVariableQuantifier) {
						branchHasVariableQuantifier = true;
					}
					if (branchNullable) {
						branchFirst = unionCharSummaries(branchFirst, atom.first);
					}
					if (!atom.nullable) {
						branchNullable = false;
						prevUnbounded = undefined;
					}
				}
			}

			branches.push({
				hasVariableQuantifier: branchHasVariableQuantifier,
				maxFixedExpansion: Math.max(1, branchFixedExpansion),
				nullable: branchNullable,
				first: branchFirst,
			});

			if (pattern[index] === "|") {
				index++;
				continue;
			}
			break;
		}

		let combinedHasVariableQuantifier = false;
		let combinedMaxFixedExpansion = 1;
		let combinedNullable = false;
		let combinedFirst: CharSummary = EMPTY_SUMMARY;
		for (const branch of branches) {
			if (branch.hasVariableQuantifier) combinedHasVariableQuantifier = true;
			if (branch.maxFixedExpansion > combinedMaxFixedExpansion) {
				combinedMaxFixedExpansion = branch.maxFixedExpansion;
			}
			if (branch.nullable) combinedNullable = true;
			combinedFirst = unionCharSummaries(combinedFirst, branch.first);
		}
		return {
			branches,
			combined: {
				hasVariableQuantifier: combinedHasVariableQuantifier,
				maxFixedExpansion: combinedMaxFixedExpansion,
				nullable: combinedNullable,
				first: combinedFirst,
			},
		};
	}

	parseBranches(0, false);
	if (failureReason !== undefined) {
		return { safe: false, reason: failureReason };
	}
	if (index < pattern.length) {
		return { safe: false, reason: "Unexpected unmatched ')' in regex" };
	}
	return { safe: true };
}

function compileSafeRegex(
	pattern: string,
): { readonly ok: true; readonly regex: RegExp } | { readonly ok: false; readonly reason: string } {
	const safety = analyzeRegexSafety(pattern);
	if (!safety.safe) {
		return { ok: false, reason: safety.reason ?? "Unsafe regex pattern" };
	}
	try {
		return { ok: true, regex: new RegExp(pattern, "u") };
	} catch {
		try {
			return { ok: true, regex: new RegExp(pattern) };
		} catch {
			return { ok: false, reason: `Malformed JSON Schema: invalid regex "${pattern}"` };
		}
	}
}

function isLeapYear(year: number): boolean {
	return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
	switch (month) {
		case 1:
		case 3:
		case 5:
		case 7:
		case 8:
		case 10:
		case 12:
			return 31;
		case 4:
		case 6:
		case 9:
		case 11:
			return 30;
		case 2:
			return isLeapYear(year) ? 29 : 28;
		default:
			return 0;
	}
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
	if (month < 1 || month > 12) return false;
	const maxDay = daysInMonth(year, month);
	return day >= 1 && day <= maxDay;
}

function isValidTimeComponents(
	hour: number,
	minute: number,
	second: number,
	zulu: string | undefined,
	sign: string | undefined,
	offsetHourStr: string | undefined,
	offsetMinStr: string | undefined,
): boolean {
	if (hour < 0 || hour > 23) return false;
	if (minute < 0 || minute > 59) return false;
	if (second < 0 || second > 60) return false;
	let offsetMinutes = 0;
	if (zulu === undefined) {
		const oh = Number(offsetHourStr);
		const om = Number(offsetMinStr);
		if (oh < 0 || oh > 23 || om < 0 || om > 59) return false;
		offsetMinutes = (sign === "-" ? -1 : 1) * (oh * 60 + om);
	}
	if (second === 60) {
		const totalUtcMinutes = (hour * 60 + minute - offsetMinutes + 1440) % 1440;
		if (totalUtcMinutes !== 23 * 60 + 59) return false;
	}
	return true;
}

function isValidIpv4(value: string): boolean {
	const parts = value.split(".");
	if (parts.length !== 4) return false;
	for (const part of parts) {
		if (part.length === 0 || part.length > 3) return false;
		if (part.length > 1 && part.startsWith("0")) return false;
		for (let i = 0; i < part.length; i++) {
			const code = part.charCodeAt(i);
			if (code < 48 || code > 57) return false;
		}
		const n = Number(part);
		if (n < 0 || n > 255) return false;
	}
	return true;
}

function isValidIpv6Group(group: string): boolean {
	if (group.length < 1 || group.length > 4) return false;
	for (let i = 0; i < group.length; i++) {
		if (!isHexDigit(group.charCodeAt(i))) return false;
	}
	return true;
}

function isValidIpv6(value: string): boolean {
	if (value.length === 0 || value.includes("%")) return false;
	const doubleColonIndex = value.indexOf("::");
	if (doubleColonIndex !== -1 && value.indexOf("::", doubleColonIndex + 2) !== -1) {
		return false;
	}
	const hasCompression = doubleColonIndex !== -1;
	const sides = hasCompression ? value.split("::") : [value];
	if (sides.length > 2) return false;
	const leftRaw = sides[0] ?? "";
	const rightRaw = sides[1] ?? "";
	const leftParts = leftRaw === "" ? [] : leftRaw.split(":");
	const rightParts = rightRaw === "" ? [] : rightRaw.split(":");

	let ipv4Groups = 0;
	if (rightParts.length > 0) {
		const lastRight = rightParts[rightParts.length - 1];
		if (lastRight?.includes(".")) {
			if (!isValidIpv4(lastRight)) return false;
			rightParts.pop();
			ipv4Groups = 2;
		}
	} else if (!hasCompression && leftParts.length > 0) {
		const lastLeft = leftParts[leftParts.length - 1];
		if (lastLeft?.includes(".")) {
			if (!isValidIpv4(lastLeft)) return false;
			leftParts.pop();
			ipv4Groups = 2;
		}
	}

	for (const part of leftParts) {
		if (!isValidIpv6Group(part)) return false;
	}
	for (const part of rightParts) {
		if (!isValidIpv6Group(part)) return false;
	}

	const totalGroups = leftParts.length + rightParts.length + ipv4Groups;
	return hasCompression ? totalGroups < 8 : totalGroups === 8;
}

function isValidHostname(value: string): boolean {
	if (value.length === 0 || value.length > 253) return false;
	const normalized = value.endsWith(".") ? value.slice(0, -1) : value;
	if (normalized.length === 0 || normalized.length > 253) return false;
	const labels = normalized.split(".");
	for (const label of labels) {
		if (!HOSTNAME_LABEL_RE.test(label)) return false;
	}
	return true;
}

function isValidEmail(value: string): boolean {
	if (value.length < 3 || value.length > 254) return false;
	const atIndex = value.lastIndexOf("@");
	if (atIndex <= 0 || atIndex === value.length - 1) return false;
	const local = value.slice(0, atIndex);
	const domain = value.slice(atIndex + 1);
	if (local.length > 64) return false;
	if (local.startsWith('"') && local.endsWith('"') && local.length >= 2) {
		const inner = local.slice(1, -1);
		for (let i = 0; i < inner.length; i++) {
			const ch = inner.charCodeAt(i);
			if (ch < 32 || ch === 127) return false;
			if (inner[i] === "\\") {
				i++;
				if (i >= inner.length) return false;
			} else if (inner[i] === '"') {
				return false;
			}
		}
	} else if (!EMAIL_ATOM_RE.test(local)) {
		return false;
	}
	if (domain.startsWith("[") && domain.endsWith("]")) {
		const literal = domain.slice(1, -1);
		if (literal.toLowerCase().startsWith("ipv6:")) {
			return isValidIpv6(literal.slice(5));
		}
		return isValidIpv4(literal);
	}
	return isValidHostname(domain);
}

function isValidUri(value: string): boolean {
	if (value.length === 0) return false;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 32 || code >= 127) return false;
		const ch = value[i];
		if (ch !== undefined && URI_FORBIDDEN_CHARS.has(ch)) return false;
		if (ch === "%") {
			if (i + 2 >= value.length) return false;
			if (!isHexDigit(value.charCodeAt(i + 1)) || !isHexDigit(value.charCodeAt(i + 2))) {
				return false;
			}
			i += 2;
		}
	}
	if (!URI_SCHEME_RE.test(value)) return false;
	try {
		new URL(value);
		return true;
	} catch {
		return false;
	}
}

export function validateJsonSchemaFormat(format: string, value: string): boolean {
	switch (format) {
		case "date": {
			const match = DATE_RE.exec(value);
			if (!match) return false;
			return isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
		}
		case "time": {
			const match = TIME_RE.exec(value);
			if (!match) return false;
			return isValidTimeComponents(
				Number(match[1]),
				Number(match[2]),
				Number(match[3]),
				match[5],
				match[6],
				match[7],
				match[8],
			);
		}
		case "date-time": {
			const match = DATE_TIME_RE.exec(value);
			if (!match) return false;
			return (
				isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3])) &&
				isValidTimeComponents(
					Number(match[4]),
					Number(match[5]),
					Number(match[6]),
					match[8],
					match[9],
					match[10],
					match[11],
				)
			);
		}
		case "email":
			return isValidEmail(value);
		case "uri":
			return isValidUri(value);
		case "uuid":
			return UUID_RE.test(value);
		case "ipv4":
			return isValidIpv4(value);
		case "ipv6":
			return isValidIpv6(value);
		case "hostname":
			return isValidHostname(value);
		default:
			return true;
	}
}

export function resolveLocalJsonPointer(
	root: unknown,
	pointer: string,
):
	| { readonly ok: true; readonly target: unknown }
	| { readonly ok: false; readonly reason: string } {
	if (pointer === "#") {
		return { ok: true, target: root };
	}
	if (!pointer.startsWith("#/")) {
		return {
			ok: false,
			reason: `External or unsupported $ref "${pointer}" is not allowed; only local JSON Pointer "#..." references are supported`,
		};
	}
	const rawTokens = pointer.slice(2).split("/");
	let current: unknown = root;
	for (const rawToken of rawTokens) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(rawToken).replace(/~1/g, "/").replace(/~0/g, "~");
		} catch {
			return { ok: false, reason: `Malformed percent-encoding in $ref "${pointer}"` };
		}
		if (Array.isArray(current)) {
			if (!/^(?:0|[1-9]\d*)$/u.test(decoded)) {
				return { ok: false, reason: `Invalid array index "${decoded}" in $ref "${pointer}"` };
			}
			const idx = Number(decoded);
			if (idx >= current.length) {
				return { ok: false, reason: `Unresolvable $ref "${pointer}"` };
			}
			current = current[idx];
		} else if (isPlainObject(current)) {
			if (!Object.hasOwn(current, decoded)) {
				return { ok: false, reason: `Unresolvable $ref "${pointer}"` };
			}
			current = current[decoded];
		} else {
			return { ok: false, reason: `Unresolvable $ref "${pointer}"` };
		}
	}
	return { ok: true, target: current };
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a === "number" && typeof b === "number") {
		return Number.isNaN(a) && Number.isNaN(b);
	}
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
		return false;
	}
	const aIsArr = Array.isArray(a);
	const bIsArr = Array.isArray(b);
	if (aIsArr !== bIsArr) return false;
	if (aIsArr && bIsArr) {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!deepEqual(a[i], b[i])) return false;
		}
		return true;
	}
	const objA = a as Record<string, unknown>;
	const objB = b as Record<string, unknown>;
	const keysA = Object.keys(objA);
	const keysB = Object.keys(objB);
	if (keysA.length !== keysB.length) return false;
	for (const key of keysA) {
		if (!Object.hasOwn(objB, key)) return false;
		if (!deepEqual(objA[key], objB[key])) return false;
	}
	return true;
}

interface DecimalParts {
	readonly mantissa: bigint;
	readonly exponent: number;
}

function toExactDecimal(n: number): DecimalParts {
	if (n === 0) return { mantissa: 0n, exponent: 0 };
	const raw = n.toString().toLowerCase();
	const negative = raw.startsWith("-");
	const unsigned = negative ? raw.slice(1) : raw;
	const [coeff, expStr] = unsigned.split("e");
	const baseExp = expStr !== undefined ? Number(expStr) : 0;
	const [intPart = "0", fracPart = ""] = (coeff ?? "0").split(".");
	const digits = `${intPart}${fracPart}`.replace(/^0+/u, "") || "0";
	const mantissa = BigInt(digits) * (negative ? -1n : 1n);
	const exponent = baseExp - fracPart.length;
	return { mantissa, exponent };
}

function isMultipleOf(value: number, divisor: number): boolean {
	if (!Number.isFinite(value) || !Number.isFinite(divisor) || divisor <= 0) return false;
	if (value === 0) return true;
	const decVal = toExactDecimal(value);
	const decDiv = toExactDecimal(divisor);
	if (decDiv.mantissa === 0n) return false;
	const minExp = Math.min(decVal.exponent, decDiv.exponent);
	const valShift = decVal.exponent - minExp;
	const divShift = decDiv.exponent - minExp;
	if (valShift > 700 || divShift > 700) {
		return false;
	}
	const scaledVal = decVal.mantissa * 10n ** BigInt(valShift);
	const scaledDiv = decDiv.mantissa * 10n ** BigInt(divShift);
	return scaledVal % scaledDiv === 0n;
}

function detectDialect(schema: unknown, override?: JsonSchemaDialect): JsonSchemaDialect {
	if (override !== undefined) return override;
	if (!isPlainObject(schema)) return "draft-2020-12";
	const raw = schema.$schema;
	if (typeof raw === "string") {
		if (raw.includes("draft-07") || raw.includes("draft-06") || raw.includes("draft-04")) {
			return "draft-07";
		}
		if (raw.includes("2020-12")) {
			return "draft-2020-12";
		}
	}
	if (Array.isArray(schema.items) && !Object.hasOwn(schema, "prefixItems")) {
		return "draft-07";
	}
	return "draft-2020-12";
}

function hasUniqueStrings(list: ReadonlyArray<unknown>): boolean {
	const seen = new Set<string>();
	for (const item of list) {
		if (typeof item !== "string" || seen.has(item)) return false;
		seen.add(item);
	}
	return true;
}

function validateSchemaSubtree(
	root: unknown,
	startNode: unknown,
	startSegments: ReadonlyArray<string | number>,
	dialect: JsonSchemaDialect,
	maxDepth: number,
	visited: WeakSet<object>,
): ReadonlyArray<JsonSchemaIssue> {
	const issues: Array<JsonSchemaIssue> = [];

	function checkNode(node: unknown, segments: ReadonlyArray<string | number>, depth: number): void {
		if (depth > maxDepth) {
			issues.push(
				makeIssue(segments, "$schema", `Schema nesting exceeds maximum depth of ${maxDepth}`),
			);
			return;
		}
		if (typeof node === "boolean") return;
		if (!isPlainObject(node)) {
			issues.push(
				makeIssue(segments, "$schema", "Malformed JSON Schema: expected boolean or object"),
			);
			return;
		}
		if (visited.has(node)) return;
		visited.add(node);

		if (Object.hasOwn(node, "$ref")) {
			const ref = node.$ref;
			if (typeof ref !== "string") {
				issues.push(makeIssue(segments, "$ref", "Malformed JSON Schema: $ref must be a string"));
			} else {
				const resolved = resolveLocalJsonPointer(root, ref);
				if (!resolved.ok) {
					issues.push(makeIssue(segments, "$ref", resolved.reason));
				} else if (!isSchemaNode(resolved.target)) {
					issues.push(
						makeIssue(
							segments,
							"$ref",
							`Malformed JSON Schema: $ref "${ref}" does not point to a valid schema`,
						),
					);
				} else {
					checkNode(resolved.target, [...segments, "$ref"], depth + 1);
				}
			}
		}

		if (Object.hasOwn(node, "type")) {
			const t = node.type;
			if (typeof t === "string") {
				if (!VALID_JSON_TYPES.has(t)) {
					issues.push(makeIssue(segments, "type", `Malformed JSON Schema: unknown type "${t}"`));
				}
			} else if (Array.isArray(t)) {
				if (t.length === 0) {
					issues.push(
						makeIssue(segments, "type", "Malformed JSON Schema: type array must not be empty"),
					);
				}
				const seenTypes = new Set<string>();
				for (const item of t) {
					if (typeof item !== "string" || !VALID_JSON_TYPES.has(item)) {
						issues.push(
							makeIssue(segments, "type", "Malformed JSON Schema: invalid entry in type array"),
						);
					} else if (seenTypes.has(item)) {
						issues.push(
							makeIssue(
								segments,
								"type",
								`Malformed JSON Schema: duplicate type "${item}" in type array`,
							),
						);
					} else {
						seenTypes.add(item);
					}
				}
			} else {
				issues.push(
					makeIssue(
						segments,
						"type",
						"Malformed JSON Schema: type must be a string or array of strings",
					),
				);
			}
		}

		if (Object.hasOwn(node, "enum") && !Array.isArray(node.enum)) {
			issues.push(makeIssue(segments, "enum", "Malformed JSON Schema: enum must be an array"));
		}

		for (const key of ["allOf", "anyOf", "oneOf"] as const) {
			if (Object.hasOwn(node, key)) {
				const list = node[key];
				if (!Array.isArray(list) || list.length === 0) {
					issues.push(
						makeIssue(segments, key, `Malformed JSON Schema: ${key} must be a non-empty array`),
					);
				} else {
					for (let i = 0; i < list.length; i++) {
						checkNode(list[i], [...segments, key, i], depth + 1);
					}
				}
			}
		}

		for (const key of [
			"not",
			"if",
			"then",
			"else",
			"additionalProperties",
			"propertyNames",
			"contains",
		] as const) {
			if (Object.hasOwn(node, key)) {
				checkNode(node[key], [...segments, key], depth + 1);
			}
		}

		if (dialect === "draft-07" && Object.hasOwn(node, "additionalItems")) {
			checkNode(node.additionalItems, [...segments, "additionalItems"], depth + 1);
		}

		if (dialect === "draft-2020-12" && Object.hasOwn(node, "prefixItems")) {
			const prefix = node.prefixItems;
			if (!Array.isArray(prefix) || prefix.length === 0) {
				issues.push(
					makeIssue(
						segments,
						"prefixItems",
						"Malformed JSON Schema: prefixItems must be a non-empty array",
					),
				);
			} else {
				for (let i = 0; i < prefix.length; i++) {
					checkNode(prefix[i], [...segments, "prefixItems", i], depth + 1);
				}
			}
		}

		if (Object.hasOwn(node, "items")) {
			const items = node.items;
			if (Array.isArray(items)) {
				if (dialect === "draft-2020-12") {
					issues.push(
						makeIssue(
							segments,
							"items",
							"Malformed JSON Schema: Draft 2020-12 items must be a boolean or object schema, not an array",
						),
					);
				} else if (items.length === 0) {
					issues.push(
						makeIssue(
							segments,
							"items",
							"Malformed JSON Schema: Draft-07 tuple items must be a non-empty array",
						),
					);
				} else {
					for (let i = 0; i < items.length; i++) {
						checkNode(items[i], [...segments, "items", i], depth + 1);
					}
				}
			} else {
				checkNode(items, [...segments, "items"], depth + 1);
			}
		}

		if (Object.hasOwn(node, "required")) {
			const req = node.required;
			if (!Array.isArray(req) || !req.every((item) => typeof item === "string")) {
				issues.push(
					makeIssue(segments, "required", "Malformed JSON Schema: required must be a string array"),
				);
			} else if (!hasUniqueStrings(req)) {
				issues.push(
					makeIssue(
						segments,
						"required",
						"Malformed JSON Schema: required must contain unique property names",
					),
				);
			}
		}

		if (Object.hasOwn(node, "properties")) {
			const props = node.properties;
			if (!isPlainObject(props)) {
				issues.push(
					makeIssue(segments, "properties", "Malformed JSON Schema: properties must be an object"),
				);
			} else {
				for (const key of Object.keys(props)) {
					checkNode(props[key], [...segments, "properties", key], depth + 1);
				}
			}
		}

		if (Object.hasOwn(node, "patternProperties")) {
			const patProps = node.patternProperties;
			if (!isPlainObject(patProps)) {
				issues.push(
					makeIssue(
						segments,
						"patternProperties",
						"Malformed JSON Schema: patternProperties must be an object",
					),
				);
			} else {
				for (const pattern of Object.keys(patProps)) {
					const compiled = compileSafeRegex(pattern);
					if (!compiled.ok) {
						issues.push(
							makeIssue(
								[...segments, "patternProperties", pattern],
								"patternProperties",
								compiled.reason,
							),
						);
					}
					checkNode(patProps[pattern], [...segments, "patternProperties", pattern], depth + 1);
				}
			}
		}

		if (Object.hasOwn(node, "pattern")) {
			const pattern = node.pattern;
			if (typeof pattern !== "string") {
				issues.push(
					makeIssue(segments, "pattern", "Malformed JSON Schema: pattern must be a string"),
				);
			} else {
				const compiled = compileSafeRegex(pattern);
				if (!compiled.ok) {
					issues.push(makeIssue(segments, "pattern", compiled.reason));
				}
			}
		}

		if (Object.hasOwn(node, "format") && typeof node.format !== "string") {
			issues.push(makeIssue(segments, "format", "Malformed JSON Schema: format must be a string"));
		}

		for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const) {
			if (Object.hasOwn(node, key)) {
				const value = node[key];
				if (typeof value !== "number" || !Number.isFinite(value)) {
					issues.push(
						makeIssue(segments, key, `Malformed JSON Schema: ${key} must be a finite number`),
					);
				}
			}
		}

		if (Object.hasOwn(node, "multipleOf")) {
			const value = node.multipleOf;
			if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
				issues.push(
					makeIssue(
						segments,
						"multipleOf",
						"Malformed JSON Schema: multipleOf must be a finite number > 0",
					),
				);
			}
		}

		for (const key of [
			"minLength",
			"maxLength",
			"minItems",
			"maxItems",
			"minProperties",
			"maxProperties",
			"minContains",
			"maxContains",
		] as const) {
			if (Object.hasOwn(node, key) && !isNonNegativeInt(node[key])) {
				issues.push(
					makeIssue(segments, key, `Malformed JSON Schema: ${key} must be a non-negative integer`),
				);
			}
		}

		if (Object.hasOwn(node, "uniqueItems") && typeof node.uniqueItems !== "boolean") {
			issues.push(
				makeIssue(segments, "uniqueItems", "Malformed JSON Schema: uniqueItems must be a boolean"),
			);
		}

		if (Object.hasOwn(node, "dependentRequired")) {
			const depReq = node.dependentRequired;
			if (!isPlainObject(depReq)) {
				issues.push(
					makeIssue(
						segments,
						"dependentRequired",
						"Malformed JSON Schema: dependentRequired must be an object",
					),
				);
			} else {
				for (const key of Object.keys(depReq)) {
					const list = depReq[key];
					if (!Array.isArray(list) || !hasUniqueStrings(list)) {
						issues.push(
							makeIssue(
								[...segments, "dependentRequired", key],
								"dependentRequired",
								"Malformed JSON Schema: dependentRequired values must be unique string arrays",
							),
						);
					}
				}
			}
		}

		if (Object.hasOwn(node, "dependentSchemas")) {
			const depSchemas = node.dependentSchemas;
			if (!isPlainObject(depSchemas)) {
				issues.push(
					makeIssue(
						segments,
						"dependentSchemas",
						"Malformed JSON Schema: dependentSchemas must be an object",
					),
				);
			} else {
				for (const key of Object.keys(depSchemas)) {
					checkNode(depSchemas[key], [...segments, "dependentSchemas", key], depth + 1);
				}
			}
		}

		if (Object.hasOwn(node, "dependencies")) {
			const deps = node.dependencies;
			if (!isPlainObject(deps)) {
				issues.push(
					makeIssue(
						segments,
						"dependencies",
						"Malformed JSON Schema: dependencies must be an object",
					),
				);
			} else {
				for (const key of Object.keys(deps)) {
					const entry = deps[key];
					if (Array.isArray(entry)) {
						if (!hasUniqueStrings(entry)) {
							issues.push(
								makeIssue(
									[...segments, "dependencies", key],
									"dependencies",
									"Malformed JSON Schema: dependency array must contain unique strings",
								),
							);
						}
					} else {
						checkNode(entry, [...segments, "dependencies", key], depth + 1);
					}
				}
			}
		}

		for (const defKey of ["$defs", "definitions"] as const) {
			if (Object.hasOwn(node, defKey)) {
				const defs = node[defKey];
				if (!isPlainObject(defs)) {
					issues.push(
						makeIssue(segments, defKey, `Malformed JSON Schema: ${defKey} must be an object`),
					);
				} else {
					for (const key of Object.keys(defs)) {
						checkNode(defs[key], [...segments, defKey, key], depth + 1);
					}
				}
			}
		}
	}

	checkNode(startNode, startSegments, 0);
	return issues;
}

function matchesJsonType(value: unknown, expected: JsonPrimitiveType): boolean {
	switch (expected) {
		case "null":
			return value === null;
		case "boolean":
			return typeof value === "boolean";
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "integer":
			return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
		case "array":
			return Array.isArray(value);
		case "object":
			return isPlainObject(value);
	}
}

function coercePrimitive(value: unknown, allowedTypes: ReadonlyArray<JsonPrimitiveType>): unknown {
	for (const t of allowedTypes) {
		if (matchesJsonType(value, t)) return value;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (allowedTypes.includes("null") && trimmed === "null") {
			return null;
		}
		if (allowedTypes.includes("boolean")) {
			if (trimmed === "true") return true;
			if (trimmed === "false") return false;
		}
		if (allowedTypes.includes("integer") && INTEGER_COERCE_RE.test(trimmed)) {
			const parsed = Number(trimmed);
			if (Number.isSafeInteger(parsed)) return parsed;
		}
		if (allowedTypes.includes("number") && NUMERIC_COERCE_RE.test(trimmed)) {
			const parsed = Number(trimmed);
			if (Number.isFinite(parsed)) return parsed;
		}
	}
	if (allowedTypes.includes("string")) {
		if (typeof value === "number" && Number.isFinite(value)) return String(value);
		if (typeof value === "boolean") return value ? "true" : "false";
	}
	return value;
}

interface EvalContext {
	readonly root: unknown;
	readonly dialect: JsonSchemaDialect;
	readonly coerce: boolean;
	readonly assertFormats: boolean;
	readonly maxDepth: number;
	readonly targetIssueCache: Map<object, ReadonlyArray<JsonSchemaIssue>>;
}

function getTargetStructuralIssues(
	ctx: EvalContext,
	target: unknown,
	segments: ReadonlyArray<string | number>,
): ReadonlyArray<JsonSchemaIssue> {
	if (typeof target === "boolean") return [];
	if (!isPlainObject(target)) {
		return [
			makeIssue(segments, "$ref", "Malformed JSON Schema: $ref target must be boolean or object"),
		];
	}
	const cached = ctx.targetIssueCache.get(target);
	if (cached !== undefined) return cached;
	const targetIssues = validateSchemaSubtree(
		ctx.root,
		target,
		segments,
		ctx.dialect,
		ctx.maxDepth,
		new WeakSet(),
	);
	ctx.targetIssueCache.set(target, targetIssues);
	return targetIssues;
}

function evaluateSchemaNode(
	ctx: EvalContext,
	schema: unknown,
	input: unknown,
	segments: ReadonlyArray<string | number>,
	depth: number,
	activeRefsAtPath: ReadonlySet<string>,
): JsonSchemaValidationResult {
	if (depth > ctx.maxDepth) {
		return {
			ok: false,
			issues: [
				makeIssue(segments, "maxDepth", `Validation exceeded maximum depth of ${ctx.maxDepth}`),
			],
		};
	}

	if (schema === true) {
		return { ok: true, value: input };
	}
	if (schema === false) {
		return {
			ok: false,
			issues: [makeIssue(segments, "$schema", "Value is rejected by false schema")],
		};
	}
	if (!isPlainObject(schema)) {
		return {
			ok: false,
			issues: [makeIssue(segments, "$schema", "Malformed JSON Schema: expected boolean or object")],
		};
	}

	const issues: Array<JsonSchemaIssue> = [];
	let currentValue: unknown = input;

	if (Object.hasOwn(schema, "$ref")) {
		const ref = schema.$ref;
		if (typeof ref !== "string") {
			return {
				ok: false,
				issues: [makeIssue(segments, "$ref", "Malformed JSON Schema: $ref must be a string")],
			};
		}
		if (activeRefsAtPath.has(ref)) {
			return {
				ok: false,
				issues: [makeIssue(segments, "$ref", `Cyclic $ref detected for "${ref}"`)],
			};
		}
		const resolved = resolveLocalJsonPointer(ctx.root, ref);
		if (!resolved.ok) {
			return { ok: false, issues: [makeIssue(segments, "$ref", resolved.reason)] };
		}
		const targetStructuralIssues = getTargetStructuralIssues(ctx, resolved.target, segments);
		if (targetStructuralIssues.length > 0) {
			return { ok: false, issues: targetStructuralIssues };
		}
		const nextRefs = new Set(activeRefsAtPath);
		nextRefs.add(ref);
		const refResult = evaluateSchemaNode(
			ctx,
			resolved.target,
			currentValue,
			segments,
			depth + 1,
			nextRefs,
		);
		if (!refResult.ok) {
			issues.push(...refResult.issues);
		} else {
			currentValue = refResult.value;
		}
		if (ctx.dialect === "draft-07") {
			return issues.length === 0 ? { ok: true, value: currentValue } : { ok: false, issues };
		}
	}

	if (Object.hasOwn(schema, "type")) {
		const rawType = schema.type;
		const allowedTypes: ReadonlyArray<JsonPrimitiveType> | undefined =
			typeof rawType === "string" && VALID_JSON_TYPES.has(rawType)
				? [rawType as JsonPrimitiveType]
				: Array.isArray(rawType) &&
						rawType.length > 0 &&
						rawType.every((item) => typeof item === "string" && VALID_JSON_TYPES.has(item))
					? (rawType as ReadonlyArray<JsonPrimitiveType>)
					: undefined;
		if (allowedTypes === undefined) {
			return {
				ok: false,
				issues: [makeIssue(segments, "type", "Malformed JSON Schema: invalid type keyword")],
			};
		}
		if (ctx.coerce) {
			currentValue = coercePrimitive(currentValue, allowedTypes);
		}
		if (!allowedTypes.some((t) => matchesJsonType(currentValue, t))) {
			issues.push(makeIssue(segments, "type", `Expected type ${allowedTypes.join(" | ")}`));
		}
	}

	if (Object.hasOwn(schema, "const")) {
		if (!deepEqual(currentValue, schema.const)) {
			issues.push(makeIssue(segments, "const", "Value does not match const constraint"));
		}
	}

	if (Object.hasOwn(schema, "enum") && Array.isArray(schema.enum)) {
		if (!schema.enum.some((entry) => deepEqual(currentValue, entry))) {
			issues.push(makeIssue(segments, "enum", "Value is not one of the allowed enum values"));
		}
	}

	if (typeof currentValue === "number" && Number.isFinite(currentValue)) {
		if (typeof schema.minimum === "number" && currentValue < schema.minimum) {
			issues.push(
				makeIssue(segments, "minimum", `Expected number >= ${schema.minimum}, got ${currentValue}`),
			);
		}
		if (typeof schema.maximum === "number" && currentValue > schema.maximum) {
			issues.push(
				makeIssue(segments, "maximum", `Expected number <= ${schema.maximum}, got ${currentValue}`),
			);
		}
		if (typeof schema.exclusiveMinimum === "number" && currentValue <= schema.exclusiveMinimum) {
			issues.push(
				makeIssue(
					segments,
					"exclusiveMinimum",
					`Expected number > ${schema.exclusiveMinimum}, got ${currentValue}`,
				),
			);
		}
		if (typeof schema.exclusiveMaximum === "number" && currentValue >= schema.exclusiveMaximum) {
			issues.push(
				makeIssue(
					segments,
					"exclusiveMaximum",
					`Expected number < ${schema.exclusiveMaximum}, got ${currentValue}`,
				),
			);
		}
		if (typeof schema.multipleOf === "number" && !isMultipleOf(currentValue, schema.multipleOf)) {
			issues.push(
				makeIssue(
					segments,
					"multipleOf",
					`Expected number to be a multiple of ${schema.multipleOf}`,
				),
			);
		}
	}

	if (typeof currentValue === "string") {
		const codePointLength =
			Object.hasOwn(schema, "minLength") || Object.hasOwn(schema, "maxLength")
				? Array.from(currentValue).length
				: 0;
		if (typeof schema.minLength === "number" && codePointLength < schema.minLength) {
			issues.push(
				makeIssue(
					segments,
					"minLength",
					`Expected string length >= ${schema.minLength}, got ${codePointLength}`,
				),
			);
		}
		if (typeof schema.maxLength === "number" && codePointLength > schema.maxLength) {
			issues.push(
				makeIssue(
					segments,
					"maxLength",
					`Expected string length <= ${schema.maxLength}, got ${codePointLength}`,
				),
			);
		}
		if (typeof schema.pattern === "string") {
			const compiled = compileSafeRegex(schema.pattern);
			if (!compiled.ok) {
				issues.push(makeIssue(segments, "pattern", compiled.reason));
			} else if (!compiled.regex.test(currentValue)) {
				issues.push(
					makeIssue(segments, "pattern", `String does not match pattern "${schema.pattern}"`),
				);
			}
		}
		if (ctx.assertFormats && typeof schema.format === "string") {
			if (!validateJsonSchemaFormat(schema.format, currentValue)) {
				issues.push(
					makeIssue(segments, "format", `String does not match required format "${schema.format}"`),
				);
			}
		}
	}

	if (Array.isArray(currentValue)) {
		const nextArray = ctx.coerce ? [...currentValue] : currentValue;
		if (typeof schema.minItems === "number" && nextArray.length < schema.minItems) {
			issues.push(
				makeIssue(
					segments,
					"minItems",
					`Expected at least ${schema.minItems} items, got ${nextArray.length}`,
				),
			);
		}
		if (typeof schema.maxItems === "number" && nextArray.length > schema.maxItems) {
			issues.push(
				makeIssue(
					segments,
					"maxItems",
					`Expected at most ${schema.maxItems} items, got ${nextArray.length}`,
				),
			);
		}

		if (ctx.dialect === "draft-2020-12") {
			if (Array.isArray(schema.items)) {
				issues.push(
					makeIssue(
						segments,
						"items",
						"Malformed JSON Schema: Draft 2020-12 items must be a boolean or object schema, not an array",
					),
				);
			} else if (Array.isArray(schema.prefixItems)) {
				const prefixItems = schema.prefixItems as ReadonlyArray<unknown>;
				if (prefixItems.length === 0) {
					issues.push(
						makeIssue(
							segments,
							"prefixItems",
							"Malformed JSON Schema: prefixItems must be a non-empty array",
						),
					);
				}
				for (let i = 0; i < Math.min(prefixItems.length, nextArray.length); i++) {
					const res = evaluateSchemaNode(
						ctx,
						prefixItems[i],
						nextArray[i],
						[...segments, i],
						depth + 1,
						new Set(),
					);
					if (!res.ok) {
						issues.push(...res.issues);
					} else if (ctx.coerce) {
						nextArray[i] = res.value;
					}
				}
				if (Object.hasOwn(schema, "items")) {
					for (let i = prefixItems.length; i < nextArray.length; i++) {
						const res = evaluateSchemaNode(
							ctx,
							schema.items,
							nextArray[i],
							[...segments, i],
							depth + 1,
							new Set(),
						);
						if (!res.ok) {
							issues.push(...res.issues);
						} else if (ctx.coerce) {
							nextArray[i] = res.value;
						}
					}
				}
			} else if (Object.hasOwn(schema, "items")) {
				for (let i = 0; i < nextArray.length; i++) {
					const res = evaluateSchemaNode(
						ctx,
						schema.items,
						nextArray[i],
						[...segments, i],
						depth + 1,
						new Set(),
					);
					if (!res.ok) {
						issues.push(...res.issues);
					} else if (ctx.coerce) {
						nextArray[i] = res.value;
					}
				}
			}
		} else {
			if (Array.isArray(schema.items)) {
				const tupleItems = schema.items as ReadonlyArray<unknown>;
				if (tupleItems.length === 0) {
					issues.push(
						makeIssue(
							segments,
							"items",
							"Malformed JSON Schema: Draft-07 tuple items must be a non-empty array",
						),
					);
				}
				for (let i = 0; i < Math.min(tupleItems.length, nextArray.length); i++) {
					const res = evaluateSchemaNode(
						ctx,
						tupleItems[i],
						nextArray[i],
						[...segments, i],
						depth + 1,
						new Set(),
					);
					if (!res.ok) {
						issues.push(...res.issues);
					} else if (ctx.coerce) {
						nextArray[i] = res.value;
					}
				}
				if (Object.hasOwn(schema, "additionalItems")) {
					for (let i = tupleItems.length; i < nextArray.length; i++) {
						const res = evaluateSchemaNode(
							ctx,
							schema.additionalItems,
							nextArray[i],
							[...segments, i],
							depth + 1,
							new Set(),
						);
						if (!res.ok) {
							issues.push(...res.issues);
						} else if (ctx.coerce) {
							nextArray[i] = res.value;
						}
					}
				}
			} else if (Object.hasOwn(schema, "items")) {
				for (let i = 0; i < nextArray.length; i++) {
					const res = evaluateSchemaNode(
						ctx,
						schema.items,
						nextArray[i],
						[...segments, i],
						depth + 1,
						new Set(),
					);
					if (!res.ok) {
						issues.push(...res.issues);
					} else if (ctx.coerce) {
						nextArray[i] = res.value;
					}
				}
			}
		}

		if (schema.uniqueItems === true) {
			let duplicateFound = false;
			for (let i = 0; i < nextArray.length && !duplicateFound; i++) {
				for (let j = i + 1; j < nextArray.length; j++) {
					if (deepEqual(nextArray[i], nextArray[j])) {
						issues.push(
							makeIssue(
								[...segments, j],
								"uniqueItems",
								`Duplicate array item at index ${j} matches index ${i}`,
							),
						);
						duplicateFound = true;
						break;
					}
				}
			}
		}

		if (Object.hasOwn(schema, "contains")) {
			let matchCount = 0;
			for (let i = 0; i < nextArray.length; i++) {
				const res = evaluateSchemaNode(
					{ ...ctx, coerce: false },
					schema.contains,
					nextArray[i],
					[...segments, i],
					depth + 1,
					new Set(),
				);
				if (res.ok) matchCount++;
			}
			const minContains = typeof schema.minContains === "number" ? schema.minContains : 1;
			if (matchCount < minContains) {
				issues.push(
					makeIssue(
						segments,
						"contains",
						`Expected at least ${minContains} item(s) matching contains schema, got ${matchCount}`,
					),
				);
			}
			if (typeof schema.maxContains === "number" && matchCount > schema.maxContains) {
				issues.push(
					makeIssue(
						segments,
						"maxContains",
						`Expected at most ${schema.maxContains} item(s) matching contains schema, got ${matchCount}`,
					),
				);
			}
		}

		if (ctx.coerce) {
			currentValue = nextArray;
		}
	}

	if (isPlainObject(currentValue)) {
		const ownKeys = Object.keys(currentValue);
		const outObj: Record<string, unknown> = ctx.coerce ? {} : currentValue;
		if (ctx.coerce) {
			for (const key of ownKeys) {
				defineOwn(outObj, key, currentValue[key]);
			}
		}

		if (typeof schema.minProperties === "number" && ownKeys.length < schema.minProperties) {
			issues.push(
				makeIssue(
					segments,
					"minProperties",
					`Expected at least ${schema.minProperties} properties, got ${ownKeys.length}`,
				),
			);
		}
		if (typeof schema.maxProperties === "number" && ownKeys.length > schema.maxProperties) {
			issues.push(
				makeIssue(
					segments,
					"maxProperties",
					`Expected at most ${schema.maxProperties} properties, got ${ownKeys.length}`,
				),
			);
		}

		if (Array.isArray(schema.required)) {
			for (const reqKey of schema.required) {
				if (typeof reqKey === "string" && !Object.hasOwn(outObj, reqKey)) {
					issues.push(
						makeIssue([...segments, reqKey], "required", `Missing required property "${reqKey}"`),
					);
				}
			}
		}

		if (Object.hasOwn(schema, "propertyNames")) {
			for (const key of ownKeys) {
				const res = evaluateSchemaNode(
					{ ...ctx, coerce: false },
					schema.propertyNames,
					key,
					[...segments, key],
					depth + 1,
					new Set(),
				);
				if (!res.ok) {
					issues.push(
						makeIssue([...segments, key], "propertyNames", `Property name "${key}" is invalid`),
					);
				}
			}
		}

		const declaredProps = isPlainObject(schema.properties) ? schema.properties : undefined;
		const patternEntries: Array<{ readonly regex: RegExp; readonly subschema: unknown }> = [];
		if (isPlainObject(schema.patternProperties)) {
			for (const pattern of Object.keys(schema.patternProperties)) {
				const compiled = compileSafeRegex(pattern);
				if (!compiled.ok) {
					issues.push(makeIssue(segments, "patternProperties", compiled.reason));
				} else {
					patternEntries.push({
						regex: compiled.regex,
						subschema: schema.patternProperties[pattern],
					});
				}
			}
		}

		for (const key of ownKeys) {
			let matched = false;
			let valueForKey = outObj[key];

			if (declaredProps !== undefined && Object.hasOwn(declaredProps, key)) {
				matched = true;
				const res = evaluateSchemaNode(
					ctx,
					declaredProps[key],
					valueForKey,
					[...segments, key],
					depth + 1,
					new Set(),
				);
				if (!res.ok) {
					issues.push(...res.issues);
				} else if (ctx.coerce) {
					valueForKey = res.value;
					defineOwn(outObj, key, valueForKey);
				}
			}

			for (const entry of patternEntries) {
				if (entry.regex.test(key)) {
					matched = true;
					const res = evaluateSchemaNode(
						ctx,
						entry.subschema,
						valueForKey,
						[...segments, key],
						depth + 1,
						new Set(),
					);
					if (!res.ok) {
						issues.push(...res.issues);
					} else if (ctx.coerce) {
						valueForKey = res.value;
						defineOwn(outObj, key, valueForKey);
					}
				}
			}

			if (!matched && Object.hasOwn(schema, "additionalProperties")) {
				if (schema.additionalProperties === false) {
					issues.push(
						makeIssue(
							[...segments, key],
							"additionalProperties",
							`Unexpected additional property "${key}"`,
						),
					);
				} else {
					const res = evaluateSchemaNode(
						ctx,
						schema.additionalProperties,
						valueForKey,
						[...segments, key],
						depth + 1,
						new Set(),
					);
					if (!res.ok) {
						issues.push(...res.issues);
					} else if (ctx.coerce) {
						valueForKey = res.value;
						defineOwn(outObj, key, valueForKey);
					}
				}
			}
		}

		if (isPlainObject(schema.dependentRequired)) {
			for (const key of Object.keys(schema.dependentRequired)) {
				if (!Object.hasOwn(outObj, key)) continue;
				const deps = schema.dependentRequired[key];
				if (Array.isArray(deps)) {
					for (const reqKey of deps) {
						if (typeof reqKey === "string" && !Object.hasOwn(outObj, reqKey)) {
							issues.push(
								makeIssue(
									[...segments, reqKey],
									"dependentRequired",
									`Property "${reqKey}" is required when "${key}" is present`,
								),
							);
						}
					}
				}
			}
		}

		if (isPlainObject(schema.dependentSchemas)) {
			for (const key of Object.keys(schema.dependentSchemas)) {
				if (!Object.hasOwn(outObj, key)) continue;
				const res = evaluateSchemaNode(
					ctx,
					schema.dependentSchemas[key],
					outObj,
					segments,
					depth + 1,
					new Set(),
				);
				if (!res.ok) {
					issues.push(...res.issues);
				}
			}
		}

		if (isPlainObject(schema.dependencies)) {
			for (const key of Object.keys(schema.dependencies)) {
				if (!Object.hasOwn(outObj, key)) continue;
				const dep = schema.dependencies[key];
				if (Array.isArray(dep)) {
					for (const reqKey of dep) {
						if (typeof reqKey === "string" && !Object.hasOwn(outObj, reqKey)) {
							issues.push(
								makeIssue(
									[...segments, reqKey],
									"dependencies",
									`Property "${reqKey}" is required when "${key}" is present`,
								),
							);
						}
					}
				} else {
					const res = evaluateSchemaNode(ctx, dep, outObj, segments, depth + 1, new Set());
					if (!res.ok) {
						issues.push(...res.issues);
					}
				}
			}
		}

		if (ctx.coerce) {
			currentValue = outObj;
		}
	}

	if (Array.isArray(schema.allOf)) {
		for (const branch of schema.allOf) {
			const res = evaluateSchemaNode(
				ctx,
				branch,
				currentValue,
				segments,
				depth + 1,
				activeRefsAtPath,
			);
			if (!res.ok) {
				issues.push(...res.issues);
			} else if (ctx.coerce) {
				currentValue = res.value;
			}
		}
	}

	if (Array.isArray(schema.anyOf)) {
		let matched = false;
		let matchedValue: unknown = currentValue;
		for (const branch of schema.anyOf) {
			const res = evaluateSchemaNode(
				ctx,
				branch,
				currentValue,
				segments,
				depth + 1,
				activeRefsAtPath,
			);
			if (res.ok) {
				matched = true;
				matchedValue = res.value;
				break;
			}
		}
		if (!matched) {
			issues.push(makeIssue(segments, "anyOf", "Value does not match any schema in anyOf"));
		} else if (ctx.coerce) {
			currentValue = matchedValue;
		}
	}

	if (Array.isArray(schema.oneOf)) {
		let matchCount = 0;
		let matchedValue: unknown = currentValue;
		for (const branch of schema.oneOf) {
			const res = evaluateSchemaNode(
				ctx,
				branch,
				currentValue,
				segments,
				depth + 1,
				activeRefsAtPath,
			);
			if (res.ok) {
				matchCount++;
				matchedValue = res.value;
			}
		}
		if (matchCount === 0) {
			issues.push(makeIssue(segments, "oneOf", "Value matches 0 schemas in oneOf (expected 1)"));
		} else if (matchCount > 1) {
			issues.push(
				makeIssue(
					segments,
					"oneOf",
					`Value matches ${matchCount} schemas in oneOf (expected exactly 1)`,
				),
			);
		} else if (ctx.coerce) {
			currentValue = matchedValue;
		}
	}

	if (Object.hasOwn(schema, "not")) {
		const res = evaluateSchemaNode(
			{ ...ctx, coerce: false },
			schema.not,
			currentValue,
			segments,
			depth + 1,
			activeRefsAtPath,
		);
		if (res.ok) {
			issues.push(makeIssue(segments, "not", "Value must not match the schema in not"));
		}
	}

	if (Object.hasOwn(schema, "if")) {
		const cond = evaluateSchemaNode(
			{ ...ctx, coerce: false },
			schema.if,
			currentValue,
			segments,
			depth + 1,
			activeRefsAtPath,
		);
		if (cond.ok && Object.hasOwn(schema, "then")) {
			const thenRes = evaluateSchemaNode(
				ctx,
				schema.then,
				currentValue,
				segments,
				depth + 1,
				activeRefsAtPath,
			);
			if (!thenRes.ok) {
				issues.push(...thenRes.issues);
			} else if (ctx.coerce) {
				currentValue = thenRes.value;
			}
		} else if (!cond.ok && Object.hasOwn(schema, "else")) {
			const elseRes = evaluateSchemaNode(
				ctx,
				schema.else,
				currentValue,
				segments,
				depth + 1,
				activeRefsAtPath,
			);
			if (!elseRes.ok) {
				issues.push(...elseRes.issues);
			} else if (ctx.coerce) {
				currentValue = elseRes.value;
			}
		}
	}

	return issues.length === 0 ? { ok: true, value: currentValue } : { ok: false, issues };
}

function clampMaxDepth(maxDepth: number | undefined): number {
	if (maxDepth === undefined) return MAX_JSON_SCHEMA_DEPTH;
	if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) return 1;
	return Math.min(maxDepth, MAX_JSON_SCHEMA_DEPTH);
}

export function compileJsonSchema(
	schema: unknown,
	options?: JsonSchemaValidationOptions,
): CompiledJsonSchema {
	const dialect = detectDialect(schema, options?.dialect);
	const defaultMaxDepth = clampMaxDepth(options?.maxDepth);
	const schemaIssues = validateSchemaSubtree(
		schema,
		schema,
		[],
		dialect,
		defaultMaxDepth,
		new WeakSet(),
	);
	const ok = schemaIssues.length === 0;
	return {
		ok,
		dialect,
		schemaIssues,
		validate: (input, callOptions) => {
			const effectiveDialect = callOptions?.dialect ?? dialect;
			const effectiveMaxDepth = clampMaxDepth(callOptions?.maxDepth ?? defaultMaxDepth);
			if (effectiveDialect !== dialect) {
				const rechecked = validateSchemaSubtree(
					schema,
					schema,
					[],
					effectiveDialect,
					effectiveMaxDepth,
					new WeakSet(),
				);
				if (rechecked.length > 0) {
					return { ok: false, issues: rechecked };
				}
			} else if (!ok) {
				return { ok: false, issues: schemaIssues };
			}
			const ctx: EvalContext = {
				root: schema,
				dialect: effectiveDialect,
				coerce: callOptions?.coerce ?? options?.coerce ?? false,
				assertFormats: callOptions?.assertFormats ?? options?.assertFormats ?? true,
				maxDepth: effectiveMaxDepth,
				targetIssueCache: new Map(),
			};
			return evaluateSchemaNode(ctx, schema, input, [], 0, new Set());
		},
	};
}

export function validateJsonSchema(
	schema: unknown,
	input: unknown,
	options?: JsonSchemaValidationOptions,
): JsonSchemaValidationResult {
	return compileJsonSchema(schema, options).validate(input, options);
}
