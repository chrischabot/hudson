import { createSha256 } from "@hudson/protocol/canonical";
import { bytesToHex } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { makePlatformError, type PlatformError } from "./errors.ts";

const VIEWPORT_COMPACT_BREAKPOINT_PX = 768;
const VIEWPORT_WIDE_BREAKPOINT_PX = 1280;
const INSPECTOR_DOCK_FALLING_PX = 876;
const INSPECTOR_DOCK_RISING_PX = 900;
export const FILE_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_NOTIFICATION_ACTIONS = 4;
const DEFAULT_DICTATION_AUTO_STOP_MS = 60_000;
const DEFAULT_PARTIAL_COPY_NOTICE =
	"Some offline or evicted sections were omitted from the copied text.";

const PlatformKindSchema = Schema.Literals(["desktop", "web", "mobile", "tui", "swiftui", "test"]);
export type PlatformKind = Schema.Schema.Type<typeof PlatformKindSchema>;

const PlatformOsSchema = Schema.Literals([
	"macos",
	"linux",
	"windows",
	"ios",
	"android",
	"unknown",
]);
export type PlatformOs = Schema.Schema.Type<typeof PlatformOsSchema>;

const PlatformCapabilitiesInfoSchema = Schema.Struct({
	kind: PlatformKindSchema,
	os: PlatformOsSchema,
	isTouch: Schema.Boolean,
	supportsCloseWatcher: Schema.Boolean,
	supportsMoveBefore: Schema.Boolean,
	supportsCreateImageBitmap: Schema.Boolean,
	supportsOffscreenCanvas: Schema.Boolean,
	supportsPasskeys: Schema.Boolean,
	supportsPush: Schema.Boolean,
	supportsLocalDaemon: Schema.Boolean,
	supportsGlobalShortcut: Schema.Boolean,
	supportsHaptics: Schema.Boolean,
});
export type PlatformCapabilitiesInfo = Schema.Schema.Type<typeof PlatformCapabilitiesInfoSchema>;

export class PlatformCapabilities extends Context.Service<
	PlatformCapabilities,
	PlatformCapabilitiesInfo
>()("@hudson/platform/PlatformCapabilities") {}

const WidthClassSchema = Schema.Literals(["compact", "medium", "wide"]);
type WidthClass = Schema.Schema.Type<typeof WidthClassSchema>;

const ColorSchemeSchema = Schema.Literals(["light", "dark"]);
export type ColorScheme = Schema.Schema.Type<typeof ColorSchemeSchema>;

const SafeAreaInsetsSchema = Schema.Struct({
	top: Schema.Number,
	right: Schema.Number,
	bottom: Schema.Number,
	left: Schema.Number,
});
type SafeAreaInsets = Schema.Schema.Type<typeof SafeAreaInsetsSchema>;

const HostViewportFactsSchema = Schema.Struct({
	widthPx: Schema.Number,
	heightPx: Schema.Number,
	widthClass: WidthClassSchema,
	coarsePointer: Schema.Boolean,
	mainWidthPx: Schema.Number,
	inspectorDockable: Schema.Boolean,
	keyboardInsetPx: Schema.Number,
	safeAreaInsets: SafeAreaInsetsSchema,
	colorScheme: ColorSchemeSchema,
	reducedMotion: Schema.Boolean,
	fontScale: Schema.Number,
	visible: Schema.Boolean,
	focused: Schema.Boolean,
});
export type HostViewportFacts = Schema.Schema.Type<typeof HostViewportFactsSchema>;

export interface ViewportMeasurementInput {
	readonly widthPx: number;
	readonly heightPx: number;
	readonly coarsePointer: boolean;
	readonly mainWidthPx: number;
	readonly keyboardInsetPx: number;
	readonly safeAreaInsets: SafeAreaInsets;
	readonly colorScheme: ColorScheme;
	readonly reducedMotion: boolean;
	readonly fontScale: number;
	readonly visible: boolean;
	readonly focused: boolean;
}

