import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { executive } from "../driver/executive.ts";
import { until } from "../driver/host.ts";
import { frontThreadId, installFront, profileId, projectId } from "../driver/mission.ts";

async function openLocalRoom(clean: AsyncDisposableStack, home: string, threadId: string) {
	const out = await mkdtemp(join(tmpdir(), "hh-plan036-web-"));
	clean.defer(() => rm(out, { recursive: true, force: true }));
	const room = await serveOwnerRoom({ home, threadId, assets: await buildWebApp(out) });
	clean.defer(() => room.close());
	const parsed = new URL(room.url);
	const origin = parsed.origin;
	const nonce = new URLSearchParams(parsed.hash.slice(1)).get("room") ?? "";
	const opened = await fetch(`${origin}/room/open`, {
		method: "POST",
		headers: { authorization: `Bearer ${nonce}`, origin },
	});
	expect(opened.status).toBe(200);
	const { session } = (await opened.json()) as { session: string };
	const fetchRoom = (path: string, init: RequestInit = {}) => {
		const reqHeaders = new Headers(init.headers);
		reqHeaders.set("authorization", `Bearer ${session}`);
		if ((init.method ?? "GET").toUpperCase() === "POST" && !reqHeaders.has("origin")) {
			reqHeaders.set("origin", origin);
		}
		return fetch(`${origin}${path}`, { ...init, headers: reqHeaders });
	};
	return { room, origin, session, fetchRoom };
}

test("Plan 036 read-only executive room ops, room_log, and cursor-paged room_briefings succeed end-to-end", async () => {
	await using stack = new AsyncDisposableStack();
	const p = await executive(stack, { script: async () => "Ready." });
	await installFront(p.home, projectId);
	const roomSeat = { thread: frontThreadId, host: p.home.hostId, epoch: 1, generation: 1 };

	const savedHit = await p.submit(frontThreadId, "Seed wiki source note for plan 036");
	const savedEntry = await p.save("wiki-seed-036", "Plan 036 wiki text", [savedHit.span]);
	expect(savedEntry.status).toBe("applied");

	expect(
		(await p.op("room_bind", { thread: frontThreadId, host: p.home.hostId, epoch: 1 })).status,
	).toBe("applied");
	expect((await p.op("room_log_access", { roomSeat, thread: frontThreadId })).status).toBe(
		"applied",
	);
	expect(
		(
			await p.op("room_log", {
				roomSeat,
				thread: frontThreadId,
				offset: 0,
				charOffset: 0,
			})
		).status,
	).toBe("applied");
	expect((await p.op("room_backstage", { roomSeat, offset: 0 })).status).toBe("applied");
	expect((await p.op("room_wiki", { roomSeat, id: "wiki-seed-036", offset: 0 })).status).toBe(
		"applied",
	);
	await expect(
		p.op("room_proof", { roomSeat, id: "missing-proof-036", offset: 0 }),
	).rejects.toThrow();
	expect((await p.op("room_setup_state", { roomSeat })).status).toBe("applied");
	expect((await p.op("signal_ledger", {})).status).toBe("applied");
	expect((await p.op("investigator_status", {})).status).toBe("applied");
	expect((await p.op("guest_tracker", { source: "nonexistent-src" })).status).toBe("applied");
	expect((await p.op("room_briefings", { roomSeat, cursor: { head: 0, cursor: 0 } })).status).toBe(
		"applied",
	);
}, 60000);

test("Plan 036 attestMemoryChange attests 3 spans in one thread and rejects unauthorized callers", async () => {
	await using stack = new AsyncDisposableStack();
	const p = await executive(stack, { script: async () => "Ready." });
	await installFront(p.home, projectId);

	const hit1 = await p.submit(frontThreadId, "First attested fact alpha-one");
	const hit2 = await p.submit(frontThreadId, "Second attested fact beta-two");
	const hit3 = await p.submit(frontThreadId, "Third attested fact gamma-three");

	const res = await p.save("batched-origins-036", "Combined 3-span memory", [
		hit1.span,
		hit2.span,
		hit3.span,
	]);
	expect(res.status).toBe("applied");

	await expect(
		p.op(
			"history_read",
			{ threadId: frontThreadId, entryId: hit1.span.entryId },
			"not-a-valid-grant-token",
		),
	).rejects.toThrow();

	const altManager = "thr_01J9MANT000000000000000097";
	await p.home.call("thread.create", {
		threadId: altManager,
		kind: "project",
		role: "project-manager",
		projectId,
		inferenceProfileId: profileId,
	});
	const managerToken = await p.grant({
		role: "manager",
		threadId: altManager,
		expectedGeneration: 1,
		placement: { hostId: p.home.hostId, epoch: 1 },
		audience: ["owner"],
	});
	const revoked = await p.op("executive_principal_revoke", {
		seatId: `manager:${projectId}`,
		generation: 2,
	});
	expect(revoked.status).toBe("applied");

	await expect(
		p.op("history_read", { threadId: frontThreadId, entryId: hit1.span.entryId }, managerToken),
	).rejects.toThrow();
}, 60000);

