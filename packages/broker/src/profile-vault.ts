import { Buffer } from "node:buffer";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, join, relative } from "node:path";
import { hkdfSha256, randomBytes, zeroize } from "@hudson/protocol/crypto";
import { atomicPublishSync, ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import { ProfileLeaseError } from "./errors.ts";
import type { BrokerLedgerService } from "./ledger.ts";

const DEFAULT_PROFILE_LEASE_TTL_MS = 15 * 60_000;
const PROFILE_ARCHIVE_MAGIC = new Uint8Array([0x48, 0x50, 0x52, 0x46, 0x01]);
const PROFILE_IV_BYTES = 12;
const PROFILE_HEADER_BYTES = PROFILE_ARCHIVE_MAGIC.byteLength + 4 + PROFILE_IV_BYTES;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

interface ProfileArchiveEntry {
	readonly path: string;
	readonly dataBase64: string;
	readonly mode: number;
}

interface ProfileArchivePayload {
	readonly version: 1;
	readonly profile: string;
	readonly revision: number;
	readonly entries: readonly ProfileArchiveEntry[];
}

export interface ActiveProfileLease {
	readonly profile: string;
	readonly threadId: string;
	readonly callId: string;
	readonly revision: number;
	readonly expiresAt: number;
	readonly workingDir: string;
	readonly archivePath: string;
	readonly renew: () => Effect.Effect<number, ProfileLeaseError>;
	readonly release: (options?: {
		readonly closeDriver?: () => Effect.Effect<void>;
	}) => Effect.Effect<
		{ readonly released: boolean; readonly sealedBytes?: number },
		ProfileLeaseError
	>;
}

export interface ProfileVaultService {
	readonly acquire: (options: {
		readonly profile: string;
		readonly threadId: string;
		readonly callId: string;
		readonly wait?: boolean;
		readonly ttlMs?: number;
	}) => Effect.Effect<ActiveProfileLease, ProfileLeaseError>;
	readonly acquireScoped: (options: {
		readonly profile: string;
		readonly threadId: string;
		readonly callId: string;
		readonly wait?: boolean;
		readonly ttlMs?: number;
		readonly closeDriver?: () => Effect.Effect<void>;
	}) => Effect.Effect<ActiveProfileLease, ProfileLeaseError, Scope.Scope>;
	readonly activeLeases: () => Effect.Effect<
		readonly {
			readonly profile: string;
			readonly ownerThread: string;
			readonly ownerCall: string;
			readonly revision: number;
			readonly expiresAt: number;
		}[]
	>;
	readonly inspectArchiveCiphertext: (
		profile: string,
	) => Effect.Effect<Uint8Array<ArrayBuffer> | undefined, ProfileLeaseError>;
	readonly sweepStaleWorkDirs: () => Effect.Effect<number, ProfileLeaseError>;
}

function sanitizeProfileName(raw: string): Effect.Effect<string, ProfileLeaseError> {
	const cleaned = raw.trim();
	if (!cleaned || cleaned === "." || cleaned === ".." || !/^[a-zA-Z0-9._-]{1,96}$/u.test(cleaned)) {
		return Effect.fail(
			new ProfileLeaseError({
				code: "invalid_profile",
				profile: raw,
				message: `Invalid browser profile name: ${raw}`,
			}),
		);
	}
	return Effect.succeed(basename(cleaned));
}

async function importProfileAesKey(masterKey: Uint8Array, profile: string): Promise<CryptoKey> {
	const keyMaterial = hkdfSha256(
		masterKey,
		textEncoder.encode("hudson/broker/profile-vault/v1"),
		textEncoder.encode(`profile:${profile}`),
		32,
	);
	try {
		return await crypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, [
			"encrypt",
			"decrypt",
		]);
	} finally {
		zeroize(keyMaterial);
	}
}

function buildProfileAad(profile: string, revision: number): Uint8Array<ArrayBuffer> {
	const encoded = textEncoder.encode(`hudson-profile-v1:${profile}:${revision}`);
	const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
	out.set(encoded);
	return out;
}