function clampNonNegative(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

function normalizeFontScale(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 1;
}

function classifyViewportWidth(widthPx: number): WidthClass {
	const safeWidth = clampNonNegative(widthPx);
	if (safeWidth < VIEWPORT_COMPACT_BREAKPOINT_PX) return "compact";
	if (safeWidth < VIEWPORT_WIDE_BREAKPOINT_PX) return "medium";
	return "wide";
}

function resolveInspectorDockable(mainWidthPx: number, previouslyDockable: boolean): boolean {
	const safeMainWidth = clampNonNegative(mainWidthPx);
	// invariant(BP05 §6.1 / M20): hysteresis docks at >=900 px and undocks only below 876 px to prevent layout oscillation.
	if (previouslyDockable) {
		return safeMainWidth >= INSPECTOR_DOCK_FALLING_PX;
	}
	return safeMainWidth >= INSPECTOR_DOCK_RISING_PX;
}

export function computeViewportFacts(
	input: ViewportMeasurementInput,
	previous?: HostViewportFacts,
): HostViewportFacts {
	const widthPx = clampNonNegative(input.widthPx);
	const heightPx = clampNonNegative(input.heightPx);
	const mainWidthPx = clampNonNegative(input.mainWidthPx);
	const inspectorDockable =
		previous !== undefined
			? resolveInspectorDockable(mainWidthPx, previous.inspectorDockable)
			: mainWidthPx >= INSPECTOR_DOCK_RISING_PX;
	return {
		widthPx,
		heightPx,
		widthClass: classifyViewportWidth(widthPx),
		coarsePointer: input.coarsePointer,
		mainWidthPx,
		inspectorDockable,
		keyboardInsetPx: clampNonNegative(input.keyboardInsetPx),
		safeAreaInsets: {
			top: clampNonNegative(input.safeAreaInsets.top),
			right: clampNonNegative(input.safeAreaInsets.right),
			bottom: clampNonNegative(input.safeAreaInsets.bottom),
			left: clampNonNegative(input.safeAreaInsets.left),
		},
		colorScheme: input.colorScheme,
		reducedMotion: input.reducedMotion,
		fontScale: normalizeFontScale(input.fontScale),
		visible: input.visible,
		focused: input.focused,
	};
}

export const DEFAULT_VIEWPORT_INPUT: ViewportMeasurementInput = {
	widthPx: 1440,
	heightPx: 900,
	coarsePointer: false,
	mainWidthPx: 1120,
	keyboardInsetPx: 0,
	safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
	colorScheme: "light",
	reducedMotion: false,
	fontScale: 1,
	visible: true,
	focused: true,
};

export interface ViewportPlatformService {
	readonly facts: SubscriptionRef.SubscriptionRef<HostViewportFacts>;
	readonly current: Effect.Effect<HostViewportFacts>;
	readonly changes: Stream.Stream<HostViewportFacts>;
	readonly update: (patch: Partial<ViewportMeasurementInput>) => Effect.Effect<HostViewportFacts>;
}

export class ViewportPlatform extends Context.Service<ViewportPlatform, ViewportPlatformService>()(
	"@hudson/platform/ViewportPlatform",
) {}

interface AsyncClipboardPayload {
	readonly text: string;
	readonly partial?: boolean;
	readonly omittedSegments?: number;
	readonly notice?: string;
}

type AsyncClipboardSource = string | AsyncClipboardPayload;

export interface ClipboardWriteResult {
	readonly bytesWritten: number;
	readonly mode: "sync_text" | "clipboard_item" | "fallback_text";
	readonly partial: boolean;
	readonly omittedSegments: number;
	readonly notice?: string;
}

export function normalizeAsyncClipboardSource(source: AsyncClipboardSource): {
	readonly text: string;
	readonly partial: boolean;
	readonly omittedSegments: number;
	readonly notice?: string;
} {
	if (typeof source === "string") {
		return { text: source, partial: false, omittedSegments: 0 };
	}
	const partial = source.partial === true || (source.omittedSegments ?? 0) > 0;
	const omittedSegments =
		source.omittedSegments !== undefined && source.omittedSegments > 0
			? Math.floor(source.omittedSegments)
			: partial
				? 1
				: 0;
	const notice = partial ? (source.notice ?? DEFAULT_PARTIAL_COPY_NOTICE) : source.notice;
	return {
		text: source.text,
		partial,
		omittedSegments,
		...(notice !== undefined ? { notice } : {}),
	};
}

export interface ClipboardPlatformService {
	readonly writeText: (text: string) => Effect.Effect<ClipboardWriteResult, PlatformError>;
	readonly writeAsyncText: (
		promise: Promise<AsyncClipboardSource> | (() => Promise<AsyncClipboardSource>),
	) => Effect.Effect<ClipboardWriteResult, PlatformError>;
	readonly readText: () => Effect.Effect<string, PlatformError>;
}

export class ClipboardPlatform extends Context.Service<
	ClipboardPlatform,
	ClipboardPlatformService
>()("@hudson/platform/ClipboardPlatform") {}

const NotificationPermissionSchema = Schema.Literals([
	"default",
	"granted",
	"denied",
	"unsupported",
]);
export type NotificationPermission = Schema.Schema.Type<typeof NotificationPermissionSchema>;

const NotificationActionSpecSchema = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	reply: Schema.optionalKey(Schema.Boolean),
});
type NotificationActionSpec = Schema.Schema.Type<typeof NotificationActionSpecSchema>;

export interface PlatformNotificationRequest {
	readonly id: string;
	readonly tag: string;
	readonly title: string;
	readonly body?: string;
	readonly threadId?: string;
	readonly silent?: boolean;
	readonly replaceLimit?: boolean;
	readonly actions?: readonly NotificationActionSpec[];
}

interface PlatformNotificationResult {
	readonly id: string;
	readonly tag: string;
	readonly shown: boolean;
	readonly silent: boolean;
	readonly replaced: boolean;
}

interface NotificationPlatformService {
	readonly permission: () => Effect.Effect<NotificationPermission>;
	readonly requestPermission: () => Effect.Effect<NotificationPermission, PlatformError>;
	readonly show: (
		request: PlatformNotificationRequest,
	) => Effect.Effect<PlatformNotificationResult, PlatformError>;
	readonly withdraw: (tag: string) => Effect.Effect<void, PlatformError>;
	readonly setBadgeCount: (count: number) => Effect.Effect<boolean, PlatformError>;
	readonly currentBadgeCount: () => Effect.Effect<number>;
}

