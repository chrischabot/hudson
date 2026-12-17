import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeSspSession } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

const REPO = resolve(import.meta.dir, "../..");
const LEDGER_SERVER = join(REPO, "e2e/broker/fixtures/ledger-mcp-server.ts");
let home = "";
let work = "";
let daemon: Bun.Subprocess | undefined;
let scope: Scope.Closeable;
let session: Effect.Success<ReturnType<typeof makeSspSession>>;

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "hh-capability-"));
	work = await mkdtemp(join(tmpdir(), "hh-capability-work-"));
	daemon = Bun.spawn([process.execPath, join(REPO, "apps/cli/src/main.ts"), "daemon", "run"], {
		cwd: REPO,
		env: {
			PATH: "/usr/bin:/bin",
			HUDSON_HOME: home,
			HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS: "1",
			LANG: "en_US.UTF-8",
		},
		stdout: "ignore",
		stderr: "pipe",
	});
	const deadline = performance.now() + 30000;
	while (!(await Bun.file(join(home, "daemon.json")).exists())) {
		if (daemon.exitCode !== null || performance.now() > deadline)
			throw new Error(await new Response(daemon.stderr as ReadableStream).text());
		await Bun.sleep(100);
	}
	const hostId = (await Bun.file(join(home, "identity.json")).json()).hostId;
	scope = Effect.runSync(Scope.make());
	session = await Effect.runPromise(
		makeSspSession({
			hostId,
			candidates: Effect.succeed([{ carrier: "unix", address: home, hostId }]),
			dial: dialUnixSsp(() =>
				Effect.promise(async () => {
					const discovery = await Bun.file(join(home, "daemon.json")).json();
					return { path: discovery.ownerSock, token: discovery.ownerToken };
				}),
			),
		}).pipe(Scope.provide(scope)),
	);
}, 120000);

afterAll(async () => {
	if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
	daemon?.kill("SIGTERM");
	await daemon?.exited;
	await rm(home, { recursive: true, force: true });
	await rm(work, { recursive: true, force: true });
}, 120000);

const gesture = () => Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url");

async function call(
	method: keyof typeof sspMethodTable,
	params: Record<string, unknown> = {},
	requestId: string = Bun.randomUUIDv7(),
) {
	const descriptor = sspMethodTable[method];
	expect(Schema.is(descriptor.params as Schema.Codec<unknown>)(params)).toBe(true);
	const result = await Effect.runPromise(
		descriptor.mutation
			? session.mutate<unknown>(method, params, requestId)
			: session.read<unknown>(method, params),
	);
	expect({
		method,
		conforms: Schema.is(descriptor.result as Schema.Codec<unknown>)(result),
	}).toEqual({ method, conforms: true });
	// biome-ignore lint/suspicious/noExplicitAny: the result was just checked against its protocol schema
	return result as Record<string, any>;
}

async function refusal(method: keyof typeof sspMethodTable, params: Record<string, unknown> = {}) {
	const descriptor = sspMethodTable[method];
	const exit = await Effect.runPromiseExit(
		descriptor.mutation
			? session.mutate(method, params, Bun.randomUUIDv7())
			: session.read(method, params),
	);
	if (Exit.isSuccess(exit))
		throw new Error(`${method} succeeded with ${JSON.stringify(exit.value)}`);
	const error = Exit.findErrorOption(exit);
	if (error._tag === "None") throw new Error(`${method} died`);
	return error.value as { readonly code: string; readonly message: string };
}

const item = async (type: string, name: string) =>
	(await call("capability.list", { type })).items.find(
		(candidate: { name: string }) => candidate.name === name,
	);

const spawned = async (dir: string) =>
	(await readdir(dir)).filter((name) => name.startsWith("spawned-")).length;

