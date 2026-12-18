import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { openOwnerSocket } from "@hudson/client/owner-socket";

const REPO = resolve(import.meta.dir, "../..");
const FIXTURE = join(import.meta.dir, "fixtures", "daemon.ts");
const CLI = join(REPO, "apps", "cli", "src", "main.ts");
const SECRET = `ghp_${"Zq7".repeat(12)}`;
const THREAD = "thr_01J9MANT000000000000000301";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 60000);

async function until<T>(probe: () => Promise<T | undefined>, timeout = 15000): Promise<T> {
	const deadline = performance.now() + timeout;
	while (performance.now() < deadline) {
		const value = await probe();
		if (value !== undefined) return value;
		await Bun.sleep(50);
	}
	throw new Error("Timed out waiting for the daemon");
}

async function newHome() {
	const home = await mkdtemp(join(tmpdir(), "hh-telemetry-"));
	cleanups.push(() => rm(home, { recursive: true, force: true }));
	return home;
}

async function startDaemon(home: string, segmentBytes?: number, production = false) {
	const entry = production ? [CLI, "daemon", "run", "--home", home] : [FIXTURE];
	const proc = Bun.spawn([process.execPath, ...entry], {
		cwd: REPO,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HUDSON_HOME: home,
			...(segmentBytes !== undefined ? { HUDSON_AUDIT_SEGMENT_BYTES: String(segmentBytes) } : {}),
		},
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	const stderr = new Response(proc.stderr).text();
	cleanups.push(async () => {
		if (proc.exitCode === null) proc.kill("SIGKILL");
		await proc.exited;
	});
	const call = await until(async () => {
		if (proc.exitCode !== null) throw new Error(await stderr);
		const text = await Bun.file(join(home, "daemon.json"))
			.text()
			.catch(() => undefined);
		if (!text) return undefined;
		const record = JSON.parse(text) as { pid: number; ownerSock: string; ownerToken: string };
		if (record.pid !== proc.pid) return undefined;
		const owner = openOwnerSocket(record);
		return (await owner("host.identity").then(
			() => true,
			() => false,
		))
			? owner
			: undefined;
	});
	return {
		proc,
		call,
		stop: async () => {
			proc.kill("SIGTERM");
			expect(await proc.exited).toBe(0);
		},
	};
}

async function cli(home: string, args: readonly string[]) {
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		cwd: home,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: home },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

const exportRecord = (call: ReturnType<typeof openOwnerSocket>, n: number) =>
	call("audit.export.record", {
		scope: { kind: "account" },
		manifestSha256: n.toString(16).padStart(64, "0"),
	});

function unzip(bytes: Uint8Array): Map<string, string> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let eocd = bytes.length - 22;
	while (view.getUint32(eocd, true) !== 0x06054b50) eocd -= 1;
	const count = view.getUint16(eocd + 10, true);
	let at = view.getUint32(eocd + 16, true);
	const members = new Map<string, string>();
	for (let i = 0; i < count; i += 1) {
		const method = view.getUint16(at + 10, true);
		const size = view.getUint32(at + 20, true);
		const nameLength = view.getUint16(at + 28, true);
		const skip = nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
		const local = view.getUint32(at + 42, true);
		const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
		const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
		const data = bytes.subarray(start, start + size);
		members.set(name, new TextDecoder().decode(method === 8 ? inflateRawSync(data) : data));
		at += 46 + skip;
	}
	return members;
}

function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));
}

