import type {
	SimulatorElementNode,
	SimulatorPlatform,
	SimulatorSnapshot,
} from "@hudson/protocol/bp/simulator";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { type BrokerFault, brokerPreEffectFault } from "../errors.ts";

const MAX_CALLER_BASELINES = 32;
const RECENT_HIDDEN_CAP = 256;
const SCROLLABLE_CLASS_RE =
	/(?:RecyclerView|ListView|GridView|AdapterView|ViewPager|ScrollView|Spinner|CollectionView|TableView|ScrollArea)/u;
const textEncoder = new TextEncoder();

export interface RawA11yInputNode {
	readonly windowId?: number;
	readonly sourceNodeId?: string;
	readonly windowType?: string;
	readonly role?: string;
	readonly cls?: string;
	readonly pkg?: string;
	readonly resId?: string;
	readonly txt?: string;
	readonly txtLen?: number;
	readonly desc?: string;
	readonly hint?: string;
	readonly value?: string;
	readonly password?: boolean;
	readonly clickable?: boolean;
	readonly enabled?: boolean;
	readonly focused?: boolean;
	readonly scrollable?: boolean;
	readonly selected?: boolean;
	readonly checked?: boolean;
	readonly bounds: {
		readonly x: number;
		readonly y: number;
		readonly w: number;
		readonly h: number;
	};
	readonly children?: readonly RawA11yInputNode[];
}

interface NormalizedCandidate {
	readonly windowId: number;
	readonly sourceNodeId: string;
	readonly role: string;
	readonly cls: string;
	readonly pkg: string;
	readonly resourceId: string;
	readonly label: string;
	readonly value?: string;
	readonly password: boolean;
	readonly textLength?: number;
	readonly clickable: boolean;
	readonly enabled: boolean;
	readonly focused: boolean;
	readonly scrollable: boolean;
	readonly underKeyboard: boolean;
	readonly rowContext?: string;
	readonly clickableAncestorIndex: number | undefined;
	readonly bounds: {
		readonly x: number;
		readonly y: number;
		readonly w: number;
		readonly h: number;
	};
}

interface TrackedRefRecord {
	readonly ref: string;
	readonly windowId: number;
	readonly sourceNodeId: string;
	readonly role: string;
	readonly pkg: string;
	readonly resourceId: string;
	readonly label: string;
	readonly rowContext: string | undefined;
	readonly cx: number;
	readonly cy: number;
	readonly inScrollable: boolean;
}

interface DeviceTrackerState {
	bootInstance: string;
	nextRefId: number;
	active: TrackedRefRecord[];
	recentHidden: TrackedRefRecord[];
	callerBaselines: Map<string, Set<string>>;
}

interface NormalizedA11yTreeResult {
	readonly snapshot: SimulatorSnapshot;
	readonly clickableAncestorMap: ReadonlyMap<string, string>;
}

function hash16(input: string): string {
	return `v1:${hexEncode(sha256(textEncoder.encode(input))).slice(0, 16)}`;
}

function roundToTenth(value: number): number {
	return Math.round(value * 10) / 10;
}

function quantize4dp(value: number): number {
	return Math.round(value / 4) * 4;
}

function centerOf(b: {
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}): {
	readonly cx: number;
	readonly cy: number;
} {
	return { cx: b.x + b.w / 2, cy: b.y + b.h / 2 };
}

function distanceDp(ax: number, ay: number, bx: number, by: number): number {
	return Math.hypot(ax - bx, ay - by);
}

