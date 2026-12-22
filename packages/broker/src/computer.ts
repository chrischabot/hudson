import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	BpCallOutcome,
	BpComputerCallParams,
	BpComputerCallResult,
	BpComputerResetParams,
	BpComputerStatusResult,
	BpComputerToolsResult,
} from "@hudson/protocol/bp";
import { constantTimeEqual, hmacSha256, randomBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { BP_UNKNOWN_COMPUTER_SCRIPT, type BrokerFault, brokerPreEffectFault } from "./errors.ts";
import type { SecretProviderService } from "./secrets.ts";

const COMPUTER_IDLE_EXPIRY_MS = 30 * 60_000;
const SECRET_PLACEHOLDER_RE = /\{\{secret:(sh_[0-7][0-9A-HJKMNP-TV-Z]{25})\}\}/gu;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

function isBinaryImageOrNonUtf8Payload(bytes: Uint8Array): boolean {
	if (bytes.byteLength >= 8) {
		if (
			bytes[0] === 0x89 &&
			bytes[1] === 0x50 &&
			bytes[2] === 0x4e &&
			bytes[3] === 0x47 &&
			bytes[4] === 0x0d &&
			bytes[5] === 0x0a &&
			bytes[6] === 0x1a &&
			bytes[7] === 0x0a
		) {
			return true;
		}
		if (
			bytes[0] === 0x52 &&
			bytes[1] === 0x49 &&
			bytes[2] === 0x46 &&
			bytes[3] === 0x46 &&
			bytes[8] === 0x57 &&
			bytes[9] === 0x45 &&
			bytes[10] === 0x42 &&
			bytes[11] === 0x50
		) {
			return true;
		}
	}
	if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return true;
	}
	if (
		bytes.byteLength >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38
	) {
		return true;
	}
	if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
		return true;
	}
	try {
		strictUtf8Decoder.decode(bytes);
		return false;
	} catch {
		return true;
	}
}

interface ComputerHelperAuth {
	readonly loginSession: string;
	readonly hostId: string;
	readonly epoch: number;
	readonly proofHex: string;
}

interface ComputerHelperTool {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Readonly<Record<string, unknown>>;
}

interface ComputerHelperPort {
	readonly host: string;
	readonly version: string;
	readonly surfaces: readonly string[];
	readonly state: "ready" | "not_installed" | "launch_failed" | "host_offline" | "needs_grant";
	readonly reason?: string;
	readonly auth: () => ComputerHelperAuth;
	readonly tools: () => Effect.Effect<readonly ComputerHelperTool[]>;
	readonly call: (
		threadId: string,
		tool: string,
		args: Readonly<Record<string, unknown>>,
	) => Effect.Effect<
		{ readonly result: BpCallOutcome; readonly body?: Uint8Array<ArrayBuffer> },
		{ readonly lostAfterSend: boolean; readonly message: string }
	>;
	readonly reset: (threadId: string) => Effect.Effect<void>;
}

export interface ComputerBridgeService {
	readonly status: (threadId: string) => Effect.Effect<typeof BpComputerStatusResult.Type>;
	readonly tools: (
		threadId: string,
		host?: string,
	) => Effect.Effect<typeof BpComputerToolsResult.Type>;
	readonly call: (
		params: typeof BpComputerCallParams.Type,
	) => Effect.Effect<
		{ readonly result: typeof BpComputerCallResult.Type; readonly body?: Uint8Array<ArrayBuffer> },
		BrokerFault
	>;
	readonly reset: (params: typeof BpComputerResetParams.Type) => Effect.Effect<void, BrokerFault>;
	readonly verifyHelperProof: (auth: ComputerHelperAuth) => boolean;
	readonly activeSessionCount: () => Effect.Effect<number>;
	readonly sweepIdleSessions: () => Effect.Effect<number>;
}

export class ComputerBridge extends Context.Service<ComputerBridge, ComputerBridgeService>()(
	"@hudson/broker/ComputerBridge",
) {}

