import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type * as View from "@effect/ui/View";
import type { DisplayStatus, HostReach, ThreadSummary } from "@hudson/shared/conversation";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export const THREAD_INDICATOR_SHAPES = [
	"arc",
	"diamond",
	"dashed-ring",
	"dot",
	"ring",
	"square",
] as const;

export type ThreadIndicatorShape = (typeof THREAD_INDICATOR_SHAPES)[number];
export type ThreadIndicatorTone = "warning" | "muted" | "text" | "unread" | "subtle" | "error";

export const THREAD_SPINNER_HZ = 30 as const;
export const THREAD_SPINNER_INTERVAL_MS = 33 as const;

export interface ThreadIndicatorProps {
	readonly shape: ThreadIndicatorShape;
	readonly tone: ThreadIndicatorTone;
	readonly unread?: boolean | undefined;
	readonly spinning?: boolean | undefined;
	readonly staticOnly?: boolean | undefined;
	readonly size?: number | undefined;
	readonly label?: string | undefined;
	readonly className?: string | undefined;
}

export interface ThreadIndicatorSignalInput {
	readonly status?: DisplayStatus | undefined;
	readonly activity?: ThreadSummary["activity"] | undefined;
	readonly attention?: ThreadSummary["attention"] | undefined;
	readonly reach?: HostReach | undefined;
	readonly unread?: boolean | undefined;
	readonly alert?: boolean | undefined;
	readonly nudge?: boolean | undefined;
	readonly stalled?: boolean | undefined;
	readonly blockedSubthreads?: boolean | undefined;
	readonly waitingOnSubthreads?: boolean | undefined;
	readonly persistent?: boolean | undefined;
	readonly staticOnly?: boolean | undefined;
}

export interface ResolvedThreadIndicator {
	readonly shape: ThreadIndicatorShape;
	readonly tone: ThreadIndicatorTone;
	readonly unread: boolean;
	readonly spinning: boolean;
}

function hasOpenAttention(attention: ThreadSummary["attention"] | undefined): boolean {
	if (attention === undefined) return false;
	return (
		attention.approvals +
			attention.questions +
			attention.planReviews +
			attention.secrets +
			attention.decisions >
		0
	);
}

export function resolveThreadIndicator(input: ThreadIndicatorSignalInput): ResolvedThreadIndicator {
	const unread = input.unread === true;
	const activityKind = input.activity?.kind;
	const status = input.status;

	if (
		input.alert === true ||
		status === "input" ||
		activityKind === "waiting_user" ||
		hasOpenAttention(input.attention)
	) {
		return { shape: "diamond", tone: "warning", unread, spinning: false };
	}

	const isRetrying = input.activity?.kind === "running" && input.activity.flags.retrying === true;
	if (
		input.nudge === true ||
		input.stalled === true ||
		input.blockedSubthreads === true ||
		status === "limited" ||
		isRetrying
	) {
		return { shape: "dashed-ring", tone: "warning", unread, spinning: false };
	}

	if (
		activityKind === "sleeping" ||
		activityKind === "waiting_external" ||
		activityKind === "queued" ||
		status === "waiting" ||
		status === "starting" ||
		input.persistent === true ||
		input.waitingOnSubthreads === true
	) {
		return { shape: "dashed-ring", tone: "muted", unread, spinning: false };
	}

	if (status === "running" || activityKind === "running") {
		return {
			shape: "arc",
			tone: "text",
			unread,
			spinning: input.staticOnly !== true,
		};
	}

	if (status === "failed" || activityKind === "failed" || input.reach === "unreachable") {
		return { shape: "square", tone: "error", unread, spinning: false };
	}

	if (status === "unreachable" || status === "suspended" || activityKind === "suspended") {
		return { shape: "square", tone: "subtle", unread, spinning: false };
	}

	if (unread) {
		return { shape: "dot", tone: "unread", unread: true, spinning: false };
	}

	return { shape: "ring", tone: "subtle", unread: false, spinning: false };
}

export function createThreadSpinnerStream(): Stream.Stream<number> {
	return Stream.tick(Duration.millis(THREAD_SPINNER_INTERVAL_MS)).pipe(
		Stream.mapEffect(() => Clock.currentTimeMillis),
		Stream.map((nowMs) => (nowMs * 0.36) % 360),
	);
}

const sharedSpinnerTargets = new Set<Element>();
let sharedSpinnerFiber: Fiber.Fiber<void, never> | null = null;
let sharedSpinnerAngle = 0;

function isReducedMotion(node: Element): boolean {
	const win = node.ownerDocument?.defaultView;
	return win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
}

function applySpinnerAngle(angle: number): void {
	sharedSpinnerAngle = angle;
	const transform = `rotate(${angle.toFixed(1)} 8 8)`;
	for (const target of Array.from(sharedSpinnerTargets)) {
		if (!target.isConnected) {
			sharedSpinnerTargets.delete(target);
			continue;
		}
		target.setAttribute("transform", transform);
	}
	if (sharedSpinnerTargets.size === 0 && sharedSpinnerFiber !== null) {
		const active = sharedSpinnerFiber;
		sharedSpinnerFiber = null;
		Effect.runFork(Fiber.interrupt(active));
	}
}

