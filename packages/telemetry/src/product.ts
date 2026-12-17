import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import {
	computeRetryDelayMs,
	makeTimingFromClock,
	type RetryPolicy,
	Timing,
} from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
	type AnonymizedChannelTarget,
	anonymizeChannelTarget,
	bucketCount,
	type CrashFrame,
	type CrashReport,
	type CrashReportTarget,
	type FormattedLocalCrashRecord,
	isCrashCoordinate,
	isCrashReport,
	isPlainRecord,
	isProductBatch,
	isProductEvent,
	isReleaseAsset,
	type LocalCrashObservation,
	PRODUCT_FIELDS,
	PRODUCT_MAX_BATCH_EVENTS,
	PRODUCT_MAX_CRASH_FRAMES,
	PRODUCT_MAX_DAILY_BYTES,
	PRODUCT_MAX_LOG_TAIL_BYTES,
	PRODUCT_MAX_OBSERVED_KEYS,
	PRODUCT_MAX_QUEUE_EVENTS,
	PRODUCT_REQUEST_TIMEOUT_MS,
	type ProductArch,
	type ProductBatchEntry,
	type ProductConsent,
	type ProductEvent,
	type ProductOs,
	type ProductStorage,
	ProductTelemetryError,
} from "./product-edge.ts";
import { diagnosticText, Redactor, type RedactorService, scrubHomePaths } from "./redact.ts";

export * from "./product-edge.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const INSTALL_STORAGE_KEY = "hudson:product:install:v1";
const BUDGET_STORAGE_KEY = "hudson:product:bytes:v1";
const LOCAL_SALT_STORAGE_KEY = "hudson:product:channel-salt:v1";

const PRODUCT_RETRY_POLICY: RetryPolicy = {
	kind: "exponential",
	initialMs: 60_000,
	factor: 2,
	capMs: HOUR_MS,
	jitter: "full",
	maxAttempts: 5,
};

const MAX_STACK_LINE_LENGTH = 2_048;
const MAX_CRASH_SCRUB_BYTES = 4 * 1024 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function posixBasename(pathValue: string): string {
	const trimmed = pathValue.replace(/\/+$/u, "");
	const lastSlash = trimmed.lastIndexOf("/");
	return lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
}

function isEmailLocalCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 46 ||
		code === 95 ||
		code === 37 ||
		code === 43 ||
		code === 45
	);
}

function isEmailDomainCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 46 ||
		code === 45
	);
}