export class NotificationPlatform extends Context.Service<
	NotificationPlatform,
	NotificationPlatformService
>()("@hudson/platform/NotificationPlatform") {}

interface SerializedNotificationDriver {
	readonly permission: () => Effect.Effect<NotificationPermission>;
	readonly requestPermission: () => Effect.Effect<NotificationPermission, PlatformError>;
	readonly showNative: (
		request: PlatformNotificationRequest,
		resolvedSilent: boolean,
		replacing: boolean,
	) => Effect.Effect<void, PlatformError>;
	readonly withdrawNative: (tag: string) => Effect.Effect<void, PlatformError>;
	readonly publishBadge: (count: number) => Effect.Effect<void, PlatformError>;
}

export function createSerializedNotificationPlatform(
	driver: SerializedNotificationDriver,
): Effect.Effect<NotificationPlatformService> {
	return Effect.gen(function* () {
		const tagLocks = new Map<string, Semaphore.Semaphore>();
		const activeTags = new Map<string, { readonly id: string; readonly replaceLimit: boolean }>();
		const badgeRef = yield* Ref.make<number>(0);
		const badgeSem = Semaphore.makeUnsafe(1);

		const lockFor = (tag: string): Semaphore.Semaphore => {
			let sem = tagLocks.get(tag);
			if (sem === undefined) {
				sem = Semaphore.makeUnsafe(1);
				tagLocks.set(tag, sem);
			}
			return sem;
		};

		return {
			permission: () => driver.permission(),
			requestPermission: () => driver.requestPermission(),
			show: (request) => {
				const tag = request.tag.trim();
				if (
					tag.length === 0 ||
					request.id.trim().length === 0 ||
					request.title.trim().length === 0
				) {
					return Effect.fail(
						makePlatformError(
							"bridge_failed",
							"Notification requires non-empty id, tag, and title.",
						),
					);
				}
				const sanitizedActions =
					request.actions !== undefined
						? request.actions
								.filter((a) => a.id.trim().length > 0 && a.label.trim().length > 0)
								.slice(0, MAX_NOTIFICATION_ACTIONS)
						: undefined;
				const normalizedRequest: PlatformNotificationRequest = {
					id: request.id,
					tag,
					title: request.title,
					...(request.body !== undefined ? { body: request.body } : {}),
					...(request.threadId !== undefined ? { threadId: request.threadId } : {}),
					...(request.silent !== undefined ? { silent: request.silent } : {}),
					...(request.replaceLimit !== undefined ? { replaceLimit: request.replaceLimit } : {}),
					...(sanitizedActions !== undefined ? { actions: sanitizedActions } : {}),
				};
				return lockFor(tag).withPermits(1)(
					Effect.gen(function* () {
						const existing = activeTags.get(tag);
						const replacing = existing !== undefined;
						// invariant(BP05 §2.2 NotificationRouter): limit replacements reuse the OS tag and suppress a second sound.
						const resolvedSilent =
							normalizedRequest.silent === true ||
							normalizedRequest.replaceLimit === true ||
							(replacing && existing.replaceLimit);
						yield* driver.showNative(normalizedRequest, resolvedSilent, replacing);
						activeTags.set(tag, {
							id: normalizedRequest.id,
							replaceLimit: normalizedRequest.replaceLimit === true,
						});
						return {
							id: normalizedRequest.id,
							tag,
							shown: true,
							silent: resolvedSilent,
							replaced: replacing,
						};
					}),
				);
			},
			withdraw: (rawTag) => {
				const tag = rawTag.trim();
				if (tag.length === 0) {
					return Effect.void;
				}
				return lockFor(tag).withPermits(1)(
					Effect.gen(function* () {
						yield* driver.withdrawNative(tag);
						activeTags.delete(tag);
					}),
				);
			},
			setBadgeCount: (count) => {
				if (!Number.isSafeInteger(count) || count < 0) {
					return Effect.fail(
						makePlatformError("bridge_failed", "Badge count must be a nonnegative safe integer."),
					);
				}
				return badgeSem.withPermits(1)(
					Effect.gen(function* () {
						const prev = yield* Ref.get(badgeRef);
						if (prev === count) {
							return false;
						}
						yield* driver.publishBadge(count);
						yield* Ref.set(badgeRef, count);
						return true;
					}),
				);
			},
			currentBadgeCount: () => Ref.get(badgeRef),
		};
	});
}

export interface PlatformFileHandle {
	readonly name: string;
	readonly mimeType: string;
	readonly sizeBytes: number;
	readonly path?: string;
	readonly bytes: Uint8Array;
}

interface OpenFileDialogOptions {
	readonly multiple?: boolean;
	readonly accept?: readonly string[];
	readonly directory?: boolean;
}

interface SaveFileRequest {
	readonly name: string;
	readonly bytes: Uint8Array;
	readonly mimeType?: string;
}

export interface SaveFileResult {
	readonly saved: boolean;
	readonly cancelled: boolean;
	readonly name: string;
	readonly bytesWritten: number;
	readonly path?: string;
}

interface TransferFileEntry {
	readonly name: string;
	readonly mimeType: string;
	readonly bytes: Uint8Array;
	readonly path?: string;
}

