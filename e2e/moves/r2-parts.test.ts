import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeMemoryR2Bucket, type R2BucketPort } from "@hudson/hub/storage";
import { base64UrlEncode, randomBytes, x25519Keygen } from "@hudson/protocol/crypto";
import { createAccount } from "../edge/admin.ts";
import { startControlPlane } from "../edge/control-plane.ts";
import { until } from "../executive/driver/host.ts";
import {
	opsThreadId,
	profileId,
	projectId,
	startMissionProject,
} from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

type Host = Awaited<ReturnType<typeof startMissionProject>>["hosts"][number];
type Upload = Awaited<ReturnType<R2BucketPort["createMultipartUpload"]>>;

const bytesOf = async (value: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer) =>
	value instanceof ReadableStream
		? new Uint8Array(await new Response(value).arrayBuffer())
		: value instanceof ArrayBuffer
			? new Uint8Array(value.slice(0))
			: Uint8Array.from(value);

function observedBucket() {
	const inner = makeMemoryR2Bucket();
	const written: Uint8Array[] = [];
	const deleted: string[] = [];
	const reads: number[] = [];
	const state = { corruptFrom: Number.POSITIVE_INFINITY, corrupted: 0 };
	const watch = (upload: Upload): Upload => ({
		...upload,
		async uploadPart(partNumber, value) {
			const bytes = await bytesOf(value);
			written.push(bytes);
			return upload.uploadPart(partNumber, bytes);
		},
	});
	const bucket: R2BucketPort = {
		...inner,
		async put(key, value, options) {
			const bytes = typeof value === "string" ? value : await bytesOf(value);
			if (typeof bytes !== "string") written.push(bytes);
			return inner.put(key, bytes, options);
		},
		async get(key, options) {
			const object = await inner.get(key, options);
			if (!object || !key.startsWith("blobs/")) return object;
			const offset = options?.range?.offset ?? 0;
			reads.push(offset);
			if (offset < state.corruptFrom) return object;
			state.corrupted++;
			const bytes = new Uint8Array(await object.arrayBuffer());
			bytes[bytes.length >> 1] = (bytes[bytes.length >> 1] ?? 0) ^ 0xff;
			return {
				...object,
				body: new Response(bytes).body as ReadableStream<Uint8Array>,
				arrayBuffer: async () => bytes.slice().buffer,
			};
		},
		async delete(key) {
			deleted.push(...(typeof key === "string" ? [key] : key));
			return inner.delete(key);
		},
		async createMultipartUpload(key, options) {
			return watch(await inner.createMultipartUpload(key, options));
		},
		resumeMultipartUpload(key, uploadId) {
			return watch(inner.resumeMultipartUpload(key, uploadId));
		},
	};
	return { bucket, written, deleted, reads, state };
}

const contains = (haystack: Uint8Array, needle: string | Uint8Array) =>
	Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).indexOf(
		typeof needle === "string" ? Buffer.from(needle) : Buffer.from(needle),
	) >= 0;

async function linkHost(owner: Awaited<ReturnType<typeof createAccount>>, host: Host) {
	const id = (await host.call("host.identity")) as {
		hostId: string;
		principalId: string;
		signingPublicJwk: object;
		kxPublicJwk: object;
	};
	const entry = await owner.admit({
		principalId: id.principalId,
		kind: "host",
		role: "host",
		name: `Host ${id.hostId.slice(-4)}`,
		sig: id.signingPublicJwk,
		kx: id.kxPublicJwk,
		nx: base64UrlEncode(x25519Keygen().publicKey),
		capabilities: [],
		notAfter: null,
		via: "pairing",
		hostId: id.hostId,
	});
	const res = await owner.call("POST", `/v1/accounts/${owner.account}/log`, { entries: [entry] });
	if (!res.ok) throw new Error(`host admission failed: ${await res.text()}`);
	return id;
}

