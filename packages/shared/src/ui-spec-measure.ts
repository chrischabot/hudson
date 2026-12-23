import {
	DEFAULT_UI_TABLE_PAGE_SIZE,
	isPlainObject,
	isSafeStatePath,
	MAX_UI_CHILDREN_PER_ELEMENT,
	MAX_UI_RENDERED_NODES,
	MAX_UI_RENDERED_TEXT_BYTES,
	MAX_UI_REPEAT_ITEMS,
	MAX_UI_SPEC_DEPTH,
	MAX_UI_SPEC_ELEMENTS,
	MAX_UI_TEMPLATE_PLACEHOLDERS,
} from "./ui-catalog.ts";
import { utf8ByteLength } from "./ui-spec-checks.ts";

function childKeys(element: Record<string, unknown>): string[] {
	return Array.isArray(element.children)
		? element.children.filter((child): child is string => typeof child === "string")
		: [];
}

function referencedElementKeys(element: Record<string, unknown>): string[] {
	return [...childKeys(element), ...nonChildReferencedKeys(element)];
}

function nonChildReferencedKeys(element: Record<string, unknown>): string[] {
	const refs: string[] = [];
	if (isPlainObject(element.slots)) {
		for (const slotKeys of Object.values(element.slots)) {
			if (!Array.isArray(slotKeys)) continue;
			for (const child of slotKeys) {
				if (typeof child === "string") refs.push(child);
			}
		}
	}
	if (
		(element.type === "Tabs" || element.type === "Accordion") &&
		isPlainObject(element.props) &&
		Array.isArray(element.props.items)
	) {
		for (const item of element.props.items) {
			if (isPlainObject(item) && typeof item.elementKey === "string") {
				refs.push(item.elementKey);
			}
		}
	}
	return refs;
}

export function readStatePointer(
	state: Record<string, unknown> | undefined,
	path: string,
): unknown {
	return state ? readPointer(state, path) : undefined;
}

function readRelativeOrAbsolutePointer(target: unknown, path: string): unknown {
	if (path === "") return target;
	return readPointer(target, path.startsWith("/") ? path : `/${path}`);
}

function readPointer(target: unknown, path: string): unknown {
	if (!isSafeStatePath(path)) return undefined;
	let current: unknown = target;
	for (const rawSegment of path.slice(1).split("/")) {
		const key = rawSegment.replace(/~1/gu, "/").replace(/~0/gu, "~");
		if (Array.isArray(current)) {
			const idx = Number(key);
			if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
			current = current[idx];
		} else if (isPlainObject(current) && Object.hasOwn(current, key)) {
			current = current[key];
		} else {
			return undefined;
		}
	}
	return current;
}

function resolveArrayLength(value: unknown, state: Record<string, unknown> | undefined): number {
	if (Array.isArray(value)) return value.length;
	if (isPlainObject(value) && typeof value.$state === "string" && isSafeStatePath(value.$state)) {
		const resolved = readStatePointer(state, value.$state);
		if (Array.isArray(resolved)) return resolved.length;
	}
	return 0;
}

function lookupTemplatePath(
	rawPath: string,
	state: Record<string, unknown> | undefined,
	repeatItem: unknown,
): unknown {
	if (rawPath.startsWith("/")) {
		return isSafeStatePath(rawPath) ? readStatePointer(state, rawPath) : undefined;
	}
	if (!isSafeStatePath(`/${rawPath}`)) return undefined;
	if (repeatItem !== undefined) {
		const fromItem = readRelativeOrAbsolutePointer(repeatItem, rawPath);
		if (fromItem !== undefined && fromItem !== null) return fromItem;
	}
	return readStatePointer(state, `/${rawPath}`);
}

function stringifyInterpolatedValue(value: unknown): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "object" && Object.getPrototypeOf(value) === null) return "[object Object]";
	return String(value);
}

function measureTemplateBytes(
	template: string,
	state: Record<string, unknown> | undefined,
	repeatItem: unknown,
): number {
	let total = 0;
	let lastIndex = 0;
	let placeholderCount = 0;
	for (const match of template.matchAll(/\$\{([^}]+)\}/gu)) {
		placeholderCount += 1;
		if (placeholderCount > MAX_UI_TEMPLATE_PLACEHOLDERS) {
			return MAX_UI_RENDERED_TEXT_BYTES + 1;
		}
		const matchIndex = match.index;
		if (matchIndex > lastIndex) {
			total += utf8ByteLength(template.slice(lastIndex, matchIndex));
			if (total > MAX_UI_RENDERED_TEXT_BYTES) return MAX_UI_RENDERED_TEXT_BYTES + 1;
		}
		const rawPath = match[1];
		if (rawPath !== undefined) {
			const resolved = lookupTemplatePath(rawPath, state, repeatItem);
			const piece = stringifyInterpolatedValue(resolved);
			total += utf8ByteLength(piece);
			if (total > MAX_UI_RENDERED_TEXT_BYTES) return MAX_UI_RENDERED_TEXT_BYTES + 1;
		}
		lastIndex = matchIndex + match[0].length;
	}
	if (lastIndex < template.length) {
		total += utf8ByteLength(template.slice(lastIndex));
	}
	return Math.min(MAX_UI_RENDERED_TEXT_BYTES + 1, total);
}