function computeComputerHelperProof(
	secretKey: Uint8Array,
	loginSession: string,
	hostId: string,
	epoch: number,
): string {
	const data = textEncoder.encode(`hudson/codex-cu/v1:${loginSession}:${hostId}:${epoch}`);
	const mac = hmacSha256(secretKey, data);
	let hex = "";
	for (let i = 0; i < mac.byteLength; i++) {
		hex += (mac[i] ?? 0).toString(16).padStart(2, "0");
	}
	return hex;
}

const inMemoryHelperKeys = new WeakMap<ComputerHelperPort, Uint8Array>();

export function makeInMemoryComputerHelper(options?: {
	readonly host?: string;
	readonly loginSession?: string;
	readonly epoch?: number;
	readonly secretKey?: Uint8Array;
	readonly onCall?: (
		threadId: string,
		tool: string,
		args: Readonly<Record<string, unknown>>,
	) => Effect.Effect<
		{ readonly result: BpCallOutcome; readonly body?: Uint8Array<ArrayBuffer> },
		{ readonly lostAfterSend: boolean; readonly message: string }
	>;
}): ComputerHelperPort {
	const host = options?.host ?? "local";
	const loginSession = options?.loginSession ?? "gui-session-1";
	const epoch = options?.epoch ?? 1;
	const key = options?.secretKey ?? randomBytes(32);
	const proofHex = computeComputerHelperProof(key, loginSession, host, epoch);

	const port: ComputerHelperPort = {
		host,
		version: "hudson-macos-cu/1.0.0",
		surfaces: ["macos_gui", "js"],
		state: "ready",
		auth: () => ({ loginSession, hostId: host, epoch, proofHex }),
		tools: () =>
			Effect.succeed([
				{
					name: "js",
					description: "Execute raw JavaScript against the macOS desktop automation bridge",
					inputSchema: { type: "object", properties: { script: { type: "string" } } },
				},
				{
					name: "js_reset",
					description: "Reset the per-thread JavaScript desktop automation runtime",
					inputSchema: { type: "object", properties: {} },
				},
			]),
		call: (threadId, tool, args) => {
			if (options?.onCall) return options.onCall(threadId, tool, args);
			return Effect.succeed({
				result: {
					state: "completed" as const,
					content: [{ type: "text" as const, text: JSON.stringify({ tool, args }) }],
					structured: {
						tool,
						scriptBytes: typeof args.script === "string" ? args.script.length : 0,
					},
					isError: false,
					untrusted: false,
				},
			});
		},
		reset: () => Effect.void,
	};
	inMemoryHelperKeys.set(port, key);
	return port;
}

const MACOS_A11Y_JXA = `
const sys = Application("System Events");
const procs = sys.applicationProcesses.whose({ frontmost: true })();
if (procs.length === 0) {
  JSON.stringify({ frontmost: null, windows: [] });
} else {
  const proc = procs[0];
  const wins = proc.windows().slice(0, 8).map((w) => {
    let title = "";
    try { title = String(w.name()); } catch {}
    let pos = [0, 0];
    let size = [0, 0];
    try { pos = w.position(); } catch {}
    try { size = w.size(); } catch {}
    return { title, position: pos, size };
  });
  JSON.stringify({ frontmost: String(proc.name()), windows: wins });
}
`;