interface TransferTextEntry {
	readonly kind: "text" | "uri";
	readonly mimeType: string;
	readonly value: string;
}

interface TransferPayload {
	readonly source: "drop" | "paste";
	readonly files?: readonly TransferFileEntry[];
	readonly texts?: readonly TransferTextEntry[];
}

interface TransferExtractionResult {
	readonly source: "drop" | "paste";
	readonly files: readonly PlatformFileHandle[];
	readonly texts: readonly TransferTextEntry[];
}

export interface PlatformBinarySource {
	readonly sizeBytes: number;
	readonly slice: (start: number, end: number) => Effect.Effect<Uint8Array, PlatformError>;
}

export function binarySourceFromBytes(bytes: Uint8Array): PlatformBinarySource {
	return {
		sizeBytes: bytes.byteLength,
		slice: (start, end) =>
			Effect.sync(() => {
				const safeStart = Math.max(0, Math.min(start, bytes.byteLength));
				const safeEnd = Math.max(safeStart, Math.min(end, bytes.byteLength));
				return bytes.subarray(safeStart, safeEnd);
			}),
	};
}

interface FileChunk {
	readonly index: number;
	readonly offset: number;
	readonly bytes: Uint8Array;
	readonly done: boolean;
}

interface TrackedObjectUrl {
	readonly url: string;
	readonly mimeType: string;
	readonly sizeBytes: number;
	readonly createdAtMs: number;
	readonly label?: string;
}

export interface FilePlatformService {
	readonly openFiles: (
		options?: OpenFileDialogOptions,
	) => Effect.Effect<readonly PlatformFileHandle[], PlatformError>;
	readonly saveFile: (request: SaveFileRequest) => Effect.Effect<SaveFileResult, PlatformError>;
	readonly extractFromTransfer: (
		transfer: TransferPayload,
	) => Effect.Effect<TransferExtractionResult, PlatformError>;
	readonly readChunks: (
		source: PlatformBinarySource,
		chunkSizeBytes?: number,
	) => Stream.Stream<FileChunk, PlatformError>;
	readonly sha256Hex: (source: PlatformBinarySource) => Effect.Effect<string, PlatformError>;
	readonly createObjectUrl: (
		data: Uint8Array,
		mimeType: string,
		label?: string,
	) => Effect.Effect<TrackedObjectUrl, PlatformError>;
	readonly revokeObjectUrl: (url: string) => Effect.Effect<boolean>;
	readonly activeObjectUrls: () => Effect.Effect<readonly TrackedObjectUrl[]>;
	readonly revokeAllObjectUrls: () => Effect.Effect<number>;
	readonly withObjectUrl: <A, E, R>(
		data: Uint8Array,
		mimeType: string,
		use: (handle: TrackedObjectUrl) => Effect.Effect<A, E, R>,
		label?: string,
	) => Effect.Effect<A, E | PlatformError, R>;
}

export class FilePlatform extends Context.Service<FilePlatform, FilePlatformService>()(
	"@hudson/platform/FilePlatform",
) {}

export function extractTransferItems(transfer: TransferPayload): TransferExtractionResult {
	const files: PlatformFileHandle[] = [];
	for (const entry of transfer.files ?? []) {
		const trimmedName = entry.name.trim();
		if (trimmedName.length === 0) continue;
		files.push({
			name: trimmedName,
			mimeType: entry.mimeType.trim() || "application/octet-stream",
			sizeBytes: entry.bytes.byteLength,
			bytes: entry.bytes,
			...(entry.path !== undefined ? { path: entry.path } : {}),
		});
	}
	const texts: TransferTextEntry[] = [];
	for (const textEntry of transfer.texts ?? []) {
		if (textEntry.value.length === 0) continue;
		texts.push({
			kind: textEntry.kind,
			mimeType: textEntry.mimeType.trim() || "text/plain",
			value: textEntry.value,
		});
	}
	return {
		source: transfer.source,
		files,
		texts,
	};
}

export function readBinaryChunks(
	source: PlatformBinarySource,
	chunkSizeBytes: number = FILE_CHUNK_BYTES,
): Stream.Stream<FileChunk, PlatformError> {
	if (!Number.isSafeInteger(chunkSizeBytes) || chunkSizeBytes <= 0) {
		return Stream.fail(
			makePlatformError("storage_failed", "Chunk size must be a positive safe integer."),
		);
	}
	const total = source.sizeBytes;
	if (total === 0) {
		return Stream.succeed({
			index: 0,
			offset: 0,
			bytes: new Uint8Array(0),
			done: true,
		});
	}
	const chunkCount = Math.ceil(total / chunkSizeBytes);
	const indices = Array.from({ length: chunkCount }, (_, i) => i);
	return Stream.fromIterable(indices).pipe(
		Stream.mapEffect((index) => {
			const offset = index * chunkSizeBytes;
			const end = Math.min(total, offset + chunkSizeBytes);
			return source.slice(offset, end).pipe(
				Effect.map((bytes) => ({
					index,
					offset,
					bytes,
					done: end >= total,
				})),
			);
		}),
	);
}

