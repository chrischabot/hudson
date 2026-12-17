import { createInterface } from "node:readline/promises";
import { resolveHostLayout } from "@hudson/host/layout";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { resolveHudsonHomeFromEnv } from "./local-doctor.ts";
import { DaemonUnavailable, ownerCall } from "./verbs/audit.ts";
import { type CliIo, emitOutput, writeErrLine } from "./verbs/support.ts";

const LIVE_DOCTOR_USAGE =
	"Usage: hudson doctor inference --live [--confirm] [--profile ID] [--model SLUG] [--json]";
const CONFIRM_PROMPT =
	"Run subscription qualification on this host? This spends ChatGPT plan usage. Type yes to continue: ";
const QUALIFICATION_TIMEOUT_MS = 10 * 60_000;
const CACHE_PROBE_SECONDS = 600;
const CACHE_PROBE_REQUESTS = 16;

interface Observation {
	readonly question: number;
	readonly status: number;
	readonly terminal?: string;
	readonly code?: string;
	readonly capability?: string;
	readonly state?: string;
}

interface CacheCapability {
	readonly capability: string;
	readonly setting: string;
}

interface CacheStep {
	readonly waitUntil?: number;
	readonly done?: boolean;
	readonly reportDigest?: string;
	readonly capabilities?: readonly CacheCapability[];
}

const sleepUntil = (deadline: number, signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(signal.reason);
			},
			{ once: true },
		);
	});

async function runCacheProbe(
	layout: ReturnType<typeof resolveHostLayout>,
	profileId: string,
	model: string,
	signal: AbortSignal,
) {
	const { probeId } = (await ownerCall(layout, "inference.qualification.start", {
		profileId,
		model,
		maxRequests: CACHE_PROBE_REQUESTS,
		maxSeconds: CACHE_PROBE_SECONDS,
		intervalSeconds: 0,
		confirmed: true,
	})) as { probeId: string };
	let sequence = 0;
	try {
		for (;;) {
			signal.throwIfAborted();
			const step = (await ownerCall(
				layout,
				"inference.qualification.step",
				{ probeId, sequence },
				QUALIFICATION_TIMEOUT_MS,
			)) as CacheStep;
			if (step.done) return step;
			if (step.waitUntil !== undefined) await sleepUntil(step.waitUntil, signal);
			else sequence++;
		}
	} catch (error) {
		await ownerCall(layout, "inference.qualification.cancel", { probeId }).catch(() => undefined);
		throw error;
	}
}

interface Profile {
	readonly profileId: string;
	readonly connection: string;
	readonly defaultProfile?: boolean;
}

const parse = (args: readonly string[]) => {
	const seen = new Set<string>();
	let profile: string | undefined;
	let model: string | undefined;
	for (let index = 1; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (seen.has(arg)) return undefined;
		seen.add(arg);
		if (arg === "--model") {
			model = args[++index];
			if (!model || model.startsWith("-")) return undefined;
		} else if (arg === "--profile") {
			profile = args[++index];
			if (!profile || profile.startsWith("-")) return undefined;
		} else if (arg !== "--live" && arg !== "--confirm" && arg !== "--json") return undefined;
	}
	if (args[0] !== "inference" || !seen.has("--live")) return undefined;
	return { confirm: seen.has("--confirm"), json: seen.has("--json"), profile, model };
};

const choose = (profiles: readonly Profile[], requested: string | undefined) => {
	if (requested !== undefined) return profiles.find((entry) => entry.profileId === requested);
	const connected = profiles.filter((entry) => entry.connection === "connected");
	return (
		connected.find((entry) => entry.defaultProfile === true) ??
		(connected.length === 1 ? connected[0] : undefined)
	);
};

const line = (observation: Observation) =>
	`q${observation.question}${observation.capability ? ` ${observation.capability}` : ""}: ${
		observation.state ?? observation.terminal ?? "no answer"
	} (${observation.status === 0 ? "transport error" : `HTTP ${observation.status}`}${observation.code ? `, ${observation.code}` : ""})`;

export async function runLiveInferenceDoctor(
	args: readonly string[],
	io: CliIo,
	signal: AbortSignal,
): Promise<number> {
	const options = parse(args);
	if (!options) {
		writeErrLine(io, LIVE_DOCTOR_USAGE);
		return processExitCodes.usage;
	}
	if (!options.confirm) {
		if (!io.isTty) {
			writeErrLine(
				io,
				"Live qualification spends ChatGPT plan usage; pass --confirm to run it without a terminal.",
			);
			return processExitCodes.usage;
		}
		const rl = createInterface({ input: process.stdin, output: process.stderr });
		const answer = await rl.question(CONFIRM_PROMPT, { signal }).finally(() => rl.close());
		if (answer.trim().toLowerCase() !== "yes") return processExitCodes.failed;
	}
	const layout = resolveHostLayout(resolveHudsonHomeFromEnv(io.env));
	try {
		const { profiles } = (await ownerCall(layout, "inference.profiles.list", {})) as {
			profiles: Profile[];
		};
		const profile = choose(profiles, options.profile);
		if (!profile) {
			writeErrLine(
				io,
				options.profile !== undefined
					? `No inference profile ${options.profile} is signed in on this host.`
					: "Choose the profile to qualify with --profile ID; this host has no single signed-in default.",
			);
			return processExitCodes.usage;
		}
		const { model, observations } = (await ownerCall(
			layout,
			"inference.qualification.run",
			{
				profileId: profile.profileId,
				confirmed: true,
				...(options.model ? { model: options.model } : {}),
			},
			QUALIFICATION_TIMEOUT_MS,
		)) as { model?: string; observations: Observation[] };
		const cache =
			model !== undefined &&
			observations.some((row) => row.question === 2 && row.terminal === "completed")
				? await runCacheProbe(layout, profile.profileId, model, signal)
				: undefined;
		emitOutput(
			io,
			options.json,
			{
				profileId: profile.profileId,
				...(model !== undefined ? { model } : {}),
				observations,
				...(cache !== undefined
					? { cache: { reportDigest: cache.reportDigest, capabilities: cache.capabilities ?? [] } }
					: {}),
			},
			[
				`Qualified ${profile.profileId}${model !== undefined ? ` on ${model}` : ""}:`,
				...observations.map(line),
				...(cache?.capabilities ?? []).map((row) => `q5 ${row.capability}: ${row.setting}`),
			].join("\n"),
		);
		return observations.some((observation) => observation.terminal === "completed")
			? processExitCodes.clean
			: processExitCodes.failed;
	} catch (error) {
		writeErrLine(io, error instanceof Error ? error.message : String(error));
		return error instanceof DaemonUnavailable
			? processExitCodes.serviceUnavailable
			: processExitCodes.failed;
	}
}
