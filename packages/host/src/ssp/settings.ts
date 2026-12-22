import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, statfs } from "node:fs/promises";
import { availableParallelism, hostname, totalmem } from "node:os";
import { join } from "node:path";
import { RP_PROTOCOL_VERSION } from "@hudson/protocol/rp";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspMethodTable } from "@hudson/protocol/ssp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { wakeIdleLoop } from "../admission.ts";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { HostStoreWorkerService } from "../store.ts";
import { ownerBrokerCall } from "./broker-owner.ts";
import type { SspDeps, SspHandler, SspHandlers } from "./context.ts";

const SETTINGS_KEY = "host:settings";
const BROWSER_PREFERRED = "capabilities.browser.preferred_owner_host";

export const decodeSspParams = (method: keyof typeof sspMethodTable, params: unknown) =>
	Effect.try({
		try: () =>
			Schema.decodeUnknownSync(sspMethodTable[method].params as Schema.Decoder<unknown, never>)(
				params,
			) as Record<string, unknown>,
		catch: (error) =>
			new HostCallError({
				code: "invalid",
				message: error instanceof Error ? error.message : String(error),
			}),
	});

interface HostSettingsState {
	readonly settingsRevision: number;
	readonly settings: Readonly<Record<string, unknown>>;
}

export const readHostSettings = (store: HostStoreWorkerService) =>
	store
		.read((tx) =>
			tx.get<{ readonly value_json: string; readonly revision: number }>(
				"SELECT value_json, revision FROM kv WHERE key = ?",
				SETTINGS_KEY,
			),
		)
		.pipe(
			Effect.map(
				(row): HostSettingsState => ({
					settingsRevision: row?.revision ?? 0,
					settings: row ? (JSON.parse(row.value_json) as Record<string, unknown>) : {},
				}),
			),
			Effect.mapError(mapStoreErr),
		);

export const writeHostSettings = (deps: SspDeps, patch: Readonly<Record<string, unknown>>) =>
	deps.store
		.write((tx, nowMs): HostSettingsState => {
			const row = tx.get<{ readonly value_json: string; readonly revision: number }>(
				"SELECT value_json, revision FROM kv WHERE key = ?",
				SETTINGS_KEY,
			);
			const settings: Record<string, unknown> = row ? JSON.parse(row.value_json) : {};
			for (const [key, value] of Object.entries(patch)) {
				if (value === null) delete settings[key];
				else settings[key] = value;
			}
			const settingsRevision = (row?.revision ?? 0) + 1;
			tx.run(
				`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, ?, ?)
				 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = excluded.revision, updated_ms = excluded.updated_ms`,
				SETTINGS_KEY,
				JSON.stringify(settings),
				settingsRevision,
				nowMs,
			);
			return { settingsRevision, settings };
		})
		.pipe(
			Effect.mapError(mapStoreErr),
			Effect.tap((state) =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.sync(() => {
						deps.publisher.publish(SETTINGS_KEY, state, { nowMs });
						wakeIdleLoop(deps.store);
					}),
				),
			),
		);

const treeBytes = async (path: string): Promise<number> => {
	const info = await lstat(path).catch(() => undefined);
	if (!info) return 0;
	if (!info.isDirectory()) return info.size;
	const entries = await readdir(path).catch(() => [] as string[]);
	let total = 0;
	for (const entry of entries) total += await treeBytes(join(path, entry));
	return total;
};

const sandboxProbe = () => {
	if (process.platform === "darwin") {
		const available = existsSync("/usr/bin/sandbox-exec");
		return { available, mechanism: "seatbelt", missing: available ? [] : ["sandbox-exec"] };
	}
	if (process.platform === "linux") {
		const available = Bun.which("bwrap") !== null;
		return { available, mechanism: "bwrap", missing: available ? [] : ["bwrap"] };
	}
	return { available: false, mechanism: "none", missing: [`sandbox for ${process.platform}`] };
};

const serviceManager = (serviceJson: string) => {
	try {
		const record = JSON.parse(readFileSync(serviceJson, "utf8")) as { serviceManager?: unknown };
		return typeof record.serviceManager === "string" ? record.serviceManager : "foreground";
	} catch {
		return "foreground";
	}
};

const SEMVER =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

