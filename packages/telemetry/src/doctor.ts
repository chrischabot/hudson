import { constants as fsConstants } from "node:fs";
import { lstat, open, opendir, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { ThreadId } from "@hudson/protocol/ids";
import { Timing } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type AuditSignatureVerifier, verifyAuditChain } from "./audit.ts";
import { isPolicyHook, POLICY_REGISTRATION_MESSAGE, type PolicyHookName } from "./log.ts";
import { Redactor, type RedactorService, scrubHomePaths } from "./redact.ts";
import { scrubEmailsLinear } from "./scrub-emails.ts";

export type DoctorStatus = "ok" | "warn" | "fail" | "unknown";

export interface DoctorRow {
	readonly code: string;
	readonly status: DoctorStatus;
	readonly detail: string;
	readonly command?: string;
}

export interface DoctorReport {
	readonly status: DoctorStatus;
	readonly exitCode: number;
	readonly generatedAt: string;
	readonly categories: readonly string[];
	readonly rows: readonly DoctorRow[];
}

export class DoctorError extends Data.TaggedError("DoctorError")<{
	readonly code: "invalid_category" | "duplicate_category" | "unknown_category" | "invalid_row";
	readonly message: string;
	readonly cause?: unknown;
}> {}

export type DoctorProbe = (signal: AbortSignal) => Effect.Effect<readonly DoctorRow[], unknown>;

export interface DoctorProbeOptions {
	readonly timeoutMs?: number;
	readonly remediationCommand?: string;
}

export const DOCTOR_DEFAULT_TIMEOUT_MS = 30_000;
export const DOCTOR_DATABASES = ["host.sqlite", "policy.sqlite", "audit.sqlite"] as const;

export const CANONICAL_DOCTOR_CATEGORIES = [
	"native",
	"policy",
	"telemetry",
	"ledger",
	"storage",
	"migrations",
	"custody",
	"hooks",
] as const;

export type DoctorCategory = (typeof CANONICAL_DOCTOR_CATEGORIES)[number];

export const CANONICAL_DOCTOR_MEASUREMENTS: Readonly<Record<DoctorCategory, readonly string[]>> =
	Object.freeze({
		native: [
			"runtime.version",
			"runtime.build",
			"service.installed",
			"service.enabled",
			"service.platform",
			"daemon.reachable",
			"protocol.versions",
			"locks.owner",
			"hosts.reachable",
		],
		policy: ["policy.revision", "policy.extension", "policy.hook_errors", "caps.near_limit"],
		telemetry: ["telemetry.size", "telemetry.dropped_spans", "crashes.recent"],
		ledger: ["audit.chain", "audit.checkpoint", "audit.queued"],
		storage: [
			"disk.free",
			"sqlite.integrity",
			"sqlite.wal",
			"sqlite.threads",
			"memory.sqlite",
			"memory.permissions",
		],
		migrations: ["migrations.schema", "migrations.pending", "migrations.boot_recovery"],
		custody: [
			"custody.keys",
			"secrets.desktop_auth",
			"secrets.service_account",
			"secrets.rate_limit_headroom",
			"secrets.macos_shared_data_grant",
			"secrets.1password_mcp",
		],
		hooks: ["mcp.handshake"],
	});

export const doctorMeasurements = Object.freeze({
	host: [
		"service.installed",
		"service.enabled",
		"service.platform",
		"daemon.reachable",
		"protocol.versions",
		"locks.owner",
		"hosts.reachable",
	],
	hub: ["hub.clock", "hub.reachable", "hub.relay"],
	inference: ["inference.store", "inference.signin", "inference.expiry", "inference.refresh"],
	sandbox: ["sandbox.available"],
	mcp: ["mcp.handshake"],
	policy: ["policy.revision", "policy.hook_errors", "caps.near_limit"],
	audit: ["audit.checkpoint", "audit.queued"],
	telemetry: ["telemetry.dropped_spans"],
	secrets: [
		"secrets.desktop_auth",
		"secrets.service_account",
		"secrets.rate_limit_headroom",
		"secrets.macos_shared_data_grant",
		"secrets.1password_mcp",
	],
	browser: [
		"browser.binary",
		"browser.chromium",
		"browser.extension_pairing",
		"browser.xvfb",
		"browser.owner_chrome_reachable",
	],
	payments: ["payments.stripe_link"],
});

const IDENTIFIER_RE = /^[a-zA-Z][a-zA-Z0-9._-]*$/u;
const CRASH_FILE_RE = /^(\d+)\.[0-9a-f]{32}-(runner|daemon|broker|cli)\.json$/u;
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/gu;
const LINE_SEPARATOR_RE = /[\u2028\u2029]/gu;
const isThreadId = Schema.is(ThreadId);

const MIB = 1024 * 1024;
const WAL_LIMIT_BYTES = 64 * MIB;
const MIN_FREE_DISK_BYTES = BigInt(64 * MIB);
const DAY_MS = 24 * 60 * 60 * 1000;

function stripControlAndBidi(text: string): string {
	return text
		.toWellFormed()
		.replace(BIDI_CONTROL_RE, "")
		.replace(LINE_SEPARATOR_RE, " ")
		.replace(/\p{Cc}/gu, " ");
}

function isDoctorStatus(value: unknown): value is DoctorStatus {
	return value === "ok" || value === "warn" || value === "fail" || value === "unknown";
}

export function diagnosticDoctorRow(
	row: unknown,
	redactor: Pick<RedactorService, "diagnostic">,
): DoctorRow {
	if (
		!row ||
		typeof row !== "object" ||
		!("code" in row && "status" in row && "detail" in row) ||
		typeof row.code !== "string" ||
		!IDENTIFIER_RE.test(row.code) ||
		redactor.diagnostic(row.code) !== row.code ||
		!isDoctorStatus(row.status) ||
		typeof row.detail !== "string" ||
		("command" in row && row.command !== undefined && typeof row.command !== "string") ||
		Object.keys(row).some((field) => !["code", "status", "detail", "command"].includes(field))
	) {
		throw new TypeError("invalid doctor row");
	}
	const clean = (text: string): string => {
		const scrubbed = scrubEmailsLinear(scrubHomePaths(text.toWellFormed()));
		return stripControlAndBidi(redactor.diagnostic(scrubbed));
	};
	return {
		code: row.code,
		status: row.status,
		detail: clean(row.detail),
		...("command" in row && typeof row.command === "string" ? { command: clean(row.command) } : {}),
	};
}

