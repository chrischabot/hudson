import { utf8ByteLength } from "@hudson/shared/output";
import { workerEntryUrl } from "@hudson/shared/worker-entry";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import execGrammar from "../vendor/codex/exec.lark" with { type: "text" };
import { vendoredGrammar } from "./tools/catalogue-helpers.ts";
import {
	CODEMODE_DEFAULT_OUTPUT_TOKENS,
	CODEMODE_MAX_OUTPUT_ITEMS,
	CODEMODE_MAX_TIMEOUT_MS,
	CodeModeError,
	type CodeModePragma,
	type CodeModeRunRequest,
	type CodeModeRunResult,
	CodeModeRuntime,
	type CodeModeRuntimeService,
	ToolExecutionError,
	type ToolExecutionResult,
} from "./types.ts";

export const CODEMODE_DEFAULT_SECTION_MAX_TOKENS = 3_000;
export const CODEMODE_DEFAULT_INTERRUPT_STEPS = 200_000;
export const CODEMODE_HARD_MAX_OUTPUT_CHARS = 16_777_216;
export const DEFAULT_CODEMODE_TIMEOUT_MS = 120_000;
const WORKER_SETTLE_WAIT_MS = 50;
const SHARED_ALIAS_MIN_CHARS = 40;

const PRAGMA_LINE_RE = /^[ \t]*\/\/\s*@(?:exec|options):\s*(.+)$/;
const EMPTY_PRAGMA_LINE_RE = /^[ \t]*\/\/\s*@(?:exec|options):\s*$/;
const ALLOWED_PRAGMA_KEYS = new Set(["max_output_tokens", "timeout_ms", "yield_time_ms"]);
const WRAPPER_START = "async function __hudson_script__() {\n";
const WRAPPER_END = "\n}\n";
const HELD_HELPER =
	'\nfunction isHeld(value){return Boolean(value&&typeof value==="object"&&value.held===true&&typeof value.confirmation==="string");}';

const tsTranspiler = new Bun.Transpiler({ loader: "ts", trimUnusedImports: false });

export interface PreparedScriptSource {
	readonly code: string;
	readonly body: string;
	readonly pragma: CodeModePragma;
	readonly maxOutputTokens: number;
	readonly requestedMaxOutputTokens?: number;
	readonly timeoutMs?: number;
	readonly yieldTimeMs?: number;
	readonly yieldUnsupportedNotice: boolean;
}

export interface CodeModeToolDeclaration {
	readonly name: string;
	readonly description?: string;
	readonly parameters?: Record<string, unknown>;
	readonly outputSchema?: Record<string, unknown>;
	readonly kind?: "function" | "custom" | "hosted";
	readonly namespace?: string;
}

export interface RenderCodeModeSectionOptions {
	readonly maxTokens?: number;
	readonly calibration?: number;
}

export type PrivacyTokenKind = "EMAIL" | "PHONE" | "CARD" | "SSN";

export interface CodeModePrivacySnapshot {
	readonly next: Readonly<Record<string, number>>;
	readonly toToken: Readonly<Record<string, string>>;
	readonly toValue: Readonly<Record<string, string>>;
}

export interface CodeModePrivacyTokenizeResult {
	readonly text: string;
	readonly changed: boolean;
	readonly count: number;
}

export interface CodeModePrivacyReconcileResult {
	readonly texts: readonly string[];
	readonly remapped: ReadonlyMap<string, string>;
	readonly count: number;
}

export interface CodeModePrivacyMap {
	readonly tokenizeText: (text: string) => CodeModePrivacyTokenizeResult;
	readonly detokenizeText: (text: string) => string;
	readonly detokenizeValue: <T>(value: T) => T;
	readonly containsToken: (value: unknown) => boolean;
	readonly forkScratch: () => CodeModePrivacyMap;
	readonly reconcileScratch: (
		scratch: CodeModePrivacyMap,
		texts: readonly string[],
	) => CodeModePrivacyReconcileResult;
	readonly snapshot: () => CodeModePrivacySnapshot;
}

interface WorkerToolBinding {
	readonly name: string;
	readonly alias: string;
}

type WorkerHostPacket =
	| {
			readonly kind: "run";
			readonly runId: string;
			readonly code: string;
			readonly seed: number;
			readonly nowMs: number;
			readonly allowedTools: readonly WorkerToolBinding[];
			readonly maxOutputChars: number;
			readonly maxOutputItems: number;
			readonly maxInterruptSteps: number;
			readonly interruptBuffer: SharedArrayBuffer;
	  }
	| {
			readonly kind: "tool_reply";
			readonly runId: string;
			readonly callId: string;
			readonly ok: true;
			readonly resultJson?: string;
	  }
	| {
			readonly kind: "tool_reply";
			readonly runId: string;
			readonly callId: string;
			readonly ok: false;
			readonly error: string;
			readonly errorCode?: string;
	  }
	| {
			readonly kind: "stop";
			readonly runId: string;
	  };

type WorkerFailureCode =
	| "syntax_error"
	| "runtime_error"
	| "timeout"
	| "interrupted"
	| "output_overflow";

type WorkerIncomingPacket =
	| {
			readonly kind: "tool_call";
			readonly runId: string;
			readonly callId: string;
			readonly toolName: string;
			readonly args: Record<string, unknown>;
			readonly wait: boolean;
	  }
	| ({ readonly kind: "completed"; readonly runId: string } & WorkerRunOutcome)
	| {
			readonly kind: "failed";
			readonly runId: string;
			readonly code: WorkerFailureCode;
			readonly message: string;
			readonly output: string;
			readonly truncated: boolean;
	  }
	| {
			readonly kind: "settled";
			readonly runId: string;
	  };

