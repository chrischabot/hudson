import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import { Button } from "@hudson/ui";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
	PLACEMENT_UNDO_BAR_DURATION_MS,
	type PlacementUndoBarProps,
	type PlacementUndoItem,
} from "./types.ts";

const PlacementUndoTimerMount = Mount.makeStream(
	"HudsonPlacementUndoTimer",
	{
		args: {
			tokenKey: Schema.String,
			paused: Schema.Boolean,
			durationMs: Schema.Int,
		},
	},
	(node: HTMLElement, args, changes) =>
		Stream.callback<"expire">((queue) =>
			Effect.gen(function* () {
				const scope = yield* Effect.scope;
				let currentKey = args.tokenKey;
				let externalPaused = args.paused;
				let hovering = false;
				let focused = false;
				let remainingMs = args.durationMs;
				let startedAtMs: number | null = null;
				let sleepFiber: Fiber.Fiber<void, never> | null = null;

				const isPaused = () => externalPaused || hovering || focused;

				const syncPausedAttr = () => {
					node.dataset.paused = isPaused() ? "true" : "false";
				};

				const cancelSleep = Effect.gen(function* () {
					if (sleepFiber !== null) {
						const active = sleepFiber;
						sleepFiber = null;
						yield* Fiber.interrupt(active);
					}
				});

				const reconcile = Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					yield* cancelSleep;
					if (startedAtMs !== null) {
						remainingMs = Math.max(0, remainingMs - Math.max(0, now - startedAtMs));
						startedAtMs = null;
					}
					syncPausedAttr();
					if (isPaused()) return;
					if (remainingMs <= 0) {
						Queue.offerUnsafe(queue, "expire");
						return;
					}
					startedAtMs = now;
					const waitMs = remainingMs;
					sleepFiber = yield* Effect.forkIn(
						Effect.sleep(Duration.millis(waitMs)).pipe(
							Effect.andThen(
								Effect.sync(() => {
									remainingMs = 0;
									startedAtMs = null;
									Queue.offerUnsafe(queue, "expire");
								}),
							),
						),
						scope,
					);
				});

				const triggerReconcile = () => Effect.runFork(reconcile);

				yield* Effect.acquireRelease(
					Effect.sync(() => {
						const abort = new AbortController();
						node.addEventListener(
							"pointerenter",
							() => {
								hovering = true;
								triggerReconcile();
							},
							{ signal: abort.signal },
						);
						node.addEventListener(
							"pointerleave",
							() => {
								hovering = false;
								triggerReconcile();
							},
							{ signal: abort.signal },
						);
						node.addEventListener(
							"focusin",
							() => {
								focused = true;
								triggerReconcile();
							},
							{ signal: abort.signal },
						);
						node.addEventListener(
							"focusout",
							(event) => {
								const nextTarget = (event as FocusEvent).relatedTarget as Node | null;
								if (nextTarget && node.contains(nextTarget)) return;
								focused = false;
								triggerReconcile();
							},
							{ signal: abort.signal },
						);
						return abort;
					}),
					(abort) =>
						Effect.gen(function* () {
							abort.abort();
							yield* cancelSleep;
						}),
				);

				yield* reconcile;
				yield* Stream.runForEach(changes, (next) =>
					Effect.gen(function* () {
						if (next.tokenKey !== currentKey) {
							currentKey = next.tokenKey;
							remainingMs = next.durationMs;
							startedAtMs = null;
						}
						externalPaused = next.paused;
						yield* reconcile;
					}),
				);
				return Component.noop;
			}),
		),
);

function describePlacementAction(item: PlacementUndoItem): string {
	const name = item.title.trim() || "Thread";
	return item.target === "retired"
		? `Retired "${name}"`
		: item.target === "backlog"
			? `Moved "${name}" to Backlog`
			: `Moved "${name}" to Active`;
}

export function PlacementUndoBar<Msg>(h: Html.H<Msg>, props: PlacementUndoBarProps<Msg>) {
	const { items } = props;
	if (items.length === 0) return null;
	const latest = items[0];
	if (!latest) return null;
	const expanded = props.expanded === true && items.length > 1;
	const tokenKey = items.map((item) => item.undoToken).join(",");

	const blockedOlderTokens = new Set<string>();
	const seenThreadIds = new Set<string>();
	for (const item of items) {
		if (seenThreadIds.has(item.threadId)) {
			blockedOlderTokens.add(item.undoToken);
		} else {
			seenThreadIds.add(item.threadId);
		}
	}

	return h.section
		.attrs({
			"data-slot": "placement-undo-bar",
			"data-paused": expanded ? "true" : "false",
			role: "status",
			"aria-live": "polite",
			"aria-label": "Undo thread move",
		})
		.onMount(
			PlacementUndoTimerMount({
				tokenKey,
				paused: expanded,
				durationMs: PLACEMENT_UNDO_BAR_DURATION_MS,
			}).pipe(Mount.map(() => props.onExpire())),
		)
		.children(
			h.div.attr("data-slot", "placement-undo-row").children(
				h.span
					.attr("data-slot", "placement-undo-summary")
					.children(
						items.length > 1 ? `${items.length} threads moved` : describePlacementAction(latest),
					),
				h.div.attr("data-slot", "placement-undo-actions").children(
					items.length > 1 && props.onToggleExpand
						? Button(h, {
								variant: "ghost",
								size: "sm",
								onPress: props.onToggleExpand(),
								children: expanded ? "Collapse" : "Details",
							})
						: null,
					items.length > 1 && props.onUndoAll
						? Button(h, {
								variant: "outline",
								size: "sm",
								onPress: props.onUndoAll(),
								children: `Undo all ${items.length}`,
							})
						: Button(h, {
								variant: "outline",
								size: "sm",
								onPress: props.onUndo(latest.undoToken),
								children: [h.span.children("Undo"), h.kbd.attr("data-slot", "kbd").children("⌘Z")],
							}),
					Button(h, {
						variant: "ghost",
						size: "icon",
						icon: "close",
						ariaLabel: "Dismiss undo bar",
						onPress: props.onDismiss(items.length === 1 ? latest.undoToken : undefined),
					}),
				),
			),
			expanded
				? h.ul
						.attrs({ "data-slot": "placement-undo-stack", "aria-label": "Recent moves" })
						.children(
							items.map((item) => {
								const disabled = blockedOlderTokens.has(item.undoToken);
								return h.li.key(item.undoToken).children(
									h.span.children(describePlacementAction(item)),
									Button(h, {
										variant: "outline",
										size: "sm",
										disabled,
										onPress: props.onUndo(item.undoToken),
										children: "Undo",
									}),
								);
							}),
						)
				: null,
			h.div
				.attrs({ "data-slot": "placement-undo-progress", "aria-hidden": "true" })
				.style({ "--undo-duration": `${PLACEMENT_UNDO_BAR_DURATION_MS}ms` }),
		);
}