const ROLLUP_RANK: Readonly<Record<DoctorStatus, number>> = {
	ok: 0,
	unknown: 1,
	warn: 2,
	fail: 3,
};

const SOURCE_PRECEDENCE_RANK: Readonly<Record<DoctorStatus, number>> = {
	unknown: 0,
	ok: 1,
	warn: 2,
	fail: 3,
};

export function rollupDoctorStatus(rows: readonly DoctorRow[]): DoctorStatus {
	// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): overall doctor status strictly rolls up fail > warn > unknown > ok.
	let highest: DoctorStatus = "ok";
	for (const row of rows) {
		if (ROLLUP_RANK[row.status] > ROLLUP_RANK[highest]) {
			highest = row.status;
		}
	}
	return highest;
}

export function doctorExitCode(reportOrStatus: DoctorReport | DoctorStatus): number {
	const status = typeof reportOrStatus === "string" ? reportOrStatus : reportOrStatus.status;
	return status === "fail" ? processExitCodes.failed : processExitCodes.clean;
}

interface ProbeEntry {
	readonly probe: DoctorProbe;
	readonly timeoutMs: number;
	readonly remediationCommand?: string;
}

interface DoctorGroupState {
	readonly name: string;
	readonly expected: string[];
	primary: ProbeEntry | undefined;
	readonly supplements: ProbeEntry[];
}

export interface MemoryStoreDoctorHealth {
	readonly integrity: "ok" | "corrupt" | "unknown";
	readonly hasMemory: boolean;
	readonly ftsOk: boolean;
	readonly stuckForgets: number;
	readonly conflicts: number;
	readonly pendingSalience: number;
}

export interface LocalDoctorOptions {
	readonly home: string;
	readonly buildId?: string;
	readonly serviceUnitPath?: string;
	readonly defaultTimeoutMs?: number;
	readonly availableBytes?: (
		path: string,
		signal: AbortSignal,
	) => bigint | number | Promise<bigint | number>;
	readonly inspectThread?: (
		directory: string,
		thread: ThreadId,
		touchedSince: number,
		budgetMs: number,
		signal: AbortSignal,
	) => Promise<{
		readonly integrity: "ok" | "corrupt" | "unknown" | "older";
		readonly walBytes?: number;
	}>;
	readonly inspectMemoryStore?: (
		path: string,
		stuckCutoff: number,
		budgetMs: number,
		signal: AbortSignal,
	) => Promise<MemoryStoreDoctorHealth>;
	readonly quickCheck?: (
		path: string,
		budgetMs: number,
		signal: AbortSignal,
	) => Promise<"ok" | "corrupt" | "unknown">;
	readonly telemetry?: { readonly droppedSpans: () => number };
	readonly verifySignature?: AuditSignatureVerifier;
	readonly ledgerStatus?: (signal: AbortSignal) => Effect.Effect<readonly DoctorRow[], unknown>;
	readonly migrationsProbe?: DoctorProbe;
	readonly custodyProbe?: DoctorProbe;
	readonly hooksProbe?: DoctorProbe;
	readonly nativeProbe?: DoctorProbe;
}

export interface DoctorService {
	readonly expect: (category: string, codes: readonly string[]) => Effect.Effect<void, DoctorError>;
	readonly register: (
		category: string,
		probe: DoctorProbe,
		options?: DoctorProbeOptions,
	) => Effect.Effect<void, DoctorError>;
	readonly supplement: (
		category: string,
		probe: DoctorProbe,
		options?: DoctorProbeOptions,
	) => Effect.Effect<void, DoctorError>;
	readonly categories: () => readonly string[];
	readonly run: (category?: string) => Effect.Effect<readonly DoctorRow[], DoctorError>;
	readonly report: (category?: string) => Effect.Effect<DoctorReport, DoctorError>;
}

export class Doctor extends Context.Service<Doctor, DoctorService>()("@hudson/telemetry/Doctor") {}

function isEnoent(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function statIfPresent(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (!isEnoent(error)) throw error;
		return undefined;
	}
}

async function* iterateDirectory(path: string, signal: AbortSignal) {
	const folder = await statIfPresent(path);
	if (!folder) return;
	if (!folder.isDirectory()) throw new Error("expected a directory");
	const entries = await opendir(path);
	for await (const entry of entries) {
		signal.throwIfAborted();
		yield entry;
	}
}

function parseCrashFile(name: string):
	| {
			readonly id: string;
			readonly occurredAt: number;
			readonly process: string;
	  }
	| undefined {
	const match = CRASH_FILE_RE.exec(name);
	if (!match) return undefined;
	const occurredAt = Number(match[1]);
	if (!Number.isSafeInteger(occurredAt)) return undefined;
	return { id: name, occurredAt, process: match[2] ?? "daemon" };
}

function makeIntegrityRow(label: string, outcome: "ok" | "corrupt" | "unknown"): DoctorRow {
	switch (outcome) {
		case "ok":
			return {
				code: "sqlite.integrity",
				status: "ok",
				detail: `${label} passed SQLite quick_check.`,
			};
		case "corrupt":
			return {
				code: "sqlite.integrity",
				status: "fail",
				detail: `${label} failed SQLite quick_check; inspect its recovery record before use.`,
				command: "hudson doctor --category storage",
			};
		case "unknown":
			return {
				code: "sqlite.integrity",
				status: "unknown",
				detail: `${label} did not return a SQLite integrity result within the check budget.`,
			};
	}
}

function makeWalRow(label: string, bytes: number): DoctorRow {
	return {
		code: "sqlite.wal",
		status: bytes > WAL_LIMIT_BYTES ? "warn" : "ok",
		detail: `${label} has ${bytes} WAL bytes; the threshold is ${WAL_LIMIT_BYTES} bytes.`,
	};
}

interface PolicyHookCount {
	readonly conversation: number;
	readonly hook: PolicyHookName;
	observed: number;
	lastCount: number;
}

interface PolicyThreadFacts {
	marker?: { readonly time: number; readonly installed: boolean };
	readonly hooks: Map<string, PolicyHookCount>;
	lost: boolean;
	seen: boolean;
}