function ensureSharedSpinnerRunning(): void {
	if (sharedSpinnerFiber !== null || sharedSpinnerTargets.size === 0) return;
	sharedSpinnerFiber = Effect.runFork(
		createThreadSpinnerStream().pipe(
			Stream.runForEach((angle) =>
				Effect.sync(() => {
					applySpinnerAngle(angle);
				}),
			),
		),
	);
}

function registerSpinnerTarget(target: Element): void {
	if (isReducedMotion(target)) {
		target.setAttribute("transform", "rotate(0 8 8)");
		return;
	}
	sharedSpinnerTargets.add(target);
	target.setAttribute("transform", `rotate(${sharedSpinnerAngle.toFixed(1)} 8 8)`);
	ensureSharedSpinnerRunning();
}

function unregisterSpinnerTarget(target: Element): void {
	sharedSpinnerTargets.delete(target);
	if (sharedSpinnerTargets.size === 0 && sharedSpinnerFiber !== null) {
		const active = sharedSpinnerFiber;
		sharedSpinnerFiber = null;
		Effect.runFork(Fiber.interrupt(active));
	}
}

export function getSharedSpinnerSubscriberCount(): number {
	return sharedSpinnerTargets.size;
}

const ThreadSpinnerMount = Mount.make(
	"HudsonThreadSpinner",
	{
		args: {
			spinning: Schema.Boolean,
		},
	},
	(node: Element, args, changes) =>
		Effect.scoped(
			Effect.gen(function* () {
				const arcTarget = (): Element =>
					node.querySelector('[data-slot="thread-indicator-arc"]') ?? node;
				const sync = (spinning: boolean) => {
					const target = arcTarget();
					if (spinning) registerSpinnerTarget(target);
					else {
						unregisterSpinnerTarget(target);
						target.setAttribute("transform", "rotate(0 8 8)");
					}
				};
				yield* Effect.acquireRelease(
					Effect.sync(() => sync(args.spinning)),
					() => Effect.sync(() => unregisterSpinnerTarget(arcTarget())),
				);
				yield* Stream.runForEach(changes, (next) => Effect.sync(() => sync(next.spinning)));
				return Component.noop;
			}),
		),
);

export function ThreadIndicator<Msg>(
	h: Html.H<Msg>,
	props: ThreadIndicatorProps,
): View.Content<Msg, never> {
	const size = String(props.size ?? 16);
	const unread = props.unread === true;
	const isSpinning = props.shape === "arc" && props.spinning !== false && props.staticOnly !== true;

	let shapeNode: View.Content<Msg, never>;
	switch (props.shape) {
		case "diamond":
			shapeNode = h.rect.attrs({
				x: "4",
				y: "4",
				width: "8",
				height: "8",
				rx: "1.2",
				transform: "rotate(45 8 8)",
				fill: "currentColor",
			});
			break;
		case "dashed-ring":
			shapeNode = h.circle.attrs({
				cx: "8",
				cy: "8",
				r: "4.25",
				fill: "none",
				stroke: "currentColor",
				"stroke-width": "1.6",
				"stroke-dasharray": "2.4 1.6",
				"stroke-linecap": "round",
			});
			break;
		case "arc":
			shapeNode = h.g
				.attrs({ "data-slot": "thread-indicator-arc", transform: "rotate(0 8 8)" })
				.children(
					h.path.attrs({
						d: "M 8 3 A 5 5 0 1 1 3 8",
						fill: "none",
						stroke: "currentColor",
						"stroke-width": "1.75",
						"stroke-linecap": "round",
					}),
				);
			break;
		case "dot":
			shapeNode = h.circle.attrs({ cx: "8", cy: "8", r: "5", fill: "currentColor" });
			break;
		case "ring":
			shapeNode = h.circle.attrs({
				cx: "8",
				cy: "8",
				r: "4.25",
				fill: "none",
				stroke: "currentColor",
				"stroke-width": "1.6",
			});
			break;
		case "square":
			shapeNode = h.rect.attrs({
				x: "3",
				y: "3",
				width: "10",
				height: "10",
				rx: "2",
				fill: "currentColor",
			});
			break;
	}

	const unreadNode =
		unread && props.shape === "arc"
			? h.circle.attrs({
					cx: "8",
					cy: "8",
					r: "2.5",
					"data-slot": "thread-indicator-unread",
					"data-unread-placement": "center",
				})
			: unread &&
					(props.shape === "diamond" || props.shape === "dashed-ring" || props.shape === "square")
				? h.circle.attrs({
						cx: "13",
						cy: "3",
						r: "2.2",
						"data-slot": "thread-indicator-unread",
						"data-unread-placement": "corner",
					})
				: null;

	const svgAttrs: Record<string, string> = {
		viewBox: "0 0 16 16",
		width: size,
		height: size,
		"data-slot": "thread-indicator",
		"data-shape": props.shape,
		"data-tone": props.tone,
		"data-unread": unread ? "true" : "false",
		"data-spinning": isSpinning ? "true" : "false",
		...(props.label !== undefined && props.label.length > 0
			? { role: "img", "aria-label": props.label }
			: { "aria-hidden": "true" }),
	};

	const renderWithChildren = (svg: ReturnType<typeof h.svg.class>): View.Content<Msg, never> => {
		const configured = svg.attrs(svgAttrs);
		return (
			props.shape === "arc"
				? configured.onMount(ThreadSpinnerMount({ spinning: isSpinning }))
				: configured
		).children(shapeNode, unreadNode);
	};

	return renderWithChildren(h.svg.class("hudson-thread-indicator", props.className));
}
