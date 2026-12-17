import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnerSocketRefusal, openOwnerSocket } from "@hudson/client/owner-socket";
import { canonicalBytes, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlDecode, base64UrlEncode, concatBytes, p256Sign } from "@hudson/protocol/crypto";
import {
	makeMoveExportService,
	type StorageFailure,
	StoreError,
	THREAD_ARCHIVE_MAGIC,
} from "@hudson/store";
import * as Effect from "effect/Effect";
import { createAccount } from "../edge/admin.ts";
import { hudson, startDaemon, waitFor } from "../edge/cli.ts";
import { startControlPlane } from "../edge/control-plane.ts";

const THREAD = "thr_01J9MANT000000000000000531";
const STRAY = "thr_01J9MANT000000000000000532";

type Entry = { kind: string; payload: { text?: string } };
type OwnerCall = ReturnType<typeof openOwnerSocket>;

const encoder = new TextEncoder();

const json = (run: { code: number; stdout: string; stderr: string }) => {
	expect(run.code, run.stderr).toBe(0);
	return JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
};

const baseArchiveManifest = (
	hostId: string,
	members: ReadonlyArray<{
		readonly name: string;
		readonly kind?: "database" | "blob" | "metadata";
		readonly bytes: number;
		readonly sha256: string;
	}>,
	threadId = THREAD,
) => ({
	format: "hudson.thread-archive/1" as const,
	threadId,
	accountId: null,
	migrationId: "mig_01J9MANT000000000000000001",
	createdMs: 1_700_000_000_000,
	from: { hostId, placementEpoch: 0, writerEpoch: 0 },
	schemaFloors: [] as const,
	capabilities: [] as const,
	members,
});

const frameRawArchive = (
	manifest: Record<string, unknown>,
	bodies: ReadonlyArray<Uint8Array>,
	manifestLengthOverride?: number,
) => {
	const manifestBytes = canonicalBytes(manifest);
	const header = new Uint8Array(THREAD_ARCHIVE_MAGIC.byteLength + 4);
	header.set(THREAD_ARCHIVE_MAGIC);
	new DataView(header.buffer).setUint32(
		THREAD_ARCHIVE_MAGIC.byteLength,
		manifestLengthOverride ?? manifestBytes.byteLength,
		false,
	);
	return concatBytes(header, manifestBytes, ...bodies);
};

const signArchiveManifest = (
	unsignedManifest: Record<string, unknown>,
	signerId: string,
	signingPrivateKey: Uint8Array<ArrayBuffer>,
) => {
	const payload = concatBytes(
		encoder.encode("hudson/archive-source/v1\0"),
		canonicalBytes(unsignedManifest),
	);
	return {
		...unsignedManifest,
		sourceSignature: {
			signerId,
			algorithm: "ES256" as const,
			signature: base64UrlEncode(p256Sign(signingPrivateKey, payload, "raw")),
			signedAtMs: 1_700_000_000_000,
			payloadSha256: sha256Hex(payload),
		},
	};
};

const uploadArchiveBlob = async (call: OwnerCall, bytes: Uint8Array) => {
	const hash = sha256Hex(bytes);
	const begun = (await call("blob.put.begin", {
		hash,
		size: bytes.byteLength,
		mime: "application/vnd.hudson.thread-archive",
	})) as { readonly have?: boolean; readonly offset?: number };
	if (!begun.have) {
		const chunkSize = 65_536;
		for (let offset = begun.offset ?? 0; offset < bytes.byteLength; offset += chunkSize) {
			const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize));
			await call("blob.put.part", {
				hash,
				offset,
				dataBase64Url: base64UrlEncode(chunk),
			});
		}
		await call("blob.put.end", { hash });
	}
	return hash;
};

const expectStoreCode = async (effect: Effect.Effect<unknown, StorageFailure>, code: string) => {
	const result = await Effect.runPromise(Effect.result(effect));
	expect(result._tag).toBe("Failure");
	if (result._tag === "Failure") {
		expect(result.failure).toBeInstanceOf(StoreError);
		if (result.failure instanceof StoreError) {
			expect(result.failure.code).toBe(code);
		}
		return result.failure;
	}
	throw new Error(`Expected StoreError(${code}) but succeeded`);
};

