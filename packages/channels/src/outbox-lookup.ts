import * as Effect from "effect/Effect";
import type { CarrierObservation, CarrierReservation, ChannelAdapterService } from "./algebra.ts";

export const OUTBOX_DUPLICATE_WARNING = "(may be a duplicate)";
export const withDuplicateWarning = (markdown: string) =>
	`${markdown}\n\n${OUTBOX_DUPLICATE_WARNING}`;

// invariant(N9): an earlier attempt may have landed with or without the warning, so both are looked for, and a history that can't be read now is a reason to wait rather than to send again
export const findEarlierSend = (
	adapter: ChannelAdapterService,
	{
		markdown,
		...sent
	}: Omit<CarrierReservation, "generation" | "expectedText"> & { readonly markdown: string },
) => {
	const look = (expectedText: string) =>
		adapter.reconcile({ ...sent, generation: adapter.generation, expectedText });
	return look(markdown).pipe(
		Effect.flatMap((seen) =>
			seen.kind === "unknown" ? look(withDuplicateWarning(markdown)) : Effect.succeed(seen),
		),
		Effect.catchIf(
			(error) => error.code === "rejected" || error.code === "unsupported",
			() => Effect.succeed<CarrierObservation>({ kind: "unknown" }),
		),
	);
};