export const makeSettingsHandlers = (deps: SspDeps): SspHandlers => {
	const { admission, identity, layout, store, version } = deps;
	const hostName = (settings: Readonly<Record<string, unknown>>) =>
		typeof settings.name === "string" && settings.name.trim().length > 0
			? settings.name.trim()
			: hostname() || identity.hostId;
	const admissionState = store
		.read((tx) =>
			tx
				.all<{ readonly reason: string }>(
					"SELECT reason FROM suspensions WHERE scope = 'host' AND target = '*'",
				)
				.map((row) => row.reason),
		)
		.pipe(
			Effect.map((reasons) =>
				reasons.includes("halted") || reasons.includes("account_halted")
					? "halted"
					: reasons.includes("paused") ||
							reasons.includes("host_paused") ||
							reasons.includes("user") ||
							reasons.includes("disk_pressure")
						? "paused"
						: "open",
			),
			Effect.mapError(mapStoreErr),
		);
	const facts: SspHandler = () =>
		Effect.gen(function* () {
			const { settings } = yield* readHostSettings(store);
			const sandbox = sandboxProbe();
			const limit = settings["runSlots.limit"];
			return {
				hostId: identity.hostId,
				kind: "local",
				name: hostName(settings),
				platform: `${process.platform}-${process.arch}`,
				version: SEMVER.test(version) ? version : "0.0.0",
				ssp: [`${SSP_PROTOCOL_MAJOR}.${SSP_PROTOCOL_MINOR}`],
				hostClass: process.platform === "darwin" ? "workstation" : "server",
				rp: RP_PROTOCOL_VERSION,
				cores: Math.max(1, availableParallelism()),
				memoryBytes: Math.max(1, totalmem()),
				sleeps: process.platform === "darwin",
				guiServices: process.platform === "darwin",
				desktopParts: [],
				sandbox,
				serviceManager: serviceManager(layout.serviceJson),
				macosMode: null,
				linger: null,
				slots: {
					...(typeof limit === "number" ? { limit } : {}),
					inUse: admission.activeSlots().length,
					admission: yield* admissionState,
				},
				guard: { local: settings["guard.local"] === true },
				custodianOf: [],
				clockSkewMs: 0,
				lastUpdate: null,
				configRevision: null,
				problems: sandbox.available
					? []
					: [
							{
								code: "sandbox.missing",
								status: settings.sandboxRequired === true ? "error" : "warning",
								detail: `Turns run without an OS sandbox because ${sandbox.missing.join(", ")} is missing.`,
							},
						],
			};
		});
	const storage: SspHandler = () =>
		Effect.gen(function* () {
			const disk = yield* Effect.tryPromise(() => statfs(layout.home)).pipe(
				Effect.map((s) => ({
					freeBytes: Number(s.bavail) * Number(s.bsize),
					totalBytes: Number(s.blocks) * Number(s.bsize),
				})),
				Effect.orElseSucceed(() => null),
			);
			const areaDirs = [
				["threads", layout.threadsDir],
				["blobs", layout.blobsDir],
				["exports", layout.exportsDir],
				["trash", layout.trashDir],
				["quarantine", layout.quarantineDir],
				["moves", layout.movesDir],
				["releases", layout.releasesDir],
				["logs", layout.logsDir],
				["skills", layout.skillsDir],
			] as const;
			const measured = yield* Effect.promise(async () => {
				const areas = [];
				for (const [area, dir] of areaDirs) areas.push({ area, bytes: await treeBytes(dir) });
				const databases = (await readdir(layout.home).catch(() => [] as string[])).filter((name) =>
					/\.sqlite(-wal|-shm)?$/u.test(name),
				);
				let databaseBytes = 0;
				for (const name of databases) databaseBytes += await treeBytes(join(layout.home, name));
				areas.push({ area: "databases", bytes: databaseBytes });
				const threadIds = (await readdir(layout.threadsDir).catch(() => [] as string[])).filter(
					(name) => /^thr_[0-9A-Za-z]{26}$/u.test(name),
				);
				const threads = [];
				for (const threadId of threadIds)
					threads.push({ threadId, bytes: await treeBytes(join(layout.threadsDir, threadId)) });
				threads.sort((a, b) => b.bytes - a.bytes || a.threadId.localeCompare(b.threadId));
				return { areas, threads };
			});
			return { measuredAt: yield* Clock.currentTimeMillis, disk, ...measured };
		});
	const browserHosts: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			yield* decodeSspParams("browser.hosts.list", params);
			const { settings } = yield* readHostSettings(store);
			const preferred =
				typeof settings[BROWSER_PREFERRED] === "string"
					? (settings[BROWSER_PREFERRED] as string)
					: null;
			const name = hostName(settings);
			return {
				hosts: [
					{
						hostId: identity.hostId,
						name,
						kind: "local",
						connected: true,
						ownerChromeConnected: false,
						headless: "unknown",
						preferred: preferred === identity.hostId || preferred === name,
					},
				],
				preferredOwnerHost: preferred,
			};
		});
	const browserPreferences: SspHandler = ({ params, req }) =>
		Effect.gen(function* () {
			const decoded = yield* decodeSspParams("browser.preferences.set", params);
			const extension = decoded.humanInput !== undefined || decoded.idleCloseMinutes !== undefined;
			if (extension && !req.isOwnerSocket)
				return yield* new HostCallError({
					code: "forbidden",
					message: "The local owner is required to change Chrome extension settings.",
				});
			const extensionSettings = extension
				? yield* ownerBrokerCall(deps, "browser.owner.settings", {
						...(decoded.humanInput !== undefined ? { humanInput: decoded.humanInput } : {}),
						...(decoded.idleCloseMinutes !== undefined
							? { idleCloseMinutes: decoded.idleCloseMinutes }
							: {}),
					})
				: undefined;
			const next =
				decoded.preferredOwnerHost === undefined
					? yield* readHostSettings(store)
					: yield* writeHostSettings(deps, { [BROWSER_PREFERRED]: decoded.preferredOwnerHost });
			const preferred = next.settings[BROWSER_PREFERRED];
			return {
				preferredOwnerHost: typeof preferred === "string" ? preferred : null,
				...(extensionSettings ? { extensionSettings } : {}),
			};
		});
	return {
		"host.settings.get": () => readHostSettings(store),
		"host.settings.set": ({ params }) =>
			Effect.gen(function* () {
				const decoded = yield* decodeSspParams("host.settings.set", params);
				return yield* writeHostSettings(deps, decoded.settings as Record<string, unknown>);
			}),
		"host.facts": facts,
		"host.storage": storage,
		"browser.hosts.list": browserHosts,
		"browser.preferences.set": browserPreferences,
	};
};