function overlapsRect(
	a: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
	b: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): boolean {
	return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function inferRole(node: RawA11yInputNode): string {
	if (node.role && node.role.length > 0) return node.role;
	const cls = node.cls ?? "";
	if (cls.includes("EditText") || cls.includes("TextField")) return "textbox";
	if (cls.includes("Button")) return "button";
	if (cls.includes("CheckBox")) return "checkbox";
	if (cls.includes("Switch")) return "switch";
	if (cls.includes("Scroll") || cls.includes("RecyclerView") || cls.includes("ListView")) {
		return "list";
	}
	if (node.clickable) return "button";
	return "text";
}

function safeNodeLabel(node: RawA11yInputNode): {
	readonly label: string;
	readonly value?: string;
	readonly textLength?: number;
} {
	if (node.password) {
		const len =
			typeof node.txtLen === "number"
				? node.txtLen
				: typeof node.txt === "string"
					? node.txt.length
					: 0;
		return { label: "", textLength: len };
	}
	const parts = [node.txt, node.desc, node.hint].filter(
		(v): v is string => typeof v === "string" && v.trim().length > 0,
	);
	const label = parts[0]?.trim() ?? "";
	const value = typeof node.value === "string" ? node.value : undefined;
	return { label, ...(value !== undefined ? { value } : {}) };
}

function collectDescendantTexts(node: RawA11yInputNode, out: string[]): void {
	if (node.password) return;
	for (const candidate of [node.txt, node.desc]) {
		if (typeof candidate === "string" && candidate.trim().length > 0) {
			out.push(candidate.trim());
		}
	}
	for (const child of node.children ?? []) {
		collectDescendantTexts(child, out);
	}
}

function isThinSystemBar(node: RawA11yInputNode, screenHeight: number): boolean {
	if (node.pkg !== "com.android.systemui") return false;
	const b = node.bounds;
	if (b.h > 64) return false;
	return b.y <= 8 || b.y + b.h >= screenHeight - 8;
}

function isAlertNode(node: RawA11yInputNode): boolean {
	const pkg = (node.pkg ?? "").toLowerCase();
	const cls = (node.cls ?? "").toLowerCase();
	const txt = (node.txt ?? "").toLowerCase();
	if (pkg.includes("permissioncontroller") || pkg.includes("springboard")) return true;
	if (cls.includes("alertdialog")) return true;
	return txt.includes("isn't responding") || txt.includes("allow ");
}

function sortBandSiblings(nodes: readonly RawA11yInputNode[]): RawA11yInputNode[] {
	return [...nodes].sort((a, b) => {
		const bandA = Math.floor(a.bounds.y / 8);
		const bandB = Math.floor(b.bounds.y / 8);
		if (bandA !== bandB) return bandA - bandB;
		return a.bounds.x - b.bounds.x;
	});
}

export class A11yTreeEngine {
	readonly #devices = new Map<string, DeviceTrackerState>();

	resetDevice(udid: string, bootInstance = ""): void {
		this.#devices.set(udid, {
			bootInstance,
			nextRefId: 1,
			active: [],
			recentHidden: [],
			callerBaselines: new Map(),
		});
	}

	private getTracker(udid: string, bootInstance: string): DeviceTrackerState {
		let state = this.#devices.get(udid);
		if (!state || (bootInstance.length > 0 && state.bootInstance !== bootInstance)) {
			state = {
				bootInstance,
				nextRefId: 1,
				active: [],
				recentHidden: [],
				callerBaselines: new Map(),
			};
			this.#devices.set(udid, state);
		}
		return state;
	}

	normalizeAndTrack(input: {
		readonly udid: string;
		readonly bootInstance: string;
		readonly platform: SimulatorPlatform;
		readonly foregroundApp: string;
		readonly root: RawA11yInputNode;
		readonly screenHeight?: number;
		readonly callerId?: string;
		readonly internalSelector?: boolean;
	}): NormalizedA11yTreeResult {
		const screenHeight = input.screenHeight ?? Math.max(800, input.root.bounds.h);
		const imeBoxes: Array<{
			readonly x: number;
			readonly y: number;
			readonly w: number;
			readonly h: number;
		}> = [];
		const alerts = new Set<string>();

		const scanEnv = (node: RawA11yInputNode): void => {
			if (node.windowType === "TYPE_INPUT_METHOD") {
				imeBoxes.push(node.bounds);
				return;
			}
			if (isAlertNode(node) && !node.password) {
				const text = node.txt?.trim() || node.desc?.trim();
				if (text) alerts.add(text);
			}
			for (const child of node.children ?? []) {
				scanEnv(child);
			}
		};
		scanEnv(input.root);

		const candidates: NormalizedCandidate[] = [];
		let syntheticIdx = 0;

		const walk = (
			node: RawA11yInputNode,
			enclosingScrollable: string | undefined,
			clickableAncestorIdx: number | undefined,
			siblingIndex: number,
		): void => {
			if (node.windowType === "TYPE_INPUT_METHOD") return;
			if (isThinSystemBar(node, screenHeight)) return;

			const cls = node.cls ?? "";
			const pkg = node.pkg ?? "";
			const role = inferRole(node);
			const resId = node.resId ?? "";
			const scrollable = node.scrollable === true || SCROLLABLE_CLASS_RE.test(cls);
			const clickable = node.clickable === true || role === "textbox";
			const enabled = node.enabled !== false;
			const focused = node.focused === true;
			const password = node.password === true;
			const safe = safeNodeLabel(node);

			let label = safe.label;
			if (clickable && label.length === 0 && !password) {
				const absorbed: string[] = [];
				for (const child of node.children ?? []) {
					if (!child.clickable) collectDescendantTexts(child, absorbed);
				}
				if (absorbed.length > 0) label = absorbed.join(" ").slice(0, 240);
			}

			const underKeyboard = imeBoxes.some((box) => overlapsRect(node.bounds, box));
			const rowContext = enclosingScrollable;
			const isVisibleContent =
				clickable || scrollable || focused || label.length > 0 || password || resId.length > 0;

			let ownIdx = clickableAncestorIdx;
			if (isVisibleContent) {
				const candidateIdx = candidates.length;
				const sourceNodeId =
					node.sourceNodeId ?? `${cls}:${resId}:${siblingIndex}:${syntheticIdx++}`;
				candidates.push({
					windowId: node.windowId ?? 0,
					sourceNodeId,
					role,
					cls,
					pkg,
					resourceId: resId,
					label,
					...(safe.value !== undefined ? { value: safe.value } : {}),
					password,
					...(safe.textLength !== undefined ? { textLength: safe.textLength } : {}),
					clickable,
					enabled,
					focused,
					scrollable,
					underKeyboard,
					...(rowContext !== undefined ? { rowContext } : {}),
					clickableAncestorIndex: clickable ? candidateIdx : clickableAncestorIdx,
					bounds: node.bounds,
				});
				if (clickable) {
					ownIdx = candidateIdx;
				}
			}

			const nextScrollable = scrollable
				? `${resId || cls || "scroll"}:${rowContext ?? "root"}#${siblingIndex}`
				: enclosingScrollable;
			const sortedChildren = sortBandSiblings(node.children ?? []);
			for (let i = 0; i < sortedChildren.length; i++) {
				const child = sortedChildren[i];
				if (child) walk(child, nextScrollable, ownIdx, i);
			}
		};

		walk(input.root, undefined, undefined, 0);

		const tracker = this.getTracker(input.udid, input.bootInstance);
		const prevByIndex = [...tracker.active];
		const claimedPrev = new Set<number>();
		const claimedHidden = new Set<number>();
		const assignedRefs = new Array<string>(candidates.length);

		const resIdCounts = new Map<string, number>();
		for (const c of candidates) {
			if (c.resourceId.length > 0 && !c.resourceId.startsWith("android:id/")) {
				resIdCounts.set(c.resourceId, (resIdCounts.get(c.resourceId) ?? 0) + 1);
			}
		}

		// invariant(06-simulators §5.3): 4-pass monotonic @eN tracking resists RecyclerView virtualization churn
		for (let i = 0; i < candidates.length; i++) {
			const c = candidates[i];
			if (!c) continue;
			const { cx, cy } = centerOf(c.bounds);
			const inScrollable = c.rowContext !== undefined;
			const matchIdx = prevByIndex.findIndex((p, pi) => {
				if (claimedPrev.has(pi)) return false;
				if (p.windowId !== c.windowId || p.sourceNodeId !== c.sourceNodeId || p.role !== c.role) {
					return false;
				}
				if (inScrollable || p.inScrollable) {
					return p.label === c.label && p.rowContext === c.rowContext;
				}
				return p.label === c.label || distanceDp(p.cx, p.cy, cx, cy) <= 8;
			});
			if (matchIdx >= 0) {
				claimedPrev.add(matchIdx);
				assignedRefs[i] = prevByIndex[matchIdx]?.ref ?? "";
			}
		}

		for (let i = 0; i < candidates.length; i++) {
			if (assignedRefs[i]) continue;
			const c = candidates[i];
			if (!c || c.resourceId.length === 0 || c.resourceId.startsWith("android:id/")) continue;
			if ((resIdCounts.get(c.resourceId) ?? 0) !== 1) continue;
			const inScrollable = c.rowContext !== undefined;
			const matchIdx = prevByIndex.findIndex((p, pi) => {
				if (claimedPrev.has(pi)) return false;
				if (p.resourceId !== c.resourceId || p.pkg !== c.pkg || p.role !== c.role) return false;
				return !inScrollable || p.rowContext === c.rowContext;
			});
			if (matchIdx >= 0) {
				claimedPrev.add(matchIdx);
				assignedRefs[i] = prevByIndex[matchIdx]?.ref ?? "";
			}
		}

		for (let i = 0; i < candidates.length; i++) {
			if (assignedRefs[i]) continue;
			const c = candidates[i];
			if (!c) continue;
			const { cx, cy } = centerOf(c.bounds);
			const inScrollable = c.rowContext !== undefined;
			const matchIdx = prevByIndex.findIndex((p, pi) => {
				if (claimedPrev.has(pi)) return false;
				if (
					p.pkg !== c.pkg ||
					p.role !== c.role ||
					p.resourceId !== c.resourceId ||
					p.label !== c.label
				) {
					return false;
				}
				if (inScrollable && p.rowContext !== c.rowContext) return false;
				return distanceDp(p.cx, p.cy, cx, cy) <= 24;
			});
			if (matchIdx >= 0) {
				claimedPrev.add(matchIdx);
				assignedRefs[i] = prevByIndex[matchIdx]?.ref ?? "";
			}
		}

		for (let i = 0; i < candidates.length; i++) {
			if (assignedRefs[i]) continue;
			const c = candidates[i];
			if (!c) continue;
			const { cx, cy } = centerOf(c.bounds);
			const hiddenIdx = tracker.recentHidden.findIndex((h, hi) => {
				if (claimedHidden.has(hi)) return false;
				return (
					h.pkg === c.pkg &&
					h.role === c.role &&
					h.resourceId === c.resourceId &&
					h.label === c.label &&
					h.rowContext === c.rowContext &&
					distanceDp(h.cx, h.cy, cx, cy) <= 8
				);
			});
			if (hiddenIdx >= 0) {
				claimedHidden.add(hiddenIdx);
				assignedRefs[i] = tracker.recentHidden[hiddenIdx]?.ref ?? "";
			} else {
				assignedRefs[i] = `@e${tracker.nextRefId++}`;
			}
		}

		for (let pi = 0; pi < prevByIndex.length; pi++) {
			if (claimedPrev.has(pi)) continue;
			const dropped = prevByIndex[pi];
			if (!dropped) continue;
			tracker.recentHidden.push(dropped);
			if (tracker.recentHidden.length > RECENT_HIDDEN_CAP) {
				tracker.recentHidden.shift();
			}
		}
		if (claimedHidden.size > 0) {
			tracker.recentHidden = tracker.recentHidden.filter((_, hi) => !claimedHidden.has(hi));
		}

		const nextActive: TrackedRefRecord[] = [];
		const elements: SimulatorElementNode[] = [];
		const clickableAncestorMap = new Map<string, string>();

		for (let i = 0; i < candidates.length; i++) {
			const c = candidates[i];
			const ref = assignedRefs[i];
			if (!c || !ref) continue;
			const { cx, cy } = centerOf(c.bounds);
			nextActive.push({
				ref,
				windowId: c.windowId,
				sourceNodeId: c.sourceNodeId,
				role: c.role,
				pkg: c.pkg,
				resourceId: c.resourceId,
				label: c.label,
				rowContext: c.rowContext,
				cx,
				cy,
				inScrollable: c.rowContext !== undefined,
			});
			if (c.clickableAncestorIndex !== undefined) {
				const ancestorRef = assignedRefs[c.clickableAncestorIndex];
				if (ancestorRef) clickableAncestorMap.set(ref, ancestorRef);
			}
			elements.push({
				ref,
				role: c.role,
				cls: c.cls,
				pkg: c.pkg,
				resourceId: c.resourceId,
				label: c.label,
				...(c.value !== undefined ? { value: c.value } : {}),
				password: c.password,
				...(c.textLength !== undefined ? { textLength: c.textLength } : {}),
				clickable: c.clickable,
				enabled: c.enabled,
				focused: c.focused,
				scrollable: c.scrollable,
				underKeyboard: c.underKeyboard,
				...(c.rowContext !== undefined ? { rowContext: c.rowContext } : {}),
				bounds: c.bounds,
			});
		}
		tracker.active = nextActive;

		const keyboardShown = imeBoxes.length > 0;
		const alertList = [...alerts].sort();
		const contentSig = JSON.stringify({
			app: input.foregroundApp,
			kb: keyboardShown,
			alerts: alertList,
			elements: elements.map((el) => [
				el.ref,
				el.role,
				el.label,
				el.textLength ?? 0,
				roundToTenth(el.bounds.x),
				roundToTenth(el.bounds.y),
				roundToTenth(el.bounds.w),
				roundToTenth(el.bounds.h),
				el.enabled,
				el.clickable,
				el.focused,
				el.underKeyboard,
			]),
		});
		const interactionSig = JSON.stringify({
			app: input.foregroundApp,
			kb: keyboardShown,
			alerts: alertList,
			interactive: elements
				.filter((el) => el.clickable || el.scrollable || el.role === "textbox")
				.map((el) => [
					el.ref,
					el.role,
					el.resourceId,
					el.label,
					quantize4dp(el.bounds.x),
					quantize4dp(el.bounds.y),
					quantize4dp(el.bounds.w),
					quantize4dp(el.bounds.h),
					el.enabled,
					el.underKeyboard,
				]),
		});

		let diffChurnRatio: number | undefined;
		if (!input.internalSelector) {
			const callerKey = input.callerId ?? "default";
			const currentSet = new Set(elements.map((el) => `${el.ref}:${el.label}`));
			const prevSet = tracker.callerBaselines.get(callerKey);
			if (prevSet && prevSet.size > 0) {
				let overlap = 0;
				for (const item of currentSet) {
					if (prevSet.has(item)) overlap += 1;
				}
				const union = new Set([...prevSet, ...currentSet]).size;
				diffChurnRatio = union > 0 ? 1 - overlap / union : 0;
			} else {
				diffChurnRatio = 1;
			}
			if (tracker.callerBaselines.has(callerKey)) {
				tracker.callerBaselines.delete(callerKey);
			}
			tracker.callerBaselines.set(callerKey, currentSet);
			while (tracker.callerBaselines.size > MAX_CALLER_BASELINES) {
				const oldestKey = tracker.callerBaselines.keys().next().value;
				if (oldestKey === undefined) break;
				tracker.callerBaselines.delete(oldestKey);
			}
		}

		const snapshot: SimulatorSnapshot = {
			udid: input.udid,
			platform: input.platform,
			foregroundApp: input.foregroundApp,
			keyboardShown,
			alerts: alertList,
			contentHash: hash16(contentSig),
			interactionHash: hash16(interactionSig),
			elements,
			...(diffChurnRatio !== undefined ? { diffChurnRatio } : {}),
		};

		return { snapshot, clickableAncestorMap };
	}

	verifyInteractionHash(
		tree: NormalizedA11yTreeResult,
		ifInteraction: string,
	): BrokerFault | undefined {
		const { snapshot } = tree;
		if (ifInteraction !== snapshot.interactionHash) {
			return brokerPreEffectFault(
				"conflict",
				{
					reason: "stale_interaction",
					expected: ifInteraction,
					actual: snapshot.interactionHash,
					snapshot,
				},
				"Simulator screen changed since last snapshot (stale_interaction).",
			);
		}
		return undefined;
	}

	resolveElementTarget(input: {
		readonly tree: NormalizedA11yTreeResult;
		readonly action: string;
		readonly ref?: string;
		readonly selector?: string;
		readonly ifInteraction?: string;
	}):
		| { readonly element: SimulatorElementNode; readonly targetX: number; readonly targetY: number }
		| BrokerFault {
		const { snapshot, clickableAncestorMap } = input.tree;
		if (input.ifInteraction !== undefined) {
			const stale = this.verifyInteractionHash(input.tree, input.ifInteraction);
			if (stale) return stale;
		}

		let matches: SimulatorElementNode[] = [];
		if (input.ref) {
			matches = snapshot.elements.filter((el) => el.ref === input.ref);
		} else if (input.selector) {
			const needle = input.selector.trim().toLowerCase();
			matches = snapshot.elements.filter(
				(el) =>
					el.resourceId.toLowerCase() === needle ||
					el.label.toLowerCase() === needle ||
					el.label.toLowerCase().includes(needle),
			);
		}

		if (matches.length === 0) {
			return brokerPreEffectFault(
				"not_found",
				{ reason: "not_found", selector: input.ref ?? input.selector },
				"No matching element found in simulator accessibility tree.",
			);
		}
		if (matches.length > 1) {
			return brokerPreEffectFault(
				"conflict",
				{
					reason: "ambiguous_selector",
					candidates: matches.slice(0, 6).map((m) => ({
						ref: m.ref,
						role: m.role,
						label: m.label,
						resourceId: m.resourceId,
					})),
				},
				`Selector matched ${matches.length} elements; refine with an explicit @eN ref.`,
			);
		}

		const matched = matches[0];
		if (!matched) {
			return brokerPreEffectFault("not_found", { reason: "not_found" });
		}
		let resolved = matched;
		if (!matched.clickable) {
			const ancestorRef = clickableAncestorMap.get(matched.ref);
			const ancestor = ancestorRef
				? snapshot.elements.find((el) => el.ref === ancestorRef)
				: undefined;
			if (ancestor) {
				resolved = ancestor;
			}
		}

		if (!resolved.enabled) {
			return brokerPreEffectFault(
				"denied",
				{ reason: "element_disabled", ref: resolved.ref },
				`Element ${resolved.ref} is disabled.`,
			);
		}
		if (resolved.underKeyboard && input.action !== "type") {
			return brokerPreEffectFault(
				"conflict",
				{ reason: "element_under_keyboard", ref: resolved.ref },
				`Element ${resolved.ref} is occluded by the soft keyboard.`,
			);
		}

		return {
			element: resolved,
			targetX: resolved.bounds.x + resolved.bounds.w / 2,
			targetY: resolved.bounds.y + resolved.bounds.h / 2,
		};
	}
}
