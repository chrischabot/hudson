import { expect, test } from "bun:test";
import { startResponses } from "../executive/fixtures/responses.ts";
import { createChief, startChannelHost, startTelegramDouble, until } from "./driver.ts";

const cli = async (home: string, args: readonly string[], stdin?: string) => {
	const proc = Bun.spawn(
		[
			process.execPath,
			new URL("../../apps/cli/src/main.ts", import.meta.url).pathname,
			"channel",
			...args,
		],
		{
			env: { PATH: process.env.PATH, HUDSON_HOME: home },
			stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, stdout, stderr };
};
const json = async (home: string, args: readonly string[], stdin?: string) => {
	const run = await cli(home, [...args, "--json"], stdin);
	if (run.code !== 0) throw new Error(`hudson channel ${args.join(" ")} failed: ${run.stderr}`);
	return JSON.parse(run.stdout) as Record<string, unknown>;
};

test("the channel CLI connects, links, inspects, quiets, pauses and removes a local Telegram channel", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses(() => "Noted");
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await createChief(host);

	const connected = await json(
		host.home,
		["connect", "telegram", "Owner bot", "--secrets-stdin"],
		JSON.stringify({ botToken: telegram.token, apiBaseUrl: telegram.apiBaseUrl }),
	);
	const bindingId = String((connected.binding as { bindingId: string }).bindingId);
	expect((connected.setup as { steps: string[] }).steps.length).toBeGreaterThan(0);

	const listed = await json(host.home, ["list"]);
	expect((listed.bindings as { bindingId: string }[]).map((b) => b.bindingId)).toContain(bindingId);
	const human = await cli(host.home, ["list"]);
	expect(human.stdout).toContain(bindingId);
	expect(human.stdout).toContain("telegram");

	const link = await json(host.home, ["link", bindingId]);
	telegram.sendText(3131, `/start ${link.code}`);
	await until(async () => {
		const ids = await json(host.home, ["identities", bindingId]);
		return (ids.identities as { platformUserId: string; principalKind: string }[]).find(
			(i) => i.platformUserId === "3131" && i.principalKind === "owner",
		);
	});

	const checked = await json(host.home, ["check", bindingId]);
	expect(checked.checks).toMatchObject({ credential: expect.any(String) });
	const quiet = await json(host.home, ["quiet", "22:00", "07:00", "UTC"]);
	expect(quiet.rev).toBeGreaterThanOrEqual(1);
	expect(await json(host.home, ["quiet", "off"])).toMatchObject({ rev: Number(quiet.rev) + 1 });
	const notices = await json(host.home, ["notices", "--limit", "5"]);
	expect(Array.isArray(notices.notices)).toBe(true);
	const briefing = await json(host.home, ["briefing"]);
	expect((briefing.briefing as { body: string }).body).toContain("Good morning, Owner");

	await json(host.home, ["pause", bindingId]);
	const paused = await json(host.home, ["status", bindingId]);
	expect((paused.bindings as { status: string }[])[0]?.status).toBe("paused");
	await json(host.home, ["remove", bindingId]);
	const after = await json(host.home, ["list"]);
	expect((after.bindings as { bindingId: string }[]).map((b) => b.bindingId)).not.toContain(
		bindingId,
	);

	const usage = await cli(host.home, ["frobnicate"]);
	expect(usage.code).not.toBe(0);
	expect(usage.stderr).toContain("Usage: hudson channel");
}, 90000);
