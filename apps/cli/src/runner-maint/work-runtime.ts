import { channel } from "node:diagnostics_channel";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { assertNoAmbientApiKey } from "@hudson/inference/types";
import { sha256Hex } from "@hudson/protocol/canonical";
import { PromptSourceMask } from "@hudson/protocol/executive";
import { defaultModelSlugForHarness } from "@hudson/protocol/harness-models";
import { HostId, InferenceProfileId, ThreadId } from "@hudson/protocol/ids";
import { openThreadJournal } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { resolveCliVersion } from "../arguments.ts";
import { missionWorkerTools } from "../external-mission.ts";
import { watchCacheBreaks } from "../runner-cache.ts";
import { makeChangeWatches } from "../runner-change-watch.ts";
import { type CodeModeHost, codeModeSection, makeCodeModeExec } from "../runner-codemode.ts";
import { makeEventTools } from "../runner-events.ts";
import { makeNotifyTool } from "../runner-notify.ts";
import { reattachCommand, toolsRouteCommand } from "../runner-ports/commands.ts";
import {
	configureHelperMount,
	createHelperBearerToken,
	deriveCredentialHandleId,
	ensureVerifiedPrivateDirSync,
	helperCommandEnv,
} from "../runner-ports/helper.ts";
import { makeRunnerPolicy } from "../runner-ports/policy.ts";
import { mountRunnerPorts } from "../runner-ports/registry.ts";
import { settingsTools } from "../runner-ports/settings.ts";
import {
	makeRunnerTelemetry,
	RUNNER_LOG_MESSAGES,
	type RunnerLogMessage,
} from "../runner-ports/telemetry.ts";
import { makeProblemReportTool } from "../runner-problem.ts";
import { makeSendFilesTool } from "../runner-send-files.ts";
import { makeSkillAuthoringTools } from "../runner-skill-authoring.ts";
import { makeSpaceTools } from "../runner-spaces.ts";
import { COMPANION_ROLE, makeStudioTools } from "../runner-studio.ts";
import { makeThreadTimers } from "../runner-timers.ts";
import { makeUsageForwarder } from "../runner-usage.ts";
import { makeWorkspaceHooks } from "../runner-workspace.ts";
import { buildRunnerIdentity, makeTaggedMaintError } from "./helpers.ts";
import { makeMountCache } from "./mount-cache.ts";
import {
	ASSIGNED_ROLES,
	isAllowed,
	KEYED_EFFECT_TOOLS,
	type MaintSpawnRecord,
	MOUNTED_ROLES,
	type RunnerMaintIo,
	type RunnerMaintOptions,
	SHA256_HEX_RE,
	type WorkRuntimeState,
	WorkSpawnFields,
} from "./types.ts";
import {
	makeCoordinationCaller,
	makeDreamContextAttestor,
	makeExecutiveReadTool,
} from "./work-executive.ts";
import { turnAudience } from "./work-foreground.ts";
import { runWorkEventLoop } from "./work-loop.ts";
import { buildWorkProvider } from "./work-provider.ts";
import { connectWorkDaemonSession } from "./work-session.ts";

function createIsolatedThreadTmpdir(hudsonHome: string, threadId: string) {
	const dir = join(
		process.platform === "win32" ? tmpdir() : "/tmp",
		`hudson-${sha256Hex(hudsonHome).slice(0, 8)}`,
		sha256Hex(threadId).slice(0, 12),
	);
	const onUnsafe = (msg: string) => makeTaggedMaintError("incompatible", msg);
	return Effect.acquireRelease(
		Effect.try({
			try: () => {
				ensureVerifiedPrivateDirSync(join(dir, ".."), onUnsafe);
				ensureVerifiedPrivateDirSync(dir, onUnsafe);
				return dir;
			},
			catch: (e) =>
				e instanceof Error && "code" in e ? e : onUnsafe("Thread temporary directory unavailable"),
		}),
		(tmpPath) => Effect.sync(() => rmSync(tmpPath, { recursive: true, force: true })),
	);
}

