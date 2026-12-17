import { mountHudsonApp } from "@hudson/app";
import { TransportError } from "@hudson/client/errors";
import { type AccountAccess, linkAccountHosts } from "@hudson/client/remote-account";
import { dialHubSsp } from "@hudson/platform/ssp-hub";
import { base64UrlDecode } from "@hudson/protocol/encoding";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { readWindowDesktopPreloadBridge } from "./preload.ts";

const Membership = Schema.Struct({
	origin: Schema.String,
	account: Schema.String,
	principal: Schema.String,
});
const PublicKeys = Schema.Struct({ nx: Schema.String });
const Ticket = Schema.Struct({ ticket: Schema.String });

const idleHostScreen = { mailboxPending: 0, probeStatus: "idle" as const };

const unreachable = () =>
	new TransportError({
		code: "unavailable",
		message: "The control plane is unreachable.",
		retryable: true,
		carrier: "hub",
	});

const fromMain = (route: string, method: string) =>
	Effect.tryPromise({
		try: () =>
			fetch(`hudson-desktop://app/account/${route}`, { method, cache: "no-store" }).then(
				(response) =>
					response.ok ? response.json() : Promise.reject(new Error(String(response.status))),
			),
		catch: unreachable,
	});

const access: AccountAccess = {
	membershipLog: () => fromMain("log", "GET"),
	hubTicket: () =>
		fromMain("hub-ticket", "POST").pipe(
			Effect.flatMap((raw) =>
				Schema.decodeUnknownEffect(Ticket)(raw).pipe(Effect.mapError(unreachable)),
			),
			Effect.map((reply) => reply.ticket),
		),
};

function bootRemoteAccount(root: HTMLElement, rawMembership: string) {
	return Effect.gen(function* () {
		const bridge = readWindowDesktopPreloadBridge();
		if (bridge === null) return;
		const membership = Schema.decodeUnknownSync(Membership)(JSON.parse(rawMembership));
		const keys = Schema.decodeUnknownSync(PublicKeys)(
			yield* Effect.promise(() => bridge.invoke("hudson:keys:public")),
		);
		// invariant(SYS-34): private keys stay in the main process; this page only asks it to sign and agree.
		const sign = (bytes: Uint8Array) => bridge.invoke<Uint8Array>("hudson:keys:sign", bytes);
		const noise = {
			publicKey: base64UrlDecode(keys.nx),
			agree: (peer: Uint8Array) =>
				bridge
					.invoke<Uint8Array>("hudson:keys:noise", peer)
					.then((shared) => new Uint8Array(shared)),
		};
		const mounted = yield* mountHudsonApp(root, {
			initialHref: "/hosts",
			enrolled: true,
			rootDocument: root.ownerDocument,
		});
		yield* linkAccountHosts(
			{
				account: membership.account,
				principalId: membership.principal,
				origin: membership.origin,
				noise,
				access,
				dialHub: ({ hostNoiseKey, ticket }) =>
					dialHubSsp({
						origin: membership.origin,
						device: {
							account: membership.account,
							principalId: membership.principal,
							noise,
							sigPrivateKey: sign,
						},
						ticket,
						hostNoiseKey: () => Effect.succeed(hostNoiseKey),
					}),
			},
			(view) =>
				mounted.controller.updateWorkspace((prev) => ({
					...prev,
					hosts: [
						...prev.hosts.filter((existing) => existing.host.hostId !== view.host.hostId),
						{ ...idleHostScreen, ...view },
					],
					reachByHost: new Map(prev.reachByHost).set(view.host.hostId, view.reach),
				})),
		);
		yield* Effect.never;
	});
}

const root = document.getElementById("root");
const membership = document.querySelector('meta[name="hudson-device"]')?.getAttribute("content");
if (root !== null && membership && document.documentElement.dataset.surface === "desktop-remote")
	Effect.runFork(Effect.scoped(bootRemoteAccount(root, membership)));
