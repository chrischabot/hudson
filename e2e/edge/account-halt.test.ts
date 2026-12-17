import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHudsonAppController } from "@hudson/app";
import { accountMailPort } from "@hudson/client/account-halt";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { makeHubMailbox } from "@hudson/platform/ssp-hub";
import { type P256PublicJwk, p256Keygen, p256Sign } from "@hudson/protocol/crypto";
import { INITIAL_COMMAND_CONTEXT } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import { createAccount } from "./admin.ts";
import { hudson, startDaemon, waitFor } from "./cli.ts";
import { startControlPlane } from "./control-plane.ts";

type Owner = Awaited<ReturnType<typeof createAccount>>;

async function joinHost(owner: Owner) {
	const home = await mkdtemp(join(tmpdir(), "hh-account-halt-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	const config = JSON.parse(joined.stdout) as { hostId: string; hostPrincipalId: string };
	const record = (await owner.refreshLog())
		.map((e) => (e as unknown as { body: Record<string, unknown> }).body)
		.find((b) => b.principalId === config.hostPrincipalId) as { kx: P256PublicJwk };
	return { home, hostId: config.hostId, hostKx: record.kx };
}

const haltOf = async (call: ReturnType<typeof openOwnerSocket>) =>
	(
		(await call("policy.settings.get", {})).settings as {
			readonly accountHalt?: { readonly set: boolean };
		}
	).accountHalt?.set;

test("UJ-19: the owner app holds and resumes the whole account through signed hub mail, every enrolled host acknowledges it, an offline host catches up when it returns, and a forged resume is refused", async () => {
	await using stack = new AsyncDisposableStack();
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const first = await joinHost(owner);
	const second = await joinHost(owner);
	const posted: { readonly host: string; readonly requestId: string }[] = [];
	const ctrl = await Effect.runPromise(
		createHudsonAppController({
			ssrMode: true,
			accountMail: {
				device: {
					account: owner.account,
					principalId: owner.admin.principalId,
					sign: (bytes) => Effect.sync(() => p256Sign(owner.admin.sig.privateKey, bytes)),
				},
				mail: accountMailPort(owner.account, (method, path, body) =>
					Effect.promise(async () => {
						const response = await owner.call(method, path, body);
						if (path === "/v1/cmd" && body !== undefined) {
							const { host, requestId } = body as { host: string; requestId: string };
							posted.push({ host, requestId });
						}
						return response;
					}),
				),
			},
		}),
	);
	const press = async (id: string) => {
		const from = posted.length;
		const ran = ctrl.commands.command(id)?.run(INITIAL_COMMAND_CONTEXT);
		if (ran !== undefined) await Effect.runPromise(ran);
		return new Map(posted.slice(from).map((entry) => [entry.host, entry.requestId]));
	};
	const forged = makeHubMailbox({
		device: {
			account: owner.account,
			principalId: owner.admin.principalId,
			sigPrivateKey: p256Keygen().privateKey,
			noise: owner.admin.noise,
		},
		hostKx: (id) => Effect.succeed(id === first.hostId ? first.hostKx : second.hostKx),
		post: (body) => Effect.promise(async () => (await owner.call("POST", "/v1/cmd", body)).status),
	});
	const db = cp.hubDb(owner.account);
	const receipt = (hostId: string, requestId: string | undefined) =>
		waitFor(
			() =>
				(
					db
						.query("SELECT code FROM mail_receipts WHERE host_id = ? AND request_id = ?")
						.get(hostId, requestId ?? "") as { code: number } | null
				)?.code,
			30_000,
		);

	const online = await startDaemon(stack, first.home);
	const call = openOwnerSocket(online.discovery);
	expect(await haltOf(call)).not.toBe(true);

	const hold = await press("app.hold-everything");
	expect([...hold.keys()].sort()).toEqual([first.hostId, second.hostId].sort());
	const forgedResume = Bun.randomUUIDv7();
	expect(
		await Effect.runPromise(
			forged(
				first.hostId,
				forgedResume,
				JSON.stringify({ scope: "account", set: false }),
				"control.halt",
			),
		),
	).toBe(true);

	expect(await receipt(first.hostId, hold.get(first.hostId))).toBe(0);
	expect(await receipt(first.hostId, forgedResume)).toBe(3);
	expect(await haltOf(call)).toBe(true);
	expect(
		(
			db.query("SELECT request_id FROM mail_items WHERE host_id = ?").all(second.hostId) as {
				request_id: string;
			}[]
		).map((r) => r.request_id),
	).toContain(hold.get(second.hostId) ?? "");
	expect(
		db
			.query("SELECT code FROM mail_receipts WHERE host_id = ? AND request_id = ?")
			.get(second.hostId, hold.get(second.hostId) ?? ""),
	).toBeNull();

	const returning = await startDaemon(stack, second.home);
	expect(await receipt(second.hostId, hold.get(second.hostId))).toBe(0);
	const returned = openOwnerSocket(returning.discovery);
	expect(await haltOf(returned)).toBe(true);

	const resume = await press("app.resume-everything");
	expect(await receipt(first.hostId, resume.get(first.hostId))).toBe(0);
	expect(await receipt(second.hostId, resume.get(second.hostId))).toBe(0);
	expect(await haltOf(call)).toBe(false);
	expect(await haltOf(returned)).toBe(false);
}, 180_000);