test("Plan 036 owner-room invalidates seatHolds cache on home:<scope> revocation, wakes placedSubmission, and batches watches", async () => {
	await using stack = new AsyncDisposableStack();
	const p = await executive(stack, { script: async () => "Acknowledged." });
	await installFront(p.home, projectId);

	const keys = generateKeyPairSync("ed25519");
	const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url");

	for (const [source, guest, occ] of [
		["rsvp-alpha", "alice@example.test", "occ-alpha-1"],
		["rsvp-beta", "bob@example.test", "occ-beta-1"],
	] as const) {
		const prof = await p.result<{ profileDigest: string }>("signal_profile", {
			source,
			ingress: "mcp",
			audience: ["owner"],
			quietThrough: 1,
			digestThrough: 2,
			digestAnchorMs: 0,
			cadenceMs: 60000,
			reason: "Track RSVPs",
			options: ["Accept", "Decline"],
			recommendation: "Accept",
		});
		await p.op("room_source", { source, publicKey });
		const signal = {
			source,
			profileDigest: prof.profileDigest,
			id: occ,
			fingerprint: source,
			severity: 1 as const,
			class: "event" as const,
			subject: `Invite ${guest}`,
			guest: { id: guest, observedMs: Date.now(), status: "accepted" as const },
		};
		await p.op("room_signal", {
			signal,
			signature: sign(
				null,
				Buffer.from(canonicalJson([projectId, signal])),
				keys.privateKey,
			).toString("base64url"),
		});
	}

	const room = await openLocalRoom(stack, p.home.home, frontThreadId);

	const watchesRes = await room.fetchRoom("/room/watches");
	expect(watchesRes.status).toBe(200);
	const watchesJson = (await watchesRes.json()) as {
		guests: { source: string; guest: string; status: string }[];
		ledger: unknown[];
	};
	expect(watchesJson.guests).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				source: "rsvp-alpha",
				guest: "alice@example.test",
				status: "accepted",
			}),
			expect.objectContaining({
				source: "rsvp-beta",
				guest: "bob@example.test",
				status: "accepted",
			}),
		]),
	);

	const submitRes = await room.fetchRoom("/room/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: `req-plan036-${Bun.randomUUIDv7()}`,
			thread: frontThreadId,
			content: [{ type: "text", text: "Wake placedSubmission on thread event" }],
			whenBusy: "queue",
		}),
	});
	expect(submitRes.status).toBe(200);
	const submitJson = (await submitRes.json()) as { submission?: { entryId: number } };
	expect(submitJson.submission?.entryId).toBeGreaterThan(0);

	expect((await room.fetchRoom("/room/info")).status).toBe(200);
	expect((await room.fetchRoom("/room/info")).status).toBe(200);

	const revoke = await p.op("executive_principal_revoke", {
		seatId: `manager:${projectId}`,
		generation: 1,
	});
	expect(revoke.status).toBe("applied");

	await until(async () => {
		const info = await room.fetchRoom("/room/info");
		return info.status === 403 ? true : undefined;
	}, 2000);

	const eventsRes = await room.fetchRoom("/room/events?after=0");
	expect(eventsRes.status).toBe(403);
}, 90000);

