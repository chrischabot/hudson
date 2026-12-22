import { signedBytes } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import {
	MODEL_FAMILIES,
	NATIVE_OPENAI_MODELS,
	OPTIONAL_ANTHROPIC_MODELS,
	OPTIONAL_GOOGLE_MODELS,
} from "@hudson/protocol/harness-models";
import type { RequestId, ThreadId } from "@hudson/protocol/ids";
import { parseSemVer, ReleaseFeedSchema, UPDATE_FEED_DOMAIN } from "@hudson/protocol/release";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const ALL_CATALOGUE_MODELS = [
	...NATIVE_OPENAI_MODELS,
	...OPTIONAL_ANTHROPIC_MODELS,
	...OPTIONAL_GOOGLE_MODELS,
] as const;

const WORKSPACE_RELEASE_VERSIONS = ["0.0.0", "0.1.0"] as const;

const PRODUCT_CATALOGUE = {
	apps: WORKSPACE_RELEASE_VERSIONS as readonly string[],
	runners: WORKSPACE_RELEASE_VERSIONS as readonly string[],
	modelIds: [...new Set(ALL_CATALOGUE_MODELS.map((model) => model.slug))] as readonly string[],
	models: [
		...new Set([
			...MODEL_FAMILIES,
			...ALL_CATALOGUE_MODELS.flatMap((model) => (model.family ? [model.family] : [])),
		]),
	] as readonly string[],
} as const;

const COUNT_BUCKETS = ["0", "1-5", "6-20", "21-100", "101+"] as const;
type CountBucket = (typeof COUNT_BUCKETS)[number];

const PRODUCT_OS_LIST = ["macos", "linux", "windows", "ios", "android", "web"] as const;
export type ProductOs = (typeof PRODUCT_OS_LIST)[number];

const PRODUCT_ARCH_LIST = ["arm64", "x64", "web"] as const;
export type ProductArch = (typeof PRODUCT_ARCH_LIST)[number];

const CRASH_REPORT_TARGETS = [
	"bun-darwin-arm64",
	"bun-darwin-x64",
	"bun-linux-arm64",
	"bun-linux-x64",
	"bun-linux-arm64-musl",
	"bun-linux-x64-musl",
	"desktop-macos-arm64",
	"desktop-macos-x64",
	"desktop-linux-arm64",
	"desktop-linux-x64",
	"desktop-windows-x64",
	"web",
	"mobile",
] as const;
export type CrashReportTarget = (typeof CRASH_REPORT_TARGETS)[number];

export const KNOWN_RELEASE_ASSETS = [
	"hudson",
	"main.js",
	"main.cjs",
	"worker.js",
	"renderer.js",
	"runner.js",
	"broker.js",
] as const;

const CHANNEL_PLATFORMS = [
	"telegram",
	"whatsapp",
	"imessage",
	"slack",
	"teams",
	"discord",
	"github",
	"email",
	"webhook",
	"unknown",
] as const;
type ChannelPlatform = (typeof CHANNEL_PLATFORMS)[number];

function updateVersionDimensions(catalogue: {
	readonly apps: readonly string[];
	readonly runners: readonly string[];
}): { readonly fromVersion: readonly string[]; readonly toVersion: readonly string[] } {
	const versions = [...new Set([...catalogue.apps, ...catalogue.runners])].sort();
	return { fromVersion: versions, toVersion: versions };
}

