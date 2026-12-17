import { mkdir } from "node:fs/promises";
import type { makeProfileFences } from "@hudson/inference/providers";
import { ConversationId, HostId, type ThreadId } from "@hudson/protocol/ids";
import type * as RpWire from "@hudson/protocol/rp";
import { ConversationPageParams } from "@hudson/protocol/shapes";
import type { DefaultNativeWorkRuntime } from "@hudson/runner/boot";
import type { CommandJournalServiceContract } from "@hudson/runner/commands";
import type * as RunnerRp from "@hudson/runner/rp";
import type { ThreadEngineService } from "@hudson/runner/types";
import type {
	BlobReadResult,
	BlobStoreService,
	CommandOutputReadResult,
} from "@hudson/store/blobs";
import type { ThreadJournalService } from "@hudson/store/journal";
import type { RedactorService } from "@hudson/telemetry/redact";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import type { externalWorkEngine } from "../external-work.ts";
import { announceLiveView, forwardLiveView } from "../runner-live.ts";
import { makeMcpPromptRequests } from "../runner-mcp-prompts.ts";
import type { RunnerPortContext } from "../runner-ports/context.ts";
import type { RunnerPolicy } from "../runner-ports/policy.ts";
import type { makeRunnerTelemetry } from "../runner-ports/telemetry.ts";
import { makeRunnerRequests, RUNNER_REQUEST_MUTATIONS } from "../runner-requests.ts";
import type { ThreadTimers } from "../runner-timers.ts";
import type { makeUsageForwarder } from "../runner-usage.ts";
import { makeViewActionRequests } from "../runner-view-action.ts";
import { makeWorkspaceRequests, WORKSPACE_REQUEST_MUTATIONS } from "../runner-workspace.ts";
import { buildRunnerIdentity } from "./helpers.ts";
import type {
	MaintSpawnRecord,
	RunnerMaintOptions,
	WorkAllowedFn,
	WorkErrorHelpers,
	WorkRuntimeState,
} from "./types.ts";
import { acceptWorkDelivery, nativeWorkSummary } from "./work-delivery.ts";
import { makeWorkRequests, WORK_REQUEST_MUTATIONS } from "./work-requests.ts";

const SHOWN_BYTES = 200 * 1024;

type WorkBootResult =
	| { readonly branch: "native"; readonly runtime: DefaultNativeWorkRuntime }
	| { readonly branch: "external" };

type WorkEngine = ThreadEngineService | Effect.Success<ReturnType<typeof externalWorkEngine>>;

function makeWorkWorkspacesRcMap(input: {
	readonly boot: WorkBootResult;
	readonly threadId: ThreadId;
	readonly hostId: string;
	readonly workspace: string;
	readonly journal: ThreadJournalService;
	readonly state: WorkRuntimeState;
	readonly allowed: WorkAllowedFn;
	readonly forbidden: WorkErrorHelpers["forbidden"];
	readonly toRpFault: (typeof RunnerRp)["toRpFault"];
}) {
	return RcMap.make({
		lookup: (taskId: number) =>
			Effect.gen(function* () {
				const authority = Effect.gen(function* () {
					return (
						!input.state.unloading &&
						(yield* input.allowed("broker.authorize", {})) &&
						(yield* input.journal
							.read((tx) => tx.getTask(taskId)?.status === "running")
							.pipe(Effect.orElseSucceed(() => false)))
					);
				});
				const task = yield* input.journal
					.read((tx) => tx.getTask(taskId))
					.pipe(Effect.mapError(input.toRpFault));
				if (input.boot.branch !== "native" || !task || !(yield* authority))
					return yield* input.forbidden("Workspace authority changed.");
				yield* Effect.tryPromise(() =>
					mkdir(input.workspace, { mode: 0o700, recursive: true }),
				).pipe(Effect.mapError(input.toRpFault));
				const ingress = yield* Effect.promise(() => import("@hudson/runner/workspace-ingress"));
				return yield* ingress
					.openWorkspaceIngress(
						input.boot.runtime,
						{
							threadId: input.threadId,
							hostId: Schema.decodeUnknownSync(HostId)(input.hostId),
							conversationId: Schema.decodeUnknownSync(ConversationId)(task.conversation_id),
							cwd: input.workspace,
							taskId,
							inlineTokenBudget: 4096,
						},
						authority,
					)
					.pipe(Effect.mapError(input.toRpFault));
			}),
		idleTimeToLive: "2 minutes",
	});
}

