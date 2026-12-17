import type { CatalogueServiceApi } from "@hudson/inference/catalogue";
import { ModelSelectionRequestSchema } from "@hudson/protocol/harness-models";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { readWorkChoice } from "./model-policy.ts";
import type { HostStoreWorkerService } from "./store.ts";

type PinRequest = Parameters<CatalogueServiceApi["resolvePin"]>[0];

export const resolveWorkPin = (
	catalogue: CatalogueServiceApi,
	store: HostStoreWorkerService,
	project: string,
	request: PinRequest,
) =>
	Effect.gen(function* () {
		const prior = Option.getOrUndefined(yield* catalogue.readPin(request.threadId))?.selection;
		const keeps = prior !== undefined && prior.family === undefined && prior.allow_fallback;
		if (request.model_family !== undefined || request.model_class !== undefined || keeps)
			return yield* catalogue.resolvePin(request);
		const choice = yield* readWorkChoice(store, project);
		const pin = yield* catalogue.resolvePin({
			...request,
			model_family: "pro",
			allow_fallback: false,
			reasoning_effort: request.reasoning_effort ?? choice.effort ?? "high",
		});
		if (choice.model === undefined || choice.model === pin.modelSlug) return pin;
		const chosen = { ...pin, modelSlug: choice.model };
		yield* catalogue.savePin(request.threadId, chosen);
		return chosen;
	});

export const contractSelection = (contract: string | undefined) =>
	Schema.decodeUnknownSync(ModelSelectionRequestSchema)(contract ? JSON.parse(contract) : {});

// invariant(mission-control-10): a chat's model is chosen for each request, so moving one never waits for the destination to offer the work model.
export const resolveMovePin = (
	catalogue: CatalogueServiceApi,
	store: HostStoreWorkerService,
	project: string,
	assigned: boolean,
	request: PinRequest,
) =>
	assigned ? resolveWorkPin(catalogue, store, project, request) : catalogue.resolvePin(request);
