import { accessSync, constants, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { type BrokerFault, brokerFault, brokerPreEffectFault, makeRecordId } from "../errors.ts";
import type { PageEvidence } from "../page-facts.ts";
import {
	type BrowserRouteKind,
	MV3_EXTENSION_PROTOCOL_VERSION,
	type SidecarDriverPort,
	type SidecarVersionInfo,
	textDecoder,
} from "./types.ts";
import {
	extractEvalPayload,
	extractToolText,
	INSPECT_PAGE_EVIDENCE_EXPR,
	mapFillSecretRole,
	mapSidecarHttpStatus,
	wireTabId,
} from "./wire.ts";

export function findHudsonBrowseBinary(explicit?: string): string | undefined {
	const repoRoot = resolve(import.meta.dir, "../../../..");
	const candidates = [
		explicit,
		process.env.HUDSON_BROWSE_BIN,
		join(dirname(process.execPath), "hudson-browse"),
		join(repoRoot, "native", "browse", "target", "release", "hudson-browse"),
		join(repoRoot, "native", "browse", "target", "debug", "hudson-browse"),
	];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {}
	}
	return undefined;
}

function readRelayTokenSync(dataDir: string): string | undefined {
	try {
		const raw = readFileSync(join(dataDir, "relay-token"), "utf8").trim();
		return raw.length > 0 ? raw : undefined;
	} catch {
		return undefined;
	}
}

