import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import { resolveHostLayout } from "@hudson/host/layout";
import * as Effect from "effect/Effect";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

const spawnHudson = (home: string, args: readonly string[]) =>
	Bun.spawn([process.execPath, MAIN, ...args], {
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});

const hudson = async (home: string, ...args: string[]) => {
	const proc = spawnHudson(home, args);
	const [code, out, err] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, out, err };
};

const lastUser = (request: Record<string, unknown>) =>
	JSON.stringify(
		(request.input as { role?: string; content?: unknown }[]).findLast(
			(item) => item.role === "user",
		)?.content ?? "",
	);

test("help lists only the commands an owner uses and every --help matches what the command accepts", async () => {
	const home = await mkdtemp(join(tmpdir(), "hh-cli-help-"));
	try {
		const help = await hudson(home, "--help");
		expect(help.code).toBe(0);
		for (const internal of [
			"runner",
			"broker",
			"sqlite-reader",
			"git-credential",
			"gh-proxy",
			"ssh-askpass",
			"codex-token",
			"guest-link",
			"container-init",
			"helper",
		])
			expect(help.out).not.toMatch(new RegExp(`^ {2}${internal} `, "mu"));
		expect(help.out).toContain("Usage: hudson <command> [arguments]");
		expect(help.out).toMatch(/^ {2}thread +List, create, message/mu);

		const threadHelp = await hudson(home, "thread", "--help");
		expect(threadHelp.code).toBe(0);
		const threadMisuse = await hudson(home, "thread", "bogus");
		expect(threadMisuse.code).toBe(64);
		expect(threadHelp.out.startsWith(threadMisuse.err.trimEnd())).toBe(true);
		for (const sub of ["delete", "export", "import", "move", "recover", "trash"])
			expect(threadHelp.out).toContain(`hudson thread ${sub}`);

		const loginHelp = await hudson(home, "login", "--help");
		expect(loginHelp.out).not.toContain("ChatGPT");
		expect(loginHelp.out).toContain("hudson login --code");
		const harnessHelp = await hudson(home, "harness", "--help");
		expect(harnessHelp.out).toContain("hudson harness switch");
		const projectHelp = await hudson(home, "project", "--help");
		expect(projectHelp.out).not.toContain("create");
		for (const [verb, misuse] of [
			["project", "bogus"],
			["memory", "bogus"],
			["inference", "bogus"],
			["init", "--bogus"],
		] as const) {
			const [verbHelp, refused] = await Promise.all([
				hudson(home, verb, "--help"),
				hudson(home, verb, misuse),
			]);
			expect(refused.code).toBe(64);
			expect(verbHelp.out.startsWith(refused.err.trimEnd())).toBe(true);
		}
		const stopHelp = await hudson(home, "stop", "--help");
		expect(stopHelp.out).toStartWith("Usage: hudson stop THREAD");
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}, 60000);

test("without a daemon the CLI says what to do and uninstall --purge never deletes a home unconfirmed", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "hh-cli-nodaemon-"));
	const home = join(scratch, "home");
	try {
		await mkdir(home, { mode: 0o700 });
		const notRunning = "The Hudson daemon is not running; start it with hudson daemon run.\n";
		expect(await hudson(home, "channel", "list")).toEqual({ code: 69, out: "", err: notRunning });
		expect(await hudson(home, "env", "refresh")).toEqual({ code: 69, out: "", err: notRunning });
		expect(await hudson(home, "status")).toEqual({
			code: 0,
			out: "Hudson 0.1.0\nDaemon     not running; start it with hudson daemon run\n",
			err: "",
		});
		const missing = await hudson(home, "symbolicate", join(scratch, "crash.json"));
		expect(missing).toEqual({
			code: 1,
			out: "",
			err: `${join(scratch, "crash.json")} does not exist.\n`,
		});

		const before = await readdir(home);
		const noIdentity = await hudson(home, "identity");
		expect(noIdentity).toEqual({
			code: 0,
			out: "This host has no identity yet; Hudson creates one the first time the daemon starts (hudson daemon run).\n",
			err: "",
		});
		const noVerify = await hudson(home, "identity", "verify");
		expect(noVerify.code).toBe(1);
		expect(noVerify.err).toContain("no identity yet");
		expect(await readdir(home)).toEqual(before);
		expect(existsSync(join(home, "identity.json"))).toBe(false);

		const created = await Effect.runPromise(loadOrCreateHostIdentity(resolveHostLayout(home)));
		const identityBytes = await readFile(join(home, "identity.json"), "utf8");
		const shown = await hudson(home, "identity");
		expect(shown.code).toBe(0);
		expect(shown.out).toStartWith(`Host ${created.hostId} (principal ${created.principalId}`);
		const verified = await hudson(home, "identity", "verify", "--json");
		expect(verified.code).toBe(0);
		expect(JSON.parse(verified.out)).toMatchObject({ verified: true, hostId: created.hostId });
		expect(await readFile(join(home, "identity.json"), "utf8")).toBe(identityBytes);
		const tampered = JSON.parse(identityBytes) as Record<string, unknown>;
		await writeFile(
			join(home, "identity.json"),
			JSON.stringify({
				...tampered,
				hostId: `${String(tampered.hostId).slice(0, -1)}${String(tampered.hostId).endsWith("a") ? "b" : "a"}`,
			}),
			{ mode: 0o600 },
		);
		const refusedVerify = await hudson(home, "identity", "verify");
		expect(refusedVerify.code).toBe(1);
		expect(refusedVerify.err).toContain("cannot verify this host");
		await writeFile(join(home, "identity.json"), identityBytes, { mode: 0o600 });

		await writeFile(join(home, "keep.txt"), "mine");
		const refused = await hudson(home, "uninstall", "--purge");
		expect(refused.code).toBe(64);
		expect(refused.err).toContain("Add --yes to confirm");
		expect(existsSync(join(home, "keep.txt"))).toBe(true);
		const preview = await hudson(home, "uninstall", "--purge", "--dry-run");
		expect(preview.code).toBe(0);
		expect(preview.out).toContain("delete");
		expect(existsSync(join(home, "keep.txt"))).toBe(true);

		const gone = join(scratch, "never-made");
		expect(await hudson(gone, "uninstall")).toEqual({
			code: 0,
			out: `Nothing to uninstall: ${gone} does not exist.\n`,
			err: "",
		});

		const units = join(scratch, "units");
		await mkdir(units);
		const otherUnit = [
			"<plist><dict><key>EnvironmentVariables</key><dict>",
			"<key>HUDSON_HOME</key><string>/elsewhere/.hudson</string>",
			"</dict></dict></plist>",
		].join("\n");
		for (const name of ["app.hudson.host.plist", "hudson-host.service"])
			await writeFile(join(units, name), otherUnit);
		const takeover = await hudson(
			home,
			"service",
			"install",
			"--unit-dir",
			units,
			"--binary",
			process.execPath,
		);
		expect(takeover.code).toBe(1);
		expect(takeover.err).toContain("already runs the Hudson home at /elsewhere/.hudson");
		expect(await readFile(join(units, "app.hudson.host.plist"), "utf8")).toBe(otherUnit);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}, 60000);

