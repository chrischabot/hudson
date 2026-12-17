import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { hexEncode, hmacSha256 } from "@hudson/protocol/crypto";
import { createAccount } from "./admin.ts";
import { hudson, startDaemon, waitFor } from "./cli.ts";
import { startControlPlane } from "./control-plane.ts";

const enc = new TextEncoder();

test("a webhook event reaches an idle host through a hub signal, and the host does not poll for events while nothing happens", async () => {
	await using stack = new AsyncDisposableStack();
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const home = await mkdtemp(join(tmpdir(), "hh-edge-signal-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	const { hostId } = JSON.parse(joined.stdout) as { hostId: string };

	const daemon = await startDaemon(stack, home);
	const init = await hudson(home, [
		"init",
		"--no-login",
		"--name",
		"Owner",
		"--timezone",
		"UTC",
		"--json",
	]);
	expect(init.code, init.stderr).toBe(0);
	const { chiefThreadId } = JSON.parse(init.stdout) as { chiefThreadId: string };
	const call = openOwnerSocket(daemon.discovery);

	const eventPolls = () => cp.requests().filter((r) => r.includes("/events/offers")).length;
	await waitFor(async () => (eventPolls() > 0 ? true : undefined), 30_000);

	const registered = await owner.call("POST", `/v1/accounts/${owner.account}/events`, {
		hookId: "hk_01J00000000000000000000301",
		sourceId: "src_01J00000000000000000000301",
		targetId: "account",
		hostId,
		provider: "github",
		config: { secret: "edge-signal-github-secret", repo: "hudson/hawk" },
	});
	expect(registered.status, await registered.clone().text()).toBe(201);
	const { hookUrl } = (await registered.json()) as { hookUrl: string };

	const idleFrom = eventPolls();
	await Bun.sleep(6_500);
	expect(eventPolls()).toBe(idleFrom);

	const body = JSON.stringify({
		action: "created",
		deployment_status: { state: "failure", environment: "production" },
		deployment: { environment: "production", production_environment: true },
		repository: { full_name: "hudson/hawk", default_branch: "main" },
	});
	const sentAt = Date.now();
	const delivered = await fetch(hookUrl, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-github-event": "deployment_status",
			"x-github-delivery": "edge-signal-delivery-1",
			"x-hub-signature-256": `sha256=${hexEncode(hmacSha256(enc.encode("edge-signal-github-secret"), enc.encode(body)))}`,
		},
		body,
	});
	expect(delivered.status).toBe(202);

	const deliveries = await waitFor(async () => {
		const res = (await call("delivery.list", { threadId: chiefThreadId })) as {
			deliveries: { kind: string }[];
		};
		return res.deliveries.length > 0 ? res.deliveries : undefined;
	}, 20_000);
	expect(Date.now() - sentAt).toBeLessThan(3_000);
	expect(deliveries.map((d) => d.kind)).toEqual(["wake"]);
	expect(eventPolls()).toBeGreaterThan(idleFrom);
}, 120_000);
