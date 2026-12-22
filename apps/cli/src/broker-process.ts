import { Database } from "bun:sqlite";
import { closeSync, constants, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadBundledSkills, readSkillDirectory } from "@hudson/agent/skills";
import {
	type BrokerRuntime,
	brokerPreEffectFault,
	type CapabilitiesOptions,
	type McpCoverageObservation,
	makeBrokerRuntime,
	makeMacOsComputerHelper,
	startUnixBrowseSidecarOnUse,
} from "@hudson/broker";
import { brokerAuthoritySql, isBrokerTicketPrincipal } from "@hudson/host/broker-authority";
import { readUplinkConfig } from "@hudson/host/enrollment";
import { resolveHostLayout } from "@hudson/host/layout";
import { BpMcpServerEntry } from "@hudson/protocol/bp";
import { randomBytes } from "@hudson/protocol/crypto";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import {
	atomicPublishSync,
	ensurePrivateDirectorySync,
	openPrivateFileSync,
} from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { deliverHostCoverage, reportingFirstFailure } from "./host-coverage.ts";

type SkillTree = Effect.Success<ReturnType<typeof loadBundledSkills>>[number];

const manifestOf = (tree: SkillTree, source?: string) => ({
	name: tree.record.name,
	description: tree.record.frontmatter.description,
	body: tree.record.body,
	files: Object.fromEntries(
		[...tree.files]
			.filter(([path]) => path !== "SKILL.md")
			.map(([path, bytes]) => [path, new TextDecoder().decode(bytes)]),
	),
	...(source !== undefined ? { source } : {}),
	...(tree.tools.length > 0
		? {
				tools: tree.tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters,
					script: tool.script,
					...(tool.engine !== undefined ? { engine: tool.engine } : {}),
					...(tool.outputSchema !== undefined ? { output_schema: tool.outputSchema } : {}),
				})),
			}
		: {}),
});

const seedBundledSkills = (broker: BrokerRuntime) =>
	Effect.gen(function* () {
		const trees = yield* loadBundledSkills();
		yield* broker.catalogue.seedBundledSkills(trees.map((tree) => manifestOf(tree)));
	});

const readOwnerSkill = (path: string) =>
	readSkillDirectory(path, "owner", "owner").pipe(
		Effect.map((tree) => ({
			manifest: manifestOf(tree, path),
			diagnostics: tree.record.diagnostics,
		})),
		Effect.mapError((error) =>
			brokerPreEffectFault("invalid", { reason: "skill_unreadable", path }, error.message),
		),
	);

const OwnerServerConfig = Schema.fromJsonString(
	Schema.Struct({ entry: BpMcpServerEntry, group: Schema.optionalKey(Schema.String) }),
);
const decodeOwnerServer = Schema.decodeUnknownOption(OwnerServerConfig);

const ownerServers = (db: Database) => () => {
	const servers = new Map<string, { entry: BpMcpServerEntry; grant?: string }>();
	for (const row of db
		.query<{ name: string; config_json: string }, []>(
			"SELECT name, config_json FROM capability_records WHERE type = 'mcp_server' AND enabled = 1",
		)
		.all()) {
		const config = decodeOwnerServer(row.config_json);
		if (Option.isSome(config))
			servers.set(row.name, {
				entry: { ...config.value.entry, name: row.name },
				...(config.value.group !== undefined ? { grant: `group:${config.value.group}` } : {}),
			});
	}
	return { servers };
};

interface BrokerProcessIo {
	readonly web?: Pick<CapabilitiesOptions, "allowLocalWeb" | "resolveDns" | "fetchImpl">;
	readonly stdin: ReadableStream<Uint8Array> | Uint8Array | string;
	readonly stdout: (chunk: string) => void;
	readonly stderr: (chunk: string) => void;
	readonly env: NodeJS.ProcessEnv;
}

const processIo = (): BrokerProcessIo => ({
	stdin: Bun.stdin.stream(),
	stdout: (chunk) => process.stdout.write(chunk),
	stderr: (chunk) => process.stderr.write(chunk),
	env: process.env,
});

const ControlFrame = Schema.fromJsonString(
	Schema.Struct({ type: Schema.Literals(["stop", "status"]) }),
);
const decodeControl = Schema.decodeUnknownOption(ControlFrame);

const readControl = async (
	stdin: BrokerProcessIo["stdin"],
	onLine: (line: string) => void,
	stopped: AbortSignal,
) => {
	const reader = (
		stdin instanceof ReadableStream
			? stdin
			: new Blob([typeof stdin === "string" ? stdin : Uint8Array.from(stdin)]).stream()
	).getReader();
	const cancel = () => void reader.cancel().catch(() => undefined);
	stopped.addEventListener("abort", cancel, { once: true });
	const decoder = new TextDecoder();
	let buffered = "";
	const pump = async () => {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			buffered += decoder.decode(next.value, { stream: true });
			let newline = buffered.indexOf("\n");
			while (newline >= 0) {
				const line = buffered.slice(0, newline).trim();
				buffered = buffered.slice(newline + 1);
				if (line.length > 0) onLine(line);
				newline = buffered.indexOf("\n");
			}
		}
		if (buffered.trim().length > 0) onLine(buffered.trim());
	};
	await pump().catch(() => undefined);
	stopped.removeEventListener("abort", cancel);
};

