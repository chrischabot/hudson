import { expect, test } from "bun:test";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { executive } from "../driver/executive.ts";
import { until } from "../driver/host.ts";

const REPO = resolve(import.meta.dir, "../../..");
const SILENT_SERVER = join(REPO, "e2e/broker/fixtures/silent-mcp-server.ts");
const gesture = () => Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url");

test("SYS-33: broker detects a silenced MCP server and reports one Chief event per outage, recovery then re-failure raises a second, and connector refresh failures report coverage both from reads and from the host's own refresh sweep", async () => {
	const priorEnv = {
		HUDSON_BROKER_HEALTH_INTERVAL_MS: process.env.HUDSON_BROKER_HEALTH_INTERVAL_MS,
		HUDSON_BROKER_PROBE_TIMEOUT_MS: process.env.HUDSON_BROKER_PROBE_TIMEOUT_MS,
		HUDSON_BROKER_SYNC_RETRY_MS: process.env.HUDSON_BROKER_SYNC_RETRY_MS,
		HUDSON_BROKER_CONNECT_TIMEOUT_MS: process.env.HUDSON_BROKER_CONNECT_TIMEOUT_MS,
		HUDSON_CONNECTOR_REFRESH_MS: process.env.HUDSON_CONNECTOR_REFRESH_MS,
	};
	process.env.HUDSON_BROKER_HEALTH_INTERVAL_MS = "250";
	process.env.HUDSON_BROKER_PROBE_TIMEOUT_MS = "350";
	process.env.HUDSON_BROKER_SYNC_RETRY_MS = "300";
	process.env.HUDSON_BROKER_CONNECT_TIMEOUT_MS = "500";
	process.env.HUDSON_CONNECTOR_REFRESH_MS = "300";

	const account = `acct_${"d".repeat(26)}`;
	const mcpStateDir = await mkdtemp(join(tmpdir(), "hh-mcp-silent-"));
	await using stack = new AsyncDisposableStack();
	stack.defer(() => rm(mcpStateDir, { recursive: true, force: true }));
	stack.defer(() => {
		for (const [k, v] of Object.entries(priorEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	let connectorHealthy = true;
	const connectorServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			if (!connectorHealthy) {
				return Response.json({ state: "stale", reason: "OAuth refresh failed" }, { status: 503 });
			}
			return Response.json({
				records: [
					{
						id: "evt-1",
						title: "Standup",
						revision: "rev-1",
						evidence: "Calendar entry",
						attributes: { status: "confirmed" },
					},
				],
			});
		},
	});
	stack.defer(() => connectorServer.stop(true));

	const { home } = await executive(stack, { scope: account });

	await writeFile(
		join(home.home, "executive-connectors.json"),
		JSON.stringify([
			{
				scope: account,
				domain: "calendar",
				baseURL: connectorServer.url.origin,
				audience: ["owner", "chief"],
			},
		]),
		{ mode: 0o600 },
	);

	const outagesFor = async (title: string) => {
		const listed = (await home.call("events.groups.list", {
			target: { kind: "account", id: account },
		})) as { groups: { title: string; count: number; severity: number }[] };
		const group = listed.groups.find((g) => g.title === title);
		if (group) expect(group.severity).toBe(4);
		return group?.count ?? 0;
	};

	const serverState = async (name: string) => {
		const listed = (await home.call("capability.list", { type: "mcp_server" })) as {
			items: { name: string; server?: { state?: string } }[];
		};
		return listed.items.find((item) => item.name === name)?.server?.state;
	};

	await home.call("capability.server.save", {
		name: "calendar-mcp",
		entry: {
			transport: {
				type: "stdio",
				command: process.execPath,
				args: [SILENT_SERVER, mcpStateDir],
			},
			auth: { mode: "none" },
		},
		gesture: gesture(),
	});

	await until(
		async () => ((await serverState("calendar-mcp")) === "ready" ? true : undefined),
		20_000,
	);
	expect(await outagesFor("calendar-mcp stopped answering")).toBe(0);

	await writeFile(join(mcpStateDir, "silent"), "1");
	await until(
		async () => ((await outagesFor("calendar-mcp stopped answering")) === 1 ? true : undefined),
		20_000,
	);
	await Bun.sleep(250);
	expect(await outagesFor("calendar-mcp stopped answering")).toBe(1);

	await unlink(join(mcpStateDir, "silent"));
	await until(
		async () => ((await serverState("calendar-mcp")) === "ready" ? true : undefined),
		20_000,
	);
	expect(await outagesFor("calendar-mcp stopped answering")).toBe(1);

	await writeFile(join(mcpStateDir, "silent"), "1");
	await until(
		async () => ((await outagesFor("calendar-mcp stopped answering")) === 2 ? true : undefined),
		20_000,
	);

	connectorHealthy = false;
	const failedRead = await home.call("project.op", {
		projectId: account,
		op: "connector_read",
		args: { domain: "calendar", query: "standup" },
	});
	expect((failedRead.result as { state: string }).state).toBe("stale");
	await until(
		async () =>
			(await outagesFor("calendar could not refresh its connection")) === 1 ? true : undefined,
		15_000,
	);

	connectorHealthy = true;
	const okRead = await home.call("project.op", {
		projectId: account,
		op: "connector_read",
		args: { domain: "calendar", query: "standup" },
	});
	expect((okRead.result as { state: string }).state).toBe("ready");
	await Bun.sleep(200);
	expect(await outagesFor("calendar could not refresh its connection")).toBe(1);

	connectorHealthy = false;
	await home.call("project.op", {
		projectId: account,
		op: "connector_read",
		args: { domain: "calendar", query: "standup" },
	});
	await until(
		async () =>
			(await outagesFor("calendar could not refresh its connection")) === 2 ? true : undefined,
		15_000,
	);

	connectorHealthy = true;
	await Bun.sleep(1_500);
	expect(await outagesFor("calendar could not refresh its connection")).toBe(2);
	connectorHealthy = false;
	await until(
		async () =>
			(await outagesFor("calendar could not refresh its connection")) === 3 ? true : undefined,
		15_000,
	);
}, 180_000);
