import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { computeTokenId } from "@hudson/inference/credstore";
import { sealGrant } from "@hudson/inference/lease";
import type { P256PublicJwk } from "@hudson/protocol/crypto";
import { CredentialLeaseId, HostId, InferenceProfileId, PrincipalId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId } from "../executive/driver/mission.ts";
import { installDoubles } from "./doubles.ts";

const IMAGE = `registry.example/hudson-guest@sha256:${"d".repeat(64)}`;
const FAMILIES = ["gpt-5.2-codex", "gpt-5-mini", "gpt-5.2-pro"] as const;

function startRecordingResponses(allowedTokens: ReadonlySet<string>) {
	const seenAuth: string[] = [];
	const requests: string[] = [];
	const endpoint = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const auth = req.headers.get("authorization") ?? "";
			const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
			if (!allowedTokens.has(token)) return new Response(null, { status: 403 });
			if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models"))
				return Response.json({
					models: FAMILIES.map((slug) => ({ slug, display_name: slug, visibility: "list" })),
				});
			seenAuth.push(auth);
			const body = await req.text();
			requests.push(body);
			const id = `resp_${requests.length}`;
			const text = `Guest answer ${requests.length}.`;
			const response = { id, model: "gpt-5.2-codex" };
			const events = [
				{ type: "response.created", response },
				{ type: "response.output_text.delta", output_index: 0, delta: text },
				{
					type: "response.completed",
					response: {
						...response,
						status: "completed",
						output: [{ type: "message", content: [{ type: "output_text", text }] }],
						usage: {
							input_tokens: 40,
							output_tokens: 10,
							input_tokens_details: { cached_tokens: 0 },
							output_tokens_details: { reasoning_tokens: 0 },
						},
					},
				},
			];
			return new Response(
				events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	return { endpoint, requests, seenAuth };
}

async function fileContains(dir: string, needle: string): Promise<boolean> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (await fileContains(path, needle)) return true;
			continue;
		}
		if (!entry.isFile()) continue;
		const content = await readFile(path).catch(() => undefined);
		if (content?.includes(needle)) return true;
	}
	return false;
}