function measureRenderedTextBytes(
	value: unknown,
	state: Record<string, unknown> | undefined,
	repeatItem: unknown = undefined,
	repeatIndex: number | undefined = undefined,
	depth = 0,
): number {
	if (depth > 24 || value === null || value === undefined) return 0;
	if (typeof value === "string") {
		return Math.min(MAX_UI_RENDERED_TEXT_BYTES + 1, utf8ByteLength(value));
	}
	if (typeof value === "number" || typeof value === "boolean") return String(value).length;
	const nested = (inner: unknown) =>
		measureRenderedTextBytes(inner, state, repeatItem, repeatIndex, depth + 1);
	if (isPlainObject(value)) {
		if (typeof value.$template === "string") {
			return measureTemplateBytes(value.$template, state, repeatItem);
		}
		for (const pointer of [value.$state, value.$bindState]) {
			if (typeof pointer === "string" && isSafeStatePath(pointer)) {
				return nested(readStatePointer(state, pointer));
			}
		}
		for (const pointer of [value.$item, value.$bindItem]) {
			if (typeof pointer === "string") {
				return repeatItem === undefined
					? 0
					: nested(readRelativeOrAbsolutePointer(repeatItem, pointer));
			}
		}
		if (value.$index === true) {
			return repeatIndex !== undefined ? String(repeatIndex).length : 1;
		}
		if ("$cond" in value && ("$then" in value || "$else" in value)) {
			const thenBytes = nested(value.$then);
			if (thenBytes > MAX_UI_RENDERED_TEXT_BYTES) return MAX_UI_RENDERED_TEXT_BYTES + 1;
			return Math.max(thenBytes, nested(value.$else));
		}
		value = Object.values(value);
	}
	if (Array.isArray(value)) {
		let total = 0;
		for (const item of value) {
			total += nested(item);
			if (total > MAX_UI_RENDERED_TEXT_BYTES) return MAX_UI_RENDERED_TEXT_BYTES + 1;
		}
		return total;
	}
	return 0;
}

interface TextWalkFrame {
	readonly key: string;
	readonly repeatItem: unknown;
	readonly repeatIndex: number | undefined;
	readonly depth: number;
	readonly ancestors: ReadonlySet<string>;
}

function measureSubtreeTextBytes(
	rootKeys: readonly string[],
	elements: Record<string, unknown>,
	state: Record<string, unknown> | undefined,
	repeatItem: unknown,
	repeatIndex: number | undefined,
	budgetRemaining: number,
): number {
	if (budgetRemaining < 0) return 1;
	let total = 0;
	const stack: TextWalkFrame[] = [];
	const pushAll = (keys: readonly string[], frame: Omit<TextWalkFrame, "key">) => {
		for (let i = keys.length - 1; i >= 0; i--) {
			const key = keys[i];
			if (key !== undefined) stack.push({ key, ...frame });
		}
	};
	pushAll(rootKeys, { repeatItem, repeatIndex, depth: 1, ancestors: new Set() });
	let steps = 0;
	const maxSteps = MAX_UI_RENDERED_NODES * 4;
	while (stack.length > 0) {
		steps += 1;
		if (steps > maxSteps) return budgetRemaining + 1;
		const current = stack.pop();
		if (current === undefined) break;
		if (current.depth > MAX_UI_SPEC_DEPTH || current.ancestors.has(current.key)) continue;
		const el = elements[current.key];
		if (!isPlainObject(el)) continue;

		if (isPlainObject(el.props)) {
			total += measureRenderedTextBytes(el.props, state, current.repeatItem, current.repeatIndex);
			if (total > budgetRemaining) return budgetRemaining + 1;
		}

		const ancestors = new Set(current.ancestors).add(current.key);
		const depth = current.depth + 1;
		pushAll(nonChildReferencedKeys(el), {
			repeatItem: current.repeatItem,
			repeatIndex: current.repeatIndex,
			depth,
			ancestors,
		});

		const children = childKeys(el);
		if (children.length === 0) continue;

		if (
			isPlainObject(el.repeat) &&
			typeof el.repeat.statePath === "string" &&
			isSafeStatePath(el.repeat.statePath)
		) {
			const nestedVal = readStatePointer(state, el.repeat.statePath);
			if (Array.isArray(nestedVal)) {
				const count = Math.min(nestedVal.length, MAX_UI_REPEAT_ITEMS);
				for (let idx = count - 1; idx >= 0; idx--) {
					pushAll(children, { repeatItem: nestedVal[idx], repeatIndex: idx, depth, ancestors });
				}
				continue;
			}
		}

		pushAll(children, {
			repeatItem: current.repeatItem,
			repeatIndex: current.repeatIndex,
			depth,
			ancestors,
		});
	}
	return total;
}