const divertConsole = () => {
	const saved = { log: console.log, info: console.info, debug: console.debug };
	console.log = console.error;
	console.info = console.error;
	console.debug = console.error;
	return () => Object.assign(console, saved);
};

const parsePositiveMs = (raw: string | undefined, fallback: number) => {
	if (!raw) return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 50 ? Math.floor(parsed) : fallback;
};

const discoverCoverageAccounts = (home: string, db: Database): readonly string[] => {
	const accounts = new Set<string>();
	const uplink = readUplinkConfig(resolveHostLayout(home));
	if (uplink?.accountId.startsWith("acct_")) accounts.add(uplink.accountId);
	try {
		for (const row of db
			.query<{ account_id: string }, []>(
				"SELECT DISTINCT account_id FROM threads WHERE account_id LIKE 'acct_%'",
			)
			.all()) {
			accounts.add(row.account_id);
		}
		for (const row of db
			.query<{ key: string }, []>("SELECT key FROM kv WHERE key LIKE 'mission_network:acct_%'")
			.all()) {
			accounts.add(row.key.slice("mission_network:".length));
		}
		const local = db
			.query<{ value_json: string }, []>(
				"SELECT value_json FROM kv WHERE key = 'local_membership:state'",
			)
			.get();
		if (local) {
			const parsed = JSON.parse(local.value_json) as { account?: unknown };
			if (typeof parsed.account === "string" && parsed.account.startsWith("acct_")) {
				accounts.add(parsed.account);
			}
		}
	} catch {}
	return [...accounts];
};

const makeHostCoverageReporter = (home: string, db: Database, io: BrokerProcessIo) =>
	reportingFirstFailure(
		"MCP",
		(observation: McpCoverageObservation) =>
			deliverHostCoverage(home, discoverCoverageAccounts(home, db), observation),
		io.stderr,
	);