function observePolicyLogLine(
	facts: PolicyThreadFacts,
	thread: string,
	line: Buffer,
	since: number,
	until: number,
): void {
	let row: unknown;
	try {
		row = JSON.parse(line.toString("utf8"));
	} catch {
		facts.lost = true;
		return;
	}
	if (
		!row ||
		typeof row !== "object" ||
		!("src" in row) ||
		row.src !== "runner" ||
		!("thread" in row) ||
		row.thread !== thread ||
		!("t" in row) ||
		typeof row.t !== "number" ||
		row.t > until ||
		!("msg" in row)
	) {
		return;
	}
	if (
		row.msg === POLICY_REGISTRATION_MESSAGE &&
		"policyInstalled" in row &&
		typeof row.policyInstalled === "boolean" &&
		(!facts.marker || row.t >= facts.marker.time)
	) {
		facts.marker = { time: row.t, installed: row.policyInstalled };
	}
	if (row.t < since) return;
	facts.seen = true;
	if (row.msg === "log.records.dropped") {
		facts.lost = true;
	}
	const hook = "policyHook" in row && isPolicyHook(row.policyHook) ? row.policyHook : undefined;
	if (
		!(hook && "lvl" in row) ||
		row.lvl !== "WARN" ||
		!("conv" in row) ||
		typeof row.conv !== "number" ||
		!Number.isSafeInteger(row.conv) ||
		row.conv < 1 ||
		!("count" in row) ||
		typeof row.count !== "number" ||
		!Number.isSafeInteger(row.count) ||
		row.count < 1
	) {
		return;
	}
	const key = `${row.conv}.${hook}`;
	const existing = facts.hooks.get(key) ?? {
		conversation: row.conv,
		hook,
		observed: 0,
		lastCount: 0,
	};
	existing.observed += 1;
	existing.lastCount = row.count;
	facts.hooks.set(key, existing);
}

async function scanPolicyLogFile(
	path: string,
	thread: string,
	facts: PolicyThreadFacts,
	since: number,
	until: number,
	signal: AbortSignal,
): Promise<void> {
	const file = await open(
		path,
		fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
	);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1) {
			facts.lost = true;
			return;
		}
		const block = Buffer.alloc(64 * 1024);
		let used = 0;
		let offset = 0;
		let skip = false;
		while (offset < stat.size) {
			signal.throwIfAborted();
			const { bytesRead } = await file.read(
				block,
				used,
				Math.min(block.length - used, stat.size - offset),
				offset,
			);
			if (!bytesRead) break;
			offset += bytesRead;
			used += bytesRead;
			let start = 0;
			const data = block.subarray(0, used);
			for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
				if (!skip) {
					observePolicyLogLine(facts, thread, block.subarray(start, end), since, until);
				}
				skip = false;
				start = end + 1;
			}
			block.copyWithin(0, start, used);
			used -= start;
			if (used === block.length) {
				facts.lost = true;
				used = 0;
				skip = true;
			}
		}
		if (used > 0 || skip) {
			facts.lost = true;
		}
	} finally {
		await file.close();
	}
}

export async function collectLocalPolicyChecks(
	home: string,
	nowMs: number,
	signal: AbortSignal,
): Promise<DoctorRow[]> {
	const rows: DoctorRow[] = [];
	const threadsDir = join(home, "threads");
	const dirStat = await statIfPresent(threadsDir);
	let observed = 0;
	let coverage = false;
	let incomplete = false;
	let registered = 0;
	let threadCount = 0;
	let missing = 0;
	if (dirStat && !dirStat.isDirectory()) {
		incomplete = true;
	}
	if (dirStat?.isDirectory()) {
		for await (const entry of await opendir(threadsDir)) {
			signal.throwIfAborted();
			if (!entry.isDirectory() || !isThreadId(entry.name)) continue;
			threadCount += 1;
			const facts: PolicyThreadFacts = { hooks: new Map(), seen: false, lost: false };
			for (const name of ["runner.log.1", "runner.log"]) {
				try {
					await scanPolicyLogFile(
						join(threadsDir, entry.name, name),
						entry.name,
						facts,
						nowMs - DAY_MS,
						nowMs,
						signal,
					);
				} catch (error) {
					signal.throwIfAborted();
					if (!isEnoent(error)) {
						facts.lost = true;
					}
				}
			}
			coverage ||= facts.seen;
			incomplete ||= facts.lost;
			if (facts.marker) {
				registered += 1;
				if (!facts.marker.installed) {
					missing += 1;
				}
				rows.push({
					code: `policy.extension.${entry.name}`,
					status: facts.marker.installed ? "ok" : "warn",
					detail: facts.marker.installed
						? "The last recorded runner registration included the policy extension."
						: "The policy extension was absent at the last recorded runner registration. That runner produces no action records.",
				});
			}
			for (const count of facts.hooks.values()) {
				observed += count.observed;
				rows.push({
					code: `policy.hook.${entry.name}.${count.conversation}.${count.hook}`,
					status: "warn",
					detail: `Conversation ${count.conversation} recorded ${count.observed} ${count.hook} failures in the last 24 hours. Its last logged runner counter was ${count.lastCount}.`,
				});
			}
		}
	}
	const idle = !incomplete && threadCount === 0;
	rows.push({
		code: "policy.extension",
		status: registered > 0 || idle ? (missing > 0 ? "warn" : "ok") : "unknown",
		detail:
			registered > 0
				? `Of ${registered} retained runner registrations, ${missing} lacked the policy extension.`
				: idle
					? "The host has no thread runners to register a policy extension."
					: "No runner policy registration was found in the retained logs.",
	});
	rows.push({
		code: "policy.hook_errors",
		status: observed > 0 ? "warn" : (!coverage && !idle) || incomplete ? "unknown" : "ok",
		detail: `${observed} policy hook failure records in the last 24 hours of retained runner logs.${incomplete ? " Some log records could not be counted." : coverage || idle ? "" : " No runner logs covered the time window."}`,
	});
	return rows;
}

async function nativeAvailableBytes(path: string): Promise<bigint> {
	const fs = await statfs(path, { bigint: true });
	return fs.bavail * fs.bsize;
}

async function collectNativeLocalRows(
	options: LocalDoctorOptions,
	signal: AbortSignal,
): Promise<DoctorRow[]> {
	signal.throwIfAborted();
	const rows: DoctorRow[] = [
		{
			code: "runtime.version",
			status: "ok",
			detail: `Bun ${Bun.version} on ${process.platform} ${process.arch}.`,
		},
		options.buildId
			? { code: "runtime.build", status: "ok", detail: `Build ${options.buildId}.` }
			: {
					code: "runtime.build",
					status: "unknown",
					detail: "The running binary supplied no build identifier.",
				},
	];
	if (options.serviceUnitPath) {
		try {
			const unit = await statIfPresent(options.serviceUnitPath);
			rows.push(
				unit?.isFile()
					? {
							code: "service.installed",
							status: "ok",
							detail: "The configured service unit exists.",
						}
					: {
							code: "service.installed",
							status: "fail",
							detail: "The configured service unit is absent or not a regular file.",
							command: "hudson service install",
						},
			);
		} catch {
			rows.push({
				code: "service.installed",
				status: "unknown",
				detail: "The configured service unit could not be inspected.",
			});
		}
	}
	return rows;
}

