import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { threadsFromHubShells } from "@hudson/client/hub-directory";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { canonicalBytes } from "@hudson/protocol/canonical";
import { p256Sign } from "@hudson/protocol/crypto";
import {
	decodeHubBinaryFrame,
	encodeHubBinaryFrame,
	HUB_SUBPROTOCOL,
	type HubBinaryFrame,
	type HubShellRecord,
} from "@hudson/protocol/hub";
import { isHubHelloRefusal, negotiateHubHello } from "@hudson/protocol/hub-hello";
import * as Effect from "effect/Effect";
import { createAccount } from "./admin.ts";
import { hudson, startDaemon, waitFor } from "./cli.ts";
import { startControlPlane } from "./control-plane.ts";

type Owner = Awaited<ReturnType<typeof createAccount>>;

async function phoneDirectory(origin: string, owner: Owner): Promise<readonly HubShellRecord[]> {
	const { ticket } = (await (await owner.call("POST", "/v1/hub/ticket")).json()) as {
		ticket: string;
	};
	const url = new URL("/v1/hub", origin);
	url.protocol = "ws:";
	url.searchParams.set("t", ticket);
	const socket = new WebSocket(url.href, [HUB_SUBPROTOCOL]);
	socket.binaryType = "arraybuffer";
	const send = (frame: HubBinaryFrame) => socket.send(encodeHubBinaryFrame(frame));
	try {
		return await new Promise<readonly HubShellRecord[]>((resolve, reject) => {
			let greeted = false;
			socket.onclose = (event) => reject(new Error(`Hub closed the phone socket (${event.code})`));
			socket.onmessage = (event) => {
				if (typeof event.data === "string") return;
				const frame = decodeHubBinaryFrame(new Uint8Array(event.data as ArrayBuffer), "toPeer");
				if (!greeted && frame.kind === "HELLO") {
					greeted = true;
					const hello = negotiateHubHello(frame.header, owner.account);
					if (isHubHelloRefusal(hello)) return reject(new Error(hello.reason));
					send({
						kind: "AUTH",
						signature: p256Sign(
							owner.admin.sig.privateKey,
							canonicalBytes({
								domain: "hudson/hub-auth/v1",
								account: owner.account,
								principal: owner.admin.principalId,
								nonce: hello.nonce,
							}),
						),
					});
					return;
				}
				if (frame.kind === "READY") return send({ kind: "DIR_SUB", header: {} });
				if (frame.kind === "DIR_SNAPSHOT" || frame.kind === "DIR_CHANGES") resolve(frame.shells);
			};
		});
	} finally {
		socket.close(1000);
	}
}

test("a phone lists the host's threads from the sealed hub directory and sees a rename, while the hub stores only sealed shells", async () => {
	await using stack = new AsyncDisposableStack();
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const home = await mkdtemp(join(tmpdir(), "hh-edge-dir-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	const { hostId } = JSON.parse(joined.stdout) as { hostId: string };

	const daemon = await startDaemon(stack, home);
	const call = openOwnerSocket(daemon.discovery);
	const created: string[] = [];
	for (const title of ["Quarterly numbers", "Kitchen renovation"])
		created.push(((await call("thread.create", { title })) as { threadId: string }).threadId);

	const phone = {
		account: owner.account,
		principalId: owner.admin.principalId,
		kxPrivateKey: owner.admin.kx.privateKey,
	};
	const listed = await waitFor(async () => {
		const listing = await Effect.runPromise(
			threadsFromHubShells(phone, await phoneDirectory(cp.origin, owner)),
		);
		const titles = new Map(listing.threads.map((t) => [t.threadId, t.title]));
		return created.every((id) => titles.has(id)) ? listing : undefined;
	}, 30_000);
	expect(listed.unreadable).toEqual([]);
	expect(
		listed.threads.filter((t) => created.includes(t.threadId)).map((t) => [t.title, t.hostId]),
	).toEqual(
		expect.arrayContaining([
			["Quarterly numbers", hostId],
			["Kitchen renovation", hostId],
		]),
	);

	const stored = cp
		.hubDb(owner.account)
		.query("SELECT thread_id, sealed, key_wrap FROM directory_shells")
		.all() as { thread_id: string; sealed: Uint8Array; key_wrap: Uint8Array }[];
	expect(stored.map((row) => row.thread_id)).toEqual(expect.arrayContaining(created));
	for (const row of stored) {
		const visible = new TextDecoder("utf-8", { fatal: false }).decode(row.sealed);
		expect(visible).not.toContain("Quarterly");
		expect(visible).not.toContain("Kitchen");
		expect(new TextDecoder().decode(row.key_wrap)).toContain(owner.admin.principalId);
	}

	const [renamed] = created;
	await call("thread.rename", { threadId: renamed, title: "Quarterly numbers (final)" });
	const afterRename = await waitFor(async () => {
		const listing = await Effect.runPromise(
			threadsFromHubShells(phone, await phoneDirectory(cp.origin, owner)),
		);
		return listing.threads.some((t) => t.title === "Quarterly numbers (final)")
			? listing
			: undefined;
	}, 15_000);
	expect(afterRename.threads.find((t) => t.threadId === renamed)?.title).toBe(
		"Quarterly numbers (final)",
	);
}, 120_000);
