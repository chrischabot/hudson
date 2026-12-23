import * as Schema from "effect/Schema";
import {
	FORBIDDEN_PATH_SEGMENTS,
	type HudsonUiActionName,
	hudsonUiActionNames,
	hudsonUiActionSchemas,
	hudsonUiComponentNames,
	isExpressionObject,
	isPlainObject,
	isSafeStatePath,
	MAX_UI_ACTION_CHAIN_LENGTH,
	MAX_UI_TEMPLATE_PLACEHOLDERS,
} from "./ui-catalog.ts";

const VISIBILITY_COMPARISON_KEYS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "not"]);
const VISIBILITY_NUMERIC_KEYS = new Set(["gt", "gte", "lt", "lte"]);

export const componentNameSet = new Set<string>(hudsonUiComponentNames);
const actionNameSet = new Set<string>(hudsonUiActionNames);
const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
	return utf8Encoder.encode(value).byteLength;
}

export function hasForbiddenOwnKeys(
	value: unknown,
	pathLabel: string,
	errors: string[],
	depth = 0,
): void {
	if (!value || typeof value !== "object") return;
	if (depth > 32) {
		errors.push(`${pathLabel}: exceeds maximum nesting depth of 32.`);
		return;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			hasForbiddenOwnKeys(value[i], `${pathLabel}[${i}]`, errors, depth + 1);
		}
		return;
	}
	if (!isPlainObject(value)) {
		errors.push(`${pathLabel} must be a plain JSON object.`);
		return;
	}
	for (const key of Object.getOwnPropertyNames(value)) {
		if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
			errors.push(`${pathLabel}: forbidden key "${key}".`);
			continue;
		}
		hasForbiddenOwnKeys(value[key], `${pathLabel}.${key}`, errors, depth + 1);
	}
}

function isValidStrictSingleVisibilityCondition(value: unknown): boolean {
	if (!isPlainObject(value)) return false;
	const keys = Object.keys(value);
	let targetCount = 0;
	if ("$state" in value) {
		targetCount += 1;
		if (typeof value.$state !== "string" || !isSafeStatePath(value.$state)) return false;
	}
	if ("$item" in value) {
		targetCount += 1;
		if (
			typeof value.$item !== "string" ||
			(value.$item.length > 0 &&
				!isSafeStatePath(value.$item.startsWith("/") ? value.$item : `/${value.$item}`))
		) {
			return false;
		}
	}
	if ("$index" in value) {
		targetCount += 1;
		if (value.$index !== true) return false;
	}
	if (targetCount !== 1) return false;

	for (const key of keys) {
		if (key === "$state" || key === "$item" || key === "$index") continue;
		if (!VISIBILITY_COMPARISON_KEYS.has(key)) return false;
		const opVal = value[key];
		if (opVal === undefined) continue;
		if (key === "not") {
			if (opVal !== true) return false;
			continue;
		}
		if (VISIBILITY_NUMERIC_KEYS.has(key)) {
			if (typeof opVal === "number") {
				if (!Number.isFinite(opVal)) return false;
				continue;
			}
			if (
				!isPlainObject(opVal) ||
				Object.keys(opVal).length !== 1 ||
				typeof opVal.$state !== "string" ||
				!isSafeStatePath(opVal.$state)
			) {
				return false;
			}
		}
	}
	return true;
}

export function isValidVisibilityCondition(value: unknown, depth = 0): boolean {
	if (depth > 16) return false;
	if (typeof value === "boolean") return true;
	if (Array.isArray(value)) {
		return value.every((entry) => isValidStrictSingleVisibilityCondition(entry));
	}
	if (!isPlainObject(value)) return false;
	const keys = Object.keys(value);
	if (keys.length === 1 && keys[0] === "$and") {
		return (
			Array.isArray(value.$and) &&
			value.$and.every((entry) => isValidVisibilityCondition(entry, depth + 1))
		);
	}
	if (keys.length === 1 && keys[0] === "$or") {
		return (
			Array.isArray(value.$or) &&
			value.$or.every((entry) => isValidVisibilityCondition(entry, depth + 1))
		);
	}
	return isValidStrictSingleVisibilityCondition(value);
}

function checkTemplatePlaceholders(
	template: string,
	pathLabel: string,
	kind: "$template" | "interpolation",
	errors: string[],
): void {
	let count = 0;
	for (const match of template.matchAll(/\$\{([^}]+)\}/gu)) {
		count += 1;
		if (count > MAX_UI_TEMPLATE_PLACEHOLDERS) {
			errors.push(
				`${pathLabel}: exceeds maximum of ${MAX_UI_TEMPLATE_PLACEHOLDERS} template placeholders.`,
			);
			return;
		}
		const rawPath = match[1];
		if (rawPath === undefined) continue;
		const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
		if (!isSafeStatePath(normalized)) {
			errors.push(`${pathLabel}: unsafe ${kind} path "${rawPath}".`);
		}
	}
}

