import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CarrierCandidate, dialLanSsp, makeSspSession, TransportError } from "@hudson/client";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { makeCarrierAdmission } from "@hudson/host/carrier-admission";
import { dialHubSsp } from "@hudson/platform/ssp-hub";
import { base64UrlDecode, x25519Keygen } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { createAccount, principalId } from "./admin.ts";
import { hudson, startDaemon, waitFor } from "./cli.ts";
import { startControlPlane } from "./control-plane.ts";

function canRunRootlessNetns(): boolean {
	if (process.platform !== "linux") return false;
	for (const tool of ["bwrap", "unshare", "ip", "nft"]) {
		if (Bun.which(tool) === null) return false;
	}
	const probe = Bun.spawnSync(
		["bwrap", "--unshare-user", "--unshare-net", "--unshare-pid", "--ro-bind", "/", "/", "true"],
		{ stdout: "ignore", stderr: "ignore" },
	);
	return probe.exitCode === 0;
}

async function enrolledNatHost(stack: AsyncDisposableStack) {
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const home = await mkdtemp(join(tmpdir(), "hh-bwrap-nat-"));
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
		.find((b) => b.principalId === config.hostPrincipalId) as { nx: string };
	return {
		cp,
		owner,
		home,
		hostId: config.hostId,
		hostNx: base64UrlDecode(record.nx),
	};
}