interface BunWorkerLike {
	postMessage(message: WorkerHostPacket): void;
	terminate(): void;
	ref?: () => void;
	unref?: () => void;
	addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
	addEventListener(type: "error", listener: (event: { readonly message?: string }) => void): void;
	addEventListener(type: "messageerror", listener: () => void): void;
	removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
	removeEventListener(
		type: "error",
		listener: (event: { readonly message?: string }) => void,
	): void;
	removeEventListener(type: "messageerror", listener: () => void): void;
}

type WorkerRunOutcome = Pick<
	CodeModeRunResult,
	"output" | "fullOutput" | "returnValue" | "truncated"
>;

interface MutableNestedCallEntry {
	readonly callId: string;
	readonly toolName: string;
	settled: boolean;
	isError: boolean;
}

function splitFirstLine(raw: string): {
	readonly firstLine: string;
	readonly linePrefix: string;
	readonly rest: string;
} {
	const lfIndex = raw.indexOf("\n");
	if (lfIndex < 0) {
		return {
			firstLine: raw.endsWith("\r") ? raw.slice(0, -1) : raw,
			linePrefix: raw,
			rest: "",
		};
	}
	const hasCr = lfIndex > 0 && raw.charCodeAt(lfIndex - 1) === 13;
	return {
		firstLine: hasCr ? raw.slice(0, lfIndex - 1) : raw.slice(0, lfIndex),
		linePrefix: raw.slice(0, lfIndex + 1),
		rest: raw.slice(lfIndex + 1),
	};
}

export function parseScriptPragma(raw: string): {
	readonly body: string;
	readonly pragma: CodeModePragma;
	readonly requestedMaxOutputTokens?: number;
} {
	const { firstLine, rest } = splitFirstLine(raw);
	if (EMPTY_PRAGMA_LINE_RE.test(firstLine)) {
		throw new CodeModeError({
			code: "invalid_pragma",
			message: "Invalid // @exec: JSON pragma on line 1.",
		});
	}
	const match = PRAGMA_LINE_RE.exec(firstLine);
	if (!match) {
		return {
			body: raw,
			pragma: { maxOutputTokens: CODEMODE_DEFAULT_OUTPUT_TOKENS },
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse((match[1] ?? "").trim());
	} catch {
		throw new CodeModeError({
			code: "invalid_pragma",
			message: "Invalid // @exec: JSON pragma on line 1.",
		});
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new CodeModeError({
			code: "invalid_pragma",
			message: "Invalid // @exec: pragma: expected a JSON object.",
		});
	}

	const record = parsed as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!ALLOWED_PRAGMA_KEYS.has(key)) {
			throw new CodeModeError({
				code: "invalid_pragma",
				message: `Unknown // @exec: option ${JSON.stringify(key)}.`,
			});
		}
	}

	let maxOutputTokens = CODEMODE_DEFAULT_OUTPUT_TOKENS;
	let requestedMaxOutputTokens: number | undefined;
	if (record.max_output_tokens !== undefined) {
		if (
			typeof record.max_output_tokens !== "number" ||
			!Number.isSafeInteger(record.max_output_tokens) ||
			record.max_output_tokens < 1
		) {
			throw new CodeModeError({
				code: "invalid_pragma",
				message: "max_output_tokens must be a positive integer.",
			});
		}
		maxOutputTokens = record.max_output_tokens;
		requestedMaxOutputTokens = record.max_output_tokens;
	}

	let timeoutMs: number | undefined;
	if (record.timeout_ms !== undefined) {
		if (
			typeof record.timeout_ms !== "number" ||
			!Number.isSafeInteger(record.timeout_ms) ||
			record.timeout_ms < 1 ||
			record.timeout_ms > CODEMODE_MAX_TIMEOUT_MS
		) {
			throw new CodeModeError({
				code: "invalid_pragma",
				message: `timeout_ms must be a positive integer up to ${CODEMODE_MAX_TIMEOUT_MS}.`,
			});
		}
		timeoutMs = record.timeout_ms;
	}

	let yieldTimeMs: number | undefined;
	if (record.yield_time_ms !== undefined) {
		if (
			typeof record.yield_time_ms !== "number" ||
			!Number.isSafeInteger(record.yield_time_ms) ||
			record.yield_time_ms < 0
		) {
			throw new CodeModeError({
				code: "invalid_pragma",
				message: "yield_time_ms must be a nonnegative integer.",
			});
		}
		yieldTimeMs = record.yield_time_ms;
	}

	return {
		body: rest,
		pragma: {
			maxOutputTokens,
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
			...(yieldTimeMs !== undefined ? { yieldTimeMs } : {}),
		},
		...(requestedMaxOutputTokens !== undefined ? { requestedMaxOutputTokens } : {}),
	};
}

export function transpileScriptBody(body: string): string {
	if (!body.trim()) return body;
	let compiled: string;
	try {
		compiled = tsTranspiler.transformSync(`${WRAPPER_START}${body}${WRAPPER_END}`);
	} catch (cause) {
		throw new CodeModeError({
			code: "syntax_error",
			message: cause instanceof Error ? cause.message : String(cause),
		});
	}
	const start = compiled.indexOf("{");
	const end = compiled.lastIndexOf("}");
	if (start < 0 || end <= start) return body;
	return compiled
		.slice(start + 1, end)
		.replace(/^\r?\n/u, "")
		.replace(/\r?\n$/u, "");
}

