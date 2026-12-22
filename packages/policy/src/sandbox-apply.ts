import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { buildKeeperSpawnSpec } from "./sandbox-keeper.ts";
import {
	buildOomWatchWrapper,
	buildSystemdScopeArgv,
	buildTransientScopeUnit,
	buildTransientSubSliceUnit,
} from "./sandbox-linux.ts";
import type { CompiledProfile, DirectNetworkConfig } from "./types.ts";

export {
	buildKeeperSpawnSpec,
	configureLinuxKeeperProcess,
	isPidToolSessionSync,
	isToolSessionEnviron,
	readKeeperChildArgv,
	runSandboxKeeperCli,
	SANDBOX_KEEPER_ROLE_FLAG,
} from "./sandbox-keeper.ts";
export {
	applyLinuxExternalPreExecConfinement,
	assertProcHidepidZeroSync,
	buildOomWatchWrapper,
	buildSeccompPrlimit64Filter,
	buildSystemdScopeArgv,
	buildTransientScopeUnit,
	buildTransientSubSliceUnit,
	inspectOomKilled,
	LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET,
	LANDLOCK_SCOPE_SIGNAL,
	PARENT_TOOL_SLICE,
	parseMountinfoHidepid,
	renderToolScopesDropIn,
} from "./sandbox-linux.ts";
export {
	classifySignalOrigin,
	evaluateControlPeer,
	type SignalOriginKind,
	type SignalOriginVerdict,
	type SignalProcessNode,
} from "./signal-auth.ts";

export class SandboxApplyError extends Schema.TaggedError<SandboxApplyError>()(
	"SandboxApplyError",
	{ message: Schema.String },
) {}

export interface SandboxRuntimeSessionService {
	readonly wrapCommand: (
		profile: CompiledProfile,
		command: string,
		cwd: string,
		platform?: NodeJS.Platform,
	) => Effect.Effect<readonly [string, ...string[]], SandboxApplyError>;
}

export class SandboxRuntimeSession extends Context.Service<
	SandboxRuntimeSession,
	SandboxRuntimeSessionService
>()("@hudson/policy/SandboxRuntimeSession") {}

function isDirectProfile(profile: CompiledProfile): profile is {
	readonly filesystem: CompiledProfile["filesystem"];
	readonly network: DirectNetworkConfig;
} {
	return "mode" in profile.network && profile.network.mode === "open";
}

function resolveCanonicalPath(rawPath: string): string {
	try {
		return realpathSync(rawPath);
	} catch {
		const absolute = resolve(rawPath);
		const suffix: string[] = [];
		let cursor = absolute;
		for (;;) {
			try {
				const base = realpathSync(cursor);
				return suffix.length === 0 ? base : join(base, ...suffix.reverse());
			} catch {
				const parent = dirname(cursor);
				if (parent === cursor) return absolute;
				suffix.push(cursor.slice(parent.length === 1 ? 1 : parent.length + 1));
				cursor = parent;
			}
		}
	}
}

function dualPathSpellings(rawPath: string): readonly string[] {
	const canonical = resolveCanonicalPath(rawPath);
	return canonical === rawPath ? [rawPath] : [rawPath, canonical];
}

const shellWord = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

function splitPosixShellWords(script: string): string[] {
	const words: string[] = [];
	let current = "";
	let hasToken = false;
	let i = 0;
	while (i < script.length) {
		const ch = script.charAt(i);
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
			if (hasToken) {
				words.push(current);
				current = "";
				hasToken = false;
			}
			i += 1;
			continue;
		}
		hasToken = true;
		if (ch === "'") {
			i += 1;
			while (i < script.length && script.charAt(i) !== "'") {
				current += script.charAt(i);
				i += 1;
			}
			if (i < script.length) i += 1;
			continue;
		}
		if (ch === '"') {
			i += 1;
			while (i < script.length && script.charAt(i) !== '"') {
				const inner = script.charAt(i);
				if (inner === "\\" && i + 1 < script.length) {
					const next = script.charAt(i + 1);
					if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
						if (next !== "\n") current += next;
						i += 2;
						continue;
					}
				}
				current += inner;
				i += 1;
			}
			if (i < script.length) i += 1;
			continue;
		}
		if (ch === "\\" && i + 1 < script.length) {
			const next = script.charAt(i + 1);
			if (next !== "\n") current += next;
			i += 2;
			continue;
		}
		current += ch;
		i += 1;
	}
	if (hasToken) words.push(current);
	return words;
}