interface IncrementalSha256Hasher {
	readonly update: (chunk: Uint8Array) => Effect.Effect<void, PlatformError>;
	readonly digestHex: () => Effect.Effect<string, PlatformError>;
}

export type WorkerSha256Factory = () => Effect.Effect<IncrementalSha256Hasher, PlatformError>;

export function computeSourceSha256Hex(
	source: PlatformBinarySource,
	createWorkerHasher?: WorkerSha256Factory,
): Effect.Effect<string, PlatformError> {
	return Effect.gen(function* () {
		if (createWorkerHasher !== undefined) {
			const workerHasher = yield* createWorkerHasher();
			yield* readBinaryChunks(source, FILE_CHUNK_BYTES).pipe(
				Stream.runForEach((chunk) =>
					chunk.bytes.byteLength > 0 ? workerHasher.update(chunk.bytes) : Effect.void,
				),
			);
			return yield* workerHasher.digestHex();
		}
		const hasher = createSha256();
		yield* readBinaryChunks(source, FILE_CHUNK_BYTES).pipe(
			Stream.runForEach((chunk) =>
				Effect.sync(() => {
					if (chunk.bytes.byteLength > 0) {
						hasher.update(chunk.bytes);
					}
				}),
			),
		);
		return bytesToHex(hasher.digest());
	});
}

interface ObjectUrlDriver {
	readonly create: (data: Uint8Array, mimeType: string) => Effect.Effect<string, PlatformError>;
	readonly revoke: (url: string) => Effect.Effect<void>;
}

export function createTrackedObjectUrlLedger(driver: ObjectUrlDriver): Effect.Effect<
	{
		readonly createObjectUrl: FilePlatformService["createObjectUrl"];
		readonly revokeObjectUrl: FilePlatformService["revokeObjectUrl"];
		readonly activeObjectUrls: FilePlatformService["activeObjectUrls"];
		readonly revokeAllObjectUrls: FilePlatformService["revokeAllObjectUrls"];
		readonly withObjectUrl: FilePlatformService["withObjectUrl"];
	},
	never,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const ledger = new Map<string, TrackedObjectUrl>();
		let closed = false;

		const revokeAll = Effect.gen(function* () {
			const urls = Array.from(ledger.keys());
			ledger.clear();
			for (const url of urls) {
				yield* driver.revoke(url);
			}
			return urls.length;
		});

		yield* Effect.acquireRelease(Effect.void, () =>
			Effect.gen(function* () {
				closed = true;
				yield* revokeAll;
			}),
		);

		const createObjectUrl: FilePlatformService["createObjectUrl"] = (data, mimeType, label) =>
			Effect.uninterruptibleMask((restore) =>
				Effect.gen(function* () {
					if (closed) {
						return yield* Effect.fail(
							makePlatformError("unavailable", "Object URL ledger has been closed."),
						);
					}
					const url = yield* restore(driver.create(data, mimeType));
					if (closed) {
						yield* driver.revoke(url);
						return yield* Effect.fail(
							makePlatformError(
								"unavailable",
								"Object URL ledger closed before allocation completed.",
							),
						);
					}
					const createdAtMs = yield* Clock.currentTimeMillis;
					const tracked: TrackedObjectUrl = {
						url,
						mimeType,
						sizeBytes: data.byteLength,
						createdAtMs,
						...(label !== undefined ? { label } : {}),
					};
					ledger.set(url, tracked);
					return tracked;
				}),
			);

		const revokeObjectUrl: FilePlatformService["revokeObjectUrl"] = (url) =>
			Effect.gen(function* () {
				if (!ledger.has(url)) {
					return false;
				}
				ledger.delete(url);
				yield* driver.revoke(url);
				return true;
			});

		const activeObjectUrls: FilePlatformService["activeObjectUrls"] = () =>
			Effect.sync(() => Array.from(ledger.values()));

		const revokeAllObjectUrls: FilePlatformService["revokeAllObjectUrls"] = () => revokeAll;

		const withObjectUrl: FilePlatformService["withObjectUrl"] = (data, mimeType, use, label) =>
			Effect.acquireUseRelease(createObjectUrl(data, mimeType, label), use, (handle) =>
				revokeObjectUrl(handle.url).pipe(Effect.asVoid),
			);

		return {
			createObjectUrl,
			revokeObjectUrl,
			activeObjectUrls,
			revokeAllObjectUrls,
			withObjectUrl,
		};
	});
}

const DictationModeSchema = Schema.Literals(["local", "cloud"]);
export type DictationMode = Schema.Schema.Type<typeof DictationModeSchema>;

const DictationStatusSchema = Schema.Literals([
	"idle",
	"listening",
	"processing",
	"stopped",
	"error",
]);
type DictationStatus = Schema.Schema.Type<typeof DictationStatusSchema>;

const DictationStopReasonSchema = Schema.Literals([
	"user",
	"auto_stop_timeout",
	"cancelled",
	"error",
]);
export type DictationStopReason = Schema.Schema.Type<typeof DictationStopReasonSchema>;

interface DictationState {
	readonly status: DictationStatus;
	readonly mode: DictationMode;
	readonly sessionId?: string;
	readonly startedAtMs?: number;
	readonly autoStopAtMs?: number;
	readonly partialTranscript: string;
	readonly finalTranscript?: string;
	readonly stopReason?: DictationStopReason;
	readonly cloudConsentGranted: boolean;
}

