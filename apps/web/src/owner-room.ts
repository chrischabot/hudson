import { Database } from "bun:sqlite";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { LinkRefusalError, TransportError } from "@hudson/client/errors";
import { readProjectBriefings } from "@hudson/client/project";
import { followThreadEntries, makeSspSession } from "@hudson/client/ssp-session";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { composerObjective, OwnerRoomControl } from "@hudson/protocol/decisions-executive";
import { OwnerSubmissionRef, SourceSpan } from "@hudson/protocol/executive";
import { hostedRoomOrigin } from "@hudson/protocol/frontstage";
import { MEBIBYTE } from "@hudson/protocol/limits";
import { ReplySpeedSchema } from "@hudson/protocol/model-roles";
import { type SspMethodName, type SspParams, sspMethodTable } from "@hudson/protocol/ssp";
import { roomOrigin } from "@hudson/shared/room-origin";
import { threadSummaryFromHostRow } from "@hudson/shared/thread-summary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
	isShareTargetRequest,
	receiveWebShareTarget,
	WEB_CHIEF_ROUTE,
	WEB_SHARE_SIGN_IN_ROUTE,
} from "../worker/share-target.ts";
import type { BuildWebAppResult } from "./build.ts";
import { createOwnerRoomDeltaHandler } from "./owner-room-delta.ts";
import { roomExport } from "./room-export.ts";
import { roomHistoryText } from "./room-history-text.ts";
import { isFinalRefusal, roomHops } from "./room-hops.ts";
import { roomPreviews } from "./room-previews.ts";
import { roomProjects } from "./room-projects.ts";
import { roomSecrets } from "./room-secrets.ts";
import { digestThreads, roomThreads } from "./room-threads.ts";

const decodeDiscovery = Schema.decodeUnknownSync(
	Schema.Struct({ ownerSock: Schema.String, ownerToken: Schema.String, hostId: Schema.String }),
);
const decodeIdentity = Schema.decodeUnknownSync(
	Schema.Struct({ hostId: Schema.String, principalId: Schema.String }),
);
const decodeThread = Schema.decodeUnknownSync(
	Schema.Struct({
		thread: Schema.Struct({
			thread_id: Schema.String,
			title: Schema.String,
			account_id: Schema.NullOr(Schema.String),
			project_id: Schema.NullOr(Schema.String),
			host_id: Schema.String,
			role: Schema.String,
			directory_path: Schema.optionalKey(Schema.String),
			placement_state: Schema.String,
			placement_epoch: Schema.Int,
		}),
	}),
);
const decodeReceipts = Schema.decodeUnknownSync(
	Schema.Struct({
		hits: Schema.Array(
			Schema.Struct({
				span: SourceSpan,
				submission: OwnerSubmissionRef,
				objective: Schema.optionalKey(Schema.Struct({ payloadDigest: Schema.String })),
			}),
		),
	}),
);
const decodeLogAccess = Schema.decodeUnknownSync(
	Schema.Struct({ host: Schema.String, epoch: Schema.Int, deletion: Schema.Int }),
);
const decodeLedger = Schema.decodeUnknownSync(
	Schema.Struct({ occurrences: Schema.Array(Schema.Record(Schema.String, Schema.Json)) }),
);
const decodeGuests = Schema.decodeUnknownSync(
	Schema.Struct({ guests: Schema.Array(Schema.Record(Schema.String, Schema.Json)) }),
);
const decodeStatus = Schema.decodeUnknownSync(
	Schema.Struct({
		homeEpoch: Schema.optionalKey(Schema.NullOr(Schema.Int)),
		ops: Schema.optionalKey(
			Schema.NullOr(Schema.Struct({ thread: Schema.String, generation: Schema.Int })),
		),
	}),
);
const decodeRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
const isMemoryCommand = Schema.is(
	Schema.Struct({
		entryId: Schema.NonEmptyString,
		expectedRevision: Schema.Int,
		action: Schema.Literals(["forget", "edit"]),
		text: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(2000))),
		requestId: Schema.NonEmptyString,
	}),
);
const isSubmission = Schema.is(
	Schema.Struct({
		requestId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
		thread: Schema.String,
		content: Schema.Tuple([Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })]),
		whenBusy: Schema.Literals(["steer", "followUp", "queue"]),
		decision: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
		confirmedObjective: Schema.optionalKey(Schema.String),
		data: Schema.optionalKey(Schema.Struct({ speed: ReplySpeedSchema })),
		attachments: Schema.optionalKey(
			Schema.Array(
				Schema.Struct({
					hash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
					name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
					mediaType: Schema.String.check(Schema.isMaxLength(128)),
					size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
					width: Schema.optionalKey(Schema.Int),
					height: Schema.optionalKey(Schema.Int),
					role: Schema.optionalKey(Schema.Literals(["image", "file"])),
				}),
			).check(Schema.isMaxLength(10)),
		),
	}),
);
const isMutation = Schema.is(
	Schema.Struct({
		requestId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
		method: Schema.String,
		params: Schema.Unknown,
	}),
);
const isQuery = Schema.is(
	Schema.Struct({ method: Schema.String, params: Schema.Record(Schema.String, Schema.Unknown) }),
);
const revokedSeat = new Set(["not_authorised", "forbidden", "fenced", "stale_owner", "moved"]);
const inspectViews = new Map([
	["backstage", "room_backstage"],
	["wiki", "room_wiki"],
	["proof", "room_proof"],
]);
const headers = {
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
};
const immutableAssetHeaders = {
	"Cache-Control": "public, max-age=31536000, immutable",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
};
const nonImmutableAssetHeaders = {
	"Cache-Control": "no-cache",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
};
const HASHED_ASSET_PATH_RE = /^\/assets\/[^/]+-[a-z0-9]{8,}\.[a-z0-9]+$/u;
const workerHeaders = {
	...headers,
	"Content-Type": "application/javascript",
	"Service-Worker-Allowed": "/",
};
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const SHELL_ROUTE =
	/^\/(?:(?:chief|today|projects|archive|chats|needs-you|new|hosts|spaces|settings(?:\/[a-z-]+)?|(?:p|hosts|spaces|h)\/[\w.-]+(?:\/[\w.-]+){0,3}|t\/thr_[0-9A-Z]{26})\/?)?$/u;
const secret = () => randomBytes(32).toString("hex");
const bearer = (req: Request) =>
	/^Bearer ([A-Za-z0-9.]+)$/u.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
const sessionLifetime = 43200000;
const linkLifetime = 300000;
const MAX_BLOB_UPLOAD_BYTES = 50 * MEBIBYTE;
const SAFE_BLOB_MIME_TYPES = new Map<string, string>([
	["image/png", "image/png"],
	["image/jpeg", "image/jpeg"],
	["image/webp", "image/webp"],
	["image/gif", "image/gif"],
	["application/pdf", "application/pdf"],
	["text/plain", "text/plain; charset=utf-8"],
]);
const hasControlChars = (value: string) => {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
};
const sanitizeBlobMime = (raw: unknown): string => {
	if (typeof raw !== "string" || hasControlChars(raw)) return "application/octet-stream";
	const base = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	return SAFE_BLOB_MIME_TYPES.get(base) ?? "application/octet-stream";
};

