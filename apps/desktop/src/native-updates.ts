import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import {
	compareSemVer,
	RELEASE_CHANNELS,
	type ReleaseTarget,
	type SignedReleaseManifestEnvelope,
	SignedReleaseManifestEnvelopeSchema,
	type StandardReleaseChannel,
	selectArtifactForTarget,
	type TrialJournalEntry,
	TrialJournalEntrySchema,
} from "@hudson/protocol/release";
import {
	type TrustedEd25519ReleaseKey,
	verifySignedReleaseFeed,
} from "@hudson/protocol/release-signing";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
	applySignedUpdateWithRollback,
	type DesktopReleaseStorePort,
	type DesktopUpdateApplyResult,
	DesktopUpdateError,
} from "./fuses-and-packaging.ts";
import { type DesktopNativeContext, type NativeHandlers, writeFileAtomic } from "./native.ts";
import { scheduleClockTimeout } from "./whiteboard/session-gate.ts";

export interface DesktopUpdaterOptions {
	readonly origin: string;
	readonly trustedKeys: readonly TrustedEd25519ReleaseKey[];
	readonly target: ReleaseTarget;
	readonly installRoot: string;
	readonly trialCommand: (stagedRoot: string, resultFile: string) => readonly string[];
	readonly relaunch: () => void;
}

type UpdateState =
	| { readonly state: "idle" }
	| { readonly state: "checking" }
	| { readonly state: "available"; readonly version: string }
	| { readonly state: "installing"; readonly version: string }
	| { readonly state: "installed"; readonly version: string; readonly restartRequired: boolean }
	| { readonly state: "rolled_back"; readonly version: string; readonly reason: string }
	| { readonly state: "error"; readonly message: string };

const fetchBytes = async (url: string, signal?: AbortSignal) => {
	const response = await fetch(url, {
		redirect: "error",
		credentials: "omit",
		signal: signal ?? null,
	});
	if (!response.ok) throw new Error(`${new URL(url).pathname} returned HTTP ${response.status}`);
	return new Uint8Array(await response.arrayBuffer());
};

const SavedUpdateStateSchema = Schema.Struct({
	channel: Schema.Literals(RELEASE_CHANNELS),
	journal: Schema.NullOr(TrialJournalEntrySchema),
});

const defaultUpdateState = (): {
	readonly channel: StandardReleaseChannel;
	readonly journal: TrialJournalEntry | null;
} => ({ channel: "stable", journal: null });

const loadSavedUpdateState = (statePath: string) => {
	if (!existsSync(statePath)) return defaultUpdateState();
	try {
		const decoded = Schema.decodeUnknownOption(SavedUpdateStateSchema)(
			JSON.parse(readFileSync(statePath, "utf8")) as unknown,
		);
		return decoded._tag === "Some" ? decoded.value : defaultUpdateState();
	} catch {
		return defaultUpdateState();
	}
};

const runToExit = (command: readonly string[], timeoutMs: number) =>
	new Promise<number>((resolve) => {
		const [file, ...args] = command;
		const child = spawn(file ?? "", args, { stdio: "ignore" });
		let settled = false;
		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			timer.cancel();
			resolve(code);
		};
		const timer = scheduleClockTimeout(timeoutMs, () => {
			child.kill("SIGKILL");
			finish(1);
		});
		child.once("error", () => finish(1));
		child.once("close", (code) => finish(code ?? 1));
	});