export function prepareScriptSource(raw: string): PreparedScriptSource {
	const { body, pragma, requestedMaxOutputTokens } = parseScriptPragma(raw);
	if (!body.trim()) {
		throw new CodeModeError({
			code: "empty_source",
			message: "Expected non-empty script source.",
		});
	}
	const compiled = transpileScriptBody(body);
	const vmOptions: Record<string, number> = {
		max_output_tokens: pragma.maxOutputTokens,
	};
	if (pragma.timeoutMs !== undefined) {
		vmOptions.timeout_ms = pragma.timeoutMs;
	}
	const header = `${"//" + " @options: "}${JSON.stringify(vmOptions)}\n`;
	const code = `${header}${compiled}${HELD_HELPER}`;
	return {
		code,
		body: compiled,
		pragma,
		maxOutputTokens: pragma.maxOutputTokens,
		...(requestedMaxOutputTokens !== undefined ? { requestedMaxOutputTokens } : {}),
		...(pragma.timeoutMs !== undefined ? { timeoutMs: pragma.timeoutMs } : {}),
		...(pragma.yieldTimeMs !== undefined ? { yieldTimeMs: pragma.yieldTimeMs } : {}),
		yieldUnsupportedNotice: pragma.yieldTimeMs !== undefined,
	};
}

export function bindScriptArguments(source: string, args: unknown): string {
	let serialized: string;
	try {
		serialized = JSON.stringify(args === undefined ? {} : args);
	} catch (cause) {
		throw new CodeModeError({
			code: "invalid_pragma",
			message: `Unable to serialize bound script arguments: ${cause instanceof Error ? cause.message : String(cause)}`,
		});
	}
	const binding = `const args = Object.freeze(${serialized});\n`;
	const { firstLine, linePrefix, rest } = splitFirstLine(source);
	if (PRAGMA_LINE_RE.test(firstLine)) {
		const prefixWithNewline = linePrefix.endsWith("\n") ? linePrefix : `${linePrefix}\n`;
		return `${prefixWithNewline}${binding}${rest}`;
	}
	return `${binding}${source}`;
}

export function loadExecLarkGrammar(): Effect.Effect<string> {
	return Effect.sync(() => vendoredGrammar(execGrammar).trim());
}

function estimateTokens(text: string, calibration = 1): number {
	const clamped = Number.isFinite(calibration) ? Math.min(2.5, Math.max(1, calibration)) : 1;
	return Math.ceil((utf8ByteLength(text) * clamped) / 4);
}

export function toCodeModeIdentifier(name: string): string {
	const cleaned = name.replace(/[^A-Za-z0-9_$]/gu, "_");
	if (cleaned.length === 0) return "_tool";
	return /^[0-9]/u.test(cleaned) ? `_${cleaned}` : cleaned;
}

function renderSchemaType(schema: unknown, depth = 0): string {
	if (!schema || typeof schema !== "object" || Array.isArray(schema) || depth > 5) {
		return "unknown";
	}
	const record = schema as Record<string, unknown>;
	if (record.const !== undefined) {
		return JSON.stringify(record.const);
	}
	if (Array.isArray(record.enum) && record.enum.length > 0) {
		return record.enum.map((item) => JSON.stringify(item)).join(" | ");
	}
	if (Array.isArray(record.anyOf) && record.anyOf.length > 0) {
		return record.anyOf.map((branch) => renderSchemaType(branch, depth + 1)).join(" | ");
	}
	if (Array.isArray(record.oneOf) && record.oneOf.length > 0) {
		return record.oneOf.map((branch) => renderSchemaType(branch, depth + 1)).join(" | ");
	}
	if (Array.isArray(record.type)) {
		return record.type.map((t) => renderSchemaType({ ...record, type: t }, depth + 1)).join(" | ");
	}
	const kind = record.type;
	if (kind === "string") return "string";
	if (kind === "number" || kind === "integer") return "number";
	if (kind === "boolean") return "boolean";
	if (kind === "null") return "null";
	if (kind === "array") {
		const itemType = renderSchemaType(record.items, depth + 1);
		return itemType.includes(" | ") ? `(${itemType})[]` : `${itemType}[]`;
	}
	if (kind === "object" || record.properties !== undefined) {
		const props =
			record.properties &&
			typeof record.properties === "object" &&
			!Array.isArray(record.properties)
				? (record.properties as Record<string, unknown>)
				: undefined;
		if (!props || Object.keys(props).length === 0) {
			if (record.additionalProperties && typeof record.additionalProperties === "object") {
				return `Record<string, ${renderSchemaType(record.additionalProperties, depth + 1)}>`;
			}
			return "Record<string, unknown>";
		}
		const required = new Set(
			Array.isArray(record.required)
				? record.required.filter((item): item is string => typeof item === "string")
				: [],
		);
		const fields = Object.entries(props).map(([key, propSchema]) => {
			const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? key : JSON.stringify(key);
			const optional = required.has(key) ? "" : "?";
			return `${safeKey}${optional}: ${renderSchemaType(propSchema, depth + 1)}`;
		});
		return `{ ${fields.join("; ")} }`;
	}
	return "unknown";
}

function compactOutputType(schema: Record<string, unknown>): string {
	return renderSchemaType(schema)
		.replace(/\s*\n\s*/gu, " ")
		.replace(/\s{2,}/gu, " ")
		.replace(/\{\s+/gu, "{ ")
		.replace(/\s+\}/gu, " }")
		.replace(/;\s*\}/gu, " }")
		.trim();
}

