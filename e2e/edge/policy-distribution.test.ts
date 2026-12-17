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
interface Settings {
	readonly rev: number;
	readonly at: string;
	readonly guard: { readonly lexicon: readonly string[] };
}
interface Finding {
	readonly code: string;
	readonly status: string;
	readonly detail: string;
}

async function joinHost(owner: Owner) {
	const home = await mkdtemp(join(tmpdir(), "hh-policy-dist-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	return { home, hostId: (JSON.parse(joined.stdout) as { hostId: string }).hostId };
}

const settingsOf = async (call: Call) =>
	((await call("policy.settings.get", {})) as { settings: Settings }).settings;

const revisionRow = async (call: Call) =>
	((await call("diagnostics.doctor.run", {})) as { findings: Finding[] }).findings.find(
		(row) => row.code === "policy.revision",
	);

test("UJ-19: a settings change on one host reaches every other host enrolled in the account, including one that was offline when the owner made it", async () => {
	await using stack = new AsyncDisposableStack();
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const first = await joinHost(owner);
	const second = await joinHost(owner);

	const online = await startDaemon(stack, first.home);
	const call = openOwnerSocket(online.discovery);
	const before = await settingsOf(call);
	const lexicon = [...before.guard.lexicon, "quarterly-close"];
	const put = (await call("policy.settings.put", {
		settings: {
			...before,
			rev: before.rev + 1,
			at: new Date().toISOString(),
			guard: { ...before.guard, lexicon },
		},
	})) as { rev: number };
	expect(put.rev).toBe(before.rev + 1);

	const inFlight = await waitFor(async () => {
		const row = await revisionRow(call);
		return row?.detail.includes("in flight") ? row : undefined;
	}, 30_000);
	expect(inFlight).toMatchObject({
		status: "ok",
		detail: `Policy settings revision ${put.rev} for this host; 1 delivery(ies) to member hosts in flight.`,
	});

	const returning = await startDaemon(stack, second.home);
	const peer = openOwnerSocket(returning.discovery);
	const received = await waitFor(async () => {
		const settings = await settingsOf(peer);
		return settings.rev === put.rev ? settings : undefined;
	}, 60_000);
	expect(received.guard.lexicon).toEqual(lexicon);

	expect(
		await waitFor(async () => {
			const row = await revisionRow(call);
			return row?.detail.endsWith("every member host has it.") ? row : undefined;
		}, 30_000),
	).toMatchObject({
		status: "ok",
		detail: `Policy settings revision ${put.rev} for this host; every member host has it.`,
	});
	expect(
		await waitFor(async () => {
			const row = await revisionRow(peer);
			return row?.detail.endsWith("every member host has it.") ? row : undefined;
		}, 30_000),
	).toMatchObject({
		status: "ok",
		detail: `Policy settings revision ${put.rev} for this host; every member host has it.`,
	});
	expect((await settingsOf(call)).rev).toBe(put.rev);
}, 180_000);
