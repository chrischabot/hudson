import { unlinkSync } from "node:fs";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { RunAdmissionService } from "../admission.ts";
import { HostStoreError } from "../errors.ts";
import type { HostLayout } from "../layout.ts";
import type { HostBrokerSupervisorService, RunnerSupervisorService } from "../runners.ts";
import type { ChannelPublisherService } from "../session.ts";
import type { makeTerminalRegistry } from "../ssp/terminal.ts";
import type { HostStoreWorkerService } from "../store.ts";
import { DEFAULT_CALL_DRAIN_MS } from "./constants.ts";
import type { DaemonCalls, DaemonControl, DaemonListeners, DaemonMounts } from "./primitives.ts";
import type { DaemonLateBindings, DaemonRuntimeHandle, TrackedDaemonFibers } from "./types.ts";
import type { DaemonWakes } from "./wakes.ts";

export const makeDaemonShutdown =
	({
		layout,
		store,
		publisher,
		terminalRegistry,
		runners,
		broker,
		calls,
		control,
		admission,
		mounts,
		listeners,
		wakes,
		fibers,
		late,
	}: {
		readonly layout: HostLayout;
		readonly store: HostStoreWorkerService;
		readonly publisher: ChannelPublisherService;
		readonly terminalRegistry: ReturnType<typeof makeTerminalRegistry>;
		readonly runners: RunnerSupervisorService;
		readonly broker: HostBrokerSupervisorService;
		readonly calls: DaemonCalls;
		readonly control: DaemonControl;
		readonly admission: RunAdmissionService;
		readonly mounts: DaemonMounts;
		readonly listeners: DaemonListeners;
		readonly wakes: DaemonWakes;
		readonly fibers: TrackedDaemonFibers;
		readonly late: DaemonLateBindings;
	}): DaemonRuntimeHandle["shutdown"] =>
	(reason) =>
		Effect.gen(function* () {
			if (wakes.isShutdown()) return;
			wakes.markShutdown();
			wakes.wakeAll();
			control.requestShutdown(reason);
			admission.setDraining(true);
			yield* Fiber.interrupt(fibers.reconcileFiber).pipe(Effect.ignore);
			yield* Fiber.interrupt(fibers.diskPressureFiber).pipe(Effect.ignore);
			yield* Fiber.interrupt(fibers.deliveryDispatchFiber).pipe(Effect.ignore);
			yield* Fiber.interrupt(fibers.outboxFiber).pipe(Effect.ignore);
			yield* Fiber.interrupt(fibers.moveFiber).pipe(Effect.ignore);
			yield* Fiber.interrupt(fibers.missionFiber).pipe(Effect.ignore);
			if (fibers.calendarFiber !== undefined) {
				yield* Fiber.interrupt(fibers.calendarFiber).pipe(Effect.ignore);
			}
			yield* Fiber.interrupt(fibers.schedulerFiber).pipe(Effect.ignore);
			yield* Fiber.interrupt(fibers.sourceRenewalFiber).pipe(Effect.ignore);
			if (late.edgeUplinkFiber !== undefined) {
				yield* Fiber.interrupt(late.edgeUplinkFiber).pipe(Effect.ignore);
			}
			yield* calls.drain(DEFAULT_CALL_DRAIN_MS);
			terminalRegistry.closeAll();
			publisher.closeAll(reason === "swap" ? "daemon_swap" : "shutting_down");

			if (reason === "swap") {
				// invariant(UJ-21/swap): preserve running OS runner processes across daemon swap by detaching links instead of killing processes.
				yield* runners.detachForSwap();
			} else {
				yield* runners.stopAllForShutdown("rest");
				yield* broker.stop();
			}

			yield* mounts.disposeAll();
			yield* listeners.closeAll();
			let unlinkError: unknown;
			try {
				unlinkSync(layout.daemonJson);
			} catch (err) {
				const code = (err as { readonly code?: string } | null)?.code;
				if (code !== "ENOENT") {
					unlinkError = err;
				}
			}
			yield* store.close;
			if (unlinkError !== undefined) {
				return yield* Effect.fail(
					new HostStoreError({
						code: "io",
						message: `Failed to remove ${layout.daemonJson} during shutdown: ${unlinkError instanceof Error ? unlinkError.message : String(unlinkError)}`,
						cause: unlinkError,
					}),
				);
			}
		});