export function connectUnixBrowseSidecar(options: {
	readonly socketPath: string;
	readonly dataDir: string;
	readonly pid?: number;
	readonly onClose?: () => Promise<void>;
}): Effect.Effect<SidecarDriverPort, BrokerFault> {
	return Effect.gen(function* () {
		const resolvedDataDir = yield* Effect.try({
			try: () => realpathSync(options.dataDir),
			catch: (cause) => brokerFault("unavailable", { reason: "sidecar_dir_failed" }, { cause }),
		});
		const resolvedSocketPath = yield* Effect.try({
			try: () => join(realpathSync(dirname(options.socketPath)), basename(options.socketPath)),
			catch: (cause) => brokerFault("unavailable", { reason: "sidecar_socket_failed" }, { cause }),
		});

		const readBearer = (): Effect.Effect<string, BrokerFault> =>
			Effect.try({
				try: () => {
					const token = readRelayTokenSync(resolvedDataDir);
					if (!token) {
						throw new Error(`Missing relay-token in ${resolvedDataDir}`);
					}
					return token;
				},
				catch: (cause) =>
					brokerFault(
						"unavailable",
						{ reason: "sidecar_relay_token_missing", dataDir: resolvedDataDir },
						{ message: String(cause), cause },
					),
			});

		const sendUnix = (
			method: "GET" | "POST",
			path: string,
			body?: unknown,
			requireAuth = true,
		): Effect.Effect<
			{ readonly status: number; readonly ok: boolean; readonly data: unknown },
			BrokerFault
		> =>
			Effect.gen(function* () {
				const bearer = requireAuth ? yield* readBearer() : undefined;
				return yield* Effect.tryPromise({
					try: async () => {
						const res = await fetch(`http://localhost${path}`, {
							unix: resolvedSocketPath,
							method,
							headers: {
								Host: "localhost",
								...(bearer !== undefined ? { Authorization: `Bearer ${bearer}` } : {}),
								...(body !== undefined ? { "Content-Type": "application/json" } : {}),
							},
							...(body !== undefined ? { body: JSON.stringify(body) } : {}),
						});
						const text = await res.text();
						let parsed: unknown = {};
						if (text.length > 0) {
							try {
								parsed = JSON.parse(text) as unknown;
							} catch {
								parsed = { raw: text };
							}
						}
						return { status: res.status, ok: res.ok, data: parsed };
					},
					catch: (cause) =>
						brokerFault("unavailable", { reason: "sidecar_rpc_failed", path }, { cause }),
				});
			});

		let versionInfo: SidecarVersionInfo | undefined;
		for (let attempt = 0; attempt < 40; attempt++) {
			const probe = yield* Effect.result(sendUnix("GET", "/version", undefined, false));
			if (probe._tag === "Success" && probe.success.ok) {
				const raw = probe.success.data as Record<string, unknown>;
				const extProto =
					raw.extensionProtocol && typeof raw.extensionProtocol === "object"
						? (raw.extensionProtocol as Record<string, unknown>)
						: undefined;
				versionInfo = {
					version: typeof raw.version === "string" ? raw.version : "0.1.5",
					...(typeof raw.buildId === "string" ? { buildId: raw.buildId } : {}),
					instanceId:
						typeof raw.instanceId === "string"
							? raw.instanceId
							: makeRecordId("brw", String(options.pid ?? process.pid)),
					pid: typeof raw.pid === "number" ? raw.pid : (options.pid ?? process.pid),
					extensionProtocol: {
						min: typeof extProto?.min === "number" ? extProto.min : 3,
						version:
							typeof extProto?.version === "number"
								? extProto.version
								: MV3_EXTENSION_PROTOCOL_VERSION,
					},
				};
				break;
			}
			yield* Effect.sleep(Duration.millis(50));
		}
		if (!versionInfo) {
			return yield* Effect.fail(brokerFault("unavailable", { reason: "sidecar_startup_timeout" }));
		}
		yield* readBearer();
		const capturedVersion = versionInfo;

		const connectedDrivers = new Map<
			string,
			{ readonly browserId: string; readonly key: string; readonly profileDir?: string }
		>();
		const connectingDrivers = new Map<
			string,
			Promise<{ readonly browserId: string; readonly key: string; readonly profileDir?: string }>
		>();

		const normalizeWireDriverKey = (rawKey: string): string => {
			const trimmed = rawKey.trim();
			if (trimmed.startsWith("driver:")) return trimmed;
			return `driver:cdp:${trimmed}`;
		};

		const disconnectDriver: NonNullable<SidecarDriverPort["disconnectDriver"]> = (driverKey) =>
			Effect.gen(function* () {
				const wireKey = normalizeWireDriverKey(driverKey);
				const existing = connectedDrivers.get(wireKey);
				if (!existing) return;
				connectedDrivers.delete(wireKey);
				yield* sendUnix("POST", "/drivers/disconnect", {
					browser: existing.browserId,
					quit: true,
				}).pipe(Effect.ignore);
			});

		const ensureRouteDriver = (
			route: BrowserRouteKind,
			driverKey: string,
			profileDir?: string,
		): Effect.Effect<string | undefined, BrokerFault> =>
			Effect.gen(function* () {
				if (route !== "isolated" && route !== "profile") {
					return undefined;
				}
				const wireKey = normalizeWireDriverKey(driverKey);
				const existing = connectedDrivers.get(wireKey);
				if (existing) {
					if (existing.profileDir === profileDir) {
						return existing.browserId;
					}
					yield* disconnectDriver(wireKey);
				}
				const inflight = connectingDrivers.get(wireKey);
				if (inflight) {
					const settled = yield* Effect.tryPromise({
						try: () => inflight,
						catch: (cause) =>
							cause instanceof Error && cause.name === "BrokerFault"
								? (cause as BrokerFault)
								: brokerFault(
										"unavailable",
										{ reason: "driver_connect_failed", driverKey: wireKey },
										{ message: String(cause), cause },
									),
					});
					return settled.browserId;
				}
				const driverName = wireKey.replace(/^driver:cdp:/u, "").replace(/[^A-Za-z0-9_-]/gu, "-");
				const connectPayload: Record<string, unknown> = {
					protocol: "cdp",
					mode: "headless",
					key: wireKey,
					name: driverName.length > 0 ? driverName : "isolated",
					...(profileDir !== undefined ? { userDataDir: profileDir } : {}),
				};
				const connectPromise = Effect.runPromise(
					sendUnix("POST", "/drivers/connect", connectPayload).pipe(
						Effect.flatMap((res) => {
							if (!res.ok) {
								const errObj =
									res.data && typeof res.data === "object"
										? (res.data as { error?: unknown; code?: unknown })
										: undefined;
								const msg =
									typeof errObj?.error === "string"
										? errObj.error
										: `Sidecar /drivers/connect failed with HTTP ${res.status}`;
								return Effect.fail(
									brokerFault(
										mapSidecarHttpStatus(res.status),
										{
											status: res.status,
											driverKey: wireKey,
											reason:
												typeof errObj?.code === "string" ? errObj.code : "driver_connect_failed",
										},
										{ message: msg },
									),
								);
							}
							const data =
								res.data && typeof res.data === "object"
									? (res.data as {
											browser?: { id?: unknown; key?: unknown };
											driver?: unknown;
										})
									: undefined;
							const browserId =
								typeof data?.browser?.id === "string" && data.browser.id.length > 0
									? data.browser.id
									: typeof data?.driver === "string" && data.driver.length > 0
										? data.driver
										: typeof data?.browser?.key === "string" && data.browser.key.length > 0
											? data.browser.key
											: wireKey;
							const entry = {
								browserId,
								key: wireKey,
								...(profileDir !== undefined ? { profileDir } : {}),
							};
							connectedDrivers.set(wireKey, entry);
							return Effect.succeed(entry);
						}),
					),
				);
				connectingDrivers.set(wireKey, connectPromise);
				const entry = yield* Effect.tryPromise({
					try: () => connectPromise,
					catch: (cause) =>
						cause instanceof Error && cause.name === "BrokerFault"
							? (cause as BrokerFault)
							: brokerFault(
									"unavailable",
									{ reason: "driver_connect_failed", driverKey: wireKey },
									{ message: String(cause), cause },
								),
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							if (connectingDrivers.get(wireKey) === connectPromise) {
								connectingDrivers.delete(wireKey);
							}
						}),
					),
				);
				return entry.browserId;
			});

		const invokeTool: SidecarDriverPort["invokeTool"] = (req) =>
			Effect.gen(function* () {
				const wireArgs: Record<string, unknown> = { ...req.args };
				if (req.tool === "tabs") {
					if (wireArgs.tab !== undefined) {
						const wt = wireTabId(String(wireArgs.tab));
						if (wt !== undefined) wireArgs.tab = wt;
					}
					if (Array.isArray(wireArgs.tabs)) {
						wireArgs.tabs = wireArgs.tabs.map((t) => wireTabId(String(t)) ?? t);
					}
					if (wireArgs.windowOf !== undefined) {
						const ww = wireTabId(String(wireArgs.windowOf));
						if (ww !== undefined) wireArgs.windowOf = ww;
					}
				} else {
					const wt = wireTabId(req.tabId);
					if (wt !== undefined) {
						wireArgs.tab = wt;
					}
				}

				const needsManagedDriver =
					(req.route === "isolated" || req.route === "profile") &&
					(req.driverKey !== undefined ||
						(req.tool === "tabs" && wireArgs.action === "new") ||
						(req.tool === "navigate" && wireArgs.tab === undefined));
				const effectiveDriverKey =
					req.driverKey ??
					(req.route === "profile" && req.profileDir
						? `driver:cdp:profile:${req.profileDir}`
						: "driver:cdp:isolated:default");
				const driverId = needsManagedDriver
					? yield* ensureRouteDriver(req.route, effectiveDriverKey, req.profileDir)
					: undefined;

				// invariant(03-host-broker §175): never allow caller-supplied browser driver override on managed isolated/profile routes
				if (req.route === "isolated" || req.route === "profile") {
					delete wireArgs.browser;
				}
				if (
					driverId !== undefined &&
					((req.tool === "tabs" && wireArgs.action === "new") ||
						(req.tool === "navigate" && wireArgs.tab === undefined))
				) {
					wireArgs.browser = driverId;
				}

				const res = yield* sendUnix("POST", "/tools/call", {
					name: req.tool,
					arguments: wireArgs,
					...(driverId !== undefined ? { driver: driverId } : {}),
				});
				if (!res.ok) {
					const errObj =
						res.data && typeof res.data === "object"
							? (res.data as { error?: unknown; code?: unknown })
							: undefined;
					const msg =
						typeof errObj?.error === "string"
							? errObj.error
							: `Sidecar tool '${req.tool}' failed with HTTP ${res.status}`;
					return yield* Effect.fail(
						brokerFault(
							mapSidecarHttpStatus(res.status),
							{
								status: res.status,
								tool: req.tool,
								...(typeof errObj?.code === "string" ? { reason: errObj.code } : {}),
							},
							{ message: msg },
						),
					);
				}
				const outObj =
					res.data && typeof res.data === "object"
						? (res.data as Record<string, unknown>)
						: undefined;
				const structured =
					outObj?.structuredContent && typeof outObj.structuredContent === "object"
						? (outObj.structuredContent as Record<string, unknown>)
						: undefined;
				const url =
					typeof structured?.url === "string"
						? structured.url
						: typeof outObj?.url === "string"
							? outObj.url
							: undefined;
				const title =
					typeof structured?.title === "string"
						? structured.title
						: typeof outObj?.title === "string"
							? outObj.title
							: undefined;
				const text = extractToolText(res.data);
				return {
					output: res.data,
					...(text !== undefined ? { text } : {}),
					...(url !== undefined ? { url } : {}),
					...(title !== undefined ? { title } : {}),
					...(req.tool === "navigate" && !outObj?.isError ? { navigated: true } : {}),
					isError: Boolean(outObj?.isError),
				};
			});

		const inspectPageEvidence: NonNullable<SidecarDriverPort["inspectPageEvidence"]> = (tabId) =>
			sendUnix("POST", "/tools/call", {
				name: "eval",
				arguments: { tab: wireTabId(tabId) ?? tabId, expression: INSPECT_PAGE_EVIDENCE_EXPR },
			}).pipe(
				Effect.map((res): PageEvidence | undefined => {
					if (!res.ok) return undefined;
					const candidate = extractEvalPayload(res.data);
					if (!candidate || !Array.isArray(candidate.controls)) return undefined;
					const controls = candidate.controls.filter((c): c is string => typeof c === "string");
					const fields = new Map<string, string>();
					if (candidate.fields && typeof candidate.fields === "object") {
						for (const [k, v] of Object.entries(candidate.fields as Record<string, unknown>)) {
							if (typeof v === "string") fields.set(k, v);
						}
					}
					return { controls, fields };
				}),
				Effect.orElseSucceed(() => undefined),
			);

		const getTabOrigin: NonNullable<SidecarDriverPort["getTabOrigin"]> = (tabId) =>
			sendUnix("POST", "/tools/call", {
				name: "eval",
				arguments: {
					tab: wireTabId(tabId) ?? tabId,
					expression: "({ href: location.href, origin: location.origin })",
				},
			}).pipe(
				Effect.map((res) => {
					if (!res.ok) return undefined;
					const inner = extractEvalPayload(res.data);
					if (!inner) return undefined;
					const pageUrl = typeof inner.href === "string" ? inner.href : undefined;
					const frameOrigin = typeof inner.origin === "string" ? inner.origin : undefined;
					if (!pageUrl && !frameOrigin) return undefined;
					return {
						...(pageUrl !== undefined ? { pageUrl } : {}),
						...(frameOrigin !== undefined ? { frameOrigin } : {}),
					};
				}),
				Effect.orElseSucceed(() => undefined),
			);

		const privateFill: SidecarDriverPort["privateFill"] = (req) =>
			Effect.gen(function* () {
				const bearer = yield* readBearer();
				const payload = {
					tab: wireTabId(req.tabId) ?? req.tabId,
					expectedOrigin: req.expectedOrigin,
					kind: req.kind,
					fields: req.fields.map((f) => ({
						role: mapFillSecretRole(f.role),
						value: textDecoder.decode(f.bytes),
						...(f.selector !== undefined ? { selector: f.selector } : {}),
					})),
					submit: false,
				};
				const res = yield* Effect.tryPromise({
					try: async () => {
						const httpRes = await fetch("http://localhost/internal/fill-secret", {
							unix: resolvedSocketPath,
							method: "POST",
							headers: {
								Host: "localhost",
								Authorization: `Bearer ${bearer}`,
								"Content-Type": "application/json",
							},
							body: JSON.stringify(payload),
						});
						const text = await httpRes.text();
						let data: unknown = {};
						if (text.length > 0) {
							try {
								data = JSON.parse(text) as unknown;
							} catch {
								data = { error: text };
							}
						}
						return { ok: httpRes.ok, status: httpRes.status, data };
					},
					catch: (cause) =>
						brokerFault("unavailable", { reason: "private_fill_failed" }, { cause }),
				});
				if (!res.ok) {
					const errObj =
						res.data && typeof res.data === "object"
							? (res.data as { error?: unknown; code?: unknown })
							: undefined;
					const errMsg =
						typeof errObj?.error === "string"
							? errObj.error
							: `Sidecar /internal/fill-secret failed with HTTP ${res.status}`;
					return yield* Effect.fail(
						brokerFault(
							mapSidecarHttpStatus(res.status),
							{
								reason: typeof errObj?.code === "string" ? errObj.code : "private_fill_rejected",
								status: res.status,
							},
							{ message: errMsg },
						),
					);
				}
				const data = res.data as {
					filled?: unknown;
					roles?: unknown;
					origin?: unknown;
				};
				if (
					typeof data?.filled !== "number" ||
					!Array.isArray(data?.roles) ||
					typeof data?.origin !== "string"
				) {
					return yield* Effect.fail(
						brokerFault("unavailable", { reason: "private_fill_malformed_response" }),
					);
				}
				return {
					filled: data.filled,
					roles: data.roles.filter((r): r is string => typeof r === "string"),
					origin: data.origin,
				};
			});

		const extensionControl: NonNullable<SidecarDriverPort["extensionControl"]> = (request) =>
			sendUnix(request.method, request.path, "body" in request ? request.body : undefined).pipe(
				Effect.flatMap(({ ok, data }) => {
					const record =
						data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {};
					return ok
						? Effect.succeed(record)
						: Effect.fail(
								brokerPreEffectFault(
									"unavailable",
									{ reason: "relay_refused", path: request.path },
									typeof record.error === "string"
										? record.error
										: `The browser relay refused ${request.path}.`,
								),
							);
				}),
			);

		return {
			version: () => Effect.succeed(capturedVersion),
			invokeTool,
			disconnectDriver,
			privateFill,
			inspectPageEvidence,
			getTabOrigin,
			extensionControl,
			close: () =>
				Effect.promise(async () => {
					connectedDrivers.clear();
					const bearer = readRelayTokenSync(resolvedDataDir);
					if (bearer) {
						try {
							await fetch("http://localhost/shutdown", {
								unix: resolvedSocketPath,
								method: "POST",
								headers: { Host: "localhost", Authorization: `Bearer ${bearer}` },
							});
						} catch {}
					}
					if (options.onClose) {
						await options.onClose();
					}
				}),
		} satisfies SidecarDriverPort;
	});
}

