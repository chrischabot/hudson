import { startDaemonRuntime } from "@hudson/host/daemon";
import * as Effect from "effect/Effect";

const homePath = process.env.HUDSON_HOME;
if (!homePath) throw new Error("HUDSON_HOME is required");
const stopped = Promise.withResolvers<void>();
process.once("SIGTERM", stopped.resolve);
await Effect.runPromise(
	Effect.scoped(
		Effect.gen(function* () {
			yield* startDaemonRuntime({ homePath, version: "0.1.0" });
			yield* Effect.promise(() => stopped.promise);
		}),
	),
);
