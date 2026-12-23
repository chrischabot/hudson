import { isSafeStatePath } from "@hudson/shared/ui-catalog";

export type Json = Readonly<Record<string, unknown>>;

export interface RenderContext {
	readonly state: Json;
	readonly item: unknown;
	readonly index: number | undefined;
	readonly itemPath: string | undefined;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export function readPointer(target: unknown, path: string): unknown {
	if (path === "") return target;
	const absolute = path.startsWith("/") ? path : `/${path}`;
	if (!isSafeStatePath(absolute)) return undefined;
	let current = target;
	for (const raw of absolute.slice(1).split("/")) {
		const key = raw.replace(/~1/gu, "/").replace(/~0/gu, "~");
		if (Array.isArray(current)) {
			const idx = Number(key);
			if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
			current = current[idx];
		} else if (isRecord(current) && Object.hasOwn(current, key)) {
			current = current[key];
		} else return undefined;
	}
	return current;
}

function writePointer(target: unknown, segments: readonly string[], value: unknown): unknown {
	const [head, ...rest] = segments;
	if (head === undefined) return value;
	if (Array.isArray(target)) {
		const idx = head === "-" ? target.length : Number(head);
		if (!Number.isInteger(idx) || idx < 0 || idx > target.length) return target;
		const next = [...target];
		next[idx] = writePointer(target[idx], rest, value);
		return next;
	}
	const base = isRecord(target) ? target : {};
	return { ...base, [head]: writePointer(base[head], rest, value) };
}

function setUiSpecState(state: Json, path: string, value: unknown): Json {
	if (!isSafeStatePath(path)) return state;
	const segments = path
		.slice(1)
		.split("/")
		.map((s) => s.replace(/~1/gu, "/").replace(/~0/gu, "~"));
	const next = writePointer(state, segments, value);
	return isRecord(next) ? next : state;
}

export interface UiSpecWrite {
	readonly path: string;
	readonly value: unknown;
}

const related = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

// invariant(07-streaming-ui-spec §7): the owner's changes are kept apart from the view's own state, so state that arrives later shows and never undoes a change; a repeated change replaces the earlier one only when nothing in between touched the same place.
export function addUiSpecWrite(
	writes: readonly UiSpecWrite[],
	write: UiSpecWrite,
): readonly UiSpecWrite[] {
	const last = writes.findLastIndex(({ path }) => related(path, write.path));
	return last >= 0 && writes[last]?.path === write.path && !write.path.endsWith("/-")
		? writes.with(last, write)
		: [...writes, write];
}

export const applyUiSpecWrites = (state: Json, writes: readonly UiSpecWrite[]): Json =>
	writes.reduce((now, { path, value }) => setUiSpecState(now, path, value), state);

function interpolate(template: string, ctx: RenderContext): string {
	return template.replace(/\$\{([^}]+)\}/gu, (_m, raw: string) => {
		const path = raw.trim();
		const fromItem =
			!path.startsWith("/") && ctx.item !== undefined ? readPointer(ctx.item, path) : undefined;
		const value = fromItem ?? readPointer(ctx.state, path.startsWith("/") ? path : `/${path}`);
		return value === undefined || value === null ? "" : String(value);
	});
}

export function resolve(value: unknown, ctx: RenderContext, depth = 0): unknown {
	if (depth > 24) return undefined;
	if (Array.isArray(value)) return value.map((entry) => resolve(entry, ctx, depth + 1));
	if (!isRecord(value)) return value;
	if ("$cond" in value)
		return resolve(conditionHolds(value.$cond, ctx) ? value.$then : value.$else, ctx, depth + 1);
	if (typeof value.$state === "string") return readPointer(ctx.state, value.$state);
	if (typeof value.$bindState === "string") return readPointer(ctx.state, value.$bindState);
	if (typeof value.$item === "string") return readPointer(ctx.item, value.$item);
	if (typeof value.$bindItem === "string") return readPointer(ctx.item, value.$bindItem);
	if (value.$index === true) return ctx.index;
	if (typeof value.$template === "string") return interpolate(value.$template, ctx);
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) out[key] = resolve(entry, ctx, depth + 1);
	return out;
}

function compare(target: unknown, condition: Json, ctx: RenderContext): boolean {
	const operand = (raw: unknown) =>
		isRecord(raw) && typeof raw.$state === "string" ? readPointer(ctx.state, raw.$state) : raw;
	let ok = true;
	let compared = false;
	for (const [op, raw] of Object.entries(condition)) {
		if (op.startsWith("$") || op === "not") continue;
		compared = true;
		const rhs = operand(raw);
		if (op === "eq") ok &&= target === rhs;
		else if (op === "neq") ok &&= target !== rhs;
		else if (typeof target === "number" && typeof rhs === "number") {
			if (op === "gt") ok &&= target > rhs;
			if (op === "gte") ok &&= target >= rhs;
			if (op === "lt") ok &&= target < rhs;
			if (op === "lte") ok &&= target <= rhs;
		} else ok = false;
	}
	const result = compared ? ok : Boolean(target) && !(Array.isArray(target) && !target.length);
	return condition.not === true ? !result : result;
}

export function conditionHolds(condition: unknown, ctx: RenderContext, depth = 0): boolean {
	if (depth > 16) return false;
	if (typeof condition === "boolean") return condition;
	if (Array.isArray(condition)) return condition.every((c) => conditionHolds(c, ctx, depth + 1));
	if (!isRecord(condition)) return true;
	if (Array.isArray(condition.$and))
		return condition.$and.every((c) => conditionHolds(c, ctx, depth + 1));
	if (Array.isArray(condition.$or))
		return condition.$or.some((c) => conditionHolds(c, ctx, depth + 1));
	const target =
		typeof condition.$state === "string"
			? readPointer(ctx.state, condition.$state)
			: typeof condition.$item === "string"
				? readPointer(ctx.item, condition.$item)
				: condition.$index === true
					? ctx.index
					: undefined;
	return compare(target, condition, ctx);
}

export function resolveParams(params: unknown, ctx: RenderContext): Json {
	const resolved = resolve(params ?? {}, ctx);
	if (!isRecord(resolved)) return {};
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(resolved))
		out[key] = typeof value === "string" && value.includes("${") ? interpolate(value, ctx) : value;
	return out;
}