test("an owner talks to a thread, answers an approval, and pauses and resumes the host from the CLI", async () => {
	const { endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Rivers" });
		const asked = lastUser(request);
		if (asked.includes("Force push")) {
			const output = (request.input as { call_id?: string; output?: string }[]).findLast(
				(item) => item.call_id === "push-1" && typeof item.output === "string",
			)?.output;
			if (output === undefined)
				return [
					{
						name: "exec_command",
						id: "push-1",
						args: { cmd: "git push --force origin main; true", yield_time_ms: 30000 },
					},
				];
			return "Push finished after approval.";
		}
		if (asked.includes("second")) return "The Amazon is second.";
		return "The Nile is the longest river.";
	});
	const host = await startHost(endpoint.url.origin);
	let follower: ReturnType<typeof spawnHudson> | undefined;
	try {
		const init = await hudson(host.home, "init", "--no-login", "--profile", PROFILE);
		expect(init.code).toBe(0);
		expect(init.out).toContain("set up for you (");
		const threadId = "thr_01J9MANT000000000000000801";
		await host.call("thread.create", { threadId, title: "Rivers", inferenceProfileId: PROFILE });

		const listed = await hudson(host.home, "thread", "list");
		expect(listed.out).toContain(`${threadId}  Rivers\n`);
		expect(listed.out).toMatch(/^thr_\w+ {2}Chief$/mu);
		expect(listed.out).not.toContain("Untitled");

		const sent = await hudson(host.home, "thread", "send", threadId, "Which river is longest?");
		expect(sent).toEqual({
			code: 0,
			out: `Sent to Rivers. Follow the reply with hudson attach ${threadId}.\n`,
			err: "",
		});
		const transcript = () => hudson(host.home, "attach", threadId, "--no-follow");
		await until(async () =>
			(await transcript()).out.includes("Hudson: The Nile") ? true : undefined,
		);
		expect((await transcript()).out).toBe(
			"Rivers\n\nYou: Which river is longest?\nHudson: The Nile is the longest river.\n",
		);
		expect((await hudson(host.home, "thread", "inspect", threadId)).out).toBe(
			`${threadId}  Rivers  live\n`,
		);

		const status = await hudson(host.home, "status");
		expect(status.out).toContain("Account    set up with its Chief\n");
		expect(status.out).toMatch(/^Threads {4}\d+/mu);
		expect(status.out).not.toContain("Paused");

		expect(await hudson(host.home, "pause")).toMatchObject({
			code: 0,
			out: "Paused all agent work on this host. Resume it with hudson resume.\n",
		});
		expect((await hudson(host.home, "status")).out).toContain(
			"Paused     all agent work on this host; run hudson resume\n",
		);
		expect((await transcript()).out).toContain("Hudson: The Nile is the longest river.");
		expect(await hudson(host.home, "pause", "bogus", "x")).toMatchObject({ code: 64 });
		await hudson(host.home, "thread", "send", threadId, "And the second longest?");
		await Bun.sleep(3000);
		expect((await transcript()).out).not.toContain("Amazon");
		expect(await hudson(host.home, "resume")).toMatchObject({
			code: 0,
			out: "Resumed all agent work on this host.\n",
		});
		await until(
			async () =>
				(await transcript()).out.includes("Hudson: The Amazon is second.") ? true : undefined,
			30000,
		);

		follower = spawnHudson(host.home, ["attach", threadId, "--follow"]);
		let followed = "";
		const reading = (async () => {
			const decoder = new TextDecoder();
			for await (const chunk of follower.stdout) followed += decoder.decode(chunk);
		})();
		await until(async () => (followed.includes("Following new messages") ? true : undefined));
		await hudson(host.home, "thread", "send", threadId, "Force push main.");
		await until(async () =>
			followed.includes("Hudson is waiting for your approval") ? true : undefined,
		);
		expect(followed).toContain("You: Force push main.\n");
		expect(followed).toContain("  Hudson is running: git push --force origin main; true\n");

		const approvals = await hudson(host.home, "approval", "list");
		const approvalId = /^(int_\w+) {2}Rivers: git push --force origin main; true/mu.exec(
			approvals.out,
		)?.[1];
		expect(approvalId).toBeDefined();
		expect(approvals.out).not.toContain(threadId);
		expect(await hudson(host.home, "approval", "allow", String(approvalId))).toMatchObject({
			code: 0,
			out: "Allowed git push --force origin main; true.\n",
		});
		await until(async () =>
			followed.includes("Hudson: Push finished after approval.") ? true : undefined,
		);
		follower.kill("SIGINT");
		expect(await follower.exited).toBe(0);
		await reading;
		expect(await hudson(host.home, "approval", "allow", String(approvalId))).toMatchObject({
			code: 1,
			err: `No approval ${approvalId} is waiting; it may already be answered. See hudson approval list.\n`,
		});

		const refreshed = await hudson(host.home, "env", "refresh");
		expect(refreshed.code).toBe(0);
		expect(refreshed.out).toMatch(/^ {2}claude +not found/mu);

		expect(await hudson(host.home, "events", "sources")).toEqual({
			code: 0,
			out: "No event sources.\n",
			err: "",
		});
		const { rows } = (await host.call("account.read", { view: "overview" })) as {
			rows: { id: string }[];
		};
		const unknownView = await hudson(host.home, "project", "read", String(rows[0]?.id), "summary");
		expect(unknownView.code).not.toBe(0);
		expect(unknownView.err).toContain("There is no summary view. Choose one of overview,");
		expect(await hudson(host.home, "project", "status", String(rows[0]?.id))).toMatchObject({
			code: 0,
			out: expect.stringMatching(/^.+'s account Home \(.+\)\nStatus: active\n0 projects, /u),
		});

		const again = await hudson(host.home, "daemon", "run");
		expect(again.code).toBe(1);
		expect(again.err).toContain("A Hudson daemon is already running for");
	} finally {
		follower?.kill("SIGKILL");
		await host.stop();
		endpoint.stop(true);
	}
}, 180000);