export function checkExpressionPaths(
	value: unknown,
	pathLabel: string,
	errors: string[],
	depth = 0,
): void {
	if (!value || typeof value !== "object") return;
	if (depth > 32) {
		errors.push(`${pathLabel}: exceeds maximum nesting depth of 32.`);
		return;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			checkExpressionPaths(value[i], `${pathLabel}[${i}]`, errors, depth + 1);
		}
		return;
	}
	const record = value as Record<string, unknown>;
	if ("$state" in record) {
		if (typeof record.$state !== "string" || !isSafeStatePath(record.$state)) {
			errors.push(`${pathLabel}: unsafe $state path "${String(record.$state)}".`);
		}
	}
	if ("$bindState" in record) {
		if (typeof record.$bindState !== "string" || !isSafeStatePath(record.$bindState)) {
			errors.push(`${pathLabel}: unsafe $bindState path "${String(record.$bindState)}".`);
		}
	}
	if ("$item" in record) {
		if (
			typeof record.$item !== "string" ||
			(record.$item.length > 0 &&
				!isSafeStatePath(record.$item.startsWith("/") ? record.$item : `/${record.$item}`))
		) {
			errors.push(`${pathLabel}: unsafe $item path "${String(record.$item)}".`);
		}
	}
	if ("$bindItem" in record) {
		if (
			typeof record.$bindItem !== "string" ||
			(record.$bindItem.length > 0 &&
				!isSafeStatePath(
					record.$bindItem.startsWith("/") ? record.$bindItem : `/${record.$bindItem}`,
				))
		) {
			errors.push(`${pathLabel}: unsafe $bindItem path "${String(record.$bindItem)}".`);
		}
	}
	if ("$index" in record && record.$index !== true) {
		errors.push(`${pathLabel}: $index must be true.`);
	}
	if ("$template" in record) {
		if (typeof record.$template !== "string") {
			errors.push(`${pathLabel}: $template must be a string.`);
		} else {
			checkTemplatePlaceholders(record.$template, pathLabel, "$template", errors);
		}
	}
	if ("$cond" in record) {
		if (
			typeof record.$cond !== "boolean" &&
			(!isPlainObject(record.$cond) || Object.keys(record.$cond).length === 0)
		) {
			errors.push(`${pathLabel}: $cond must be a boolean or condition object.`);
		}
		if (!("$then" in record) || !("$else" in record)) {
			errors.push(`${pathLabel}: $cond expression requires both $then and $else.`);
		}
	}
	for (const [k, v] of Object.entries(record)) {
		if (FORBIDDEN_PATH_SEGMENTS.has(k)) {
			errors.push(`${pathLabel}: forbidden key "${k}".`);
			continue;
		}
		checkExpressionPaths(v, `${pathLabel}.${k}`, errors, depth + 1);
	}
}

function isStaticActionParams(params: Record<string, unknown>): boolean {
	for (const value of Object.values(params)) {
		if (isExpressionObject(value)) return false;
		if (typeof value === "string" && value.includes("${")) return false;
	}
	return true;
}

export function validateBindings(bindings: unknown, elementKey: string, errors: string[]): void {
	if (bindings === undefined) return;
	if (!isPlainObject(bindings)) {
		errors.push(`Element "${elementKey}" on must be an object.`);
		return;
	}
	for (const [eventName, raw] of Object.entries(bindings)) {
		const list = Array.isArray(raw) ? raw : [raw];
		if (list.length > MAX_UI_ACTION_CHAIN_LENGTH) {
			errors.push(
				`Element "${elementKey}" on.${eventName} exceeds maximum action chain length of ${MAX_UI_ACTION_CHAIN_LENGTH}.`,
			);
			continue;
		}
		for (const item of list) {
			if (!isPlainObject(item) || typeof item.action !== "string") {
				errors.push(`Element "${elementKey}" on.${eventName} has malformed action binding.`);
				continue;
			}
			if (!actionNameSet.has(item.action)) {
				errors.push(
					`Element "${elementKey}" uses unsupported action "${item.action}". Allowed: ${hudsonUiActionNames.join(", ")}.`,
				);
				continue;
			}
			const actionName = item.action as HudsonUiActionName;
			const params = isPlainObject(item.params) ? item.params : {};
			checkExpressionPaths(params, `${elementKey}.on.${eventName}.params`, errors);
			for (const [paramKey, paramValue] of Object.entries(params)) {
				if (typeof paramValue === "string" && paramValue.includes("${")) {
					checkTemplatePlaceholders(
						paramValue,
						`${elementKey}.on.${eventName}.params.${paramKey}`,
						"interpolation",
						errors,
					);
				}
			}
			if (actionName === "setState") {
				const statePath = params.statePath;
				if (typeof statePath === "string" && !isSafeStatePath(statePath)) {
					errors.push(
						`Element "${elementKey}" setState action requires a safe JSON Pointer statePath.`,
					);
				} else if (
					statePath === undefined ||
					(typeof statePath !== "string" && !isExpressionObject(statePath))
				) {
					errors.push(
						`Element "${elementKey}" setState action requires a safe JSON Pointer statePath.`,
					);
				}
			}
			if (actionName === "openUrl") {
				const url = params.url;
				if (typeof url === "string") {
					let safe = false;
					try {
						const parsed = new URL(url);
						safe = parsed.protocol === "https:" || parsed.protocol === "http:";
					} catch {
						safe = false;
					}
					if (!safe) {
						errors.push(`Element "${elementKey}" openUrl requires an http:// or https:// URL.`);
					}
				}
			}
			if (isStaticActionParams(params)) {
				const actionSchema = hudsonUiActionSchemas[actionName];
				const decoded = Schema.decodeUnknownResult(actionSchema)(params);
				if (decoded._tag === "Failure") {
					errors.push(
						`Element "${elementKey}" ${actionName} params invalid: ${decoded.failure.message}`,
					);
				}
			}
		}
	}
}

export function checkUniqueValues(
	items: unknown,
	elementKey: string,
	fieldName: string,
	errors: string[],
): void {
	if (!Array.isArray(items)) return;
	const seen = new Set<string>();
	for (const item of items) {
		if (!isPlainObject(item) || typeof item.value !== "string") continue;
		if (seen.has(item.value)) {
			errors.push(`Element "${elementKey}" ${fieldName} has duplicate value "${item.value}".`);
			return;
		}
		seen.add(item.value);
	}
}