const directSeatbelt = (network: DirectNetworkConfig): string => {
	const rules = [
		"(allow network*)",
		'(deny network-outbound (remote unix-socket (path-regex #"^/")))',
		'(deny network-bind (local unix-socket (path-regex #"^/")))',
	];
	if (!network.allowLocalBinding) rules.push('(deny network-bind (local ip "*:*"))');
	const emitted = new Set<string>();
	for (const socketPath of network.allowUnixSockets ?? []) {
		if (!isAbsolute(socketPath)) throw new Error("Managed Unix socket path must be absolute");
		for (const spelling of dualPathSpellings(socketPath)) {
			if (emitted.has(spelling)) continue;
			emitted.add(spelling);
			const literal = JSON.stringify(spelling);
			rules.push(
				`(allow network-outbound (remote unix-socket (literal ${literal})))`,
				`(allow network-bind (local unix-socket (literal ${literal})))`,
			);
		}
	}
	return rules.join("\n");
};

function rewriteDirectSeatbeltScript(script: string, network: DirectNetworkConfig): string {
	const words = splitPosixShellWords(script);
	const execIdx = words.findIndex(
		(word) => word === "/usr/bin/sandbox-exec" || word === "sandbox-exec",
	);
	if (execIdx === -1 || words[execIdx + 1] !== "-p" || words[execIdx + 2] === undefined) {
		throw new Error("Sandbox runtime omitted its Seatbelt profile argument");
	}
	const profileText = words[execIdx + 2];
	if (profileText === undefined) {
		throw new Error("Sandbox runtime omitted its Seatbelt profile argument");
	}
	const lines = profileText.split("\n");
	const matches: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]?.trim() === "(allow network*)") matches.push(i);
	}
	if (matches.length !== 1 || matches[0] === undefined) {
		throw new Error("Sandbox runtime omitted its direct Seatbelt rule");
	}
	const updatedLines = [...lines];
	updatedLines[matches[0]] = directSeatbelt(network);
	const updatedWords = [...words];
	updatedWords[execIdx + 2] = updatedLines.join("\n");
	return updatedWords.map(shellWord).join(" ");
}

function toRuntimeConfig(profile: CompiledProfile): SandboxRuntimeConfig {
	if (!isDirectProfile(profile)) return profile;
	return {
		filesystem: profile.filesystem,
		network: {
			allowedDomains: [],
			deniedDomains: [],
			allowLocalBinding: profile.network.allowLocalBinding,
			...(profile.network.allowUnixSockets
				? { allowUnixSockets: [...profile.network.allowUnixSockets] }
				: {}),
		},
	};
}

function computeNetworkPolicyHash(profile: CompiledProfile, platform: NodeJS.Platform): string {
	const rawPayload = isDirectProfile(profile)
		? platform === "win32"
			? { platform, direct: true, profile }
			: {
					platform,
					direct: true,
					allowLocalBinding: profile.network.allowLocalBinding,
				}
		: {
				platform,
				direct: false,
				network: {
					allowedDomains: profile.network.allowedDomains,
					deniedDomains: profile.network.deniedDomains,
					allowLocalBinding: profile.network.allowLocalBinding,
					allowAllUnixSockets: profile.network.allowAllUnixSockets,
					allowUnixSockets: profile.network.allowUnixSockets,
					httpProxyPort: profile.network.httpProxyPort,
					socksProxyPort: profile.network.socksProxyPort,
				},
				...(platform === "win32"
					? { filesystem: profile.filesystem, windows: profile.windows }
					: {}),
			};
	return sha256Hex(canonicalJson(JSON.parse(JSON.stringify(rawPayload))));
}

interface ManagerSessionState {
	readonly activeHash: string | undefined;
	readonly refCount: number;
	readonly idleWaiters: readonly Deferred.Deferred<void>[];
}

const managerStateRef = SynchronizedRef.makeUnsafe<ManagerSessionState>({
	activeHash: undefined,
	refCount: 0,
	idleWaiters: [],
});

const wrapLock = SynchronizedRef.makeUnsafe<void>(undefined);