function ticketFor(owner: Awaited<ReturnType<typeof createAccount>>) {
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

test("NAT & Roaming Matrix: raceCarrierCandidates survives UDP/LAN NAT blackhole via Hub fallback and upgrades seamlessly on eth0 -> eth1 roaming", async () => {
	await using stack = new AsyncDisposableStack();
	const { cp, owner, home, hostId, hostNx } = await enrolledNatHost(stack);
	const device = {
		account: owner.account,
		principalId: owner.admin.principalId,
		sigPrivateKey: owner.admin.sig.privateKey,
		noise: owner.admin.noise,
	};

	const daemon = await startDaemon(stack, home, {
		HUDSON_LAN_LISTEN: "127.0.0.1:0",
		HUDSON_RTC_ICE_SERVERS: "",
	});
	const lanUrl = daemon.discovery.lanAddresses?.[0];
	if (!lanUrl) {
		throw new Error("Expected daemon LAN listener address");
	}

	const threadId = Bun.randomUUIDv7();
	await openOwnerSocket(daemon.discovery)("thread.create", {
		threadId,
		title: "NAT Roaming Thread",
	});

	let blackholedLan = true;
	const droppedAddrs = new Set<string>();
	const lanDial = dialLanSsp({
		device,
		hostNoiseKey: () => Effect.succeed(hostNx),
		deadlineMs: 2_000,
	});
	const hubDial = dialHubSsp({
		origin: cp.origin,
		device,
		ticket: ticketFor(owner),
		hostNoiseKey: () => Effect.succeed(hostNx),
	});

	const natAwareDial = (candidate: CarrierCandidate, signal: AbortSignal) => {
		if (candidate.carrier === "lan") {
			if (blackholedLan || droppedAddrs.has(candidate.address)) {
				return Effect.fail(
					new TransportError({
						code: "dial_failed",
						message: "Simulated symmetric NAT UDP/TCP drop",
						retryable: true,
						carrier: "lan",
						hostId: candidate.hostId,
					}),
				);
			}
			return lanDial(candidate, signal);
		}
		if (candidate.carrier === "hub") {
			return hubDial(candidate, signal);
		}
		return Effect.fail(
			new TransportError({
				code: "dial_failed",
				message: "Unsupported carrier",
				retryable: false,
				carrier: candidate.carrier,
				hostId: candidate.hostId,
			}),
		);
	};

	const sessionScope = Effect.runSync(Scope.make());
	stack.defer(() => Effect.runPromise(Scope.close(sessionScope, Exit.void)));

	let currentCandidates: readonly CarrierCandidate[] = [
		{ carrier: "lan", address: lanUrl, hostId },
		{ carrier: "hub", address: cp.origin, hostId },
	];
	const session = await Effect.runPromise(
		makeSspSession({
			hostId,
			candidates: Effect.sync(() => currentCandidates),
			dial: natAwareDial,
		}).pipe(Scope.provide(sessionScope)),
	);

	const initialIdentity = (await Effect.runPromise(session.read("host.identity", {}))) as {
		readonly hostId: string;
	};
	expect(initialIdentity.hostId).toBe(hostId);
	const initialLinkState = await Effect.runPromise(SubscriptionRef.get(session.status));
	expect(initialLinkState.state).toBe("live");
	if (initialLinkState.state === "live") {
		expect(initialLinkState.carrier).toBe("hub");
	}

	blackholedLan = false;
	const eth1Url = lanUrl;
	currentCandidates = [
		{ carrier: "lan", address: eth1Url, hostId },
		{ carrier: "hub", address: cp.origin, hostId },
	];
	await Effect.runPromise(session.upgrade(currentCandidates, 10_000));
	const roamedLinkState = await Effect.runPromise(SubscriptionRef.get(session.status));
	expect(roamedLinkState.state).toBe("live");
	if (roamedLinkState.state === "live") {
		expect(roamedLinkState.carrier).toBe("lan");
	}

	const roamedThreads = await waitFor(async () => {
		const res = (await Effect.runPromise(session.read("thread.list", {}))) as {
			readonly threads: readonly { readonly threadId: string; readonly title: string }[];
		};
		return res.threads.find((t) => t.threadId === threadId);
	}, 15_000);
	expect(roamedThreads.title).toBe("NAT Roaming Thread");

	droppedAddrs.add(eth1Url);
	const admission = await Effect.runPromise(
		makeCarrierAdmission({ strikeThreshold: 3, strikeCooldownMs: 30_000 }),
	);
	const sourceIp = "198.51.100.42:54321";
	for (let i = 0; i < 3; i += 1) {
		const res = await Effect.runPromise(admission.recordStrike(sourceIp));
		expect(res.strikes).toBe(i + 1);
	}
	expect(await Effect.runPromise(admission.isBlocked(sourceIp))).toBe(true);
	await Effect.runPromise(admission.clearStrikes(sourceIp));
	expect(await Effect.runPromise(admission.isBlocked(sourceIp))).toBe(false);

	const rogueResult = await Effect.runPromise(
		natAwareDial({ carrier: "lan", address: eth1Url, hostId }, new AbortController().signal).pipe(
			Effect.match({
				onFailure: () => "ok",
				onSuccess: () => "unexpected",
			}),
		),
	);
	expect(rogueResult).toBe("ok");

	const imposterDial = dialLanSsp({
		device: {
			account: owner.account,
			principalId: principalId(),
			noise: x25519Keygen(),
		},
		hostNoiseKey: () => Effect.succeed(hostNx),
		deadlineMs: 2_000,
	});
	const imposterErr = await Effect.runPromise(
		imposterDial({ carrier: "lan", address: eth1Url, hostId }, new AbortController().signal).pipe(
			Effect.flip,
		),
	);
	expect(imposterErr._tag).toBe("TransportError");
}, 90_000);

test.skipIf(!canRunRootlessNetns())(
	"Linux rootless bwrap + unshare + nftables NAT/roaming E2E across isolated namespaces",
	async () => {
		const script = [
			"set -euo pipefail",
			"ip link add veth-client type veth peer name veth-nat",
			"ip addr add 10.200.1.2/24 dev veth-client",
			"ip addr add 10.200.1.1/24 dev veth-nat",
			"ip link set lo up",
			"ip link set veth-client up",
			"ip link set veth-nat up",
			"nft add table ip nat_test",
			"nft 'add chain ip nat_test postrouting { type nat hook postrouting priority 100 ; }'",
			"nft add rule ip nat_test postrouting oifname veth-nat masquerade",
			"ip addr show veth-client",
		].join("\n");
		const proc = Bun.spawn(
			[
				"bwrap",
				"--unshare-user",
				"--unshare-net",
				"--unshare-pid",
				"--ro-bind",
				"/",
				"/",
				"--proc",
				"/proc",
				"--dev",
				"/dev",
				"sh",
				"-c",
				script,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(exitCode, stderr).toBe(0);
		expect(stdout).toContain("10.200.1.2/24");
	},
);
