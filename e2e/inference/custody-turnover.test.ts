import { expect, test } from "bun:test";
import { cp, lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { hudsonProcess, waitFor } from "../edge/cli.ts";
import { type SignInDouble, startSignInDouble, throughDouble } from "./fixtures/openai-double.ts";

interface CustodyStatus {
	readonly sandboxId: string;
	readonly epoch: number;
	readonly role: "active" | "successor";
	readonly state: "serving" | "frozen" | "retired";
	readonly awaitingFirstRotation: boolean;
	readonly sessions: number;
}

const doubleHost = new URL("./fixtures/double-host.ts", import.meta.url).pathname;

async function freshHome(resources: AsyncDisposableStack) {
	const home = await realpath(await mkdtemp(join(tmpdir(), "hudson-custody-")));
	resources.defer(() => rm(home, { recursive: true, force: true }));
	return home;
}

async function bootDaemon(home: string, double: SignInDouble) {
	await rm(join(home, "daemon.json"), { force: true });
	const proc = Bun.spawn([process.execPath, doubleHost, home], {
		env: { PATH: process.env.PATH, HUDSON_OPENAI_DOUBLE: double.origin },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	const discovery = await waitFor(async () => {
		if (proc.exitCode !== null) throw new Error(await new Response(proc.stderr).text());
		const text = await readFile(join(home, "daemon.json"), "utf8").catch(() => undefined);
		return text === undefined
			? undefined
			: (JSON.parse(text) as { ownerSock: string; ownerToken: string });
	});
	const owner = openOwnerSocket(discovery, 30_000);
	await waitFor(async () =>
		(await owner("inference.custody.status").catch(() => undefined)) ? true : undefined,
	);
	return {
		owner,
		custody: async (method: string, params: Record<string, unknown> = {}) =>
			(await owner(`inference.custody.${method}`, params)) as unknown as CustodyStatus,
		kill: async () => {
			proc.kill("SIGKILL");
			await proc.exited;
		},
		stop: async () => {
			if (proc.exitCode !== null) return;
			proc.kill("SIGTERM");
			await proc.exited;
		},
	};
}

async function signIn(home: string, double: SignInDouble) {
	const login = hudsonProcess(home, ["inference", "login", "--no-browser", "--json"]);
	const reader = login.stderr.getReader();
	const decoder = new TextDecoder();
	let printed = "";
	void (async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return;
			printed += decoder.decode(value, { stream: true });
		}
	})();
	const authUrl = await waitFor(() => printed.match(/https:\/\/auth\.openai\.com\/\S+/u)?.[0]);
	const consent = await fetch(throughDouble(double.origin, authUrl) ?? authUrl, {
		redirect: "manual",
	});
	const callback = consent.headers.get("location");
	if (!callback) throw new Error(`Authorization page did not redirect (${consent.status})`);
	await fetch(callback);
	const [code, stdout] = await Promise.all([login.exited, new Response(login.stdout).text()]);
	expect(code).toBe(0);
	return (JSON.parse(stdout) as { profileId: string }).profileId;
}

const refusal = (call: Promise<unknown>) =>
	call.then(
		() => "succeeded",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);

const refreshes = (double: SignInDouble) =>
	double.exchanges.filter((exchange) => exchange.grant === "refresh_token").length;

test("a predecessor killed mid-turnover restarts frozen, its adopted successor commits on first rotation, and it retires for good", async () => {
	await using resources = new AsyncDisposableStack();
	const double = await startSignInDouble();
	resources.defer(double.stop);

	const predecessorHome = await freshHome(resources);
	let predecessor = await bootDaemon(predecessorHome, double);
	resources.defer(() => predecessor.stop());
	const profileId = await signIn(predecessorHome, double);

	const serving = await predecessor.custody("status");
	expect(serving).toMatchObject({ epoch: 1, role: "active", state: "serving" });
	expect(await refusal(predecessor.owner("inference.limit.probe", { profileId }))).toBe(
		"succeeded",
	);

	const frozen = await predecessor.custody("freeze");
	expect(frozen).toMatchObject({ epoch: 1, state: "frozen", sessions: 1 });

	await predecessor.kill();
	const successorHome = await freshHome(resources);
	await cp(predecessorHome, successorHome, {
		recursive: true,
		filter: async (source) => !(await lstat(source)).isSocket(),
	});

	predecessor = await bootDaemon(predecessorHome, double);
	expect(await predecessor.custody("status")).toMatchObject({
		sandboxId: serving.sandboxId,
		epoch: 1,
		role: "active",
		state: "frozen",
	});
	const refreshesBefore = refreshes(double);
	expect(await refusal(predecessor.owner("inference.limit.probe", { profileId }))).toMatch(
		/Subscription operation failed/u,
	);
	expect(await refusal(predecessor.custody("freeze"))).toMatch(/minimum readiness window/u);
	expect(await refusal(predecessor.custody("unfreeze", { successorEpoch: 1 }))).toMatch(
		/later epoch/u,
	);
	expect(refreshes(double)).toBe(refreshesBefore);

	const successor = await bootDaemon(successorHome, double);
	resources.defer(() => successor.stop());
	expect(await successor.custody("status")).toMatchObject({ epoch: 1, state: "frozen" });
	const adopted = await successor.custody("adopt", { epoch: 2 });
	expect(adopted).toMatchObject({
		sandboxId: serving.sandboxId,
		epoch: 2,
		role: "successor",
		state: "serving",
		awaitingFirstRotation: false,
	});
	expect(refreshes(double)).toBe(refreshesBefore + 1);
	expect(await refusal(successor.owner("inference.limit.probe", { profileId }))).toBe("succeeded");

	const retired = await predecessor.custody("retire", { successorEpoch: 2 });
	expect(retired).toMatchObject({ epoch: 1, state: "retired" });
	const sessions = await Array.fromAsync(
		new Bun.Glob("*.json").scan(join(predecessorHome, "inference", "sessions")),
	);
	expect(sessions).toHaveLength(0);

	await predecessor.kill();
	predecessor = await bootDaemon(predecessorHome, double);
	expect(await predecessor.custody("status")).toMatchObject({ epoch: 1, state: "retired" });
	expect(await refusal(predecessor.custody("unfreeze", { successorEpoch: 2 }))).toMatch(
		/superseded or retired/u,
	);

	await successor.stop();
	const restarted = await bootDaemon(successorHome, double);
	resources.defer(() => restarted.stop());
	expect(await restarted.custody("status")).toMatchObject({
		epoch: 2,
		role: "active",
		state: "serving",
	});
}, 120_000);