test(
	"the owner probes, installs, inspects, toggles, restarts and undoes a stdio MCP server",
	async () => {
		const dir = join(work, "ledger");
		await mkdir(dir);
		const entry = {
			transport: { type: "stdio", command: process.execPath, args: [LEDGER_SERVER, dir] },
		};

		expect(await call("capability.server.probe", { entry })).toEqual({
			ok: true,
			era: "modern",
			toolCount: 1,
		});
		expect(
			await call("capability.server.probe", {
				entry: { transport: { type: "stdio", command: join(work, "missing-binary") } },
			}),
		).toMatchObject({ ok: false, stage: "connect" });

		const empty = await call("capability.list", { type: "mcp_server" });
		const saved = await call("capability.server.save", {
			name: "ledger",
			entry,
			gesture: gesture(),
		});
		expect(saved.recordId).toMatch(/^ccr_[0-9A-Z]{26}$/u);
		const listed = await call("capability.list", { type: "mcp_server" });
		expect(Number(listed.configRevision)).toBeGreaterThan(Number(empty.configRevision));
		expect(listed.items).toEqual([
			expect.objectContaining({
				name: "ledger",
				scope: "owner",
				type: "mcp_server",
				recordId: saved.recordId,
				enabled: true,
				availableHere: true,
				server: expect.objectContaining({
					state: "ready",
					toolCount: 1,
					entry,
					auth: { mode: "none", state: "none" },
				}),
			}),
		]);

		expect((await call("capability.tools", { server: "ledger" })).tools).toEqual([
			{
				name: "append",
				summary: "Appends one line to the shared ledger file.",
				visibility: ["model"],
				policy: "default",
				readOnly: false,
			},
		]);

		const before = await spawned(dir);
		expect(await call("capability.server.restart", { server: "ledger" })).toEqual({
			state: "ready",
		});
		expect(await spawned(dir)).toBeGreaterThan(before);

		const used = gesture();
		const disabled = await call("capability.item.mutate", {
			type: "mcp_server",
			name: "ledger",
			scope: "owner",
			action: "disable",
			gesture: used,
		});
		expect(await item("mcp_server", "ledger")).toMatchObject({
			recordId: disabled.recordId,
			enabled: false,
			availableHere: false,
			server: { state: "disabled" },
		});
		expect((await refusal("capability.tools", { server: "ledger" })).code).toBe("not_found");
		expect(
			(
				await refusal("capability.item.mutate", {
					type: "mcp_server",
					name: "ledger",
					scope: "owner",
					action: "enable",
					gesture: used,
				})
			).code,
		).toBe("conflict");
		const enableRequest = Bun.randomUUIDv7();
		const enableParams = {
			type: "mcp_server",
			name: "ledger",
			scope: "owner",
			action: "enable",
			gesture: gesture(),
		};
		const enabled = await call("capability.item.mutate", enableParams, enableRequest);
		expect(await call("capability.item.mutate", enableParams, enableRequest)).toEqual(enabled);
		expect(await item("mcp_server", "ledger")).toMatchObject({
			enabled: true,
			server: { state: "ready", toolCount: 1 },
		});

		const history = await call("capability.history", { type: "mcp_server" });
		expect(
			history.changes.map((change: { action: string; recordId: string }) => [
				change.action,
				change.recordId,
			]),
		).toEqual([
			["enable", enabled.recordId],
			["disable", disabled.recordId],
			["install", saved.recordId],
		]);
		expect(history.changes[0]).toMatchObject({
			name: "ledger",
			scope: "owner",
			author: { kind: "owner_device" },
			diff: "enabled",
			undo: { recordId: enabled.recordId, source: `hudson:capability-undo/${enabled.recordId}` },
		});
		expect(history.changes[1].undo).toBeUndefined();
		expect(
			(
				await refusal("capability.server.undo", {
					source: `hudson:capability-undo/${disabled.recordId}`,
					scope: "owner",
					gesture: gesture(),
				})
			).code,
		).toBe("conflict");

		const scratchDir = join(work, "scratch");
		await mkdir(scratchDir);
		await call("capability.server.save", {
			name: "scratch",
			entry: { transport: { ...entry.transport, args: [LEDGER_SERVER, scratchDir] } },
			gesture: gesture(),
		});
		expect(await item("mcp_server", "scratch")).toMatchObject({ server: { state: "ready" } });
		const install = (await call("capability.history", { limit: 1 })).changes[0];
		expect(install).toMatchObject({ name: "scratch", action: "install", diff: "added" });
		const undone = await call("capability.server.undo", {
			source: install.undo.source,
			scope: "owner",
			gesture: gesture(),
		});
		expect(undone.recordId).not.toBe(install.recordId);
		expect(await item("mcp_server", "scratch")).toBeUndefined();
		expect((await refusal("capability.tools", { server: "scratch" })).code).toBe("not_found");
		expect((await call("capability.history", { limit: 1 })).changes[0]).toMatchObject({
			name: "scratch",
			action: "undo",
			diff: "removed",
		});

		expect(
			(
				await refusal("capability.server.save", {
					name: "ledger",
					scope: "project",
					scopeRef: "prj_x",
					entry,
					gesture: gesture(),
				})
			).code,
		).toBe("unsupported");
	},
	{ timeout: 120000 },
);

