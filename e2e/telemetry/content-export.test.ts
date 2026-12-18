import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const SECRET = `ghp_${"Kd4".repeat(12)}`;

type Input = { call_id?: string; output?: string }[];

const outputOf = (request: Record<string, unknown>, callId: string) =>
	(request.input as Input).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

const collector = () => {
	const received: { path: string; body: string }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			received.push({ path: new URL(request.url).pathname, body: await request.text() });
			return new Response("{}", { headers: { "content-type": "application/json" } });
		},
	});
	return { received, server };
};

const scripted = () =>
	startResponses((request) => {
		const text = JSON.stringify(request.input);
		const marker = [...text.matchAll(/MARKER-[A-Z]+/gu)].at(-1)?.[0] ?? "MARKER-NONE";
		const id = `run-${marker}`;
		if (outputOf(request, id) === undefined)
			return [{ name: "exec_command", id, args: { cmd: `echo ${marker} ${SECRET}` } }];
		return `Finished ${marker}.`;
	});

const entriesText = async (host: Awaited<ReturnType<typeof startHost>>, threadId: string) =>
	JSON.stringify(
		await host.call("thread.entries", { thread: threadId, conversation: "active", bodies: "full" }),
	);

const runTurn = async (
	host: Awaited<ReturnType<typeof startHost>>,
	threadId: string,
	marker: string,
) => {
	await host.call("thread.submit", { threadId, text: `Print ${marker} for me.` });
	await until(
		async () =>
			(await entriesText(host, threadId)).includes(`Finished ${marker}.`) ? true : undefined,
		30000,
	);
};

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

test("agent content reaches the OTLP log collector only once the owner consents to content capture, with credentials scrubbed", async () => {
	const { received, server } = collector();
	const { endpoint } = scripted();
	const host = await startHost(endpoint.url.origin);
	try {
		const earlier = "thr_01J9MANT000000000000000401";
		const threadId = "thr_01J9MANT000000000000000403";
		for (const id of [earlier, threadId]) {
			await host.call("thread.create", {
				threadId: id,
				title: "Capture",
				inferenceProfileId: PROFILE,
			});
			await host.call("access.set", { threadId: id, setting: { level: "full" } });
		}
		const captured = (marker: string) => {
			const bodies = received
				.filter((post) => post.path === "/v1/logs" && post.body.includes(marker))
				.map((post) => post.body)
				.join("\n");
			return ["gen_ai.input", "gen_ai.output", "gen_ai.tool_arguments", "gen_ai.tool_result"].every(
				(name) => bodies.includes(name),
			)
				? bodies
				: undefined;
		};
		const mentions = (marker: string) => received.filter((post) => post.body.includes(marker));
		await host.call("host.settings.set", {
			settings: { "telemetry.otlp.logs": `${server.url.origin}/v1/logs` },
		});
		await runTurn(host, earlier, "MARKER-ALPHA");

		await host.call("host.settings.set", {
			settings: { "telemetry.otlp.content": "SPAN_AND_EVENT" },
		});
		await runTurn(host, threadId, "MARKER-BRAVO");
		const logs = await until(async () => captured("MARKER-BRAVO"), 20000);
		expect(logs).not.toContain(SECRET);
		expect(received.every((post) => post.path === "/v1/logs")).toBe(true);
		expect(mentions("MARKER-ALPHA")).toEqual([]);

		await host.call("host.settings.set", { settings: { "telemetry.otlp.content": "NO_CONTENT" } });
		await runTurn(host, threadId, "MARKER-CHARLIE");
		await host.call("host.settings.set", {
			settings: { "telemetry.otlp.content": "SPAN_AND_EVENT" },
		});
		let turn = 0;
		await until(async () => {
			const marker = `MARKER-DELTA${String.fromCharCode(65 + turn++)}`;
			await runTurn(host, earlier, marker);
			return captured(marker);
		}, 30000);
		expect(mentions("MARKER-CHARLIE")).toEqual([]);
	} finally {
		await host.stop();
		endpoint.stop(true);
		server.stop(true);
	}
}, 120000);

test("a thread bug report carries the thread metadata its runner reads from the thread journal", async () => {
	const { endpoint } = scripted();
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000402";
		await host.call("thread.create", { threadId, title: "Report", inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await runTurn(host, threadId, "MARKER-DELTA");
		const out = join(host.home, "report.zip");
		const proc = Bun.spawn(
			[process.execPath, MAIN, "bugreport", "--thread", threadId, "--out", out, "--json"],
			{
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: host.home },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
		const members = unzip(readFileSync(out));
		const meta = JSON.parse(members.get("thread/meta.json") ?? "null") as {
			thread: string;
			tables: Record<string, unknown[]>;
		} | null;
		expect(meta?.thread).toBe(threadId);
		expect(Object.keys(meta?.tables ?? {}).length).toBeGreaterThan(0);
		for (const [name, text] of members)
			expect({ name, leaked: text.includes(SECRET) }).toEqual({ name, leaked: false });
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);
