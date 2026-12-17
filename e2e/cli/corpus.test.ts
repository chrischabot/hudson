import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { compileCli } from "../../apps/cli/src/build-cli.ts";
import { toolSession } from "../runner/tool-session.ts";

const REPO = resolve(import.meta.dir, "../..");
let scratch = "";
let binary = "";
let home = "";

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), "hh-cli-corpus-"));
	binary = join(scratch, "hudson");
	home = join(scratch, "home");
	compileCli(REPO, binary);
}, 120000);

afterAll(async () => {
	await rm(scratch, { recursive: true, force: true });
}, 120000);

const env = () => ({ PATH: "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" });

const normalize = (text: string) =>
	text
		.replaceAll(home, "<HOME>")
		.replace(/thr_[0-9A-Z]{26}/gu, "<THREAD>")
		.replace(/acct_[0-9a-z]{26}/gu, "<ACCOUNT>")
		.replace(/dlv_[0-9a-z]{26}/gu, "<DELIVERY>")
		.replace(/pid=\d+, version=[0-9.]+/gu, "pid=<PID>, version=<VERSION>");

function hudson(...args: string[]) {
	const run = Bun.spawnSync([binary, ...args], { env: env(), stdout: "pipe", stderr: "pipe" });
	return {
		raw: run.stdout.toString(),
		out: normalize(run.stdout.toString()),
		err: normalize(run.stderr.toString()),
		code: run.exitCode,
	};
}

const NOT_RUNNING = "The Hudson daemon is not running; start it with hudson daemon run.\n";
const THREAD_USAGE = `Usage: hudson thread list [--json]
       hudson thread create [--title TITLE] [--json]
       hudson thread inspect THREAD [--json]
       hudson thread send THREAD MESSAGE... [--steer|--follow-up] [--json]
       hudson thread rename THREAD TITLE... [--json]
       hudson thread configure THREAD [--codemode on|off] [--model MODEL] [--effort LEVEL] [--json]
       hudson thread archive THREAD [--json]
       hudson thread fork THREAD --entry ENTRY [--title TITLE] [--worktree] [--json]
       hudson thread rewind THREAD --entry ENTRY [--regenerate] [--restore-files] [--json]
       hudson thread refresh THREAD [--json]
`;