async function collectTelemetryLocalRows(
	options: LocalDoctorOptions,
	signal: AbortSignal,
): Promise<DoctorRow[]> {
	const rows: DoctorRow[] = [];
	const home = resolve(options.home);
	try {
		const telemetryStat = await statIfPresent(join(home, "telemetry.sqlite"));
		rows.push(
			telemetryStat?.isFile()
				? {
						code: "telemetry.size",
						status: "ok",
						detail: `The telemetry database occupies ${telemetryStat.size} bytes.`,
					}
				: {
						code: "telemetry.size",
						status: "unknown",
						detail: "The telemetry database is absent or not a regular file.",
					},
		);
	} catch {
		rows.push({
			code: "telemetry.size",
			status: "unknown",
			detail: "The telemetry database size could not be read.",
		});
	}

	if (options.telemetry) {
		try {
			const count = options.telemetry.droppedSpans();
			if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
				throw new RangeError("Invalid droppedSpans count");
			}
			rows.push({
				code: "telemetry.dropped_spans",
				status: count > 0 ? "warn" : "ok",
				detail: `The daemon telemetry queue has dropped ${count} settled spans since startup.`,
			});
		} catch {
			rows.push({
				code: "telemetry.dropped_spans",
				status: "unknown",
				detail: "The daemon telemetry dropped-span counter could not be read.",
			});
		}
	}

	try {
		const homeStat = await statIfPresent(home);
		if (!homeStat?.isDirectory()) {
			rows.push({
				code: "crashes.recent",
				status: "unknown",
				detail: "HUDSON_HOME could not be inspected for crash records.",
			});
		} else {
			const latest: { readonly name: string; readonly at: number }[] = [];
			const crashDir = join(home, "crashes");
			let count = 0;
			for await (const entry of iterateDirectory(crashDir, signal)) {
				const match = parseCrashFile(entry.name);
				if (!entry.isFile() || !match) continue;
				const file = await statIfPresent(join(crashDir, entry.name));
				if (!file?.isFile()) continue;
				count += 1;
				latest.push({ name: entry.name, at: match.occurredAt });
				latest.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
				if (latest.length > 5) latest.pop();
			}
			rows.push({
				code: "crashes.recent",
				status: count > 0 ? "warn" : "ok",
				detail:
					count > 0
						? `${count} crash records; newest: ${latest.map((item) => item.name).join(", ")}.`
						: "No local crash records found.",
			});
		}
	} catch {
		signal.throwIfAborted();
		rows.push({
			code: "crashes.recent",
			status: "unknown",
			detail: "The crash directory could not be inspected.",
		});
	}

	return rows;
}