export function makeMacOsComputerHelper(options?: {
	readonly host?: string;
	readonly loginSession?: string;
	readonly epoch?: number;
	readonly secretKey?: Uint8Array;
	readonly timeoutMs?: number;
}): ComputerHelperPort {
	const host = options?.host ?? "local";
	const loginSession = options?.loginSession ?? `gui-${process.pid}`;
	const epoch = options?.epoch ?? 1;
	const key = options?.secretKey ?? randomBytes(32);
	const timeoutMs = options?.timeoutMs ?? 15_000;
	const proofHex = computeComputerHelperProof(key, loginSession, host, epoch);
	const isDarwin = process.platform === "darwin";
	const threadNamespaces = new Map<string, number>();

	const runSubprocess = (
		argv: readonly string[],
		stdinText?: string,
	): Effect.Effect<
		{ readonly exitCode: number; readonly stdout: string; readonly stderr: string },
		{ readonly lostAfterSend: boolean; readonly message: string }
	> =>
		Effect.tryPromise({
			try: async () => {
				// @guard:raw-spawn
				const proc = Bun.spawn([...argv], {
					stdin: stdinText !== undefined ? new Blob([stdinText]) : "ignore",
					stdout: "pipe",
					stderr: "pipe",
				});
				const timer = setTimeout(() => {
					try {
						proc.kill("SIGKILL");
					} catch {}
				}, timeoutMs);
				try {
					const [exitCode, stdout, stderr] = await Promise.all([
						proc.exited,
						new Response(proc.stdout).text(),
						new Response(proc.stderr).text(),
					]);
					return { exitCode, stdout, stderr };
				} finally {
					clearTimeout(timer);
				}
			},
			catch: (cause) => ({
				lostAfterSend: false,
				message: cause instanceof Error ? cause.message : String(cause),
			}),
		});

	const port: ComputerHelperPort = {
		host,
		version: "hudson-macos-cu/1.0.0",
		surfaces: isDarwin ? ["macos_gui", "js", "accessibility"] : [],
		state: isDarwin ? "ready" : "not_installed",
		...(isDarwin ? {} : { reason: "macOS ComputerBridge helper requires macOS." }),
		auth: () => ({ loginSession, hostId: host, epoch, proofHex }),
		tools: () =>
			Effect.succeed([
				{
					name: "js",
					description: "Execute JavaScript (JXA) against the macOS desktop automation bridge",
					inputSchema: { type: "object", properties: { script: { type: "string" } } },
				},
				{
					name: "js_reset",
					description: "Reset the per-thread JavaScript desktop automation runtime",
					inputSchema: { type: "object", properties: {} },
				},
				{
					name: "screenshot",
					description: "Capture the macOS display as PNG bytes",
					inputSchema: { type: "object", properties: {} },
				},
				{
					name: "accessibility_tree",
					description: "Inspect frontmost application windows via macOS Accessibility",
					inputSchema: { type: "object", properties: {} },
				},
			]),
		call: (threadId, tool, args) => {
			if (!isDarwin) {
				return Effect.fail({
					lostAfterSend: false,
					message: "macOS ComputerBridge requires macOS.",
				});
			}
			if (tool === "js_reset") {
				threadNamespaces.set(threadId, (threadNamespaces.get(threadId) ?? 0) + 1);
				return Effect.succeed({
					result: {
						state: "completed" as const,
						content: [{ type: "text" as const, text: "reset" }],
						structured: { epoch: threadNamespaces.get(threadId) ?? 1 },
						isError: false,
						untrusted: false,
					},
				});
			}
			if (tool === "screenshot") {
				return Effect.tryPromise({
					try: async () => {
						const dir = mkdtempSync(join(tmpdir(), "hudson-cu-shot-"));
						const filePath = join(dir, "screen.png");
						try {
							// @guard:raw-spawn
							const proc = Bun.spawn(["/usr/sbin/screencapture", "-x", "-t", "png", filePath], {
								stdin: "ignore",
								stdout: "pipe",
								stderr: "pipe",
							});
							const code = await proc.exited;
							if (code !== 0) {
								const errText = await new Response(proc.stderr).text();
								throw new Error(errText.trim() || `screencapture exited ${code}`);
							}
							const raw = readFileSync(filePath);
							const body = new Uint8Array(new ArrayBuffer(raw.byteLength));
							body.set(raw);
							return {
								result: {
									state: "completed" as const,
									content: [
										{ type: "text" as const, text: `Captured ${body.byteLength} bytes PNG` },
									],
									structured: { bytes: body.byteLength, mimeType: "image/png" },
									isError: false,
									untrusted: false,
								},
								body,
							};
						} finally {
							rmSync(dir, { recursive: true, force: true });
						}
					},
					catch: (cause) => ({
						lostAfterSend: false,
						message: cause instanceof Error ? cause.message : String(cause),
					}),
				});
			}
			if (tool === "accessibility_tree") {
				return runSubprocess(["/usr/bin/osascript", "-l", "JavaScript", "-"], MACOS_A11Y_JXA).pipe(
					Effect.map((res) => ({
						result: {
							state: "completed" as const,
							content: [
								{
									type: "text" as const,
									text: res.exitCode === 0 ? res.stdout.trim() : res.stderr.trim(),
								},
							],
							isError: res.exitCode !== 0,
							untrusted: true,
						},
					})),
				);
			}
			if (tool === "js") {
				const script = typeof args.script === "string" ? args.script : "";
				if (!script.trim()) {
					return Effect.fail({
						lostAfterSend: false,
						message: "js tool requires a non-empty script.",
					});
				}
				return runSubprocess(["/usr/bin/osascript", "-l", "JavaScript", "-"], script).pipe(
					Effect.map((res) => ({
						result: {
							state: "completed" as const,
							content: [
								{
									type: "text" as const,
									text: res.exitCode === 0 ? res.stdout.trim() : res.stderr.trim(),
								},
							],
							structured: { exitCode: res.exitCode },
							isError: res.exitCode !== 0,
							untrusted: false,
						},
					})),
				);
			}
			return Effect.fail({
				lostAfterSend: false,
				message: `Unsupported ComputerBridge tool: ${tool}`,
			});
		},
		reset: (threadId) =>
			Effect.sync(() => {
				threadNamespaces.delete(threadId);
			}),
	};
	inMemoryHelperKeys.set(port, key);
	return port;
}