export const PRODUCT_FIELDS = {
	active_install: {
		appVersion: PRODUCT_CATALOGUE.apps,
		runnerVersion: [...PRODUCT_CATALOGUE.runners, "unavailable"] as readonly string[],
		os: PRODUCT_OS_LIST,
		arch: PRODUCT_ARCH_LIST,
		crashCountsObserved: [true, false] as readonly boolean[],
	},
	host_used: {
		kind: ["local", "ssh", "container", "sandbox"] as const,
	},
	threads_started: {
		count: COUNT_BUCKETS,
	},
	run_completed: {
		appVersion: PRODUCT_CATALOGUE.apps,
		runnerVersion: PRODUCT_CATALOGUE.runners,
	},
	run_failed: {
		appVersion: PRODUCT_CATALOGUE.apps,
		runnerVersion: PRODUCT_CATALOGUE.runners,
		kind: [
			"auth",
			"limit",
			"network",
			"provider",
			"storage",
			"tool",
			"interrupted",
			"internal",
			"other",
		] as const,
	},
	crash: {
		appVersion: PRODUCT_CATALOGUE.apps,
		runnerVersion: PRODUCT_CATALOGUE.runners,
		process: ["daemon", "broker", "runner", "desktop"] as const,
		kind: ["signal", "nonzero_exit", "unexpected_exit"] as const,
		os: PRODUCT_OS_LIST,
		arch: PRODUCT_ARCH_LIST,
	},
	update_outcome: {
		outcome: ["applied", "rolled_back", "verify_failed", "download_failed"] as const,
		...updateVersionDimensions(PRODUCT_CATALOGUE),
		os: PRODUCT_OS_LIST,
		arch: PRODUCT_ARCH_LIST,
	},
	first_use: {
		feature: [
			"thread",
			"project",
			"manager",
			"chief",
			"channel",
			"mcp",
			"rewind",
			"move",
			"sandbox",
		] as const,
	},
	model_used: {
		family: PRODUCT_CATALOGUE.models,
		effort: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const,
	},
} as const;

export type ProductEvent = {
	[K in keyof typeof PRODUCT_FIELDS]: {
		readonly kind: K;
		readonly fields: {
			readonly [F in keyof (typeof PRODUCT_FIELDS)[K]]: (typeof PRODUCT_FIELDS)[K][F] extends readonly (infer V)[]
				? V
				: never;
		};
	};
}[keyof typeof PRODUCT_FIELDS];

export interface CrashFrame {
	readonly asset: string;
	readonly line: number;
	readonly column: number;
}

export interface CrashReport {
	readonly kind: "crash_report";
	readonly buildId: string;
	readonly os: ProductOs;
	readonly arch: ProductArch;
	readonly target: CrashReportTarget;
	readonly frames: readonly CrashFrame[];
}

export interface ProductBatchEntry {
	readonly id: string;
	readonly event: ProductEvent | CrashReport;
}

interface ProductBatch {
	readonly version: 1;
	readonly installId: string;
	readonly events: readonly ProductBatchEntry[];
}

export interface ProductConsent {
	readonly usage: boolean;
	readonly crashes: boolean;
}

export interface ProductStorage {
	readonly getItem: (key: string) => string | null;
	readonly setItem: (key: string, value: string) => void;
	readonly removeItem: (key: string) => void;
}

export interface AnonymizedChannelTarget {
	readonly platform: ChannelPlatform;
	readonly targetHash: string;
}

export interface LocalCrashObservation {
	readonly requestId: RequestId;
	readonly occurredAt: number;
	readonly process: "runner" | "daemon" | "broker" | "cli";
	readonly exitCode: number | null;
	readonly signal: string | number | null;
	readonly buildId: string;
	readonly stderr: string;
	readonly pid?: number;
	readonly bootId?: string;
	readonly processStart?: string;
	readonly thread?: ThreadId;
	readonly runnerInstanceId?: string;
	readonly residency?: string;
	readonly runnerLog?: string;
}

export interface FormattedLocalCrashRecord {
	readonly schemaVersion: 1;
	readonly requestId: RequestId;
	readonly occurredAt: number;
	readonly process: "runner" | "daemon" | "broker" | "cli";
	readonly exitCode: number | null;
	readonly signal: string | number | null;
	readonly buildId: string;
	readonly stderr: string;
	readonly pid?: number;
	readonly bootId?: string;
	readonly processStart?: string;
	readonly thread?: ThreadId;
	readonly runnerInstanceId?: string;
	readonly residency?: string;
	readonly runnerLog?: string;
	readonly runnerLogStatus?: "available" | "missing" | "unavailable";
}

