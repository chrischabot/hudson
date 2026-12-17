import { expect, test } from "bun:test";
import { inflateRawSync } from "node:zlib";
import { base64UrlDecode } from "@hudson/protocol/crypto";
import { until } from "../executive/driver/host.ts";
import {
	frontThreadId,
	installFront,
	projectId,
	startMissionProject,
} from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

function unzip(bytes: Uint8Array): Map<string, string> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let eocd = bytes.length - 22;
	while (view.getUint32(eocd, true) !== 0x06054b50) eocd -= 1;
	const count = view.getUint16(eocd + 10, true);
	let at = view.getUint32(eocd + 16, true);
	const members = new Map<string, string>();
	for (let i = 0; i < count; i += 1) {
		const method = view.getUint16(at + 10, true);
		const size = view.getUint32(at + 20, true);
		const nameLength = view.getUint16(at + 28, true);
		const skip = nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
		const local = view.getUint32(at + 42, true);
		const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
		const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
		const data = bytes.subarray(start, start + size);
		members.set(name, new TextDecoder().decode(method === 8 ? inflateRawSync(data) : data));
		at += 46 + skip;
	}
	return members;
}

test("a bug report taken mid-turn carries the live runner's and the daemon's debug rings, and the turn still commits", async () => {
	await using clean = new AsyncDisposableStack();
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const provider = startResponses(async (body) => {
		const raw = JSON.stringify(body);
		if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Ring" });
		if (!raw.includes("Check the release checklist")) return "NO_REPLY";
		if (raw.includes("function_call_output")) return "The release checklist is complete.";
		held.resolve();
		await release.promise;
		return [{ name: "project_snapshot", id: "snapshot", args: {} }];
	});
	clean.defer(() => provider.endpoint.stop(true));
	const { home } = await startMissionProject(clean, provider.endpoint.url.origin, 1);
	const thread = await installFront(home, projectId);
	await home.call("thread.submit", { thread, text: "Check the release checklist" });
	await held.promise;

	const created = (await home.call("diagnostics.bundle.create", { thread })) as {
		id: string;
		archiveBytes: number;
	};
	const parts: Uint8Array[] = [];
	let offset = 0;
	while (offset < created.archiveBytes) {
		const chunk = (await home.call("diagnostics.bundle.read", { id: created.id, offset })) as {
			dataBase64Url: string;
		};
		const bytes = base64UrlDecode(chunk.dataBase64Url);
		if (bytes.byteLength === 0) break;
		parts.push(bytes);
		offset += bytes.byteLength;
	}
	const archive = new Uint8Array(offset);
	let at = 0;
	for (const part of parts) {
		archive.set(part, at);
		at += part.byteLength;
	}
	release.resolve();
	const members = unzip(archive);
	const runnerRing = members.get(`logs/${frontThreadId}-ring.jsonl`);
	expect(runnerRing).toBeDefined();
	const records = (runnerRing ?? "")
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as { msg?: string; lvl?: string; thread?: string });
	expect(records).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ msg: "model.request", lvl: "DEBUG", thread: frontThreadId }),
		]),
	);
	expect(members.has("logs/daemon-ring.jsonl")).toBe(true);
	const manifest = JSON.parse(members.get("manifest.json") ?? "{}") as {
		unavailable?: string[];
	};
	expect(manifest.unavailable ?? []).not.toContain(`logs/${frontThreadId}-ring.jsonl`);

	await until(async () => {
		const reply = (await home.call("thread.get", { threadId: thread })) as {
			thread: { status?: string };
		};
		return provider.requests.some((r) => r.includes("snapshot")) &&
			reply.thread.status !== "running"
			? true
			: undefined;
	}, 30000);
}, 120000);
