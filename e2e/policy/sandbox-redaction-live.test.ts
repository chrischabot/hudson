import { afterAll, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolExecutionError } from "@hudson/agent/types";
import { makeBrokerLedger } from "@hudson/broker/ledger";
import { issueBrokerSessionTicket, makeBrokerServer } from "@hudson/broker/transport";
import { helperSocketPath } from "@hudson/host/layout";
import { ConversationId, type HostId, SecretHandleId, type ThreadId } from "@hudson/protocol/ids";
import { makeCommandJournalService } from "@hudson/runner/commands";
import { makeBlobStore } from "@hudson/store/blobs";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import { openThreadJournal } from "@hudson/store/journal";
import { makeRedactor } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
	configureHelperMount,
	createHelperBearerToken,
	mountHelperSocket,
} from "../../apps/cli/src/runner-ports/helper.ts";
import { inspectShell, type ShellEnvironment } from "../../packages/policy/src/index.ts";
import {
	allowsProfilePath,
	compileAccessContractProfile,
} from "../../packages/policy/src/profiles.ts";
import {
	probeOsMountsAndDevices,
	SandboxRuntimeSessionLayer,
	sandboxCommandArgv,
} from "../../packages/policy/src/sandbox-apply.ts";

const tempRoots: string[] = [];
const makeTempRoot = (prefix: string) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
};

afterAll(() => {
	for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function walkFiles(dir: string, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walkFiles(full, out);
		else if (entry.isFile() && statSync(full).size > 0) out.push(full);
	}
	return out;
}

function queryUnixSocket(sockPath: string, payload: Record<string, unknown>): Promise<string> {
	return new Promise((resolve, reject) => {
		const client = connect(sockPath);
		let out = "";
		client.setEncoding("utf8");
		client.on("connect", () => {
			client.write(`${JSON.stringify(payload)}\n`);
		});
		client.on("data", (chunk) => {
			out += chunk;
		});
		client.on("end", () => resolve(out.trim()));
		client.on("error", reject);
	});
}

test("4 concurrent overlapping sandboxes wrap safely without cross-reset and enforce HostWriteClosed & never.ts system-mount refusal", async () => {
	const root = makeTempRoot("hh-sandbox-4x-");
	const ws1 = join(root, "ws1");
	const ws2 = join(root, "ws2");
	const activeHome = join(root, "hudson-home");
	const sockDir = join(root, "sockdir");
	const tempDir = join(root, "tmp");
	const credDir = join(root, ".ssh");
	for (const d of [ws1, ws2, activeHome, sockDir, tempDir, credDir]) {
		mkdirSync(d, { recursive: true });
	}
	const ac = new AbortController();

	const domainsList = [
		["api.alpha.example"],
		["api.beta.example"],
		["api.gamma.example"],
		["api.delta.example"],
	];
	const profiles = await Promise.all(
		domainsList.map((projectDomains, idx) => {
			const sbxThreadId = `thr_01J9MANT00000000000000090${idx}` as ThreadId;
			const sbxTemp = join(activeHome, "threads", sbxThreadId, "tmp");
			mkdirSync(sbxTemp, { recursive: true });
			return compileAccessContractProfile(
				{
					setting: { level: "workspace" },
					selfChange: "fixed",
					absent: [],
					source: "thread",
					entireHost: false,
					enforcement: "managed",
				},
				{
					workspace: idx % 2 === 0 ? ws1 : ws2,
					additionalWorkspaces: [idx % 2 === 0 ? ws2 : ws1],
					temporary: sbxTemp,
					caches: [],
					credentialPaths: [credDir],
					projectDomains,
					unixSockets: [],
					writeClosed: {
						channelHomes: [activeHome],
						activeHome,
						threadId: sbxThreadId,
						servicePaths: [],
						socketDirectories: [sockDir],
					},
				},
				ac.signal,
			);
		}),
	);

	await expect(
		compileAccessContractProfile(
			{
				setting: { level: "workspace" },
				selfChange: "fixed",
				absent: [],
				source: "thread",
				entireHost: false,
				enforcement: "managed",
			},
			{
				workspace: ws1,
				temporary: join(activeHome, "threads", "thr_01J9MANT000000000000000900", "tmp"),
				caches: [],
				credentialPaths: [credDir],
				projectDomains: ["api.alpha.example"],
				unixSockets: [join(sockDir, "helper.sock")],
				writeClosed: {
					channelHomes: [activeHome],
					activeHome,
					threadId: "thr_01J9MANT000000000000000900" as ThreadId,
					servicePaths: [],
					socketDirectories: [sockDir],
				},
			},
			ac.signal,
		),
	).rejects.toThrow("Hudson control sockets cannot be allowed");

	for (const profile of profiles) {
		expect(profile).not.toBeNull();
		if (profile) {
			expect(allowsProfilePath(profile, activeHome, "write")).toBe(false);
			expect(allowsProfilePath(profile, sockDir, "write")).toBe(false);
		}
	}

	const wrapped = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				return yield* Effect.all(
					profiles.map((profile, idx) => {
						if (!profile) throw new Error(`Profile ${idx} failed to compile`);
						return sandboxCommandArgv(profile, `echo sandbox-${idx}`, idx % 2 === 0 ? ws1 : ws2);
					}),
					{ concurrency: 4 },
				);
			}).pipe(Effect.provide(SandboxRuntimeSessionLayer)),
		),
	);

	expect(wrapped).toHaveLength(4);
	for (const argv of wrapped) {
		expect(argv.length).toBeGreaterThanOrEqual(2);
	}

	const osProbed = probeOsMountsAndDevices();
	const shellEnv: ShellEnvironment = {
		cwd: ws1,
		workspace: ws1,
		home: root,
		hudsonHome: activeHome,
		temp: tempDir,
		caches: [],
		mounts: [...osProbed.mounts, "/mnt/custom-system"],
		systemDevices: osProbed.devices,
		host: "owner",
		access: "workspace",
	};
	for (const dangerous of ["rm -rf /System", "rm -rf /etc", "rm -rf /mnt/custom-system"]) {
		const inspected = inspectShell(dangerous, shellEnv);
		expect(inspected.never).not.toBeNull();
		expect(inspected.never?.code).toBe("system_tree");
	}
});