export const PRODUCT_MAX_DAILY_BYTES = 256 * 1024;
export const PRODUCT_MAX_BATCH_EVENTS = 96;
export const PRODUCT_MAX_QUEUE_EVENTS = 1_024;
export const PRODUCT_MAX_OBSERVED_KEYS = 8_192;
export const PRODUCT_MAX_CRASH_FRAMES = 64;
export const PRODUCT_MAX_LOG_TAIL_BYTES = 64 * 1024;
export const PRODUCT_REQUEST_TIMEOUT_MS = 30_000;

export class ProductTelemetryError extends Data.TaggedError("ProductTelemetryError")<{
	readonly code: "invalid_event" | "invalid_schema" | "oversize_event" | "delivery_failed";
	readonly message: string;
	readonly cause?: unknown;
}> {}

const UUID_V4_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const textEncoder = new TextEncoder();

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isProductEvent(
	value: unknown,
	verifiedUpdateTargets?: ReadonlySet<string>,
): value is ProductEvent {
	if (
		!isPlainRecord(value) ||
		Object.keys(value).length !== 2 ||
		typeof value.kind !== "string" ||
		!Object.hasOwn(PRODUCT_FIELDS, value.kind) ||
		!isPlainRecord(value.fields)
	) {
		return false;
	}
	const fields = value.fields;
	const expected = PRODUCT_FIELDS[value.kind as keyof typeof PRODUCT_FIELDS];
	return (
		Object.keys(fields).length === Object.keys(expected).length &&
		Object.entries(expected).every(
			([key, choices]) =>
				Object.hasOwn(fields, key) &&
				((choices as readonly unknown[]).includes(fields[key]) ||
					(value.kind === "update_outcome" &&
						key === "toVersion" &&
						typeof fields[key] === "string" &&
						verifiedUpdateTargets?.has(fields[key]) === true)),
		)
	);
}

export function isReleaseAsset(name: unknown, knownAssets?: ReadonlySet<string>): name is string {
	if (typeof name !== "string" || name.length > 128) return false;
	if (knownAssets !== undefined) {
		return knownAssets.has(name);
	}
	return (KNOWN_RELEASE_ASSETS as readonly string[]).includes(name);
}

export function isCrashCoordinate(value: unknown): value is number {
	return (
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < 2_147_483_647
	);
}

export function isCrashReport(
	value: unknown,
	knownAssets?: ReadonlySet<string>,
): value is CrashReport {
	return (
		isPlainRecord(value) &&
		Object.keys(value).length === 6 &&
		value.kind === "crash_report" &&
		typeof value.buildId === "string" &&
		PRODUCT_FIELDS.active_install.appVersion.includes(value.buildId) &&
		(PRODUCT_OS_LIST as readonly unknown[]).includes(value.os) &&
		(PRODUCT_ARCH_LIST as readonly unknown[]).includes(value.arch) &&
		(CRASH_REPORT_TARGETS as readonly unknown[]).includes(value.target) &&
		Array.isArray(value.frames) &&
		value.frames.length > 0 &&
		value.frames.length <= PRODUCT_MAX_CRASH_FRAMES &&
		value.frames.every(
			(frame: unknown) =>
				isPlainRecord(frame) &&
				Object.keys(frame).length === 3 &&
				isReleaseAsset(frame.asset, knownAssets) &&
				isCrashCoordinate(frame.line) &&
				frame.line > 0 &&
				isCrashCoordinate(frame.column),
		)
	);
}