test("a move to a host that cannot reach the source travels as encrypted R2 parts that the destination verifies before it adopts the thread", async () => {
	await using clean = new AsyncDisposableStack();
	const thread = "thr_01J9MANT000000000000000310";
	const r2 = observedBucket();
	const cp = await startControlPlane(clean, { BLOBS: r2.bucket });
	const owner = await createAccount(cp.origin);
	let answers = 0;
	const { endpoint } = startResponses(() => `Answer ${++answers} about the Nile.`);
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 3, undefined, projectId, {
		origin: cp.origin,
		account: owner.account,
	});
	const [home, source, destination] = project.hosts;
	if (!home || !source || !destination) throw new Error("Expected three hosts");
	for (const host of project.hosts) await linkHost(owner, host);

	const key = async (host: Host) =>
		((await host.call("host.identity")) as { signingPublicJwk: object }).signingPublicJwk;
	await destination.call("mission.network.configure", {
		projectId,
		profileId,
		homeHostId: home.hostId,
		ops: { threadId: opsThreadId, hostId: home.hostId, epoch: 1 },
		peers: [
			{
				hostId: home.hostId,
				publicKey: await key(home),
				socketPath: join(home.home, "mission.sock"),
			},
			{ hostId: source.hostId, publicKey: await key(source), bridge: true },
		],
	});

	await source.call("thread.create", {
		threadId: thread,
		projectId,
		title: "Field notes on rivers",
		inferenceProfileId: profileId,
	});
	await source.call("thread.submit", { threadId: thread, text: "Which river is longest?" });
	const before = await until(async () => {
		const page = (await source
			.call("thread.entries", { thread, conversation: "active", bodies: "full" })
			.catch(() => undefined)) as { entries: { id: number; kind: string }[] } | undefined;
		return page?.entries.some((e) => e.kind === "assistant") ? page.entries : undefined;
	}, 30000);

	const marker = "FIELD-NOTES-PLAINTEXT-MARKER-the-white-and-blue-nile-meet-at-khartoum";
	const notes = randomBytes(9 * 1024 * 1024);
	for (const at of [0, 4 * 1024 * 1024, notes.length - marker.length])
		notes.set(new TextEncoder().encode(marker), at);
	const sourceDir = (
		(await source.call("thread.get", { threadId: thread })).thread as {
			directory_path: string;
		}
	).directory_path;
	await mkdir(join(sourceDir, "workspace"), { recursive: true, mode: 0o700 });
	await writeFile(join(sourceDir, "workspace", "nile-field-notes.bin"), notes, { mode: 0o600 });

	r2.state.corruptFrom = 1;
	const migrationId = Bun.randomUUIDv7();
	await source.call("thread.move", { threadId: thread, toHostId: destination.hostId, migrationId });

	const refused = await until(async () => {
		const status = (await source.call("move.status", { migrationId }).catch(() => undefined)) as
			| { migrations: { phase: string; last_error: string | null }[] }
			| undefined;
		const row = status?.migrations[0];
		return r2.state.corrupted >= 2 && row?.last_error ? row : undefined;
	}, 60000);
	expect(refused.phase).toBe("sending");
	await expect(destination.call("thread.get", { threadId: thread })).rejects.toThrow();
	expect((await source.call("thread.get", { threadId: thread })).thread).toMatchObject({
		placement_state: "migrating_out",
		placement_epoch: 1,
	});
	expect(r2.reads.filter((offset) => offset === 0)).toHaveLength(1);

	r2.state.corruptFrom = Number.POSITIVE_INFINITY;
	await until(async () => {
		const status = (await source.call("move.status", { migrationId }).catch(() => undefined)) as
			| { migrations: { phase: string }[] }
			| undefined;
		return status?.migrations[0]?.phase === "complete" ? true : undefined;
	}, 60000);

	const moved = (await destination.call("thread.get", { threadId: thread })).thread as {
		host_id: string;
		placement_epoch: number;
		placement_state: string;
		directory_path: string;
	};
	expect(moved).toMatchObject({
		host_id: destination.hostId,
		placement_epoch: 2,
		placement_state: "here",
	});
	expect((await source.call("thread.get", { threadId: thread })).thread).toMatchObject({
		placement_state: "moved",
		moved_to_host_id: destination.hostId,
	});
	const after = (await destination.call("thread.entries", {
		thread,
		conversation: "active",
		bodies: "full",
	})) as { entries: { id: number; kind: string }[] };
	expect(after.entries.slice(0, before.length)).toEqual(before);
	const carried = new Uint8Array(
		await Bun.file(join(moved.directory_path, "workspace", "nile-field-notes.bin")).arrayBuffer(),
	);
	expect(Buffer.from(carried).equals(Buffer.from(notes))).toBe(true);

	expect(cp.requests().some((r) => /^PUT \/v1\/blobs\/blb_[^/]+\/parts\/1$/u.test(r))).toBe(true);
	expect(cp.requests().filter((r) => /^GET \/v1\/blobs\/blb_/u.test(r)).length).toBeGreaterThan(2);
	expect(r2.written.length).toBeGreaterThanOrEqual(2);
	const stored = r2.written.reduce((n, part) => n + part.length, 0);
	expect(stored).toBeGreaterThan(notes.length);
	for (const part of r2.written) {
		expect(contains(part, marker)).toBe(false);
		expect(contains(part, notes.subarray(1024, 1088))).toBe(false);
		expect(contains(part, "nile-field-notes.bin")).toBe(false);
		expect(contains(part, thread)).toBe(false);
		expect(contains(part, "Which river is longest?")).toBe(false);
		expect(contains(part, "hudson.snapshot-container")).toBe(false);
	}
	await until(
		async () =>
			r2.deleted.some((k) => k.startsWith(`blobs/${owner.account}/blb_`)) ? true : undefined,
		15000,
	);
}, 180000);
