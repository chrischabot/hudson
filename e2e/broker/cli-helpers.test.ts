import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { hudson } from "../edge/cli.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const profile = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const ASK_HELPER = new URL("./fixtures/ask-helper.ts", import.meta.url).pathname;
const MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

const outputOf = (request: Record<string, unknown>, callId: string) =>
	(request.input as { call_id?: string; output?: string }[]).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

const run = async (args: readonly string[], env: Record<string, string>, stdin = "") => {
	const proc = Bun.spawn([process.execPath, MAIN, ...args], {
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "en_US.UTF-8", ...env },
		stdin: new TextEncoder().encode(stdin),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, stdout, stderr };
};

test("a git command inside a thread asks the broker for its credential through the runner's helper socket", async () => {
	const { endpoint } = startResponses((request) => {
		const output = outputOf(request, "git-1");
		if (output === undefined)
			return [
				{
					name: "exec_command",
					id: "git-1",
					args: {
						cmd: `GIT_TRACE=1 git credential fill 2>&1 <<'EOF'\nprotocol=https\nhost=git.example.test\npath=team/repo.git\n\nEOF\necho fill=$?; ${process.execPath} ${ASK_HELPER} git.example.test`,
						yield_time_ms: 30000,
					},
				},
			];
		return `Git said: ${output}`;
	});
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000301";
		await host.call("thread.create", { threadId, title: "Git", inferenceProfileId: profile });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.submit", { threadId, text: "Fetch the team repository." });
		const said = await until(async () => {
			const entries = JSON.stringify(
				await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				}),
			);
			return entries.includes("Git said:") ? entries : undefined;
		}, 60000);
		expect(said).toMatch(/run_command:[^\n]*git-credential[^\n]*get/u);
		expect(said).toContain("fill=128");
		expect(said).toContain('helper={\\"none\\":true}');
		expect(said).not.toContain("password=");
		const helpers = async () =>
			(await readdir(host.home)).filter((name) => /^helper-[a-f0-9]+\.sock$/u.test(name));
		expect(await helpers()).toHaveLength(1);
		await host.call("thread.delete", { threadId });
		expect(await helpers()).toEqual([]);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);

test("the git credential helper speaks Git's grammar and hands over only a matched login", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hh-cred-"));
	const socketPath = join(dir, "helper.sock");
	const asked: unknown[] = [];
	const server = createServer((socket) => {
		let buffered = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			buffered += chunk;
			if (!buffered.includes("\n")) return;
			const request = JSON.parse(buffered.trim()) as { host: string };
			asked.push(request);
			socket.end(
				`${JSON.stringify(
					request.host === "git.example.test"
						? { username: "x-access-token", password: "ghs_example" }
						: { none: true },
				)}\n`,
			);
		});
	});
	await new Promise<void>((ready) => server.listen(socketPath, ready));
	try {
		const env = { HUDSON_HELPER_SOCKET: socketPath };
		const matched = await run(
			["git-credential", "get"],
			env,
			"protocol=https\nhost=git.example.test\npath=team/repo.git\n\n",
		);
		expect(matched).toMatchObject({
			code: 0,
			stdout: "username=x-access-token\npassword=ghs_example\n\n",
		});
		expect(asked).toEqual([
			{ op: "git.credential", host: "git.example.test", path: "team/repo.git" },
		]);
		expect(
			await run(["git-credential", "get"], env, "protocol=https\nhost=other.test\n\n"),
		).toMatchObject({
			code: 0,
			stdout: "",
		});
		expect(
			await run(["git-credential", "get"], env, "protocol=http\nhost=git.example.test\n\n"),
		).toMatchObject({ code: 0, stdout: "" });
		expect(asked).toHaveLength(2);
		expect((await run(["git-credential", "store"], env, "protocol=https\n")).code).toBe(0);
		expect((await run(["git-credential", "erase"], env, "")).code).toBe(0);
		expect((await run(["git-credential"], env)).code).toBe(2);
		expect((await run(["git-credential", "approve"], env)).code).toBe(2);
		expect((await run(["git-credential", "get"], env, "not a field\n")).code).toBe(2);
		expect((await run(["git-credential", "get"], env, `host=${"a".repeat(70_000)}\n`)).code).toBe(
			2,
		);
		expect(asked).toHaveLength(2);
		expect(
			await run(["git-credential", "get"], {}, "protocol=https\nhost=git.example.test\n\n"),
		).toMatchObject({ code: 0, stdout: "" });
	} finally {
		server.close();
		await rm(dir, { recursive: true, force: true });
	}
}, 60000);