export function isProductBatch(
	value: unknown,
	verifiedUpdateTargets?: ReadonlySet<string>,
	knownAssets?: ReadonlySet<string>,
): value is ProductBatch {
	if (
		!isPlainRecord(value) ||
		Object.keys(value).length !== 3 ||
		value.version !== 1 ||
		typeof value.installId !== "string" ||
		!UUID_V4_RE.test(value.installId) ||
		!Array.isArray(value.events) ||
		value.events.length === 0 ||
		value.events.length > PRODUCT_MAX_BATCH_EVENTS
	) {
		return false;
	}
	return value.events.every(
		(row: unknown) =>
			isPlainRecord(row) &&
			Object.keys(row).length === 2 &&
			typeof row.id === "string" &&
			UUID_V4_RE.test(row.id) &&
			(isProductEvent(row.event, verifiedUpdateTargets) || isCrashReport(row.event, knownAssets)),
	);
}

export function bucketCount(count: number): CountBucket {
	if (!Number.isSafeInteger(count) || count < 0) {
		throw new RangeError("Invalid product count");
	}
	if (count === 0) return "0";
	if (count <= 5) return "1-5";
	if (count <= 20) return "6-20";
	return count <= 100 ? "21-100" : "101+";
}

export function crashKind(
	exitCode: number | null,
	signal: string | number | null,
): "signal" | "nonzero_exit" | "unexpected_exit" {
	if (signal !== null) return "signal";
	return exitCode !== null && exitCode !== 0 ? "nonzero_exit" : "unexpected_exit";
}

export function isChannelTargetVersion(value: unknown): value is string {
	return typeof value === "string" && parseSemVer(value) !== undefined;
}

export function channelTargetVersion(target: unknown): string | undefined {
	if (typeof target !== "string") return undefined;
	let url: URL;
	try {
		url = new URL(target);
	} catch {
		return undefined;
	}
	if (
		url.search ||
		url.hash ||
		url.username ||
		url.password ||
		(url.protocol !== "https:" && url.protocol !== "http:")
	) {
		return undefined;
	}
	const match = /^\/releases\/([^/]+)\/manifest\.json$/u.exec(url.pathname);
	const version = match?.[1];
	return isChannelTargetVersion(version) ? version : undefined;
}

export function anonymizeChannelTarget(
	target: { readonly platform?: string; readonly rawTarget: string },
	installSalt: string,
	redactor?: { readonly diagnostic: (text: string) => string },
): AnonymizedChannelTarget {
	const rawPlatform = (target.platform ?? "").trim().toLowerCase();
	const platform: ChannelPlatform = (CHANNEL_PLATFORMS as readonly string[]).includes(rawPlatform)
		? (rawPlatform as ChannelPlatform)
		: "unknown";
	const normalized = target.rawTarget.trim().toLowerCase();
	const scrubbed = redactor ? redactor.diagnostic(normalized) : normalized;
	const digest = sha256(textEncoder.encode(`${installSalt}\0${platform}\0${scrubbed}`));
	return {
		platform,
		targetHash: hexEncode(digest),
	};
}

export function verifiedChannelTargets(
	channel: string,
	record: unknown,
	signature: Uint8Array<ArrayBuffer>,
	verifySignature: (
		payload: Uint8Array<ArrayBuffer>,
		signature: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<boolean>,
): Effect.Effect<readonly string[]> {
	return Effect.gen(function* () {
		const decoded = Schema.decodeUnknownOption(ReleaseFeedSchema)(record);
		if (Option.isNone(decoded) || decoded.value.channel !== channel) {
			return [];
		}
		const payloadOption = yield* Effect.try(() => signedBytes(UPDATE_FEED_DOMAIN, record)).pipe(
			Effect.option,
		);
		if (Option.isNone(payloadOption)) {
			return [];
		}
		const valid = yield* verifySignature(payloadOption.value, signature);
		if (!valid) return [];
		const versions = new Set<string>();
		for (const target of [decoded.value.current, decoded.value.previous]) {
			const version = channelTargetVersion(target);
			if (version) versions.add(version);
		}
		return Array.from(versions);
	});
}