async function collectStorageLocalRows(
	options: LocalDoctorOptions,
	nowMs: () => number,
	monotonicMs: () => number,
	budgetMs: number,
	signal: AbortSignal,
): Promise<DoctorRow[]> {
	const rows: DoctorRow[] = [];
	const home = resolve(options.home);
	const deadline = monotonicMs() + budgetMs;

	try {
		const available = await (options.availableBytes ?? nativeAvailableBytes)(home, signal);
		signal.throwIfAborted();
		if ((typeof available === "number" && !Number.isSafeInteger(available)) || available < 0) {
			throw new RangeError("Invalid free-space result");
		}
		const availableBig = typeof available === "bigint" ? available : BigInt(available);
		rows.push({
			code: "disk.free",
			status: availableBig < MIN_FREE_DISK_BYTES ? "warn" : "ok",
			detail: `${availableBig} bytes free under HUDSON_HOME; the service needs at least ${MIN_FREE_DISK_BYTES} bytes.`,
		});
	} catch {
		signal.throwIfAborted();
		rows.push({
			code: "disk.free",
			status: "unknown",
			detail: "Free space under HUDSON_HOME could not be measured.",
		});
	}

	for (const relativePath of DOCTOR_DATABASES) {
		try {
			const dbPath = join(home, relativePath);
			const file = await statIfPresent(dbPath);
			const wal = await statIfPresent(`${dbPath}-wal`);
			signal.throwIfAborted();
			if (wal && !wal.isFile()) {
				rows.push({
					code: "sqlite.wal",
					status: "unknown",
					detail: `${relativePath}-wal is not a regular file.`,
				});
			} else if (file?.isFile() || wal) {
				rows.push(makeWalRow(relativePath, wal?.size ?? 0));
			}
			if (!file?.isFile()) {
				rows.push({
					code: "sqlite.integrity",
					status: file ? "fail" : "unknown",
					detail: `${relativePath} ${file ? "is not a regular SQLite file" : "is absent; integrity could not be measured"}.`,
				});
				continue;
			}
			const remaining = Math.max(0, Math.floor(deadline - monotonicMs()));
			if (!options.quickCheck || remaining === 0) {
				rows.push({
					code: "sqlite.integrity",
					status: "unknown",
					detail: `${relativePath} was not checked: ${remaining > 0 ? "the read-only SQLite checker is unavailable" : "the diagnostic budget was reached"}.`,
				});
				continue;
			}
			try {
				const outcome = await options.quickCheck(dbPath, remaining, signal);
				rows.push(makeIntegrityRow(relativePath, outcome));
			} catch {
				signal.throwIfAborted();
				rows.push({
					code: "sqlite.integrity",
					status: "unknown",
					detail: `${relativePath} could not be opened or checked by the store.`,
				});
			}
		} catch {
			signal.throwIfAborted();
			rows.push({
				code: "sqlite.integrity",
				status: "unknown",
				detail: `${relativePath} could not be inspected.`,
			});
		}
	}

	try {
		let threadStores = 0;
		for await (const thread of iterateDirectory(join(home, "threads"), signal)) {
			if (!thread.isDirectory() || !isThreadId(thread.name)) continue;
			threadStores += 1;
			const remaining = Math.max(0, Math.floor(deadline - monotonicMs()));
			if (!options.inspectThread || remaining === 0) {
				rows.push({
					code: "sqlite.threads",
					status: "unknown",
					detail: `${thread.name} lacks a thread-store integrity reading.`,
				});
				continue;
			}
			try {
				const result = await options.inspectThread(
					join(home, "threads", thread.name),
					thread.name,
					nowMs() - DAY_MS,
					remaining,
					signal,
				);
				if (result.walBytes !== undefined) rows.push(makeWalRow(thread.name, result.walBytes));
				if (result.integrity !== "older")
					rows.push(makeIntegrityRow(thread.name, result.integrity));
			} catch {
				signal.throwIfAborted();
				rows.push(makeIntegrityRow(thread.name, "unknown"));
			}
		}
		if (threadStores === 0)
			rows.push({
				code: "sqlite.threads",
				status: "ok",
				detail: "This host has no thread databases yet.",
			});
	} catch {
		signal.throwIfAborted();
		rows.push({
			code: "sqlite.threads",
			status: "unknown",
			detail: "The complete set of recently touched thread databases could not be inspected.",
		});
	}

	try {
		const stores: { readonly label: string; readonly path: string }[] = [];
		const accountPath = join(home, "account", "account.sqlite");
		if ((await statIfPresent(accountPath))?.isFile()) {
			stores.push({ label: "account/account.sqlite", path: accountPath });
		}
		try {
			for await (const entry of iterateDirectory(join(home, "projects"), signal)) {
				if (!entry.isDirectory()) continue;
				const projectPath = join(home, "projects", entry.name, "project.sqlite");
				if ((await statIfPresent(projectPath))?.isFile()) {
					stores.push({ label: `projects/${entry.name}/project.sqlite`, path: projectPath });
				}
			}
		} catch {
			signal.throwIfAborted();
		}

		if (stores.length === 0)
			rows.push({
				code: "memory.sqlite",
				status: "ok",
				detail: "This host has no account or project memory stores yet.",
			});
		const stuckCutoff = nowMs() - 3_600_000;
		let totalStuckForgets = 0;
		let totalConflicts = 0;
		let totalPendingSalience = 0;
		let inspectedMemoryCount = 0;

		for (const store of stores) {
			signal.throwIfAborted();
			const remaining = Math.max(0, Math.floor(deadline - monotonicMs()));
			if (remaining === 0) {
				rows.push({
					code: "memory.sqlite",
					status: "unknown",
					detail: `${store.label} was not checked: the diagnostic budget was reached.`,
				});
				continue;
			}
			if (options.inspectMemoryStore) {
				try {
					const health = await options.inspectMemoryStore(
						store.path,
						stuckCutoff,
						remaining,
						signal,
					);
					rows.push({
						code: "memory.sqlite",
						status:
							health.integrity === "ok"
								? "ok"
								: health.integrity === "corrupt"
									? "fail"
									: "unknown",
						detail:
							health.integrity === "ok"
								? `${store.label} passed read-only SQLite quick_check.`
								: health.integrity === "corrupt"
									? `${store.label} failed SQLite quick_check.`
									: `${store.label} could not be inspected read-only.`,
					});
					if (health.integrity === "ok" && health.hasMemory) {
						inspectedMemoryCount += 1;
						rows.push({
							code: "memory.fts",
							status: health.ftsOk ? "ok" : "fail",
							detail: health.ftsOk
								? `${store.label} memory FTS indexes match active rows.`
								: `${store.label} memory FTS row counts diverge from active entries or pages.`,
						});
						totalStuckForgets += health.stuckForgets;
						totalConflicts += health.conflicts;
						totalPendingSalience += health.pendingSalience;
					}
				} catch {
					signal.throwIfAborted();
					rows.push({
						code: "memory.sqlite",
						status: "unknown",
						detail: `${store.label} could not be inspected read-only.`,
					});
				}
			} else if (options.quickCheck) {
				try {
					const outcome = await options.quickCheck(store.path, remaining, signal);
					rows.push({
						code: "memory.sqlite",
						status: outcome === "ok" ? "ok" : outcome === "corrupt" ? "fail" : "unknown",
						detail:
							outcome === "ok"
								? `${store.label} passed read-only SQLite quick_check.`
								: outcome === "corrupt"
									? `${store.label} failed SQLite quick_check.`
									: `${store.label} could not be inspected read-only.`,
					});
				} catch {
					signal.throwIfAborted();
					rows.push({
						code: "memory.sqlite",
						status: "unknown",
						detail: `${store.label} could not be inspected read-only.`,
					});
				}
			}
		}

		if (inspectedMemoryCount > 0) {
			rows.push({
				code: "memory.forget",
				status: totalStuckForgets > 0 ? "warn" : "ok",
				detail:
					totalStuckForgets > 0
						? `${totalStuckForgets} pending memory forget job(s) have waited over 1 hour.`
						: "No stuck memory forget jobs.",
			});
			rows.push({
				code: "memory.conflicts",
				status: totalConflicts > 0 ? "warn" : "ok",
				detail:
					totalConflicts > 0
						? `${totalConflicts} active memory conflict(s) awaiting review.`
						: "No open memory conflicts.",
			});
			rows.push({
				code: "memory.salience",
				status: totalPendingSalience > 100 ? "warn" : "ok",
				detail: `${totalPendingSalience} pending salience record(s) queued for dreaming.`,
			});
		}

		if (process.platform !== "win32") {
			const checkRoots = [
				join(home, "memory"),
				join(home, "memory", "account", "pages", "private"),
			];
			let permissiveCount = 0;
			for (const root of checkRoots) {
				const st = await statIfPresent(root);
				if (!st) continue;
				if ((st.mode & 0o077) !== 0) permissiveCount += 1;
				if (root.endsWith("private") && st.isDirectory()) {
					for await (const entry of iterateDirectory(root, signal)) {
						const childStat = await statIfPresent(join(root, entry.name));
						if (childStat && (childStat.mode & 0o077) !== 0) permissiveCount += 1;
					}
				}
			}
			rows.push({
				code: "memory.permissions",
				status: permissiveCount > 0 ? "fail" : "ok",
				detail:
					permissiveCount > 0
						? `${permissiveCount} memory mirror path(s) have group or world permissions (expected 0700/0600).`
						: "Memory mirror directory and private page permissions are restricted to owner.",
				...(permissiveCount > 0 ? { command: "chmod 700 ~/.hudson/memory" } : {}),
			});
		}
	} catch {
		signal.throwIfAborted();
		rows.push({
			code: "memory.sqlite",
			status: "unknown",
			detail: "Memory stores could not be inspected.",
		});
	}

	return rows;
}