test(
	"the audit chain verifies with signed checkpoints across a SIGKILL and segment rotation",
	async () => {
		const home = await newHome();
		const first = await startDaemon(home, 4096);
		for (let n = 1; n <= 60; n += 1) await exportRecord(first.call, n);
		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startDaemon(home, 4096);
		for (let n = 61; n <= 130; n += 1) await exportRecord(second.call, n);

		const segments = readdirSync(join(home, "audit")).filter((name) =>
			/^segment-\d+-\d+\.sqlite$/u.test(name),
		);
		expect(segments.length).toBeGreaterThan(0);

		const verified = await cli(home, ["audit", "verify", "--json"]);
		expect(verified.stderr).toBe("");
		expect(verified.exitCode).toBe(0);
		const proof = JSON.parse(verified.stdout) as {
			ok: boolean;
			local: { seq: number };
			checkpointsVerified: number;
		};
		expect(proof.ok).toBe(true);
		expect(proof.local.seq).toBeGreaterThanOrEqual(130);
		expect(proof.checkpointsVerified).toBeGreaterThanOrEqual(1);

		const human = await cli(home, ["audit", "verify"]);
		expect(human.exitCode).toBe(0);
		expect(human.stdout).toContain(`Audit verified through sequence ${proof.local.seq}.`);

		const listed = await cli(home, ["audit", "--kind", "export", "--limit", "500", "--json"]);
		expect(listed.exitCode).toBe(0);
		const page = JSON.parse(listed.stdout) as { records: { seq: number; kind: string }[] };
		expect(page.records.filter((row) => row.kind === "export")).toHaveLength(130);

		const explained = await cli(home, ["audit", "explain", "1"]);
		expect(explained.exitCode).toBe(0);
		expect(explained.stdout.startsWith("1\t")).toBe(true);

		await second.stop();
		const offline = await cli(home, ["audit", "verify"]);
		expect(offline.exitCode).toBe(69);
	},
	{ timeout: 60000 },
);

test(
	"a planted credential stays out of the audit ledger, the daemon logs and the bug report",
	async () => {
		const home = await newHome();
		const daemon = await startDaemon(home);
		await daemon.call("host.settings.set", { settings: { name: `ops ${SECRET}` } });
		await expect(daemon.call("audit.purge", { before: SECRET })).rejects.toThrow();
		await expect(daemon.call("thread.get", { threadId: THREAD, note: SECRET })).rejects.toThrow();
		await exportRecord(daemon.call, 1);
		await until(async () =>
			(
				await Bun.file(join(home, "logs", "daemon.log"))
					.text()
					.catch(() => "")
			).includes("ssp.call.failed")
				? true
				: undefined,
		);

		const out = join(home, "report.zip");
		const report = await cli(home, ["bugreport", "--out", out, "--json"]);
		expect(report.stderr).toBe("");
		expect(report.exitCode).toBe(0);
		const members = unzip(readFileSync(out));
		for (const name of [
			"manifest.json",
			"versions.json",
			"config.json",
			"doctor.json",
			"audit/summary.json",
			"logs/daemon.jsonl",
			"traces.jsonl",
			"metrics.jsonl",
		]) {
			expect({ name, present: members.has(name) }).toEqual({ name, present: true });
		}
		expect(members.get("logs/daemon.jsonl")).toContain("ssp.call.failed");
		expect(JSON.parse(members.get("config.json") ?? "{}")).toEqual({
			settings: { name: "[REDACTED]" },
		});
		for (const [name, text] of members) {
			expect({ name, leaked: text.includes(SECRET) }).toEqual({ name, leaked: false });
		}

		await daemon.stop();
		const stored = [
			...filesUnder(join(home, "logs")),
			...filesUnder(join(home, "audit")),
			...["audit.sqlite", "audit.sqlite-wal", "telemetry.sqlite", "telemetry.sqlite-wal"]
				.map((name) => join(home, name))
				.filter(existsSync),
		];
		expect(stored.some((path) => path.endsWith("daemon.log"))).toBe(true);
		for (const path of stored) {
			expect({ path, leaked: readFileSync(path).includes(SECRET) }).toEqual({
				path,
				leaked: false,
			});
		}
	},
	{ timeout: 60000 },
);

