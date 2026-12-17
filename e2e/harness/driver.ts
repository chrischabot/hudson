import { Database } from "bun:sqlite";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { encodeUlidAt } from "@hudson/shared/identity";
import { startResponses } from "../executive/fixtures/responses.ts";
import {
	killProcessGroup,
	terminateProcessGroup,
	trackSubprocess,
	untrackProcessGroup,
} from "../process-group.ts";

export const profileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

export const ulid = () => encodeUlidAt(Date.now());

export const newThreadId = () => `thr_${ulid()}`;

export async function until<T>(probe: () => Promise<T | undefined>, timeout = 20000): Promise<T> {
	const deadline = performance.now() + timeout;
	let last: unknown;
	while (performance.now() < deadline) {
		try {
			const value = await probe();
			if (value !== undefined) return value;
		} catch (error) {
			last = error;
		}
		await Bun.sleep(50);
	}
	throw new Error(`Timed out waiting for Hudson state${last ? `: ${String(last)}` : ""}`);
}

export interface VendorEvent {
	readonly harness: string;
	readonly event: string;
	readonly pid?: number;
	readonly session?: string;
	readonly text?: string;
	readonly resume?: string | null;
	readonly ok?: boolean;
	readonly detail?: string | null;
	readonly code?: string;
}

export async function startHarnessHost() {
	const root = await mkdtemp(join(tmpdir(), "hh-harness-"));
	const home = join(root, "home");
	const bin = join(root, "bin");
	const state = join(root, "state");
	await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(bin), mkdir(state)]);
	const fake = new URL("./fixtures/fake-vendor.ts", import.meta.url).pathname;
	for (const [name, harness] of [
		["codex", "codex"],
		["claude", "claude"],
		["agy", "antigravity"],
	] as const) {
		const path = join(bin, name);
		await writeFile(
			path,
			`#!/bin/sh\nHH_FAKE_STATE='${state}' exec '${process.execPath}' '${fake}' ${harness} "$@"\n`,
		);
		await chmod(path, 0o755);
	}
	const { endpoint } = startResponses(() => "Hudson native answered.");
	const env = {
		PATH: `${bin}:/usr/bin:/bin`,
		LANG: "en_US.UTF-8",
		HOME: root,
	};
	const proc = Bun.spawn(
		[
			process.execPath,
			new URL("./fixtures/host-process.ts", import.meta.url).pathname,
			home,
			endpoint.url.origin,
		],
		{ env, detached: true, ipc: () => {}, stdin: "ignore", stdout: "ignore", stderr: "pipe" },
	);
	trackSubprocess(proc);
	const stderr = new Response(proc.stderr).text();
	try {
		const connected = await until(async () => {
			if (proc.exitCode !== null) throw new Error(await stderr);
			const text = await readFile(join(home, "daemon.json"), "utf8").catch(() => undefined);
			if (!text) return undefined;
			const record = JSON.parse(text) as {
				ownerSock: string;
				ownerToken: string;
				daemonSock: string;
				token: string;
				hostId: string;
			};
			const call = openOwnerSocket(record, 60000);
			const identity = await call("host.identity");
			return identity.hostId === record.hostId ? { call, record } : undefined;
		}, 30000);
		const call = (method: string, params: Record<string, unknown> = {}) =>
			connected.call(method, params, Bun.randomUUIDv7()) as Promise<Record<string, unknown>>;
		const peer = openOwnerSocket(
			{ ownerSock: connected.record.daemonSock, ownerToken: connected.record.token },
			60000,
		);
		const vendor = async (): Promise<VendorEvent[]> =>
			(await readFile(join(state, "vendor.jsonl"), "utf8").catch(() => ""))
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as VendorEvent);
		const cli = async (...args: string[]) => {
			const child = Bun.spawn(
				[
					process.execPath,
					new URL("../../apps/cli/src/main.ts", import.meta.url).pathname,
					...args,
				],
				{ env: { ...env, HUDSON_HOME: home }, stdout: "pipe", stderr: "pipe" },
			);
			const [stdout, err, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { stdout, stderr: err, code };
		};
		const entries = async (thread: string) =>
			JSON.stringify(
				await call("thread.entries", { thread, conversation: "active", bodies: "full" }),
			);
		const answered = (thread: string, text: string, timeout = 30000) =>
			until(async () => ((await entries(thread)).includes(text) ? true : undefined), timeout);
		const approveNext = async (thread: string, allow = true) => {
			const id = await until(async () => {
				const listed = await cli("approval", "list", thread, "--json");
				const pending = JSON.parse(listed.stdout).pending as { id: string }[];
				return pending[0]?.id;
			}, 30000);
			const decided = await cli("approval", allow ? "allow" : "deny", id, "--json");
			if (decided.code !== 0) throw new Error(decided.stderr);
			return id;
		};
		const runnerPid = (thread: string) =>
			until(async () => {
				const db = new Database(join(home, "host.sqlite"), { readonly: true });
				try {
					return (
						db
							.query<{ pid: number }, [string]>(
								"SELECT pid FROM runners WHERE thread_id=? AND mode='work' AND state='connected'",
							)
							.get(thread)?.pid ?? undefined
					);
				} finally {
					db.close();
				}
			});
		const usage = async (thread: string) =>
			(
				(await call("inference.usage.query", {
					scope: { kind: "thread", id: thread },
					range: { from: 0, to: Date.now() + 60000 },
					bucket: "raw",
				})) as { rows: Record<string, unknown>[] }
			).rows;
		return {
			home,
			state,
			call,
			peer: (method: string, params: Record<string, unknown> = {}) => peer(method, params),
			cli,
			vendor,
			entries,
			answered,
			approveNext,
			runnerPid,
			usage,
			stop: async () => {
				await terminateProcessGroup(proc, 10_000);
				endpoint.stop(true);
				await rm(root, { recursive: true, force: true });
			},
		};
	} catch (err) {
		killProcessGroup(proc.pid, "SIGKILL");
		await proc.exited.catch(() => {});
		untrackProcessGroup(proc.pid);
		endpoint.stop(true);
		await rm(root, { recursive: true, force: true });
		throw err;
	}
}