export function renderCodeModeSection(
	tools: readonly CodeModeToolDeclaration[],
	options?: RenderCodeModeSectionOptions,
): string {
	const budget = options?.maxTokens ?? CODEMODE_DEFAULT_SECTION_MAX_TOKENS;
	const calibration = options?.calibration ?? 1;
	const cheatsheet = [
		"Code mode (`exec`): QuickJS async TS/JS (all I/O via `tools.*`; <=1 MiB/call).",
		"Batch via `Promise.allSettled`; output via `return`/`text()`/`console.log()`/`print()`/`exit()`.",
		`Call \`tools.name(args)\`, \`tools.ns__name(args)\`, or \`tool(name,args,{wait?})\`. Globals: \`ALL_TOOLS\`, \`store(k,v)\`, \`load(k)\`, \`isHeld(v)\`. Line-1 \`${"//" + " @exec: "}{"max_output_tokens":8000,"timeout_ms":60000}\`.`,
	].join("\n");

	const entries = tools
		.filter((tool) => tool.name !== "exec")
		.map((tool) => ({
			name: toCodeModeIdentifier(tool.name),
			output: tool.outputSchema ? compactOutputType(tool.outputSchema) : undefined,
		}));

	const outputCounts = new Map<string, number>();
	for (const entry of entries) {
		if (!entry.output) continue;
		outputCounts.set(entry.output, (outputCounts.get(entry.output) ?? 0) + 1);
	}

	const sharedAliases = new Map<string, string>();
	const aliasLines: string[] = [];
	let aliasIndex = 0;
	for (const [typeText, count] of outputCounts) {
		if (count < 2 || typeText.length < SHARED_ALIAS_MIN_CHARS) continue;
		const alias = `Out${++aliasIndex}`;
		sharedAliases.set(typeText, alias);
		aliasLines.push(`type ${alias} = ${typeText};`);
	}

	const typeHeader = [
		"type ToolFn<R = unknown> = (args?: Record<string, unknown>) => Promise<R>;",
		...aliasLines,
	].join("\n");

	const typedLines: string[] = [];
	const untypedNames: string[] = [];
	let tokens = estimateTokens(
		`${cheatsheet}\n\n${typeHeader}\ndeclare const tools: {\n};`,
		calibration,
	);

	for (const entry of entries) {
		if (entry.output) {
			const ret = sharedAliases.get(entry.output) ?? entry.output;
			const line = `  ${entry.name}: ToolFn<${ret}>;`;
			const cost = estimateTokens(`${line}\n`, calibration);
			if (tokens + cost > budget) continue;
			tokens += cost;
			typedLines.push(line);
		} else {
			const piece = `${entry.name}: ToolFn;`;
			const cost = estimateTokens(`${piece} `, calibration);
			if (tokens + cost > budget) continue;
			tokens += cost;
			untypedNames.push(piece);
		}
	}

	const bodyLines = [
		...typedLines,
		...(untypedNames.length > 0 ? [`  ${untypedNames.join(" ")}`] : []),
	];
	return `${cheatsheet}\n\n${typeHeader}\ndeclare const tools: {\n${bodyLines.join("\n")}\n};`;
}

const PRIVACY_TOKEN_RE = /\[(EMAIL|PHONE|CARD|SSN)_[1-9]\d*\]/gu;
const PRIVACY_EMAIL_RE =
	/(?<![A-Za-z0-9._%+-])([A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+)(?![A-Za-z0-9._%+-])/gu;
const PRIVACY_SSN_RE = /\b(?!000|666|9\d\d)(\d{3})-(?!00)(\d{2})-(?!0000)(\d{4})\b/gu;
const PRIVACY_CARD_RE = /(?<![\d-])(?:\d[ -]?){13,19}(?![\d-])/gu;
const PRIVACY_PHONE_RE =
	/(?<![\w+])(?:\+\d{1,3}[\s.-])?(?:\(\d{3}\)[\s.-]?|\d{3}[\s.-])\d{3}[\s.-]\d{4}\b/gu;

function luhnValid(digits: string): boolean {
	if (digits.length < 13 || digits.length > 19) return false;
	let sum = 0;
	let alternate = false;
	for (let i = digits.length - 1; i >= 0; i--) {
		let digit = digits.charCodeAt(i) - 48;
		if (digit < 0 || digit > 9) return false;
		if (alternate) {
			digit *= 2;
			if (digit > 9) digit -= 9;
		}
		sum += digit;
		alternate = !alternate;
	}
	return sum % 10 === 0;
}

interface MutablePrivacyState {
	readonly next: Record<string, number>;
	readonly toToken: Record<string, string>;
	readonly toValue: Record<string, string>;
}

function assignPrivacyToken(
	state: MutablePrivacyState,
	kind: PrivacyTokenKind,
	raw: string,
): string {
	const key = `${kind}:${raw}`;
	const existing = state.toToken[key];
	if (existing !== undefined) return existing;
	const index = (state.next[kind] ?? 0) + 1;
	state.next[kind] = index;
	const token = `[${kind}_${index}]`;
	state.toToken[key] = token;
	state.toValue[token] = raw;
	return token;
}

function parseTokenKind(token: string): PrivacyTokenKind | undefined {
	if (token.startsWith("[EMAIL_")) return "EMAIL";
	if (token.startsWith("[SSN_")) return "SSN";
	if (token.startsWith("[CARD_")) return "CARD";
	if (token.startsWith("[PHONE_")) return "PHONE";
	return undefined;
}

function containsPrivacyTokenInValue(value: unknown): boolean {
	if (typeof value === "string") {
		PRIVACY_TOKEN_RE.lastIndex = 0;
		return PRIVACY_TOKEN_RE.test(value);
	}
	if (Array.isArray(value)) {
		return value.some(containsPrivacyTokenInValue);
	}
	if (value && typeof value === "object") {
		for (const item of Object.values(value)) {
			if (containsPrivacyTokenInValue(item)) return true;
		}
	}
	return false;
}

function detokenizeString(text: string, toValue: Readonly<Record<string, string>>): string {
	if (!text.includes("[")) return text;
	return text.replace(PRIVACY_TOKEN_RE, (token) => toValue[token] ?? token);
}

function detokenizeRecursive<T>(value: T, toValue: Readonly<Record<string, string>>): T {
	if (typeof value === "string") {
		return detokenizeString(value, toValue) as T;
	}
	if (Array.isArray(value)) {
		let changed = false;
		const mapped = value.map((item) => {
			const next = detokenizeRecursive(item, toValue);
			if (next !== item) changed = true;
			return next;
		});
		return (changed ? mapped : value) as T;
	}
	if (value && typeof value === "object") {
		let changed = false;
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			const next = detokenizeRecursive(item, toValue);
			if (next !== item) changed = true;
			out[key] = next;
		}
		return (changed ? out : value) as T;
	}
	return value;
}