export function makeUpdateHandlers(
	ctx: DesktopNativeContext,
	options: DesktopUpdaterOptions,
): NativeHandlers & {
	readonly check: () => Effect.Effect<Record<string, unknown>, PlatformError>;
} {
	const dir = join(ctx.userData, "updates");
	mkdirSync(dir, { recursive: true });
	const statePath = join(dir, "state.json");
	const saved = loadSavedUpdateState(statePath);
	let channel = saved.channel;
	let journal = saved.journal;
	let revision = 0;
	let state: UpdateState = { state: "idle" };
	let offered: { readonly envelope: SignedReleaseManifestEnvelope } | undefined;
	const persist = () =>
		writeFileAtomic(statePath, new TextEncoder().encode(JSON.stringify({ channel, journal })));
	const view = () => ({ ...state, channel, revision, currentVersion: ctx.version });
	const publish = (next: UpdateState) => {
		state = next;
		revision += 1;
		return ctx.emit("hudson:updates:changed", view());
	};
	const failure = (message: string) =>
		makePlatformError("unavailable", message, { channel: "hudson:updates:check" });

	const check = () =>
		Effect.gen(function* () {
			yield* publish({ state: "checking" });
			const feedChannel = `desktop-${channel}`;
			const found = yield* Effect.tryPromise({
				try: async () => {
					const feedUrl = new URL(`/channels/${feedChannel}/feed.json`, options.origin).href;
					const [feedBytes, signature] = await Promise.all([
						fetchBytes(feedUrl),
						fetchBytes(`${feedUrl}.sig`),
					]);
					const feed = await Effect.runPromise(
						verifySignedReleaseFeed({
							feed: JSON.parse(new TextDecoder().decode(feedBytes)) as unknown,
							signature,
							trustedPublicKeys: options.trustedKeys,
							expectedChannel: feedChannel,
						}),
					);
					const manifestUrl = new URL(feed.current);
					if (manifestUrl.origin !== new URL(options.origin).origin)
						throw new Error("The update feed points outside the update service.");
					const envelope = Schema.decodeUnknownSync(SignedReleaseManifestEnvelopeSchema)(
						JSON.parse(new TextDecoder().decode(await fetchBytes(manifestUrl.href))),
					);
					return compareSemVer(envelope.manifest.version, ctx.version) > 0 &&
						selectArtifactForTarget(envelope.manifest, options.target) !== undefined
						? envelope
						: undefined;
				},
				catch: (error) => failure(error instanceof Error ? error.message : String(error)),
			}).pipe(Effect.tapError((error) => publish({ state: "error", message: error.message })));
			offered = found === undefined ? undefined : { envelope: found };
			yield* publish(
				found === undefined
					? { state: "idle" }
					: { state: "available", version: found.manifest.version },
			);
			return view();
		});

	const staging = join(dirname(options.installRoot), `.${basename(options.installRoot)}.staged`);
	const previousRoot = `${options.installRoot}.previous`;
	const store: DesktopReleaseStorePort = {
		getActiveRelease: () =>
			Effect.succeed({
				version: ctx.version,
				sha256: "",
				bytes: new Uint8Array(),
				installedAtMs: 0,
			}),
		stageCandidate: (version, bytes) =>
			Effect.tryPromise({
				try: async () => {
					const archive = join(dir, `${version}.tar.gz`);
					writeFileAtomic(archive, bytes);
					rmSync(staging, { recursive: true, force: true });
					mkdirSync(staging, { recursive: true });
					if ((await runToExit(["tar", "-xzf", archive, "-C", staging], 120_000)) !== 0)
						throw new Error("The update archive could not be unpacked.");
				},
				catch: (error) => new DesktopUpdateError({ code: "stage_failed", message: String(error) }),
			}),
		activateCandidate: (version, sha256, nowMs) =>
			Effect.try({
				try: () => {
					if (!existsSync(staging)) throw new Error("The staged update directory is missing.");
					rmSync(previousRoot, { recursive: true, force: true });
					renameSync(options.installRoot, previousRoot);
					try {
						renameSync(staging, options.installRoot);
					} catch (swapError) {
						try {
							if (!existsSync(options.installRoot) && existsSync(previousRoot)) {
								renameSync(previousRoot, options.installRoot);
							}
						} catch {}
						throw swapError;
					}
					return { version, sha256, bytes: new Uint8Array(), installedAtMs: nowMs };
				},
				catch: (error) => new DesktopUpdateError({ code: "stage_failed", message: String(error) }),
			}),
		rollbackCandidate: (_failed, previous) =>
			Effect.sync(() => {
				try {
					rmSync(staging, { recursive: true, force: true });
				} catch {}
				return previous;
			}),
		saveJournal: (entry) =>
			Effect.sync(() => {
				journal = entry;
				persist();
			}),
		getJournal: () => Effect.sync(() => journal),
	};
	const trial = (version: string) =>
		Effect.tryPromise({
			try: async () => {
				const scratch = mkdtempSync(join(dir, "trial-"));
				const resultFile = join(scratch, "result.json");
				try {
					const code = await runToExit(options.trialCommand(staging, resultFile), 60_000);
					if (code !== 0 || !existsSync(resultFile)) return false;
					return (
						(JSON.parse(readFileSync(resultFile, "utf8")) as { readonly version?: string })
							.version === version
					);
				} finally {
					rmSync(scratch, { recursive: true, force: true });
				}
			},
			catch: (error) =>
				new DesktopUpdateError({ code: "health_check_failed", message: String(error) }),
		});

	const install = (payload: unknown) =>
		Effect.gen(function* () {
			if (offered === undefined) yield* check();
			const candidate = offered;
			if (candidate === undefined) return view();
			const { manifest, signature } = candidate.envelope;
			const artifact = selectArtifactForTarget(manifest, options.target);
			yield* publish({ state: "installing", version: manifest.version });
			const bytes = yield* Effect.tryPromise({
				try: () => fetchBytes(artifact?.url ?? ""),
				catch: (error) => failure(error instanceof Error ? error.message : String(error)),
			}).pipe(Effect.tapError((error) => publish({ state: "error", message: error.message })));
			const result: DesktopUpdateApplyResult = yield* applySignedUpdateWithRollback({
				store,
				manifest,
				signature,
				trustedPublicKeys: options.trustedKeys,
				expectedChannel: channel,
				target: options.target,
				bundleBytes: bytes,
				healthCheck: (verified) => trial(verified.manifest.version),
			});
			offered = undefined;
			const restart = (payload as { readonly restart?: boolean } | undefined)?.restart !== false;
			yield* publish(
				result.outcome === "applied"
					? { state: "installed", version: result.activeVersion, restartRequired: !restart }
					: {
							state: "rolled_back",
							version: result.candidateVersion,
							reason: result.reason ?? "trial failed",
						},
			);
			if (result.outcome === "applied" && restart) options.relaunch();
			return { ...view(), outcome: result.outcome, activeVersion: result.activeVersion };
		});

	return {
		check,
		"hudson:updates:state": () => Effect.succeed(view()),
		"hudson:updates:check": () => check(),
		"hudson:updates:install": (payload) => install(payload),
		"hudson:updates:channel": (payload) =>
			Effect.gen(function* () {
				channel = payload as StandardReleaseChannel;
				offered = undefined;
				persist();
				yield* publish({ state: "idle" });
				return view();
			}),
	};
}
