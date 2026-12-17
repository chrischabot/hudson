import { chmod, mkdir, stat } from "node:fs/promises";
import type { ExternalHarnessKind } from "@hudson/protocol/harness-models";
import * as Effect from "effect/Effect";
import { DriverFault } from "../types.ts";
import type { ExternalDriverRuntimePorts } from "./types.ts";

// invariant(mission-control-12): a folder the owner already uses is only read by its own tool. Hudson creates and tightens folders it made itself, and changes nothing about any other.
export const openProfileDirectory = (
	harness: ExternalHarnessKind,
	{ importedProfile, profileDir }: ExternalDriverRuntimePorts,
): Effect.Effect<string | undefined, DriverFault> =>
	profileDir === undefined
		? Effect.succeed(undefined)
		: Effect.tryPromise({
				try: async () => {
					if (importedProfile) {
						if (!(await stat(profileDir)).isDirectory()) throw new Error("not a folder");
					} else {
						await mkdir(profileDir, { recursive: true, mode: 0o700 });
						await chmod(profileDir, 0o700);
					}
					return profileDir;
				},
				catch: (error) =>
					new DriverFault({
						harness,
						code: "auth_required",
						recoverable: true,
						message: `The account folder for ${harness} cannot be used: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});
