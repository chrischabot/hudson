import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { createAccount } from "./admin.ts";
import { hudson, startDaemon, waitFor } from "./cli.ts";
import { startControlPlane } from "./control-plane.ts";

type Owner = Awaited<ReturnType<typeof createAccount>>;
type Call = ReturnType<typeof openOwnerSocket>;

const image = `registry.example/hudson-guest@sha256:${"c".repeat(64)}`;
const token = `FlyV1 fm2_${"r".repeat(40)}`;

async function joinHost(owner: Owner) {
	const home = await mkdtemp(join(tmpdir(), "hh-provider-replica-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	return { home, hostId: (JSON.parse(joined.stdout) as { hostId: string }).hostId };
}

const flyAttempt = (call: Call) =>
	call("host.add", { mode: "sandbox", provider: "fly", image, cpu: 1, memoryMb: 1024 }).then(
		() => "started",
		(error: Error) => error.message,
	);

test("UJ-06: a Fly key set on one host reaches every durable host in the account sealed to it, survives the sender restarting before delivery, and its removal follows", async () => {
	await using stack = new AsyncDisposableStack();
	const seen: string[] = [];
	const fly = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			seen.push(request.headers.get("authorization") ?? "");
			return new Response("{}", { status: 503 });
		},
	});
	stack.defer(() => fly.stop(true));
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const first = await joinHost(owner);
	const second = await joinHost(owner);

	const initial = await startDaemon(stack, second.home);
	const before = openOwnerSocket(initial.discovery, 60_000);
	await before("host.settings.set", { settings: { "sandbox.fly.endpoint": fly.url.origin } });
	expect(await flyAttempt(before)).toMatch(/Fly Machines API token/u);
	expect(seen).toEqual([]);
	await initial.stop();

	const sender = await startDaemon(stack, first.home);
	const call = openOwnerSocket(sender.discovery, 60_000);
	await call("sandbox.provider.set", { provider: "fly", key: token });
	await sender.stop();

	const restarted = await startDaemon(stack, first.home);
	const again = openOwnerSocket(restarted.discovery, 60_000);
	const receiver = await startDaemon(stack, second.home);
	const peer = openOwnerSocket(receiver.discovery, 60_000);

	await waitFor(async () => {
		await flyAttempt(peer);
		return seen.length > 0 ? true : undefined;
	}, 90_000);
	expect(new Set(seen)).toEqual(new Set([token]));

	await expect(
		peer("sandbox.provider.replica", {
			provider: "fly",
			sourceRevision: 1,
			sourceHostId: first.hostId,
			action: "remove",
		}),
	).resolves.toEqual({ applied: false });

	await again("sandbox.provider.remove", { provider: "fly" });
	await waitFor(async () => {
		const outcome = await flyAttempt(peer);
		return /Fly Machines API token/u.test(outcome) ? outcome : undefined;
	}, 90_000);
}, 240_000);