test(
	"thread-scoped calls appear in the trace tail and reach OTLP only after consent",
	async () => {
		const received: { path: string; body: string }[] = [];
		const collector = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				received.push({ path: new URL(request.url).pathname, body: await request.text() });
				return new Response("{}", { headers: { "content-type": "application/json" } });
			},
		});
		cleanups.push(() => collector.stop(true));
		const home = await newHome();
		const daemon = await startDaemon(home);

		await expect(daemon.call("thread.get", { threadId: THREAD })).rejects.toThrow();
		const found = await until(async () => {
			const result = (await daemon.call("diagnostics.trace.find", { threadId: THREAD })) as {
				traces: { traceId: string }[];
			};
			return result.traces.length > 0 ? result.traces : undefined;
		});
		const other = (await daemon.call("diagnostics.trace.find", {
			threadId: "thr_01J9MANT000000000000000399",
		})) as { traces: unknown[] };
		expect(other.traces).toEqual([]);
		const trace = (await daemon.call("diagnostics.trace.get", {
			threadId: THREAD,
			traceId: found[0]?.traceId,
		})) as { spans: { name: string; attributes: Record<string, unknown> }[] };
		const rpc = trace.spans.find((span) => span.name === "hudson.rpc");
		expect(rpc?.attributes["hudson.thread.id"]).toBe(THREAD);

		const traceIds = async () => {
			const { traces } = (await daemon.call("diagnostics.trace.find", { threadId: THREAD })) as {
				traces: { traceId: string }[];
			};
			return traces.map((t) => t.traceId);
		};
		const sentTo = (posts: { body: string }[], ids: readonly string[]) =>
			ids.filter((id) => posts.some((post) => post.body.includes(id)));
		const beforeConsent = await traceIds();
		expect(received).toEqual([]);

		await daemon.call("host.settings.set", {
			settings: { "telemetry.otlp.traces": `${collector.url.origin}/v1/traces` },
		});
		await until(async () => {
			await daemon.call("thread.get", { threadId: THREAD }).catch(() => undefined);
			return received.some((post) => post.path === "/v1/traces" && post.body.includes("hudson.rpc"))
				? true
				: undefined;
		}, 20000);
		expect(received.every((post) => post.path === "/v1/traces")).toBe(true);
		expect(sentTo(received, beforeConsent)).toEqual([]);

		const consented = new Set(await traceIds());
		await daemon.call("host.settings.set", { settings: { "telemetry.otlp.traces": null } });
		await daemon.call("thread.get", { threadId: THREAD }).catch(() => undefined);
		const withdrawn = await until(async () => {
			const added = (await traceIds()).filter((id) => !consented.has(id));
			return added.length > 0 ? added : undefined;
		});
		await daemon.call("host.settings.set", {
			settings: { "telemetry.otlp.traces": `${collector.url.origin}/again` },
		});
		await until(async () => {
			await daemon.call("thread.get", { threadId: THREAD }).catch(() => undefined);
			return received.some((post) => post.path === "/again" && post.body.includes("hudson.rpc"))
				? true
				: undefined;
		}, 20000);
		expect(sentTo(received, withdrawn)).toEqual([]);
	},
	{ timeout: 60000 },
);

const DOCTOR_CODES = [
	"runtime.version",
	"runtime.build",
	"daemon.build",
	"daemon.reachable",
	"locks.owner",
	"service.installed",
	"service.enabled",
	"service.platform",
	"toolbox.bundled_resources",
	"protocol.versions",
	"hosts.reachable",
	"policy.extension",
	"policy.hook_errors",
	"policy.revision",
	"caps.near_limit",
	"telemetry.size",
	"crashes.recent",
	"telemetry.dropped_spans",
	"audit.chain",
	"audit.checkpoint",
	"audit.queued",
	"disk.free",
	"sqlite.wal",
	"sqlite.integrity",
	"sqlite.threads",
	"memory.sqlite",
	"memory.permissions",
	"migrations.schema",
	"migrations.pending",
	"migrations.boot_recovery",
	"custody.keys",
	"secrets.desktop_auth",
	"secrets.service_account",
	"secrets.rate_limit_headroom",
	"secrets.macos_shared_data_grant",
	"secrets.1password_mcp",
	"mcp.handshake",
];