function defaultLedgerProbe(home: string, verifySignature?: AuditSignatureVerifier): DoctorProbe {
	return () =>
		Effect.gen(function* () {
			const resolvedHome = resolve(home);
			const liveExists = yield* Effect.tryPromise({
				try: async () =>
					Boolean((await statIfPresent(join(resolvedHome, "audit.sqlite")))?.isFile()),
				catch: () => false,
			});
			if (!liveExists) {
				return [
					{
						code: "audit.chain",
						status: "unknown",
						detail: "No local audit ledger database was found to verify.",
					},
				] satisfies readonly DoctorRow[];
			}
			const verified = yield* verifyAuditChain(resolvedHome, undefined, verifySignature);
			if (verified.ok) {
				return [
					{
						code: "audit.chain",
						status: "ok",
						detail: `Audit hash chain verified cleanly through sequence ${verified.seq}.`,
					},
				] satisfies readonly DoctorRow[];
			}
			const rotationInProgress =
				typeof verified.reason === "string" &&
				verified.reason.toLowerCase().includes("rotation in progress");
			return [
				{
					code: "audit.chain",
					status: rotationInProgress ? "warn" : "fail",
					detail:
						verified.reason ??
						`Audit hash chain verification failed at sequence ${String(verified.firstInvalidSeq ?? verified.seq + 1)}.`,
					command: "hudson audit verify",
				},
			] satisfies readonly DoctorRow[];
		});
}

function categorySortOrder(name: string): number {
	const index = CANONICAL_DOCTOR_CATEGORIES.indexOf(name as DoctorCategory);
	return index >= 0 ? index : CANONICAL_DOCTOR_CATEGORIES.length;
}

interface DoctorRunBudget {
	readonly deadlineMs: number;
	readonly runKey: object;
	readonly runSignal: AbortSignal;
	readonly detachedFibers: Set<Fiber.Fiber<unknown, unknown>>;
}

const signalRunState = new WeakMap<AbortSignal, DoctorRunBudget>();

const registeredDaemonProbes = new WeakMap<DoctorService, WeakSet<DoctorProbe>>();

