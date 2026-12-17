import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	type ChannelPlatform,
	channelProfile,
	deriveChannelAnswerId,
	OUTBOX_DUPLICATE_WARNING,
	parseOwnerChannelCommand,
} from "@hudson/channels";
import {
	type AccountBootstrapInput,
	type AccountHomeService,
	type CreateProjectInput,
	makeAccountHomeService,
	openAccountDatabase,
	openProjectDatabase,
} from "@hudson/project";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes, sha256 } from "@hudson/protocol/crypto";
import { makeCopyService } from "@hudson/store/copy";
import { atomicPublishSync, ensurePrivateDirectorySync, syncDirectorySync } from "@hudson/store/fs";
import type { SqliteConnection, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type { DeliveryLedgerService, DeliveryRow } from "./deliveries.ts";
import { admitDeliverySync } from "./deliveries.ts";
import { HostCallError, type HostStoreError } from "./errors.ts";
import type { HostLayout } from "./layout.ts";
import { missionPhase } from "./mission-phase.ts";
import { assignmentFenced, buildLaunchRecord, type HostSpawnRequest } from "./mission-tools.ts";
import type { HostStoreWorkerService } from "./store.ts";

const SIX_CHIEF_PLATFORMS: readonly ChannelPlatform[] = [
	"telegram",
	"slack",
	"discord",
	"whatsapp",
	"imessage",
	"github",
] as const;

const WORKER_NOTIFICATION_DEADLINE_MS = 3_000;
const WORKER_PREVIEW_ENTRY_LIMIT = 6;

const RESERVED_TAG_RE =
	/<\s*(?:\/\s*)?(?:hudson_|(?:source|skill_content|skills_reloaded|capabilities_update|capabilities)(?=[\s/>]|$))/giu;

const VALID_XML_ATTR_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_:-]*$/u;
const RESERVED_ENVELOPE_ATTRS = new Set(["from", "type", "authority", "peer"]);

export function escapeHudsonBody(body: string): string {
	return body.replace(RESERVED_TAG_RE, (match) => `&lt;${match.slice(1)}`);
}

