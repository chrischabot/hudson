import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "../driver/host.ts";
import { startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

for (const [mode, required] of [
	["any", 1],
	["n", 2],
] as const) {
	test(`Mission wait_${mode} collects late results and enforces the remaining contract deadlines`, async () => {
		await using clean = new AsyncDisposableStack();
		const workers = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
		let round = 0;
		let waitingOutcomes = "";
		const adopted = Promise.withResolvers<void>();
		const { endpoint } = startResponses(async (body) => {
			const input = body.input as { type?: string; call_id?: string; output?: string }[];
			if (String(body.instructions).includes("Coordinate missions")) return "Receipt recorded.";
			if (String(body.instructions).includes("Execute the assigned mission")) {
				if (round++ === 0)
					return workers.map((_, i) => ({
						name: "spawn_agent",
						id: `worker${i}`,
						args: {
							message: `Threshold member ${i}`,
							write_paths: [`member-${i}`],
							...(i === 2 && mode === "n" ? { contract_timeout_s: 5 } : {}),
						},
					}));
				if (round === 2)
					return [{ name: "await", id: "wait", args: { mode, n: required, timeout_s: 45 } }];
				if (round === 3) {
					waitingOutcomes = JSON.stringify(input.at(-1));
					adopted.resolve();
					return [{ name: "await", id: "collect", args: { mode: "all" } }];
				}
				return JSON.stringify(input.at(-1)).includes(
					mode === "any" ? "Member 2 finished." : "timed_out",
				)
					? "Collected the remaining assignments."
					: "Remainder evidence missing.";
			}
			const n = Number(/Threshold member ([012])/.exec(JSON.stringify(input))?.[1]);
			if (!workers[n]) throw new Error("Missing worker assignment");
			await workers[n].promise;
			return `Member ${n} finished.`;
		});
		clean.defer(() => endpoint.stop(true));
		const project = await startMissionProject(clean, endpoint.url.origin, 1);
		clean.defer(() => {
			for (const worker of workers) worker.resolve();
		});
		const id = "01J9MANT000000000000000070";
		await project.dispatch(id, `thr_${id}`, "Coordinate threshold workers.");
		await until(async () => ((await project.mission(id))?.state === "waiting" ? true : undefined));
		for (const worker of workers.slice(0, required)) worker.resolve();
		await adopted.promise;
		if (mode === "any") for (const worker of workers.slice(required)) worker.resolve();
		const result = await project.briefing("Collected the remaining assignments.");
		expect(waitingOutcomes.match(/succeeded/g)).toHaveLength(required);
		expect(JSON.stringify(result).match(/"outcome_summary"/g)).toHaveLength(1);
		expect((await project.mission(id))?.state).toBe("settled");
	}, 60000);
}

test("A black-holed destination cannot delay another host's Mission or its settlement", async () => {
	await using clean = new AsyncDisposableStack();
	const dir = await mkdtemp(join(tmpdir(), "hh-peer-")),
		socket = join(dir, "slow.sock");
	clean.defer(() => rm(dir, { recursive: true, force: true }));
	let target = "";
	const held = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const proxy = Bun.serve({
		unix: socket,
		async fetch(req) {
			const raw = await req.text();
			if (JSON.parse(raw).message.action === "deliver") {
				held.resolve();
				await release.promise;
				return new Response(null, { status: 503 });
			}
			return fetch("http://localhost/mission", {
				unix: target,
				method: "POST",
				body: raw,
				headers: { "content-type": "application/json" },
			}).catch(() => new Response(null, { status: 503 }));
		},
	});
	clean.defer(() => proxy.stop(true));
	const { endpoint } = startResponses(() => "Healthy worker delivered its result.");
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 3, (s, t, path) => {
		if (s === 0 && t === 1) {
			target = path;
			return socket;
		}
		return path;
	});
	clean.defer(() => release.resolve());
	const slow = "01J9MANT000000000000000081",
		fast = "01J9MANT000000000000000082";
	const [, slowHost, fastHost] = p.hosts;
	if (!slowHost || !fastHost) throw new Error("Expected three hosts");
	await p.dispatch(slow, `thr_${slow}`, "Work on the slow host.", slowHost.hostId);
	await held.promise;
	await p.dispatch(fast, `thr_${fast}`, "Work on the healthy host.", fastHost.hostId);
	await until(async () => ((await p.mission(fast))?.state === "settled" ? true : undefined), 9000);
	expect((await p.mission(slow))?.state).toBe("reserved");
	expect(JSON.stringify(await p.events())).toContain("Healthy worker delivered its result.");
}, 35000);
