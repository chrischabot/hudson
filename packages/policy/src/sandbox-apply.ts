import { isAbsolute } from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { CompiledProfile, DirectNetworkConfig } from "./types.ts";

export class SandboxApplyError extends Schema.TaggedError<SandboxApplyError>()(
	"SandboxApplyError",
	{ message: Schema.String },
) {}

const shellWord = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

const directSeatbelt = (network: DirectNetworkConfig) => {
	const rules = [
		"(allow network*)",
		'(deny network-outbound (remote unix-socket (path-regex #"^/")))',
		'(deny network-bind (local unix-socket (path-regex #"^/")))',
	];
	if (!network.allowLocalBinding) rules.push('(deny network-bind (local ip "*:*"))');
	for (const path of network.allowUnixSockets ?? []) {
		if (!isAbsolute(path)) throw new Error("Managed Unix socket path must be absolute");
		const literal = JSON.stringify(path);
		rules.push(
			`(allow network-outbound (remote unix-socket (literal ${literal})))`,
			`(allow network-bind (local unix-socket (literal ${literal})))`,
		);
	}
	return rules.join("\n").replaceAll("'", "'\\''");
};

// invariant(01-effect-v4-core-layers-protocol-store §Access 1): SandboxManager is process-global, so each wrap owns it exclusively from reset or initialize through argv generation.
const runtimeLock = Semaphore.makeUnsafe(1);

export const sandboxCommandArgv = (
	profile: CompiledProfile,
	command: string,
	cwd: string,
	platform: NodeJS.Platform = process.platform,
): Effect.Effect<readonly [string, ...string[]], SandboxApplyError> =>
	Semaphore.withPermit(
		runtimeLock,
		Effect.tryPromise({
			try: async (signal) => {
				if (platform !== "darwin" && platform !== "linux")
					throw new Error("Managed commands are unavailable on this platform");
				const { filesystem, network } = profile;
				if (filesystem.disabled) throw new Error("Managed filesystem is unavailable");
				const direct = "mode" in network && network.mode === "open";
				const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
				await SandboxManager.reset();
				if (!direct) await SandboxManager.initialize(profile as never, undefined, true);
				if (platform === "linux") {
					if (direct && !(network as DirectNetworkConfig).allowLocalBinding)
						throw new Error("This direct Linux network profile requires unsupported socket rules");
					const { warnings } = await SandboxManager.checkDependenciesAsync();
					if (warnings.some((warning) => warning.includes("unix socket access not restricted")))
						throw new Error("The Linux sandbox Unix socket filter is unavailable");
				}
				const wrapped = await SandboxManager.wrapWithSandboxArgv(
					`exec /bin/sh -c ${shellWord(command)}`,
					!direct && platform === "darwin" ? "/bin/bash" : "/bin/sh",
					{ filesystem },
					signal,
					cwd,
				);
				const script = wrapped.argv[2];
				if (script === undefined) throw new Error("Sandbox runtime returned an invalid command");
				if (platform !== "darwin" || !direct) return ["/bin/sh", "-c", script] as const;
				const rule = "(allow network*)";
				if (script.split(rule).length !== 2)
					throw new Error("Sandbox runtime omitted its direct Seatbelt rule");
				return [
					"/bin/sh",
					"-c",
					script.replace(rule, () => directSeatbelt(network as DirectNetworkConfig)),
				] as const;
			},
			catch: (error) =>
				new SandboxApplyError({
					message: error instanceof Error ? error.message : String(error),
				}),
		}),
	);