export async function runSupervisedBroker(signal: AbortSignal, io: BrokerProcessIo = processIo()) {
	const line = (event: Record<string, unknown>) => io.stdout(`${JSON.stringify(event)}\n`);
	const home = io.env.HUDSON_HOME,
		ticket = io.env.HUDSON_BROKER_TICKET_KEY,
		socket = io.env.HUDSON_BROKER_SOCKET,
		epoch = Number(io.env.HUDSON_BROKER_EPOCH);
	if (
		!home ||
		!ticket ||
		!/^[0-9a-f]{64}$/.test(ticket) ||
		socket !== join(home, "broker.sock") ||
		!Number.isSafeInteger(epoch) ||
		epoch < 1
	) {
		io.stderr(
			"The broker needs its supervisor launch configuration: HUDSON_HOME, HUDSON_BROKER_SOCKET at $HUDSON_HOME/broker.sock, a 64-hex-digit HUDSON_BROKER_TICKET_KEY and a positive HUDSON_BROKER_EPOCH.\n",
		);
		return processExitCodes.incompatible;
	}
	delete io.env.HUDSON_BROKER_TICKET_KEY;
	const restoreConsole = divertConsole();
	const stop = new AbortController();
	const forward = () => stop.abort();
	signal.addEventListener("abort", forward, { once: true });
	let status: number = processExitCodes.clean;
	let key: Uint8Array<ArrayBuffer> | undefined;
	let computerKey: Uint8Array<ArrayBuffer> | undefined;
	let db: Database | undefined;
	let control: Promise<void> | undefined;
	try {
		const dir = join(home, "broker");
		ensurePrivateDirectorySync(dir, { recursive: true });
		const keyPath = join(dir, "master.key");
		if (!existsSync(keyPath)) atomicPublishSync(keyPath, randomBytes(32));
		const fd = openPrivateFileSync(keyPath, constants.O_RDONLY, dir);
		try {
			key = Uint8Array.from(readFileSync(fd));
		} finally {
			closeSync(fd);
		}
		if (key.length !== 32) throw new Error("Invalid broker master key.");
		const masterKey = key;
		const hostDb = new Database(join(home, "host.sqlite"), { readonly: true });
		db = hostDb;
		const healthIntervalMs = parsePositiveMs(io.env.HUDSON_BROKER_HEALTH_INTERVAL_MS, 15_000);
		const probeTimeoutMs = parsePositiveMs(io.env.HUDSON_BROKER_PROBE_TIMEOUT_MS, 5_000);
		const syncRetryMs = parsePositiveMs(io.env.HUDSON_BROKER_SYNC_RETRY_MS, 30_000);
		const connectTimeoutMs = parsePositiveMs(io.env.HUDSON_BROKER_CONNECT_TIMEOUT_MS, 10_000);
		const allowPrivateMcpUrls = io.env.HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS === "1";
		const sttEndpoint = io.env.HUDSON_STT_ENDPOINT?.trim();
		const sttModel = io.env.HUDSON_STT_MODEL?.trim();
		const sttAllowLocal = io.env.HUDSON_STT_ALLOW_LOCAL === "1";
		const whisperBinary = io.env.HUDSON_WHISPER_BIN?.trim();
		const whisperModelPath = io.env.HUDSON_WHISPER_MODEL?.trim();
		const sttConfig =
			sttEndpoint || (whisperBinary && whisperModelPath)
				? {
						...(sttEndpoint ? { endpointUrl: sttEndpoint } : {}),
						...(sttModel ? { model: sttModel } : {}),
						...(sttAllowLocal ? { allowLocal: true } : {}),
						...(whisperBinary ? { whisperBinary } : {}),
						...(whisperModelPath ? { whisperModelPath } : {}),
					}
				: undefined;
		const onCoverage = makeHostCoverageReporter(home, hostDb, io);
		const parent = process.ppid;
		const computerHost = io.env.HUDSON_HOST_ID?.trim() || "local";
		const computerSession = io.env.HUDSON_LOGIN_SESSION?.trim() || `gui-${process.pid}`;
		const computerSecretHex = io.env.HUDSON_COMPUTER_SECRET_KEY?.trim();
		computerKey =
			computerSecretHex && /^[0-9a-f]{64}$/i.test(computerSecretHex)
				? Uint8Array.from(Buffer.from(computerSecretHex, "hex"))
				: randomBytes(32);
		delete io.env.HUDSON_COMPUTER_SECRET_KEY;
		const computerConfig =
			process.platform === "darwin" && io.env.HUDSON_COMPUTER_DISABLE !== "1"
				? {
						helper: makeMacOsComputerHelper({
							host: computerHost,
							loginSession: computerSession,
							epoch,
							secretKey: computerKey,
						}),
						secretKey: computerKey,
						expectedHostId: computerHost,
						expectedLoginSession: computerSession,
						expectedEpoch: epoch,
					}
				: undefined;
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const broker = yield* makeBrokerRuntime({
						browser: {
							sidecar: yield* startUnixBrowseSidecarOnUse({
								socketPath: join(dir, "browse.sock"),
								dataDir: join(dir, "browse"),
								...(io.env.HUDSON_BROWSE_EXTENSION_PORT?.trim() ? {} : { extensionPort: "auto" }),
							}),
						},
						...(computerConfig ? { computer: computerConfig } : {}),
						dataDir: dir,
						masterKey,
						mcp: {
							ownerServers: ownerServers(hostDb),
							onCoverage,
							connectTimeoutMs,
							ownerSyncRetryMs: syncRetryMs,
							healthProbeTimeoutMs: probeTimeoutMs,
							...(allowPrivateMcpUrls ? { allowPrivateMcpUrls: true } : {}),
						},
						capabilities: { ...io.web, ...(sttConfig ? { stt: sttConfig } : {}) },
						catalogue: { readOwnerSkill },
						ticketKey: Uint8Array.from(Buffer.from(ticket, "hex")),
						brokerEpoch: epoch,
						server: {
							verifyPlacementEpoch: (peer) =>
								Effect.sync(() => {
									if (parent !== process.ppid) return false;
									if (peer.threadId === "host" && peer.principal === "host") return true;
									if (peer.principal !== undefined && !isBrokerTicketPrincipal(peer.principal)) {
										return false;
									}
									return !!hostDb
										.query(brokerAuthoritySql(peer.principal))
										.get(peer.threadId, peer.runnerInstanceId, peer.placementEpoch ?? 0);
								}).pipe(Effect.catchDefect(() => Effect.succeed(false))),
						},
					});
					yield* seedBundledSkills(broker);
					const syncOwnerServers = broker.mcp.syncOwnerServers();
					const checkHealth = broker.mcp.checkOwnerServersHealth();
					yield* broker.server.listenUnix(socket);
					yield* syncOwnerServers;
					const readyAtMs = Date.now();
					const facts = {
						socket,
						epoch,
						methods: broker.server.methodCount,
						pid: process.pid,
					};
					line({ event: "ready", ...facts });
					control = readControl(
						io.stdin,
						(text) => {
							const frame = decodeControl(text);
							if (Option.isNone(frame))
								line({
									event: "error",
									message: 'Control frames are JSON lines {"type":"stop"} or {"type":"status"}.',
								});
							else if (frame.value.type === "stop") stop.abort();
							else line({ event: "status", ...facts, uptimeMs: Date.now() - readyAtMs });
						},
						stop.signal,
					);
					const syncTicks = Math.max(1, Math.min(10, Math.round(syncRetryMs / 100)));
					const healthTicks = Math.max(1, Math.round(healthIntervalMs / 100));
					for (let tick = 1; !stop.signal.aborted && process.ppid === parent; tick++) {
						if (tick % syncTicks === 0) yield* syncOwnerServers;
						if (tick % healthTicks === 0) yield* checkHealth;
						yield* Effect.sleep(100);
					}
				}),
			),
		);
	} catch (error) {
		io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
		status = processExitCodes.failed;
	} finally {
		signal.removeEventListener("abort", forward);
		stop.abort();
		await control;
		key?.fill(0);
		computerKey?.fill(0);
		db?.close();
		restoreConsole();
	}
	line({ event: "stopped", status });
	return status;
}