function notifyIdleWaiters(waiters: readonly Deferred.Deferred<void>[]): Effect.Effect<void> {
	return Effect.forEach(
		waiters,
		(waiter) => Deferred.succeed(waiter, undefined).pipe(Effect.ignore),
		{
			discard: true,
		},
	);
}

function removeIdleWaiter(waiter: Deferred.Deferred<void>): Effect.Effect<void> {
	return SynchronizedRef.update(managerStateRef, (state) =>
		state.idleWaiters.includes(waiter)
			? { ...state, idleWaiters: state.idleWaiters.filter((w) => w !== waiter) }
			: state,
	);
}

interface AcquireHashLeaseOptions {
	readonly cancelSignal?: Deferred.Deferred<void>;
	readonly isCancelled?: () => boolean;
	readonly onAcquired?: () => void;
}

function acquireHashLease(
	policyHash: string,
	profile: CompiledProfile,
	platform: NodeJS.Platform,
	trackRef: boolean,
	options?: AcquireHashLeaseOptions,
): Effect.Effect<void, SandboxApplyError> {
	const direct = isDirectProfile(profile);
	const needsInitialize = platform === "win32" || !direct;

	const attemptAcquire = (): Effect.Effect<
		Deferred.Deferred<void> | undefined,
		SandboxApplyError
	> =>
		Effect.gen(function* () {
			const result = yield* SynchronizedRef.modifyEffect(
				managerStateRef,
				(
					state,
				): Effect.Effect<
					readonly [Deferred.Deferred<void> | SandboxApplyError | undefined, ManagerSessionState]
				> =>
					Effect.gen(function* () {
						if (state.activeHash === policyHash) {
							return [
								undefined,
								{ ...state, refCount: trackRef ? state.refCount + 1 : state.refCount },
							] as const;
						}
						if (state.activeHash !== undefined && state.refCount > 0) {
							const waiter = yield* Deferred.make<void>();
							return [waiter, { ...state, idleWaiters: [...state.idleWaiters, waiter] }] as const;
						}
						let didReset = false;
						const initError = yield* Effect.tryPromise({
							try: async () => {
								const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
								if (state.activeHash !== undefined) {
									await SandboxManager.reset();
									didReset = true;
								}
								if (needsInitialize) {
									await SandboxManager.initialize(toRuntimeConfig(profile), undefined, false);
								}
							},
							catch: (error) =>
								new SandboxApplyError({
									message: error instanceof Error ? error.message : String(error),
								}),
						}).pipe(
							Effect.match({
								onFailure: (error) => error,
								onSuccess: () => undefined,
							}),
						);
						if (initError !== undefined) {
							if (didReset) {
								yield* notifyIdleWaiters(state.idleWaiters);
								return [
									initError,
									{
										activeHash: undefined,
										refCount: 0,
										idleWaiters: [],
									},
								] as const;
							}
							return [initError, state] as const;
						}
						return [
							undefined,
							{
								activeHash: policyHash,
								refCount: trackRef ? 1 : 0,
								idleWaiters: [],
							},
						] as const;
					}),
			);
			return result instanceof SandboxApplyError ? yield* Effect.fail(result) : result;
		});

	return Effect.uninterruptibleMask((restore) =>
		Effect.gen(function* () {
			for (;;) {
				if (options?.isCancelled?.()) {
					return yield* Effect.fail(
						new SandboxApplyError({ message: "Sandbox runtime session is closed" }),
					);
				}
				const waiter = yield* attemptAcquire();
				if (waiter === undefined) {
					if (options?.isCancelled?.()) {
						if (trackRef) {
							yield* releaseHashLease(policyHash);
						}
						return yield* Effect.fail(
							new SandboxApplyError({ message: "Sandbox runtime session is closed" }),
						);
					}
					options?.onAcquired?.();
					return;
				}
				if (options?.isCancelled?.()) {
					yield* removeIdleWaiter(waiter);
					return yield* Effect.fail(
						new SandboxApplyError({ message: "Sandbox runtime session is closed" }),
					);
				}
				const awaitWaiter = options?.cancelSignal
					? Effect.raceFirst(Deferred.await(waiter), Deferred.await(options.cancelSignal))
					: Deferred.await(waiter);
				yield* restore(awaitWaiter).pipe(Effect.ensuring(removeIdleWaiter(waiter)));
			}
		}),
	);
}