test(
	"the owner installs a skill from a local directory, disables it, undoes that and finds it",
	async () => {
		const dir = join(work, "release-notes");
		await mkdir(dir);
		await writeFile(
			join(dir, "SKILL.md"),
			"---\nname: release-notes\ndescription: Drafts release notes from merged changes.\n---\n# Release notes\n\nGroup changes by area and lead with what users notice.\n",
		);
		await writeFile(join(dir, "template.md"), "## Highlights\n");

		const installed = await call("capability.skill.install", { source: dir, gesture: gesture() });
		expect(installed.item).toMatchObject({
			name: "release-notes",
			scope: "owner",
			type: "skill",
			recordId: expect.stringMatching(/^ccr_/u),
			enabled: true,
			availableHere: true,
			skill: { rev: expect.stringMatching(/^skv_/u), origin: "owner", source: dir },
		});
		const skills = (await call("capability.list", { type: "skill" })).items;
		expect(skills).toContainEqual(
			expect.objectContaining({ name: "release-notes", enabled: true }),
		);
		expect(skills).toContainEqual(
			expect.objectContaining({ name: "hudson-guide", scope: "bundled", recordId: null }),
		);
		expect((await call("capability.list", { type: "skill", scope: "bundled" })).items.length).toBe(
			skills.length - 1,
		);

		expect((await call("capability.skill.find", { query: "release" })).results).toEqual([
			{
				name: "release-notes",
				source: dir,
				description: "Drafts release notes from merged changes.",
				installed: true,
			},
		]);

		await call("capability.item.mutate", {
			type: "skill",
			name: "release-notes",
			scope: "owner",
			action: "disable",
			gesture: gesture(),
		});
		expect(await item("skill", "release-notes")).toMatchObject({
			enabled: false,
			availableHere: false,
			unavailableReason: "Disabled by the owner.",
		});
		expect((await call("capability.skill.find", { query: "release" })).results).toEqual([]);

		const disable = (await call("capability.history", { type: "skill", limit: 1 })).changes[0];
		expect(structuredClone(disable)).toMatchObject({
			action: "disable",
			undo: { source: expect.stringMatching(/^hudson:skill-record\/ccr_/u) },
		});
		const restored = await call("capability.skill.install", {
			source: disable.undo.source,
			gesture: gesture(),
		});
		expect(restored.item).toMatchObject({
			name: "release-notes",
			enabled: true,
			availableHere: true,
		});

		expect(
			(
				await refusal("capability.item.mutate", {
					type: "skill",
					name: "hudson-guide",
					scope: "owner",
					action: "disable",
					gesture: gesture(),
				})
			).code,
		).toBe("invalid");
		expect(
			(await refusal("capability.skill.install", { source: join(work, "nowhere") })).code,
		).toBe("invalid");
		expect((await refusal("capability.skill.install", { source: "relative/dir" })).code).toBe(
			"not_found",
		);
	},
	{ timeout: 120000 },
);