interface DictationStartOptions {
	readonly mode?: DictationMode;
	readonly autoStopMs?: number;
	readonly locale?: string;
}

interface DictationSessionHandle {
	readonly sessionId: string;
	readonly mode: DictationMode;
	readonly startedAtMs: number;
	readonly autoStopAtMs: number;
}

interface DictationTranscriptResult {
	readonly sessionId: string;
	readonly mode: DictationMode;
	readonly text: string;
	readonly stopReason: DictationStopReason;
	readonly durationMs: number;
}

interface AudioDictationPlatformService {
	readonly state: SubscriptionRef.SubscriptionRef<DictationState>;
	readonly hasCloudConsent: () => Effect.Effect<boolean>;
	readonly setCloudConsent: (granted: boolean) => Effect.Effect<void>;
	readonly start: (
		options?: DictationStartOptions,
	) => Effect.Effect<DictationSessionHandle, PlatformError>;
	readonly pushPartialTranscript: (text: string) => Effect.Effect<void>;
	readonly stop: (
		reason?: DictationStopReason,
	) => Effect.Effect<DictationTranscriptResult, PlatformError>;
	readonly cancel: () => Effect.Effect<void>;
}

export class AudioDictationPlatform extends Context.Service<
	AudioDictationPlatform,
	AudioDictationPlatformService
>()("@hudson/platform/AudioDictationPlatform") {}

export interface AudioDictationDriver {
	readonly onStart?: (
		session: DictationSessionHandle,
		locale?: string,
	) => Effect.Effect<void, PlatformError>;
	readonly onStop?: (
		session: DictationSessionHandle,
		partialTranscript: string,
		reason: DictationStopReason,
	) => Effect.Effect<string, PlatformError>;
	readonly onCancel?: (session: DictationSessionHandle) => Effect.Effect<void>;
}

