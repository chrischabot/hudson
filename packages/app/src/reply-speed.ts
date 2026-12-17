import * as Effect from "effect/Effect";
import type { MountedHudsonApp } from "./shell.ts";

type Controller = MountedHudsonApp["controller"];

export function showReplySpeed(controller: Controller, policy: unknown) {
	const speed = (policy as { readonly speed?: { available?: boolean; choice?: string } }).speed;
	controller.updateWorkspace((prev) => ({
		...prev,
		replySpeed: speed?.available ? (speed.choice === "standard" ? "standard" : "fast") : undefined,
	}));
}

export const loadReplySpeed = (controller: Controller, hostId: string, signal: AbortSignal) =>
	Effect.runPromise(
		controller.services.hostQueries.fetch(hostId, "inference.policy.get", {}, { signal }),
	).then(
		(policy) => showReplySpeed(controller, policy),
		() => undefined,
	);

export const isProfileSignedIn = (profile: Record<string, unknown>) =>
	profile.connection === "connected" &&
	profile.planUsage === "enabled" &&
	(profile.admission === "ok" || profile.admission === "unchecked");