function releaseHashLease(policyHash: string): Effect.Effect<void> {
	return SynchronizedRef.updateEffect(managerStateRef, (state) =>
		Effect.gen(function* () {
			if (state.activeHash !== policyHash || state.refCount <= 0) return state;
			const nextCount = state.refCount - 1;
			if (nextCount > 0) {
				return { ...state, refCount: nextCount };
			}
			yield* Effect.tryPromise({
				try: async () => {
					const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
					await SandboxManager.reset();
				},
				catch: () => undefined,
			}).pipe(Effect.ignore);
			yield* notifyIdleWaiters(state.idleWaiters);
			return {
				activeHash: undefined,
				refCount: 0,
				idleWaiters: [],
			};
		}),
	);
}

function wrapWithInitializedRuntime(
	profile: CompiledProfile,
	command: string,
	cwd: string,
	platform: NodeJS.Platform,
): Effect.Effect<readonly [string, ...string[]], SandboxApplyError> {
	return Effect.tryPromise({
		try: async (signal) => {
			const { filesystem } = profile;
			const directProfile = isDirectProfile(profile) ? profile : undefined;
			const direct = directProfile !== undefined;
			const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
			if (platform === "linux") {
				if (directProfile && !directProfile.network.allowLocalBinding) {
					throw new Error("This direct Linux network profile requires unsupported socket rules");
				}
				const { warnings } = await SandboxManager.checkDependenciesAsync();
				if (warnings.some((warning) => warning.includes("unix socket access not restricted"))) {
					throw new Error("The Linux sandbox Unix socket filter is unavailable");
				}
			}
			if (platform === "win32") {
				const wrapped = await SandboxManager.wrapWithSandboxArgv(
					command,
					undefined,
					{ filesystem },
					signal,
					cwd,
				);
				const [first, ...rest] = wrapped.argv;
				if (first === undefined) {
					throw new Error("Sandbox runtime returned an invalid command");
				}
				return [first, ...rest] as const;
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
			if (platform !== "darwin" || directProfile === undefined) {
				return ["/bin/sh", "-c", script] as const;
			}
			return ["/bin/sh", "-c", rewriteDirectSeatbeltScript(script, directProfile.network)] as const;
		},
		catch: (error) =>
			new SandboxApplyError({
				message: error instanceof Error ? error.message : String(error),
			}),
	});
}

function validateSandboxInputs(profile: CompiledProfile, platform: NodeJS.Platform): void {
	if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
		throw new Error("Managed commands are unavailable on this platform");
	}
	if (profile.filesystem.disabled) {
		throw new Error("Managed filesystem is unavailable");
	}
}

export const makeSandboxRuntimeSession: Effect.Effect<
	SandboxRuntimeSessionService,
	never,
	Scope.Scope
> = Effect.gen(function* () {
	const heldHashes = new Set<string>();
	const sessionRef = SynchronizedRef.makeUnsafe<void>(undefined);
	const closedDeferred = yield* Deferred.make<void>();
	let closed = false;

	yield* Effect.addFinalizer(() =>
		Effect.gen(function* () {
			closed = true;
			yield* Deferred.succeed(closedDeferred, undefined).pipe(Effect.ignore);
			const hashes = [...heldHashes];
			heldHashes.clear();
			yield* Effect.forEach(hashes, (hash) => releaseHashLease(hash), { discard: true });
		}),
	);

	return {
		wrapCommand: (profile, command, cwd, platform = process.platform) =>
			SynchronizedRef.modifyEffect(sessionRef, () =>
				Effect.gen(function* () {
					if (closed) {
						return yield* Effect.fail(
							new SandboxApplyError({ message: "Sandbox runtime session is closed" }),
						);
					}
					const hash = yield* Effect.try({
						try: () => {
							validateSandboxInputs(profile, platform);
							return computeNetworkPolicyHash(profile, platform);
						},
						catch: (error) =>
							new SandboxApplyError({
								message: error instanceof Error ? error.message : String(error),
							}),
					});
					if (!heldHashes.has(hash)) {
						for (const prevHash of [...heldHashes]) {
							yield* Effect.uninterruptible(
								Effect.gen(function* () {
									if (heldHashes.delete(prevHash)) {
										yield* releaseHashLease(prevHash);
									}
								}),
							);
						}
						let acquired = false;
						yield* acquireHashLease(hash, profile, platform, true, {
							cancelSignal: closedDeferred,
							isCancelled: () => closed,
							onAcquired: () => {
								heldHashes.add(hash);
								acquired = true;
							},
						}).pipe(
							Effect.onInterrupt(() =>
								acquired && heldHashes.delete(hash) ? releaseHashLease(hash) : Effect.void,
							),
						);
					}
					if (closed) {
						return yield* Effect.fail(
							new SandboxApplyError({ message: "Sandbox runtime session is closed" }),
						);
					}
					const argv = yield* Effect.raceFirst(
						wrapWithInitializedRuntime(profile, command, cwd, platform),
						Deferred.await(closedDeferred).pipe(
							Effect.flatMap(() =>
								Effect.fail(
									new SandboxApplyError({ message: "Sandbox runtime session is closed" }),
								),
							),
						),
					);
					return [argv, undefined] as const;
				}),
			),
	};
});