function startUnixBrowseSidecar(options: {
	readonly socketPath: string;
	readonly dataDir: string;
	readonly binaryPath?: string;
	readonly extensionPort?: number | "auto";
}): Effect.Effect<SidecarDriverPort, BrokerFault, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.gen(function* () {
			const binary = findHudsonBrowseBinary(options.binaryPath);
			if (!binary) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"unavailable",
						{ reason: "hudson_browse_not_found" },
						"The browser helper hudson-browse is not installed on this host.",
					),
				);
			}
			const { resolvedSocketPath, resolvedDataDir } = yield* Effect.try({
				try: () => {
					ensurePrivateDirectorySync(dirname(options.socketPath), { recursive: true });
					ensurePrivateDirectorySync(options.dataDir, { recursive: true });
					const realData = realpathSync(options.dataDir);
					const realSock = join(
						realpathSync(dirname(options.socketPath)),
						basename(options.socketPath),
					);
					return { resolvedSocketPath: realSock, resolvedDataDir: realData };
				},
				catch: (cause) => brokerFault("unavailable", { reason: "sidecar_dir_failed" }, { cause }),
			});
			const args = ["serve", "--socket", resolvedSocketPath, "--data-dir", resolvedDataDir];
			if (options.extensionPort !== undefined) {
				args.push("--extension-port", String(options.extensionPort));
			}
			const proc = Bun.spawn([binary, ...args], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			return yield* connectUnixBrowseSidecar({
				socketPath: resolvedSocketPath,
				dataDir: resolvedDataDir,
				pid: proc.pid,
				onClose: async () => {
					if (proc.exitCode === null) proc.kill("SIGTERM");
					await rm(resolvedSocketPath, { force: true }).catch(() => undefined);
				},
			}).pipe(
				Effect.onError(() =>
					Effect.sync(() => {
						if (proc.exitCode === null) proc.kill("SIGKILL");
					}),
				),
			);
		}),
		(port) => (port.close ? port.close() : Effect.void),
	);
}