export function makeDoctorRegistry(options?: {
	readonly defaultTimeoutMs?: number;
	readonly includeCanonicalCategories?: boolean;
}): Effect.Effect<DoctorService, never, Redactor> {
	return Effect.gen(function* () {
		const redactor = yield* Redactor;
		const clock = yield* Clock.Clock;
		const timingOpt = yield* Effect.serviceOption(Timing);
		const nowMs = Option.isSome(timingOpt)
			? timingOpt.value.wallMs
			: () => clock.currentTimeMillisUnsafe();
		const monotonicMs = Option.isSome(timingOpt)
			? () => Number(timingOpt.value.monotonicNanos()) / 1_000_000
			: () => Number(clock.monotonicTimeNanosUnsafe()) / 1_000_000;
		const sleepMs = Option.isSome(timingOpt)
			? timingOpt.value.sleep
			: (ms: number) => clock.sleep(Duration.millis(ms));

		const defaultTimeoutMs = options?.defaultTimeoutMs ?? DOCTOR_DEFAULT_TIMEOUT_MS;
		const groups = new Map<string, DoctorGroupState>();

		if (options?.includeCanonicalCategories ?? true) {
			for (const category of CANONICAL_DOCTOR_CATEGORIES) {
				groups.set(category, {
					name: category,
					expected: [...CANONICAL_DOCTOR_MEASUREMENTS[category]],
					primary: undefined,
					supplements: [],
				});
			}
		}

		const expect = (category: string, codes: readonly string[]): Effect.Effect<void, DoctorError> =>
			Effect.suspend(() => {
				if (
					!IDENTIFIER_RE.test(category) ||
					codes.length === 0 ||
					codes.some((code) => !IDENTIFIER_RE.test(code))
				) {
					return Effect.fail(
						new DoctorError({
							code: "invalid_category",
							message: "invalid doctor check name",
						}),
					);
				}
				const existing = groups.get(category);
				if (existing) {
					for (const code of codes) {
						if (!existing.expected.includes(code)) {
							existing.expected.push(code);
						}
					}
					return Effect.void;
				}
				groups.set(category, {
					name: category,
					expected: [...codes],
					primary: undefined,
					supplements: [],
				});
				return Effect.void;
			});

		const register = (
			category: string,
			probe: DoctorProbe,
			probeOptions?: DoctorProbeOptions,
		): Effect.Effect<void, DoctorError> =>
			Effect.suspend(() => {
				if (!IDENTIFIER_RE.test(category)) {
					return Effect.fail(
						new DoctorError({ code: "invalid_category", message: "invalid doctor category" }),
					);
				}
				const timeoutMs = probeOptions?.timeoutMs ?? defaultTimeoutMs;
				const entry: ProbeEntry = {
					probe,
					timeoutMs,
					...(probeOptions?.remediationCommand !== undefined
						? { remediationCommand: probeOptions.remediationCommand }
						: {}),
				};
				const existing = groups.get(category);
				if (existing) {
					if (existing.primary !== undefined) {
						if (existing.primary.probe === probe) {
							return Effect.void;
						}
						return Effect.fail(
							new DoctorError({
								code: "duplicate_category",
								message: `duplicate doctor category: ${category}`,
							}),
						);
					}
					existing.primary = entry;
				} else {
					groups.set(category, {
						name: category,
						expected: [],
						primary: entry,
						supplements: [],
					});
				}
				return Effect.void;
			});

		const supplement = (
			category: string,
			probe: DoctorProbe,
			probeOptions?: DoctorProbeOptions,
		): Effect.Effect<void, DoctorError> =>
			Effect.suspend(() => {
				const existing = groups.get(category);
				if (!existing) {
					return Effect.fail(
						new DoctorError({
							code: "unknown_category",
							message: `Unknown doctor category: ${category}`,
						}),
					);
				}
				existing.supplements.push({
					probe,
					timeoutMs: probeOptions?.timeoutMs ?? defaultTimeoutMs,
					...(probeOptions?.remediationCommand !== undefined
						? { remediationCommand: probeOptions.remediationCommand }
						: {}),
				});
				return Effect.void;
			});

		const orderedCategories = (): string[] =>
			Array.from(groups.keys()).sort((a, b) => {
				const orderDiff = categorySortOrder(a) - categorySortOrder(b);
				if (orderDiff !== 0) return orderDiff;
				return a < b ? -1 : a > b ? 1 : 0;
			});

		const failRow = (category: string, entry: ProbeEntry, suffix: string, detail: string) =>
			diagnosticDoctorRow(
				{
					code: `${category}.${suffix}`,
					status: "fail",
					detail,
					...(entry.remediationCommand !== undefined ? { command: entry.remediationCommand } : {}),
				},
				redactor,
			);

		const runProbeIsolated = (
			category: string,
			entry: ProbeEntry,
			runBudget: DoctorRunBudget,
		): Effect.Effect<readonly DoctorRow[]> =>
			Effect.gen(function* () {
				const timedOut = () =>
					failRow(
						category,
						entry,
						"timeout",
						`The ${category} diagnostic probe exceeded the ${entry.timeoutMs}ms budget.`,
					);
				const probeFailed = () =>
					failRow(
						category,
						entry,
						"probe_failed",
						`The ${category} diagnostic probe failed with an internal error.`,
					);
				const remainingMs = Math.max(
					0,
					Math.min(entry.timeoutMs, Math.floor(runBudget.deadlineMs - monotonicMs())),
				);
				if (remainingMs <= 0) return [timedOut()];

				const timeoutController = new AbortController();
				const probeSignal = AbortSignal.any([runBudget.runSignal, timeoutController.signal]);
				signalRunState.set(probeSignal, runBudget);
				const done = yield* Deferred.make<Exit.Exit<readonly DoctorRow[], unknown>>();
				// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): isolate probes on a detached fiber completing a Deferred so uninterruptible probes or hanging finalizers can never stall the doctor report past its budget, while onInterrupt/run cleanup immediately interrupts the detached fiber.
				const probeFiber = yield* Effect.forkDetach(
					Effect.exit(Effect.suspend(() => entry.probe(probeSignal))).pipe(
						Effect.flatMap((ex) => Deferred.succeed(done, ex)),
					),
				);
				runBudget.detachedFibers.add(probeFiber);
				const stopProbe = Effect.sync(() => timeoutController.abort()).pipe(
					Effect.andThen(Effect.forkDetach(Fiber.interrupt(probeFiber))),
				);

				const outcome = yield* Effect.raceFirst(
					Deferred.await(done).pipe(Effect.map(Option.some)),
					sleepMs(remainingMs).pipe(Effect.as(Option.none())),
				).pipe(Effect.onInterrupt(() => stopProbe));
				if (Option.isNone(outcome)) {
					yield* stopProbe;
					return [timedOut()];
				}
				runBudget.detachedFibers.delete(probeFiber);
				const probeExit = outcome.value;
				if (!Exit.isSuccess(probeExit) || !Array.isArray(probeExit.value)) return [probeFailed()];

				const validRows: DoctorRow[] = [];
				let invalidCount = 0;
				for (const rawRow of probeExit.value) {
					try {
						validRows.push(diagnosticDoctorRow(rawRow, redactor));
					} catch {
						invalidCount += 1;
					}
				}
				if (invalidCount > 0) {
					validRows.push(
						failRow(
							category,
							entry,
							"invalid_row",
							`${invalidCount} diagnostic row(s) emitted by ${category} failed schema validation.`,
						),
					);
				}
				return validRows;
			});

		const runGroup = (
			group: DoctorGroupState,
			runBudget: DoctorRunBudget,
		): Effect.Effect<readonly DoctorRow[]> =>
			Effect.gen(function* () {
				const allProbes = group.primary ? [group.primary, ...group.supplements] : group.supplements;
				if (allProbes.length === 0) {
					return group.expected.map((code) => ({
						code,
						status: "unknown" as const,
						detail: "The service that supplies this measurement is unavailable.",
					}));
				}

				const rowsBySource = yield* Effect.forEach(
					allProbes,
					(entry) => runProbeIsolated(group.name, entry, runBudget),
					{ concurrency: "unbounded" },
				);

				const seen = new Set<string>();
				const preferred = new Map<string, { readonly source: number; readonly level: number }>();
				rowsBySource.forEach((observations, source) => {
					for (const row of observations) {
						seen.add(row.code);
						if (!group.expected.includes(row.code)) continue;
						const level = SOURCE_PRECEDENCE_RANK[row.status];
						if (level > (preferred.get(row.code)?.level ?? -1)) {
							preferred.set(row.code, { source, level });
						}
					}
				});

				const emittedKeys = new Set<string>();
				const merged: DoctorRow[] = [];
				rowsBySource.forEach((observations, source) => {
					for (const row of observations) {
						const selected = preferred.get(row.code);
						if (selected && source !== selected.source) continue;
						const key = JSON.stringify(row);
						if (emittedKeys.has(key)) continue;
						emittedKeys.add(key);
						merged.push(row);
					}
				});

				for (const code of group.expected) {
					if (!seen.has(code)) {
						merged.push({
							code,
							status: "unknown",
							detail: "The service did not supply this measurement.",
						});
					}
				}
				return merged;
			});

		const run = (category?: string): Effect.Effect<readonly DoctorRow[], DoctorError> =>
			Effect.gen(function* () {
				const selectedGroups: DoctorGroupState[] = [];
				for (const name of category !== undefined ? [category] : orderedCategories()) {
					const group = groups.get(name);
					if (!group) {
						return yield* new DoctorError({
							code: "unknown_category",
							message: `Unknown doctor category: ${name}`,
						});
					}
					selectedGroups.push(group);
				}
				const runController = new AbortController();
				const runBudget: DoctorRunBudget = {
					deadlineMs: monotonicMs() + defaultTimeoutMs,
					runKey: {},
					runSignal: runController.signal,
					detachedFibers: new Set(),
				};
				// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): execute selected doctor categories concurrently under one shared run budget while preserving deterministic category output order and interrupting all detached fibers on exit or caller interruption.
				const groupedRows = yield* Effect.forEach(
					selectedGroups,
					(group) => runGroup(group, runBudget),
					{ concurrency: "unbounded" },
				).pipe(
					Effect.ensuring(
						Effect.gen(function* () {
							runController.abort();
							for (const fiber of runBudget.detachedFibers) {
								yield* Effect.forkDetach(Fiber.interrupt(fiber));
							}
							runBudget.detachedFibers.clear();
						}),
					),
				);
				return groupedRows.flat();
			});

		const report = (category?: string): Effect.Effect<DoctorReport, DoctorError> =>
			Effect.gen(function* () {
				const rows = yield* run(category);
				const status = rollupDoctorStatus(rows);
				return {
					status,
					exitCode: doctorExitCode(status),
					generatedAt: new Date(nowMs()).toISOString(),
					categories: category !== undefined ? [category] : orderedCategories(),
					rows,
				};
			});

		return {
			expect,
			register,
			supplement,
			categories: orderedCategories,
			run,
			report,
		};
	});
}