function elementRenderWeight(
	type: string,
	props: Record<string, unknown> | undefined,
	state?: Record<string, unknown>,
): number {
	if (!props) return 1;
	switch (type) {
		case "DataTable": {
			const cols = Math.max(1, resolveArrayLength(props.columns, state));
			const rows = resolveArrayLength(props.rows, state);
			const pageSize =
				typeof props.pageSize === "number" && Number.isFinite(props.pageSize)
					? Math.max(5, Math.min(50, Math.trunc(props.pageSize)))
					: DEFAULT_UI_TABLE_PAGE_SIZE;
			const visibleRows = Math.min(rows, pageSize);
			return 1 + cols * visibleRows + Math.ceil(rows / 10);
		}
		case "Chart":
			return 1 + resolveArrayLength(props.data, state);
		case "KeyValueList":
		case "Tabs":
		case "Accordion":
			return 1 + resolveArrayLength(props.items, state);
		case "Select":
		case "RadioGroup":
			return 1 + resolveArrayLength(props.options, state);
		case "StageTrack":
			return 1 + resolveArrayLength(props.stages, state);
		case "TimeSpanBar":
			return 1 + resolveArrayLength(props.blocks, state);
		case "EmailPreview":
			return 1 + resolveArrayLength(props.to, state) + resolveArrayLength(props.cc, state);
		case "SplitBar":
			return 1 + resolveArrayLength(props.segments, state);
		case "Gauge": {
			const zones =
				typeof props.zones === "number" && Number.isFinite(props.zones)
					? Math.max(2, Math.min(6, Math.trunc(props.zones)))
					: 4;
			return 1 + zones;
		}
		case "CheckGrid":
			return 1 + resolveArrayLength(props.cells, state) + resolveArrayLength(props.headers, state);
		case "ComparisonCard": {
			const options = Array.isArray(props.options) ? props.options : [];
			let weight = 1 + resolveArrayLength(props.options, state);
			for (const option of options) {
				if (isPlainObject(option)) weight += resolveArrayLength(option.highlights, state);
			}
			return weight;
		}
		default:
			return 1;
	}
}

interface WalkMetrics {
	readonly height: number;
	readonly nodes: number;
	readonly textBytes: number;
}

interface WalkFrame {
	readonly key: string;
	readonly refs: readonly string[];
	nextIndex: number;
	maxChildHeight: number;
	childNodes: number;
	childTextBytes: number;
}