test(
	"the owner signs an OAuth tool server and an OAuth group in and out against a local issuer",
	async () => {
		const challenges = new Map<string, string>();
		const exchanges: Record<string, string>[] = [];
		const issuer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				const origin = `http://127.0.0.1:${url.port}`;
				if (url.pathname === "/.well-known/oauth-authorization-server")
					return Response.json({
						issuer: origin,
						authorization_endpoint: `${origin}/oauth/authorize`,
						token_endpoint: `${origin}/oauth/token`,
					});
				if (url.pathname === "/oauth/authorize") {
					const code = `code-${challenges.size + 1}`;
					challenges.set(code, url.searchParams.get("code_challenge") ?? "");
					const back = new URL(url.searchParams.get("redirect_uri") ?? "");
					back.searchParams.set("code", code);
					back.searchParams.set("state", url.searchParams.get("state") ?? "");
					return Response.redirect(back.toString(), 302);
				}
				if (url.pathname === "/oauth/token") {
					const form = Object.fromEntries(new URLSearchParams(await request.text()));
					exchanges.push(form);
					const challenge = createHash("sha256")
						.update(form.code_verifier ?? "")
						.digest("base64url");
					if (challenges.get(form.code ?? "") !== challenge)
						return Response.json({ error: "invalid_grant" }, { status: 400 });
					return Response.json({ access_token: `token-${form.code}`, expires_in: 3600 });
				}
				return new Response("no", { status: 404 });
			},
		});
		const origin = `http://127.0.0.1:${issuer.port}`;
		try {
			await call("capability.server.save", {
				name: "notes",
				entry: {
					transport: { type: "http", url: `${origin}/mcp` },
					auth: { mode: "oauth", scopes: ["notes.read"], clientId: "hudson-notes" },
				},
				gesture: gesture(),
			});
			expect(await item("mcp_server", "notes")).toMatchObject({
				availableHere: false,
				server: { state: "auth_required", auth: { mode: "oauth", state: "signed_out" } },
			});

			const begun = await call("capability.auth.begin", { server: "notes" });
			const authorise = new URL(begun.authoriseUrl);
			expect(authorise.origin + authorise.pathname).toBe(`${origin}/oauth/authorize`);
			expect(Object.fromEntries(authorise.searchParams)).toMatchObject({
				client_id: "hudson-notes",
				state: begun.flowId,
				scope: "notes.read",
				code_challenge_method: "S256",
				redirect_uri: begun.redirect,
			});
			expect(begun.redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/u);
			expect(begun.expiresAt).toBeGreaterThan(Date.now());
			expect(await call("capability.auth.status", { flowId: begun.flowId })).toEqual({
				state: "pending",
			});

			const landed = await fetch(begun.authoriseUrl);
			expect(landed.status).toBe(200);
			expect(await landed.text()).toContain("Signed in");
			expect(await call("capability.auth.status", { flowId: begun.flowId })).toEqual({
				state: "signed_in",
			});
			expect(exchanges.at(-1)).toMatchObject({
				grant_type: "authorization_code",
				client_id: "hudson-notes",
				redirect_uri: begun.redirect,
			});
			expect(await item("mcp_server", "notes")).toMatchObject({
				server: { auth: { state: "signed_in", scopes: ["notes.read"] } },
			});

			const abandoned = await call("capability.auth.begin", { server: "notes" });
			await call("capability.auth.cancel", { flowId: abandoned.flowId });
			expect(await call("capability.auth.status", { flowId: abandoned.flowId })).toEqual({
				state: "cancelled",
			});
			expect((await fetch(abandoned.authoriseUrl)).status).toBe(400);

			expect(await call("capability.auth.signOut", { server: "notes" })).toEqual({
				revoked: "notes",
			});
			expect(await item("mcp_server", "notes")).toMatchObject({
				server: { state: "auth_required", auth: { state: "signed_out" } },
			});

			await call("capability.secret.set", { name: "SUITE_CLIENT_SECRET", value: "s3cret-suite" });
			const group = await call("capability.oauthGroup.save", {
				name: "suite",
				group: {
					issuer: origin,
					clientId: "hudson-suite",
					secretHandle: "secret:SUITE_CLIENT_SECRET",
					members: [
						{ server: "docs", url: `${origin}/docs`, scopes: ["docs.read"] },
						{ server: "sheets", url: `${origin}/sheets`, scopes: ["sheets.read"] },
					],
				},
				gesture: gesture(),
			});
			expect(group.memberRecordIds).toHaveLength(2);
			expect(await item("mcp_server", "docs")).toMatchObject({
				server: { auth: { mode: "oauth", group: "suite", state: "signed_out" } },
			});
			const suite = await call("capability.oauthGroup.auth.begin", { group: "suite" });
			expect(new URL(suite.authoriseUrl).searchParams.get("scope")).toBe("docs.read sheets.read");
			expect((await fetch(suite.authoriseUrl)).status).toBe(200);
			expect(exchanges.at(-1)).toMatchObject({
				client_id: "hudson-suite",
				client_secret: "s3cret-suite",
			});
			expect(await item("oauth_grant_group", "suite")).toMatchObject({
				recordId: group.recordId,
				availableHere: true,
				oauthGroup: { issuer: origin, clientId: "hudson-suite", state: "signed_in" },
			});
			expect(await item("mcp_server", "sheets")).toMatchObject({
				server: { auth: { group: "suite", state: "signed_in" } },
			});
			expect(await call("capability.oauthGroup.auth.signOut", { group: "suite" })).toEqual({
				revoked: "group:suite",
			});
			const removed = await call("capability.oauthGroup.remove", {
				name: "suite",
				removeMembers: true,
				gesture: gesture(),
			});
			expect(removed.removedMemberRecordIds).toHaveLength(2);
			expect(await item("mcp_server", "docs")).toBeUndefined();
			expect(await item("oauth_grant_group", "suite")).toBeUndefined();
		} finally {
			issuer.stop(true);
		}
	},
	{ timeout: 120000 },
);