export function createAudioDictationPlatform(
	driver: AudioDictationDriver = {},
	initialCloudConsent = false,
): Effect.Effect<AudioDictationPlatformService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const serviceScope = yield* Effect.scope;
		const stateRef = yield* SubscriptionRef.make<DictationState>({
			status: "idle",
			mode: "local",
			partialTranscript: "",
			cloudConsentGranted: initialCloudConsent,
		});
		const activeSessionRef = yield* Ref.make<DictationSessionHandle | null>(null);
		const timerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
		const seqRef = yield* Ref.make<number>(0);
		const sessionSem = Semaphore.makeUnsafe(1);

		const interruptTimer = Effect.gen(function* () {
			const fiber = yield* Ref.getAndSet(timerFiberRef, null);
			if (fiber !== null) {
				yield* Fiber.interrupt(fiber);
			}
		});

		const finishSession = (
			reason: DictationStopReason,
			expectedSessionId?: string,
		): Effect.Effect<DictationTranscriptResult, PlatformError> =>
			sessionSem.withPermits(1)(
				Effect.gen(function* () {
					if (expectedSessionId !== undefined) {
						const currentActive = yield* Ref.get(activeSessionRef);
						if (currentActive === null || currentActive.sessionId !== expectedSessionId) {
							return yield* Effect.fail(
								makePlatformError("unavailable", "No active audio dictation session."),
							);
						}
						yield* Ref.set(timerFiberRef, null);
					} else {
						yield* interruptTimer;
					}
					const active = yield* Ref.getAndSet(activeSessionRef, null);
					if (active === null) {
						return yield* Effect.fail(
							makePlatformError("unavailable", "No active audio dictation session."),
						);
					}
					const current = yield* SubscriptionRef.get(stateRef);
					const now = yield* Clock.currentTimeMillis;
					if (driver.onStop !== undefined) {
						const stopExit = yield* Effect.exit(
							driver.onStop(active, current.partialTranscript, reason),
						);
						if (stopExit._tag === "Failure") {
							yield* SubscriptionRef.update(
								stateRef,
								(prev): DictationState => ({
									status: "error",
									mode: active.mode,
									sessionId: active.sessionId,
									startedAtMs: active.startedAtMs,
									autoStopAtMs: active.autoStopAtMs,
									partialTranscript: prev.partialTranscript,
									stopReason: "error",
									cloudConsentGranted: prev.cloudConsentGranted,
								}),
							);
							return yield* Effect.failCause(stopExit.cause);
						}
						const transcript = stopExit.value;
						yield* SubscriptionRef.update(
							stateRef,
							(prev): DictationState => ({
								status: "stopped",
								mode: active.mode,
								sessionId: active.sessionId,
								startedAtMs: active.startedAtMs,
								autoStopAtMs: active.autoStopAtMs,
								partialTranscript: transcript,
								finalTranscript: transcript,
								stopReason: reason,
								cloudConsentGranted: prev.cloudConsentGranted,
							}),
						);
						return {
							sessionId: active.sessionId,
							mode: active.mode,
							text: transcript,
							stopReason: reason,
							durationMs: Math.max(0, now - active.startedAtMs),
						};
					}
					const transcript = current.partialTranscript;
					yield* SubscriptionRef.update(
						stateRef,
						(prev): DictationState => ({
							status: "stopped",
							mode: active.mode,
							sessionId: active.sessionId,
							startedAtMs: active.startedAtMs,
							autoStopAtMs: active.autoStopAtMs,
							partialTranscript: transcript,
							finalTranscript: transcript,
							stopReason: reason,
							cloudConsentGranted: prev.cloudConsentGranted,
						}),
					);
					return {
						sessionId: active.sessionId,
						mode: active.mode,
						text: transcript,
						stopReason: reason,
						durationMs: Math.max(0, now - active.startedAtMs),
					};
				}),
			);

		yield* Effect.acquireRelease(Effect.void, () =>
			Effect.gen(function* () {
				yield* interruptTimer;
				const active = yield* Ref.getAndSet(activeSessionRef, null);
				if (active !== null && driver.onCancel !== undefined) {
					yield* driver.onCancel(active).pipe(Effect.ignore);
				}
			}),
		);

		return {
			state: stateRef,
			hasCloudConsent: () =>
				SubscriptionRef.get(stateRef).pipe(Effect.map((s) => s.cloudConsentGranted)),
			setCloudConsent: (granted) =>
				SubscriptionRef.update(stateRef, (prev) => ({
					...prev,
					cloudConsentGranted: granted,
				})),
			start: (options) =>
				sessionSem.withPermits(1)(
					Effect.gen(function* () {
						const mode = options?.mode ?? "local";
						const autoStopMs = options?.autoStopMs ?? DEFAULT_DICTATION_AUTO_STOP_MS;
						if (!Number.isFinite(autoStopMs) || autoStopMs <= 0) {
							return yield* Effect.fail(
								makePlatformError("bridge_failed", "Dictation auto-stop timeout must be positive."),
							);
						}
						const current = yield* SubscriptionRef.get(stateRef);
						if (mode === "cloud" && !current.cloudConsentGranted) {
							return yield* Effect.fail(
								makePlatformError(
									"permission_denied",
									"Cloud voice dictation requires explicit owner consent before starting.",
								),
							);
						}
						const existing = yield* Ref.get(activeSessionRef);
						if (existing !== null) {
							return yield* Effect.fail(
								makePlatformError("unavailable", "An audio dictation session is already active."),
							);
						}
						const seq = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
						const startedAtMs = yield* Clock.currentTimeMillis;
						const handle: DictationSessionHandle = {
							sessionId: `dict_${seq}`,
							mode,
							startedAtMs,
							autoStopAtMs: startedAtMs + autoStopMs,
						};
						if (driver.onStart !== undefined) {
							yield* driver.onStart(handle, options?.locale);
						}
						// invariant(BP05 §3.3): recheck cloud consent atomically after async start and never restore revoked consent from a stale snapshot.
						const committed = yield* SubscriptionRef.modify(stateRef, (prev) => {
							if (mode === "cloud" && !prev.cloudConsentGranted) {
								return [false, prev] as const;
							}
							const next: DictationState = {
								status: "listening",
								mode,
								sessionId: handle.sessionId,
								startedAtMs: handle.startedAtMs,
								autoStopAtMs: handle.autoStopAtMs,
								partialTranscript: "",
								cloudConsentGranted: prev.cloudConsentGranted,
							};
							return [true, next] as const;
						});
						if (!committed) {
							if (driver.onCancel !== undefined) {
								yield* driver.onCancel(handle).pipe(Effect.ignore);
							} else if (driver.onStop !== undefined) {
								yield* driver.onStop(handle, "", "cancelled").pipe(Effect.ignore);
							}
							return yield* Effect.fail(
								makePlatformError(
									"permission_denied",
									"Cloud voice dictation consent was revoked before start completed.",
								),
							);
						}
						yield* Ref.set(activeSessionRef, handle);
						const autoStopFiber = yield* Effect.forkIn(
							Effect.sleep(Duration.millis(autoStopMs)).pipe(
								Effect.andThen(
									finishSession("auto_stop_timeout", handle.sessionId).pipe(Effect.ignore),
								),
							),
							serviceScope,
						);
						yield* Ref.set(timerFiberRef, autoStopFiber);
						return handle;
					}),
				),
			pushPartialTranscript: (text) =>
				SubscriptionRef.update(stateRef, (prev) =>
					prev.status === "listening" ? { ...prev, partialTranscript: text } : prev,
				),
			stop: (reason = "user") => finishSession(reason),
			cancel: () =>
				sessionSem.withPermits(1)(
					Effect.gen(function* () {
						yield* interruptTimer;
						const active = yield* Ref.getAndSet(activeSessionRef, null);
						if (active !== null && driver.onCancel !== undefined) {
							yield* driver.onCancel(active).pipe(Effect.ignore);
						}
						yield* SubscriptionRef.update(
							stateRef,
							(prev): DictationState => ({
								status: "idle",
								mode: prev.mode,
								partialTranscript: "",
								stopReason: "cancelled",
								cloudConsentGranted: prev.cloudConsentGranted,
							}),
						);
					}),
				),
		};
	});
}

const SAFE_EXTERNAL_URL_SCHEMES: ReadonlySet<string> = new Set(["https:", "http:", "mailto:"]);

