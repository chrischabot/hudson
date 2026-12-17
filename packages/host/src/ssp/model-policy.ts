import type { SspParams } from "@hudson/protocol/ssp";
import { makeModelPolicy } from "../model-policy.ts";
import { contracted, type SspDeps, type SspHandlers } from "./context.ts";

export const makeModelPolicyHandlers = ({ inference, store }: SspDeps): SspHandlers => {
	const policy = makeModelPolicy(store, inference);
	return {
		"inference.policy.get": contracted(({ params }) =>
			policy.view((params as SspParams<"inference.policy.get">).projectId),
		),
		"inference.policy.set": contracted(({ params }) =>
			policy.set(params as SspParams<"inference.policy.set">),
		),
	};
};