function escapeXmlAttr(value: string): string {
	return value
		.replace(/&/gu, "&amp;")
		.replace(/"/gu, "&quot;")
		.replace(/'/gu, "&apos;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;");
}

export function formatAgentEnvelope(
	from: string,
	type: string,
	body: string,
	extraAttrs?: Readonly<Record<string, string>>,
): string {
	const attrs: string[] = [
		`from="${escapeXmlAttr(from)}"`,
		`type="${escapeXmlAttr(type)}"`,
		`authority="peer"`,
	];
	if (extraAttrs !== undefined) {
		for (const key of Object.keys(extraAttrs).sort()) {
			if (!VALID_XML_ATTR_KEY_RE.test(key) || RESERVED_ENVELOPE_ATTRS.has(key.toLowerCase())) {
				throw new HostCallError({
					code: "invalid",
					message: `Invalid or reserved envelope attribute key: ${key}`,
				});
			}
			const val = extraAttrs[key];
			if (val !== undefined) {
				attrs.push(`${key}="${escapeXmlAttr(val)}"`);
			}
		}
	}
	return `<hudson_message ${attrs.join(" ")}>\n${escapeHudsonBody(body)}\n</hudson_message>`;
}

interface HostProjectBridgeService {
	readonly accountHome: AccountHomeService;
	readonly openProject: (
		projectId: string,
	) => Effect.Effect<SqliteConnection, HostCallError, Scope.Scope>;
	readonly bootstrapAccount: (
		input: AccountBootstrapInput,
	) => Effect.Effect<
		{ readonly accountId: string; readonly alreadyBootstrapped: boolean },
		HostCallError
	>;
	readonly createProject: (
		input: CreateProjectInput,
	) => Effect.Effect<{ readonly projectId: string; readonly replayed: boolean }, HostCallError>;
}

export function makeHostProjectBridge(params: {
	readonly layout: HostLayout;
}): Effect.Effect<HostProjectBridgeService, HostCallError, Scope.Scope> {
	return Effect.gen(function* () {
		const projectsDir = join(params.layout.home, "projects");
		ensurePrivateDirectorySync(projectsDir, { stopAt: params.layout.home });
		const accountDbPath = join(projectsDir, "account.sqlite");
		const accountConn = yield* openAccountDatabase(accountDbPath).pipe(
			Effect.mapError(
				(error) =>
					new HostCallError({
						code: "unavailable",
						message: `Failed opening account database: ${error.message}`,
					}),
			),
		);
		const accountHome = makeAccountHomeService(accountConn);

		const service: HostProjectBridgeService = {
			accountHome,

			openProject: (projectId) =>
				openProjectDatabase(join(projectsDir, `${projectId}.sqlite`)).pipe(
					Effect.mapError(
						(error) =>
							new HostCallError({
								code: "unavailable",
								message: `Failed opening project ${projectId}: ${error.message}`,
							}),
					),
				),

			bootstrapAccount: (input) =>
				accountHome.bootstrap(input).pipe(
					Effect.map((res) => ({
						accountId: res.accountId,
						alreadyBootstrapped: res.alreadyBootstrapped,
					})),
					Effect.mapError(
						(error) =>
							new HostCallError({
								code: "unavailable",
								message: error.message,
							}),
					),
				),

			createProject: (input) =>
				accountHome.createProject(input).pipe(
					Effect.flatMap((outcome) => {
						if (outcome.status === "ok") {
							return Effect.succeed({
								projectId: outcome.value.projectId,
								replayed: outcome.replayed,
							});
						}
						return Effect.fail(
							new HostCallError({
								code: "invalid",
								message: outcome.detail ?? outcome.code,
							}),
						);
					}),
					Effect.mapError((error) =>
						error instanceof HostCallError
							? error
							: new HostCallError({
									code: "unavailable",
									message: error.message,
								}),
					),
				),
		};

		return service;
	});
}

interface ChannelCardState {
	readonly interactionId: string;
	readonly threadId: string;
	readonly revision: number;
	readonly resolved: boolean;
	readonly winnerAnswerId: string | null;
	readonly winnerChoice: string | null;
	readonly winnerActor: string | null;
}

interface ChannelCardCasAttempt {
	readonly interactionId: string;
	readonly bindingId: string;
	readonly platformMessageId: string;
	readonly expectedRevision: number;
	readonly actor: string;
	readonly choice: string;
	readonly threadId?: string;
	readonly answerId?: string;
	readonly via?: string;
	readonly resolution?: Readonly<Record<string, unknown>>;
}

interface ChannelCardCasOutcome {
	readonly accepted: boolean;
	readonly reason?: "not_found" | "already_resolved" | "revision_conflict";
	readonly answerId: string;
	readonly state: ChannelCardState | null;
}

interface AmbiguousSendRecord {
	readonly outboundId: string;
	readonly platform: ChannelPlatform;
	readonly conversationId: string;
	readonly body: string;
	readonly status: "ambiguous" | "reconciled" | "resent_with_warning";
	readonly platformMessageId?: string;
}

export interface HostChannelsBridgeService {
	readonly supportedPlatforms: () => readonly ChannelPlatform[];
	readonly platformProfileOf: (platform: ChannelPlatform) => ReturnType<typeof channelProfile>;
	readonly parseCommand: (text: string) => ReturnType<typeof parseOwnerChannelCommand>;
	readonly openCard: (params: {
		readonly interactionId: string;
		readonly threadId: string;
		readonly revision?: number;
	}) => Effect.Effect<ChannelCardState, HostCallError>;
	readonly answerCardCas: (
		attempt: ChannelCardCasAttempt,
	) => Effect.Effect<ChannelCardCasOutcome, HostCallError>;
	readonly reconcileAmbiguousSend: (params: {
		readonly outboundId: string;
		readonly platform: ChannelPlatform;
		readonly conversationId: string;
		readonly body: string;
		readonly lookupRemoteSent: (outboundId: string) => Effect.Effect<string | null>;
		readonly resend: (body: string) => Effect.Effect<string>;
	}) => Effect.Effect<AmbiguousSendRecord>;
}

const channelCardKey = (interactionId: string) => `channel_card:${interactionId}`;

function openCardSync(
	tx: SqliteSyncTx,
	params: { readonly interactionId: string; readonly threadId: string; readonly revision?: number },
	nowMs: number,
): ChannelCardState {
	const row = tx.get<{ readonly value_json: string }>(
		"SELECT value_json FROM kv WHERE key = ?",
		channelCardKey(params.interactionId),
	);
	if (row) return JSON.parse(row.value_json) as ChannelCardState;
	const created: ChannelCardState = {
		interactionId: params.interactionId,
		threadId: params.threadId,
		revision: params.revision ?? 1,
		resolved: false,
		winnerAnswerId: null,
		winnerChoice: null,
		winnerActor: null,
	};
	tx.run(
		"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)",
		channelCardKey(params.interactionId),
		JSON.stringify(created),
		nowMs,
	);
	return created;
}

export function makeHostChannelsBridge(store: HostStoreWorkerService): HostChannelsBridgeService {
	const storeFailure = (error: HostStoreError | HostCallError) =>
		error._tag === "HostCallError"
			? error
			: new HostCallError({ code: "unavailable", message: error.message });

	return {
		supportedPlatforms: () => SIX_CHIEF_PLATFORMS,

		platformProfileOf: (platform) => channelProfile(platform),

		parseCommand: (text) => parseOwnerChannelCommand(text),

		openCard: (params) =>
			store
				.write((tx, nowMs) => openCardSync(tx, params, nowMs))
				.pipe(Effect.mapError(storeFailure)),

		// invariant(AD-32 card CAS): the host row is compare-and-swapped once per interaction and the winner is handed to the thread writer in the same transaction
		answerCardCas: (attempt) =>
			store
				.write((tx, nowMs): ChannelCardCasOutcome => {
					const answerId =
						attempt.answerId ?? deriveChannelAnswerId(attempt.bindingId, attempt.platformMessageId);
					const row = tx.get<{ readonly value_json: string; readonly revision: number }>(
						"SELECT value_json, revision FROM kv WHERE key = ?",
						channelCardKey(attempt.interactionId),
					);
					const current = row
						? (JSON.parse(row.value_json) as ChannelCardState)
						: attempt.threadId
							? openCardSync(
									tx,
									{
										interactionId: attempt.interactionId,
										threadId: attempt.threadId,
										revision: attempt.expectedRevision,
									},
									nowMs,
								)
							: undefined;
					if (current === undefined) {
						return { accepted: false, reason: "not_found", answerId, state: null };
					}
					if (current.resolved) {
						return current.winnerAnswerId === answerId
							? { accepted: true, answerId, state: current }
							: { accepted: false, reason: "already_resolved", answerId, state: current };
					}
					if (current.revision !== attempt.expectedRevision) {
						return { accepted: false, reason: "revision_conflict", answerId, state: current };
					}
					const next: ChannelCardState = {
						...current,
						revision: current.revision + 1,
						resolved: true,
						winnerAnswerId: answerId,
						winnerChoice: attempt.choice,
						winnerActor: attempt.actor,
					};
					tx.run(
						"UPDATE kv SET value_json = ?, revision = revision + 1, updated_ms = ? WHERE key = ?",
						JSON.stringify(next),
						nowMs,
						channelCardKey(attempt.interactionId),
					);
					const thread = tx.get<{ readonly placement_epoch: number }>(
						"SELECT placement_epoch FROM threads WHERE thread_id = ? AND placement_state = 'here'",
						current.threadId,
					);
					if (thread)
						admitDeliverySync(
							tx,
							{
								threadId: current.threadId,
								requestId: `card_answer:${answerId}`,
								kind: "answer",
								placementEpoch: thread.placement_epoch,
								interactive: true,
								sender: {
									type: "channel",
									id: attempt.actor,
									origin: "channel",
									bindingId: attempt.bindingId,
								},
								payload: {
									interactionId: attempt.interactionId,
									revision: attempt.expectedRevision,
									answerId,
									resolution: attempt.resolution ?? { choice: attempt.choice },
									resolvedBy: attempt.actor,
									resolvedVia: attempt.via ?? `channel:${attempt.bindingId}`,
								},
							},
							nowMs,
						);
					return { accepted: true, answerId, state: next };
				})
				.pipe(Effect.mapError(storeFailure)),

		reconcileAmbiguousSend: (params) =>
			Effect.gen(function* () {
				const foundId = yield* params.lookupRemoteSent(params.outboundId);
				if (foundId !== null) {
					return {
						outboundId: params.outboundId,
						platform: params.platform,
						conversationId: params.conversationId,
						body: params.body,
						status: "reconciled",
						platformMessageId: foundId,
					};
				}
				const warningBody = `${params.body}\n\n${OUTBOX_DUPLICATE_WARNING}`;
				const sentId = yield* params.resend(warningBody);
				return {
					outboundId: params.outboundId,
					platform: params.platform,
					conversationId: params.conversationId,
					body: warningBody,
					status: "resent_with_warning",
					platformMessageId: sentId,
				};
			}),
	};
}

interface SkillBundle {
	readonly skillName: string;
	readonly version: string;
	readonly files: Readonly<Record<string, Uint8Array>>;
	readonly sha256: string;
}

interface InstalledSkillReceipt {
	readonly skillName: string;
	readonly version: string;
	readonly sha256: string;
	readonly installDir: string;
	readonly fileCount: number;
}

function computeSkillBundleSha256(
	skillName: string,
	version: string,
	files: Readonly<Record<string, Uint8Array>>,
): string {
	const fileEntries = Object.keys(files)
		.sort()
		.map((name) => {
			const bytes = files[name];
			return {
				name,
				bytes: bytes?.byteLength ?? 0,
				sha256: bytes !== undefined ? hexEncode(sha256(bytes)) : "",
			};
		});
	return hexEncode(
		sha256(
			new TextEncoder().encode(
				canonicalJson({
					skillName,
					version,
					files: fileEntries,
				}),
			),
		),
	);
}

export function createSkillBundle(
	skillName: string,
	version: string,
	files: Readonly<Record<string, Uint8Array>>,
): SkillBundle {
	return {
		skillName,
		version,
		files,
		sha256: computeSkillBundleSha256(skillName, version, files),
	};
}

const VALID_SHA256_HEX_RE = /^[a-f0-9]{64}$/u;

const SKILL_MANIFEST_FILENAME = "skill-manifest.json";

function validateSkillRelativePath(name: string): readonly string[] | null {
	if (
		name.length === 0 ||
		name.includes("\0") ||
		name.includes("\\") ||
		name.startsWith("/") ||
		name.endsWith("/")
	) {
		return null;
	}
	const segments = name.split("/");
	for (const seg of segments) {
		if (seg.length === 0 || seg === "." || seg === "..") {
			return null;
		}
	}
	if (segments.length === 1 && segments[0] === SKILL_MANIFEST_FILENAME) {
		return null;
	}
	return segments;
}

function makeWritableTreeSync(targetPath: string): void {
	const st = lstatSync(targetPath, { throwIfNoEntry: false });
	if (st === undefined || st.isSymbolicLink()) return;
	if (st.isDirectory()) {
		try {
			chmodSync(targetPath, 0o700);
		} catch {}
		for (const entry of readdirSync(targetPath)) {
			makeWritableTreeSync(join(targetPath, entry));
		}
	}
}

function inspectExistingSkillInstall(
	installDir: string,
	bundle: SkillBundle,
	expectedBundleSha256: string,
	validatedPaths: readonly { readonly name: string; readonly segments: readonly string[] }[],
): "missing" | "valid" | "corrupt" {
	const dirStat = lstatSync(installDir, { throwIfNoEntry: false });
	if (dirStat === undefined) return "missing";
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return "corrupt";

	try {
		const manifestPath = join(installDir, SKILL_MANIFEST_FILENAME);
		const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
		if (manifestStat === undefined || manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
			return "corrupt";
		}
		const existing = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			readonly skillName?: unknown;
			readonly version?: unknown;
			readonly sha256?: unknown;
		};
		if (
			existing.sha256 !== expectedBundleSha256 ||
			existing.skillName !== bundle.skillName ||
			existing.version !== bundle.version
		) {
			return "corrupt";
		}

		const resolvedInstallRoot = resolve(installDir);
		const diskFiles: Record<string, Uint8Array> = {};
		for (const entry of validatedPaths) {
			const filePath = resolve(installDir, ...entry.segments);
			if (!filePath.startsWith(`${resolvedInstallRoot}/`)) return "corrupt";
			let cur = installDir;
			for (let i = 0; i < entry.segments.length - 1; i++) {
				const seg = entry.segments[i];
				if (!seg) continue;
				cur = join(cur, seg);
				const segStat = lstatSync(cur, { throwIfNoEntry: false });
				if (segStat === undefined || segStat.isSymbolicLink() || !segStat.isDirectory()) {
					return "corrupt";
				}
			}
			const fileStat = lstatSync(filePath, { throwIfNoEntry: false });
			if (fileStat === undefined || fileStat.isSymbolicLink() || !fileStat.isFile()) {
				return "corrupt";
			}
			diskFiles[entry.name] = new Uint8Array(readFileSync(filePath));
		}

		const expectedRelSet = new Set<string>([SKILL_MANIFEST_FILENAME]);
		for (const entry of validatedPaths) {
			expectedRelSet.add(entry.segments.join("/"));
		}
		const stack: { readonly abs: string; readonly relPrefix: string }[] = [
			{ abs: installDir, relPrefix: "" },
		];
		while (stack.length > 0) {
			const cur = stack.pop();
			if (!cur) break;
			for (const entryName of readdirSync(cur.abs)) {
				const childAbs = join(cur.abs, entryName);
				const childRel = cur.relPrefix.length > 0 ? `${cur.relPrefix}/${entryName}` : entryName;
				const childStat = lstatSync(childAbs, { throwIfNoEntry: false });
				if (childStat === undefined || childStat.isSymbolicLink()) return "corrupt";
				if (childStat.isDirectory()) {
					stack.push({ abs: childAbs, relPrefix: childRel });
				} else if (childStat.isFile()) {
					if (!expectedRelSet.has(childRel)) return "corrupt";
				} else {
					return "corrupt";
				}
			}
		}

		const diskDigest = computeSkillBundleSha256(bundle.skillName, bundle.version, diskFiles);
		return diskDigest === expectedBundleSha256 ? "valid" : "corrupt";
	} catch {
		return "corrupt";
	}
}

export function verifyAndInstallSkillBundle(
	skillsRootDir: string,
	bundle: SkillBundle,
	expectedBundleSha256: string,
): Effect.Effect<InstalledSkillReceipt, HostCallError> {
	return Effect.gen(function* () {
		if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(bundle.skillName)) {
			return yield* Effect.fail(
				new HostCallError({
					code: "invalid",
					message: `Invalid skill name: ${bundle.skillName}`,
				}),
			);
		}
		if (!VALID_SHA256_HEX_RE.test(expectedBundleSha256)) {
			return yield* Effect.fail(
				new HostCallError({
					code: "invalid",
					message: `Invalid external expectedBundleSha256: ${expectedBundleSha256}`,
				}),
			);
		}
		// invariant(P1-7/skills): verify bundle content digest against externally supplied expectedBundleSha256, never trusting only the untrusted bundle's self-declared hash.
		const computed = computeSkillBundleSha256(bundle.skillName, bundle.version, bundle.files);
		if (computed !== expectedBundleSha256 || bundle.sha256 !== expectedBundleSha256) {
			return yield* Effect.fail(
				new HostCallError({
					code: "invalid",
					message: `Skill bundle SHA-256 tamper detected for ${bundle.skillName}@${bundle.version}`,
				}),
			);
		}

		const sortedNames = Object.keys(bundle.files).sort();
		const validatedPaths: { readonly name: string; readonly segments: readonly string[] }[] = [];
		for (const name of sortedNames) {
			const segments = validateSkillRelativePath(name);
			if (segments === null) {
				return yield* Effect.fail(
					new HostCallError({
						code: "invalid",
						message: `Unsafe skill file path: ${name}`,
					}),
				);
			}
			validatedPaths.push({ name, segments });
		}

		const rootIdentity = yield* Effect.try({
			try: () => ensurePrivateDirectorySync(skillsRootDir, { recursive: true }),
			catch: (error) =>
				new HostCallError({
					code: "invalid",
					message: `Failed preparing skills directory for ${bundle.skillName}: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
		const canonicalRoot = rootIdentity.canonicalPath;
		const installDir = join(
			canonicalRoot,
			`${bundle.skillName}-${expectedBundleSha256.slice(0, 16)}`,
		);

		// invariant(P2-6/skills): validate existing skill target safely without throwing ENOENT; replace incomplete or corrupt residue atomically via sibling temp staging + swap.
		const existingStatus = inspectExistingSkillInstall(
			installDir,
			bundle,
			expectedBundleSha256,
			validatedPaths,
		);
		if (existingStatus === "valid") {
			return {
				skillName: bundle.skillName,
				version: bundle.version,
				sha256: expectedBundleSha256,
				installDir,
				fileCount: sortedNames.length,
			};
		}

		const stagingDir = join(
			canonicalRoot,
			`.stage-${bundle.skillName}-${hexEncode(randomBytes(8))}`,
		);
		const staleDir = join(canonicalRoot, `.stale-${bundle.skillName}-${hexEncode(randomBytes(8))}`);
		yield* Effect.try({
			try: () => {
				mkdirSync(stagingDir, { mode: 0o700 });
				chmodSync(stagingDir, 0o700);
				const resolvedStageRoot = resolve(stagingDir);
				const syncedDirs = new Set<string>([resolvedStageRoot]);

				for (const entry of validatedPaths) {
					const bytes = bundle.files[entry.name];
					if (bytes === undefined) continue;
					const dst = resolve(stagingDir, ...entry.segments);
					if (!dst.startsWith(`${resolvedStageRoot}/`)) {
						throw new HostCallError({
							code: "invalid",
							message: `Skill file path escaped staging root: ${entry.name}`,
						});
					}
					let cur = stagingDir;
					for (let i = 0; i < entry.segments.length - 1; i++) {
						const seg = entry.segments[i];
						if (!seg) continue;
						cur = join(cur, seg);
						const st = lstatSync(cur, { throwIfNoEntry: false });
						if (st !== undefined) {
							if (st.isSymbolicLink() || !st.isDirectory()) {
								throw new HostCallError({
									code: "invalid",
									message: `Refusing non-directory or symlink component in skill path: ${entry.name}`,
								});
							}
						} else {
							mkdirSync(cur, { mode: 0o700 });
							chmodSync(cur, 0o700);
						}
						syncedDirs.add(cur);
					}
					const dstStat = lstatSync(dst, { throwIfNoEntry: false });
					if (dstStat !== undefined) {
						throw new HostCallError({
							code: "invalid",
							message: `Duplicate or symlink destination in skill bundle: ${entry.name}`,
						});
					}
					writeFileSync(dst, bytes, { mode: 0o400, flag: "wx" });
					chmodSync(dst, 0o400);
					syncedDirs.add(dirname(dst));
				}

				const manifestPath = join(stagingDir, SKILL_MANIFEST_FILENAME);
				atomicPublishSync(
					manifestPath,
					canonicalJson({
						skillName: bundle.skillName,
						version: bundle.version,
						sha256: expectedBundleSha256,
					}),
					canonicalRoot,
				);
				chmodSync(manifestPath, 0o400);
				for (const dir of syncedDirs) {
					syncDirectorySync(dir);
				}

				let movedStale = false;
				if (lstatSync(installDir, { throwIfNoEntry: false }) !== undefined) {
					renameSync(installDir, staleDir);
					movedStale = true;
				}
				renameSync(stagingDir, installDir);
				syncDirectorySync(canonicalRoot);
				if (movedStale) {
					makeWritableTreeSync(staleDir);
					rmSync(staleDir, { recursive: true, force: true });
					syncDirectorySync(canonicalRoot);
				}
			},
			catch: (error) => {
				makeWritableTreeSync(stagingDir);
				rmSync(stagingDir, { recursive: true, force: true });
				if (lstatSync(staleDir, { throwIfNoEntry: false }) !== undefined) {
					makeWritableTreeSync(staleDir);
					rmSync(staleDir, { recursive: true, force: true });
				}
				return error instanceof HostCallError
					? error
					: new HostCallError({
							code: "invalid",
							message: `Skill bundle staging failed for ${bundle.skillName}: ${error instanceof Error ? error.message : String(error)}`,
						});
			},
		});

		return {
			skillName: bundle.skillName,
			version: bundle.version,
			sha256: expectedBundleSha256,
			installDir,
			fileCount: sortedNames.length,
		};
	});
}

interface AssistantPreviewEntry {
	readonly entryId: number;
	readonly role: "assistant" | "user" | "tool";
	readonly text: string;
}

interface WorkerNotificationPayload {
	readonly workerThreadId: string;
	readonly parentThreadId: string;
	readonly status: "completed" | "failed" | "stopped";
	readonly previewEntries: readonly AssistantPreviewEntry[];
	readonly timedOut: boolean;
	readonly envelope: string;
}

export interface OrchestrationBridgeService {
	readonly reconcileSpawns: () => Effect.Effect<void, HostCallError>;
	readonly spawnThread: (
		params: HostSpawnRequest,
	) => Effect.Effect<
		{ readonly threadId: string; readonly deliveryId: string | null },
		HostCallError
	>;
	readonly messageThread: (params: {
		readonly fromThreadId: string;
		readonly toThreadId: string;
		readonly requestId: string;
		readonly placementEpoch: number;
		readonly body: string;
		readonly mode?: "followUp" | "steer";
		readonly origin?: "owner" | "service";
		readonly type?: string;
	}) => Effect.Effect<DeliveryRow, HostCallError>;
	readonly controlThread: (params: {
		readonly threadId: string;
		readonly requestId: string;
		readonly placementEpoch: number;
		readonly action: "abort" | "steer";
		readonly reason?: string;
		readonly steerBody?: string;
	}) => Effect.Effect<DeliveryRow, HostCallError>;
	readonly buildWorkerNotification: (params: {
		readonly workerThreadId: string;
		readonly parentThreadId: string;
		readonly status: "completed" | "failed" | "stopped";
		readonly readRecentEntries: () => Effect.Effect<readonly AssistantPreviewEntry[]>;
		readonly deadlineMs?: number;
	}) => Effect.Effect<WorkerNotificationPayload>;
}

export function makeOrchestrationBridge(
	store: HostStoreWorkerService,
	deliveries: DeliveryLedgerService,
	onDeliveryPending?: () => void,
): OrchestrationBridgeService {
	const storageError = (err: { message: string; cause?: unknown }) =>
		err.cause instanceof HostCallError
			? err.cause
			: new HostCallError({ code: "unavailable", message: err.message });
	const copy = makeCopyService();
	const spawnThread: OrchestrationBridgeService["spawnThread"] = (params) =>
		Effect.gen(function* () {
			const json = canonicalJson(params);
			const digest = hexEncode(sha256(new TextEncoder().encode(json)));
			const role = params.role ?? "assistant";
			const kind = role === "mission" || role === "ops" ? "direct" : "helper";
			if (params.binding) yield* missionPhase("before:materialize", params.binding.eventKey);
			const row = yield* store
				.write(
					(tx, nowMs) => {
						const binding = params.binding;
						if (
							binding &&
							assignmentFenced(
								tx,
								binding.projectId,
								binding.missionId,
								params.threadId,
								binding.generation,
								binding.runId,
							)
						)
							throw new HostCallError({ code: "fenced", message: "Assignment was closed." });
						const prior = tx.get<{
							state: string;
							digest: string;
							delivery_id: string | null;
							created_ms: number;
						}>(
							"SELECT state,digest,delivery_id,created_ms FROM host_spawn_reservations WHERE thread_id=?",
							params.threadId,
						);
						if (prior) {
							if (prior.digest !== digest)
								throw new HostCallError({
									code: "idempotency_conflict",
									message: "Child thread was reserved with another contract",
								});
							return prior;
						}
						tx.run(
							`INSERT INTO threads(thread_id,account_id,project_id,kind,lifecycle,title,title_source,role,harness,model_id,directory_path,placement_state,placement_epoch,writer_epoch,host_id,active_conversation_id,last_entry_id,pinned,summary_rev,published_rev,interactive_score,crash_count,summary_json,created_ms,updated_ms)
 VALUES(?,?,?,?,'creating',?,'none',?,?,?,?,'here',1,0,?,1,0,0,1,0,0,0,'{}',?,?)`,
							params.threadId,
							params.accountId,
							params.projectId ?? null,
							kind,
							params.title,
							role,
							params.outside?.harness ?? "native",
							params.model ?? null,
							params.directoryPath,
							params.hostId,
							nowMs,
							nowMs,
						);
						tx.run(
							"INSERT INTO placements(thread_id,account_id,host_id,placement_epoch,writer_epoch,state,arbiter_json,updated_ms) VALUES(?,?,?,1,0,'settled','{}',?)",
							params.threadId,
							params.accountId,
							params.hostId,
							nowMs,
						);
						tx.run(
							"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?)",
							`runner_launch:${params.threadId}`,
							canonicalJson(buildLaunchRecord(params)),
							nowMs,
						);
						if (params.binding) {
							const b = params.binding;
							tx.run(
								"INSERT INTO host_mission_assignments(thread_id,mission_id,generation,project_id,home_host_id,role,barrier_id,run_id,contract_json) VALUES(?,?,?,?,?,?,?,?,?)",
								params.threadId,
								b.missionId,
								b.generation,
								b.projectId,
								b.homeHostId,
								b.role,
								typeof b.barrierId === "string" ? b.barrierId : null,
								typeof b.runId === "string" ? b.runId : null,
								canonicalJson(b.contract),
							);
							tx.run(
								"INSERT INTO host_mission_receipts VALUES(?,?,?,?,?,?)",
								b.eventKey,
								b.digest,
								params.threadId,
								b.generation,
								b.epoch,
								nowMs,
							);
						}
						const delivery =
							params.initialPrompt === undefined
								? null
								: admitDeliverySync(
										tx,
										{
											threadId: params.threadId,
											requestId: `spawn-req:${params.threadId}`,
											kind: "message",
											placementEpoch: 1,
											holdReason: "provisioning",
											sender: { type: "thread", id: params.parentThreadId ?? params.hostId },
											payload: {
												content: [
													{
														type: "text",
														text: params.parentThreadId
															? formatAgentEnvelope(
																	params.parentThreadId,
																	"spawn_prompt",
																	params.initialPrompt,
																)
															: params.initialPrompt,
													},
												],
												data: {
													mode: "followUp",
													...(params.binding
														? {
																missionId: params.binding.missionId,
																generation: params.binding.generation,
																kind: "launch",
																...(typeof params.binding.runId === "string"
																	? { runId: params.binding.runId }
																	: {}),
															}
														: {}),
												},
											},
										},
										nowMs,
									).delivery.delivery_id;
						tx.run(
							"INSERT INTO host_spawn_reservations VALUES(?,?,?,?, 'reserved',?)",
							params.threadId,
							json,
							digest,
							nowMs,
							delivery,
						);
						return { created_ms: nowMs, state: "reserved", digest, delivery_id: delivery };
					},
					{ priority: "priority" },
				)
				.pipe(Effect.mapError(storageError));
			if (row.state === "reserved") {
				if (params.binding) yield* missionPhase("after:materialize", params.binding.eventKey);
				const result = yield* copy
					.createThread({
						directory: params.directoryPath,
						requestId: `spawn:${digest}`,
						runner: {
							hostId: params.hostId,
							runnerVersion: "1",
							runnerInstanceId: `provision:${digest}`,
						},
						init: {
							threadId: params.threadId,
							hostId: params.hostId,
							placementEpoch: 1,
							kind,
							role,
							compactionProfile: params.role ?? "staff",
							accessJson: "{}",
							createdMs: row.created_ms,
							accountId: params.accountId,
							projectId: params.projectId ?? null,
							inferenceProfileId: params.profileId ?? null,
							title: params.title,
						},
					})
					.pipe(Effect.mapError(storageError));
				yield* store
					.write((tx, nowMs) => {
						if (
							!tx.run(
								"UPDATE host_spawn_reservations SET state='active' WHERE thread_id=? AND state='reserved' AND digest=?",
								params.threadId,
								digest,
							).changes
						)
							return;
						if (
							!tx.run(
								"UPDATE threads SET lifecycle='active',writer_epoch=?,updated_ms=? WHERE thread_id=? AND lifecycle='creating' AND placement_epoch=1 AND placement_state='here'",
								result.summary.writerEpoch,
								nowMs,
								params.threadId,
							).changes
						)
							throw new HostCallError({
								code: "fenced",
								message: "Reserved child moved before activation",
							});
						tx.run(
							"UPDATE placements SET writer_epoch=?,updated_ms=? WHERE thread_id=? AND placement_epoch=1",
							result.summary.writerEpoch,
							nowMs,
							params.threadId,
						);
						const unheld = tx.run(
							"UPDATE deliveries SET state='pending',hold_reason=NULL,updated_ms=? WHERE delivery_id=? AND state='held' AND hold_reason='provisioning'",
							nowMs,
							row.delivery_id,
						);
						return unheld.changes > 0;
					})
					.pipe(
						Effect.mapError(storageError),
						Effect.tap((released) =>
							Effect.sync(() => {
								if (released) onDeliveryPending?.();
							}),
						),
					);
			}
			return { threadId: params.threadId, deliveryId: row.delivery_id };
		});
	return {
		spawnThread,
		reconcileSpawns: () =>
			Effect.gen(function* () {
				const rows = yield* store
					.read((tx) =>
						tx.all<{ request_json: string }>(
							"SELECT request_json FROM host_spawn_reservations WHERE state='reserved' ORDER BY created_ms",
						),
					)
					.pipe(Effect.mapError(storageError));
				for (const row of rows) yield* spawnThread(JSON.parse(row.request_json));
			}),

		messageThread: (params) =>
			Effect.gen(function* () {
				const mode = params.mode ?? "followUp";
				const origin = params.origin ?? "service";
				const envelope = formatAgentEnvelope(
					params.fromThreadId,
					params.type ?? mode,
					params.body,
					{ origin, mode },
				);
				const admitted = yield* deliveries
					.admit({
						threadId: params.toThreadId,
						requestId: params.requestId,
						kind: mode === "steer" ? "signal" : "message",
						placementEpoch: params.placementEpoch,
						interactive: origin === "owner",
						sender: { origin, from: params.fromThreadId },
						payload: {
							from: params.fromThreadId,
							mode,
							envelope,
						},
					})
					.pipe(
						Effect.mapError((error) =>
							error instanceof HostCallError
								? error
								: new HostCallError({
										code: "unavailable",
										message: error.message,
									}),
						),
					);
				onDeliveryPending?.();
				return admitted.delivery;
			}),

		controlThread: (params) =>
			Effect.gen(function* () {
				const admitted = yield* deliveries
					.admit({
						threadId: params.threadId,
						requestId: params.requestId,
						kind: params.action === "abort" ? "abort" : "signal",
						placementEpoch: params.placementEpoch,
						interactive: true,
						sender: { origin: "owner" },
						payload: {
							action: params.action,
							...(params.reason !== undefined ? { reason: params.reason } : {}),
							...(params.steerBody !== undefined ? { steerBody: params.steerBody } : {}),
						},
					})
					.pipe(
						Effect.mapError((error) =>
							error instanceof HostCallError
								? error
								: new HostCallError({
										code: "unavailable",
										message: error.message,
									}),
						),
					);
				onDeliveryPending?.();
				return admitted.delivery;
			}),

		buildWorkerNotification: (params) =>
			Effect.gen(function* () {
				const deadlineMs = params.deadlineMs ?? WORKER_NOTIFICATION_DEADLINE_MS;
				const resultOpt = yield* params
					.readRecentEntries()
					.pipe(Effect.timeoutOption(Duration.millis(deadlineMs)));
				const timedOut = Option.isNone(resultOpt);
				const allEntries = Option.isSome(resultOpt) ? resultOpt.value : [];
				const assistantTail = allEntries
					.filter((e) => e.role === "assistant")
					.slice(-WORKER_PREVIEW_ENTRY_LIMIT);
				const bodyLines = timedOut
					? [
							`Worker ${params.workerThreadId} finished (${params.status}); preview unavailable (3s deadline).`,
						]
					: [
							`Worker ${params.workerThreadId} finished (${params.status}).`,
							...assistantTail.map((entry) => `[#${entry.entryId}] ${entry.text}`),
						];
				const envelope = formatAgentEnvelope(
					params.workerThreadId,
					"worker_notification",
					bodyLines.join("\n"),
					{
						status: params.status,
						timed_out: timedOut ? "true" : "false",
					},
				);
				return {
					workerThreadId: params.workerThreadId,
					parentThreadId: params.parentThreadId,
					status: params.status,
					previewEntries: assistantTail,
					timedOut,
					envelope,
				};
			}),
	};
}