function hasControlCharacters(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export function validateSafeExternalUrl(rawUrl: string): Effect.Effect<string, PlatformError> {
	const trimmed = rawUrl.trim();
	if (trimmed.length === 0 || hasControlCharacters(trimmed)) {
		return Effect.fail(
			makePlatformError(
				"permission_denied",
				"External URL is empty or contains control characters.",
			),
		);
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return Effect.fail(makePlatformError("permission_denied", "External URL is malformed."));
	}
	if (!SAFE_EXTERNAL_URL_SCHEMES.has(parsed.protocol)) {
		return Effect.fail(
			makePlatformError(
				"permission_denied",
				`Blocked unsafe external URL scheme: ${parsed.protocol}`,
				{ detail: parsed.protocol },
			),
		);
	}
	if (parsed.protocol === "http:" || parsed.protocol === "https:") {
		if (parsed.hostname.length === 0) {
			return Effect.fail(
				makePlatformError("permission_denied", "External HTTP(S) URL must include a host."),
			);
		}
		if (parsed.username.length > 0 || parsed.password.length > 0) {
			return Effect.fail(
				makePlatformError(
					"permission_denied",
					"External HTTP(S) URL must not contain embedded credentials.",
				),
			);
		}
	}
	if (parsed.protocol === "mailto:") {
		if (parsed.pathname.trim().length === 0) {
			return Effect.fail(
				makePlatformError("permission_denied", "External mailto URL must include a recipient."),
			);
		}
	}
	return Effect.succeed(parsed.toString());
}

const NativeThemeSchema = Schema.Literals(["system", "light", "dark"]);
export type NativeTheme = Schema.Schema.Type<typeof NativeThemeSchema>;

const HapticStyleSchema = Schema.Literals([
	"selection",
	"impact_light",
	"impact_medium",
	"impact_heavy",
	"success",
	"warning",
	"error",
]);
export type HapticStyle = Schema.Schema.Type<typeof HapticStyleSchema>;

const QuitPreferencesSchema = Schema.Struct({
	confirmOnQuit: Schema.Boolean,
	keepInMenuBar: Schema.Boolean,
});
export type QuitPreferences = Schema.Schema.Type<typeof QuitPreferencesSchema>;

interface OpenExternalResult {
	readonly opened: boolean;
	readonly normalizedUrl: string;
}

export interface GlobalShortcutResult {
	readonly shortcut: string | null;
	readonly registered: boolean;
	readonly conflict?: string;
}

interface WebAuthnRegisterRequest {
	readonly rpId: string;
	readonly rpName: string;
	readonly userId: Uint8Array;
	readonly userName: string;
	readonly challenge: Uint8Array;
	readonly requestPrf?: boolean;
}

interface WebAuthnRegisterResult {
	readonly credentialId: string;
	readonly attestationObject: Uint8Array;
	readonly clientDataJson: Uint8Array;
	readonly prfOutput?: Uint8Array;
}

interface WebAuthnAuthenticateRequest {
	readonly rpId: string;
	readonly challenge: Uint8Array;
	readonly allowCredentialIds?: readonly string[];
	readonly prfSalt?: Uint8Array;
}

interface WebAuthnAuthenticateResult {
	readonly credentialId: string;
	readonly authenticatorData: Uint8Array;
	readonly clientDataJson: Uint8Array;
	readonly signature: Uint8Array;
	readonly prfOutput?: Uint8Array;
}

interface OAuthFlowRequest {
	readonly authorizationUrl: string;
	readonly redirectUri: string;
	readonly state: string;
	readonly timeoutMs?: number;
}

interface OAuthFlowResult {
	readonly callbackUrl: string;
	readonly shared: boolean;
}

interface QrScanOptions {
	readonly prompt?: string;
}

interface QrScanResult {
	readonly value: string;
	readonly cancelled: boolean;
}

export interface SystemLinksPlatformService {
	readonly openExternalUrl: (url: string) => Effect.Effect<OpenExternalResult, PlatformError>;
	readonly setNativeTheme: (theme: NativeTheme) => Effect.Effect<void, PlatformError>;
	readonly setQuitPreferences: (prefs: QuitPreferences) => Effect.Effect<void, PlatformError>;
	readonly setGlobalQuickComposerShortcut: (
		shortcut: string | null,
	) => Effect.Effect<GlobalShortcutResult, PlatformError>;
	readonly triggerHaptic: (style: HapticStyle) => Effect.Effect<boolean, PlatformError>;
	readonly registerWebAuthnPasskey: (
		request: WebAuthnRegisterRequest,
	) => Effect.Effect<WebAuthnRegisterResult, PlatformError>;
	readonly authenticateWebAuthnPasskey: (
		request: WebAuthnAuthenticateRequest,
	) => Effect.Effect<WebAuthnAuthenticateResult, PlatformError>;
	readonly startOAuthFlow: (
		request: OAuthFlowRequest,
	) => Effect.Effect<OAuthFlowResult, PlatformError>;
	readonly scanQrCode: (options?: QrScanOptions) => Effect.Effect<QrScanResult, PlatformError>;
}

export class SystemLinksPlatform extends Context.Service<
	SystemLinksPlatform,
	SystemLinksPlatformService
>()("@hudson/platform/SystemLinksPlatform") {}