test("CommandJournalService redacts registered and pattern secrets before writing <threadDir>/commands/*/out and bounds RSS on large output", async () => {
	const root = makeTempRoot("hh-cmd-redact-");
	ensurePrivateDirectorySync(root, { recursive: true });
	const threadDir = join(root, "thr-cmd-redact");
	const workDir = join(root, "work");
	mkdirSync(workDir, { recursive: true });

	const hostId = "host_01J9MANT000000000000000951" as HostId;
	const threadId = "thr_01J9MANT000000000000000951" as ThreadId;
	const secretCanary = "CANARY_LIVE_CMD_SECRET_991122";
	const tokenCanary = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");

	const rssBefore = process.memoryUsage.rss();

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const redactor = yield* makeRedactor();
				const secretId = Schema.decodeUnknownSync(SecretHandleId)("sh_01J9MANT000000000000000951");
				yield* redactor.register(secretId, Redacted.make(secretCanary));

				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: {
						runnerInstanceId: "run_cmd_redact",
						hostId,
						runnerVersion: "0.1.0",
					},
					init: {
						threadId,
						kind: "direct",
						role: "assistant",
						compactionProfile: "default",
						accessJson: JSON.stringify({ level: "workspace" }),
						hostId,
						placementEpoch: 1,
						placementState: "active",
						createdMs: 1_760_000_000_000,
					},
				});

				const taskRes = yield* journal.commitBatch(
					[
						{
							_tag: "UpsertTask" as const,
							conversationId: 1,
							kind: "hudson.tool",
							definitionVersion: 1,
							status: "running" as const,
							phase: "execute",
							inputJson: "{}",
							checkpointJson: "{}",
							createdMs: 1_760_000_000_000,
							updatedMs: 1_760_000_000_000,
						},
					],
					(applied) =>
						applied.outcomes.find(
							(o): o is Extract<typeof o, { readonly _tag: "UpsertTask" }> =>
								o._tag === "UpsertTask",
						)?.taskId,
				);
				expect(taskRes._tag).toBe("Committed");
				const taskId = taskRes._tag === "Committed" && taskRes.value ? taskRes.value : 1;

				const commands = yield* makeCommandJournalService({
					journal,
					hostId,
					threadDir,
					redactor,
					spillThresholdBytes: 32_768,
				});

				const snap1 = yield* commands.startCommand({
					requestId: "req-cmd-secret-1",
					conversationId: Schema.decodeUnknownSync(ConversationId)(1),
					taskId,
					callId: "call_cmd_1",
					cwd: workDir,
					command: `printf 'secret=${secretCanary}\\ntoken=${tokenCanary}\\n'`,
					waitMs: 5_000,
				});
				expect(snap1.state).toBe("exited");
				expect(snap1.exitCode).toBe(0);
				expect(snap1.output).not.toContain(secretCanary);
				expect(snap1.output).not.toContain(tokenCanary);

				const snapBig = yield* commands.startCommand({
					requestId: "req-cmd-big-2",
					conversationId: Schema.decodeUnknownSync(ConversationId)(1),
					taskId,
					callId: "call_cmd_2",
					cwd: workDir,
					command: `"${process.execPath}" -e "const chunk = 'A'.repeat(65536) + '\\n'; for (let i = 0; i < 96; i++) process.stdout.write(chunk);"`,
					waitMs: 10_000,
				});
				expect(snapBig.state).toBe("exited");
				expect(snapBig.exitCode).toBe(0);
				expect(snapBig.outBytes).toBeGreaterThan(5 * 1024 * 1024);
				expect(snapBig.truncated).toBe(true);
			}),
		),
	);

	const rssAfter = process.memoryUsage.rss();
	expect(rssAfter - rssBefore).toBeLessThan(128 * 1024 * 1024);

	const cmdFiles = walkFiles(join(threadDir, "commands"));
	const outFiles = cmdFiles.filter((f) => f.endsWith("/out") || f.endsWith(".out"));
	expect(outFiles.length).toBeGreaterThanOrEqual(1);
	for (const file of cmdFiles) {
		const raw = readFileSync(file, "utf8");
		expect(raw).not.toContain(secretCanary);
		expect(raw).not.toContain(tokenCanary);
	}
});