export const SandboxRuntimeSessionLayer: Layer.Layer<SandboxRuntimeSession> = Layer.effect(
	SandboxRuntimeSession,
	makeSandboxRuntimeSession,
);

export const sandboxCommandArgv = (
	profile: CompiledProfile,
	command: string,
	cwd: string,
	platform: NodeJS.Platform = process.platform,
): Effect.Effect<readonly [string, ...string[]], SandboxApplyError> =>
	Effect.gen(function* () {
		const session = yield* Effect.serviceOption(SandboxRuntimeSession);
		if (Option.isSome(session)) {
			return yield* session.value.wrapCommand(profile, command, cwd, platform);
		}
		return yield* SynchronizedRef.modifyEffect(wrapLock, () =>
			Effect.gen(function* () {
				const hash = yield* Effect.try({
					try: () => {
						validateSandboxInputs(profile, platform);
						return computeNetworkPolicyHash(profile, platform);
					},
					catch: (error) =>
						new SandboxApplyError({
							message: error instanceof Error ? error.message : String(error),
						}),
				});
				yield* acquireHashLease(hash, profile, platform, false);
				const argv = yield* wrapWithInitializedRuntime(profile, command, cwd, platform);
				return [argv, undefined] as const;
			}),
		);
	});

const SYSTEM_SYMLINK_CANDIDATES = [
	"/tmp",
	"/var",
	"/etc",
	"/bin",
	"/sbin",
	"/lib",
	"/lib64",
	"/usr",
	"/dev/root",
] as const;

function expandDeviceVariants(device: string, out: Set<string>): void {
	out.add(device);
	try {
		out.add(realpathSync(device));
	} catch {}
	const darwinPart = /^\/dev\/(r?disk\d+)s\d+(?:s\d+)?$/u.exec(device);
	if (darwinPart?.[1]) {
		out.add(`/dev/${darwinPart[1]}`);
		out.add(`/dev/${darwinPart[1].startsWith("r") ? darwinPart[1].slice(1) : `r${darwinPart[1]}`}`);
	}
	const nvmePart = /^(\/dev\/nvme\d+n\d+)p\d+$/u.exec(device);
	if (nvmePart?.[1]) out.add(nvmePart[1]);
	const sdPart = /^(\/dev\/(?:sd|vd|hd|xvd)[a-z]+)\d+$/u.exec(device);
	if (sdPart?.[1]) out.add(sdPart[1]);
}

