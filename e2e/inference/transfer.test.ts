import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { createAccount } from "../edge/admin.ts";
import { hudsonProcess, readLines, waitFor } from "../edge/cli.ts";
import { startControlPlane } from "../edge/control-plane.ts";
import { type SignInDouble, startSignInDouble, throughDouble } from "./fixtures/openai-double.ts";

type Owner = ReturnType<typeof openOwnerSocket>;

async function enrolledHost(
	resources: AsyncDisposableStack,
	double: SignInDouble,
	account: Awaited<ReturnType<typeof createAccount>>,
	origin: string,
	name: string,
) {
	const home = await realpath(await mkdtemp(join(tmpdir(), `hudson-transfer-${name}-`)));
	resources.defer(() => rm(home, { recursive: true, force: true }));
	const login = hudsonProcess(home, ["login", "--code", origin, account.account]);
	const lines = await readLines(login.stdout, (seen) =>
		seen.some((line) => line.startsWith("Device code:")),
	);
	const attemptId = lines.find((line) => line.startsWith("Host request:"))?.split(": ")[1] ?? "";
	const userCode = lines.find((line) => line.startsWith("Device code:"))?.split(": ")[1] ?? "";
	await account.approveDeviceCode(attemptId, userCode);
	expect(await login.exited).toBe(0);
	const daemon = Bun.spawn(
		[process.execPath, new URL("./fixtures/double-host.ts", import.meta.url).pathname, home],
		{
			env: { PATH: process.env.PATH, HUDSON_OPENAI_DOUBLE: double.origin },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	resources.defer(async () => {
		daemon.kill("SIGTERM");
		await daemon.exited;
	});
	const discovery = await waitFor(async () => {
		if (daemon.exitCode !== null) throw new Error(await new Response(daemon.stderr).text());
		const raw = await readFile(join(home, "daemon.json"), "utf8").catch(() => undefined);
		if (!raw) return undefined;
		const record = JSON.parse(raw) as {
			pid: number;
			hostId: string;
			ownerSock: string;
			ownerToken: string;
		};
		return record.pid === daemon.pid ? record : undefined;
	}, 60_000);
	const call: Owner = openOwnerSocket(discovery);
	await waitFor(() =>
		call("host.identity", {}).then(
			() => true,
			() => undefined,
		),
	);
	return { home, hostId: discovery.hostId, call };
}

const profiles = async (call: Owner) =>
	(
		(await call("inference.profiles.list", {})) as {
			profiles: { profileId: string; connection: string; admission: string; email?: string }[];
		}
	).profiles;

test("a subscription signed in on one enrolled host moves sealed to another, which admits it and signs for its custody", async () => {
	await using resources = new AsyncDisposableStack();
	const double = await startSignInDouble();
	resources.defer(double.stop);
	const cp = await startControlPlane(resources);
	const account = await createAccount(cp.origin);
	await account.enableDeviceCodes();
	const laptop = await enrolledHost(resources, double, account, cp.origin, "laptop");
	const server = await enrolledHost(resources, double, account, cp.origin, "server");

	const started = (await laptop.call("inference.transfer.start", {
		destination: server.hostId,
		mode: "first",
	})) as { attemptId: string; transferId: string; authUrl: string; port: number };
	expect(new URL(started.authUrl).searchParams.get("redirect_uri")).toBe(
		`http://127.0.0.1:${started.port}/auth/callback`,
	);
	expect(await laptop.call("inference.transfer.seal", { attemptId: started.attemptId })).toEqual({
		state: "pending",
	});

	const consent = await fetch(throughDouble(double.origin, started.authUrl) ?? started.authUrl, {
		redirect: "manual",
	});
	const callback = consent.headers.get("location") ?? "";
	expect((await fetch(callback)).status).toBe(200);

	const offer = await waitFor(async () => {
		const sealed = (await laptop.call("inference.transfer.seal", {
			attemptId: started.attemptId,
		})) as Record<string, unknown> & { state: string };
		return sealed.state === "sealed" ? sealed : undefined;
	});
	expect(offer).toMatchObject({
		transferId: started.transferId,
		destination: server.hostId,
		registration: { issuer: "https://auth.openai.com" },
	});
	const sealedText = JSON.stringify(offer);
	for (const token of double.issuedAccess) expect(sealedText).not.toContain(token);

	await expect(
		laptop.call("inference.session.import", {
			enc: offer.enc,
			sealed: offer.sealed,
			registration: offer.registration,
		}),
	).rejects.toThrow(/not addressed to this host/u);

	const receipt = (await server.call("inference.session.import", {
		enc: offer.enc,
		sealed: offer.sealed,
		registration: offer.registration,
	})) as { profileId: string; generation: number; sig: string };
	expect(receipt).toMatchObject({ profileId: offer.profileId, generation: 1 });
	const replayed = await server.call("inference.session.import", {
		enc: offer.enc,
		sealed: offer.sealed,
		registration: offer.registration,
	});
	expect(replayed).toEqual(receipt);

	const altered = Buffer.from(receipt.sig, "base64url");
	altered.writeUInt8(altered.readUInt8(0) ^ 1, 0);
	const forged = { ...receipt, sig: altered.toString("base64url") };
	expect(forged.sig).not.toBe(receipt.sig);
	await expect(
		laptop.call("inference.transfer.acknowledge", {
			attemptId: started.attemptId,
			acknowledgement: forged,
		}),
	).rejects.toThrow(/did not sign/u);
	expect(
		await laptop.call("inference.transfer.acknowledge", {
			attemptId: started.attemptId,
			acknowledgement: receipt,
		}),
	).toEqual({ profileId: offer.profileId });
	await expect(
		laptop.call("inference.transfer.acknowledge", {
			attemptId: started.attemptId,
			acknowledgement: receipt,
		}),
	).rejects.toThrow();

	const custody = (await profiles(server.call)).find((p) => p.profileId === offer.profileId);
	expect(custody).toMatchObject({ connection: "connected", admission: "ok" });
	expect((await profiles(laptop.call)).some((p) => p.profileId === offer.profileId)).toBe(false);
	expect(await readdir(join(laptop.home, "inference", "sessions")).catch(() => [])).toEqual([]);
	expect(
		(await readdir(join(server.home, "inference", "sessions"))).filter((f) => f.endsWith(".json")),
	).toHaveLength(1);
	expect(double.exchanges.map((exchange) => exchange.grant)).toEqual([
		"authorization_code",
		"refresh_token",
	]);
	expect(double.admissions.length).toBeGreaterThan(0);
}, 120000);
