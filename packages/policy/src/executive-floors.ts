import { type EffectBinding, executiveEffectDigest } from "@hudson/protocol/executive-effects";
import type { ActionDescriptor } from "./types.ts";

export { ExecutiveAction, executiveEffectDigest } from "@hudson/protocol/executive-effects";
export interface EffectCapability {
	readonly bindingDigest: string;
	readonly expiresMs: number;
	readonly revoked: boolean;
}
export function executiveFloor(
	binding: EffectBinding,
	cap: EffectCapability | undefined,
	now: number,
) {
	if (binding.action.op === "workspace_status") return "allow";
	return cap &&
		!cap.revoked &&
		cap.expiresMs > now &&
		cap.bindingDigest === executiveEffectDigest(binding)
		? "allow"
		: "needs_owner";
}

export function executiveDescriptor(action: EffectBinding["action"]): ActionDescriptor {
	const local = { audience: "self", principal: "owner", route: null, what: action.op } as const;
	const external = { ...local, audience: "named", route: "connector", reversible: "no" } as const;
	switch (action.op) {
		case "workspace_status":
			return { ...local, class: "A1", reversible: "yes" };
		case "operate":
			return {
				...local,
				class: "B",
				reversible: "no",
				what: action.connector.operation,
				destination: action.connector.target,
			};
		case "git_commit":
			return { ...local, class: "B", reversible: "yes", destination: action.branch };
		case "delete_resource":
			return { ...local, class: "E", reversible: "no", destination: action.resource };
		case "force_push":
			return { ...external, class: "E", destination: action.remote };
		case "spend":
			return {
				...external,
				class: "D",
				amount: { known: true, minor: action.amountMinor, currency: action.currency },
				destination: action.recipient,
			};
		case "send_message":
		case "disclose":
			return { ...external, class: "C2", destination: action.recipient };
	}
}