interface OwnerRoomOptions {
	readonly surface?: "web" | "desktop" | "mobile";
	readonly assets: BuildWebAppResult;
	readonly rebind?: boolean;
	readonly replacePort?: number;
	readonly ingress?: {
		zone: string;
		register: (origin: string, forward: (request: Request) => Promise<Response>) => () => void;
	};
	readonly threadId: string;
	readonly home: string;
}
export async function serveOwnerRoom(options: OwnerRoomOptions): Promise<{
	url: string;
	origins?: readonly string[];
	bridgePort?: number;
	issueLink?: () => string;
	close: () => void;
}> {
	const { threadId, assets, home } = options;
	const surface = options.surface ?? "web";
	if (!/^thr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(threadId)) throw new Error("Invalid thread ID");
	const discovery = async () =>
		decodeDiscovery(JSON.parse(await readFile(join(home, "daemon.json"), "utf8")));
	const first = await discovery();
	const sessionScope = Effect.runSync(Scope.make());
	const session = await Effect.runPromise(
		makeSspSession({
			hostId: first.hostId,
			candidates: Effect.succeed([{ carrier: "unix", address: home, hostId: first.hostId }]),
			dial: dialUnixSsp(() =>
				Effect.tryPromise({
					try: discovery,
					catch: () =>
						new TransportError({
							code: "dial_failed",
							message: "Daemon discovery is unavailable",
							retryable: true,
						}),
				}).pipe(
					Effect.flatMap((current) =>
						current.hostId === first.hostId
							? Effect.succeed({ path: current.ownerSock, token: current.ownerToken })
							: Effect.fail(
									new LinkRefusalError({
										reason: "fenced",
										message: "Room host identity changed",
										terminal: true,
									}),
								),
					),
				),
			),
		}).pipe(Scope.provide(sessionScope)),
	);
	const threadsWakeHub = Effect.runSync(PubSub.unbounded<void>());
	const closeSession = () =>
		void Effect.runPromise(
			Effect.all([PubSub.shutdown(threadsWakeHub), Scope.close(sessionScope, Exit.void)], {
				discard: true,
			}),
		);
	let closeMutationDb = () => {};
	const call = (
		method: string,
		params: Record<string, unknown> = {},
		requestId?: string,
	): Promise<Record<string, unknown>> =>
		Effect.runPromise(
			requestId === undefined
				? session.read<Record<string, unknown>>(method, params)
				: session.mutate<Record<string, unknown>>(method, params, requestId, { timeoutMs: 30_000 }),
		);
	try {
		const placement = async () => {
			const identity = decodeIdentity(await call("host.identity"));
			const { thread } = decodeThread(await call("thread.get", { threadId }));
			const key = canonicalJson([
				identity.principalId,
				thread.host_id,
				thread.placement_epoch,
				thread.account_id,
				thread.project_id,
				thread.placement_state,
			]);
			return { identity, thread, key };
		};
		const placed = await placement();
		const { identity, thread } = placed;
		if (
			identity.hostId !== first.hostId ||
			thread.thread_id !== threadId ||
			thread.placement_state !== "here"
		)
			throw new Error("Thread is outside this host");
		const { principalId } = identity;
		const hostId = thread.host_id;
		const accountId = thread.account_id ?? principalId;
		const projectId = thread.project_id;
		const scope = projectId ?? thread.account_id;
		const roomOp = (op: string, args: Record<string, unknown>, requestId?: string) =>
			call("project.op", { projectId: scope, op, args }, requestId);
		const bindArgs = { thread: threadId, host: hostId, epoch: thread.placement_epoch };
		const seat = scope
			? (await roomOp("room_bind", bindArgs).catch(() => undefined))?.result
			: undefined;
		if (!seat && ["chief", "project-manager"].includes(thread.role))
			throw new Error("Room seat is unavailable.");
		let seatHoldCache: { valid: boolean; expiresMs: number } | undefined;
		let seatCacheEpoch = 0;
		if (seat && scope) {
			Effect.runSync(
				Effect.forkIn(
					session.subscribe(`home:${scope}`).pipe(
						Stream.runForEach(() =>
							Effect.sync(() => {
								seatCacheEpoch++;
								seatHoldCache = undefined;
							}),
						),
						Effect.ignore,
					),
					sessionScope,
				),
			);
		}
		const seatHolds = async (bypassCache = false) => {
			if (!seat) return true;
			if (!bypassCache && seatHoldCache && Date.now() < seatHoldCache.expiresMs)
				return seatHoldCache.valid;
			const epochAtStart = seatCacheEpoch;
			try {
				const bound = await roomOp("room_bind", bindArgs);
				const valid =
					bound.status === "applied" && canonicalJson(bound.result) === canonicalJson(seat);
				if (seatCacheEpoch === epochAtStart) {
					seatHoldCache = valid ? { valid: true, expiresMs: Date.now() + 2_000 } : undefined;
				}
				return valid;
			} catch (error) {
				if (error instanceof TransportError && revokedSeat.has(error.code)) {
					seatHoldCache = undefined;
					return false;
				}
				throw error;
			}
		};
		const placedSubmission = async (requestId: string, digest?: string) => {
			const probe = async () => {
				const { result } = await roomOp("history_search", {
					threadId,
					roomRequest: requestId,
					limit: 1,
				}).catch(() => ({ result: { hits: [] } }));
				const hit = decodeReceipts(result).hits[0];
				return hit && (!digest || hit.objective?.payloadDigest === digest) ? hit : undefined;
			};
			const immediate = await probe();
			if (immediate) return immediate;
			const wakes = Stream.merge(
				session.subscribe(`thread:${threadId}`).pipe(Stream.map((): void => undefined)),
				Stream.tick("500 millis").pipe(Stream.drop(1)),
			);
			const hit = await Effect.runPromise(
				wakes.pipe(
					Stream.buffer({ capacity: 1, strategy: "dropping" }),
					Stream.mapEffect(() => Effect.promise(probe)),
					Stream.filter((item): item is NonNullable<typeof item> => item !== undefined),
					Stream.runHead,
					Effect.timeoutOption("4 seconds"),
					Effect.map((opt) => Option.getOrUndefined(Option.flatten(opt))),
				),
			);
			if (hit) return hit;
			throw new Error("Waiting for the owner submission receipt.");
		};

		const app = roomOrigin(
			home,
			[hostId, principalId, accountId, threadId, surface],
			options.replacePort,
		);
		const runDir = join(home, "run");
		try {
			if (lstatSync(runDir).isSymbolicLink()) throw new Error("Invalid room run directory");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		mkdirSync(runDir, { recursive: true, mode: 0o700 });
		if (lstatSync(runDir).isSymbolicLink()) throw new Error("Invalid room run directory");
		chmodSync(runDir, 0o700);
		const mutationDbPath = join(runDir, "room-mutations.sqlite");
		try {
			if (lstatSync(mutationDbPath).isSymbolicLink())
				throw new Error("Invalid room mutation ledger");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const mutationDb = new Database(mutationDbPath, { create: true });
		let mutationDbClosed = false;
		closeMutationDb = () => {
			if (mutationDbClosed) return;
			mutationDbClosed = true;
			try {
				mutationDb.close();
			} catch {}
		};
		chmodSync(mutationDbPath, 0o600);
		mutationDb.exec(
			"PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS room_mutations (room_key TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, result_json TEXT, error_code TEXT, error_message TEXT, created_ms INTEGER NOT NULL, PRIMARY KEY (room_key, request_id)) STRICT; CREATE INDEX IF NOT EXISTS room_mutations_created_idx ON room_mutations (room_key, created_ms);",
		);
		const roomKey = app.id;
		const MUTATION_TTL_MS = 24 * 60 * 60 * 1000;
		const MAX_ROOM_MUTATIONS = 4096;
		const selectMutationStmt = mutationDb.query<
			{
				digest: string;
				result_json: string | null;
				error_code: string | null;
				error_message: string | null;
				created_ms: number;
			},
			[string, string]
		>(
			"SELECT digest, result_json, error_code, error_message, created_ms FROM room_mutations WHERE room_key = ? AND request_id = ?",
		);
		const upsertMutationStmt = mutationDb.query(
			"INSERT OR REPLACE INTO room_mutations (room_key, request_id, digest, result_json, error_code, error_message, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);
		const pruneExpiredStmt = mutationDb.query(
			"DELETE FROM room_mutations WHERE room_key = ? AND created_ms < ?",
		);
		const pruneOverflowStmt = mutationDb.query(
			"DELETE FROM room_mutations WHERE room_key = ? AND request_id NOT IN (SELECT request_id FROM room_mutations WHERE room_key = ? ORDER BY created_ms DESC, rowid DESC LIMIT ?)",
		);
		const origin = `http://127.0.0.1:${app.port}`;
		const publicOrigin = options.ingress && hostedRoomOrigin(app.id, options.ingress.zone);
		const authContext = JSON.stringify([
			"room-header-v1",
			app.id,
			publicOrigin ?? app.port,
			seat ?? null,
			thread.placement_epoch,
		]);
		const authenticate = (extra: Readonly<Record<string, unknown>> = {}) =>
			json({
				...extra,
				session: app.ticket("session", sessionLifetime, authContext),
				renewal: app.ticket("renew", 7 * 86400000, authContext),
			});
		const who = { threadId, hostId, accountId, principalId, projectId };
		const roomInfo = { ...who, title: thread.title || threadId, executive: !!seat };
		const issued = new Map<string, number>();
		const issue = (nonce: string) => {
			for (const [key, until] of issued) if (until <= Date.now()) issued.delete(key);
			issued.set(nonce, Date.now() + linkLifetime);
		};
		const path = `/t/${threadId}`;
		const link = (nonce: string) => `${(publicOrigin ?? origin) + path}#room=${nonce}`;
		const routes = [path, ...(projectId ? [`/p/${projectId}`] : seat ? ["/chief", "/today"] : [])];
		const html = (await Bun.file(assets.indexHtmlPath).text())
			.replace('data-surface="web"', `data-surface="${surface}" data-hudson-room="true"`)
			.replace(/src="([^"]+\.js)"/u, (tag) =>
				surface === "web" ? tag : `src="/${surface}-room.js"`,
			);
		const shellWorker = await Bun.file(join(assets.outDir, "assets/owner-room-worker.js")).text();
		const shellConfig = {
			binding: app.id,
			revision: new Bun.CryptoHasher("sha256")
				.update(html)
				.update(app.id)
				.digest("hex")
				.slice(0, 20),
			routes,
			entry: path,
			assets: assets.outputFiles
				.filter(
					(file) =>
						file.endsWith(".css") ||
						(file.endsWith(".js") &&
							file !== "assets/owner-room-worker.js" &&
							!file.includes("sw.js")),
				)
				.map((file) => `/${file}`),
		};
		const files = new Set(assets.outputFiles.map((file) => `/${file}`));
		const shellHeaders = { ...headers, "Content-Type": "text/html; charset=utf-8" };
		const serve = (id: string) => serveOwnerRoom({ ...options, threadId: id });
		const hops = roomHops({ call, surface, accountId, thread, serve, json });
		const previews = roomPreviews({ call, json });
		const exportThread = roomExport({ call, hostId, accountId, json });
		const roomBlobs = new Set<string>();
		const trackRoomBlob = (hash: string) => {
			roomBlobs.add(hash);
			if (roomBlobs.size > 4096) {
				const firstHash = roomBlobs.values().next().value;
				if (firstHash !== undefined) roomBlobs.delete(firstHash);
			}
		};
		const pendingHaveUploads = new Map<
			string,
			{ size: number; nextOffset: number; hasher: Bun.CryptoHasher }
		>();
		const trackPendingHaveUpload = (
			hash: string,
			entry: { size: number; nextOffset: number; hasher: Bun.CryptoHasher },
		) => {
			pendingHaveUploads.delete(hash);
			pendingHaveUploads.set(hash, entry);
			if (pendingHaveUploads.size > 64) {
				const oldestHash = pendingHaveUploads.keys().next().value;
				if (oldestHash !== undefined) pendingHaveUploads.delete(oldestHash);
			}
		};
		const matchesStoredBlobSlice = async (
			hash: string,
			expectedSize: number,
			offset: number,
			chunk: Uint8Array,
		): Promise<boolean> => {
			const slice = await call("blob.get", {
				hash,
				offset,
				length: chunk.byteLength,
			}).catch(() => null);
			if (!slice || slice.size !== expectedSize || typeof slice.dataBase64Url !== "string") {
				return false;
			}
			const expected = Buffer.from(slice.dataBase64Url, "base64url");
			if (expected.byteLength !== chunk.byteLength) return false;
			return timingSafeEqual(expected, chunk);
		};
		const directoryFeed = roomThreads({ session, scope: sessionScope, hub: threadsWakeHub, call });
		const delta = createOwnerRoomDeltaHandler({ session, threadId, sessionScope, headers, json });
		const roomTerminals = new Set<string>();
		const activeTerminalStreams = new Map<
			string,
			Set<{ readonly closeRemote: () => void; readonly abort: () => void }>
		>();
		const closeTerminalStreams = (terminalId?: string) => {
			if (terminalId !== undefined) {
				const streams = activeTerminalStreams.get(terminalId);
				if (!streams) return;
				for (const stream of Array.from(streams)) stream.closeRemote();
				activeTerminalStreams.delete(terminalId);
				return;
			}
			for (const streams of activeTerminalStreams.values()) {
				for (const stream of Array.from(streams)) stream.abort();
			}
			activeTerminalStreams.clear();
		};
		const ownsTerminal = async (terminalId: string): Promise<boolean> => {
			if (roomTerminals.has(terminalId)) return true;
			const info = await call("terminal.info", { terminalId }).catch(() => null);
			if (info && typeof info.threadId === "string" && info.threadId === threadId) {
				roomTerminals.add(terminalId);
				return true;
			}
			return false;
		};

		const submit = async (req: Request) => {
			if (req.headers.get("content-type") !== "application/json") return json({}, 415);
			const input = await req.json().catch(() => null);
			if (!isSubmission(input) || input.thread !== threadId) return json({}, 400);
			const { requestId, content, whenBusy, decision } = input;
			const text = content[0].text;
			if (scope && decision) {
				if (!seat) return json({}, 403);
				const reply = { ...decision, text };
				return json(await call("room.answer", { thread: threadId, scope, seat, reply }, requestId));
			}
			const command = scope ? composerObjective(scope, hostId, text) : undefined;
			if (command && (!seat || command.objective.payloadDigest !== input.confirmedObjective))
				return json({ error: "Confirm the scoped objective." }, 403);
			const admitted = await call(
				"thread.submit",
				{
					thread: threadId,
					content,
					whenBusy: whenBusy === "steer" ? "steer" : "followUp",
					attachments: input.attachments ?? [],
					data: {
						...input.data,
						roomRequest: requestId,
						...(command
							? { objective: command.objective, historyAudience: command.audience }
							: scope
								? { historyAudience: [scope.startsWith("acct_") ? "chief" : "manager", "owner"] }
								: {}),
					},
				},
				requestId,
			);
			const operation = command?.objective.operation;
			const control = Schema.is(OwnerRoomControl)(operation);
			if (
				!command ||
				!operation ||
				!(control || ["fast_path_open", "effect_authorize", "effect_revoke"].includes(operation))
			) {
				const evidence = seat
					? await placedSubmission(requestId, command?.objective.payloadDigest).catch(
							() => undefined,
						)
					: undefined;
				return json({ ...admitted, ...(evidence ? { submission: evidence.submission } : {}) });
			}
			const hit = await placedSubmission(requestId, command.objective.payloadDigest);
			const applied = await roomOp(
				control && operation !== "lecture_consent" ? "room_control" : operation,
				{
					terms: command.terms,
					owner_submission_ref: hit.submission,
					...(control ? { operation, roomSeat: seat } : {}),
				},
				`${requestId}/objective`,
			).catch((error) => {
				if (error instanceof TransportError && !error.retryable)
					return { status: "refused", reason: error.code, result: null };
				throw error;
			});
			if (applied.status !== "applied")
				return json({ ...applied, control: operation, submission: hit.submission }, 409);
			const result = decodeRecord(applied.result);
			if (operation === "fast_path_open")
				await call(
					"thread.submit",
					{
						thread: result.thread,
						text: `Execute bounded direct run ${result.run}. ${text}`,
					},
					`${requestId}/run`,
				);
			return json({
				...admitted,
				submission: hit.submission,
				...result,
				control: operation,
				controlResult: result,
			});
		};

		const events = async (req: Request, url: URL, isPublic: boolean) => {
			const after = Number(url.searchParams.get("after") ?? 0);
			const known = url.searchParams.get("state") ?? "";
			const seenHome = url.searchParams.get("home") ?? "";
			const knownThreads = url.searchParams.get("threads") ?? "";
			if (!Number.isSafeInteger(after) || after < 0) return json({}, 400);
			const publicNonSeat = isPublic && !seat;
			const seenInbox = url.searchParams.get("inbox") ?? directoryFeed.mark();
			if (!publicNonSeat) directoryFeed.track();
			let checkedPublicThreads = false;
			const directory = async () => {
				if (publicNonSeat) {
					if (checkedPublicThreads || knownThreads.length > 0) return {};
					checkedPublicThreads = true;
					const current = await call("thread.get", { threadId });
					const summary = threadSummaryFromHostRow(current.thread, hostId);
					const threads = summary ? [summary] : [];
					const threadsDigest = digestThreads(threads);
					return threadsDigest === knownThreads ? {} : { threads, threadsDigest };
				}
				return directoryFeed.read(knownThreads);
			};
			const roomState = async () => {
				if (!seat) return {};
				const state = (await roomOp("room_state", { roomSeat: seat })).result;
				const stateDigest = sha256Hex(canonicalJson(state));
				return stateDigest === known ? {} : { state, stateDigest };
			};
			let home = seenHome;
			const needsInitialThreads = publicNonSeat
				? !knownThreads
				: directoryFeed.stale(knownThreads) || directoryFeed.mark() !== seenInbox;
			type EventWake = {
				readonly source: "thread" | "threads" | "home" | "initial";
				readonly after: number;
				readonly entries: readonly { readonly id: number }[];
			};
			const wakes = Stream.mergeAll(
				[
					followThreadEntries(session, { thread: threadId, after }).pipe(
						Stream.map((batch): EventWake => ({ ...batch, source: "thread" })),
					),
					publicNonSeat
						? Stream.empty
						: Stream.fromPubSub(threadsWakeHub).pipe(
								Stream.map((): EventWake => ({ after, entries: [], source: "threads" })),
							),
					!known || needsInitialThreads
						? Stream.succeed<EventWake>({ after, entries: [], source: "initial" })
						: Stream.empty,
					scope
						? session.subscribe(`home:${scope}`).pipe(
								Stream.filter((frame) => {
									const nextHome = sha256Hex(canonicalJson(frame.cursor)).slice(0, 32);
									if (nextHome === home) return false;
									home = nextHome;
									return true;
								}),
								Stream.map((): EventWake => ({ after, entries: [], source: "home" })),
							)
						: Stream.empty,
				] as Stream.Stream<EventWake, TransportError>[],
				{ concurrency: "unbounded" },
			);
			const outcome = await Effect.runPromise(
				wakes.pipe(
					Stream.mapEffect((batch) =>
						Effect.promise(async () => {
							if (batch.source !== "initial" && !(await seatHolds(batch.source === "home"))) {
								return { revoked: true as const };
							}
							const shouldReadState = !known || batch.source === "home" || home !== seenHome;
							return {
								after: Math.max(after, batch.after),
								rows: batch.entries,
								...(shouldReadState ? await roomState() : {}),
								...(home !== seenHome ? { home } : {}),
								...(await directory()),
								...(publicNonSeat || directoryFeed.mark() === seenInbox
									? {}
									: { inbox: directoryFeed.mark() }),
							};
						}),
					),
					Stream.filter(
						(reply) =>
							"revoked" in reply ||
							reply.rows.length > 0 ||
							"state" in reply ||
							"home" in reply ||
							"threads" in reply ||
							"inbox" in reply,
					),
					Stream.runHead,
					Effect.timeoutOption("20 seconds"),
					Effect.map((head) => Option.flatten(head)),
				),
				{ signal: req.signal },
			);
			const reply = Option.getOrElse(outcome, () => ({ after, rows: [] }));
			return "revoked" in reply ? json({ error: "Room access revoked." }, 403) : json(reply);
		};

		// invariant(G-1): host thread.fork mints a fresh thread id per call, so a replayed outbox requestId must settle against the first call instead of reaching the host twice.
		const inFlight = new Map<
			string,
			{ readonly digest: string; readonly settled: Promise<{ readonly result: unknown }> }
		>();
		const terminalDecoders = new Map<string, TextDecoder>();
		const getTerminalDecoder = (terminalId: string) => {
			const existing = terminalDecoders.get(terminalId);
			if (existing) {
				terminalDecoders.delete(terminalId);
				terminalDecoders.set(terminalId, existing);
				return existing;
			}
			if (terminalDecoders.size >= 64) {
				const oldest = terminalDecoders.keys().next().value;
				if (oldest !== undefined) terminalDecoders.delete(oldest);
			}
			const created = new TextDecoder("utf-8", { fatal: false });
			terminalDecoders.set(terminalId, created);
			return created;
		};
		const applyTerminalTracking = (
			method: string,
			paramsObj: Record<string, unknown> | null,
			outcome: { readonly result: unknown },
		) => {
			if (
				method === "terminal.open" &&
				outcome.result &&
				typeof (outcome.result as { terminalId?: unknown }).terminalId === "string"
			) {
				roomTerminals.add((outcome.result as { terminalId: string }).terminalId);
			}
			if (method === "terminal.close" && typeof paramsObj?.terminalId === "string") {
				roomTerminals.delete(paramsObj.terminalId);
				terminalDecoders.delete(paramsObj.terminalId);
				closeTerminalStreams(paramsObj.terminalId);
			}
		};
		const mutate = async (req: Request) => {
			if (req.headers.get("x-hudson-room-public") === "1")
				return json({ error: "This action is only available on the host computer." }, 403);
			const input = await req.json().catch(() => null);
			if (!isMutation(input) || sspMethodTable[input.method as SspMethodName]?.mutation !== true)
				return json({ error: "This room cannot send that action." }, 400);
			const paramsObj =
				input.params && typeof input.params === "object"
					? (input.params as Record<string, unknown>)
					: null;
			if (input.method === "terminal.open" && paramsObj?.threadId !== threadId) {
				return json({ error: "Terminal is not available in this room." }, 403);
			}
			if (
				input.method === "terminal.write" ||
				input.method === "terminal.resize" ||
				input.method === "terminal.close"
			) {
				const tid = paramsObj?.terminalId;
				if (typeof tid !== "string" || !(await ownsTerminal(tid))) {
					return json({ error: "Terminal is not available in this room." }, 403);
				}
			}
			let digest: string;
			try {
				digest = sha256Hex(canonicalJson([input.method, input.params == null ? {} : input.params]));
			} catch {
				return json({ error: "This room cannot send that action." }, 400);
			}
			const prior = inFlight.get(input.requestId);
			if (prior && prior.digest !== digest) {
				return json(
					{
						code: "idempotency_conflict",
						error: "This request already carried a different action.",
					},
					409,
				);
			}
			if (!prior && !mutationDbClosed) {
				pruneExpiredStmt.run(roomKey, Date.now() - MUTATION_TTL_MS);
				const persisted = selectMutationStmt.get(roomKey, input.requestId);
				if (persisted) {
					if (persisted.digest !== digest) {
						return json(
							{
								code: "idempotency_conflict",
								error: "This request already carried a different action.",
							},
							409,
						);
					}
					if (persisted.error_code !== null) {
						return json(
							{
								code: persisted.error_code,
								error: persisted.error_message ?? "The host refused this action.",
							},
							409,
						);
					}
					const outcome = {
						result:
							persisted.result_json !== null
								? (JSON.parse(persisted.result_json) as unknown)
								: null,
					};
					applyTerminalTracking(input.method, paramsObj, outcome);
					return json(outcome);
				}
			}
			const settled =
				prior?.settled ??
				call(input.method, (input.params ?? {}) as Record<string, unknown>, input.requestId).then(
					(result) => {
						const outcome = { result };
						if (!mutationDbClosed) {
							const now = Date.now();
							const resultJson = JSON.stringify(result ?? null);
							mutationDb.transaction(() => {
								upsertMutationStmt.run(
									roomKey,
									input.requestId,
									digest,
									resultJson,
									null,
									null,
									now,
								);
								pruneExpiredStmt.run(roomKey, now - MUTATION_TTL_MS);
								pruneOverflowStmt.run(roomKey, roomKey, MAX_ROOM_MUTATIONS);
							})();
						}
						inFlight.delete(input.requestId);
						return outcome;
					},
					(error: unknown) => {
						inFlight.delete(input.requestId);
						if (isFinalRefusal(error) && !mutationDbClosed) {
							const now = Date.now();
							mutationDb.transaction(() => {
								upsertMutationStmt.run(
									roomKey,
									input.requestId,
									digest,
									null,
									error.code,
									error.message,
									now,
								);
								pruneExpiredStmt.run(roomKey, now - MUTATION_TTL_MS);
								pruneOverflowStmt.run(roomKey, roomKey, MAX_ROOM_MUTATIONS);
							})();
						}
						throw error;
					},
				);
			if (!prior) {
				inFlight.set(input.requestId, { digest, settled });
			}
			try {
				const outcome = await settled;
				applyTerminalTracking(input.method, paramsObj, outcome);
				return json(outcome);
			} catch (error) {
				if (!(error instanceof TransportError)) throw error;
				return json({ code: error.code, error: error.message }, error.retryable ? 503 : 409);
			}
		};

		const query = async (req: Request) => {
			const input = await req.json().catch(() => null);
			if (!isQuery(input) || sspMethodTable[input.method as SspMethodName]?.mutation !== false)
				return json({ error: "This room cannot read that." }, 400);
			const ownThread =
				input.method === "thread.entries" &&
				(input.params as { thread?: unknown } | null)?.thread === threadId;
			if (!ownThread && req.headers.get("x-hudson-room-public") === "1")
				return json({ error: "This read is only available on the host computer." }, 403);
			const queryParams = input.params as Record<string, unknown>;
			if (input.method === "workspace.read" && queryParams.threadId !== threadId) {
				return json({ error: "Workspace reads are restricted to this room thread." }, 403);
			}
			if (
				input.method === "terminal.info" &&
				(typeof queryParams.terminalId !== "string" ||
					!(await ownsTerminal(queryParams.terminalId)))
			) {
				return json({ error: "Terminal is not available in this room." }, 403);
			}
			if (input.method === "blob.get") {
				const requestedThread = queryParams.threadId;
				const requestedHash = queryParams.hash;
				const allowedByThread = requestedThread === threadId;
				const allowedByRoomBlob =
					requestedThread === undefined &&
					typeof requestedHash === "string" &&
					roomBlobs.has(requestedHash);
				if (!allowedByThread && !allowedByRoomBlob) {
					return json({ error: "Blob reads are restricted to this room thread." }, 403);
				}
			}
			try {
				const result = await call(input.method, queryParams);
				if (input.method === "workspace.read" && queryParams.threadId === threadId) {
					const blobHash = (result as { blob?: { hash?: unknown } } | null)?.blob?.hash;
					if (typeof blobHash === "string" && /^[0-9a-f]{64}$/u.test(blobHash)) {
						trackRoomBlob(blobHash);
					}
				}
				return json({ result });
			} catch (error) {
				if (!(error instanceof TransportError)) throw error;
				return json({ code: error.code, error: error.message }, error.retryable ? 503 : 409);
			}
		};

		const projectFeed = async (url: URL) => {
			const after = Number(url.searchParams.get("after") ?? -1);
			if (!scope) return json({}, 404);
			if (!Number.isSafeInteger(after)) return json({}, 400);
			const feed = await readProjectBriefings(
				scope,
				async (observed, cursor) =>
					decodeRecord(
						(
							await roomOp("room_briefings", {
								...(seat ? { roomSeat: seat } : {}),
								...(cursor ? { cursor: JSON.parse(cursor) } : { after: observed }),
							})
						).result,
					),
				after,
			);
			return feed ? json(feed) : new Response(null, { status: 204, headers });
		};

		const memory = async (req: Request, url: URL) => {
			if (req.method === "GET") {
				const offset = Number(url.searchParams.get("offset") ?? 0);
				if (!Number.isSafeInteger(offset) || offset < 0) return json({}, 400);
				const rawLimit = url.searchParams.get("limit");
				const parsedLimit = rawLimit === null ? 50 : Number(rawLimit);
				if (rawLimit !== null && !Number.isFinite(parsedLimit)) return json({}, 400);
				const limit = Math.max(1, Math.min(100, Math.trunc(parsedLimit)));
				const hits: unknown[] = [];
				const unresolvedMap = new Map<string, { readonly relPath: string }>();
				let cursor = offset;
				let responseBytes = 0;
				let hasMore = false;
				let knownExhausted = false;
				while (hits.length < limit) {
					const remaining = limit - hits.length;
					const batchLimit = Math.min(12, remaining + 1);
					// invariant(SYS-23): the room re-reads this list on every Home change, so it browses without recording a memory use or an open room would keep every listed entry from ageing
					const page = await roomOp("memory_read", {
						offset: cursor,
						limit: batchLimit,
						browse: true,
					});
					if (page.status !== "applied") return json({}, 409);
					const result = page.result as {
						readonly hits?: readonly unknown[];
						readonly unresolvedMirrors?: readonly { readonly relPath: string }[];
					};
					const batchHits = Array.isArray(result.hits) ? result.hits : [];
					if (Array.isArray(result.unresolvedMirrors)) {
						for (const mirror of result.unresolvedMirrors) {
							if (mirror && typeof mirror.relPath === "string") {
								unresolvedMap.set(mirror.relPath, { relPath: mirror.relPath });
							}
						}
					}
					if (batchHits.length === 0) {
						hasMore = false;
						knownExhausted = true;
						break;
					}
					if (batchHits.length > remaining) {
						hits.push(...batchHits.slice(0, remaining));
						hasMore = true;
						break;
					}
					hits.push(...batchHits);
					cursor += batchHits.length;
					responseBytes += Buffer.byteLength(canonicalJson(batchHits));
					if (responseBytes >= 256 * 1024) {
						break;
					}
				}
				if (!hasMore && !knownExhausted) {
					const probe = await roomOp("memory_read", {
						offset: cursor,
						limit: 1,
						browse: true,
					});
					if (probe.status !== "applied") return json({}, 409);
					const probeHits = (probe.result as { readonly hits?: readonly unknown[] }).hits;
					hasMore = Array.isArray(probeHits) && probeHits.length > 0;
				}
				return json({
					hits,
					unresolvedMirrors: Array.from(unresolvedMap.values()),
					hasMore,
				});
			}
			const input = await req.json();
			if (!isMemoryCommand(input)) return json({}, 400);
			const { action, entryId, expectedRevision, text, requestId } = input;
			const edit = action === "edit";
			if (edit && !text) return json({}, 400);
			const terms = { scope, entryId, expectedRevision, ...(edit ? { action, text } : {}) };
			const objective = {
				operation: edit ? "memory_correct" : "memory_forget",
				target: entryId,
				payloadDigest: sha256Hex(canonicalJson(terms)),
			};
			await call(
				"thread.submit",
				{
					thread: threadId,
					text: edit ? text : `Forget memory ${entryId}`,
					data: { objective, roomRequest: requestId, historyAudience: ["owner"] },
				},
				requestId,
			);
			const hit = await placedSubmission(requestId, objective.payloadDigest);
			const applied = await roomOp(
				"memory_write",
				{
					action,
					entryId,
					expectedRevision,
					...(edit ? { text } : {}),
					source_spans: edit ? [hit.span] : [],
					owner_submission_ref: hit.submission,
				},
				`${requestId}/write`,
			);
			return json(applied, applied.status === "applied" ? 200 : 409);
		};

		const inspect = async (req: Request) => {
			const input = await req.json();
			const view = inspectViews.get(input.kind);
			if (view)
				return json(
					(await roomOp(view, { roomSeat: seat, id: input.id, offset: input.offset ?? 0 })).result,
				);
			const args = { roomSeat: seat, thread: input.thread };
			if (input.kind === "log")
				return json(
					(
						await roomOp("room_log", {
							...args,
							offset: input.offset ?? 0,
							charOffset: input.charOffset ?? 0,
						})
					).result,
				);
			if (input.kind !== "history") return json({}, 400);
			const access = async () =>
				canonicalJson(decodeLogAccess((await roomOp("room_log_access", args)).result));
			const before = await access();
			const text = roomHistoryText(
				(await roomOp("history_search", { threadId: input.thread, limit: 12, query: "" })).result,
			);
			if ((await access()) !== before) return json({}, 409);
			return json({ title: "History, newest first", text, next: null });
		};

		const { setup } = roomProjects({
			call,
			roomOp,
			seat,
			projectId,
			accountId,
			json,
			open: async (scope, thread, path) => String((await hops.open(scope, thread, path)).url),
		});

		const toolSecret = roomSecrets({ call, json });
		const readBlob = async (url: URL) => {
			const hash = url.searchParams.get("hash") ?? "";
			if (!/^[0-9a-f]{64}$/u.test(hash)) return json({}, 400);
			const fromThread = await call("blob.get", { threadId, hash }).catch(() => null);
			const fetched =
				fromThread ??
				(roomBlobs.has(hash) ? await call("blob.get", { hash }).catch(() => null) : null);
			if (!fetched || typeof fetched.dataBase64Url !== "string") return json({}, 404);
			const bytes = Buffer.from(fetched.dataBase64Url, "base64url");
			const mediaType = sanitizeBlobMime(fetched.mediaType);
			return new Response(bytes, {
				status: 200,
				headers: {
					...headers,
					"Content-Type": mediaType,
					"Content-Disposition": `attachment; filename="blob-${hash.slice(0, 12)}"`,
					"Content-Security-Policy": "sandbox; default-src 'none'",
				},
			});
		};

		const readWorkspaceFile = (req: Request, url: URL) => {
			if (req.headers.get("x-hudson-room-public") === "1") {
				return json({ error: "Workspace files are only available on the host computer." }, 403);
			}
			const rawPath = url.searchParams.get("path") ?? "";
			const reqPath = rawPath.trim();
			if (!reqPath || reqPath.length > 512 || rawPath.includes("\0")) return json({}, 400);
			const baseDir = thread.directory_path;
			if (!baseDir) return json({ error: "Thread workspace is unavailable." }, 404);
			const workspaceDir = join(baseDir, "workspace");
			const workspaceStat = lstatSync(workspaceDir, { throwIfNoEntry: false });
			if (workspaceStat?.isSymbolicLink()) {
				return json({ error: "Path is outside the thread workspace." }, 403);
			}
			if (!workspaceStat?.isDirectory()) {
				return json({ error: "Thread workspace is unavailable." }, 404);
			}
			let realRoot: string;
			try {
				realRoot = realpathSync(workspaceDir);
			} catch {
				return json({ error: "Thread workspace is unavailable." }, 404);
			}
			const candidate = isAbsolute(reqPath) ? resolve(reqPath) : resolve(realRoot, reqPath);
			const lexRel = relative(realRoot, candidate);
			if (lexRel === "" || lexRel === ".." || lexRel.startsWith(`..${sep}`) || isAbsolute(lexRel)) {
				return json({ error: "Path is outside the thread workspace." }, 403);
			}
			let cursor = realRoot;
			for (const segment of lexRel.split(sep)) {
				if (!segment) continue;
				cursor = join(cursor, segment);
				const segStat = lstatSync(cursor, { throwIfNoEntry: false });
				if (segStat?.isSymbolicLink()) {
					return json({ error: "Path is outside the thread workspace." }, 403);
				}
				if (!segStat) {
					return json({ error: "File not found." }, 404);
				}
			}
			let realTarget: string;
			try {
				realTarget = realpathSync(candidate);
			} catch {
				return json({ error: "File not found." }, 404);
			}
			const realRel = relative(realRoot, realTarget);
			if (
				realRel === "" ||
				realRel === ".." ||
				realRel.startsWith(`..${sep}`) ||
				isAbsolute(realRel)
			) {
				return json({ error: "Path is outside the thread workspace." }, 403);
			}
			let fd: number | undefined;
			try {
				const flags =
					constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
				fd = openSync(realTarget, flags);
				const st = fstatSync(fd);
				if (!st.isFile() || st.size > 10 * 1024 * 1024) {
					return json({ error: "File cannot be opened." }, 400);
				}
				const bytes = readFileSync(fd);
				const lower = realTarget.toLowerCase();
				if (lower.endsWith(".pdf")) {
					return json({
						path: realRel,
						mime: "application/pdf",
						size: bytes.byteLength,
						base64: bytes.toString("base64"),
					});
				}
				return json({
					path: realRel,
					mime: "text/plain; charset=utf-8",
					size: bytes.byteLength,
					text: bytes.toString("utf8"),
				});
			} catch (error) {
				const code =
					error && typeof error === "object" && "code" in error
						? (error as { code?: unknown }).code
						: undefined;
				if (code === "ELOOP") {
					return json({ error: "Path is outside the thread workspace." }, 403);
				}
				return json({ error: "File not found." }, 404);
			} finally {
				if (fd !== undefined) {
					try {
						closeSync(fd);
					} catch {}
				}
			}
		};

		const isQueueNotFound = (error: unknown): error is TransportError =>
			error instanceof TransportError &&
			(error.code === "not_found" || error.code === "unknown" || error.code === "unknown_thread");
		const queueRoute = async (req: Request) => {
			if (req.method === "GET") {
				const listed = await call("thread.queue.list", { threadId }).catch(() => ({ items: [] }));
				return json(listed);
			}
			const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
			const action = typeof body?.action === "string" ? body.action : "";
			const targetId = typeof body?.requestId === "string" ? body.requestId : "";
			if (!targetId || !["cancel", "withdraw", "edit", "send_now"].includes(action))
				return json({}, 400);
			if (action === "cancel" || action === "withdraw") {
				try {
					const withdrawn = await call(
						"thread.withdraw",
						{ thread: threadId, submission: targetId },
						crypto.randomUUID(),
					);
					return json(withdrawn);
				} catch (error) {
					if (!isQueueNotFound(error)) {
						if (!(error instanceof TransportError)) throw error;
						return json({ code: error.code, error: error.message }, error.retryable ? 503 : 409);
					}
					try {
						const cancelled = await call(
							"thread.queue.cancel",
							{ threadId, targetRequestId: targetId },
							crypto.randomUUID(),
						);
						return json(cancelled);
					} catch (cancelError) {
						if (isQueueNotFound(cancelError)) return json({ status: "not_found" });
						if (!(cancelError instanceof TransportError)) throw cancelError;
						return json(
							{ code: cancelError.code, error: cancelError.message },
							cancelError.retryable ? 503 : 409,
						);
					}
				}
			}
			const reqId = crypto.randomUUID();
			const text = typeof body?.text === "string" ? body.text : undefined;
			const whenBusy = action === "send_now" || body?.whenBusy === "steer" ? "steer" : "followUp";
			try {
				const edited = await call(
					"thread.queue.edit",
					{
						threadId,
						submission: targetId,
						...(text !== undefined ? { text } : {}),
						whenBusy,
						newRequestId: crypto.randomUUID(),
					},
					reqId,
				);
				return json(edited, (edited as { ok?: unknown }).ok === false ? 409 : 200);
			} catch (error) {
				if (!(error instanceof TransportError)) throw error;
				return json(
					{ ok: false, status: error.code, error: error.message },
					error.retryable ? 503 : 409,
				);
			}
		};

		const terminalStream = async (req: Request, url: URL, isPublic: boolean) => {
			if (isPublic) {
				return json({ error: "Terminals are only available on the host computer." }, 403);
			}
			const terminalId = url.searchParams.get("id") ?? "";
			const afterSeq = Number(url.searchParams.get("after") ?? 0);
			if (!/^term_[a-f0-9]+$/u.test(terminalId) || !Number.isSafeInteger(afterSeq) || afterSeq < 0)
				return json({}, 400);
			if (!(await ownsTerminal(terminalId))) {
				return json({ error: "Terminal is not available in this room." }, 403);
			}
			const applyTerminalFrame = (
				frame: {
					readonly kind: "snap" | "update";
					readonly reset: boolean;
					readonly seq: number;
					readonly body: unknown;
				},
				chunks: string[],
				chunksBase64: string[],
				currentSeq: number,
			): number => {
				const nextSeq = Math.max(currentSeq, frame.seq);
				if (frame.kind === "snap") {
					if (frame.reset) terminalDecoders.delete(terminalId);
					return nextSeq;
				}
				const raw = frame.body;
				if (raw instanceof Uint8Array) {
					chunksBase64.push(Buffer.from(raw).toString("base64"));
					const decoded = getTerminalDecoder(terminalId).decode(raw, { stream: true });
					if (decoded.length > 0) chunks.push(decoded);
				} else if (typeof raw === "string") {
					chunksBase64.push(Buffer.from(raw, "utf8").toString("base64"));
					if (raw.length > 0) chunks.push(raw);
				}
				return nextSeq;
			};
			const wantsSse = (req.headers.get("accept") ?? "")
				.split(",")
				.some((part) => part.trim().split(";")[0]?.trim().toLowerCase() === "text/event-stream");
			if (wantsSse) {
				const textEncoder = new TextEncoder();
				let cleanup = () => {};
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						let lastSeq = afterSeq;
						let flushedSeq = afterSeq;
						let pendingChunks: string[] = [];
						let pendingBase64: string[] = [];
						let closed = false;
						let streamFiber: Fiber.Fiber<unknown, unknown> | undefined;
						let flushTimer: ReturnType<typeof setTimeout> | undefined;
						let keepaliveTimer: ReturnType<typeof setTimeout> | undefined;
						let streamHandle: { readonly closeRemote: () => void; readonly abort: () => void };

						const enqueueText = (text: string) => {
							if (closed) return;
							try {
								controller.enqueue(textEncoder.encode(text));
							} catch {
								cleanup();
							}
						};
						const closeController = () => {
							try {
								controller.close();
							} catch {}
						};
						let checkInFlight = false;
						const checkTerminalAlive = async () => {
							if (closed || checkInFlight) return;
							checkInFlight = true;
							try {
								const res = await call("terminal.info", { terminalId }).then(
									(info) => ({ ok: true as const, info }),
									(error) => ({ ok: false as const, error }),
								);
								if (closed) return;
								if (res.ok) {
									if (!res.info || res.info.threadId !== threadId) {
										roomTerminals.delete(terminalId);
										streamHandle.closeRemote();
									}
									return;
								}
								if (!(res.error instanceof TransportError && res.error.retryable)) {
									roomTerminals.delete(terminalId);
									streamHandle.closeRemote();
								}
							} finally {
								checkInFlight = false;
							}
						};
						const resetKeepalive = () => {
							if (keepaliveTimer !== undefined) clearTimeout(keepaliveTimer);
							if (closed) return;
							keepaliveTimer = setTimeout(() => {
								void (async () => {
									if (closed) return;
									await checkTerminalAlive();
									if (closed) return;
									enqueueText(": keepalive\n\n");
									resetKeepalive();
								})();
							}, 15_000);
						};
						const flushBatch = () => {
							if (flushTimer !== undefined) {
								clearTimeout(flushTimer);
								flushTimer = undefined;
							}
							if (closed) return;
							if (pendingBase64.length === 0 && lastSeq === flushedSeq) return;
							const payload = JSON.stringify({
								seq: lastSeq,
								chunks: pendingChunks,
								chunksBase64: pendingBase64,
							});
							pendingChunks = [];
							pendingBase64 = [];
							flushedSeq = lastSeq;
							enqueueText(`event: chunk\ndata: ${payload}\n\n`);
							resetKeepalive();
						};
						const scheduleFlush = () => {
							if (pendingBase64.length >= 64) {
								flushBatch();
							} else if (flushTimer === undefined) {
								flushTimer = setTimeout(flushBatch, 12);
							}
						};
						const onReqAbort = () => cleanup();
						cleanup = () => {
							if (closed) return;
							closed = true;
							if (flushTimer !== undefined) {
								clearTimeout(flushTimer);
								flushTimer = undefined;
							}
							if (keepaliveTimer !== undefined) {
								clearTimeout(keepaliveTimer);
								keepaliveTimer = undefined;
							}
							req.signal.removeEventListener("abort", onReqAbort);
							const streams = activeTerminalStreams.get(terminalId);
							if (streams) {
								streams.delete(streamHandle);
								if (streams.size === 0) activeTerminalStreams.delete(terminalId);
							}
							if (streamFiber !== undefined) {
								const fiber = streamFiber;
								streamFiber = undefined;
								Effect.runFork(Fiber.interrupt(fiber));
							}
						};
						streamHandle = {
							closeRemote: () => {
								if (closed) return;
								flushBatch();
								enqueueText("event: closed\ndata: {}\n\n");
								closeController();
								cleanup();
							},
							abort: () => {
								closeController();
								cleanup();
							},
						};
						let set = activeTerminalStreams.get(terminalId);
						if (!set) {
							set = new Set();
							activeTerminalStreams.set(terminalId, set);
						}
						set.add(streamHandle);
						req.signal.addEventListener("abort", onReqAbort, { once: true });
						if (req.signal.aborted) {
							closeController();
							cleanup();
							return;
						}
						resetKeepalive();
						streamFiber = Effect.runFork(
							session.subscribe(`terminal:${terminalId}`, { from: { seq: afterSeq } }).pipe(
								Stream.runForEach((frame) =>
									Effect.sync(() => {
										if (closed) return;
										const seq = Number((frame.cursor as { seq?: unknown }).seq ?? lastSeq);
										if (frame.kind === "snap") {
											if (frame.reset && seq > afterSeq) {
												lastSeq = applyTerminalFrame(
													{
														kind: frame.kind,
														reset: frame.reset,
														seq,
														body: frame.body,
													},
													pendingChunks,
													pendingBase64,
													lastSeq,
												);
												scheduleFlush();
											}
											void checkTerminalAlive();
											return;
										}
										if (seq <= afterSeq) return;
										lastSeq = applyTerminalFrame(
											{
												kind: frame.kind,
												reset: frame.reset,
												seq,
												body: frame.body,
											},
											pendingChunks,
											pendingBase64,
											lastSeq,
										);
										scheduleFlush();
									}),
								),
								Effect.ensuring(
									Effect.sync(() => {
										if (!closed) void checkTerminalAlive();
									}),
								),
								Effect.ignore,
							),
						);
					},
					cancel() {
						cleanup();
					},
				});
				return new Response(stream, {
					status: 200,
					headers: {
						...headers,
						"Content-Type": "text/event-stream; charset=utf-8",
						Connection: "keep-alive",
					},
				});
			}
			const chunks: string[] = [];
			const chunksBase64: string[] = [];
			let lastSeq = afterSeq;
			const timedOut = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const queue = yield* Queue.unbounded<{
							readonly kind: "snap" | "update";
							readonly reset: boolean;
							readonly seq: number;
							readonly body: unknown;
						}>();
						yield* session.subscribe(`terminal:${terminalId}`, { from: { seq: afterSeq } }).pipe(
							Stream.filter((frame) => {
								const seq = Number((frame.cursor as { seq?: unknown }).seq ?? 0);
								return frame.kind === "update"
									? seq > afterSeq
									: frame.kind === "snap" && frame.reset && seq > afterSeq;
							}),
							Stream.runForEach((frame) =>
								Queue.offer(queue, {
									kind: frame.kind,
									reset: frame.reset,
									seq: Number((frame.cursor as { seq?: unknown }).seq ?? 0),
									body: frame.body,
								}),
							),
							Effect.forkScoped,
						);
						const first = yield* Queue.take(queue).pipe(Effect.timeoutOption("5 seconds"));
						if (Option.isNone(first)) return true;
						lastSeq = applyTerminalFrame(first.value, chunks, chunksBase64, lastSeq);
						let count = 1;
						const deadline = Date.now() + 24;
						while (count < 64) {
							const remaining = deadline - Date.now();
							if (remaining <= 0) break;
							const next = yield* Queue.take(queue).pipe(
								Effect.timeoutOption(`${remaining} millis`),
							);
							if (Option.isNone(next)) break;
							lastSeq = applyTerminalFrame(next.value, chunks, chunksBase64, lastSeq);
							count++;
						}
						return false;
					}),
				),
				{ signal: req.signal },
			).catch(() => true);
			return json({ seq: lastSeq, chunks, chunksBase64, timedOut });
		};

		const blob = async (req: Request, url: URL) => {
			const hash = url.searchParams.get("hash") ?? "";
			const size = Number(url.searchParams.get("size"));
			const offset = Number(url.searchParams.get("offset"));
			const rawMime = url.searchParams.get("mime");
			if (rawMime !== null && (rawMime.length > 255 || hasControlChars(rawMime))) {
				return json({ error: "Invalid media type." }, 400);
			}
			const mime = rawMime && rawMime.length > 0 ? rawMime : "application/octet-stream";
			if (!/^[0-9a-f]{64}$/u.test(hash) || !Number.isSafeInteger(size) || size <= 0) {
				return json({}, 400);
			}
			if (size > MAX_BLOB_UPLOAD_BYTES) {
				return json({ error: "Blob upload exceeds maximum size." }, 413);
			}
			const chunk = new Uint8Array(await req.arrayBuffer());
			if (
				!Number.isSafeInteger(offset) ||
				offset < 0 ||
				chunk.byteLength === 0 ||
				chunk.byteLength > 49152 ||
				offset + chunk.byteLength > size
			)
				return json({}, 400);
			if (offset === 0 && chunk.byteLength === size && sha256Hex(chunk) !== hash) {
				pendingHaveUploads.delete(hash);
				return json({ error: "Uploaded bytes do not match declared hash." }, 400);
			}
			const mutate = (method: string, params: Record<string, unknown>) =>
				call(method, params, crypto.randomUUID());
			try {
				if (offset === 0) {
					pendingHaveUploads.delete(hash);
					const begun = await mutate("blob.put.begin", { hash, size, mime });
					if (begun.have === true) {
						if (
							roomBlobs.has(hash) ||
							(chunk.byteLength === size && sha256Hex(chunk) === hash) ||
							(await call("blob.get", { threadId, hash, offset: 0, length: 0 }).catch(
								() => null,
							)) !== null
						) {
							if (size > chunk.byteLength) {
								const matched = await matchesStoredBlobSlice(hash, size, 0, chunk);
								if (!matched) {
									return json({ error: "Uploaded bytes do not match declared hash." }, 400);
								}
							}
							trackRoomBlob(hash);
							return json(begun.stored ?? { sha256: hash, stored: true });
						}
						const matched = await matchesStoredBlobSlice(hash, size, 0, chunk);
						if (!matched) {
							return json({ error: "Uploaded bytes do not match declared hash." }, 400);
						}
						const hasher = new Bun.CryptoHasher("sha256");
						hasher.update(chunk);
						trackPendingHaveUpload(hash, {
							size,
							nextOffset: chunk.byteLength,
							hasher,
						});
						return json({ sha256: hash, stored: false, offset: chunk.byteLength });
					}
				} else {
					const pending = pendingHaveUploads.get(hash);
					if (pending) {
						if (size !== pending.size || offset + chunk.byteLength > pending.size) {
							pendingHaveUploads.delete(hash);
							return json({ error: "Uploaded bytes do not match declared size." }, 400);
						}
						if (offset !== pending.nextOffset) {
							return json(
								{
									error: `Upload resumes at offset ${pending.nextOffset}.`,
									offset: pending.nextOffset,
								},
								409,
							);
						}
						const matched = await matchesStoredBlobSlice(hash, pending.size, offset, chunk);
						if (!matched) {
							pendingHaveUploads.delete(hash);
							return json({ error: "Uploaded bytes do not match declared hash." }, 400);
						}
						pending.hasher.update(chunk);
						pending.nextOffset += chunk.byteLength;
						if (pending.nextOffset === pending.size) {
							const digest = pending.hasher.digest("hex");
							pendingHaveUploads.delete(hash);
							if (digest !== hash) {
								return json({ error: "Uploaded bytes do not match declared hash." }, 400);
							}
							trackRoomBlob(hash);
							return json({ sha256: hash, stored: true });
						}
						return json({ sha256: hash, stored: false, offset: pending.nextOffset });
					}
				}
				const part = await mutate("blob.put.part", {
					hash,
					offset,
					dataBase64Url: Buffer.from(chunk).toString("base64url"),
				});
				if (offset + chunk.byteLength < size) return json(part);
				const stored = await mutate("blob.put.end", { hash });
				trackRoomBlob(hash);
				return json(stored);
			} catch {
				return json({ error: "The host could not store this file." }, 502);
			}
		};

		const watches = async () => {
			const view = async (name: string) =>
				(await call("project.read", { projectId: scope, view: name, limit: 64 })).rows;
			const { occurrences } = decodeLedger((await roomOp("signal_ledger", {})).result);
			const status = decodeStatus((await roomOp("investigator_status", {})).result);
			const sources = [
				...new Set(occurrences.flatMap((o) => (typeof o.source === "string" ? [o.source] : []))),
			].slice(0, 16);
			const guests =
				sources.length > 0
					? decodeGuests((await roomOp("guest_tracker", { sources })).result).guests
					: [];
			return json({
				watches: await view("ops"),
				missions: await view("missions"),
				ledger: occurrences,
				guests,
				homeEpoch: status.homeEpoch ?? null,
				ops: status.ops ?? null,
			});
		};

		const presence = async (req: Request) => {
			const body = await req.json().catch(() => null);
			if (typeof body?.typing !== "boolean" || typeof body.surface !== "string")
				return json({}, 400);
			const args = { roomSeat: seat, surface: body.surface, typing: body.typing };
			return json((await roomOp("room_presence", args)).result);
		};

		const backendSecret = secret();
		const backend = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			maxRequestBodySize: 65536,
			idleTimeout: 60,
			error: () => json({ error: "Room host unavailable." }, 503),
			async fetch(req, server) {
				if (
					req.headers.get("x-hudson-room-backend") !== backendSecret ||
					req.headers.get("host") !== server.url.host
				)
					return json({}, 403);
				const url = new URL(req.url);
				const route = `${req.method} ${url.pathname}`;
				if (route === "GET /room-worker.js") {
					const body = `const HUDSON_OWNER_SHELL=${JSON.stringify(shellConfig)};\n${shellWorker}`;
					return new Response(body, { headers: workerHeaders });
				}
				if (url.searchParams.has("roomBinding") && url.searchParams.get("roomBinding") !== app.id)
					return json({ error: "This link belongs to a different room." }, 403);
				if (
					req.method === "GET" &&
					(routes.includes(url.pathname.replace(/\/+$/u, "")) ||
						SHELL_ROUTE.test(url.pathname) ||
						url.pathname === WEB_SHARE_SIGN_IN_ROUTE)
				)
					return new Response(html, { headers: shellHeaders });
				if (isShareTargetRequest(req, url.origin)) {
					const response = await receiveWebShareTarget(req, url.origin);
					const location = response.headers.get("location");
					const destination =
						response.status === 303 && location ? new URL(location, url.origin) : null;
					if (destination?.pathname === WEB_CHIEF_ROUTE && !routes.includes(WEB_CHIEF_ROUTE)) {
						destination.pathname = routes[0] ?? path;
						return Response.redirect(destination.href, 303);
					}
					return response;
				}
				if (!url.pathname.startsWith("/room/"))
					return req.method === "GET" && files.has(url.pathname) && !url.pathname.endsWith(".html")
						? new Response(Bun.file(join(assets.outDir, url.pathname)), {
								headers: HASHED_ASSET_PATH_RE.test(url.pathname)
									? immutableAssetHeaders
									: nonImmutableAssetHeaders,
							})
						: json({}, 404);
				const expectedOrigin =
					req.headers.get("x-hudson-room-public") === "1" ? publicOrigin : origin;
				if (req.method === "POST" && req.headers.get("origin") !== expectedOrigin)
					return json({}, 403);
				if (route === "POST /room/open") {
					const nonce = bearer(req);
					const until = issued.get(nonce);
					if (!until || until < Date.now() || !issued.delete(nonce)) return json({}, 403);
					return authenticate({ info: roomInfo });
				}
				if (route === "POST /room/renew") {
					if (!app.verify("renew", bearer(req), authContext)) return json({}, 403);
					if ((await placement()).key !== placed.key || !(await seatHolds(true)))
						return json({}, 403);
					return authenticate();
				}
				const preview = req.method === "GET" ? previews.serve(url.pathname) : undefined;
				if (preview) return (await seatHolds()) ? preview : json({}, 403);
				if (!app.verify("session", bearer(req), authContext))
					return json({ error: "Room authorization expired." }, 401);
				if (!(await seatHolds())) return json({ error: "Room access revoked." }, 403);
				if (route === "GET /room/info") return json(roomInfo);
				const isPublic = req.headers.get("x-hudson-room-public") === "1";
				if (route === "POST /room/submit") return submit(req);
				if (route === "GET /room/events") return events(req, url, isPublic);
				if (route === "GET /room/delta") return delta.handle(req, url);
				if (route === "POST /room/mutate") return mutate(req);
				if (route === "POST /room/query") return query(req);
				if (route === "POST /room/secret")
					return isPublic
						? json({ error: "Tool secrets can only be saved from the host computer." }, 403)
						: toolSecret(req);
				if (route === "GET /room/project") return projectFeed(url);
				if (route === "GET /room/push" || route === "POST /room/push") {
					if (isPublic && !seat) {
						return json({ error: "Push notifications are unavailable here." }, 403);
					}
					const pushParams =
						req.method === "POST"
							? Schema.decodeUnknownOption(
									sspMethodTable["push.subscribe"].params as Schema.Decoder<
										SspParams<"push.subscribe">
									>,
								)(await req.json().catch(() => null))
							: Option.none();
					if (req.method === "POST" && Option.isNone(pushParams)) {
						return json({ error: "Invalid push subscription." }, 400);
					}
					try {
						return json(
							req.method === "POST" && Option.isSome(pushParams)
								? await call(
										"push.subscribe",
										pushParams.value as Record<string, unknown>,
										`room-push-${sha256Hex(canonicalJson(pushParams.value)).slice(0, 32)}`,
									)
								: await call("push.vapid"),
						);
					} catch {
						return json({ error: "Push is unavailable." }, 503);
					}
				}
				if (route === "POST /room/blob")
					return isPublic && !seat
						? json({ error: "Uploads are unavailable here." }, 403)
						: blob(req, url);
				if (route === "GET /room/blob") return readBlob(url);
				if (route === "GET /room/file") return readWorkspaceFile(req, url);
				if (route === "GET /room/queue" || route === "POST /room/queue") return queueRoute(req);
				if (route === "POST /room/thread") return hops.thread(req);
				if (route === "POST /room/preview") return previews.issue(req);
				if (route === "POST /room/export") return exportThread(req);
				if (route === "GET /room/terminal") return terminalStream(req, url, isPublic);
				if (!seat) return json({}, scope ? 403 : 404);
				if (route === "GET /room/state")
					return json((await roomOp("room_state", { roomSeat: seat })).result);
				if (route === "GET /room/memory" || route === "POST /room/memory") return memory(req, url);
				if (route === "POST /room/inspect") return inspect(req);
				if (route === "GET /room/watches") return watches();
				if (route === "POST /room/setup") return setup(req);
				if (route === "POST /room/presence") return presence(req);
				return json({}, 404);
			},
		});
		const forward = (req: Request, url: URL, viaIngress: boolean) => {
			const proxied = new Headers(req.headers);
			proxied.delete("host");
			proxied.delete("x-hudson-room-public");
			proxied.set("x-hudson-room-backend", backendSecret);
			if (viaIngress) proxied.set("x-hudson-room-public", "1");
			const upstream = new URL(backend.url);
			upstream.pathname = url.pathname;
			upstream.search = url.search;
			return fetch(upstream, {
				method: req.method,
				headers: proxied,
				body: req.body,
				signal: req.signal,
				redirect: "manual",
			});
		};
		const nonce = secret();
		let server: ReturnType<typeof Bun.serve>;
		try {
			server = Bun.serve({
				hostname: "127.0.0.1",
				port: app.port,
				idleTimeout: 60,
				maxRequestBodySize: 65536,
				async fetch(req) {
					const url = new URL(req.url);
					if (url.origin !== origin || req.headers.get("host") !== url.host) return json({}, 403);
					if (url.pathname !== "/room/bootstrap") return forward(req, url, false);
					const candidate = req.headers.get("x-room-link") ?? "";
					if (
						req.method !== "POST" ||
						req.headers.has("origin") ||
						!/^[a-f0-9]{64}$/u.test(candidate) ||
						!app.verify(
							"bootstrap",
							req.headers.get("authorization") ?? "",
							authContext + candidate,
						)
					)
						return json({}, 403);
					issue(candidate);
					return json({ receipt: app.sign(`issued:${candidate}`) });
				},
			});
		} catch (error) {
			backend.stop(true);
			const bootstrap = await fetch(`${origin}/room/bootstrap`, {
				method: "POST",
				headers: {
					authorization: app.ticket("bootstrap", 10000, authContext + nonce),
					"x-room-link": nonce,
				},
				redirect: "error",
				signal: AbortSignal.timeout(2500),
			}).catch(() => undefined);
			const receipt = bootstrap?.ok
				? (await bootstrap.json().catch(() => null))?.receipt
				: undefined;
			if (receipt === app.sign(`issued:${nonce}`)) {
				closeSession();
				closeMutationDb();
				return {
					url: link(nonce),
					origins: publicOrigin ? [origin, publicOrigin] : [origin],
					close: () => {},
				};
			}
			if (options.rebind) {
				closeSession();
				closeMutationDb();
				return serveOwnerRoom({ ...options, rebind: false, replacePort: app.port });
			}
			throw new Error(
				`Saved room port ${app.port} is occupied. Run hudson project open ${threadId} --rebind to select a new port.`,
				{ cause: error },
			);
		}
		issue(nonce);
		const unregister =
			publicOrigin &&
			options.ingress?.register(publicOrigin, async (request) => {
				const url = new URL(request.url);
				if (url.origin !== publicOrigin || url.pathname === "/room/bootstrap") return json({}, 403);
				return forward(request, url, true);
			});
		return {
			url: link(nonce),
			origins: publicOrigin ? [origin, publicOrigin] : [origin],
			issueLink: () => {
				const fresh = secret();
				issue(fresh);
				return link(fresh);
			},
			bridgePort: Number(backend.url.port),
			close: () => {
				if (unregister) unregister();
				delta.close();
				hops.close();
				previews.clear();
				closeTerminalStreams();
				terminalDecoders.clear();
				server.stop(true);
				backend.stop(true);
				closeSession();
				closeMutationDb();
			},
		};
	} catch (error) {
		closeSession();
		closeMutationDb();
		throw error;
	}
}