test("Plan 037 /room/memory paginates <=12 batches up to 100 and /room/events omits state and threads on pure transcript wakes", async () => {
	await using stack = new AsyncDisposableStack();
	const p = await executive(stack, { script: async () => "Ready." });
	await installFront(p.home, projectId);
	const hit = await p.submit(frontThreadId, "Seed span for plan 037 memory pagination");
	for (let i = 0; i < 15; i += 1) {
		const saved = await p.save(`mem-037-${String(i).padStart(2, "0")}`, `Saved memory item ${i}`, [
			hit.span,
		]);
		expect(saved.status).toBe("applied");
	}

	const room = await openLocalRoom(stack, p.home.home, frontThreadId);

	const fullPageRes = await room.fetchRoom("/room/memory?offset=0&limit=50");
	expect(fullPageRes.status).toBe(200);
	const fullPage = (await fullPageRes.json()) as {
		hits: { entryId: string }[];
		hasMore: boolean;
	};
	expect(fullPage.hits.length).toBe(15);
	expect(fullPage.hasMore).toBe(false);

	const page5Res = await room.fetchRoom("/room/memory?offset=0&limit=5");
	expect(page5Res.status).toBe(200);
	const page5 = (await page5Res.json()) as { hits: { entryId: string }[]; hasMore: boolean };
	expect(page5.hits.length).toBe(5);
	expect(page5.hasMore).toBe(true);

	const clampMinRes = await room.fetchRoom("/room/memory?offset=0&limit=0");
	expect(clampMinRes.status).toBe(200);
	const clampMin = (await clampMinRes.json()) as { hits: unknown[]; hasMore: boolean };
	expect(clampMin.hits.length).toBe(1);
	expect(clampMin.hasMore).toBe(true);

	const clampMaxRes = await room.fetchRoom("/room/memory?offset=0&limit=500");
	expect(clampMaxRes.status).toBe(200);
	const clampMax = (await clampMaxRes.json()) as { hits: unknown[]; hasMore: boolean };
	expect(clampMax.hits.length).toBe(15);
	expect(clampMax.hasMore).toBe(false);

	expect((await room.fetchRoom("/room/memory?offset=-1")).status).toBe(400);
	expect((await room.fetchRoom("/room/memory?limit=notanumber")).status).toBe(400);

	interface Reply {
		after: number;
		state?: unknown;
		stateDigest?: string;
		home?: string;
		threads?: unknown[];
		threadsDigest?: string;
	}
	const follow = async (seen: Partial<Reply>): Promise<Partial<Reply>> => {
		const known = new URLSearchParams({ after: String(seen.after ?? 0) });
		if (seen.stateDigest) known.set("state", seen.stateDigest);
		if (seen.home) known.set("home", seen.home);
		if (seen.threadsDigest) known.set("threads", seen.threadsDigest);
		const res = await room.fetchRoom(`/room/events?${known}`);
		expect(res.status).toBe(200);
		const next = { ...seen, ...((await res.json()) as Partial<Reply>) };
		return next.state && next.home && next.threads ? next : follow(next);
	};
	const initial = await follow({});
	expect(initial.state).toBeDefined();
	expect(initial.stateDigest).toBeDefined();
	expect(initial.home).toBeDefined();
	expect(Array.isArray(initial.threads)).toBe(true);
	expect(initial.threadsDigest).toBeDefined();

	const pollPromise = room.fetchRoom(
		`/room/events?after=${initial.after}&state=${encodeURIComponent(initial.stateDigest ?? "")}&home=${encodeURIComponent(initial.home ?? "")}&threads=${encodeURIComponent(initial.threadsDigest ?? "")}`,
	);
	await new Promise((r) => setTimeout(r, 40));
	const submitRes = await room.fetchRoom("/room/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			requestId: `req-plan037-${Bun.randomUUIDv7()}`,
			thread: frontThreadId,
			content: [{ type: "text", text: "Transcript-only delta wake" }],
			whenBusy: "queue",
		}),
	});
	expect(submitRes.status).toBe(200);

	const deltaRes = await pollPromise;
	expect(deltaRes.status).toBe(200);
	const delta = (await deltaRes.json()) as Record<string, unknown>;
	expect(Array.isArray(delta.rows) && delta.rows.length > 0).toBe(true);
	expect("state" in delta).toBe(false);
	expect("threads" in delta).toBe(false);
	expect("home" in delta).toBe(false);

	const revoke = await p.op("executive_principal_revoke", {
		seatId: `manager:${projectId}`,
		generation: 1,
	});
	expect(revoke.status).toBe("applied");
	await until(async () => {
		const res = await room.fetchRoom("/room/events?after=0");
		return res.status === 403 ? true : undefined;
	}, 2000);
}, 90000);

test("Plan 037 /room/memory returns all multi-byte UTF-8 entries across 30KB memory_read caps with accurate hasMore", async () => {
	await using stack = new AsyncDisposableStack();
	const p = await executive(stack, { script: async () => "Ready." });
	await installFront(p.home, projectId);
	const hit = await p.submit(frontThreadId, "Seed span for multi-byte UTF-8 memory cap");
	const emojiSubject = "🚀".repeat(500);
	const emojiText = "🚀".repeat(505);
	for (let i = 0; i < 10; i += 1) {
		const saved = await p.save(`utf8-${String(i).padStart(2, "0")}-${emojiSubject}`, emojiText, [
			hit.span,
		]);
		expect(saved.status).toBe("applied");
	}

	const room = await openLocalRoom(stack, p.home.home, frontThreadId);

	const allRes = await room.fetchRoom("/room/memory?offset=0&limit=50");
	expect(allRes.status).toBe(200);
	const allBody = (await allRes.json()) as {
		hits: { entryId: string; subject: string }[];
		hasMore: boolean;
	};
	expect(allBody.hits.length).toBe(10);
	expect(allBody.hasMore).toBe(false);
	for (let i = 0; i < 10; i += 1) {
		const prefix = `utf8-${String(i).padStart(2, "0")}-`;
		expect(allBody.hits.some((entry) => entry.subject.startsWith(prefix))).toBe(true);
	}

	const first6Res = await room.fetchRoom("/room/memory?offset=0&limit=6");
	expect(first6Res.status).toBe(200);
	const first6 = (await first6Res.json()) as { hits: unknown[]; hasMore: boolean };
	expect(first6.hits.length).toBe(6);
	expect(first6.hasMore).toBe(true);

	const restRes = await room.fetchRoom("/room/memory?offset=6&limit=50");
	expect(restRes.status).toBe(200);
	const rest = (await restRes.json()) as { hits: unknown[]; hasMore: boolean };
	expect(rest.hits.length).toBe(4);
	expect(rest.hasMore).toBe(false);
}, 90000);