interface ThreadComputerSession {
	readonly threadId: string;
	readonly semaphore: Semaphore.Semaphore;
	lastActiveAt: number;
}

export interface ComputerBridgeOptions {
	readonly helper?: ComputerHelperPort;
	readonly expectedLoginSession?: string;
	readonly expectedHostId?: string;
	readonly expectedEpoch?: number;
	readonly secretKey?: Uint8Array;
	readonly idleExpiryMs?: number;
}

export function makeComputerBridge(
	secrets: SecretProviderService,
	options?: ComputerBridgeOptions,
): Effect.Effect<ComputerBridgeService> {
	return Effect.gen(function* () {
		const idleExpiryMs = options?.idleExpiryMs ?? COMPUTER_IDLE_EXPIRY_MS;
		const secretKey =
			options?.secretKey ??
			(options?.helper ? inMemoryHelperKeys.get(options.helper) : undefined) ??
			randomBytes(32);
		const expectedLogin = options?.expectedLoginSession ?? "gui-session-1";
		const expectedHost = options?.expectedHostId ?? options?.helper?.host ?? "local";
		const expectedEpoch = options?.expectedEpoch ?? 1;
		const helper = options?.helper;

		const sessionsRef = yield* Ref.make(new Map<string, ThreadComputerSession>());

		const verifyHelperProof: ComputerBridgeService["verifyHelperProof"] = (auth) => {
			if (
				auth.loginSession !== expectedLogin ||
				auth.hostId !== expectedHost ||
				auth.epoch !== expectedEpoch
			) {
				return false;
			}
			const expected = computeComputerHelperProof(
				secretKey,
				auth.loginSession,
				auth.hostId,
				auth.epoch,
			);
			return constantTimeEqual(textEncoder.encode(expected), textEncoder.encode(auth.proofHex));
		};

		const getOrCreateSession = (threadId: string): Effect.Effect<ThreadComputerSession> =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const existing = (yield* Ref.get(sessionsRef)).get(threadId);
				if (existing && now - existing.lastActiveAt < idleExpiryMs) {
					existing.lastActiveAt = now;
					return existing;
				}
				if (existing && helper) {
					yield* helper.reset(threadId).pipe(Effect.ignore);
				}
				const sem = yield* Semaphore.make(1);
				const fresh: ThreadComputerSession = {
					threadId,
					semaphore: sem,
					lastActiveAt: now,
				};
				yield* Ref.update(sessionsRef, (m) => {
					const next = new Map(m);
					next.set(threadId, fresh);
					return next;
				});
				return fresh;
			});

		const sweepIdleSessions: ComputerBridgeService["sweepIdleSessions"] = () =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const expired: string[] = [];
				yield* Ref.update(sessionsRef, (m) => {
					const next = new Map(m);
					for (const [tid, sess] of next) {
						if (now - sess.lastActiveAt >= idleExpiryMs) {
							expired.push(tid);
							next.delete(tid);
						}
					}
					return next;
				});
				if (helper) {
					for (const tid of expired) {
						yield* helper.reset(tid).pipe(Effect.ignore);
					}
				}
				return expired.length;
			});

		const collectHandles = (value: unknown, out: Set<string>): void => {
			if (typeof value === "string") {
				for (const m of value.matchAll(SECRET_PLACEHOLDER_RE)) {
					if (m[1]) out.add(m[1]);
				}
			} else if (Array.isArray(value)) {
				for (const item of value) collectHandles(item, out);
			} else if (value && typeof value === "object") {
				for (const v of Object.values(value)) collectHandles(v, out);
			}
		};

		const substituteValue = (
			value: unknown,
			replacements: ReadonlyMap<string, string>,
		): unknown => {
			if (typeof value === "string") {
				return value.replace(
					SECRET_PLACEHOLDER_RE,
					(spelling) => replacements.get(spelling) ?? spelling,
				);
			}
			if (Array.isArray(value)) return value.map((item) => substituteValue(item, replacements));
			if (value && typeof value === "object") {
				const out: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(value)) {
					out[k] = substituteValue(v, replacements);
				}
				return out;
			}
			return value;
		};

		const redactValue = <T>(value: T, replacements: ReadonlyMap<string, string>): T => {
			if (replacements.size === 0) return value;
			const ordered = [...replacements]
				.filter(([, secret]) => secret.length > 0)
				.sort((a, b) => b[1].length - a[1].length);
			const walk = (node: unknown): unknown => {
				if (typeof node === "string") {
					let out = node;
					for (const [placeholder, secret] of ordered) {
						out = out.replaceAll(secret, placeholder);
					}
					return out;
				}
				if (Array.isArray(node)) return node.map(walk);
				if (node && typeof node === "object") {
					const record = node as Record<string, unknown>;
					if (record.type === "image" && typeof record.data === "string") {
						return node;
					}
					const out: Record<string, unknown> = {};
					for (const [k, v] of Object.entries(record)) {
						out[k] = walk(v);
					}
					return out;
				}
				return node;
			};
			return walk(value) as T;
		};

		const status: ComputerBridgeService["status"] = () =>
			Effect.sync(() => {
				if (!helper) {
					return {
						hosts: [
							{
								host: expectedHost,
								state: "not_installed" as const,
								reason: "macOS ComputerBridge helper is not installed on this host.",
							},
						],
					};
				}
				const authOk = verifyHelperProof(helper.auth());
				return {
					hosts: [
						{
							host: helper.host,
							state: authOk ? helper.state : ("needs_grant" as const),
							versions: { "hudson-macos-cu": helper.version },
							surfaces: [...helper.surfaces],
							...(helper.reason !== undefined ? { reason: helper.reason } : {}),
						},
					],
				};
			});

		const tools: ComputerBridgeService["tools"] = (_threadId, host) =>
			Effect.gen(function* () {
				if (!helper) {
					return {
						state: "not_installed" as const,
						host: host ?? expectedHost,
						reason: "macOS ComputerBridge helper is unavailable.",
					};
				}
				if (helper.state !== "ready") {
					return {
						state: helper.state,
						host: host ?? expectedHost,
						reason: helper.reason ?? "macOS ComputerBridge helper is unavailable.",
					};
				}
				if (!verifyHelperProof(helper.auth())) {
					return {
						state: "needs_grant" as const,
						host: helper.host,
						reason: "Helper login/host/epoch verification failed.",
					};
				}
				const list = yield* helper.tools();
				return {
					host: helper.host,
					tools: list.map((t) => ({
						name: t.name,
						description: t.description,
						inputSchema: t.inputSchema as Record<string, never>,
					})),
				};
			});

		const call: ComputerBridgeService["call"] = (params) =>
			Effect.gen(function* () {
				if (!helper) {
					return {
						result: {
							state: "not_installed" as const,
							host: params.host ?? expectedHost,
							reason: "macOS ComputerBridge helper is unavailable.",
						},
					};
				}
				if (helper.state !== "ready") {
					return {
						result: {
							state: helper.state,
							host: params.host ?? expectedHost,
							reason: helper.reason ?? "macOS ComputerBridge helper is unavailable.",
						},
					};
				}
				if (params.host && params.host !== helper.host && params.host !== "local") {
					return yield* Effect.fail(brokerPreEffectFault("not_in_view", { host: params.host }));
				}
				if (!verifyHelperProof(helper.auth())) {
					return yield* Effect.fail(
						brokerPreEffectFault("not_authenticated", { reason: "computer_helper_proof_invalid" }),
					);
				}

				const session = yield* getOrCreateSession(params.threadId);
				return yield* session.semaphore.withPermits(1)(
					Effect.gen(function* () {
						const handles = new Set<string>();
						collectHandles(params.args, handles);
						const replacements = new Map<string, string>();
						for (const handle of handles) {
							yield* secrets
								.withResolvedSecret(
									{ handle, purpose: "command", threadId: params.threadId },
									(secret) =>
										Effect.sync(() => {
											replacements.set(
												`{{secret:${handle}}}`,
												textDecoder.decode(Redacted.value(secret)),
											);
										}),
								)
								.pipe(
									Effect.mapError((err) =>
										brokerPreEffectFault(
											err.code === "permission_denied" || err.code === "auth_denied"
												? "denied"
												: err.code === "no_item"
													? "not_found"
													: "unavailable",
											{ reason: err.code },
											err.message,
										),
									),
								);
						}

						// invariant(03-host-broker §174): byte-exact script & binary passthrough with declared handle substitution only
						const substitutedArgs =
							replacements.size > 0
								? (substituteValue(params.args, replacements) as Readonly<Record<string, unknown>>)
								: params.args;

						const outcome = yield* Effect.result(
							helper.call(params.threadId, params.tool, substitutedArgs),
						);

						const now = yield* Clock.currentTimeMillis;
						session.lastActiveAt = now;

						if (outcome._tag === "Failure") {
							if (outcome.failure.lostAfterSend) {
								return { result: BP_UNKNOWN_COMPUTER_SCRIPT };
							}
							return {
								result: {
									state: "failed" as const,
									errorClass: "unavailable" as const,
									message: redactValue(outcome.failure.message, replacements),
								},
							};
						}

						const rawResult = outcome.success.result;
						const rawBody = outcome.success.body;
						const redactedResult = redactValue(rawResult, replacements);
						const redactedBody =
							rawBody && replacements.size > 0 && !isBinaryImageOrNonUtf8Payload(rawBody)
								? (() => {
										const enc = textEncoder.encode(
											redactValue(textDecoder.decode(rawBody), replacements),
										);
										const copy = new Uint8Array(new ArrayBuffer(enc.byteLength));
										copy.set(enc);
										return copy;
									})()
								: rawBody;
						return redactedBody !== undefined
							? { result: redactedResult, body: redactedBody }
							: { result: redactedResult };
					}),
				);
			});

		const reset: ComputerBridgeService["reset"] = (params) =>
			Effect.gen(function* () {
				if (!helper) return;
				if (params.host && params.host !== helper.host && params.host !== "local") {
					return yield* Effect.fail(brokerPreEffectFault("not_in_view", { host: params.host }));
				}
				const session = yield* getOrCreateSession(params.threadId);
				yield* session.semaphore.withPermits(1)(helper.reset(params.threadId));
			});

		const activeSessionCount: ComputerBridgeService["activeSessionCount"] = () =>
			Ref.get(sessionsRef).pipe(Effect.map((m) => m.size));

		return {
			status,
			tools,
			call,
			reset,
			verifyHelperProof,
			activeSessionCount,
			sweepIdleSessions,
		} satisfies ComputerBridgeService;
	});
}