export function probeOsMountsAndDevices(): {
	readonly mounts: readonly string[];
	readonly devices: readonly string[];
} {
	const mounts = new Set<string>(["/"]);
	const devices = new Set<string>();
	if (process.platform === "linux") {
		try {
			for (const line of readFileSync("/proc/mounts", "utf8").split("\n")) {
				const parts = line.split(" ");
				if (parts[0]?.startsWith("/dev/")) expandDeviceVariants(parts[0], devices);
				if (parts[1]?.startsWith("/")) mounts.add(parts[1]);
			}
		} catch {}
		if (devices.size === 0) {
			for (const d of ["/dev/sda", "/dev/vda", "/dev/nvme0n1"]) devices.add(d);
		}
	} else if (process.platform === "darwin") {
		mounts.add("/System/Volumes/Data");
		try {
			const out = execFileSync("/sbin/mount", [], { encoding: "utf8", timeout: 1000 });
			for (const line of out.split("\n")) {
				const match = /^(\/dev\/\S+)\s+on\s+(\S+)\s+\(/u.exec(line.trim());
				if (match?.[1] && match[2]) {
					expandDeviceVariants(match[1], devices);
					mounts.add(match[2]);
				}
			}
		} catch {}
		if (devices.size === 0) {
			for (const d of ["/dev/disk0", "/dev/rdisk0", "/dev/disk1", "/dev/disk3"]) devices.add(d);
		}
	} else {
		devices.add("\\\\.\\PhysicalDrive0");
	}
	return { mounts: [...mounts], devices: [...devices] };
}

export function probeCommandRealPaths(
	roots: readonly string[],
	workspace: string,
	home: string,
	command: string,
): { readonly realPaths: ReadonlyMap<string, string>; readonly directories: ReadonlySet<string> } {
	const realPaths = new Map<string, string>();
	const directories = new Set<string>();
	const recordPath = (candidate: string): void => {
		const abs = candidate.startsWith("~/")
			? join(home, candidate.slice(2))
			: candidate.startsWith("/")
				? resolve(candidate)
				: resolve(workspace, candidate);
		try {
			const real = realpathSync(abs);
			if (real !== abs) realPaths.set(abs, real);
			if (statSync(real).isDirectory()) directories.add(real);
		} catch {}
	};
	for (const p of [...SYSTEM_SYMLINK_CANDIDATES, ...roots]) {
		recordPath(p);
		try {
			for (const entry of readdirSync(p, { withFileTypes: true })) {
				if (entry.isSymbolicLink() || entry.isDirectory()) recordPath(join(p, entry.name));
			}
		} catch {}
	}
	for (const token of command.split(/[\s"'`=;<>|&()]+/u)) {
		if (!token || token.startsWith("-")) continue;
		if (token.startsWith("/") || token.startsWith("~/") || token.includes("/")) {
			const abs = token.startsWith("~/") ? join(home, token.slice(2)) : resolve(workspace, token);
			let cursor = "";
			for (const seg of abs.split("/")) {
				if (!seg) continue;
				cursor = `${cursor}/${seg}`;
				recordPath(cursor);
			}
		}
	}
	return { realPaths, directories };
}

export function wrapCommandWithLinuxSubSlice(options: {
	readonly cliExecutable: string;
	readonly commandArgv: readonly [string, ...string[]];
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	readonly ownerPid: number;
	readonly ownerUnit?: string;
	readonly runtimeDir?: string;
	readonly externalTurn?: boolean;
	readonly wrapOomWatch?: boolean;
	readonly expandEnvironmentSupported?: boolean;
}): {
	readonly argv: readonly [string, ...string[]];
	readonly env: Readonly<Record<string, string>>;
	readonly scopeUnit: string;
	readonly subSlice: string;
} {
	const scopeUnit = buildTransientScopeUnit(crypto.randomUUID());
	const subSlice = buildTransientSubSliceUnit("pid", String(options.ownerPid));
	const childArgv: readonly [string, ...string[]] =
		options.wrapOomWatch &&
		options.runtimeDir &&
		options.commandArgv.length === 3 &&
		options.commandArgv[1] === "-c"
			? [
					options.commandArgv[0],
					"-c",
					buildOomWatchWrapper({
						ownerPid: options.ownerPid,
						unitName: scopeUnit,
						runtimeDir: options.runtimeDir,
						command: options.commandArgv[2] ?? "",
					}),
				]
			: options.commandArgv;
	const keeper = buildKeeperSpawnSpec({
		cliExecutable: options.cliExecutable,
		childArgv,
		cwd: options.cwd,
		env: options.env,
		...(options.externalTurn !== undefined ? { externalTurn: options.externalTurn } : {}),
	});
	const argv = buildSystemdScopeArgv({
		scopeUnit,
		subSlice,
		...(options.ownerUnit !== undefined ? { ownerUnit: options.ownerUnit } : {}),
		cwd: options.cwd,
		...(options.expandEnvironmentSupported !== undefined
			? { expandEnvironmentSupported: options.expandEnvironmentSupported }
			: {}),
		commandArgv: [keeper.executable, ...keeper.args],
	});
	return { argv, env: keeper.env, scopeUnit, subSlice };
}
