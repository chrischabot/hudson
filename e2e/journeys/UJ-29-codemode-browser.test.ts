import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { chromium, type Page } from "playwright";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const REPO = resolve(import.meta.dir, "../..");
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const PII_TOKEN = "pii_token_9941_alice_fixture";

type InputItem = {
	readonly type?: string;
	readonly role?: string;
	readonly call_id?: string;
	readonly output?: unknown;
	readonly content?: unknown;
};

function parseTurn(request: Record<string, unknown>) {
	const input = (request.input ?? []) as InputItem[];
	const lastUserIndex = input.findLastIndex((item) => item.role === "user");
	const outputs = new Map<string, string>();
	for (const item of input.slice(lastUserIndex + 1)) {
		if (item.type === "function_call_output" && item.call_id) {
			outputs.set(
				item.call_id,
				typeof item.output === "string" ? item.output : JSON.stringify(item.output),
			);
		}
	}
	const tools = ((request.tools ?? []) as { readonly name?: string }[]).map((t) => t.name ?? "");
	const instructions = typeof request.instructions === "string" ? request.instructions : "";
	const said = JSON.stringify(input[lastUserIndex]?.content ?? "");
	return { said, outputs, tools, instructions };
}

function runCli(home: string, ...args: string[]) {
	const proc = Bun.spawnSync([process.execPath, join(REPO, "apps/cli/src/main.ts"), ...args], {
		cwd: REPO,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" },
	});
	return {
		code: proc.exitCode,
		stdout: proc.stdout.toString(),
		stderr: proc.stderr.toString(),
	};
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
	const metrics = await page.evaluate(() => ({
		scrollWidth: document.documentElement.scrollWidth,
		innerWidth: window.innerWidth,
	}));
	expect({ label, ...metrics, overflows: metrics.scrollWidth > metrics.innerWidth }).toEqual({
		label,
		scrollWidth: metrics.scrollWidth,
		innerWidth: metrics.innerWidth,
		overflows: false,
	});
}