export function createCodeModePrivacyMap(initial?: CodeModePrivacySnapshot): CodeModePrivacyMap {
	const state: MutablePrivacyState = {
		next: { ...(initial?.next ?? {}) },
		toToken: { ...(initial?.toToken ?? {}) },
		toValue: { ...(initial?.toValue ?? {}) },
	};

	const snapshot = (): CodeModePrivacySnapshot => ({
		next: { ...state.next },
		toToken: { ...state.toToken },
		toValue: { ...state.toValue },
	});

	const tokenizeText = (text: string): CodeModePrivacyTokenizeResult => {
		let count = 0;
		let next = text.replace(PRIVACY_EMAIL_RE, (match) => {
			count += 1;
			return assignPrivacyToken(state, "EMAIL", match);
		});
		next = next.replace(PRIVACY_SSN_RE, (match) => {
			count += 1;
			return assignPrivacyToken(state, "SSN", match);
		});
		next = next.replace(PRIVACY_CARD_RE, (match) => {
			const trimmed = match.trim();
			const digits = trimmed.replaceAll(/[ -]/gu, "");
			if (!luhnValid(digits)) return match;
			count += 1;
			return match.replace(trimmed, assignPrivacyToken(state, "CARD", trimmed));
		});
		next = next.replace(PRIVACY_PHONE_RE, (match) => {
			count += 1;
			return assignPrivacyToken(state, "PHONE", match);
		});
		return { text: next, changed: count > 0, count };
	};

	const reconcileScratch = (
		scratch: CodeModePrivacyMap,
		texts: readonly string[],
	): CodeModePrivacyReconcileResult => {
		const scratchSnap = scratch.snapshot();
		const remapped = new Map<string, string>();
		for (const [scratchToken, rawValue] of Object.entries(scratchSnap.toValue)) {
			const kind = parseTokenKind(scratchToken);
			if (!kind) continue;
			const authToken = assignPrivacyToken(state, kind, rawValue);
			remapped.set(scratchToken, authToken);
		}
		let count = 0;
		const mappedTexts = texts.map((text) => {
			if (!text.includes("[") || remapped.size === 0) return text;
			return text.replace(PRIVACY_TOKEN_RE, (token) => {
				const replacement = remapped.get(token);
				if (replacement === undefined) return token;
				count += 1;
				return replacement;
			});
		});
		return { texts: mappedTexts, remapped, count };
	};

	return {
		tokenizeText,
		detokenizeText: (text) => detokenizeString(text, state.toValue),
		detokenizeValue: <T>(value: T) => detokenizeRecursive(value, state.toValue),
		containsToken: containsPrivacyTokenInValue,
		forkScratch: () => createCodeModePrivacyMap(snapshot()),
		reconcileScratch,
		snapshot,
	};
}

function hashRunSeed(runId: string, nowMs: number): number {
	let hash = (2_166_136_261 ^ (nowMs >>> 0)) >>> 0;
	for (let i = 0; i < runId.length; i++) {
		hash ^= runId.charCodeAt(i);
		hash = Math.imul(hash, 16_777_619) >>> 0;
	}
	return hash;
}

function formatToolResultForGuest(
	result: ToolExecutionResult,
	toolName: string,
):
	| { readonly ok: true; readonly resultJson: string }
	| { readonly ok: false; readonly error: string } {
	const { content, structured, details } = result;
	const parts = content.flatMap((block) =>
		block.type === "text" && typeof block.text === "string" ? [block.text] : [],
	);
	const text = parts.join("\n");
	if (details?.held === true && typeof details.confirmation === "string") {
		return {
			ok: true,
			resultJson: JSON.stringify({
				held: true,
				confirmation: details.confirmation,
				message: typeof details.message === "string" ? details.message : text,
			}),
		};
	}
	if (result.isError) return { ok: false, error: text.trim() || "Tool execution failed." };
	if (structured === undefined)
		return {
			ok: true,
			resultJson: JSON.stringify(parts.length === content.length ? text : content),
		};
	const encoded = JSON.stringify(structured);
	if (
		toolName === "read" ||
		toolName === "web_fetch" ||
		toolName === "call_tool" ||
		toolName.includes("__")
	) {
		const body =
			typeof structured.format === "string" &&
			typeof structured.offset === "number" &&
			typeof structured.url === "string"
				? parts[0]
				: parts.filter((part) => part !== encoded).join("\n");
		if (
			body !== undefined &&
			(body.length > 0 || toolName === "read" || structured.length === 0) &&
			!("text" in structured)
		) {
			return { ok: true, resultJson: JSON.stringify({ ...structured, text: body }) };
		}
	}
	return { ok: true, resultJson: encoded };
}

