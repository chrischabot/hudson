import type { SspParams } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import { HostCallError } from "../errors.ts";
import { contracted, ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";

const custodyFailure = (error: {
	readonly code: string;
	readonly detail?: string;
	readonly message: string;
}) =>
	new HostCallError({
		code:
			error.code === "frozen"
				? "fenced"
				: error.code === "storage_failed" || error.code === "transient"
					? "unavailable"
					: "conflict",
		message: error.message,
		details: { custody: error.detail ?? error.code },
	});

export const makeCustodyHandlers = (deps: SspDeps): SspHandlers => {
	const { custody } = deps.inference;
	return {
		"inference.custody.status": ownerOnly(contracted(() => custody.status())),
		"inference.custody.freeze": ownerOnly(
			contracted(() => custody.freeze().pipe(Effect.mapError(custodyFailure))),
		),
		"inference.custody.adopt": ownerOnly(
			contracted(({ params }) =>
				custody
					.adopt((params as SspParams<"inference.custody.adopt">).epoch)
					.pipe(Effect.mapError(custodyFailure)),
			),
		),
		"inference.custody.retire": ownerOnly(
			contracted(({ params }) =>
				custody
					.retire((params as SspParams<"inference.custody.retire">).successorEpoch)
					.pipe(Effect.mapError(custodyFailure)),
			),
		),
		"inference.custody.unfreeze": ownerOnly(
			contracted(({ params }) =>
				custody
					.unfreeze((params as SspParams<"inference.custody.unfreeze">).successorEpoch)
					.pipe(Effect.mapError(custodyFailure)),
			),
		),
	};
};
