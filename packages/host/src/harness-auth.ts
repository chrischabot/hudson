import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	defaultModelsForHarness,
	EXTERNAL_HARNESS_DESCRIPTORS,
	type ExternalHarnessKind,
} from "@hudson/protocol/harness-models";
import { InferenceProfileId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { generateDaemonUlid } from "./call-support.ts";
import {
	type DiscoveredHarness,
	discoverExternalHarnesses,
	type ExternalHarnessDiscoveryOptions,
} from "./environments.ts";
import { HostCallError } from "./errors.ts";
import type { HostInference } from "./inference.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "./store.ts";

const PROBE_TIMEOUT_MS = 5_000;
const AUTH_URL_TIMEOUT_MS = 15_000;
const AUTH_COMPLETE_TIMEOUT_MS = 15_000;
const AUTH_TTL_MS = 10 * 60 * 1000;
const OUTPUT_TAIL_BYTES = 32 * 1024;
const MIN_ANTIGRAVITY_VERSION = [1, 5, 1] as const;

type Env = Readonly<Record<string, string | undefined>>;

export interface ProbedHarness extends DiscoveredHarness {
	readonly version: string | null;
	readonly authStatus: "authenticated" | "unauthenticated" | "overage_blocked" | "unavailable";
	readonly accountLabel?: string;
	readonly versionOk: boolean;
}

const runProbe = (path: string, args: readonly string[], env: Env, profile: Env) =>
	Effect.tryPromise(async () => {
		const child = Bun.spawn([path, ...args], {
			env: { ...probeEnv(env), ...profile },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: PROBE_TIMEOUT_MS,
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { code, stdout, stderr };
	}).pipe(Effect.orElseSucceed(() => ({ code: -1, stdout: "", stderr: "" })));

const probeEnv = (env: Env): Record<string, string> => {
	const out: Record<string, string> = { LANG: "C" };
	for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR"])
		if (env[key]) out[key] = env[key] as string;
	return out;
};

const PROFILE_VARIABLE = {
	claude: "CLAUDE_CONFIG_DIR",
	codex: "CODEX_HOME",
	antigravity: "GEMINI_HOME",
} as const satisfies Readonly<Record<ExternalHarnessKind, string>>;

export const profileEnv = (harness: ExternalHarnessKind, directory: string | null): Env =>
	directory === null ? {} : { [PROFILE_VARIABLE[harness]]: directory };

const parseVersion = (text: string): string | null =>
	/\b(\d+)\.(\d+)\.(\d+)\b/u.exec(text)?.[0] ?? null;

const versionAtLeast = (version: string, min: readonly number[]) => {
	const parts = version.split(".").map(Number);
	for (let i = 0; i < min.length; i++) {
		const a = parts[i] ?? 0;
		const b = min[i] ?? 0;
		if (a !== b) return a > b;
	}
	return true;
};

export const probeProfile = (
	entry: DiscoveredHarness,
	env: Env,
	codexBroker: boolean,
	profile: Env = {},
) =>
	Effect.gen(function* () {
		const base: ProbedHarness = {
			...entry,
			version: null,
			versionOk: entry.installed,
			authStatus: entry.eligible
				? "authenticated"
				: entry.authMode === "unauthenticated"
					? "unauthenticated"
					: "unavailable",
		};
		if (!entry.installed || !entry.executablePath || entry.authMode !== "auth_unverified")
			return base;
		const path = entry.executablePath;
		const versionRun = yield* runProbe(path, ["--version"], env, profile);
		const version = parseVersion(`${versionRun.stdout}\n${versionRun.stderr}`);
		const versionOk =
			version !== null &&
			(entry.harness !== "antigravity" || versionAtLeast(version, MIN_ANTIGRAVITY_VERSION));
		const refuse = (
			authStatus: ProbedHarness["authStatus"],
			reason: string,
			authMode: DiscoveredHarness["authMode"] = "unauthenticated",
		): ProbedHarness => ({
			...entry,
			version,
			versionOk,
			authStatus,
			eligible: false,
			authMode,
			reason,
		});
		const admit = (accountLabel?: string): ProbedHarness => {
			const { reason: _reason, ...rest } = entry;
			return {
				...rest,
				version,
				versionOk,
				authStatus: "authenticated",
				eligible: true,
				authMode: "consumer_subscription",
				...(accountLabel ? { accountLabel } : {}),
			};
		};
		if (!versionOk)
			return refuse(
				"unavailable",
				`${entry.harness} ${version ?? "unknown"} is not a supported version`,
				"auth_unverified",
			);
		if (entry.harness === "codex") {
			if (codexBroker) return admit();
			const status = yield* runProbe(path, ["login", "status"], env, profile);
			const text = `${status.stdout}\n${status.stderr}`.toLowerCase();
			return status.code === 0 && text.includes("logged in") && text.includes("chatgpt")
				? admit()
				: refuse("unauthenticated", "Sign in to Codex with a ChatGPT subscription");
		}
		if (entry.harness === "claude") {
			const status = yield* runProbe(path, ["auth", "status", "--json"], env, profile);
			const parsed = yield* Effect.try(
				() => JSON.parse(status.stdout) as Record<string, unknown>,
			).pipe(Effect.orElseSucceed((): Record<string, unknown> => ({})));
			// invariant(AD-46): positive subscription allowlist; fail closed on Extra Usage overage.
			if (parsed.isUsingOverage === true || parsed.overageInUse === true)
				return refuse("overage_blocked", "Claude Extra Usage overage is active and blocked");
			return parsed.loggedIn === true && parsed.authMethod === "claude.ai"
				? admit(typeof parsed.email === "string" && parsed.email ? parsed.email : undefined)
				: refuse("unauthenticated", "Run `claude auth login` in your terminal to sign in");
		}
		// invariant(AD-46): agy exposes only Google account sign-in once API key variables are excluded; the ACP session verifies the account at turn start.
		return admit();
	});

export const probeHarnesses = (
	options: ExternalHarnessDiscoveryOptions | undefined,
	codexBroker: boolean,
): Effect.Effect<readonly ProbedHarness[]> => {
	const env = options?.env ?? process.env;
	const discovered = discoverExternalHarnesses(options);
	return Effect.forEach(discovered, (entry) => probeProfile(entry, env, codexBroker), {
		concurrency: "unbounded",
	});
};

export const hasCodexBroker = ({
	inference,
	store,
}: {
	readonly inference: Pick<HostInference, "hasSubscription">;
	readonly store: HostStoreWorkerService;
}): Effect.Effect<boolean> =>
	Effect.gen(function* () {
		const rows = yield* store
			.read((tx) =>
				tx.all<{ key: string }>(
					"SELECT key FROM kv WHERE key >= ? AND key < ?",
					...kvPrefixBounds("inference_profile:"),
				),
			)
			.pipe(Effect.orElseSucceed(() => [] as { key: string }[]));
		for (const row of rows) {
			const id = row.key.slice("inference_profile:".length);
			if (Schema.is(InferenceProfileId)(id) && (yield* inference.hasSubscription(id))) return true;
		}
		return false;
	});

export const admittedHarnesses = (
	options: ExternalHarnessDiscoveryOptions | undefined,
	codexBroker: boolean,
): Effect.Effect<readonly DiscoveredHarness[]> =>
	options?.probeSubscriptionAuth
		? Effect.sync(() => discoverExternalHarnesses(options))
		: probeHarnesses(options, codexBroker);

export const harnessAvailability = (probe: ProbedHarness, nowMs: number) => {
	const descriptor = EXTERNAL_HARNESS_DESCRIPTORS[probe.harness];
	const status = !probe.installed
		? "not_installed"
		: probe.authMode === "forbidden_api_key"
			? "disabled"
			: !probe.versionOk
				? "incompatible_version"
				: probe.eligible
					? "ready"
					: "auth_required";
	const models = defaultModelsForHarness(probe.harness);
	return {
		harness: probe.harness,
		status,
		installed: probe.installed,
		enabled: probe.authMode !== "forbidden_api_key",
		version: probe.version,
		binarySource: probe.executablePath ? "path" : "missing",
		autonomy: descriptor.autonomy,
		authMode: descriptor.defaultAuthMode,
		requiresInferenceProfile: descriptor.requiresInferenceProfile,
		auth: {
			status: probe.authStatus,
			canAuthenticate: probe.harness !== "claude" && probe.installed,
			...(probe.accountLabel ? { accountLabel: probe.accountLabel } : {}),
			supportedMethods:
				probe.harness === "antigravity"
					? ["stdin_code"]
					: probe.harness === "codex"
						? ["device_code"]
						: [],
			...(probe.harness === "claude" ? { terminalHint: "claude auth login" } : {}),
			...(probe.reason ? { detail: probe.reason } : {}),
		},
		models: models.map((model) => ({
			slug: model.slug,
			displayName: model.displayName,
			...(model.description !== undefined ? { description: model.description } : {}),
			efforts: [...model.thinkingLevels],
			defaultEffort: model.defaultThinkingLevel,
			agentEligible: model.agentEligible,
			contextWindow: model.contextWindow,
		})),
		defaultModel: descriptor.defaultModelSlug,
		sandboxSupport: descriptor.sandboxSupport,
		probedAt: nowMs,
		...(probe.reason && status !== "ready" ? { error: probe.reason } : {}),
	};
};

interface AuthFlow {
	readonly attemptId: string;
	readonly harness: ExternalHarnessKind;
	readonly method: "stdin_code" | "device_code";
	readonly child: Bun.Subprocess<"pipe", "pipe", "pipe">;
	readonly expiresAt: number;
	readonly tmpDir: string | undefined;
	expiry?: Fiber.Fiber<void>;
	authorizeUrl?: string;
	userCode?: string;
	exitCode?: number;
}

const authError = (code: HostCallError["code"], message: string) =>
	new HostCallError({ code, message });

const harnessProfileDir = (home: string, harness: ExternalHarnessKind, profileId: string) =>
	join(home, "harness-profiles", harness, profileId);

export const makeHarnessAuth = (input: {
	readonly home: string;
	readonly options: ExternalHarnessDiscoveryOptions | undefined;
}) => {
	const flows = new Map<string, AuthFlow>();
	const env = input.options?.env ?? process.env;

	const dispose = (attemptId: string) => {
		const flow = flows.get(attemptId);
		if (!flow) return;
		flows.delete(attemptId);
		flow.expiry?.interruptUnsafe();
		if (flow.exitCode === undefined) flow.child.kill("SIGTERM");
		if (flow.tmpDir) rmSync(flow.tmpDir, { recursive: true, force: true });
	};

	const watchOutput = (flow: AuthFlow, onProgress: () => void) => {
		let tail = "";
		const read = async (stream: ReadableStream<Uint8Array>) => {
			const decoder = new TextDecoder();
			const reader = stream.getReader();
			for (;;) {
				const { value, done } = await reader.read();
				if (done) return;
				tail = (tail + decoder.decode(value, { stream: true })).slice(-OUTPUT_TAIL_BYTES);
				const url = /(https:\/\/[^\s"'<>]+)/u.exec(tail)?.[1];
				const code = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/u.exec(tail)?.[1];
				if (url && !flow.authorizeUrl) flow.authorizeUrl = url;
				if (code && !flow.userCode) flow.userCode = code;
				onProgress();
			}
		};
		void read(flow.child.stdout).catch(() => undefined);
		void read(flow.child.stderr).catch(() => undefined);
	};

	const start = (params: {
		readonly harness: ExternalHarnessKind;
		readonly profileId?: string;
		readonly directory?: string | null;
		readonly nowMs: number;
		readonly codexBroker: boolean;
	}) =>
		Effect.gen(function* () {
			const attemptId = `att_${generateDaemonUlid(params.nowMs)}`;
			if (params.harness === "claude")
				return yield* authError(
					"unsupported",
					"Claude Code signs in from a terminal: run `claude auth login`.",
				);
			if (params.harness === "codex" && params.codexBroker)
				return {
					attemptId,
					method: "unknown",
					detail: "Codex uses Hudson's signed-in ChatGPT session automatically.",
				};
			const entry = discoverExternalHarnesses(input.options).find(
				(item) => item.harness === params.harness,
			);
			if (!entry?.executablePath)
				return yield* authError("unavailable", `${params.harness} is not installed on this host`);
			if (entry.authMode === "forbidden_api_key")
				return yield* authError("not_authorised", entry.reason ?? "API key billing is forbidden");
			const executable = entry.executablePath;
			const profileDir =
				params.directory ??
				(params.profileId
					? harnessProfileDir(input.home, params.harness, params.profileId)
					: undefined);
			const tmpDir =
				params.harness === "antigravity" ? join(input.home, "tmp", "agy", attemptId) : undefined;
			const method = params.harness === "antigravity" ? "stdin_code" : "device_code";
			const flow = yield* Effect.try({
				try: (): AuthFlow => {
					for (const dir of [profileDir, tmpDir])
						if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
					const child = Bun.spawn(
						[
							executable,
							...(params.harness === "antigravity"
								? [
										"acp",
										"--login",
										...(profileDir
											? ["--gemini-dir", profileDir, "--app-data-dir", "antigravity-acp"]
											: []),
									]
								: ["login", "--device-auth"]),
						],
						{
							stdin: "pipe",
							stdout: "pipe",
							stderr: "pipe",
							env: {
								...probeEnv(env),
								...(params.harness === "antigravity"
									? { SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22" }
									: {}),
								...(tmpDir ? { TMPDIR: tmpDir } : {}),
								...profileEnv(params.harness, profileDir ?? null),
							},
						},
					);
					return {
						attemptId,
						harness: params.harness,
						method,
						child,
						expiresAt: params.nowMs + AUTH_TTL_MS,
						tmpDir,
					};
				},
				catch: (error) =>
					authError("unavailable", `Could not start ${params.harness} sign-in: ${String(error)}`),
			});
			flows.set(attemptId, flow);
			flow.expiry = yield* Effect.sleep(AUTH_TTL_MS).pipe(
				Effect.andThen(Effect.sync(() => dispose(attemptId))),
				Effect.forkDetach,
			);
			yield* Effect.callback<void>((resume) => {
				const ready = () => {
					if (
						flow.exitCode !== undefined ||
						(flow.authorizeUrl && (method === "stdin_code" || flow.userCode))
					)
						done();
				};
				let settled = false;
				const done = () => {
					if (settled) return;
					settled = true;
					resume(Effect.void);
				};
				watchOutput(flow, ready);
				void flow.child.exited.then((code) => {
					flow.exitCode = code;
					done();
				});
				return Effect.sync(() => {
					settled = true;
				});
			}).pipe(Effect.timeoutOption(AUTH_URL_TIMEOUT_MS));
			return {
				attemptId,
				method,
				expiresAt: flow.expiresAt,
				...(flow.authorizeUrl
					? method === "device_code"
						? { verificationUri: flow.authorizeUrl }
						: { authorizeUrl: flow.authorizeUrl }
					: {}),
				...(flow.userCode ? { userCode: flow.userCode } : {}),
				...(flow.exitCode !== undefined && !flow.authorizeUrl
					? { detail: `Sign-in exited with status ${flow.exitCode}.` }
					: {}),
			};
		});

	const complete = (attemptId: string, code: string | undefined, nowMs: number) =>
		Effect.gen(function* () {
			const flow = flows.get(attemptId);
			if (!flow) return { status: "failed", detail: "Sign-in attempt not found or expired." };
			if (code && flow.exitCode === undefined) {
				flow.child.stdin.write(`${code.trim()}\n`);
				flow.child.stdin.end();
			}
			const exitCode = yield* Effect.promise(() => flow.child.exited).pipe(
				Effect.timeoutOption(AUTH_COMPLETE_TIMEOUT_MS),
				Effect.map(Option.getOrElse(() => -1)),
			);
			if (exitCode === -1 && flow.method === "device_code" && nowMs < flow.expiresAt)
				return { status: "pending", detail: "Waiting for browser sign-in to complete." };
			dispose(attemptId);
			if (exitCode === 0) return { status: "completed" };
			return {
				status: "failed",
				detail:
					exitCode === -1
						? "Sign-in timed out waiting for confirmation."
						: `Sign-in failed with exit status ${exitCode}.`,
			};
		});

	const cancel = (attemptId: string) =>
		Effect.sync(() => {
			const known = flows.has(attemptId);
			dispose(attemptId);
			return { cancelled: known };
		});

	return { start, complete, cancel };
};