export function walkElementGraph(
	root: string,
	elements: Record<string, unknown>,
	state: Record<string, unknown> | undefined,
	errors: string[],
	whole: boolean,
): WalkMetrics {
	const memo = new Map<string, WalkMetrics>();
	const onStack = new Set<string>();
	const stack: WalkFrame[] = [];
	let depthLimitHit = false;
	let nodeLimitHit = false;
	let textLimitHit = false;
	let rootMetrics: WalkMetrics = { height: 0, nodes: 0, textBytes: 0 };

	const accumulate = (frame: WalkFrame, child: WalkMetrics) => {
		if (child.height > frame.maxChildHeight) frame.maxChildHeight = child.height;
		frame.childNodes = Math.min(MAX_UI_RENDERED_NODES + 1, frame.childNodes + child.nodes);
		frame.childTextBytes = Math.min(
			MAX_UI_RENDERED_TEXT_BYTES + 1,
			frame.childTextBytes + child.textBytes,
		);
	};

	const tryPush = (key: string): WalkMetrics | undefined => {
		if (onStack.has(key)) {
			errors.push(`Cycle detected at element "${key}".`);
			return { height: 1, nodes: 1, textBytes: 0 };
		}
		const cached = memo.get(key);
		if (cached !== undefined) return cached;
		if (!Object.hasOwn(elements, key)) {
			if (whole) errors.push(`Referenced element "${key}" does not exist in spec.elements.`);
			return { height: 1, nodes: 1, textBytes: 0 };
		}
		const el = elements[key];
		if (!isPlainObject(el)) {
			return { height: 1, nodes: 1, textBytes: 0 };
		}
		if (stack.length >= MAX_UI_SPEC_DEPTH) {
			if (!depthLimitHit) {
				depthLimitHit = true;
				errors.push(`Element tree exceeds maximum nesting depth of ${MAX_UI_SPEC_DEPTH}.`);
			}
			return { height: 1, nodes: 1, textBytes: 0 };
		}
		onStack.add(key);
		stack.push({
			key,
			refs: referencedElementKeys(el),
			nextIndex: 0,
			maxChildHeight: 0,
			childNodes: 0,
			childTextBytes: 0,
		});
		return undefined;
	};

	const initial = tryPush(root);
	if (initial !== undefined) return initial;

	const maxSteps = MAX_UI_SPEC_ELEMENTS * (MAX_UI_CHILDREN_PER_ELEMENT + 4);
	let steps = 0;

	while (stack.length > 0) {
		steps += 1;
		if (steps > maxSteps) {
			if (!nodeLimitHit) {
				nodeLimitHit = true;
				errors.push(
					`Element tree exceeds maximum rendered node budget of ${MAX_UI_RENDERED_NODES}.`,
				);
			}
			break;
		}
		const frame = stack[stack.length - 1];
		if (frame === undefined) break;

		if (frame.nextIndex < frame.refs.length) {
			const refKey = frame.refs[frame.nextIndex];
			frame.nextIndex += 1;
			if (refKey === undefined) continue;
			const resolved = tryPush(refKey);
			if (resolved !== undefined) {
				accumulate(frame, resolved);
			}
			continue;
		}

		stack.pop();
		onStack.delete(frame.key);

		const el = elements[frame.key];
		let repeatFactor = 1;
		let repeatArray: readonly unknown[] | undefined;
		if (
			isPlainObject(el) &&
			isPlainObject(el.repeat) &&
			typeof el.repeat.statePath === "string" &&
			isSafeStatePath(el.repeat.statePath)
		) {
			const repeatVal = readStatePointer(state, el.repeat.statePath);
			if (Array.isArray(repeatVal)) {
				repeatArray = repeatVal;
				repeatFactor = Math.min(MAX_UI_REPEAT_ITEMS, Math.max(1, repeatVal.length));
			}
		}

		const height = 1 + frame.maxChildHeight;
		const props = isPlainObject(el) && isPlainObject(el.props) ? el.props : undefined;
		const typeName = isPlainObject(el) && typeof el.type === "string" ? el.type : "";
		const selfWeight = elementRenderWeight(typeName, props, state);
		const selfTextBytes = props ? measureRenderedTextBytes(props, state) : 0;
		const nodes = Math.min(MAX_UI_RENDERED_NODES + 1, selfWeight + frame.childNodes * repeatFactor);
		let textBytes: number;
		if (repeatArray !== undefined && isPlainObject(el)) {
			let acc = selfTextBytes;
			const children = childKeys(el);
			const itemCount = Math.min(repeatArray.length, MAX_UI_REPEAT_ITEMS);
			for (let idx = 0; idx < itemCount; idx++) {
				if (acc > MAX_UI_RENDERED_TEXT_BYTES) break;
				acc += measureSubtreeTextBytes(
					children,
					elements,
					state,
					repeatArray[idx],
					idx,
					MAX_UI_RENDERED_TEXT_BYTES - acc,
				);
			}
			const extraRefs = nonChildReferencedKeys(el);
			if (extraRefs.length > 0 && acc <= MAX_UI_RENDERED_TEXT_BYTES) {
				acc += measureSubtreeTextBytes(
					extraRefs,
					elements,
					state,
					undefined,
					undefined,
					MAX_UI_RENDERED_TEXT_BYTES - acc,
				);
			}
			textBytes = Math.min(MAX_UI_RENDERED_TEXT_BYTES + 1, acc);
		} else {
			textBytes = Math.min(MAX_UI_RENDERED_TEXT_BYTES + 1, selfTextBytes + frame.childTextBytes);
		}
		const result: WalkMetrics = { height, nodes, textBytes };
		memo.set(frame.key, result);

		if (height > MAX_UI_SPEC_DEPTH && !depthLimitHit) {
			depthLimitHit = true;
			errors.push(`Element tree exceeds maximum nesting depth of ${MAX_UI_SPEC_DEPTH}.`);
		}
		if (nodes > MAX_UI_RENDERED_NODES && !nodeLimitHit) {
			nodeLimitHit = true;
			errors.push(`Element tree exceeds maximum rendered node budget of ${MAX_UI_RENDERED_NODES}.`);
		}
		if (textBytes > MAX_UI_RENDERED_TEXT_BYTES && !textLimitHit) {
			textLimitHit = true;
			errors.push(
				`Element tree exceeds maximum rendered text byte budget of ${MAX_UI_RENDERED_TEXT_BYTES}.`,
			);
		}

		const parent = stack[stack.length - 1];
		if (parent !== undefined) {
			accumulate(parent, result);
		} else {
			rootMetrics = result;
		}
	}

	return rootMetrics;
}