test("the installed CLI ships a working sibling browser helper with all required commands", () => {
	const stage = Bun.spawnSync(
		[process.execPath, join(REPO, "apps/cli/src/build-browser.ts"), scratch],
		{ cwd: scratch, stdout: "pipe", stderr: "pipe" },
	);
	if (stage.exitCode !== 0) throw new Error(stage.stderr.toString());
	const helper = join(scratch, "hudson-browse");
	const inventory = () =>
		Bun.spawnSync([helper, "tools"], { cwd: scratch, env: env(), stdout: "pipe", stderr: "pipe" });
	const listing = inventory();
	expect(listing.exitCode).toBe(0);
	expect(listing.stderr.toString()).toBe("");
	const names = listing.stdout
		.toString()
		.split("\n")
		.map((line) => line.trim().split(/\s+/u)[0]);
	for (const name of ["status", "demonstrate", "snapshot", "upload", "drag", "network", "eval"])
		expect(names).toContain(name);
	const refuted = Bun.spawnSync(
		[process.execPath, join(REPO, "apps/cli/src/build-browser.ts"), scratch],
		{
			env: { ...env(), HUDSON_BROWSE_BIN: join(scratch, "missing") },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	expect(refuted.exitCode).not.toBe(0);
	expect(inventory().stdout.toString()).toEqual(listing.stdout.toString());
}, 30000);

test(
	"Every owner verb answers byte for byte with its exit code, before, during and after the daemon",
	async () => {
		const expectRun = (
			args: readonly string[],
			expected: { out?: string; err?: string; code: number },
		) => {
			const run = hudson(...args);
			expect({ args, out: run.out, err: run.err, code: run.code }).toEqual({
				args,
				out: expected.out ?? "",
				err: expected.err ?? "",
				code: expected.code,
			});
			return run;
		};

		expectRun(["daemon", "status"], { out: "Daemon is not running.\n", code: 69 });
		expectRun(["daemon", "status", "--json"], {
			out: '{"running":false,"home":"<HOME>"}\n',
			code: 69,
		});
		for (const verb of [
			["thread", "list"],
			["thread", "create", "--title", "Early"],
			["memory", "list"],
			["project", "list"],
			["harness", "list"],
			["attach", "thr_00000000000000000000000000"],
		])
			expectRun(verb, { err: NOT_RUNNING, code: 69 });
		expectRun(["thread", "list", "--json"], {
			err: `{"error":{"code":"daemon_unavailable","message":"${NOT_RUNNING.trim()}"}}\n`,
			code: 69,
		});
		for (const args of [
			["thread", "bogus"],
			["thread", "send", "thr_00000000000000000000000000"],
		]) {
			const usage = hudson(...args);
			expect({
				args,
				out: usage.out,
				head: usage.err.slice(0, THREAD_USAGE.length),
				code: usage.code,
			}).toEqual({
				args,
				out: "",
				head: THREAD_USAGE,
				code: 64,
			});
			expect(usage.err.slice(THREAD_USAGE.length)).toMatch(/^( {7}hudson thread .+\n)*$/u);
		}
		expectRun(["memory", "list", "nothome"], {
			err: "Usage: hudson memory list [HOME] [--query TEXT] [--limit 1..200] [--json]\n",
			code: 64,
		});
		const retired = hudson("mail", "list");
		expect({ code: retired.code, head: retired.err.split("\n")[0] }).toEqual({
			code: 64,
			head: "Unknown command: mail",
		});
		const codexStatus = hudson("codex-token", "status");
		expect({ code: codexStatus.code, err: codexStatus.err }).toEqual({
			code: 64,
			err: "Usage: hudson codex-token --socket <path>\n",
		});
		expectRun(["attach"], {
			err: "Usage: hudson attach THREAD [--follow|--no-follow] [--json]\n",
			code: 64,
		});
		expectRun(["symbolicate"], {
			err: "Usage: hudson symbolicate CRASH.json [--symbols DIR]\n",
			code: 64,
		});

		const daemon = Bun.spawn([binary, "daemon", "run"], {
			env: env(),
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			const deadline = performance.now() + 30000;
			while (hudson("daemon", "status").code !== 0) {
				if (daemon.exitCode !== null || performance.now() > deadline)
					throw new Error(
						daemon.exitCode === null
							? "Daemon readiness timed out."
							: await new Response(daemon.stderr).text(),
					);
				await Bun.sleep(100);
			}
			expectRun(["daemon", "status"], {
				out: "Daemon running (pid=<PID>, version=<VERSION>).\n",
				code: 0,
			});
			const call = openOwnerSocket(JSON.parse(await readFile(join(home, "daemon.json"), "utf8")));
			const skills = await call("capability.list", { type: "skill", scope: "bundled" });
			const expectedSkills = (
				await readdir(join(REPO, "packages/agent/skills"), { withFileTypes: true })
			)
				.filter((e) => e.isDirectory())
				.map((e) => e.name)
				.sort();
			expect(expectedSkills).toContain("hudson-guide");
			expect(
				(Array.isArray(skills.items) ? skills.items : []).map((item) => item.name).sort(),
			).toEqual(expectedSkills);
			const command = join(scratch, "profile.ts");
			await writeFile(
				command,
				`#!${process.execPath}\n${await readFile(join(REPO, "e2e/broker/fixtures/profile-app-server.ts"), "utf8")}`,
				{ mode: 0o700 },
			);
			await call("capability.server.save", {
				name: "journal",
				entry: { transport: { type: "codex", server: "journal", command } },
				gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
			});
			const { tools } = await call("capability.tools", { server: "journal" });
			expect(tools).toContainEqual(
				expect.objectContaining({ name: "find", visibility: ["model"] }),
			);
			expectRun(["init", "--no-login", "--name", "Ada", "--timezone", "Europe/Amsterdam"], {
				out: "Hudson is set up for Ada (Europe/Amsterdam), but no ChatGPT subscription is signed in, so your Chief cannot answer yet.\nNext: run hudson init again to sign in, then hudson project open.\n",
				code: 0,
			});
			expectRun(["init", "--no-login", "--name", "Grace"], {
				out: "Hudson is set up for Grace (Europe/Amsterdam), but no ChatGPT subscription is signed in, so your Chief cannot answer yet.\nNext: run hudson init again to sign in, then hudson project open.\n",
				code: 0,
			});
			expectRun(["init", "--no-login", "--timezone", "Mars/Olympus"], {
				err: "Unknown time zone Mars/Olympus.\n",
				code: 1,
			});
			const chief = JSON.parse(hudson("init", "--no-login", "--json").raw);
			expect(chief).toMatchObject({ ownerName: "Grace", timezone: "Europe/Amsterdam" });

			const created = expectRun(["thread", "create", "--title", "Hello"], {
				out: "Created Hello (<THREAD>). Send it a message with hudson thread send <THREAD> MESSAGE.\n",
				code: 0,
			});
			const thread = /thr_[0-9A-Z]{26}/u.exec(created.raw)?.[0] ?? "";
			expectRun(["thread", "inspect", thread], {
				out: "<THREAD>  Hello  live\n",
				code: 0,
			});
			expectRun(["attach", thread], { out: "Hello has no messages yet.\n", code: 0 });
			expectRun(["thread", "rename", thread, "Second", "title"], {
				out: "Renamed <THREAD> to Second title.\n",
				code: 0,
			});
			expectRun(["thread", "send", thread, "hello", "there"], {
				out: "Sent to Second title. Follow the reply with hudson attach <THREAD>.\n",
				code: 0,
			});
			const listed = hudson("thread", "list");
			expect(listed.code).toBe(0);
			expect(listed.out.split("\n").filter(Boolean).sort()).toEqual(
				["<THREAD>  Chief", "<THREAD>  Chief's staff", "<THREAD>  Second title"].sort(),
			);
			expectRun(["thread", "archive", thread], { out: "Archived <THREAD>.\n", code: 0 });
			expectRun(["thread", "inspect", "thr_00000000000000000000000000"], {
				err: "Thread <THREAD> not found\n",
				code: 1,
			});
			expectRun(["memory", "list"], { out: "No memory entries.\n", code: 0 });
			expectRun(["project", "list"], { out: "No projects.\n", code: 0 });
		} finally {
			daemon.kill("SIGTERM");
			await daemon.exited;
		}
		expectRun(["daemon", "status"], { out: "Daemon is not running.\n", code: 69 });
		expectRun(["thread", "list"], { err: NOT_RUNNING, code: 69 });
	},
	{ timeout: 120000 },
);

test("the packaged runner starts a Code Mode worker and QuickJS and reads a real file outside the source tree", async () => {
	const run = {
		name: "exec",
		args: {
			source:
				'const file = await tools.read({path:"atlas.txt"}); return {seen:file.text,count:file.totalLines};',
		},
	};
	const { outputs } = await toolSession(
		[
			run,
			{
				name: "exec",
				args: {
					source: 'return (await tools.grep({pattern:"Polaris",path:"atlas.txt"})).totalMatches;',
				},
			},
		],
		{
			runner: binary,
			prepare: async (dir) => writeFile(join(dir, "atlas.txt"), "Polaris 東京 🧭\n"),
		},
	);
	expect(outputs[0]).toContain("Polaris 東京 🧭");
	expect(JSON.parse(outputs[0] ?? "").count).toBe(1);
	expect(outputs[1]).toBe("1");
}, 90000);