test("gh-proxy and ssh-askpass refuse to run outside a Hudson command environment", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hh-gh-"));
	try {
		expect((await run(["gh-proxy", "repo", "view"], {})).code).toBe(2);
		const missing = await run(["gh-proxy", "repo", "view"], { HUDSON_HELPER_DIR: dir, PATH: dir });
		expect(missing.code).toBe(127);
		expect(missing.stderr).toContain("gh is not installed");
		await Bun.write(join(dir, "gh"), '#!/bin/sh\necho "token=$GH_TOKEN args=$*"\nexit 7\n');
		await Bun.$`chmod +x ${join(dir, "gh")}`;
		const shimmed = await run(["gh-proxy", "--repo", "github.com/team/repo", "issue", "list"], {
			HUDSON_HELPER_DIR: join(dir, "shim"),
			PATH: `${join(dir, "shim")}:${dir}:/usr/bin:/bin`,
		});
		expect(shimmed.code).toBe(7);
		expect(shimmed.stdout).toBe("token= args=--repo github.com/team/repo issue list\n");
		expect((await run(["ssh-askpass", "Password:"], {})).code).toBe(1);
		expect(
			(await run(["ssh-askpass"], { HUDSON_SSH_ASKPASS_SOCKET: join(dir, "none.sock") })).code,
		).toBe(1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 60000);

test("hudson proxy bridges raw bytes to a loopback port and an authenticated owner session", async () => {
	const echo = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data: (socket, data) => {
				socket.write(data);
			},
			end: (socket) => {
				socket.end();
			},
		},
	});
	const { endpoint } = startResponses();
	const host = await startHost(endpoint.url.origin);
	try {
		const looped = await hudson(host.home, ["proxy", "--tcp", String(echo.port)], "ping across\n");
		expect(looped).toMatchObject({ code: 0, stdout: "ping across\n" });
		expect((await hudson(host.home, ["proxy", "--tcp", "70000"])).code).toBe(64);
		expect((await hudson(host.home, ["proxy", "--host", "hst_elsewhere"])).code).toBe(78);
		const empty = await mkdtemp(join(tmpdir(), "hh-proxy-"));
		expect((await hudson(empty, ["proxy"], "")).code).toBe(69);
		await rm(empty, { recursive: true, force: true });

		const piped = Bun.spawn([process.execPath, MAIN, "proxy"], {
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: host.home },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		piped.stdin.write(
			encodeFramedEnvelope({
				t: "hello",
				protocol: SSP_PROTOCOL_MAJOR,
				minor: SSP_PROTOCOL_MINOR,
				role: "client",
				auth: "",
				features: [],
				compression: [],
				calls: 16,
				limits: sspSessionDefaults.limits,
				time: Date.now(),
			}),
		);
		piped.stdin.flush();
		const decoder = new FrameDecoder();
		const reader = piped.stdout.getReader();
		const headers: Record<string, unknown>[] = [];
		const nextHeader = async (t: string) => {
			for (;;) {
				const seen = headers.find((header) => header.t === t);
				if (seen) return seen;
				const { value, done } = await reader.read();
				if (done) throw new Error(`proxy closed before ${t}`);
				decoder.push(Uint8Array.from(value), (frame) =>
					headers.push(decodeEnvelope(frame).header as Record<string, unknown>),
				);
			}
		};
		expect((await nextHeader("hello.ack")).t).toBe("hello.ack");
		piped.stdin.write(
			encodeFramedEnvelope({
				t: "call",
				id: 1,
				method: "host.facts",
				params: {},
				requestId: Bun.randomUUIDv7(),
			}),
		);
		piped.stdin.flush();
		const reply = await nextHeader("res");
		expect(reply.ok).toBe(true);
		piped.stdin.end();
		expect(await piped.exited).toBe(0);
	} finally {
		echo.stop(true);
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);