export function makeLocalDoctor(
	options: LocalDoctorOptions,
): Effect.Effect<DoctorService, DoctorError, Redactor> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const timingOpt = yield* Effect.serviceOption(Timing);
		const nowMs = Option.isSome(timingOpt)
			? timingOpt.value.wallMs
			: () => clock.currentTimeMillisUnsafe();
		const monotonicMs = Option.isSome(timingOpt)
			? () => Number(timingOpt.value.monotonicNanos()) / 1_000_000
			: () => Number(clock.monotonicTimeNanosUnsafe()) / 1_000_000;

		const defaultTimeoutMs = options.defaultTimeoutMs ?? DOCTOR_DEFAULT_TIMEOUT_MS;
		const doctor = yield* makeDoctorRegistry({
			defaultTimeoutMs,
			includeCanonicalCategories: true,
		});

		yield* doctor.register(
			"native",
			(signal) =>
				Effect.tryPromise({
					try: () => collectNativeLocalRows(options, signal),
					catch: (error) => error,
				}),
			{ timeoutMs: defaultTimeoutMs },
		);
		if (options.nativeProbe) {
			yield* doctor.supplement("native", options.nativeProbe, { timeoutMs: defaultTimeoutMs });
		}

		yield* doctor.register(
			"policy",
			(signal) =>
				Effect.tryPromise({
					try: () => collectLocalPolicyChecks(resolve(options.home), nowMs(), signal),
					catch: (error) => error,
				}),
			{ timeoutMs: defaultTimeoutMs },
		);

		yield* doctor.register(
			"telemetry",
			(signal) =>
				Effect.tryPromise({
					try: () => collectTelemetryLocalRows(options, signal),
					catch: (error) => error,
				}),
			{ timeoutMs: defaultTimeoutMs },
		);

		yield* doctor.register("ledger", defaultLedgerProbe(options.home, options.verifySignature), {
			timeoutMs: defaultTimeoutMs,
			remediationCommand: "hudson audit verify",
		});
		if (options.ledgerStatus) {
			yield* doctor.supplement("ledger", options.ledgerStatus, { timeoutMs: defaultTimeoutMs });
		}

		const storageInternalBudgetMs =
			defaultTimeoutMs > 50
				? Math.max(50, Math.min(defaultTimeoutMs - 50, Math.floor(defaultTimeoutMs * 0.8)))
				: Math.max(1, Math.floor(defaultTimeoutMs * 0.8));

		yield* doctor.register(
			"storage",
			(signal) =>
				Effect.tryPromise({
					try: () =>
						collectStorageLocalRows(options, nowMs, monotonicMs, storageInternalBudgetMs, signal),
					catch: (error) => error,
				}),
			{ timeoutMs: defaultTimeoutMs },
		);

		if (options.migrationsProbe) {
			yield* doctor.register("migrations", options.migrationsProbe, {
				timeoutMs: defaultTimeoutMs,
			});
		}
		if (options.custodyProbe) {
			yield* doctor.register("custody", options.custodyProbe, { timeoutMs: defaultTimeoutMs });
		}
		if (options.hooksProbe) {
			yield* doctor.register("hooks", options.hooksProbe, { timeoutMs: defaultTimeoutMs });
		}

		return doctor;
	});
}

export function DoctorLive(
	options: LocalDoctorOptions,
): Layer.Layer<Doctor, DoctorError, Redactor> {
	return Layer.effect(Doctor, makeLocalDoctor(options));
}

export function daemonRowCategory(code: string): DoctorCategory {
	if (code === "caps.near_limit" || code.startsWith("policy.")) return "policy";
	if (code.startsWith("audit.")) return "ledger";
	if (code.startsWith("telemetry.") || code.startsWith("crashes.")) return "telemetry";
	if (code.startsWith("sqlite.") || code.startsWith("disk.") || code.startsWith("memory.")) {
		return "storage";
	}
	if (code.startsWith("migrations.")) return "migrations";
	if (code.startsWith("custody.") || code.startsWith("secrets.")) return "custody";
	if (code.startsWith("hooks.") || code.startsWith("mcp.")) return "hooks";
	return "native";
}

export function registerDaemonDoctorRows(
	doctor: DoctorService,
	probe: DoctorProbe,
): Effect.Effect<void, DoctorError> {
	return Effect.gen(function* () {
		let seen = registeredDaemonProbes.get(doctor);
		if (!seen) {
			seen = new WeakSet<DoctorProbe>();
			registeredDaemonProbes.set(doctor, seen);
		}
		if (seen.has(probe)) {
			return;
		}
		seen.add(probe);

		// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): memoize the shared daemon probe per doctor run so fanning out across 8 canonical categories invokes the daemon once instead of 8 times.
		const runCache = new WeakMap<
			object,
			{
				readonly deferred: Deferred.Deferred<Exit.Exit<readonly DoctorRow[], unknown>>;
				fiber?: Fiber.Fiber<unknown, unknown>;
			}
		>();
		const sharedProbe = (signal: AbortSignal): Effect.Effect<readonly DoctorRow[], unknown> =>
			Effect.gen(function* () {
				const state = signalRunState.get(signal);
				const key = state?.runKey ?? signal;
				const sharedSignal = state?.runSignal ?? signal;
				let entry = runCache.get(key);
				if (!entry) {
					const deferred = Deferred.makeUnsafe<Exit.Exit<readonly DoctorRow[], unknown>>();
					entry = { deferred };
					runCache.set(key, entry);
					const daemonFiber = yield* Effect.forkDetach(
						Effect.exit(Effect.suspend(() => probe(sharedSignal))).pipe(
							Effect.flatMap((ex) => Deferred.succeed(deferred, ex)),
						),
					);
					entry.fiber = daemonFiber;
					state?.detachedFibers.add(daemonFiber);
				}
				const targetEntry = entry;
				const exit = yield* Deferred.await(targetEntry.deferred).pipe(
					Effect.onInterrupt(() =>
						!state && targetEntry.fiber
							? Effect.forkDetach(Fiber.interrupt(targetEntry.fiber))
							: Effect.void,
					),
				);
				if (targetEntry.fiber) {
					state?.detachedFibers.delete(targetEntry.fiber);
				}
				return yield* exit;
			});

		for (const category of CANONICAL_DOCTOR_CATEGORIES) {
			yield* doctor.supplement(category, (signal) =>
				sharedProbe(signal).pipe(
					Effect.map((rows) => rows.filter((row) => daemonRowCategory(row.code) === category)),
				),
			);
		}
	});
}