test("IN-4 / SYS-30: authority host lends, renews, and revokes HPKE-sealed credentials to an enrolled container guest", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const allowed = new Set(["local-executive-fixture", "leased-gen2-token"]);
	const { endpoint, requests, seenAuth } = startRecordingResponses(allowed);
	clean.defer(() => endpoint.stop(true));

	const parent = await startHost(endpoint.url.origin);
	clean.defer(parent.stop);

	const box = await parent.call("container.create", {
		name: "lease-lab",
		engine: "docker",
		image: IMAGE,
	});
	const id = String(box.containerHostId);
	const guest = await until(async () => {
		const detail = await parent.call("host.detail", { host: id }).catch(() => undefined);
		const facts = detail?.facts as Record<string, unknown> | undefined;
		return detail?.state === "ready" && facts?.enrolment && facts?.kxPublicJwk ? detail : undefined;
	}, 45_000);
	const facts = guest.facts as {
		readonly enrolment: {
			readonly epoch: number;
			readonly principalId: string;
			readonly expiresAtMs: number;
		};
		readonly kxPublicJwk: P256PublicJwk;
	};
	const route = doubles.viaProxy(parent.home, id);

	await expect(
		route("inference.profile.borrow", {
			profileId,
			authorityHostId: "host_aaaaaaaaaaaaaaaaaaaaaaaaaa",
			endpoint: endpoint.url.origin,
		}),
	).rejects.toThrow(/holds no current enrolment/u);

	const unborrowedGrant = await Effect.runPromise(
		sealGrant({
			leaseId: Schema.decodeUnknownSync(CredentialLeaseId)("cl_01J9MANT000000000000000A00"),
			hostId: Schema.decodeUnknownSync(HostId)(parent.hostId),
			recipientId: Schema.decodeUnknownSync(PrincipalId)(facts.enrolment.principalId),
			profileId: Schema.decodeUnknownSync(InferenceProfileId)(profileId),
			placementEpoch: facts.enrolment.epoch,
			recipientPublicKey: facts.kxPublicJwk,
			accessToken: "local-executive-fixture",
			generation: 1,
			expiresAtMs: Date.now() + 600_000,
			nowMs: Date.now(),
		}),
	);
	await expect(
		route("credential.lease.install", {
			custodianHostId: parent.hostId,
			grant: unborrowedGrant as unknown as Record<string, unknown>,
		}),
	).rejects.toThrow(/has not borrowed/u);

	const threadId = "thr_01J9MANT000000000000000E70";
	const placed = await parent.call("thread.create", {
		threadId,
		title: "Leased container turn",
		inferenceProfileId: profileId,
		placement: { host: id },
	});
	expect(placed.hostId).toBe(guest.hostId);

	const initialLeases = (await route("credential.lease.list", {})) as {
		leases: {
			profileId: string;
			leaseId: string;
			admission: string;
			availability: string;
			generation: number;
			tokenId: string | null;
			remainingMonotonicMs: number;
		}[];
	};
	expect(initialLeases.leases).toHaveLength(1);
	const [leased] = initialLeases.leases;
	if (!leased) throw new Error("Expected initial credential lease");
	expect(leased).toMatchObject({
		profileId,
		admission: "ok",
		availability: "available",
		generation: 1,
		tokenId: "0000000000000001",
	});
	expect(leased.remainingMonotonicMs).toBeGreaterThan(60_000);

	const guestProfiles = (await route("inference.profiles.list", {})) as {
		profiles: { profileId: string; role: string; connection: string }[];
	};
	expect(guestProfiles.profiles.find((p) => p.profileId === profileId)).toMatchObject({
		role: "lessee",
		connection: "connected",
	});

	await route("thread.submit", { threadId, text: "First leased turn." });
	await until(async () => {
		const page = await route("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		});
		return JSON.stringify(page).includes("Guest answer 1.") ? true : undefined;
	}, 45_000);
	expect(seenAuth).toContain("Bearer local-executive-fixture");

	const guestVolume = join(doubles.dir, "volumes", `hudson-${id}-home`);
	expect(await fileContains(guestVolume, "local-executive-fixture")).toBe(false);

	const acquired = (await parent.call("credential.lease.acquire", {
		lease: leased.leaseId,
		profileId,
		reason: "expiring",
		threads: [threadId],
	})) as {
		type: string;
		lease: string;
		generation: number;
		enc: string;
		sealed: string;
		aad: {
			lessee: string;
			lease: string;
			profileId: string;
			generation: number;
			expiresInS: number;
		};
	};
	expect(acquired).toMatchObject({
		type: "grant",
		lease: leased.leaseId,
		generation: 2,
		aad: {
			lessee: facts.enrolment.principalId,
			lease: leased.leaseId,
			profileId,
			generation: 2,
		},
	});
	expect(acquired.enc.length).toBe(87);

	const renewedGrant = await Effect.runPromise(
		sealGrant({
			leaseId: Schema.decodeUnknownSync(CredentialLeaseId)(leased.leaseId),
			hostId: Schema.decodeUnknownSync(HostId)(parent.hostId),
			recipientId: Schema.decodeUnknownSync(PrincipalId)(facts.enrolment.principalId),
			profileId: Schema.decodeUnknownSync(InferenceProfileId)(profileId),
			placementEpoch: facts.enrolment.epoch,
			recipientPublicKey: facts.kxPublicJwk,
			accessToken: "leased-gen2-token",
			generation: 2,
			expiresAtMs: Date.now() + 900_000,
			nowMs: Date.now(),
		}),
	);
	const installedGen2 = await route("credential.lease.install", {
		custodianHostId: parent.hostId,
		grant: renewedGrant as unknown as Record<string, unknown>,
	});
	expect(installedGen2).toMatchObject({
		leaseId: leased.leaseId,
		profileId,
		generation: 2,
		tokenId: computeTokenId("leased-gen2-token"),
		admission: "ok",
		availability: "available",
	});

	const staleGen1 = await Effect.runPromise(
		sealGrant({
			leaseId: Schema.decodeUnknownSync(CredentialLeaseId)(leased.leaseId),
			hostId: Schema.decodeUnknownSync(HostId)(parent.hostId),
			recipientId: Schema.decodeUnknownSync(PrincipalId)(facts.enrolment.principalId),
			profileId: Schema.decodeUnknownSync(InferenceProfileId)(profileId),
			placementEpoch: facts.enrolment.epoch,
			recipientPublicKey: facts.kxPublicJwk,
			accessToken: "local-executive-fixture",
			generation: 1,
			expiresAtMs: Date.now() + 900_000,
			nowMs: Date.now(),
		}),
	);
	await expect(
		route("credential.lease.install", {
			custodianHostId: parent.hostId,
			grant: staleGen1 as unknown as Record<string, unknown>,
		}),
	).rejects.toThrow(/not strictly greater than 2/u);

	await route("thread.submit", { threadId, text: "Second leased turn after renewal." });
	await until(async () => {
		const page = await route("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		});
		return JSON.stringify(page).includes("Guest answer 2.") ? true : undefined;
	}, 45_000);
	expect(seenAuth).toContain("Bearer leased-gen2-token");
	expect(await fileContains(guestVolume, "leased-gen2-token")).toBe(false);

	await parent.call("inference.signout", { profileId, scope: "host" });

	await until(async () => {
		const listed = (await route("credential.lease.list", {})) as { leases: unknown[] };
		return listed.leases.length === 0 ? true : undefined;
	}, 15_000);

	const afterRevokeProfiles = (await route("inference.profiles.list", {})) as {
		profiles: { profileId: string; connection: string }[];
	};
	expect(afterRevokeProfiles.profiles.find((p) => p.profileId === profileId)).toMatchObject({
		connection: "disconnected",
	});

	const replayAfterRevoke = await Effect.runPromise(
		sealGrant({
			leaseId: Schema.decodeUnknownSync(CredentialLeaseId)(leased.leaseId),
			hostId: Schema.decodeUnknownSync(HostId)(parent.hostId),
			recipientId: Schema.decodeUnknownSync(PrincipalId)(facts.enrolment.principalId),
			profileId: Schema.decodeUnknownSync(InferenceProfileId)(profileId),
			placementEpoch: facts.enrolment.epoch,
			recipientPublicKey: facts.kxPublicJwk,
			accessToken: "leased-gen2-token",
			generation: 3,
			expiresAtMs: Date.now() + 900_000,
			nowMs: Date.now(),
		}),
	);
	await expect(
		route("credential.lease.install", {
			custodianHostId: parent.hostId,
			grant: replayAfterRevoke as unknown as Record<string, unknown>,
		}),
	).rejects.toThrow(/revoked/u);

	expect(
		await parent.call("credential.lease.acquire", {
			lease: leased.leaseId,
			profileId,
			reason: "expiring",
			threads: [threadId],
		}),
	).toMatchObject({
		type: "denied",
		lease: leased.leaseId,
		code: "revoked",
	});

	const countBefore = requests.length;
	await route("thread.submit", { threadId, text: "Must be fenced after signout." });
	await Bun.sleep(250);
	expect(requests.length).toBe(countBefore);
}, 240_000);