const expectRefusalCode = async (
	promise: Promise<unknown>,
	code: string,
	messageIncludes?: string,
) => {
	try {
		await promise;
		throw new Error(`Expected OwnerSocketRefusal(${code}) but succeeded`);
	} catch (error) {
		expect(error).toBeInstanceOf(OwnerSocketRefusal);
		if (error instanceof OwnerSocketRefusal) {
			expect(error.code).toBe(code);
			if (messageIncludes !== undefined) {
				expect(error.message).toContain(messageIncludes);
			}
		}
	}
};

async function writtenThread(home: string, stack: AsyncDisposableStack, thread: string) {
	const daemon = await startDaemon(stack, home);
	const call = openOwnerSocket(daemon.discovery);
	await call("thread.create", { threadId: thread, title: "Harbour notes" });
	await call("thread.submit", { threadId: thread, text: "The east pier light is green." });
	await waitFor(async () => {
		const page = (await call("thread.entries", {
			thread,
			conversation: "active",
			bodies: "full",
		})) as { entries: Entry[] };
		return page.entries.some((entry) => entry.kind === "user") ? true : undefined;
	}, 30_000);
	return { daemon, call };
}

test(
	"SYS-31: a thread exported on one host imports as a fork on a peer host in the same account, vouched for by the account's membership log, and an archive from a host outside the account is refused",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "hh-sys31-import-"));
		try {
			await using stack = new AsyncDisposableStack();
			const cp = await startControlPlane(stack);
			const owner = await createAccount(cp.origin);
			const [homeA, homeB, homeLone] = ["a", "b", "lone"].map((name) => join(root, name)) as [
				string,
				string,
				string,
			];
			for (const home of [homeA, homeB]) {
				const invite = await owner.inviteHost();
				const [joined] = await Promise.all([
					hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
					invite.welcome(),
				]);
				expect(joined.code, joined.stderr).toBe(0);
			}

			const a = await writtenThread(homeA, stack, THREAD);
			const archive = join(root, "harbour.hudson-archive");
			const exported = json(
				await hudson(homeA, ["thread", "export", THREAD, "--out", archive, "--json"]),
			);
			expect(exported).toMatchObject({ threadId: THREAD, format: "archive" });

			const b = await startDaemon(stack, homeB);
			const callB = openOwnerSocket(b.discovery);
			const imported = json(await hudson(homeB, ["thread", "import", archive, "--json"]));
			expect(imported).toMatchObject({
				action: "import",
				sourceThreadId: THREAD,
				sourceHostId: a.daemon.discovery.hostId,
				signedBy: a.daemon.discovery.hostId,
				manifestSha256: exported.manifestSha256,
			});
			const fork = String(imported.thread);
			expect(fork).not.toBe(THREAD);
			const forked = (await callB("thread.entries", {
				thread: fork,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] };
			expect(
				forked.entries.filter((entry) => entry.kind === "user").map((e) => e.payload.text),
			).toEqual(["The east pier light is green."]);
			expect(await callB("thread.get", { threadId: fork })).toMatchObject({
				thread: { title: "Harbour notes", host_id: b.discovery.hostId },
			});

			const archiveBytes = new Uint8Array(await readFile(archive));
			const uploadedHash = await uploadArchiveBlob(callB, archiveBytes);
			const uploadReqId = crypto.randomUUID();
			const uploadedReceipt = (await callB(
				"thread.import",
				{ blob: uploadedHash, title: "Uploaded Harbour" },
				uploadReqId,
			)) as {
				readonly thread: string;
				readonly sourceThreadId: string;
				readonly sourceHostId: string;
				readonly signedBy: string;
				readonly manifestSha256: string;
				readonly replayed: boolean;
			};
			expect(uploadedReceipt).toMatchObject({
				sourceThreadId: THREAD,
				sourceHostId: a.daemon.discovery.hostId,
				signedBy: a.daemon.discovery.hostId,
				manifestSha256: exported.manifestSha256,
				replayed: false,
			});
			expect(uploadedReceipt.thread).not.toBe(fork);
			const uploadedEntries = (await callB("thread.entries", {
				thread: uploadedReceipt.thread,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] };
			expect(
				uploadedEntries.entries.filter((entry) => entry.kind === "user").map((e) => e.payload.text),
			).toEqual(["The east pier light is green."]);

			const archiveAlt = join(root, "harbour-alt.hudson-archive");
			const exportedAlt = json(
				await hudson(homeA, ["thread", "export", THREAD, "--out", archiveAlt, "--json"]),
			);
			expect(exportedAlt.manifestSha256).not.toBe(exported.manifestSha256);
			const altHash = await uploadArchiveBlob(callB, new Uint8Array(await readFile(archiveAlt)));
			await expectRefusalCode(
				callB("thread.import", { blob: altHash, title: "Conflicting" }, uploadReqId),
				"idempotency_conflict",
			);

			const identityA = JSON.parse(await readFile(join(homeA, "identity.json"), "utf8")) as {
				readonly hostId: string;
				readonly signingPrivateKeyB64: string;
			};
			const signingKeyA = base64UrlDecode(identityA.signingPrivateKeyB64);
			const payloadBody = encoder.encode('{"activeConversationId":1}');
			const payloadMeta = {
				name: "host-thread.json",
				kind: "metadata" as const,
				bytes: payloadBody.byteLength,
				sha256: sha256Hex(payloadBody),
			};

			const unsignedBytes = frameRawArchive(baseArchiveManifest(identityA.hostId, [payloadMeta]), [
				payloadBody,
			]);
			const unsignedHash = await uploadArchiveBlob(callB, unsignedBytes);
			await expectRefusalCode(callB("thread.import", { blob: unsignedHash }), "invalid");

			const mismatchedBytes = frameRawArchive(
				signArchiveManifest(
					baseArchiveManifest(b.discovery.hostId, [payloadMeta]),
					identityA.hostId,
					signingKeyA,
				),
				[payloadBody],
			);
			const mismatchedHash = await uploadArchiveBlob(callB, mismatchedBytes);
			await expectRefusalCode(
				callB("thread.import", { blob: mismatchedHash }),
				"invalid",
				"claims to come from host",
			);

			const traversalBody = encoder.encode("escaped");
			const traversalBytes = frameRawArchive(
				signArchiveManifest(
					baseArchiveManifest(identityA.hostId, [
						{
							name: "../escape.txt",
							kind: "metadata",
							bytes: traversalBody.byteLength,
							sha256: sha256Hex(traversalBody),
						},
					]),
					identityA.hostId,
					signingKeyA,
				),
				[traversalBody],
			);
			const traversalHash = await uploadArchiveBlob(callB, traversalBytes);
			await expectRefusalCode(callB("thread.import", { blob: traversalHash }), "invalid");
			expect(existsSync(join(root, "escape.txt"))).toBe(false);
			expect(existsSync(join(homeB, "escape.txt"))).toBe(false);

			const dupBytes = frameRawArchive(
				signArchiveManifest(
					baseArchiveManifest(identityA.hostId, [payloadMeta, payloadMeta]),
					identityA.hostId,
					signingKeyA,
				),
				[payloadBody, payloadBody],
			);
			const dupHash = await uploadArchiveBlob(callB, dupBytes);
			await expectRefusalCode(callB("thread.import", { blob: dupHash }), "invalid");

			const oversizedManifestBytes = frameRawArchive(
				signArchiveManifest(
					baseArchiveManifest(identityA.hostId, [payloadMeta]),
					identityA.hostId,
					signingKeyA,
				),
				[payloadBody],
				16 * 1024 * 1024 + 1,
			);
			const oversizedHash = await uploadArchiveBlob(callB, oversizedManifestBytes);
			await expectRefusalCode(callB("thread.import", { blob: oversizedHash }), "invalid");

			await writtenThread(homeLone, stack, STRAY);
			const strayArchive = join(root, "stray.hudson-archive");
			json(await hudson(homeLone, ["thread", "export", STRAY, "--out", strayArchive, "--json"]));
			const refused = await hudson(homeB, ["thread", "import", strayArchive, "--json"]);
			expect(refused.code).not.toBe(0);
			expect(refused.stderr).toContain("is not an active member of account");

			const unenrolled = await hudson(homeLone, ["thread", "import", archive, "--json"]);
			expect(unenrolled.code).not.toBe(0);
			expect(unenrolled.stderr).toContain("not enrolled in an account");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"store archive decoder and extractor reject traversal, symlinks, backslash, NUL, duplicates, >16 MiB manifest, and unsigned headers",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "hh-archive-hostile-"));
		try {
			const exporter = makeMoveExportService();
			const hostId = "hst_01J9MANT000000000000000001";
			const memberBody = encoder.encode("payload");
			const memberSha = sha256Hex(memberBody);

			const traversalBytes = frameRawArchive(
				baseArchiveManifest(hostId, [
					{
						name: "../escape.txt",
						kind: "metadata",
						bytes: memberBody.byteLength,
						sha256: memberSha,
					},
				]),
				[memberBody],
			);
			const traversalPath = join(root, "traversal.hudson-archive");
			await writeFile(traversalPath, traversalBytes, { mode: 0o600 });
			const traversalOut = join(root, "out-traversal");
			await expectStoreCode(exporter.decodeThreadArchive(traversalBytes), "invalid_member_name");
			await expectStoreCode(
				exporter.extractThreadArchiveFile(traversalPath, traversalOut),
				"invalid_member_name",
			);
			expect(existsSync(join(root, "escape.txt"))).toBe(false);

			const backslashBytes = frameRawArchive(
				baseArchiveManifest(hostId, [
					{
						name: "sub\\escape.txt",
						kind: "metadata",
						bytes: memberBody.byteLength,
						sha256: memberSha,
					},
				]),
				[memberBody],
			);
			const backslashPath = join(root, "backslash.hudson-archive");
			await writeFile(backslashPath, backslashBytes, { mode: 0o600 });
			await expectStoreCode(exporter.decodeThreadArchive(backslashBytes), "invalid_member_name");
			await expectStoreCode(
				exporter.extractThreadArchiveFile(backslashPath, join(root, "out-backslash")),
				"invalid_member_name",
			);

			const nulBytes = frameRawArchive(
				baseArchiveManifest(hostId, [
					{
						name: "sub\0file.txt",
						kind: "metadata",
						bytes: memberBody.byteLength,
						sha256: memberSha,
					},
				]),
				[memberBody],
			);
			const nulPath = join(root, "nul.hudson-archive");
			await writeFile(nulPath, nulBytes, { mode: 0o600 });
			await expectStoreCode(exporter.decodeThreadArchive(nulBytes), "invalid_member_name");
			await expectStoreCode(
				exporter.extractThreadArchiveFile(nulPath, join(root, "out-nul")),
				"invalid_member_name",
			);

			const dupMeta = {
				name: "notes/info.json",
				kind: "metadata" as const,
				bytes: memberBody.byteLength,
				sha256: memberSha,
			};
			const dupBytes = frameRawArchive(baseArchiveManifest(hostId, [dupMeta, dupMeta]), [
				memberBody,
				memberBody,
			]);
			const dupPath = join(root, "dup.hudson-archive");
			await writeFile(dupPath, dupBytes, { mode: 0o600 });
			await expectStoreCode(exporter.decodeThreadArchive(dupBytes), "invalid_container");
			await expectStoreCode(
				exporter.extractThreadArchiveFile(dupPath, join(root, "out-dup")),
				"invalid_container",
			);

			const oversizedBytes = frameRawArchive(
				baseArchiveManifest(hostId, [dupMeta]),
				[memberBody],
				16 * 1024 * 1024 + 1,
			);
			const oversizedPath = join(root, "oversized.hudson-archive");
			await writeFile(oversizedPath, oversizedBytes, { mode: 0o600 });
			await expectStoreCode(exporter.decodeThreadArchive(oversizedBytes), "invalid_container");
			await expectStoreCode(
				exporter.extractThreadArchiveFile(oversizedPath, join(root, "out-oversized")),
				"invalid_container",
			);

			const validBytes = frameRawArchive(baseArchiveManifest(hostId, [dupMeta]), [memberBody]);
			const validPath = join(root, "valid-unsigned.hudson-archive");
			await writeFile(validPath, validBytes, { mode: 0o600 });
			await expectStoreCode(
				exporter.decodeThreadArchive(validBytes, { requireSourceSignature: true }),
				"missing_signature",
			);
			await expectStoreCode(
				exporter.extractThreadArchiveFile(validPath, join(root, "out-unsigned"), {
					requireSourceSignature: true,
				}),
				"missing_signature",
			);

			const outsideDir = join(root, "outside");
			mkdirSync(outsideDir, { mode: 0o700 });
			const symlinkOut = join(root, "out-symlink");
			mkdirSync(symlinkOut, { mode: 0o700 });
			symlinkSync(outsideDir, join(symlinkOut, "notes"));
			await expectStoreCode(
				exporter.extractThreadArchiveFile(validPath, symlinkOut),
				"extract_failed",
			);
			expect(readdirSync(outsideDir)).toEqual([]);

			const symlinkRoot = join(root, "symlink-root");
			symlinkSync(outsideDir, symlinkRoot);
			await expectStoreCode(
				exporter.extractThreadArchiveFile(validPath, symlinkRoot),
				"extract_failed",
			);
			expect(readdirSync(outsideDir)).toEqual([]);

			const symlinkArchive = join(root, "symlink.hudson-archive");
			symlinkSync(validPath, symlinkArchive);
			await expectStoreCode(
				exporter.extractThreadArchiveFile(symlinkArchive, join(root, "out-symlink-archive")),
				"invalid_container",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);

test(
	"GAP-039: uploaded hostile archive blobs (../, symlink, backslash, NUL, duplicate, >16 MiB) are rejected over the owner socket",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "hh-gap039-"));
		try {
			await using stack = new AsyncDisposableStack();
			const home = join(root, "host");
			const daemon = await startDaemon(stack, home);
			const call = openOwnerSocket(daemon.discovery);
			const identity = JSON.parse(await readFile(join(home, "identity.json"), "utf8")) as {
				readonly hostId: string;
				readonly signingPrivateKeyB64: string;
				readonly signingPublicJwk: {
					readonly kty: "EC";
					readonly crv: "P-256";
					readonly x: string;
					readonly y: string;
				};
			};
			const signingKey = base64UrlDecode(identity.signingPrivateKeyB64);
			const memberBody = encoder.encode('{"activeConversationId":1}');
			const memberSha = sha256Hex(memberBody);
			const validMeta = {
				name: "host-thread.json",
				kind: "metadata" as const,
				bytes: memberBody.byteLength,
				sha256: memberSha,
			};

			const uploadSignedHostile = async (
				members: ReadonlyArray<{
					readonly name: string;
					readonly kind: "database" | "blob" | "metadata";
					readonly bytes: number;
					readonly sha256: string;
				}>,
				bodies: ReadonlyArray<Uint8Array>,
				manifestLengthOverride?: number,
			) => {
				const bytes = frameRawArchive(
					signArchiveManifest(
						baseArchiveManifest(identity.hostId, members),
						identity.hostId,
						signingKey,
					),
					bodies,
					manifestLengthOverride,
				);
				return uploadArchiveBlob(call, bytes);
			};

			for (const badName of [
				"../escape.txt",
				"sub\\escape.txt",
				"sub\0file.txt",
				"thread.sqlite-wal",
				"activation-intent.json",
			] as const) {
				const body = encoder.encode("hostile");
				const blob = await uploadSignedHostile(
					[{ name: badName, kind: "metadata", bytes: body.byteLength, sha256: sha256Hex(body) }],
					[body],
				);
				await expectRefusalCode(call("thread.import", { blob }), "invalid");
			}
			expect(existsSync(join(root, "escape.txt"))).toBe(false);
			expect(existsSync(join(home, "escape.txt"))).toBe(false);

			const dupBlob = await uploadSignedHostile([validMeta, validMeta], [memberBody, memberBody]);
			await expectRefusalCode(call("thread.import", { blob: dupBlob }), "invalid");

			const oversizedBlob = await uploadSignedHostile(
				[validMeta],
				[memberBody],
				16 * 1024 * 1024 + 1,
			);
			await expectRefusalCode(call("thread.import", { blob: oversizedBlob }), "invalid");

			const signedValidBytes = frameRawArchive(
				signArchiveManifest(
					baseArchiveManifest(identity.hostId, [
						{
							name: "notes/info.json",
							kind: "metadata",
							bytes: memberBody.byteLength,
							sha256: memberSha,
						},
					]),
					identity.hostId,
					signingKey,
				),
				[memberBody],
			);
			const signedArchivePath = join(root, "signed-valid.hudson-archive");
			await writeFile(signedArchivePath, signedValidBytes, { mode: 0o600 });
			const outsideDir = join(root, "outside-symlink");
			mkdirSync(outsideDir, { mode: 0o700 });
			const symlinkExtract = join(root, "extract-symlink");
			mkdirSync(symlinkExtract, { mode: 0o700 });
			symlinkSync(outsideDir, join(symlinkExtract, "notes"));

			const exporter = makeMoveExportService();
			await expectStoreCode(
				exporter.extractThreadArchiveFile(signedArchivePath, symlinkExtract, {
					requireSourceSignature: true,
					verifySourceSigner: {
						signerId: identity.hostId,
						algorithm: "ES256",
						publicKey: identity.signingPublicJwk,
					},
				}),
				"extract_failed",
			);
			expect(readdirSync(outsideDir)).toEqual([]);

			const symlinkArchivePath = join(root, "linked.hudson-archive");
			symlinkSync(signedArchivePath, symlinkArchivePath);
			const cliSymlink = await hudson(home, ["thread", "import", symlinkArchivePath, "--json"]);
			expect(cliSymlink.code).not.toBe(0);
			expect(cliSymlink.stderr).not.toBe("");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 240_000 },
);
