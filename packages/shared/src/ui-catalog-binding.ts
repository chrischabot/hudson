export const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

const CONTROL_BIND_VALUE_KEY: Readonly<Record<string, "value" | "checked">> = {
	Input: "value",
	Textarea: "value",
	Select: "value",
	RadioGroup: "value",
	Switch: "checked",
};

export interface UiExpressionObject {
	readonly $state?: string;
	readonly $item?: string;
	readonly $index?: true;
	readonly $bindState?: string;
	readonly $bindItem?: string;
	readonly $cond?: unknown;
	readonly $then?: unknown;
	readonly $else?: unknown;
	readonly $template?: string;
	readonly [key: string]: unknown;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function isSafeStatePath(path: string): boolean {
	if (typeof path !== "string" || !path.startsWith("/") || path.length > 256) return false;
	const segments = path.slice(1).split("/");
	if (segments.length === 0 || segments.length > 16) return false;
	return segments.every((segment) => {
		const decoded = segment.replace(/~1/gu, "/").replace(/~0/gu, "~");
		return decoded.length > 0 && !FORBIDDEN_PATH_SEGMENTS.has(decoded);
	});
}

export function isExpressionObject(value: unknown): value is UiExpressionObject {
	if (!isPlainObject(value)) return false;
	return (
		"$state" in value ||
		"$item" in value ||
		"$index" in value ||
		"$bindState" in value ||
		"$bindItem" in value ||
		"$cond" in value ||
		"$template" in value
	);
}

export function normalizeControlBindPath(
	componentType: unknown,
	props: Record<string, unknown>,
): Record<string, unknown> {
	const rawBindPath = props.bindPath;
	if (typeof rawBindPath !== "string" || !isSafeStatePath(rawBindPath)) return props;
	const valueKey =
		typeof componentType === "string"
			? (CONTROL_BIND_VALUE_KEY[componentType] ?? "value")
			: "value";
	const rest: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(props)) {
		if (key === "bindPath") continue;
		rest[key] = val;
	}
	const existing = rest[valueKey];
	const alreadyBound =
		isPlainObject(existing) &&
		(typeof existing.$bindState === "string" || typeof existing.$bindItem === "string");
	if (!alreadyBound) {
		rest[valueKey] = { $bindState: rawBindPath };
	}
	return rest;
}
