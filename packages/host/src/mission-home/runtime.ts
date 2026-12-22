import type { ExecutiveConnectors } from "@hudson/protocol/executive-connectors";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { HostIdentityRecord } from "../identity.ts";
import type { HostStoreWorkerService } from "../store.ts";
import { makeAgentHomeOps } from "./agents.ts";
import { makeMissionHomeApply } from "./apply.ts";
import { makeWorkAsks } from "./asks.ts";
import { makeAutomationOps } from "./automation.ts";
import { makeConfirmPayment } from "./connectors.ts";
import { makeMissionHomeContext } from "./context.ts";
import { makeDreamHomeOps } from "./dream.ts";
import { makeMissionHomeOps } from "./missions.ts";
import { makePrincipalTool } from "./principals.ts";
import { makeRoomHomeOps } from "./room-commands.ts";
import { makeSeatLifecycle, makeSeatOps } from "./seats.ts";
import type { MissionHomeTransport } from "./types.ts";

export function makeMissionHome(
	home: string,
	identity: HostIdentityRecord,
	store: HostStoreWorkerService,
	transport: MissionHomeTransport,
	connectors?: ExecutiveConnectors,
	projectDbIdleTtlMs?: number,
) {
	return Effect.gen(function* () {
		const ctx = yield* makeMissionHomeContext(
			home,
			identity,
			store,
			transport,
			connectors,
			projectDbIdleTtlMs,
		);
		const confirmPayment = makeConfirmPayment(ctx);
		const asks = makeWorkAsks(ctx);
		const apply = makeMissionHomeApply(ctx, confirmPayment, asks);
		const roomOps = makeRoomHomeOps(ctx);
		const seatOps = makeSeatOps(ctx);
		const seatLifecycle = makeSeatLifecycle(ctx, apply);
		const principalTool = makePrincipalTool(ctx, apply, asks);
		const dreamOps = makeDreamHomeOps(ctx);
		const missionOps = makeMissionHomeOps(ctx);
		const automationOps = makeAutomationOps(ctx, apply);
		return {
			...makeAgentHomeOps(ctx),
			connectAsks: asks.connect,
			exchangeAsks: asks.exchange,
			changes: Stream.fromPubSub(ctx.changes),
			confirmedSetups: missionOps.confirmedSetups,
			scan: automationOps.scan,
			projectPreferences: dreamOps.projectPreferences,
			investigation: dreamOps.investigation,
			blockInvestigation: dreamOps.blockInvestigation,
			investigatorReceipt: dreamOps.investigatorReceipt,
			dreamContext: dreamOps.dreamContext,
			publication: dreamOps.publication,
			syncForget: dreamOps.syncForget,
			resumeSeats: seatLifecycle.resumeSeats,
			roomOffer: roomOps.roomOffer,
			events: roomOps.events,
			roomWakes: roomOps.roomWakes,
			roomCards: roomOps.roomCards,
			installOps: seatLifecycle.installOps,
			mask: dreamOps.mask,
			configureMirrors: dreamOps.configureMirrors,
			installHomeSeats: seatOps.installHomeSeats,
			principalRole: seatOps.principalRole,
			principalMount: seatOps.principalMount,
			principalTool,
			homeRoute: missionOps.homeRoute,
			maintenanceConnection: ctx.maintenanceConnection,
			invalidateConnection: ctx.invalidateConnection,
			confirmPayment,
			apply,
			read: missionOps.read,
			resumeOutbox: missionOps.resumeOutbox,
			drain: missionOps.drain,
			move: missionOps.move,
			actor: missionOps.actor,
			inspect: missionOps.inspect,
			sweep: missionOps.sweep,
			observeRun: missionOps.observeRun,
			expire: automationOps.expire,
			location: seatOps.location,
		};
	});
}