export const ownerRenderRule = () => ({
	rule: {
		id: `rs_${ulid()}`,
		statement: "Ask me before rendering HTML.",
		scope: { kind: "account" },
		match: { tools: ["html_render"] },
		effect: "ask",
		createdAt: new Date().toISOString(),
	},
});

export const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
};

const PROVIDERS = { codex: "openai", claude: "anthropic", antigravity: "google" } as const;
const NATIVE_RESUME = {
	codex: "thread/resume",
	claude: "spawn",
	antigravity: "session/resume",
} as const;

type ExternalHarness = keyof typeof PROVIDERS;

export async function crossHarnessTurns(
	host: Awaited<ReturnType<typeof startHarnessHost>>,
	from: ExternalHarness,
	to: ExternalHarness | "native",
	options: { readonly deny?: boolean } = {},
) {
	const thread = newThreadId();
	const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
		try {
			return await run();
		} catch (error) {
			const tail = (await host.vendor()).slice(-4).map((e) => JSON.stringify(e).slice(0, 300));
			throw new Error(`${from}->${to} ${name}: ${String(error)}\n${tail.join("\n")}`);
		}
	};
	await host.call("thread.create", {
		threadId: thread,
		harness: from,
		inferenceProfileId: profileId,
	});
	await host.call("rules.set", ownerRenderRule());
	await host.call("thread.submit", { thread, text: `Please [render] the ${from} card.` });
	await step("approve", () => host.approveNext(thread, !options.deny));
	await step("held answer", () =>
		host.answered(
			thread,
			options.deny ? `${from} answered bridge refused:` : `${from} answered bridge rendered.`,
		),
	);
	const session = (await host.vendor()).findLast(
		(e) => e.harness === from && e.event === "prompt" && e.text?.includes(`${from} card`),
	)?.session;
	if (!session) throw new Error(`No ${from} session was recorded`);

	await host.call("thread.submit", { thread, text: "Work on this [hang] task." });
	const vendorPid = Number(
		await step("hang", () =>
			until(() => readFile(join(host.state, `hang-${from}.pid`), "utf8").catch(() => undefined)),
		),
	);
	const runner = await step("runner pid", () => host.runnerPid(thread));
	process.kill(runner, "SIGKILL");
	await step("runner death", () => until(async () => (alive(runner) ? undefined : true)));

	await host.call("thread.submit", { thread, text: "Carry on after the crash." });
	await step("answer after crash", () => host.answered(thread, `${from} answered.`));
	await step("orphan vendor reaped", () =>
		until(async () => (alive(vendorPid) ? undefined : true)),
	);
	const events = await host.vendor();
	const resumed = events.findLast((e) => e.harness === from && e.event === NATIVE_RESUME[from]);
	const resumedSession = from === "claude" ? resumed?.resume : resumed?.session;
	const afterCrash = events.findLast(
		(e) => e.event === "prompt" && e.text?.includes("Carry on after the crash."),
	);

	const switched = await host.cli("harness", "switch", thread, to, "--json");
	if (switched.code !== 0) throw new Error(switched.stderr);
	await host.call("thread.submit", { thread, text: `Hand over to ${to}.` });
	await step("handoff answer", () =>
		host.answered(thread, to === "native" ? "Hudson native answered." : `${to} answered.`),
	);
	const handoff = (await host.vendor()).findLast(
		(e) => e.harness === to && e.event === "prompt" && e.text?.includes(`Hand over to ${to}.`),
	);
	const injected = (await host.vendor()).findLast((e) => e.harness === to && e.event === "inject");
	const carried = `${injected?.text ?? ""}\n${handoff?.text ?? ""}`;
	const usage = await step("usage", () =>
		until(async () => {
			const rows = await host.usage(thread);
			const count = (provider: string) => rows.filter((row) => row.provider === provider).length;
			return count(PROVIDERS[from]) >= 2 && (to === "native" || count(PROVIDERS[to]) >= 1)
				? rows
				: undefined;
		}),
	);
	return { thread, session, vendorPid, resumedSession, afterCrash, handoff, carried, usage };
}