function awaitAbortSignal(signal: AbortSignal): Effect.Effect<void> {
	if (signal.aborted) {
		return Effect.void;
	}
	return Effect.callback<void>((resume) => {
		const onAbort = () => {
			resume(Effect.void);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		return Effect.sync(() => {
			signal.removeEventListener("abort", onAbort);
		});
	});
}

function terminateWorkerSafe(worker: BunWorkerLike): void {
	try {
		worker.terminate();
	} catch {
		// invariant(5.2): worker termination must stay idempotent during shutdown and error recovery
	}
}

export function makeCodeModeRuntime(
	mounted?: (name: string) => Effect.Effect<boolean>,
): Effect.Effect<CodeModeRuntimeService, never, Scope.Scope> {
	return Effect.gen(function* () {
		let idleWorker: BunWorkerLike | undefined;
		const activeWorkers = new Set<BunWorkerLike>();
		let workerLoaded = false;
		let closed = false;

		const disposeAll = Effect.sync(() => {
			closed = true;
			if (idleWorker !== undefined) {
				terminateWorkerSafe(idleWorker);
				idleWorker = undefined;
			}
			for (const worker of activeWorkers) {
				terminateWorkerSafe(worker);
			}
			activeWorkers.clear();
		});

		yield* Effect.addFinalizer(() => disposeAll);

		const acquireWorker = (): Effect.Effect<BunWorkerLike, CodeModeError> =>
			Effect.try({
				try: () => {
					if (closed) {
						throw new CodeModeError({
							code: "worker_failed",
							message: "CodeModeRuntime has been disposed.",
						});
					}
					if (idleWorker !== undefined) {
						const reused = idleWorker;
						idleWorker = undefined;
						reused.ref?.();
						activeWorkers.add(reused);
						return reused;
					}
					// invariant(W1/S4): spawn codemode-worker lazily on first execute() so module boot maps zero WASM pages
					const url = workerEntryUrl(
						import.meta.url,
						"./codemode-worker.ts",
						"packages/agent/src/codemode-worker.ts",
					);
					const created: BunWorkerLike = new Worker(url);
					workerLoaded = true;
					activeWorkers.add(created);
					return created;
				},
				catch: (cause) =>
					cause instanceof CodeModeError
						? cause
						: new CodeModeError({
								code: "worker_failed",
								message: cause instanceof Error ? cause.message : String(cause),
							}),
			});

		const recycleIdle = Effect.sync(() => {
			if (idleWorker !== undefined) {
				terminateWorkerSafe(idleWorker);
				idleWorker = undefined;
			}
		});

		const execute = (
			request: CodeModeRunRequest,
		): Effect.Effect<CodeModeRunResult, CodeModeError, Scope.Scope> =>
			Effect.gen(function* () {
				if (request.signal?.aborted) {
					return yield* new CodeModeError({
						code: "interrupted",
						message: "Code mode execution aborted before start.",
					});
				}

				const prepared = yield* Effect.try({
					try: () => {
						const prep = prepareScriptSource(request.source);
						const finalCode =
							request.boundArgs !== undefined
								? bindScriptArguments(prep.code, request.boundArgs)
								: prep.code;
						return { ...prep, finalCode };
					},
					catch: (cause) =>
						cause instanceof CodeModeError
							? cause
							: new CodeModeError({
									code: "syntax_error",
									message: cause instanceof Error ? cause.message : String(cause),
								}),
				});

				const effectiveMaxOutputTokens =
					prepared.requestedMaxOutputTokens ??
					request.maxOutputTokens ??
					CODEMODE_DEFAULT_OUTPUT_TOKENS;
				if (!Number.isSafeInteger(effectiveMaxOutputTokens) || effectiveMaxOutputTokens < 1) {
					return yield* new CodeModeError({
						code: "invalid_pragma",
						message: "maxOutputTokens must be a positive integer.",
					});
				}

				const effectiveDeadlineMs =
					prepared.timeoutMs !== undefined && request.deadlineMs !== undefined
						? Math.min(prepared.timeoutMs, request.deadlineMs)
						: (prepared.timeoutMs ?? request.deadlineMs ?? DEFAULT_CODEMODE_TIMEOUT_MS);

				if (!Number.isFinite(effectiveDeadlineMs) || effectiveDeadlineMs <= 0) {
					return yield* new CodeModeError({
						code: "timeout",
						message: "Code mode deadline must be positive.",
					});
				}

				const parentContext = yield* Effect.context<never>();
				const runForkInParent = Effect.runForkWith(parentContext);
				const nowMs = yield* Clock.currentTimeMillis;
				const seed = request.seed ?? hashRunSeed(request.runId, nowMs);
				const maxOutputChars = Math.min(
					CODEMODE_HARD_MAX_OUTPUT_CHARS,
					Math.max(256, effectiveMaxOutputTokens * 4),
				);
				const mountedNames = mounted
					? yield* Effect.filter(request.allowedTools, (name) => mounted(name))
					: request.allowedTools;
				const allowedBindings: readonly WorkerToolBinding[] = mountedNames.map((name) => ({
					name,
					alias: toCodeModeIdentifier(name),
				}));

				const worker = yield* acquireWorker();
				const interruptBuffer = new SharedArrayBuffer(4);
				const interruptView = new Int32Array(interruptBuffer);
				const runDeferred = yield* Deferred.make<WorkerRunOutcome, CodeModeError>();
				const settledDeferred = yield* Deferred.make<void>();

				const nestedCalls: MutableNestedCallEntry[] = [];
				const activeCallFibers = new Set<Fiber.Fiber<void, never>>();
				let runActive = true;
				let recyclable = false;
				let workerFaulted = false;

				const onMessage = (event: { readonly data: unknown }): void => {
					const data = event.data;
					if (!data || typeof data !== "object") return;
					const packet = data as WorkerIncomingPacket;
					if (packet.runId !== request.runId) return;

					if (packet.kind === "tool_call") {
						if (!runActive) return;
						const entry: MutableNestedCallEntry = {
							callId: packet.callId,
							toolName: packet.toolName,
							settled: false,
							isError: false,
						};
						nestedCalls.push(entry);

						let callFiber: Fiber.Fiber<void, never> | undefined;
						let callFinished = false;
						callFiber = runForkInParent(
							Effect.gen(function* () {
								if (!runActive) return;
								if (
									!mountedNames.includes(packet.toolName) ||
									(mounted && !(yield* mounted(packet.toolName)))
								) {
									entry.settled = true;
									entry.isError = true;
									worker.postMessage({
										kind: "tool_reply",
										runId: request.runId,
										callId: packet.callId,
										ok: false,
										error: "Tool is outside the current grant.",
									});
									return;
								}
								const exit = yield* Effect.exit(
									request.invokeTool({
										callId: packet.callId,
										toolName: packet.toolName,
										args: packet.args,
										wait: packet.wait,
									}),
								);
								if (!runActive) return;
								if (Exit.isSuccess(exit)) {
									entry.settled = true;
									entry.isError = Boolean(exit.value.isError);
									const formatted = formatToolResultForGuest(exit.value, packet.toolName);
									if (formatted.ok) {
										worker.postMessage({
											kind: "tool_reply",
											runId: request.runId,
											callId: packet.callId,
											ok: true,
											...(formatted.resultJson !== undefined
												? { resultJson: formatted.resultJson }
												: {}),
										});
									} else {
										worker.postMessage({
											kind: "tool_reply",
											runId: request.runId,
											callId: packet.callId,
											ok: false,
											error: formatted.error,
										});
									}
									return;
								}
								entry.settled = true;
								entry.isError = true;
								const squashed = Cause.squash(exit.cause);
								if (squashed instanceof ToolExecutionError) {
									worker.postMessage({
										kind: "tool_reply",
										runId: request.runId,
										callId: packet.callId,
										ok: false,
										error: squashed.message,
										errorCode: squashed.code,
									});
								} else {
									worker.postMessage({
										kind: "tool_reply",
										runId: request.runId,
										callId: packet.callId,
										ok: false,
										error: squashed instanceof Error ? squashed.message : String(squashed),
									});
								}
							}).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										callFinished = true;
										if (callFiber !== undefined) {
											activeCallFibers.delete(callFiber);
										}
									}),
								),
							),
						);
						if (!callFinished) {
							if (runActive) {
								activeCallFibers.add(callFiber);
							} else {
								callFiber.interruptUnsafe();
							}
						}
						return;
					}

					if (packet.kind === "completed") {
						if (packet.returnValue !== undefined) {
							let serializedLen = 0;
							try {
								serializedLen = (JSON.stringify(packet.returnValue) ?? "").length;
							} catch {
								serializedLen = String(packet.returnValue).length;
							}
							if (serializedLen > maxOutputChars) {
								recyclable = false;
								Deferred.doneUnsafe(
									runDeferred,
									Effect.fail(
										new CodeModeError({
											code: "output_overflow",
											message: `Code mode return value (${serializedLen} chars) exceeds maximum output budget (${maxOutputChars} chars).`,
										}),
									),
								);
								return;
							}
						}
						recyclable = true;
						Deferred.doneUnsafe(
							runDeferred,
							Effect.succeed({
								output: packet.output,
								...(packet.fullOutput === undefined ? {} : { fullOutput: packet.fullOutput }),
								...(packet.returnValue !== undefined ? { returnValue: packet.returnValue } : {}),
								truncated: packet.truncated,
							}),
						);
						return;
					}

					if (packet.kind === "failed") {
						if (packet.code === "syntax_error" || packet.code === "runtime_error") {
							recyclable = true;
						}
						Deferred.doneUnsafe(
							runDeferred,
							Effect.fail(
								new CodeModeError({
									code: packet.code,
									message: packet.message,
								}),
							),
						);
						return;
					}

					if (packet.kind === "settled") {
						Deferred.doneUnsafe(settledDeferred, Effect.void);
					}
				};

				const onError = (event: { readonly message?: string }): void => {
					workerFaulted = true;
					recyclable = false;
					Deferred.doneUnsafe(
						runDeferred,
						Effect.fail(
							new CodeModeError({
								code: "worker_failed",
								message: event.message ?? "Code mode worker crashed.",
							}),
						),
					);
					Deferred.doneUnsafe(settledDeferred, Effect.void);
				};

				const onMessageError = (): void => {
					workerFaulted = true;
					recyclable = false;
					Deferred.doneUnsafe(
						runDeferred,
						Effect.fail(
							new CodeModeError({
								code: "worker_failed",
								message: "Code mode worker IPC deserialization failed.",
							}),
						),
					);
					Deferred.doneUnsafe(settledDeferred, Effect.void);
				};

				worker.addEventListener("message", onMessage);
				worker.addEventListener("error", onError);
				worker.addEventListener("messageerror", onMessageError);

				let deadlineFiber: Fiber.Fiber<void, never> | undefined;
				let abortFiber: Fiber.Fiber<void, never> | undefined;

				const cleanup = Effect.gen(function* () {
					runActive = false;
					if (deadlineFiber !== undefined) {
						yield* Fiber.interrupt(deadlineFiber);
					}
					if (abortFiber !== undefined) {
						yield* Fiber.interrupt(abortFiber);
					}
					if (activeCallFibers.size > 0) {
						const pending = [...activeCallFibers];
						activeCallFibers.clear();
						yield* Fiber.interruptAll(pending);
					}

					const shouldRecycle = recyclable && !workerFaulted && !closed;
					if (shouldRecycle) {
						const settled = yield* Effect.raceFirst(
							Deferred.await(settledDeferred).pipe(Effect.as(true)),
							Effect.sleep(Duration.millis(WORKER_SETTLE_WAIT_MS)).pipe(Effect.as(false)),
						);
						worker.removeEventListener("message", onMessage);
						worker.removeEventListener("error", onError);
						worker.removeEventListener("messageerror", onMessageError);
						activeWorkers.delete(worker);
						if (settled && idleWorker === undefined && !closed) {
							worker.unref?.();
							idleWorker = worker;
						} else {
							terminateWorkerSafe(worker);
						}
						return;
					}

					Atomics.store(interruptView, 0, Atomics.load(interruptView, 0) === 2 ? 2 : 1);
					try {
						worker.postMessage({ kind: "stop", runId: request.runId });
					} catch {
						// invariant(5.2): worker may already be dead before stop dispatch
					}
					worker.removeEventListener("message", onMessage);
					worker.removeEventListener("error", onError);
					worker.removeEventListener("messageerror", onMessageError);
					activeWorkers.delete(worker);
					terminateWorkerSafe(worker);
				});

				const outcome = yield* Effect.gen(function* () {
					if (effectiveDeadlineMs !== undefined) {
						deadlineFiber = yield* Effect.forkChild(
							Effect.gen(function* () {
								yield* Effect.sleep(Duration.millis(effectiveDeadlineMs));
								recyclable = false;
								Atomics.store(interruptView, 0, 2);
								try {
									worker.postMessage({ kind: "stop", runId: request.runId });
								} catch {
									// invariant(5.2): ignore postMessage failure when worker already exited
								}
								Deferred.doneUnsafe(
									runDeferred,
									Effect.fail(
										new CodeModeError({
											code: "timeout",
											message: `Code mode execution exceeded ${effectiveDeadlineMs}ms deadline.`,
										}),
									),
								);
							}),
						);
					}

					if (request.signal !== undefined) {
						const signal = request.signal;
						abortFiber = yield* Effect.forkChild(
							Effect.gen(function* () {
								yield* awaitAbortSignal(signal);
								recyclable = false;
								Atomics.store(interruptView, 0, 1);
								try {
									worker.postMessage({ kind: "stop", runId: request.runId });
								} catch {
									// invariant(5.2): ignore postMessage failure when worker already exited
								}
								Deferred.doneUnsafe(
									runDeferred,
									Effect.fail(
										new CodeModeError({
											code: "interrupted",
											message: "Code mode execution aborted.",
										}),
									),
								);
							}),
						);
					}

					yield* Effect.try({
						try: () => {
							worker.postMessage({
								kind: "run",
								runId: request.runId,
								code: prepared.finalCode,
								seed,
								nowMs,
								allowedTools: allowedBindings,
								maxOutputChars,
								maxOutputItems: CODEMODE_MAX_OUTPUT_ITEMS,
								maxInterruptSteps: CODEMODE_DEFAULT_INTERRUPT_STEPS,
								interruptBuffer,
							});
						},
						catch: (cause) => {
							workerFaulted = true;
							recyclable = false;
							return new CodeModeError({
								code: "worker_failed",
								message: cause instanceof Error ? cause.message : String(cause),
							});
						},
					});

					return yield* Deferred.await(runDeferred);
				}).pipe(Effect.ensuring(cleanup));

				return {
					...outcome,
					nestedCalls: nestedCalls.map((entry) => ({
						callId: entry.callId,
						toolName: entry.toolName,
						settled: entry.settled,
						isError: entry.isError,
					})),
					...(prepared.yieldUnsupportedNotice ? { yieldUnsupportedNotice: true } : {}),
					maxOutputTokens: effectiveMaxOutputTokens,
				};
			});

		return {
			execute,
			isWorkerLoaded: () => Effect.sync(() => workerLoaded),
			recycleIdle: () => recycleIdle,
		};
	});
}

export const CodeModeRuntimeLive: Layer.Layer<CodeModeRuntime> = Layer.effect(
	CodeModeRuntime,
	makeCodeModeRuntime(),
);