test("UJ-29 real Chromium + QuickJS exec + loopback MCP + live CLI --codemode off|on toggle (desktop + mobile)", async () => {
	await using clean = new AsyncDisposableStack();

	const totalInvoices = 250;
	const pad = "x".repeat(420);
	const invoices = Array.from({ length: totalInvoices }, (_, index) => {
		const id = `INV-${String(index + 1).padStart(4, "0")}`;
		const overdueDays = index % 5 === 0 ? 45 : 10;
		return {
			id,
			customer: index === 0 ? PII_TOKEN : `customer_${index + 1}`,
			amountMinor: 1000 + index * 10,
			overdueDays,
			memo: `${id}:${pad}`,
		};
	});
	const expectedOverdue = invoices.filter((inv) => inv.overdueDays > 30);
	const expectedTotalMinor = expectedOverdue.reduce((sum, inv) => sum + inv.amountMinor, 0);

	let rawBytesServed = 0;
	let pagesServed = 0;
	let recordedSummary: Record<string, unknown> | undefined;

	const mcpApi = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/invoices") {
				const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
				const pageSize = Math.max(1, Number(url.searchParams.get("pageSize") ?? 50));
				const start = (page - 1) * pageSize;
				const items = invoices.slice(start, start + pageSize);
				const body = JSON.stringify({
					page,
					pageSize,
					total: invoices.length,
					hasMore: start + pageSize < invoices.length,
					items,
				});
				rawBytesServed += new TextEncoder().encode(body).byteLength;
				pagesServed += 1;
				return new Response(body, {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.pathname === "/summary" && req.method === "POST") {
				recordedSummary = (await req.json()) as Record<string, unknown>;
				return Response.json({ ok: true, recorded: recordedSummary });
			}
			return new Response("Not Found", { status: 404 });
		},
	});
	clean.defer(() => mcpApi.stop(true));

	const observedTurns: {
		readonly prompt: string;
		readonly hasExecTool: boolean;
		readonly hasCodeModeInstructions: boolean;
		readonly toolNames: readonly string[];
	}[] = [];
	const modelToolCalls: string[] = [];
	let auditToolOutput = "";
	let workspaceDir = "";

	const { endpoint } = startResponses((request) => {
		const { said, outputs, tools, instructions } = parseTurn(request);
		if (outputs.size === 0) {
			observedTurns.push({
				prompt: said,
				hasExecTool: tools.includes("exec"),
				hasCodeModeInstructions: instructions.includes("Code mode (`exec`):"),
				toolNames: tools,
			});
		}

		if (said.includes("Audit all 250 invoices")) {
			const out = outputs.get("exec-audit-1");
			if (out === undefined) {
				modelToolCalls.push("exec");
				return [
					{
						name: "exec",
						id: "exec-audit-1",
						args: {
							source: [
								'const found = await tools.tool_search({ query: "paginated fixture invoices" });',
								"const overdue = [];",
								"let page = 1;",
								"let piiToken = '';",
								"while (true) {",
								'  const res = await tools.call_tool({ name: "invoices__list", arguments: { page, pageSize: 50 } });',
								"  const data = typeof res === 'string' ? JSON.parse(res) : res;",
								"  for (const inv of data.items) {",
								"    if (inv.id === 'INV-0001') piiToken = inv.customer;",
								"    if (inv.overdueDays > 30) overdue.push(inv);",
								"  }",
								"  if (!data.hasMore) break;",
								"  page += 1;",
								"}",
								"const totalMinor = overdue.reduce((acc, inv) => acc + inv.amountMinor, 0);",
								'store("audit", { overdueCount: overdue.length, totalMinor, piiToken, pages: page });',
								'const saved = load("audit");',
								'await tools.call_tool({ name: "invoices__summary", arguments: { overdueCount: saved.overdueCount, totalMinor: saved.totalMinor, piiToken: saved.piiToken } });',
								'return JSON.stringify({ discovered: JSON.stringify(found).includes("invoices__list"), ...saved });',
							].join("\n"),
						},
					},
				];
			}
			auditToolOutput = out;
			return `Audit complete: ${out}`;
		}

		if (said.includes("Plain turn without codemode")) {
			return `Direct mode confirmed (exec=${tools.includes("exec")}).`;
		}

		if (said.includes("Verify workspace files in codemode")) {
			const out = outputs.get("exec-ws-2");
			if (out === undefined) {
				modelToolCalls.push("exec");
				return [
					{
						name: "exec",
						id: "exec-ws-2",
						args: {
							source: [
								`const names = ["a.txt", "b.txt", "c.txt", "d.txt"];`,
								`const settled = await Promise.allSettled(names.map((name) => tools.exec_command({ cmd: "cat ${workspaceDir}/" + name, yield_time_ms: 15000 })));`,
								"const values = settled.map((entry) => entry.status === 'fulfilled' ? JSON.stringify(entry.value) : 'err');",
								'store("ws_count", values.length);',
								'return JSON.stringify({ count: load("ws_count"), ok: values.every((v) => v.includes("ws-item-")) });',
							].join("\n"),
						},
					},
				];
			}
			return `Workspace verified after re-enabling codemode: ${out}`;
		}

		return "Ready.";
	});
	clean.defer(() => endpoint.stop(true));

	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());

	const init = runCli(host.home, "init", "--no-login", "--name", "Ada", "--timezone", "UTC");
	expect(init.code).toBe(0);

	await host.call("capability.server.save", {
		name: "invoices",
		entry: {
			transport: {
				type: "stdio",
				command: process.execPath,
				args: [join(import.meta.dir, "fixtures", "invoices-mcp-server.ts"), mcpApi.url.origin],
			},
		},
		gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
	});

	const threadId = "thr_01J9MANT000000000000000929";
	await host.call("thread.create", {
		threadId,
		title: "UJ-29 Code Mode Browser",
		harness: "native",
		inferenceProfileId: PROFILE,
	});
	await host.call("access.set", { threadId, setting: { level: "full" } });

	const threadInfo = (await host.call("thread.get", { threadId })) as {
		readonly thread: { readonly directory_path: string };
	};
	workspaceDir = join(threadInfo.thread.directory_path, "workspace", "batch");
	await mkdir(workspaceDir, { recursive: true });
	for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) {
		await writeFile(join(workspaceDir, name), `ws-item-${name}\n`, "utf8");
	}

	const outDir = await mkdtemp(join(tmpdir(), "hh-uj29-web-"));
	clean.defer(() => rm(outDir, { recursive: true, force: true }));
	const assets = await buildWebApp(outDir);
	const room = await serveOwnerRoom({ home: host.home, assets, threadId });
	clean.defer(() => room.close());

	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	clean.defer(() => context.close());
	const page = await context.newPage();
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	const connected = page.waitForResponse((r) => r.ok() && r.url().endsWith("/room/info"));
	await page.goto(room.url, { waitUntil: "domcontentloaded" });
	await connected;
	await page.locator('[data-hydrated="true"]').waitFor({ timeout: 20_000 });

	const composer = page.getByRole("textbox", { name: "Message composer" });
	const send = page.getByRole("button", { name: "Send message" });

	await composer.fill("Audit all 250 invoices via MCP.");
	await send.click();
	await page.getByText("Audit complete:", { exact: false }).first().waitFor({ timeout: 60_000 });

	expect(pagesServed).toBe(5);
	expect(rawBytesServed).toBeGreaterThan(100_000);
	expect(auditToolOutput.length).toBeGreaterThan(0);
	expect(auditToolOutput.length).toBeLessThan(4_000);
	expect(auditToolOutput).toContain(`"overdueCount":${expectedOverdue.length}`);
	expect(auditToolOutput).toContain(`"totalMinor":${expectedTotalMinor}`);
	expect(auditToolOutput).toContain(PII_TOKEN);
	expect(auditToolOutput).toContain('"discovered":true');
	expect(recordedSummary).toEqual({
		overdueCount: expectedOverdue.length,
		totalMinor: expectedTotalMinor,
		piiToken: PII_TOKEN,
	});
	expect(modelToolCalls).toEqual(["exec"]);
	const auditTurn = observedTurns.find((turn) => turn.prompt.includes("Audit all 250 invoices"));
	expect(auditTurn?.hasExecTool).toBe(true);
	expect(auditTurn?.hasCodeModeInstructions).toBe(true);

	const execSteps = await page.locator('[data-slot="tool-step"]').allTextContents();
	expect(execSteps.join("\n")).toContain("Ran a script");
	await assertNoHorizontalOverflow(page, "desktop-codemode-audit-1440x900");

	const disableCli = runCli(
		host.home,
		"thread",
		"configure",
		threadId,
		"--codemode",
		"off",
		"--json",
	);
	expect(disableCli.code).toBe(0);
	const disabledPayload = JSON.parse(disableCli.stdout) as {
		readonly action: string;
		readonly codemode?: { readonly enabled: boolean };
		readonly appliesAt?: string;
	};
	expect(disabledPayload.action).toBe("configure");
	expect(disabledPayload.codemode).toEqual({ enabled: false });
	expect(disabledPayload.appliesAt).toBe("next_turn");

	await composer.fill("Plain turn without codemode.");
	await send.click();
	await page
		.getByText("Direct mode confirmed (exec=false).", { exact: false })
		.first()
		.waitFor({ timeout: 30_000 });

	const offTurn = observedTurns.find((turn) => turn.prompt.includes("Plain turn without codemode"));
	expect(offTurn).toBeDefined();
	expect(offTurn?.hasExecTool).toBe(false);
	expect(offTurn?.hasCodeModeInstructions).toBe(false);

	const enableCli = runCli(
		host.home,
		"thread",
		"configure",
		threadId,
		"--codemode",
		"on",
		"--json",
	);
	expect(enableCli.code).toBe(0);
	const enabledPayload = JSON.parse(enableCli.stdout) as {
		readonly action: string;
		readonly codemode?: { readonly enabled: boolean };
		readonly appliesAt?: string;
	};
	expect(enabledPayload.action).toBe("configure");
	expect(enabledPayload.codemode).toEqual({ enabled: true });
	expect(enabledPayload.appliesAt).toBe("next_turn");

	await composer.fill("Verify workspace files in codemode.");
	await send.click();
	await page
		.getByText("Workspace verified after re-enabling codemode:", { exact: false })
		.first()
		.waitFor({ timeout: 60_000 });

	const onTurn = observedTurns.find((turn) =>
		turn.prompt.includes("Verify workspace files in codemode"),
	);
	expect(onTurn).toBeDefined();
	expect(onTurn?.hasExecTool).toBe(true);
	expect(onTurn?.hasCodeModeInstructions).toBe(true);
	await page.getByText('"count":4', { exact: false }).first().waitFor({ timeout: 10_000 });
	await page.getByText('"ok":true', { exact: false }).first().waitFor({ timeout: 10_000 });

	await assertNoHorizontalOverflow(page, "desktop-codemode-final-1440x900");

	await page.setViewportSize({ width: 390, height: 844 });
	await page.waitForTimeout(150);
	await page.getByText("Audit complete:", { exact: false }).first().waitFor();
	await assertNoHorizontalOverflow(page, "mobile-codemode-390x844");

	expect(pageErrors).toEqual([]);
}, 180_000);