test("helper-*.sock rejects unauthorized bearer tokens and registers authorized git credentials with Redactor", async () => {
	const root = makeTempRoot("hh-helper-sock-");
	const sockDir = join(root, "sock");
	const threadDir = join(root, "thr-helper");
	mkdirSync(sockDir, { recursive: true, mode: 0o700 });
	ensurePrivateDirectorySync(threadDir, { recursive: true });
	const runnerSocket = join(sockDir, "runner.sock");
	const hostId = "host_01J9MANT000000000000000952" as HostId;
	const threadId = "thr_01J9MANT000000000000000952" as ThreadId;
	const runnerInstanceId = "rnr_01J9MANT000000000000000952";
	const helperSock = helperSocketPath(runnerSocket, threadId);
	const expectedToken = createHelperBearerToken();
	const badToken = createHelperBearerToken();
	const brokerSecret = "hudson_git_pat_canary_445566";

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const scope = yield* Effect.scope;
				const redactor = yield* makeRedactor();
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: {
						runnerInstanceId,
						hostId,
						runnerVersion: "0.1.0",
					},
					init: {
						threadId,
						kind: "direct",
						role: "assistant",
						compactionProfile: "default",
						accessJson: JSON.stringify({ level: "workspace" }),
						hostId,
						placementEpoch: 1,
						placementState: "active",
						createdMs: 1_760_000_000_000,
					},
				});
				const commands = yield* makeCommandJournalService({
					journal,
					hostId,
					threadDir,
					redactor,
				});
				const blobs = yield* makeBlobStore({
					threadDir,
					connection: journal.connection,
					journal,
				});
				const ticketKey = new Uint8Array(32).fill(7);
				const spillDir = join(root, "broker-spill");
				mkdirSync(spillDir, { recursive: true, mode: 0o700 });
				const ledger = yield* makeBrokerLedger(":memory:");
				const brokerServer = yield* makeBrokerServer(
					ledger,
					{
						dispatch: (_identity, method) =>
							method === "git.credential"
								? Effect.succeed({
										result: {
											username: "x-access-token",
											password: brokerSecret,
										},
									})
								: Effect.succeed({ result: {} }),
						catalogueRevision: () => Effect.succeed("rev-1"),
					},
					{
						brokerEpoch: 1,
						ticketKey,
						spillDir,
					},
				);
				yield* brokerServer.listenUnix(join(sockDir, "broker.sock"));
				const ticket = issueBrokerSessionTicket(ticketKey, 1, threadId, runnerInstanceId, 1, {
					principal: "runner",
				});

				configureHelperMount(scope, { token: expectedToken, redactor });

				mountHelperSocket({
					workspace: root,
					assignmentWritePaths: undefined,
					executiveSeat: false,
					applyCoordination: () => Effect.die("not used"),
					deny: (toolName, message) =>
						new ToolExecutionError({ code: "denied", toolName, message }),
					ToolExecutionError,
					journal,
					commands,
					blobs,
					commandEnv: {},
					broker: {
						ask: (method) =>
							method === "broker.ensure"
								? Effect.succeed(Option.some({ ticket }))
								: Effect.succeed(Option.none()),
						call: () => Effect.die("not used"),
						threadId,
						runnerInstanceId,
						placementEpoch: () => 1,
						runnerSocket,
						scope,
					},
				});

				const badReply = yield* Effect.promise(() =>
					queryUnixSocket(helperSock, {
						op: "git.credential",
						token: badToken,
						host: "github.com",
					}),
				);
				expect(JSON.parse(badReply)).toEqual({ unavailable: true });

				const goodReply = yield* Effect.promise(() =>
					queryUnixSocket(helperSock, {
						op: "git.credential",
						token: expectedToken,
						host: "github.com",
					}),
				);
				expect(JSON.parse(goodReply)).toMatchObject({
					username: "x-access-token",
					password: brokerSecret,
				});
				expect(redactor.thread(`token=${brokerSecret}`)).not.toContain(brokerSecret);
			}),
		),
	);
});