export async function sealProfileArchiveBytes(
	masterKey: Uint8Array,
	profile: string,
	revision: number,
	plaintext: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
	const aesKey = await importProfileAesKey(masterKey, profile);
	const iv = randomBytes(PROFILE_IV_BYTES);
	const aad = buildProfileAad(profile, revision);
	const encrypted = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
		aesKey,
		plaintext,
	);
	const cipherBytes = new Uint8Array(encrypted);
	const out = new Uint8Array(new ArrayBuffer(PROFILE_HEADER_BYTES + cipherBytes.byteLength));
	out.set(PROFILE_ARCHIVE_MAGIC, 0);
	const view = new DataView(out.buffer);
	view.setUint32(PROFILE_ARCHIVE_MAGIC.byteLength, revision >>> 0, false);
	out.set(iv, PROFILE_ARCHIVE_MAGIC.byteLength + 4);
	out.set(cipherBytes, PROFILE_HEADER_BYTES);
	return out;
}

export async function openProfileArchiveBytes(
	masterKey: Uint8Array,
	profile: string,
	sealed: Uint8Array,
): Promise<{ readonly revision: number; readonly plaintext: Uint8Array<ArrayBuffer> }> {
	if (sealed.byteLength < PROFILE_HEADER_BYTES + 16) {
		throw new Error("Truncated encrypted profile archive");
	}
	for (let i = 0; i < PROFILE_ARCHIVE_MAGIC.byteLength; i++) {
		if (sealed[i] !== PROFILE_ARCHIVE_MAGIC[i]) {
			throw new Error("Invalid encrypted profile archive magic header");
		}
	}
	const view = new DataView(sealed.buffer, sealed.byteOffset, sealed.byteLength);
	const revision = view.getUint32(PROFILE_ARCHIVE_MAGIC.byteLength, false);
	const iv = new Uint8Array(new ArrayBuffer(PROFILE_IV_BYTES));
	iv.set(
		sealed.subarray(
			PROFILE_ARCHIVE_MAGIC.byteLength + 4,
			PROFILE_ARCHIVE_MAGIC.byteLength + 4 + PROFILE_IV_BYTES,
		),
	);
	const ciphertext = new Uint8Array(new ArrayBuffer(sealed.byteLength - PROFILE_HEADER_BYTES));
	ciphertext.set(sealed.subarray(PROFILE_HEADER_BYTES));
	const aesKey = await importProfileAesKey(masterKey, profile);
	const aad = buildProfileAad(profile, revision);
	const decrypted = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
		aesKey,
		ciphertext,
	);
	return { revision, plaintext: new Uint8Array(decrypted) };
}

function packDirectoryEntries(rootDir: string): ProfileArchiveEntry[] {
	const entries: ProfileArchiveEntry[] = [];
	const walk = (dir: string) => {
		let names: string[];
		try {
			names = readdirSync(dir).sort();
		} catch {
			return;
		}
		for (const name of names) {
			const full = join(dir, name);
			const st = statSync(full);
			if (st.isDirectory()) {
				walk(full);
			} else if (st.isFile()) {
				const raw = readFileSync(full);
				entries.push({
					path: relative(rootDir, full).replaceAll("\\", "/"),
					dataBase64: Buffer.from(raw).toString("base64"),
					mode: st.mode & 0o777,
				});
			}
		}
	};
	walk(rootDir);
	return entries;
}

function unpackDirectoryEntries(rootDir: string, entries: readonly ProfileArchiveEntry[]): void {
	rmSync(rootDir, { recursive: true, force: true });
	mkdirSync(rootDir, { recursive: true, mode: 0o700 });
	chmodSync(rootDir, 0o700);
	for (const entry of entries) {
		if (entry.path.includes("..") || entry.path.startsWith("/")) continue;
		const target = join(rootDir, entry.path);
		const parent = target.slice(0, target.lastIndexOf("/"));
		if (parent && parent.length >= rootDir.length) {
			mkdirSync(parent, { recursive: true, mode: 0o700 });
		}
		const decoded = Buffer.from(entry.dataBase64, "base64");
		atomicPublishSync(target, new Uint8Array(decoded));
	}
}

export interface ProfileVaultOptions {
	readonly profilesDir: string;
	readonly masterKey: Uint8Array<ArrayBuffer>;
	readonly defaultTtlMs?: number;
}

function isWorkingDirForProfile(entryName: string, profile: string): boolean {
	const prefix = `.work-${profile}-rev`;
	if (!entryName.startsWith(prefix)) return false;
	const suffix = entryName.slice(prefix.length);
	return /^\d+$/u.test(suffix);
}

