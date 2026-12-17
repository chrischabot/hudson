import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { hexEncode, hmacSha256 } from "@hudson/protocol/crypto";
import { createAccount } from "./admin.ts";
import { hudson, hudsonProcess, readLines, startDaemon, waitFor } from "./cli.ts";
import { startControlPlane } from "./control-plane.ts";

const enc = new TextEncoder();

test("SYS-01: a host enrolled by device code keeps its uplink across restarts and a production deploy failure webhook wakes the chief thread", async () => {
	await using stack = new AsyncDisposableStack();
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const home = await mkdtemp(join(tmpdir(), "hh-edge-enrol-"));
	await owner.enableDeviceCodes();

	const login = hudsonProcess(home, ["login", "--code", cp.origin, owner.account]);
	const lines = await readLines(login.stdout, (l) => l.some((x) => x.startsWith("Device code:")));
	const attemptId = lines.find((l) => l.startsWith("Host request:"))?.split(": ")[1] ?? "";
	const userCode = lines.find((l) => l.startsWith("Device code:"))?.split(": ")[1] ?? "";
	expect(attemptId).not.toBe("");
	await owner.approveDeviceCode(attemptId, userCode);
	expect(await login.exited).toBe(0);

	const status = await hudson(home, ["hub", "status", "--json"]);
	expect(status.code).toBe(0);
	const enrolled = JSON.parse(status.stdout) as {
		enrolled: boolean;
		accountId: string;
		hostId: string;
		controlPlane: string;
		via: string;
	};
	expect(enrolled).toMatchObject({
		enrolled: true,
		accountId: owner.account,
		controlPlane: "authorised",
		via: "typed-code",
	});

	const first = await startDaemon(stack, home);
	expect(first.discovery.hostId).toBe(enrolled.hostId);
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
	const { accountId, chiefThreadId } = JSON.parse(init.stdout) as {
		accountId: string;
		chiefThreadId: string;
	};
	expect(accountId).toBe(owner.account);
	await first.stop();

	const second = await startDaemon(stack, home);
	const call = openOwnerSocket(second.discovery);

	const registered = await owner.call("POST", `/v1/accounts/${owner.account}/events`, {
		hookId: "hk_01J00000000000000000000201",
		sourceId: "src_01J00000000000000000000201",
		targetId: "account",
		hostId: enrolled.hostId,
		provider: "github",
		config: { secret: "edge-journey-github-secret", repo: "hudson/hawk" },
	});
	expect(registered.status, await registered.clone().text()).toBe(201);
	const { hookUrl } = (await registered.json()) as { hookUrl: string };
	expect(hookUrl.startsWith(`${cp.origin}/h/`)).toBe(true);

	const body = JSON.stringify({
		action: "created",
		deployment_status: {
			state: "failure",
			environment: "production",
			target_url: "https://github.com/hudson/hawk/actions/runs/4812",
		},
		deployment: { environment: "production", production_environment: true },
		repository: { full_name: "hudson/hawk", default_branch: "main" },
	});
	const delivered = await fetch(hookUrl, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-github-event": "deployment_status",
			"x-github-delivery": "edge-journey-delivery-1",
			"x-hub-signature-256": `sha256=${hexEncode(hmacSha256(enc.encode("edge-journey-github-secret"), enc.encode(body)))}`,
		},
		body,
	});
	expect(delivered.status).toBe(202);

	const deliveries = await waitFor(async () => {
		const res = (await call("delivery.list", { threadId: chiefThreadId })) as {
			deliveries: { kind: string; payload_json?: string; sender_json?: string }[];
		};
		return res.deliveries.length > 0 ? res.deliveries : undefined;
	}, 60_000);
	expect(deliveries).toHaveLength(1);
	expect(deliveries[0]?.kind).toBe("wake");
	const wake = JSON.parse(deliveries[0]?.payload_json ?? "{}") as {
		class: string;
		summary: { groups: { subject: string; severity: number; latest: { externalId: string } }[] };
	};
	expect(wake.class).toBe("alert");
	expect(wake.summary.groups[0]).toMatchObject({
		subject: "Deployment to production: failure",
		severity: 5,
		latest: { externalId: "edge-journey-delivery-1" },
	});
}, 120_000);

test("a host joins from an invitation link and the daemon starts its uplink from the persisted config", async () => {
	await using stack = new AsyncDisposableStack();
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const home = await mkdtemp(join(tmpdir(), "hh-edge-join-"));
	const invite = await owner.inviteHost();

	const refused = await hudson(home, ["join", invite.link]);
	expect(refused.code).toBe(64);
	expect(refused.stderr).toContain("--assume-yes");

	const [joined, entry] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code).toBe(0);
	const config = JSON.parse(joined.stdout) as {
		accountId: string;
		hostId: string;
		via: string;
		head: { seq: number };
	};
	expect(config).toMatchObject({ accountId: owner.account, via: "pairing" });
	expect(config.head.seq).toBe(entry.seq);

	const replay = await hudson(home, ["join", invite.link, "--assume-yes"]);
	expect(replay.code).not.toBe(0);

	const daemon = await startDaemon(stack, home);
	const ran = await hudson(home, ["hub", "status"]);
	expect(ran.code).toBe(0);
	expect(ran.stdout).toContain(owner.account);
	expect(daemon.discovery.hostId).toBe(config.hostId);
}, 120_000);