export async function executeNativeWork(
	threadId: ThreadId,
	record: MaintSpawnRecord,
	raw: unknown,
	io: RunnerMaintIo,
	options: RunnerMaintOptions,
) {
	const fields = Schema.decodeUnknownSync(WorkSpawnFields)(raw);
	const env = io.env ?? process.env;
	const version = options.version ?? resolveCliVersion();
	const socketPath = fields.socketPath ?? env.HUDSON_RUNNER_SOCKET;
	const spawnSecret = fields.spawnSecret ?? env.HUDSON_RUNNER_SECRET;
	if (socketPath && (!isAbsolute(socketPath) || !spawnSecret))
		throw makeTaggedMaintError(
			"usage",
			"Authenticated runner socket requires an absolute path and a spawn secret",
		);
	const [
		{ dispatchRunnerBoot, createDefaultNativeWorkLoader },
		{ makeProfileFences, makeRunnerResponsesProvider },
		rp,
		wire,
		executive,
		{ ToolExecutionError },
	] = await Promise.all([
		import("@hudson/runner/boot"),
		import("@hudson/inference/providers"),
		import("@hudson/runner/rp"),
		import("@hudson/protocol/rp"),
		import("@hudson/agent/executive-tools"),
		import("@hudson/agent/types"),
	]);
	const { deliveries } = Schema.decodeUnknownSync(
		Schema.Struct({ deliveries: Schema.optionalKey(Schema.Array(wire.RpDeliverItem)) }),
	)(raw);
	const deny = (toolName: string, message: string, code: "denied" | "failed" = "denied") =>
		new ToolExecutionError({ code, toolName, message });
	const forbidden = (message: string) => rp.makeRpFault(-32000, message, { code: "forbidden" });
	const invalidParams = (message: string) =>
		rp.makeRpFault(-32602, message, { code: "invalid_params" });
	return Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				yield* assertNoAmbientApiKey(env);
				const journal = yield* openThreadJournal({
					directory: record.threadDir,
					runner: buildRunnerIdentity(record, version),
					expectedPlacementEpoch: record.placementEpoch,
					create: fields.initialize !== undefined,
					...(fields.writerEpoch ? { reservedWriterEpoch: fields.writerEpoch } : {}),
					...(fields.initialize
						? {
								init: {
									...fields.initialize,
									threadId,
									hostId: record.hostId,
									placementEpoch: record.placementEpoch,
									compactionProfile: fields.initialize.role,
									accessJson: "{}",
									createdMs: yield* Clock.currentTimeMillis,
									...(fields.profileId ? { inferenceProfileId: fields.profileId } : {}),
								},
							}
						: {}),
				});
				const meta = yield* journal.read((tx) => tx.getMeta());
				const timers = makeThreadTimers(journal, Intl.DateTimeFormat().resolvedOptions().timeZone);
				if (meta.thread_id !== threadId)
					return yield* Effect.fail(
						makeTaggedMaintError("incompatible", "Thread journal does not match runner identity"),
					);
				if (
					fields.profileId &&
					meta.inference_profile_id &&
					fields.profileId !== meta.inference_profile_id
				) {
					return yield* Effect.fail(
						makeTaggedMaintError(
							"incompatible",
							"Runner inference profile does not match the journal binding",
						),
					);
				}
				const profileId =
					fields.profileId ??
					(Schema.is(InferenceProfileId)(meta.inference_profile_id)
						? meta.inference_profile_id
						: undefined);
				const model = fields.model ?? defaultModelSlugForHarness("native");
				const scopedRole = fields.executiveRole ?? (fields.ownerCopy ? "assistant" : meta.role);
				const frontstageKind =
					["chief", "chief-of-staff"].includes(scopedRole) ||
					(!fields.executiveRole && meta.kind === "chief")
						? "chief"
						: ["manager", "project-manager"].includes(scopedRole) ||
								(!fields.executiveRole && meta.kind === "project")
							? "manager"
							: undefined;
				const boundRole = frontstageKind ?? scopedRole;
				const isAssignedRole = ASSIGNED_ROLES.includes(boundRole);
				const state: WorkRuntimeState = {
					session: undefined,
					unloading: false,
					running: false,
				};
				const ask = (method: string, params: Record<string, unknown>) =>
					state.session
						? state.session.call(method, params).pipe(
								Effect.map((reply) => reply.header.result),
								Effect.option,
							)
						: Effect.succeedNone;
				const allowed = (method: string, params: Record<string, unknown>) =>
					ask(method, params).pipe(Effect.map(Option.exists(isAllowed)));
				const { liveMount, invalidateAllMount, invalidateAssignedMount, getPrincipalGeneration } =
					yield* makeMountCache({
						journal,
						boundRole,
						isAssignedRole,
						state,
					});
				const executiveSeat = executive.executiveMount(boundRole) !== undefined;
				const applyCoordination = makeCoordinationCaller({
					executiveSeat,
					journal,
					state,
					deny,
					ToolExecutionErrorClass: ToolExecutionError,
					getPrincipalGeneration,
					invalidateAllMount,
					invalidateAssignedMount,
				});
				const replayPath = fields.replayCassettePath;
				const fences = makeProfileFences();
				const provider = yield* buildWorkProvider({
					replayPath,
					inferenceBaseURL: fields.inferenceBaseURL,
					socketPath,
					fences,
					makeRunnerResponsesProvider,
					profileId,
					hostId: record.hostId,
					runnerInstanceId: record.runnerInstanceId,
					threadId,
					metaKind: meta.kind,
					boundRole,
					state,
					invalidateAssignedMount,
					audience: turnAudience(journal),
				});
				const usage = profileId
					? makeUsageForwarder(journal, {
							profileId,
							route: replayPath ? "replay" : fields.inferenceBaseURL ? "loopback" : "siwc",
						})
					: undefined;
				const hudsonHome = env.HUDSON_HOME ?? join(homedir(), ".hudson");
				const threadTmpDir = yield* createIsolatedThreadTmpdir(hudsonHome, threadId);
				const workspace = fields.agent?.scratch ?? join(record.threadDir, "workspace");
				const [
					{ makeCommandJournalService },
					{ makeBlobStore },
					{ createRedactor, Redactor },
					runnerTypes,
					{ makeDiagnosticLog },
					{ makeSandboxRuntimeSession },
					{ buildLiveNativeWorkLoaderDeps },
					{ SkillRevisionStore },
					{ StandingMemoryCache },
					{ openSqliteDatabase },
				] = yield* Effect.promise(() =>
					Promise.all([
						import("@hudson/runner/commands"),
						import("@hudson/store/blobs"),
						import("@hudson/telemetry/redact"),
						import("@hudson/runner/types"),
						import("@hudson/telemetry/log"),
						import("@hudson/policy/sandbox-apply"),
						import("@hudson/runner"),
						import("@hudson/agent/skills"),
						import("@hudson/host/policy-host"),
						import("@hudson/store/sqlite"),
					]),
				);
				const sandboxSession = yield* makeSandboxRuntimeSession;
				const policy = makeRunnerPolicy({
					threadId,
					workspace,
					home: homedir(),
					hudsonHome,
					temp: threadTmpDir,
					sandboxSession,
					connected: () => state.session !== undefined,
					ask,
					notify: (method, params) =>
						state.session ? state.session.notify(method, params).pipe(Effect.ignore) : Effect.void,
					runOf: (taskId) =>
						journal
							.read((tx) => tx.getTask(taskId)?.owner_task_id ?? tx.getTask(taskId)?.id)
							.pipe(Effect.orElseSucceed(() => undefined)),
					journal,
				});
				const runnerScope = yield* Effect.scope;
				const redactor = createRedactor();
				const helperToken = createHelperBearerToken();
				configureHelperMount(runnerScope, { token: helperToken, redactor });
				for (const [label, secret] of [
					["spawn", spawnSecret],
					["tools-route", fields.toolsRoute?.token],
					["helper", helperToken],
				] as const) {
					if (secret) {
						yield* redactor
							.register(deriveCredentialHandleId(label, secret), Redacted.make(secret))
							.pipe(Effect.ignore);
					}
				}
				const runnerLog = yield* makeDiagnosticLog<RunnerLogMessage>({
					home: hudsonHome,
					threadDirectory: record.threadDir,
					host: Schema.decodeUnknownSync(HostId)(record.hostId),
					source: { src: "runner", thread: Schema.decodeUnknownSync(ThreadId)(threadId) },
					messages: RUNNER_LOG_MESSAGES,
				}).pipe(Effect.provideService(Redactor, redactor), Effect.option);
				const runnerTelemetry = makeRunnerTelemetry({
					threadId,
					journal,
					session: () => state.session,
					scope: runnerScope,
					...(Option.isSome(runnerLog) ? { log: runnerLog.value } : {}),
				});
				if (Option.isSome(runnerLog)) {
					runnerLog.value.write("INFO", "runner.started");
					runnerLog.value.recordPolicyRegistration([{ name: "hudson-policy" }]);
				}
				const blobs = yield* makeBlobStore({
					threadDir: record.threadDir,
					connection: journal.connection,
					journal,
				});
				const commands = yield* makeCommandJournalService({
					journal,
					hostId: Schema.decodeUnknownSync(HostId)(record.hostId),
					threadDir: record.threadDir,
					spillThresholdBytes: 0,
					redactor: {
						thread: (text) => redactor.thread(text),
						threadStream: redactor.diagnosticByteStream,
						snapshotSecrets: redactor.snapshotSecrets,
						onSecretsChanged: redactor.onSecretsChanged,
					},
					spillBlob: ({ cmdId, bytes, mediaType, sourcePath, source }) =>
						blobs
							.retainCommandOutput({ cmdId, source: sourcePath ?? source ?? bytes, mediaType })
							.pipe(
								Effect.mapError(
									(error) =>
										new runnerTypes.RunnerError({ code: "storage_failed", message: error.message }),
								),
							),
				});
				yield* commands.reconcileCommandsOnRestart();
				const inheritedEnv = Object.fromEntries(
					Object.entries(env).filter(
						(pair): pair is [string, string] =>
							pair[1] !== undefined && !pair[0].startsWith("HUDSON_"),
					),
				);
				const commandEnv = {
					...inheritedEnv,
					...helperCommandEnv(socketPath, threadId, inheritedEnv, helperToken),
					TMPDIR: threadTmpDir,
				};
				const runtimeEnv = { ...env, TMPDIR: threadTmpDir };
				yield* Effect.tryPromise({
					try: () => mkdir(workspace, { recursive: true, mode: 0o700 }),
					catch: () => makeTaggedMaintError("incompatible", "Thread workspace unavailable"),
				});
				const readTool = makeExecutiveReadTool({
					workspace,
					writePaths: fields.agent?.scratch ? [""] : (fields.assignmentWritePaths ?? []),
					provider,
					model,
					threadId,
					scopedRole,
					deny,
					applyCoordination,
					executive,
				});
				const phaseEvents = channel("hudson.runner.phase");
				const external =
					fields.harness && fields.harness !== "native"
						? yield* Effect.promise(() => import("../external-work.ts"))
						: undefined;
				if (
					external &&
					(frontstageKind !== undefined ||
						(executive.executiveMount(scopedRole) !== undefined &&
							!(fields.agent?.scratch && ASSIGNED_ROLES.includes(scopedRole))) ||
						!socketPath ||
						!fields.externalBinary ||
						!isAbsolute(fields.externalBinary))
				)
					return yield* Effect.fail(
						makeTaggedMaintError("usage", "External work requires a host-placed harness binary."),
					);
				const toolsTokenFile = fields.toolsRoute
					? yield* Effect.acquireRelease(
							Effect.try({
								try: () => {
									const token = fields.toolsRoute?.token;
									if (!token || !SHA256_HEX_RE.test(token)) {
										throw makeTaggedMaintError(
											"incompatible",
											"Sandbox tools route requires a host-issued token.",
										);
									}
									const path = join(record.threadDir, "tools.token");
									writeFileSync(path, `${token}\n`, { mode: 0o600 });
									chmodSync(path, 0o600);
									return path;
								},
								catch: (error) =>
									error instanceof Error && "code" in error
										? error
										: makeTaggedMaintError("incompatible", "Unable to stage tools token file."),
							}),
							(path) => Effect.sync(() => rmSync(path, { force: true })),
						)
					: undefined;
				const changeWatches = makeChangeWatches({ threadId, journal, ask });
				const portContext = {
					hostedSearch: (conversation: string) => state.hostedConversation === conversation,
					workspace,
					assignmentWritePaths: fields.assignmentWritePaths,
					localDiscoveryOnly: meta.kind === "helper" || executiveSeat,
					executiveSeat,
					applyCoordination,
					deny,
					ToolExecutionError,
					journal,
					commands,
					blobs,
					commandEnv,
					sandboxCommand:
						fields.toolsRoute && toolsTokenFile
							? toolsRouteCommand({ ...fields.toolsRoute, tokenFile: toolsTokenFile })
							: policy.sandboxCommand,
					policy,
					changeWatches,
					broker: {
						ask,
						call: (method: string, params: Record<string, unknown>) =>
							state.session
								? state.session.call(method, params).pipe(
										Effect.map((reply) => reply.header.result),
										Effect.mapError((error) => error.message),
									)
								: Effect.fail("The host cannot be reached."),
						threadId,
						runnerInstanceId: record.runnerInstanceId,
						placementEpoch: () => journal.placementEpoch(),
						runnerSocket: socketPath,
						scope: yield* Effect.scope,
					},
				};
				const toolPorts = mountRunnerPorts(portContext);
				const externalOptions =
					external && fields.harness && fields.harness !== "native" && fields.externalBinary
						? {
								harness: fields.harness,
								binary: fields.externalBinary,
								directory: record.threadDir,
								workspace,
								model: fields.model,
								...(fields.harnessProfileId ? { harnessProfileId: fields.harnessProfileId } : {}),
								...(fields.agent ? { agent: fields.agent } : {}),
								...(fields.agent?.scratch
									? {
											mission: {
												tools: missionWorkerTools({
													reviewer: scopedRole === "reviewer",
													journal,
													returns: executive.executiveReadTools(readTool),
													coordinate: applyCoordination,
												}),
												current: () => liveMount().pipe(Effect.map((m) => !m.turnHeld)),
											},
										}
									: {}),
								inference: {
									daemon: () => state.session,
									threadId,
									hostId: record.hostId,
									runnerInstanceId: record.runnerInstanceId,
									profileId,
									...(fields.inferenceBaseURL ? { baseURL: fields.inferenceBaseURL } : {}),
								},
								journal,
								blobs,
								ask,
								policy,
								toolPorts,
								redact: (text: string) => redactor.thread(text),
							}
						: undefined;
				let codeModeHost: CodeModeHost | undefined;
				const promptCodeMode = yield* codeModeSection();
				const projectDbPath = meta.project_id
					? join(hudsonHome, "projects", meta.project_id, "project.sqlite")
					: undefined;
				const standingMemoryConn =
					projectDbPath && existsSync(projectDbPath)
						? yield* openSqliteDatabase(projectDbPath, "service", { create: false }).pipe(
								Effect.option,
							)
						: Option.none();
				const liveLoaderDeps = yield* buildLiveNativeWorkLoaderDeps({
					cwd: workspace,
					userHome: homedir(),
					hudsonHome,
					skillStore: new SkillRevisionStore(join(hudsonHome, "skills")),
					confineWorkspace: !fields.toolsRoute,
					readOnly: false,
					...(Option.isSome(standingMemoryConn) && meta.project_id
						? {
								standingMemory: {
									cache: new StandingMemoryCache(),
									connection: standingMemoryConn.value,
									scope: meta.project_id,
								},
							}
						: {}),
				}).pipe(Effect.option);
				const sessionCall = (method: string, params: Record<string, unknown>) =>
					state.session
						? state.session.call(method, params).pipe(Effect.map((reply) => reply.header.result))
						: Effect.fail({ message: "The host is offline." });
				const loaderPromptProps = Option.isSome(liveLoaderDeps)
					? (() => {
							const {
								contextState: _cs,
								instructionsFileText: _it,
								scratchpadText: _st,
								invalidSkills: _is,
								...rest
							} = liveLoaderDeps.value;
							return { userHome: homedir(), ...rest };
						})()
					: {};
				const boot = yield* dispatchRunnerBoot(
					{
						...fields,
						cwd: workspace,
						mode: "work",
						directory: record.threadDir,
						hostId: record.hostId,
						expectedPlacementEpoch: record.placementEpoch,
						threadId,
						runnerInstanceId: record.runnerInstanceId,
						runnerVersion: version,
						spawnSecret: spawnSecret ?? crypto.randomUUID(),
						kind:
							frontstageKind ??
							(fields.ownerCopy
								? "thread"
								: fields.executiveRole === "assigned_staff" &&
										(!fields.standingSeat || fields.standingSeat.id === meta.staff_id)
									? "staff"
									: (fields.executiveRole === "leaf" || fields.executiveRole === "reviewer") &&
											fields.remainingDepth === 0
										? "errand"
										: (fields.executiveRole === "mission" || fields.executiveRole === "ops") &&
												fields.executiveRole === meta.role
											? fields.executiveRole
											: meta.staff_id
												? "staff"
												: meta.kind === "project"
													? "manager"
													: meta.kind === "direct"
														? "thread"
														: meta.kind),
						harness: fields.harness ?? "native",
						model,
					},
					{
						env: runtimeEnv,
						openJournal: () => Effect.succeed(journal),
						...(external && externalOptions
							? { loadExternalWork: external.supervisedExternalLoader(externalOptions) }
							: {}),
						loadNativeWork: createDefaultNativeWorkLoader({
							...loaderPromptProps,
							...(fields.companion ? { promptRole: { text: COMPANION_ROLE } } : {}),
							principalRole: fields.companion
								? "helper:companion"
								: meta.kind === "helper" && executive.executiveMount(scopedRole) === undefined
									? `helper:${fields.helperShape ?? "explorer"}`
									: scopedRole,
							...(scopedRole === "dream"
								? { attestDreamContext: makeDreamContextAttestor(allowed) }
								: {}),
							...(fields.privacyScope
								? {
										promptPublication: (input) =>
											allowed("mission.tool", { tool: "prompt_publication", ...input }),
										promptSources: (spans) =>
											ask("mission.tool", { tool: "prompt_sources", spans }).pipe(
												Effect.map((reply) =>
													Option.getOrElse(
														Option.flatMap(reply, Schema.decodeUnknownOption(PromptSourceMask)),
														() => ({
															epoch: Number.MAX_SAFE_INTEGER,
															activatedMs: Number.MAX_SAFE_INTEGER,
															blocked: spans.map((_, i) => i),
														}),
													),
												),
											),
									}
								: {}),
							...(MOUNTED_ROLES.includes(boundRole)
								? {
										liveMount,
										...(ASSIGNED_ROLES.includes(boundRole)
											? { admitModelTurn: () => liveMount().pipe(Effect.map((m) => !m.turnHeld)) }
											: {}),
									}
								: {}),
							promptCodeMode,
							...(fields.codemodeEnabled !== undefined
								? { codemodeEnabled: fields.codemodeEnabled }
								: {}),
							extraTools: [
								...timers.tools,
								makeNotifyTool({ threadId, journal, ask }),
								makeProblemReportTool({ threadId, journal }),
								makeSendFilesTool({ threadId, journal, blobs, call: sessionCall }),
								...makeSkillAuthoringTools(portContext),
								...makeSpaceTools({ threadId, journal, call: sessionCall }),
								...(fields.companion
									? makeStudioTools({ threadId, journal, call: sessionCall })
									: []),
								...(meta.kind === "project" || meta.kind === "chief"
									? makeEventTools({ threadId, journal, call: sessionCall })
									: []),
								...(yield* settingsTools(toolPorts)),
								...(fields.helperShape === "browser"
									? (yield* Effect.promise(
											() => import("@hudson/agent/tools"),
										)).createBrowserOperatorTools(toolPorts)
									: []),
								makeCodeModeExec({
									journal,
									commands,
									host: () => codeModeHost,
									hooks: policy.hooks,
								}),
								...(executive.executiveMount(boundRole)
									? executive.executiveReadTools(readTool)
									: (yield* Effect.promise(
											() => import("@hudson/agent/tools"),
										)).createLocalHistoryReadTools(toolPorts)),
							],
							recoverKeyedEffect: ({ toolName, taskId, callId, args }) =>
								Effect.gen(function* () {
									if (toolName === "candidate_filter") {
										const mount = yield* liveMount();
										if (mount.turnHeld || !mount.names.includes(toolName))
											return "unknown" as const;
										const result = yield* applyCoordination(
											toolName,
											{ recoverFilter: args },
											{ taskId, callId },
										);
										return { status: "settled" as const, result };
									}
									if (KEYED_EFFECT_TOOLS.includes(toolName)) {
										const result = yield* applyCoordination(
											toolName,
											toolName === "mission_artifact_publish" ? { recoverPublication: true } : args,
											{ taskId, callId },
										);
										return result.structured.unsent === true
											? ("unsent" as const)
											: { status: "settled" as const, result };
									}
									return "unknown" as const;
								}),
							toolPorts,
							reattachTool: (input) => reattachCommand(commands, input),
							redact: (text) => redactor.thread(text),
							spillOutput: (bytes, mediaType) =>
								blobs.put(bytes, { mediaType, origin: "tool_output" }).pipe(
									Effect.map((blob) => ({ sha256: blob.sha256 })),
									Effect.mapError((error) => deny("result", error.message, "failed")),
								),
							provider: watchCacheBreaks(provider, journal),
							env: runtimeEnv,
							release: version,
							hooks: [
								policy.hooks,
								runnerTelemetry.hooks,
								{
									afterResponse: () => invalidateAssignedMount,
									afterTool: (hi) => invalidateAssignedMount.pipe(Effect.as(hi.result)),
									afterTools: () => invalidateAssignedMount.pipe(Effect.as({})),
									afterRun: () => invalidateAssignedMount,
								},
								makeWorkspaceHooks({
									threadDir: record.threadDir,
									workspace,
									blobs,
									toRpFault: rp.toRpFault,
									invalidParams,
									threadId,
									release: version,
									provider,
								}),
								...(phaseEvents.hasSubscribers
									? [{ onCrashCut: (s: string) => Effect.sync(() => phaseEvents.publish(s)) }]
									: []),
							],
						}),
					},
				);
				if (boot.mode !== "work")
					return yield* Effect.fail(makeTaggedMaintError("usage", "Expected native work boot"));
				if (boot.branch === "native") {
					const runnerScope = yield* Effect.scope;
					const native = boot.runtime;
					codeModeHost = {
						tools: native.tools,
						openCodeModeRuntime: () =>
							native.openCodeModeRuntime().pipe(Scope.provide(runnerScope)),
					};
				}
				const engine =
					boot.branch === "native"
						? boot.runtime.engine
						: external && externalOptions
							? yield* external.externalWorkEngine(boot.runtime, externalOptions)
							: yield* Effect.die(new Error("External work booted without a harness binary."));
				const changes = yield* Queue.sliding<void>(1);
				if (socketPath && spawnSecret) {
					yield* connectWorkDaemonSession({
						threadId,
						record,
						version,
						socketPath,
						spawnSecret,
						workspace,
						options,
						journal,
						engine,
						boot,
						commands,
						blobs,
						timers,
						portContext,
						policy,
						runnerTelemetry,
						redactor,
						fences,
						usage,
						changes,
						rp,
						wire,
						forbidden,
						invalidParams,
						state,
						allowed,
						invalidateAllMount,
						invalidateAssignedMount,
					});
				}
				return yield* runWorkEventLoop({
					threadId,
					ownerCopy: fields.ownerCopy === true,
					journal,
					engine,
					boot,
					blobs,
					timers,
					changeWatches,
					usage,
					changes,
					deliveries,
					state,
					invalidateAllMount,
					invalidateAssignedMount,
				});
			}),
		),
		options.signal ? { signal: options.signal } : undefined,
	);
}