export function makeProfileVault(
	ledger: BrokerLedgerService,
	options: ProfileVaultOptions,
): Effect.Effect<ProfileVaultService, ProfileLeaseError> {
	return Effect.gen(function* () {
		const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_PROFILE_LEASE_TTL_MS;
		const waitersRef = yield* Ref.make(new Map<string, Deferred.Deferred<void>[]>());

		yield* Effect.try({
			try: () => {
				try {
					ensurePrivateDirectorySync(options.profilesDir, { recursive: true });
				} catch {
					mkdirSync(options.profilesDir, { recursive: true, mode: 0o700 });
					chmodSync(options.profilesDir, 0o700);
				}
			},
			catch: (cause) =>
				new ProfileLeaseError({
					code: "io_failed",
					profile: "*",
					message: `Failed to prepare profiles directory: ${String(cause)}`,
					cause,
				}),
		});

		const wakeNext = (profile: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				const next = yield* Ref.modify(waitersRef, (map) => {
					const queue = map.get(profile);
					if (!queue || queue.length === 0) return [undefined, map] as const;
					const [head, ...rest] = queue;
					const updated = new Map(map);
					if (rest.length === 0) updated.delete(profile);
					else updated.set(profile, rest);
					return [head, updated] as const;
				});
				if (next !== undefined) {
					yield* Deferred.succeed(next, undefined);
				}
			});

		const waitForWakeOrExpiry = (profile: string, expiresAt: number): Effect.Effect<void> =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const remaining = expiresAt - now;
				if (remaining <= 0) return;
				const gate = yield* Deferred.make<void>();
				yield* Ref.update(waitersRef, (map) => {
					const updated = new Map(map);
					const list = updated.get(profile) ?? [];
					updated.set(profile, [...list, gate]);
					return updated;
				});
				yield* Effect.raceFirst(
					Deferred.await(gate),
					Effect.sleep(Duration.millis(Math.max(1, remaining))),
				).pipe(
					Effect.ensuring(
						Ref.update(waitersRef, (map) => {
							const list = map.get(profile);
							if (!list) return map;
							const filtered = list.filter((d) => d !== gate);
							const updated = new Map(map);
							if (filtered.length === 0) updated.delete(profile);
							else updated.set(profile, filtered);
							return updated;
						}),
					),
				);
			});

		const archivePathFor = (profile: string) => join(options.profilesDir, `${profile}.enc`);
		const workingDirFor = (profile: string, revision: number) =>
			join(options.profilesDir, `.work-${profile}-rev${revision}`);

		const sweepStaleWorkDirs: ProfileVaultService["sweepStaleWorkDirs"] = () =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				return yield* Effect.try({
					try: () => {
						const activeRows = ledger.db
							.query<{ profile: string; revision: number }, [number]>(
								"SELECT profile, revision FROM broker_profile_lease WHERE expires_at > ?",
							)
							.all(now);
						const activeProfiles = new Set(activeRows.map((row) => row.profile));
						let removed = 0;
						for (const entry of readdirSync(options.profilesDir)) {
							const match = /^\.work-(.+)-rev(\d+)$/u.exec(entry);
							if (!match?.[1]) continue;
							if (activeProfiles.has(match[1])) continue;
							rmSync(join(options.profilesDir, entry), { recursive: true, force: true });
							removed += 1;
						}
						return removed;
					},
					catch: (cause) =>
						new ProfileLeaseError({
							code: "io_failed",
							profile: "*",
							message: `Failed to sweep stale profile working directories: ${String(cause)}`,
							cause,
						}),
				});
			});

		yield* sweepStaleWorkDirs();

		const materializeWorkingDir = (
			profile: string,
			revision: number,
			expectedMinRevision: number,
		): Effect.Effect<string, ProfileLeaseError> =>
			Effect.gen(function* () {
				const workDir = workingDirFor(profile, revision);
				const encPath = archivePathFor(profile);
				yield* Effect.sync(() => {
					try {
						for (const entry of readdirSync(options.profilesDir)) {
							if (
								isWorkingDirForProfile(entry, profile) &&
								entry !== `.work-${profile}-rev${revision}`
							) {
								rmSync(join(options.profilesDir, entry), { recursive: true, force: true });
							}
						}
					} catch {}
				});
				if (!existsSync(encPath)) {
					if (expectedMinRevision > 0) {
						return yield* Effect.fail(
							new ProfileLeaseError({
								code: "crypto_failed",
								profile,
								message: `Encrypted profile archive missing for expected revision ${expectedMinRevision}`,
							}),
						);
					}
					yield* Effect.try({
						try: () => {
							mkdirSync(workDir, { recursive: true, mode: 0o700 });
							chmodSync(workDir, 0o700);
						},
						catch: (cause) =>
							new ProfileLeaseError({
								code: "io_failed",
								profile,
								message: `Failed to initialize profile working directory: ${String(cause)}`,
								cause,
							}),
					});
					return workDir;
				}
				const sealedBytes = yield* Effect.try({
					try: () => {
						const buf = readFileSync(encPath);
						const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
						copy.set(buf);
						return copy;
					},
					catch: (cause) =>
						new ProfileLeaseError({
							code: "io_failed",
							profile,
							message: `Failed to read encrypted profile archive: ${String(cause)}`,
							cause,
						}),
				});
				const opened = yield* Effect.tryPromise({
					try: () => openProfileArchiveBytes(options.masterKey, profile, sealedBytes),
					catch: (cause) =>
						new ProfileLeaseError({
							code: "crypto_failed",
							profile,
							message: `Failed to decrypt profile archive: ${String(cause)}`,
							cause,
						}),
				});
				// invariant(03-host-broker §171): reject archive rollback below persisted current_revision
				if (opened.revision < expectedMinRevision) {
					zeroize(opened.plaintext);
					return yield* Effect.fail(
						new ProfileLeaseError({
							code: "crypto_failed",
							profile,
							message: `Profile archive rollback detected: header revision ${opened.revision} < expected ${expectedMinRevision}`,
						}),
					);
				}
				yield* Effect.try({
					try: () => {
						const payload = JSON.parse(
							textDecoder.decode(opened.plaintext),
						) as ProfileArchivePayload;
						if (payload.profile !== profile || payload.revision !== opened.revision) {
							throw new Error("Profile archive payload metadata mismatch");
						}
						unpackDirectoryEntries(workDir, payload.entries);
					},
					catch: (cause) =>
						new ProfileLeaseError({
							code: "crypto_failed",
							profile,
							message: `Failed to unpack decrypted profile archive: ${String(cause)}`,
							cause,
						}),
				}).pipe(Effect.ensuring(Effect.sync(() => zeroize(opened.plaintext))));
				return workDir;
			});

		const releaseLeaseOnMaterializeFailure = (
			profile: string,
			threadId: string,
			callId: string,
			revision: number,
			workDir: string,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				yield* ledger
					.withTx((db) => {
						db.query(
							`DELETE FROM broker_profile_lease
							WHERE profile = ? AND owner_thread = ? AND owner_call = ? AND revision = ?`,
						).run(profile, threadId, callId, revision);
					})
					.pipe(Effect.ignore);
				yield* Effect.sync(() => {
					rmSync(workDir, { recursive: true, force: true });
				});
				yield* wakeNext(profile);
			});

		const acquire: ProfileVaultService["acquire"] = (req) =>
			Effect.gen(function* () {
				const profile = yield* sanitizeProfileName(req.profile);
				const ttlMs = req.ttlMs ?? defaultTtlMs;
				const shouldWait = req.wait ?? true;

				while (true) {
					const now = yield* Clock.currentTimeMillis;
					const expiresAt = now + ttlMs;
					const attempt = yield* ledger
						.withTx((db) => {
							const existing = db
								.query<
									{
										owner_thread: string;
										owner_call: string;
										revision: number;
										expires_at: number;
									},
									[string]
								>(
									"SELECT owner_thread, owner_call, revision, expires_at FROM broker_profile_lease WHERE profile = ?",
								)
								.get(profile);

							if (
								existing &&
								existing.expires_at > now &&
								(existing.owner_thread !== req.threadId || existing.owner_call !== req.callId)
							) {
								return { acquired: false as const, expiresAt: existing.expires_at };
							}
							const meta = db
								.query<{ current_revision: number }, [string]>(
									"SELECT current_revision FROM broker_profile_metadata WHERE profile = ?",
								)
								.get(profile);
							const expectedMinRevision = meta?.current_revision ?? 0;
							const nextRevision = Math.max(existing?.revision ?? 0, expectedMinRevision) + 1;
							db.query(
								`INSERT INTO broker_profile_lease (profile, owner_thread, owner_call, revision, expires_at, updated_at)
								VALUES (?, ?, ?, ?, ?, ?)
								ON CONFLICT(profile) DO UPDATE SET
									owner_thread = excluded.owner_thread,
									owner_call = excluded.owner_call,
									revision = excluded.revision,
									expires_at = excluded.expires_at,
									updated_at = excluded.updated_at`,
							).run(profile, req.threadId, req.callId, nextRevision, expiresAt, now);
							return {
								acquired: true as const,
								revision: nextRevision,
								expectedMinRevision,
								expiresAt,
							};
						})
						.pipe(
							Effect.mapError(
								(cause) =>
									new ProfileLeaseError({
										code: "io_failed",
										profile,
										message: cause.message,
										cause,
									}),
							),
						);

					if (!attempt.acquired) {
						if (!shouldWait) {
							return yield* Effect.fail(
								new ProfileLeaseError({
									code: "held",
									profile,
									message: `Browser profile '${profile}' is currently held by another thread`,
								}),
							);
						}
						yield* waitForWakeOrExpiry(profile, attempt.expiresAt);
						continue;
					}

					const expectedWorkDir = workingDirFor(profile, attempt.revision);
					const workingDir = yield* materializeWorkingDir(
						profile,
						attempt.revision,
						attempt.expectedMinRevision,
					).pipe(
						Effect.onExit((exit) =>
							exit._tag === "Failure"
								? releaseLeaseOnMaterializeFailure(
										profile,
										req.threadId,
										req.callId,
										attempt.revision,
										expectedWorkDir,
									)
								: Effect.void,
						),
					);
					const encPath = archivePathFor(profile);
					const stateRef = yield* Ref.make({
						revision: attempt.revision,
						expiresAt: attempt.expiresAt,
						released: false,
					});

					const renew = (): Effect.Effect<number, ProfileLeaseError> =>
						Effect.gen(function* () {
							const state = yield* Ref.get(stateRef);
							if (state.released) {
								return yield* Effect.fail(
									new ProfileLeaseError({
										code: "released",
										profile,
										message: `Browser profile lease already released: ${profile}`,
									}),
								);
							}
							const renewNow = yield* Clock.currentTimeMillis;
							const nextExpiresAt = renewNow + ttlMs;
							const updated = yield* ledger
								.withTx((db) =>
									db
										.query<{ revision: number }, [number, number, string, string, string, number]>(
											`UPDATE broker_profile_lease
											SET expires_at = ?, revision = revision + 1, updated_at = ?
											WHERE profile = ? AND owner_thread = ? AND owner_call = ? AND revision = ?
											RETURNING revision`,
										)
										.get(
											nextExpiresAt,
											renewNow,
											profile,
											req.threadId,
											req.callId,
											state.revision,
										),
								)
								.pipe(
									Effect.mapError(
										(cause) =>
											new ProfileLeaseError({
												code: "io_failed",
												profile,
												message: cause.message,
												cause,
											}),
									),
								);
							if (!updated) {
								return yield* Effect.fail(
									new ProfileLeaseError({
										code: "lost",
										profile,
										message: `Lost browser profile lease during renew: ${profile}`,
									}),
								);
							}
							yield* Ref.set(stateRef, {
								revision: updated.revision,
								expiresAt: nextExpiresAt,
								released: false,
							});
							return updated.revision;
						});

					const release: ActiveProfileLease["release"] = (releaseOpts) =>
						Effect.gen(function* () {
							const prev = yield* Ref.getAndUpdate(stateRef, (s) => ({ ...s, released: true }));
							if (prev.released) {
								return { released: false };
							}
							// invariant(03-host-broker §171): close driver BEFORE sealing profile archive
							if (releaseOpts?.closeDriver) {
								yield* releaseOpts.closeDriver();
							}
							const stillHeld = yield* ledger
								.withTx((db) => {
									const row = db
										.query<{ revision: number }, [string, string, string, number]>(
											`SELECT revision FROM broker_profile_lease
											WHERE profile = ? AND owner_thread = ? AND owner_call = ? AND revision = ?`,
										)
										.get(profile, req.threadId, req.callId, prev.revision);
									return row !== null && row !== undefined;
								})
								.pipe(
									Effect.mapError(
										(cause) =>
											new ProfileLeaseError({
												code: "io_failed",
												profile,
												message: cause.message,
												cause,
											}),
									),
								);
							if (!stillHeld) {
								// invariant(03-host-broker §171): stale finalizer must not release or overwrite a successor lease
								yield* Effect.sync(() => {
									rmSync(workingDir, { recursive: true, force: true });
								});
								return { released: false };
							}

							const entries = yield* Effect.sync(() => packDirectoryEntries(workingDir));
							const payload: ProfileArchivePayload = {
								version: 1,
								profile,
								revision: prev.revision,
								entries,
							};
							const encodedJson = textEncoder.encode(JSON.stringify(payload));
							const plaintext = new Uint8Array(new ArrayBuffer(encodedJson.byteLength));
							plaintext.set(encodedJson);

							const sealed = yield* Effect.tryPromise({
								try: () =>
									sealProfileArchiveBytes(options.masterKey, profile, prev.revision, plaintext),
								catch: (cause) =>
									new ProfileLeaseError({
										code: "crypto_failed",
										profile,
										message: `Failed to encrypt profile archive: ${String(cause)}`,
										cause,
									}),
							}).pipe(Effect.ensuring(Effect.sync(() => zeroize(plaintext))));

							const releaseTs = yield* Clock.currentTimeMillis;
							const casReleased = yield* ledger
								.withTx((db) => {
									const check = db
										.query<{ revision: number }, [string, string, string, number]>(
											`SELECT revision FROM broker_profile_lease
											WHERE profile = ? AND owner_thread = ? AND owner_call = ? AND revision = ?`,
										)
										.get(profile, req.threadId, req.callId, prev.revision);
									if (!check) return false;
									atomicPublishSync(encPath, sealed);
									db.query(
										`INSERT INTO broker_profile_metadata (profile, current_revision, updated_at)
										VALUES (?, ?, ?)
										ON CONFLICT(profile) DO UPDATE SET
											current_revision = MAX(broker_profile_metadata.current_revision, excluded.current_revision),
											updated_at = excluded.updated_at`,
									).run(profile, prev.revision, releaseTs);
									const deleted = db
										.query(
											`DELETE FROM broker_profile_lease
											WHERE profile = ? AND owner_thread = ? AND owner_call = ? AND revision = ?`,
										)
										.run(profile, req.threadId, req.callId, prev.revision);
									return deleted.changes > 0;
								})
								.pipe(
									Effect.mapError(
										(cause) =>
											new ProfileLeaseError({
												code: "io_failed",
												profile,
												message: cause.message,
												cause,
											}),
									),
								);

							yield* Effect.sync(() => {
								rmSync(workingDir, { recursive: true, force: true });
							});
							if (casReleased) {
								yield* wakeNext(profile);
							}
							return { released: casReleased, sealedBytes: sealed.byteLength };
						});

					return {
						profile,
						threadId: req.threadId,
						callId: req.callId,
						get revision() {
							return attempt.revision;
						},
						expiresAt: attempt.expiresAt,
						workingDir,
						archivePath: encPath,
						renew,
						release,
					} satisfies ActiveProfileLease;
				}
			});

		const acquireScoped: ProfileVaultService["acquireScoped"] = (req) =>
			Effect.acquireRelease(acquire(req), (lease) =>
				lease
					.release(req.closeDriver ? { closeDriver: req.closeDriver } : undefined)
					.pipe(Effect.ignore),
			);

		const activeLeases: ProfileVaultService["activeLeases"] = () =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				return yield* Effect.sync(() =>
					ledger.db
						.query<
							{
								profile: string;
								owner_thread: string;
								owner_call: string;
								revision: number;
								expires_at: number;
							},
							[number]
						>(
							`SELECT profile, owner_thread, owner_call, revision, expires_at
							FROM broker_profile_lease WHERE expires_at > ?`,
						)
						.all(now)
						.map((row) => ({
							profile: row.profile,
							ownerThread: row.owner_thread,
							ownerCall: row.owner_call,
							revision: row.revision,
							expiresAt: row.expires_at,
						})),
				);
			});

		const inspectArchiveCiphertext: ProfileVaultService["inspectArchiveCiphertext"] = (
			rawProfile,
		) =>
			Effect.gen(function* () {
				const profile = yield* sanitizeProfileName(rawProfile);
				const encPath = archivePathFor(profile);
				if (!existsSync(encPath)) return undefined;
				return yield* Effect.try({
					try: () => {
						const buf = readFileSync(encPath);
						const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
						copy.set(buf);
						return copy;
					},
					catch: (cause) =>
						new ProfileLeaseError({
							code: "io_failed",
							profile,
							message: String(cause),
							cause,
						}),
				});
			});

		return {
			acquire,
			acquireScoped,
			activeLeases,
			inspectArchiveCiphertext,
			sweepStaleWorkDirs,
		} satisfies ProfileVaultService;
	});
}