function isAsciiLetterCode(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isValidEmailDomain(text: string, start: number, end: number): boolean {
	if (end - start < 4) return false;
	const lastDot = text.lastIndexOf(".", end - 1);
	if (lastDot <= start) return false;
	const tldLen = end - (lastDot + 1);
	if (tldLen < 2) return false;
	for (let i = lastDot + 1; i < end; i++) {
		if (!isAsciiLetterCode(text.charCodeAt(i))) return false;
	}
	return text.charCodeAt(start) !== 46 && text.charCodeAt(start) !== 45;
}

function scrubEmails(text: string): string {
	if (!text.includes("@")) return text;
	let out = "";
	let lastEmit = 0;
	let floor = 0;
	let pos = 0;
	while (pos < text.length) {
		const at = text.indexOf("@", pos);
		if (at === -1) break;
		let localStart = at;
		while (localStart > floor && isEmailLocalCode(text.charCodeAt(localStart - 1))) {
			localStart -= 1;
		}
		let domainEnd = at + 1;
		while (domainEnd < text.length && isEmailDomainCode(text.charCodeAt(domainEnd))) {
			domainEnd += 1;
		}
		while (
			domainEnd > at + 1 &&
			(text.charCodeAt(domainEnd - 1) === 46 || text.charCodeAt(domainEnd - 1) === 45)
		) {
			domainEnd -= 1;
		}
		if (localStart < at && isValidEmailDomain(text, at + 1, domainEnd)) {
			out += text.slice(lastEmit, localStart);
			out += "[REDACTED]";
			lastEmit = domainEnd;
			floor = domainEnd;
			pos = domainEnd;
		} else {
			floor = at + 1;
			pos = at + 1;
		}
	}
	if (lastEmit === 0) return text;
	return out + text.slice(lastEmit);
}

const STACK_LOCATION_RE = /(?:\(|at\s+|@)([^()\s]+):(\d+):(\d+)\)?$/u;

export function formatCrashReport(
	input: {
		readonly buildId: string;
		readonly os: ProductOs;
		readonly arch: ProductArch;
		readonly target: CrashReportTarget;
		readonly stack: string;
		readonly knownAssets?: ReadonlySet<string>;
	},
	redactor: Pick<RedactorService, "diagnostic">,
): CrashReport | undefined {
	if (!PRODUCT_FIELDS.active_install.appVersion.includes(input.buildId)) {
		return undefined;
	}
	const scrubbedStack = redactor.diagnostic(input.stack);
	const frames: CrashFrame[] = [];
	for (const rawLine of scrubbedStack.split("\n")) {
		if (frames.length >= PRODUCT_MAX_CRASH_FRAMES) break;
		if (rawLine.length > MAX_STACK_LINE_LENGTH) continue;
		const trimmed = rawLine.trim();
		if (trimmed.length === 0) continue;
		const match = STACK_LOCATION_RE.exec(trimmed);
		if (!match) continue;
		const rawPath = match[1] ?? "";
		const cleanLocation = (rawPath.startsWith("file://") ? rawPath.slice(7) : rawPath).replace(
			/\\/gu,
			"/",
		);
		const asset = posixBasename(cleanLocation.split(/[?#]/u)[0] ?? "");
		const line = Number(match[2]);
		const column = Number(match[3]);
		if (
			isReleaseAsset(asset, input.knownAssets) &&
			isCrashCoordinate(line) &&
			line > 0 &&
			isCrashCoordinate(column)
		) {
			frames.push({ asset, line, column });
		}
	}
	if (frames.length === 0) return undefined;
	const candidate: CrashReport = {
		kind: "crash_report",
		buildId: input.buildId,
		os: input.os,
		arch: input.arch,
		target: input.target,
		frames,
	};
	return isCrashReport(candidate, input.knownAssets) ? candidate : undefined;
}

function utf8Tail(text: string, maxBytes: number): string {
	const bytes = textEncoder.encode(text);
	if (bytes.byteLength <= maxBytes) return text;
	let offset = bytes.byteLength - maxBytes;
	while (offset < bytes.byteLength && ((bytes[offset] ?? 0) & 0xc0) === 0x80) {
		offset += 1;
	}
	return textDecoder.decode(bytes.subarray(offset));
}

function boundForCrashScrub(text: string): string {
	const bytes = textEncoder.encode(text);
	if (bytes.byteLength <= MAX_CRASH_SCRUB_BYTES) return text;
	let offset = bytes.byteLength - MAX_CRASH_SCRUB_BYTES;
	while (offset < bytes.byteLength && ((bytes[offset] ?? 0) & 0xc0) === 0x80) {
		offset += 1;
	}
	const tail = textDecoder.decode(bytes.subarray(offset));
	const firstNl = tail.indexOf("\n");
	return firstNl >= 0 ? tail.slice(firstNl + 1) : "";
}

function scrubCrashText(text: string, redactor: Pick<RedactorService, "diagnostic">): string {
	return diagnosticText(scrubEmails(scrubHomePaths(text)), redactor);
}

function scrubCrashTail(text: string, redactor: Pick<RedactorService, "diagnostic">): string {
	// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): redact full crash log before truncating to 64 KiB so secrets straddling the cut boundary never leak
	return utf8Tail(scrubCrashText(boundForCrashScrub(text), redactor), PRODUCT_MAX_LOG_TAIL_BYTES);
}

export function formatLocalCrashRecord(
	crash: LocalCrashObservation,
	redactor: Pick<RedactorService, "diagnostic">,
): FormattedLocalCrashRecord {
	const base: FormattedLocalCrashRecord = {
		schemaVersion: 1,
		requestId: crash.requestId,
		occurredAt: crash.occurredAt,
		process: crash.process,
		exitCode: crash.exitCode,
		signal: crash.signal,
		buildId: redactor.diagnostic(crash.buildId),
		stderr: scrubCrashTail(crash.stderr, redactor),
		...(crash.pid !== undefined ? { pid: crash.pid } : {}),
		...(crash.bootId !== undefined ? { bootId: redactor.diagnostic(crash.bootId) } : {}),
		...(crash.processStart !== undefined
			? { processStart: redactor.diagnostic(crash.processStart) }
			: {}),
		...(crash.process === "runner" && crash.thread !== undefined ? { thread: crash.thread } : {}),
		...(crash.process === "runner" && crash.runnerInstanceId !== undefined
			? { runnerInstanceId: redactor.diagnostic(crash.runnerInstanceId) }
			: {}),
		...(crash.process === "runner" && crash.residency !== undefined
			? { residency: scrubCrashText(crash.residency, redactor) }
			: {}),
		...(crash.process === "runner" && crash.runnerLog !== undefined
			? {
					runnerLog: scrubCrashTail(crash.runnerLog, redactor),
					runnerLogStatus: "available" as const,
				}
			: {}),
	};
	return base;
}

function opaqueObservationKey(installId: string, raw: string): string {
	return hexEncode(sha256(textEncoder.encode(`${installId}\0${raw}`)));
}

interface StoredInstallState {
	usage: boolean;
	crashes: boolean;
	installId: string;
	nextHour: number;
	queue: ProductBatchEntry[];
	pending?: {
		batch: {
			version: 1;
			installId: string;
			events: ProductBatchEntry[];
		};
		attempts: number;
		due: number;
	};
	features: string[];
	usageSince?: number;
	threadDay?: { day: number; seen: string[] };
	observed?: Record<string, number>;
}

interface DailyBudgetState {
	day: number;
	bytes: number;
}

function safeGetItem(storage: ProductStorage, key: string): string | null {
	try {
		return storage.getItem(key);
	} catch {
		return null;
	}
}

function safeSetItem(storage: ProductStorage, key: string, value: string): boolean {
	try {
		storage.setItem(key, value);
		return true;
	} catch {
		return false;
	}
}

function safeRemoveItem(storage: ProductStorage, key: string): boolean {
	try {
		storage.removeItem(key);
		return true;
	} catch {
		return false;
	}
}

function loadJson<T>(storage: ProductStorage, key: string): T | undefined {
	const raw = safeGetItem(storage, key);
	if (!raw) return undefined;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return undefined;
	}
}

export function makeMemoryProductStorage(): ProductStorage {
	const map = new Map<string, string>();
	return {
		getItem: (key) => map.get(key) ?? null,
		setItem: (key, value) => {
			map.set(key, value);
		},
		removeItem: (key) => {
			map.delete(key);
		},
	};
}

type ProductDeliverFn = (endpoint: string, init: RequestInit) => Promise<Response>;

interface ProductTelemetryConfig {
	readonly storage?: ProductStorage;
	readonly endpoint?: string;
	readonly doNotTrack?: () => boolean;
	readonly verifiedUpdateTargets?: () => ReadonlySet<string>;
	readonly knownAssets?: ReadonlySet<string>;
	readonly deliver?: ProductDeliverFn;
	readonly random?: () => number;
}

interface ProductTelemetryService {
	readonly consent: () => ProductConsent;
	readonly trackingDisabled: () => boolean;
	readonly usageSince: () => number | undefined;
	readonly onConsentChanged: (listener: (consent: ProductConsent) => void) => () => void;
	readonly setConsent: (choice: ProductConsent) => Effect.Effect<void, ProductTelemetryError>;
	readonly record: (
		event: ProductEvent | CrashReport,
	) => Effect.Effect<boolean, ProductTelemetryError>;
	readonly observe: (
		event: ProductEvent | CrashReport,
		occurrence: string | undefined,
	) => Effect.Effect<boolean, ProductTelemetryError>;
	readonly threadStarted: (threadId: string) => Effect.Effect<void, ProductTelemetryError>;
	readonly anonymizeChannelTarget: (target: {
		readonly platform?: string;
		readonly rawTarget: string;
	}) => AnonymizedChannelTarget;
	readonly formatCrashReport: (input: {
		readonly buildId: string;
		readonly os: ProductOs;
		readonly arch: ProductArch;
		readonly target: CrashReportTarget;
		readonly stack: string;
	}) => CrashReport | undefined;
	readonly formatLocalCrashRecord: (crash: LocalCrashObservation) => FormattedLocalCrashRecord;
	readonly flush: () => Effect.Effect<void, ProductTelemetryError>;
}

export function makeProductTelemetry(
	config: ProductTelemetryConfig = {},
): Effect.Effect<ProductTelemetryService, never, Scope.Scope | Redactor> {
	return Effect.gen(function* () {
		const redactor = yield* Redactor;
		const scope = yield* Scope.Scope;
		const clock = yield* Clock.Clock;
		const timingOpt = yield* Effect.serviceOption(Timing);
		const timing = Option.isSome(timingOpt) ? timingOpt.value : makeTimingFromClock(clock);

		const storage = config.storage ?? makeMemoryProductStorage();
		const doNotTrack = config.doNotTrack ?? (() => false);
		const deliver: ProductDeliverFn =
			config.deliver ?? ((endpoint, init) => globalThis.fetch(endpoint, init));
		const stateLock = Semaphore.makeUnsafe(1);
		const lifetime = new AbortController();
		const consentListeners = new Set<(consent: ProductConsent) => void>();
		// invariant(product-telemetry): anonymous install/event IDs and local salts must be UUID v4 so creation timestamps never leak into telemetry batches
		const mintAnonymousUuidV4 = (): string => crypto.randomUUID();
		let ephemeralSalt = mintAnonymousUuidV4();

		let activeRequest: AbortController | undefined;
		let scheduledFiber: Fiber.Fiber<void, never> | undefined;
		let lastConsent: ProductConsent = { usage: false, crashes: false };
		let minNextFlushAtMs = 0;
		let storageFailureStreak = 0;

		function recordStorageWriteResult(ok: boolean, now: number, fallbackFloorMs?: number): boolean {
			if (ok) {
				storageFailureStreak = 0;
				return true;
			}
			storageFailureStreak += 1;
			const backoffMs = Math.min(HOUR_MS, 60_000 * 2 ** Math.min(6, storageFailureStreak - 1));
			minNextFlushAtMs = Math.max(minNextFlushAtMs, fallbackFloorMs ?? now + backoffMs);
			return false;
		}

		function readStoredStateRaw(): StoredInstallState | undefined {
			const state = loadJson<StoredInstallState>(storage, INSTALL_STORAGE_KEY);
			if (
				!state ||
				!isPlainRecord(state) ||
				typeof state.installId !== "string" ||
				!Array.isArray(state.queue) ||
				!Array.isArray(state.features) ||
				!Number.isFinite(state.nextHour)
			) {
				return undefined;
			}
			return state;
		}

		function readState(): StoredInstallState | undefined {
			if (doNotTrack()) return undefined;
			return readStoredStateRaw();
		}

		function saveState(state: StoredInstallState): boolean {
			const ok = safeSetItem(storage, INSTALL_STORAGE_KEY, JSON.stringify(state));
			if (ok) storageFailureStreak = 0;
			return ok;
		}

		function localChannelSalt(): string {
			const state = readState();
			const optedIn = state !== undefined && (state.usage || state.crashes);
			if (!optedIn) {
				return ephemeralSalt;
			}
			const existing = safeGetItem(storage, LOCAL_SALT_STORAGE_KEY);
			if (existing && existing.length >= 16) return existing;
			safeSetItem(storage, LOCAL_SALT_STORAGE_KEY, ephemeralSalt);
			return ephemeralSalt;
		}

		function currentConsent(): ProductConsent {
			const state = readState();
			return { usage: state?.usage === true, crashes: state?.crashes === true };
		}

		function ensureThreadDay(
			state: StoredInstallState,
			now: number,
		): { day: number; seen: string[] } {
			const today = Math.floor(now / DAY_MS);
			const previous = state.threadDay;
			const validPrevious =
				previous !== undefined &&
				isPlainRecord(previous) &&
				Number.isSafeInteger(previous.day) &&
				Array.isArray(previous.seen);
			if (validPrevious && previous.day < today) {
				state.queue.push({
					id: mintAnonymousUuidV4(),
					event: {
						kind: "threads_started",
						fields: { count: bucketCount(previous.seen.length) },
					},
				});
			}
			if (!validPrevious || previous.day < today) {
				state.threadDay = { day: today, seen: [] };
			}
			return state.threadDay as { day: number; seen: string[] };
		}

		const cancelScheduled: Effect.Effect<void> = Effect.suspend(() => {
			const current = scheduledFiber;
			scheduledFiber = undefined;
			if (!current) return Effect.void;
			const running = Fiber.getCurrent();
			// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): never self-interrupt the scheduled timer fiber when rescheduling from inside flushEffect
			if (running && running.id === current.id) return Effect.void;
			return Fiber.interrupt(current);
		});

		const scheduleNextFlush: Effect.Effect<void> = Effect.gen(function* () {
			yield* cancelScheduled;
			if (lifetime.signal.aborted || !config.endpoint) return;
			const state = readState();
			if (!state) return;
			const due = Math.max(state.pending?.due ?? state.nextHour, minNextFlushAtMs);
			const delayMs = Math.max(0, due - timing.wallMs());
			const nextFiber = yield* timing.sleep(delayMs).pipe(
				Effect.flatMap(() =>
					Effect.gen(function* () {
						const self = Fiber.getCurrent();
						if (scheduledFiber && self && scheduledFiber.id === self.id) {
							scheduledFiber = undefined;
						}
						yield* Effect.result(flushEffect);
					}),
				),
				Effect.asVoid,
				Effect.forkDetach({ startImmediately: true }),
			);
			scheduledFiber = nextFiber;
		});

		const refreshConsent: Effect.Effect<void> = Effect.gen(function* () {
			const current = currentConsent();
			if ((lastConsent.usage && !current.usage) || (lastConsent.crashes && !current.crashes)) {
				activeRequest?.abort();
			}
			const changed =
				lastConsent.usage !== current.usage || lastConsent.crashes !== current.crashes;
			lastConsent = current;
			yield* scheduleNextFlush;
			if (changed) {
				for (const listener of consentListeners) {
					listener(current);
				}
			}
		});

		const setConsentEffect = (choice: ProductConsent): Effect.Effect<void, ProductTelemetryError> =>
			Effect.gen(function* () {
				activeRequest?.abort();
				yield* stateLock.withPermits(1)(
					Effect.gen(function* () {
						// invariant(01-effect-v4-core-layers-protocol-store §ObservabilityLive): honor consent revocation and purge persisted state even while doNotTrack is active
						if (!choice.usage && !choice.crashes) {
							safeRemoveItem(storage, INSTALL_STORAGE_KEY);
							safeRemoveItem(storage, LOCAL_SALT_STORAGE_KEY);
							ephemeralSalt = mintAnonymousUuidV4();
							minNextFlushAtMs = 0;
							storageFailureStreak = 0;
							return;
						}
						if (doNotTrack()) {
							const stored = readStoredStateRaw();
							if (!stored) return;
							const nextUsage = stored.usage && choice.usage;
							const nextCrashes = stored.crashes && choice.crashes;
							if (!nextUsage && !nextCrashes) {
								safeRemoveItem(storage, INSTALL_STORAGE_KEY);
								safeRemoveItem(storage, LOCAL_SALT_STORAGE_KEY);
								ephemeralSalt = mintAnonymousUuidV4();
								minNextFlushAtMs = 0;
								storageFailureStreak = 0;
								return;
							}
							stored.usage = nextUsage;
							stored.crashes = nextCrashes;
							if (!nextUsage) {
								delete stored.threadDay;
								delete stored.observed;
								stored.features = [];
							}
							const verified = config.verifiedUpdateTargets?.();
							const permitted = (entry: ProductBatchEntry): boolean =>
								(isProductEvent(entry.event, verified) ||
									isCrashReport(entry.event, config.knownAssets)) &&
								(entry.event.kind === "crash_report" ? nextCrashes : nextUsage);
							stored.queue = stored.queue.filter(permitted);
							if (stored.pending) {
								stored.pending.batch.events = stored.pending.batch.events.filter(permitted);
								if (stored.pending.batch.events.length === 0) {
									delete stored.pending;
								}
							}
							saveState(stored);
							return;
						}
						const prior = readState();
						const now = timing.wallMs();
						const install: StoredInstallState = prior ?? {
							installId: mintAnonymousUuidV4(),
							nextHour: now + HOUR_MS,
							queue: [],
							features: [],
							usage: false,
							crashes: false,
						};
						if (choice.usage && !install.usage) {
							install.usageSince = now;
							install.threadDay = { day: Math.floor(now / DAY_MS), seen: [] };
						}
						if (!choice.usage) {
							delete install.threadDay;
							delete install.observed;
							install.features = [];
						}
						install.usage = choice.usage;
						install.crashes = choice.crashes;
						const verified = config.verifiedUpdateTargets?.();
						const permitted = (entry: ProductBatchEntry): boolean =>
							(isProductEvent(entry.event, verified) ||
								isCrashReport(entry.event, config.knownAssets)) &&
							(entry.event.kind === "crash_report" ? choice.crashes : choice.usage);
						install.queue = install.queue.filter(permitted);
						if (install.pending) {
							install.pending.batch.events = install.pending.batch.events.filter(permitted);
							if (install.pending.batch.events.length === 0) {
								delete install.pending;
							}
						}
						saveState(install);
					}),
				);
				yield* refreshConsent;
			});

		const observeEffect = (
			event: ProductEvent | CrashReport,
			occurrence: string | undefined,
		): Effect.Effect<boolean, ProductTelemetryError> =>
			Effect.gen(function* () {
				const verified = config.verifiedUpdateTargets?.();
				if (!isProductEvent(event, verified) && !isCrashReport(event, config.knownAssets)) {
					return false;
				}
				const prior = readState();
				if (!prior || !(event.kind === "crash_report" ? prior.crashes : prior.usage)) {
					return false;
				}
				const key =
					occurrence !== undefined ? opaqueObservationKey(prior.installId, occurrence) : undefined;
				return yield* stateLock.withPermits(1)(
					Effect.sync(() => {
						const state = readState();
						if (
							!state ||
							state.installId !== prior.installId ||
							!(event.kind === "crash_report" ? state.crashes : state.usage) ||
							state.queue.length >= PRODUCT_MAX_QUEUE_EVENTS
						) {
							return false;
						}
						if (key !== undefined) {
							const now = timing.wallMs();
							state.observed ??= {};
							const seen = state.observed;
							if (Object.hasOwn(seen, key)) return true;
							for (const [k, at] of Object.entries(seen)) {
								if (at < now - DAY_MS) delete seen[k];
							}
							if (Object.keys(seen).length >= PRODUCT_MAX_OBSERVED_KEYS) return false;
							seen[key] = now;
						}
						if (event.kind === "first_use") {
							if (state.features.includes(event.fields.feature)) return true;
							state.features.push(event.fields.feature);
						}
						state.queue.push({ id: mintAnonymousUuidV4(), event });
						return saveState(state);
					}),
				);
			});

		const threadStartedEffect = (threadId: string): Effect.Effect<void, ProductTelemetryError> =>
			Effect.gen(function* () {
				const prior = readState();
				if (!prior?.usage) return;
				const digest = opaqueObservationKey(prior.installId, threadId);
				yield* stateLock.withPermits(1)(
					Effect.sync(() => {
						const state = readState();
						if (!state?.usage || state.installId !== prior.installId) return;
						const { seen } = ensureThreadDay(state, timing.wallMs());
						if (seen.length >= 101 || seen.includes(digest)) return;
						seen.push(digest);
						saveState(state);
					}),
				);
			});

		const flushEffect: Effect.Effect<void, ProductTelemetryError> = Effect.gen(function* () {
			const endpoint = config.endpoint;
			if (!endpoint) return;

			const requestController = new AbortController();
			const activeSignal = AbortSignal.any([requestController.signal, lifetime.signal]);

			const prepared = yield* stateLock.withPermits(1)(
				Effect.gen(function* () {
					if (activeSignal.aborted) return undefined;
					const state = readState();
					if (!state) return undefined;
					const now = timing.wallMs();
					if (!state.pending) {
						if (now < state.nextHour) return undefined;
						state.nextHour = now + HOUR_MS;
						if (state.usage) ensureThreadDay(state, now);
						if (state.queue.length === 0) {
							recordStorageWriteResult(saveState(state), now, state.nextHour);
							return undefined;
						}
						state.pending = {
							batch: {
								version: 1,
								installId: state.installId,
								events: state.queue.splice(0, PRODUCT_MAX_BATCH_EVENTS),
							},
							attempts: 0,
							due: now,
						};
					}
					const pending = state.pending;
					if (now < pending.due) return undefined;
					const verified = config.verifiedUpdateTargets?.();
					if (
						pending.attempts >= PRODUCT_RETRY_POLICY.maxAttempts ||
						!isProductBatch(pending.batch, verified, config.knownAssets) ||
						pending.batch.events.some(({ event }) =>
							event.kind === "crash_report" ? !state.crashes : !state.usage,
						)
					) {
						delete state.pending;
						recordStorageWriteResult(saveState(state), now, now + HOUR_MS);
						return undefined;
					}
					let body = JSON.stringify(pending.batch);
					let bytes = textEncoder.encode(body).byteLength;
					if (bytes > PRODUCT_MAX_DAILY_BYTES) {
						let used = textEncoder.encode(
							JSON.stringify({ ...pending.batch, events: [] }),
						).byteLength;
						let count = 0;
						for (const entry of pending.batch.events) {
							used += textEncoder.encode(JSON.stringify(entry)).byteLength + Number(count > 0);
							if (used > PRODUCT_MAX_DAILY_BYTES) break;
							count += 1;
						}
						if (count === 0) {
							return yield* Effect.fail(
								new ProductTelemetryError({
									code: "oversize_event",
									message: "A valid telemetry event exceeds the daily allowance",
								}),
							);
						}
						state.queue.unshift(...pending.batch.events.splice(count));
						body = JSON.stringify(pending.batch);
						bytes = textEncoder.encode(body).byteLength;
					}
					const today = Math.floor(now / DAY_MS);
					const lastBudget = loadJson<DailyBudgetState>(storage, BUDGET_STORAGE_KEY);
					const budget: DailyBudgetState =
						lastBudget && lastBudget.day >= today ? lastBudget : { day: today, bytes: 0 };
					if (budget.bytes + bytes > PRODUCT_MAX_DAILY_BYTES) {
						pending.due = (budget.day + 1) * DAY_MS;
						recordStorageWriteResult(saveState(state), now, pending.due);
						return undefined;
					}
					budget.bytes += bytes;
					if (
						!recordStorageWriteResult(
							safeSetItem(storage, BUDGET_STORAGE_KEY, JSON.stringify(budget)),
							now,
						)
					) {
						return undefined;
					}
					pending.attempts += 1;
					pending.due = now + 60_000;
					if (!recordStorageWriteResult(saveState(state), now)) {
						return undefined;
					}
					activeRequest = requestController;
					return {
						body,
						firstEventId: pending.batch.events[0]?.id,
						attempt: pending.attempts,
					};
				}),
			);

			if (!prepared) {
				yield* scheduleNextFlush;
				return;
			}

			const delivered = yield* timing
				.withDeadline(
					Effect.tryPromise({
						try: async (requestSignal) => {
							const response = await deliver(endpoint, {
								method: "POST",
								headers: { "Content-Type": "text/plain;charset=UTF-8" },
								body: prepared.body,
								credentials: "omit",
								referrerPolicy: "no-referrer",
								redirect: "error",
								signal: AbortSignal.any([activeSignal, requestSignal]),
							});
							const ok = response.ok;
							await response.body?.cancel();
							return ok;
						},
						catch: (error) =>
							new ProductTelemetryError({
								code: "delivery_failed",
								message: error instanceof Error ? error.message : String(error),
								cause: error,
							}),
					}),
					PRODUCT_REQUEST_TIMEOUT_MS,
					{ signal: activeSignal },
				)
				.pipe(
					Effect.result,
					Effect.ensuring(
						Effect.sync(() => {
							if (activeRequest === requestController) activeRequest = undefined;
						}),
					),
				);
			const succeeded = delivered._tag === "Success" && delivered.success;

			yield* stateLock.withPermits(1)(
				Effect.sync(() => {
					const state = readState();
					const pending = state?.pending;
					if (
						!state ||
						!pending ||
						pending.attempts !== prepared.attempt ||
						pending.batch.events[0]?.id !== prepared.firstEventId
					) {
						return;
					}
					if (succeeded || pending.attempts >= PRODUCT_RETRY_POLICY.maxAttempts) {
						delete state.pending;
					} else {
						const delay = Math.max(
							1,
							computeRetryDelayMs(
								PRODUCT_RETRY_POLICY,
								{ attempt: pending.attempts },
								config.random,
							),
						);
						pending.due = timing.wallMs() + delay;
					}
					recordStorageWriteResult(saveState(state), timing.wallMs());
				}),
			);

			yield* scheduleNextFlush;
		});

		lastConsent = currentConsent();
		yield* scheduleNextFlush;

		yield* Scope.addFinalizer(
			scope,
			Effect.uninterruptible(
				Effect.gen(function* () {
					lifetime.abort();
					activeRequest?.abort();
					yield* cancelScheduled;
				}),
			),
		);

		const service: ProductTelemetryService = {
			consent: currentConsent,
			trackingDisabled: () => doNotTrack(),
			usageSince: () => {
				const state = readState();
				return state?.usage ? state.usageSince : undefined;
			},
			onConsentChanged(listener) {
				consentListeners.add(listener);
				return () => {
					consentListeners.delete(listener);
				};
			},
			setConsent: setConsentEffect,
			record: (event) => observeEffect(event, undefined),
			observe: observeEffect,
			threadStarted: threadStartedEffect,
			anonymizeChannelTarget(target) {
				return anonymizeChannelTarget(target, localChannelSalt(), redactor);
			},
			formatCrashReport: (input) =>
				formatCrashReport(
					{ ...input, ...(config.knownAssets ? { knownAssets: config.knownAssets } : {}) },
					redactor,
				),
			formatLocalCrashRecord: (crash) => formatLocalCrashRecord(crash, redactor),
			flush: () => flushEffect,
		};

		return service;
	});
}