export function startUnixBrowseSidecarOnUse(
	options: Parameters<typeof startUnixBrowseSidecar>[0],
): Effect.Effect<SidecarDriverPort, never, Scope.Scope> {
	return Effect.gen(function* () {
		const scope = yield* Effect.scope;
		const lock = Semaphore.makeUnsafe(1);
		let started: SidecarDriverPort | undefined;
		const driver = lock.withPermits(1)(
			Effect.suspend(() =>
				started
					? Effect.succeed(started)
					: startUnixBrowseSidecar(options).pipe(
							Scope.provide(scope),
							Effect.tap((port) =>
								Effect.sync(() => {
									started = port;
								}),
							),
						),
			),
		);
		return {
			version: () => Effect.flatMap(driver, (port) => port.version()),
			invokeTool: (request) => Effect.flatMap(driver, (port) => port.invokeTool(request)),
			privateFill: (request) => Effect.flatMap(driver, (port) => port.privateFill(request)),
			disconnectDriver: (driverKey) => started?.disconnectDriver?.(driverKey) ?? Effect.void,
			inspectPageEvidence: (tabId) =>
				started?.inspectPageEvidence?.(tabId) ?? Effect.succeed(undefined),
			getTabOrigin: (tabId, kind) =>
				Effect.flatMap(driver, (port) =>
					port.getTabOrigin ? port.getTabOrigin(tabId, kind) : Effect.succeed(undefined),
				),
			extensionControl: (request) =>
				Effect.flatMap(driver, (port) =>
					port.extensionControl
						? port.extensionControl(request)
						: Effect.fail(brokerPreEffectFault("unavailable", { reason: "relay_control_missing" })),
				),
		};
	});
}

export function makeUnconfiguredSidecarDriver(): SidecarDriverPort {
	const failUnconfigured = () =>
		Effect.fail(
			brokerPreEffectFault(
				"unavailable",
				{ reason: "browser_sidecar_unconfigured" },
				"No browser sidecar driver is configured",
			),
		);
	return {
		version: failUnconfigured,
		invokeTool: failUnconfigured,
		privateFill: failUnconfigured,
		inspectPageEvidence: () => Effect.succeed(undefined),
		getTabOrigin: failUnconfigured,
	};
}
