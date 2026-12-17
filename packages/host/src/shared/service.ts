import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import type { HostIdentityRecord } from "../identity.ts";
import { accountOf } from "../inbox/local.ts";
import type { ChannelPublisherService } from "../session.ts";
import type { HostMissions } from "../ssp/context.ts";
import type { HostStoreWorkerService } from "../store.ts";
import { makeGuest } from "./guest.ts";
import { makeIssuer } from "./issuer.ts";
import { makeReviewLink } from "./link.ts";
import { makeSharedPeople } from "./people.ts";
import { makeRooms } from "./rooms.ts";

export interface SharedReviewOptions {
	readonly relay: string;
	readonly invites?: boolean;
}

export type SharedReviews = ReturnType<typeof makeSharedReviews>;

// invariant(mission-control-07): sharing between accounts exists only where a relay was configured for it. Without one nothing listens, nothing is sent, and every request to share is refused.
export function makeSharedReviews(deps: {
	readonly options: SharedReviewOptions;
	readonly identity: HostIdentityRecord;
	readonly store: HostStoreWorkerService;
	readonly missionHome: HostMissions["home"];
	readonly publisher: ChannelPublisherService;
}) {
	const { identity, missionHome, options, publisher, store } = deps;
	const changed = (nowMs: number) =>
		void publisher.publish("host:threads", { kind: "inbox.changed" }, { nowMs });
	const rooms = makeRooms();
	const link = makeReviewLink({ identity, relay: options.relay });
	const people = makeSharedPeople({ identity, store, accountId: accountOf(store) });
	const common = { store, people, link, rooms, changed };
	const issuer = makeIssuer({ ...common, missionHome });
	const guest = makeGuest({ ...common, identity });
	return {
		gate: { enabled: true, invites: options.invites !== false },
		people,
		issuer,
		guest,
		mint: mintUuidv7Sync,
		run: link.follow(
			(received) =>
				received.message.kind === "ask"
					? issuer.answer(received)
					: received.message.kind === "live" || received.message.kind === "point"
						? Effect.andThen(issuer.hear(received), guest.hear(received))
						: guest.hear(received),
			Effect.andThen(issuer.flushInvitations, guest.resend),
		),
	};
}