test(
	"hudson doctor reports the canonical rows and exits 1 only when a row fails",
	async () => {
		const home = await newHome();
		const daemon = await startDaemon(home, undefined, true);
		const healthy = await cli(home, ["doctor", "--json"]);
		expect(healthy.exitCode).toBe(0);
		const report = JSON.parse(healthy.stdout) as {
			status: string;
			exitCode: number;
			rows: { code: string; status: string; detail: string }[];
		};
		expect([...new Set(report.rows.map((row) => row.code))]).toEqual(DOCTOR_CODES);
		expect(report.rows.filter((row) => row.detail.includes("did not supply"))).toEqual([]);
		const rowFor = (code: string) => report.rows.find((row) => row.code === code);
		const identity = (await daemon.call("host.identity")) as { hostId: string };
		expect(rowFor("hosts.reachable")).toMatchObject({
			status: "ok",
			detail: `${identity.hostId} is reachable and running Hudson 0.1.0.`,
		});
		expect(rowFor("policy.revision")).toMatchObject({
			status: "ok",
			detail: "Policy settings revision 0 for this host; every member host has it.",
		});
		expect(rowFor("caps.near_limit")).toMatchObject({
			status: "ok",
			detail: "The owner has configured no budget caps on this host.",
		});
		expect(rowFor("mcp.handshake")).toMatchObject({
			status: "ok",
			detail: "The host has no configured MCP servers.",
		});
		expect(rowFor("service.enabled")).toMatchObject({
			status: "warn",
			command: "hudson service install",
		});
		expect(rowFor("secrets.service_account")).toMatchObject({
			status: "ok",
			detail: "No 1Password Service Account token is configured on this host.",
		});
		expect(rowFor("secrets.rate_limit_headroom")?.status).toBe("ok");
		for (const code of DOCTOR_CODES.filter((code) => code.startsWith("secrets.")))
			expect(rowFor(code)?.detail).not.toContain("did not report");
		expect(rowFor("sqlite.threads")?.detail).toBe("This host has no thread databases yet.");
		const integrity = report.rows.filter((row) => row.code === "sqlite.integrity");
		for (const database of ["host.sqlite", "audit.sqlite", "policy.sqlite"]) {
			expect(integrity.filter((row) => row.detail.startsWith(database))).toHaveLength(1);
		}
		expect(report.rows.filter((row) => row.status === "fail")).toEqual([]);
		expect(report.rows.find((row) => row.code === "daemon.reachable")?.status).toBe("ok");
		expect(report.rows.find((row) => row.code === "audit.chain")?.status).toBe("ok");
		expect(report.rows.find((row) => row.code === "custody.keys")?.status).toBe("ok");
		expect(report.exitCode).toBe(0);

		const custody = await cli(home, ["doctor", "custody", "--json"]);
		expect(custody.exitCode).toBe(0);
		expect(
			(JSON.parse(custody.stdout) as { rows: { code: string }[] }).rows.map((row) => row.code),
		).toEqual(["custody.keys", ...DOCTOR_CODES.filter((code) => code.startsWith("secrets."))]);

		const unknownGroup = await cli(home, ["doctor", "plumbing"]);
		expect(unknownGroup.exitCode).toBe(64);

		await daemon.stop();
		const db = join(home, "host.sqlite");
		const bytes = readFileSync(db);
		bytes.fill(0x5a, 0, 100);
		writeFileSync(db, bytes);
		const broken = await cli(home, ["doctor", "storage", "--json"]);
		expect(broken.exitCode).toBe(1);
		const failing = (JSON.parse(broken.stdout) as { rows: { code: string; status: string }[] }).rows
			.filter((row) => row.status === "fail")
			.map((row) => row.code);
		expect(failing).toContain("sqlite.integrity");
		const text = await cli(home, ["doctor", "storage"]);
		expect(text.exitCode).toBe(1);
		expect(text.stdout).toContain("FAIL  sqlite.integrity  host.sqlite");
	},
	{ timeout: 60000 },
);
