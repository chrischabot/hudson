import { composeHandlers } from "../call-support.ts";
import { makeBrokerHandlers } from "./broker.ts";
import { makeChangeWatchHandlers } from "./change-watch.ts";
import { makeChannelsHandlers } from "./channels.ts";
import { makeCommerceRpHandlers } from "./commerce.ts";
import type { RpDaemonDispatcherDeps, RpHandler } from "./context.ts";
import { makeDeliveryHandlers } from "./delivery.ts";
import { makeEventsHandlers } from "./events.ts";
import { makeHarnessHandlers } from "./harness.ts";
import { makeHelperHandlers } from "./helpers.ts";
import { makeInferenceHandlers } from "./inference.ts";
import { makeInteractionHandlers } from "./interaction.ts";
import { makePolicyHandlers } from "./policy.ts";
import { makeRefusalHandlers } from "./refusals.ts";
import { makeReleaseHandlers } from "./releases.ts";
import { makeRunnerHandlers } from "./runner.ts";
import { makeSandboxRpHandlers } from "./sandbox.ts";
import { makeSpacesHandlers } from "./spaces.ts";
import { makeStudioHandlers } from "./studio.ts";
import { makeTelemetryHandlers } from "./telemetry.ts";
import { makeThreadHandlers } from "./thread.ts";
import { makeThreadRuntimeRpHandlers } from "./thread-runtime.ts";
import { makeWorkspaceRpHandlers } from "./workspace.ts";
import { makeWorkspaceHandoffHandlers } from "./workspace-handoff.ts";

export const makeRpHandlers = (deps: RpDaemonDispatcherDeps): ReadonlyMap<string, RpHandler> =>
	composeHandlers([
		makeRunnerHandlers(deps),
		makeBrokerHandlers(deps),
		makeDeliveryHandlers(deps),
		makeThreadHandlers(deps),
		makeThreadRuntimeRpHandlers(deps),
		makeInteractionHandlers(deps),
		makeEventsHandlers(deps),
		makeChannelsHandlers(deps),
		makeChangeWatchHandlers(deps),
		makeCommerceRpHandlers(deps),
		makeHarnessHandlers(deps),
		makeHelperHandlers(deps),
		makeInferenceHandlers(deps),
		makePolicyHandlers(deps),
		makeRefusalHandlers(),
		makeReleaseHandlers(deps),
		makeSandboxRpHandlers(deps),
		makeTelemetryHandlers(deps),
		makeSpacesHandlers(deps),
		makeStudioHandlers(deps),
		makeWorkspaceRpHandlers(deps),
		makeWorkspaceHandoffHandlers(deps),
	]);
