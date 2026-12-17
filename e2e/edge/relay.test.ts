import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TransportError } from "@hudson/client";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { dialHubSsp, makeHubMailbox } from "@hudson/platform/ssp-hub";
import {
	base64UrlDecode,
	type P256PublicJwk,
	p256Keygen,
	x25519Keygen,
} from "@hudson/protocol/crypto";
import { hubBinaryKinds } from "@hudson/protocol/hub";
import * as Effect from "effect/Effect";
import { createAccount } from "./admin.ts";
import { hudson, startDaemon, waitFor } from "./cli.ts";
import { startControlPlane } from "./control-plane.ts";
import { sspCall } from "./ssp.ts";

type Owner = Awaited<ReturnType<typeof createAccount>>;

async function enrolledHost(stack: AsyncDisposableStack) {
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const home = await mkdtemp(join(tmpdir(), "hh-edge-relay-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	const config = JSON.parse(joined.stdout) as { hostId: string; hostPrincipalId: string };
	const entries = await owner.refreshLog();
	const record = entries
		.map((e) => (e as unknown as { body: Record<string, unknown> }).body)
		.find((b) => b.principalId === config.hostPrincipalId) as { nx: string; kx: P256PublicJwk };
	return {
		cp,
		owner,
		home,
		hostId: config.hostId,
		hostNx: base64UrlDecode(record.nx),
		hostKx: record.kx,
	};
}

function ticketFor(owner: Owner) {
	return () =>
		Effect.tryPromise({
			try: async () => {
				const res = await owner.call("POST", "/v1/hub/ticket");
				return ((await res.json()) as { ticket: string }).ticket;
			},
			catch: (error) =>
				new TransportError({
					code: "dial_failed",
					message: String(error),
					retryable: true,
					carrier: "hub",
				}),
		});
}

const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: false }).decode(bytes);

test("UJ-07: a phone reaches its host through the hub over Noise, and mail queued while the host is offline lands when it returns", async () => {
	await using stack = new AsyncDisposableStack();
	const { cp, owner, home, hostId, hostNx, hostKx } = await enrolledHost(stack);
	const device = {
		account: owner.account,
		principalId: owner.admin.principalId,
		sigPrivateKey: owner.admin.sig.privateKey,
		noise: owner.admin.noise,
	};

	const first = await startDaemon(stack, home);
	const threadId = Bun.randomUUIDv7();
	await openOwnerSocket(first.discovery)("thread.create", { threadId, title: "Phone relay" });

	const dial = dialHubSsp({
		origin: cp.origin,
		device,
		ticket: ticketFor(owner),
		hostNoiseKey: () => Effect.succeed(hostNx),
	});
	const candidate = { carrier: "hub" as const, address: cp.origin, hostId };
	const channel = await waitFor(
		() =>
			Effect.runPromise(
				dial(candidate, new AbortController().signal).pipe(Effect.orElseSucceed(() => undefined)),
			),
		30_000,
	);
	const relayed = await sspCall(channel, "thread.get", { threadId });
	channel.close();
	expect(relayed).toMatchObject({ thread: { thread_id: threadId, title: "Phone relay" } });

	const imposter = await Effect.runPromise(
		dialHubSsp({
			origin: cp.origin,
			device: { ...device, noise: x25519Keygen() },
			ticket: ticketFor(owner),
			hostNoiseKey: () => Effect.succeed(hostNx),
		})(candidate, new AbortController().signal).pipe(Effect.flip),
	);
	expect(imposter.message).toContain("closed");

	const relayFrames = cp.frames(owner.account).filter((f) => f[0] === hubBinaryKinds.DATA);
	expect(relayFrames.length).toBeGreaterThan(2);
	for (const frame of relayFrames) {
		expect(text(frame)).not.toContain("Phone relay");
		expect(text(frame)).not.toContain("thread.get");
	}

	await first.stop();

	const post = (body: Record<string, unknown>) =>
		Effect.promise(async () => (await owner.call("POST", "/v1/cmd", body)).status);
	const mailbox = makeHubMailbox({ device, hostKx: () => Effect.succeed(hostKx), post });
	const mailRequest = Bun.randomUUIDv7();
	expect(
		await Effect.runPromise(
			mailbox(
				hostId,
				mailRequest,
				JSON.stringify({ threadId, text: "Sent from the train" }),
				"thread.message",
			),
		),
	).toBe(true);
	const forged = makeHubMailbox({
		device: { ...device, sigPrivateKey: p256Keygen().privateKey },
		hostKx: () => Effect.succeed(hostKx),
		post,
	});
	const forgedRequest = Bun.randomUUIDv7();
	expect(
		await Effect.runPromise(
			forged(
				hostId,
				forgedRequest,
				JSON.stringify({ threadId, text: "Not from the owner" }),
				"thread.message",
			),
		),
	).toBe(true);
	const db = cp.hubDb(owner.account);
	const queued = db
		.query("SELECT request_id, sealed FROM mail_items WHERE host_id = ?")
		.all(hostId) as {
		request_id: string;
		sealed: Uint8Array;
	}[];
	expect(queued.map((r) => r.request_id).sort()).toEqual([mailRequest, forgedRequest].sort());
	for (const row of queued) expect(text(row.sealed)).not.toContain("Sent from the train");

	const second = await startDaemon(stack, home);
	const call = openOwnerSocket(second.discovery);
	const receipts = await waitFor(() => {
		const rows = db
			.query("SELECT request_id, code FROM mail_receipts WHERE host_id = ?")
			.all(hostId) as { request_id: string; code: number }[];
		return rows.length === 2 ? new Map(rows.map((r) => [r.request_id, r.code])) : undefined;
	}, 30_000);
	expect(receipts.get(mailRequest)).toBe(0);
	expect(receipts.get(forgedRequest)).toBe(3);
	const list = (await call("delivery.list", { threadId })) as { deliveries: unknown[] };
	expect(JSON.stringify(list.deliveries)).toContain("Sent from the train");
	expect(JSON.stringify(list.deliveries)).not.toContain("Not from the owner");
}, 120_000);