export function connectWorkDaemonSession(input: {
	readonly threadId: ThreadId;
	readonly record: MaintSpawnRecord;
	readonly version: string;
	readonly socketPath: string;
	readonly spawnSecret: string;
	readonly workspace: string;
	readonly options: RunnerMaintOptions;
	readonly journal: ThreadJournalService;
	readonly engine: WorkEngine;
	readonly boot: WorkBootResult;
	readonly commands: CommandJournalServiceContract;
	readonly blobs: BlobStoreService;
	readonly timers: ThreadTimers;
	readonly portContext: RunnerPortContext;
	readonly policy: RunnerPolicy;
	readonly runnerTelemetry: ReturnType<typeof makeRunnerTelemetry>;
	readonly redactor: RedactorService;
	readonly fences: ReturnType<typeof makeProfileFences>;
	readonly usage: ReturnType<typeof makeUsageForwarder> | undefined;
	readonly changes: Queue.Queue<void>;
	readonly rp: typeof RunnerRp;
	readonly wire: typeof RpWire;
	readonly forbidden: WorkErrorHelpers["forbidden"];
	readonly invalidParams: WorkErrorHelpers["invalidParams"];
	readonly state: WorkRuntimeState;
	readonly allowed: WorkAllowedFn;
	readonly invalidateAllMount: Effect.Effect<void>;
	readonly invalidateAssignedMount: Effect.Effect<void>;
}) {
	return Effect.gen(function* () {
		const requests = yield* makeRunnerRequests({
			threadId: input.threadId,
			threadDir: input.record.threadDir,
			workspace: input.workspace,
			journal: input.journal,
			engine: input.engine,
			commands: input.commands,
			blobs: input.blobs,
			timers: input.timers,
			liveCursor: Effect.suspend(() => {
				const live: Effect.Effect<
					{
						readonly cursor: {
							readonly head: number;
							readonly epoch?: number;
							readonly live?: number;
						};
					},
					unknown
				> = input.engine.getLiveState();
				return Effect.map(live, ({ cursor }) => ({
					epoch: cursor.epoch ?? input.journal.placementEpoch(),
					live: cursor.live ?? 0,
					head: cursor.head,
				}));
			}),
			announceLive: Effect.suspend(() => {
				const activeSession = input.state.session;
				return activeSession && "subscribeLive" in input.engine
					? input.engine
							.getLiveState()
							.pipe(
								Effect.flatMap((liveState) =>
									announceLiveView(liveState, activeSession, (text) => input.redactor.thread(text)),
								),
							)
					: Effect.void;
			}),
			identity: buildRunnerIdentity(input.record, input.version),
			wake: Queue.offer(input.changes, undefined).pipe(Effect.asVoid),
			toRpFault: input.rp.toRpFault,
			invalidParams: input.invalidParams,
			unavailable: (message) => input.rp.makeRpFault(-32601, message, { code: "unsupported" }),
		});
		const workspaceRequests = makeWorkspaceRequests({
			threadDir: input.record.threadDir,
			workspace: input.workspace,
			blobs: input.blobs,
			toRpFault: input.rp.toRpFault,
			invalidParams: input.invalidParams,
		}).handlers;
		const mcpPromptRequests = makeMcpPromptRequests({
			ports: input.portContext,
			invalidParams: input.invalidParams,
			makeRpFault: input.rp.makeRpFault,
		});
		const viewActionRequests = makeViewActionRequests({
			threadId: input.threadId,
			journal: input.journal,
			engine: input.engine,
			ports: input.portContext,
			wake: Queue.offer(input.changes, undefined).pipe(Effect.asVoid),
			toRpFault: input.rp.toRpFault,
			invalidParams: input.invalidParams,
			makeRpFault: input.rp.makeRpFault,
		});
		const workRequests = makeWorkRequests({
			threadId: input.threadId,
			journal: input.journal,
			ports: input.portContext,
			nativeEngine: !("requests" in input.engine),
			toRpFault: input.rp.toRpFault,
			invalidParams: input.invalidParams,
			makeRpFault: input.rp.makeRpFault,
		});
		const workspaces = yield* makeWorkWorkspacesRcMap({
			boot: input.boot,
			threadId: input.threadId,
			hostId: input.record.hostId,
			workspace: input.workspace,
			journal: input.journal,
			state: input.state,
			allowed: input.allowed,
			forbidden: input.forbidden,
			toRpFault: input.rp.toRpFault,
		});
		const summary = nativeWorkSummary(input.journal, input.engine).pipe(
			Effect.mapError(input.rp.toRpFault),
		);
		const session = yield* input.rp.makeDaemonSession({
			...(input.options.signal ? { signal: input.options.signal } : {}),
			mutationMethods: new Set([
				"thread.deliver",
				"runner.unload",
				...RUNNER_REQUEST_MUTATIONS,
				...WORKSPACE_REQUEST_MUTATIONS,
				...WORK_REQUEST_MUTATIONS,
			]),
			connect: (onRequest, _reconnect, signal) =>
				input.rp
					.connectUnixSocketPort(input.socketPath, signal ? { signal } : undefined)
					.pipe(Effect.flatMap((port) => input.rp.createRunnerLink({ port, onRequest }))),
			buildHello: () =>
				summary.pipe(
					Effect.map((snapshot) => ({
						threadId: input.threadId,
						runnerInstanceId: input.record.runnerInstanceId,
						runnerVersion: input.version,
						spawnSecret: input.spawnSecret,
						mode: "work" as const,
						writerEpoch: input.journal.writerEpoch,
						placementEpoch: input.journal.placementEpoch(),
						wake: snapshot.wake,
						summary: snapshot,
					})),
				),
			onRestore: (_, link) =>
				Effect.gen(function* () {
					input.policy.invalidate();
					yield* input.invalidateAllMount;
					if (input.usage) yield* input.usage.attach(link);
				}),
			refreshSummary: summary,
			buildUnloading: (snapshot) =>
				input.journal.finish.pipe(
					Effect.mapError(input.rp.toRpFault),
					Effect.as({ wake: snapshot.wake, liveCommands: [], cleanClose: true }),
				),
			onRequest: (method, params) =>
				Effect.gen(function* () {
					if (method === "inference.changed") {
						yield* input.invalidateAllMount;
						const changed = params as { profileId?: unknown; connection?: unknown } | undefined;
						if (changed?.connection === "disconnected" && typeof changed.profileId === "string")
							yield* input.fences.fence(changed.profileId);
						return { result: {} };
					}
					if (method === "usage.ack") {
						const seq = (params as { seq?: unknown } | undefined)?.seq;
						if (input.usage && Number.isSafeInteger(seq) && typeof seq === "number" && seq >= 0)
							yield* input.usage.acknowledge(seq);
						return { result: {} };
					}
					const handler =
						requests[method] ??
						workRequests[method] ??
						workspaceRequests[method] ??
						input.policy.requests[method] ??
						input.runnerTelemetry.requests[method] ??
						mcpPromptRequests[method] ??
						viewActionRequests[method];
					if (handler && !input.state.unloading) return yield* handler(params);
					const external = "requests" in input.engine ? input.engine.requests[method] : undefined;
					if (external && !input.state.unloading)
						return yield* external(params).pipe(
							Effect.mapError(input.rp.toRpFault),
							Effect.tap(() => Queue.offer(input.changes, undefined)),
						);
					if (method === "policy.snapshot.changed") {
						input.policy.invalidate();
						yield* input.invalidateAllMount;
						return { result: {} };
					}
					if (method === "workspace.open") {
						const task = yield* input.journal
							.read((tx) =>
								tx.get<{ id: number }>(
									"SELECT id FROM thread_tasks WHERE kind='hudson.turn' AND status='running' ORDER BY id DESC LIMIT 1",
								),
							)
							.pipe(Effect.mapError(input.rp.toRpFault));
						if (!task || input.state.unloading)
							return yield* input.forbidden("An active turn is required.");
						return { result: yield* Effect.scoped(RcMap.get(workspaces, task.id)) };
					}
					if (method === "blob.read") {
						const request = yield* Schema.decodeUnknownEffect(
							Schema.Struct({
								hash: Schema.optionalKey(Schema.String),
								cmdId: Schema.optionalKey(Schema.String),
								conversationId: Schema.optionalKey(Schema.Int),
								offset: Schema.optionalKey(Schema.Int),
								length: Schema.optionalKey(Schema.Int),
							}),
						)(params).pipe(Effect.mapError(() => input.invalidParams("Invalid blob read")));
						const conversationId =
							request.conversationId ??
							(yield* input.journal
								.read((tx) => tx.getMeta().active_conversation_id)
								.pipe(Effect.mapError(input.rp.toRpFault)));
						const read: BlobReadResult | CommandOutputReadResult = request.cmdId
							? yield* input.blobs
									.readCommandOutput(conversationId, request.cmdId)
									.pipe(Effect.mapError(input.rp.toRpFault))
							: yield* input.blobs
									.read(request.hash ?? "")
									.pipe(Effect.mapError(input.rp.toRpFault));
						if (read.status !== "available")
							return yield* input.rp.makeRpFault(-32004, read.detail, { code: read.status });
						const offset = Math.max(0, request.offset ?? 0);
						const data = read.bytes.subarray(
							offset,
							offset + Math.max(0, request.length ?? read.bytes.byteLength),
						);
						return {
							result: {
								sha256: read.ref.sha256,
								size: read.ref.bytes,
								bytes: data.byteLength,
								mediaType: read.ref.mediaType,
								dataBase64Url: Buffer.from(data).toString("base64url"),
							},
						};
					}
					if (method === "thread.entries") {
						const request = yield* Schema.decodeUnknownEffect(ConversationPageParams)(params).pipe(
							Effect.mapError(() => input.invalidParams("Invalid transcript request")),
						);
						if (request.thread !== input.threadId)
							return yield* input.invalidParams("Invalid thread");
						const conversationId =
							request.conversation === "active"
								? yield* input.journal
										.read((tx) => tx.getMeta().active_conversation_id)
										.pipe(Effect.mapError(input.rp.toRpFault))
								: Number(request.conversation);
						if (!Number.isSafeInteger(conversationId) || conversationId < 1)
							return yield* input.invalidParams("Invalid conversation");
						const { makeTranscriptStore } = yield* Effect.promise(
							() => import("@hudson/store/transcript"),
						);
						const transcript = makeTranscriptStore(input.journal.connection);
						const page = yield* transcript
							.readPage({
								conversationId,
								view: request.bodies === "preview" ? "light" : "full",
								limit: request.limit ?? 100,
								...(request.previewChars !== undefined
									? { previewChars: request.previewChars }
									: {}),
								...("before" in request && request.before !== undefined
									? { before: request.before }
									: {}),
								...("after" in request ? { after: request.after } : {}),
							})
							.pipe(Effect.mapError(input.rp.toRpFault));
						if (page.kind !== "page") {
							const { oversizedEntryId } = page;
							const long =
								oversizedEntryId === undefined
									? undefined
									: yield* transcript
											.getEntry(oversizedEntryId)
											.pipe(Effect.mapError(input.rp.toRpFault));
							if (!long)
								return yield* input.invalidParams("Transcript page exceeds the byte limit");
							const { shortenEntry } = yield* Effect.promise(
								() => import("@hudson/store/long-entry"),
							);
							return {
								result: {
									entries: [shortenEntry(long, SHOWN_BYTES)],
									more: true,
									before: long.id,
								},
							};
						}
						return {
							result: {
								entries: page.page.value.entries,
								more: page.hasMore,
								before: page.nextBefore ?? null,
							},
						};
					}
					if (method === "runner.unload") {
						const now = yield* Clock.currentTimeMillis;
						const busy =
							input.state.running ||
							(yield* input.journal
								.read((tx) =>
									tx.get(
										"SELECT 1 FROM thread_tasks WHERE kind IN ('hudson.turn','hudson.external_run') AND (status IN ('running','queued') OR (status='sleeping' AND wake_at_ms<=?)) LIMIT 1",
										now,
									),
								)
								.pipe(Effect.mapError(input.rp.toRpFault)));
						if (busy) return { result: { busy: true } };
						input.state.unloading = true;
						yield* input.invalidateAllMount;
						return {
							result: { ok: true },
							afterReply: Queue.offer(input.changes, undefined).pipe(Effect.asVoid),
						};
					}
					if (method !== "thread.deliver" || input.state.unloading)
						return yield* input.rp.makeRpFault(-32601, `Runner cannot accept ${method}`, {
							code: "method_unavailable",
						});
					const batch = yield* Schema.decodeUnknownEffect(
						Schema.Struct({ deliveries: Schema.Array(input.wire.RpDeliverItem) }),
					)(params).pipe(Effect.mapError(() => input.invalidParams("Invalid delivery batch")));
					const results = yield* Effect.forEach(batch.deliveries, (item) =>
						acceptWorkDelivery(input.journal, input.engine, input.blobs, item).pipe(
							Effect.mapError(input.rp.toRpFault),
						),
					);
					if (batch.deliveries.some((item) => item.kind === "abort")) {
						yield* input.invalidateAllMount;
						yield* input.policy.stopCommands(input.journal, input.commands);
					} else {
						yield* input.invalidateAssignedMount;
					}
					yield* Queue.offer(input.changes, undefined);
					return { result: { results } };
				}),
		});
		input.state.session = session;
		if ("subscribeLive" in input.engine)
			yield* forwardLiveView(
				input.engine,
				session,
				(text) => input.redactor.thread(text),
				summary.pipe(
					Effect.flatMap((value) => session.notify("runner.summary", { summary: value })),
					Effect.ignore,
				),
			);
		return session;
	});
}
