import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const profile = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const USERNAME = "hawk-bot";
const PASSWORD = "pw-7Qx2Lm9Vr4Tz8Kd1";

const outputOf = (request: Record<string, unknown>, callId: string) =>
	(request.input as { call_id?: string; output?: string }[]).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

const git = (cwd: string, ...args: string[]) => {
	const run = Bun.spawnSync(["git", ...args], {
		cwd,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
	});
	if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
	return run.stdout.toString().trim();
};

const startGitServer = async (root: string) => {
	git(root, "init", "--quiet", "--bare", "--initial-branch=main", "repo.git");
	git(root, "init", "--quiet", "--initial-branch=main", "seed");
	const seed = join(root, "seed");
	git(
		seed,
		"-c",
		"user.name=Seed",
		"-c",
		"user.email=seed@example.test",
		"commit",
		"--allow-empty",
		"-qm",
		"Seed",
	);
	git(seed, "push", "--quiet", join(root, "repo.git"), "main");
	const tls = join(root, "tls");
	const openssl = Bun.spawnSync(
		[
			"openssl",
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=127.0.0.1",
			"-keyout",
			`${tls}.key`,
			"-out",
			`${tls}.crt`,
		],
		{ stdout: "ignore", stderr: "pipe" },
	);
	if (openssl.exitCode !== 0) throw new Error(openssl.stderr.toString());
	const authorized: { username: string; password: string; path: string }[] = [];
	const refused: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		tls: { cert: Bun.file(`${tls}.crt`), key: Bun.file(`${tls}.key`) },
		fetch: async (request) => {
			const url = new URL(request.url);
			const pushing =
				url.pathname.endsWith("/git-receive-pack") ||
				url.searchParams.get("service") === "git-receive-pack";
			const basic = /^Basic (.+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
			const [username = "", password = ""] = basic ? atob(basic).split(":") : [];
			if (pushing && (username !== USERNAME || password !== PASSWORD)) {
				refused.push(url.pathname);
				return new Response("auth required", {
					status: 401,
					headers: { "WWW-Authenticate": 'Basic realm="hawk"' },
				});
			}
			if (pushing) authorized.push({ username, password, path: url.pathname });
			const cgi = Bun.spawn(["git", "http-backend"], {
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					GIT_PROJECT_ROOT: root,
					GIT_HTTP_EXPORT_ALL: "1",
					REQUEST_METHOD: request.method,
					PATH_INFO: url.pathname,
					QUERY_STRING: url.search.slice(1),
					CONTENT_TYPE: request.headers.get("content-type") ?? "",
					HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
					HTTP_GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
					...(pushing ? { REMOTE_USER: username } : {}),
				},
				stdin: request.body ? new Uint8Array(await request.arrayBuffer()) : "ignore",
				stdout: "pipe",
				stderr: "ignore",
			});
			const raw = new Uint8Array(await new Response(cgi.stdout).arrayBuffer());
			await cgi.exited;
			const text = new TextDecoder("latin1").decode(raw);
			const split = text.indexOf("\r\n\r\n");
			const headerEnd = split >= 0 ? split + 4 : text.indexOf("\n\n") + 2;
			const headers = new Headers();
			let status = 200;
			for (const line of text.slice(0, headerEnd).split(/\r?\n/u)) {
				const colon = line.indexOf(":");
				if (colon <= 0) continue;
				const name = line.slice(0, colon).trim();
				const value = line.slice(colon + 1).trim();
				if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
				else headers.append(name, value);
			}
			return new Response(raw.slice(headerEnd), { status, headers });
		},
	});
	return { origin: `https://127.0.0.1:${server.port}`, authorized, refused, server };
};

const pushFromThread = async (
	loginOrigin: (served: string) => string,
	assertions: (
		said: string,
		served: Awaited<ReturnType<typeof startGitServer>>,
		root: string,
	) => void,
) => {
	const root = await mkdtemp(join(tmpdir(), "hh-git-push-"));
	const served = await startGitServer(root);
	const work = join(root, "thread");
	const cmd = [
		`mkdir -p ${work} && cd ${work}`,
		"export GIT_SSL_NO_VERIFY=1 GIT_TERMINAL_PROMPT=0",
		`git clone --quiet ${served.origin}/repo.git clone 2>&1 && cd clone`,
		"git -c user.name=Thread -c user.email=thread@example.test commit --allow-empty -qm 'From the thread'",
		"git push origin main 2>&1; echo push=$?",
	].join("\n");
	const { endpoint } = startResponses((request) => {
		const output = outputOf(request, "push-1");
		if (output === undefined)
			return [{ name: "exec_command", id: "push-1", args: { cmd, yield_time_ms: 30000 } }];
		return `Git said: ${output}`;
	});
	const host = await startHost(endpoint.url.origin);
	const stored = loginOrigin(served.origin);
	try {
		await expect(
			host.call("capability.secret.set", {
				name: "plain_http_login",
				value: PASSWORD,
				origin: "http://127.0.0.1:1",
			}),
		).rejects.toThrow(/https/u);
		await host.call("capability.secret.set", {
			name: "hawk_git",
			value: PASSWORD,
			origin: stored.replace("https://", ""),
			username: USERNAME,
		});
		const listed = (await host.call("capability.secret.list", {})) as {
			secrets: { name: string; origin?: string }[];
		};
		expect(listed.secrets).toContainEqual(
			expect.objectContaining({ name: "hawk_git", origin: stored }),
		);
		const threadId = "thr_01J9MANT000000000000000401";
		await host.call("thread.create", { threadId, title: "Push", inferenceProfileId: profile });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.submit", { threadId, text: "Push a commit to the team repository." });
		const said = await until(async () => {
			const entries = JSON.stringify(
				await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				}),
			);
			return entries.includes("Git said:") ? entries : undefined;
		}, 90000);
		expect(said).not.toContain(PASSWORD);
		assertions(said, served, root);
	} finally {
		await host.stop();
		endpoint.stop(true);
		served.server.stop(true);
		await rm(root, { recursive: true, force: true });
	}
};

test("a git push inside a thread uses the login the owner stored for that site", async () => {
	await pushFromThread(
		(origin) => origin,
		(said, served, root) => {
			expect(said).toContain("push=0");
			expect(served.authorized.length).toBeGreaterThan(0);
			expect(served.authorized.every((seen) => seen.username === USERNAME)).toBe(true);
			expect(served.authorized.every((seen) => seen.password === PASSWORD)).toBe(true);
			expect(git(root, "--git-dir=repo.git", "log", "-1", "--format=%s", "main")).toBe(
				"From the thread",
			);
		},
	);
}, 180000);

test("a login stored for another site is never offered, so the push is refused", async () => {
	await pushFromThread(
		(origin) => `https://127.0.0.1:${Number(new URL(origin).port) + 1}`,
		(said, served, root) => {
			expect(said).toMatch(/push=128/u);
			expect(said).toMatch(/could not read Username|Authentication failed/u);
			expect(served.authorized).toEqual([]);
			expect(served.refused.length).toBeGreaterThan(0);
			expect(git(root, "--git-dir=repo.git", "log", "-1", "--format=%s", "main")).toBe("Seed");
		},
	);
}, 180000);
