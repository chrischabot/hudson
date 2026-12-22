import { expect, test } from "bun:test";
import { startHost, until } from "../driver/host.ts";
import { opsThreadId, profileId, projectId } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

for (const fault of ["429", "length"] as const)
	test("an Ops runner retries hard compaction after " +
		fault +
		" and preserves prefix bytes on restart", async () => {
		await using clean = new AsyncDisposableStack();
		let round = 0,
			cuts = 0;
		const caps: number[] = [];
		const { endpoint, requests } = startResponses((body) => {
			if (JSON.stringify(body.input).includes("Write a handoff checkpoint")) {
				cuts++;
				caps.push(Number(body.max_output_tokens));
				if (cuts === 1)
					return fault === "429"
						? new Response("Rate limited", { status: 429, headers: { "retry-after": "1" } })
						: new Response(
								'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"id":"short","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
								{ headers: { "Content-Type": "text/event-stream" } },
							);

				return "Pinned dispatch history.";
			}
			return `Acknowledged batch ${++round}.`;
		});
		clean.defer(() => endpoint.stop(true));
		const host = await startHost(endpoint.url.origin);
		clean.defer(host.stop);
		await host.call("mission.network.configure", {
			projectId,
			profileId,
			homeHostId: host.hostId,
			ops: { threadId: opsThreadId, hostId: host.hostId, epoch: 1 },
			peers: [],
		});
		await host.call("project.op", {
			projectId,
			op: "project_init",
			args: { name: "Cache qualification", goal: "Verify subscription prefix continuity" },
		});
		await host.call("thread.create", {
			threadId: opsThreadId,
			inferenceProfileId: profileId,
			modelId: "gpt-5.2-codex",
			role: "ops",
			projectId,
		});
		const send = async (text: string) => {
			const n = round + 1;
			await host.call("thread.submit", { thread: opsThreadId, text });
			await until(async () =>
				JSON.stringify(
					await host.call("thread.entries", {
						thread: opsThreadId,
						conversation: "active",
						bodies: "full",
						limit: 6,
					}),
				).includes(`Acknowledged batch ${n}.`)
					? true
					: undefined,
			);
		};
		for (let n = 0; n < 16 && cuts === 0; n++)
			await send(`Earlier batch ${n} ${"x".repeat(42000)}`);
		expect(cuts).toBe(2);
		if (fault === "length") {
			const [firstCap, secondCap] = caps;
			if (firstCap === undefined || secondCap === undefined)
				throw new Error(`Expected two compaction caps, got ${caps.length}`);
			expect(secondCap).toBeGreaterThan(firstCap);
		}
		const rawPrefix = () => {
			const raw = requests.at(-1);
			if (raw === undefined) throw new Error("Expected at least one recorded request");
			const decoded = JSON.parse(raw);
			const checkpoint = decoded.input.find((item: unknown) =>
				JSON.stringify(item).includes("<hudson_checkpoint"),
			);
			expect(checkpoint).toBeDefined();
			const boundary = JSON.stringify(checkpoint);
			const end = raw.indexOf(boundary);
			expect(end).toBeGreaterThan(0);
			return {
				wire: raw.slice(0, end + boundary.length),
				instructions: decoded.instructions,
				tools: JSON.stringify(decoded.tools),
			};
		};
		const pinned = rawPrefix();
		await send("Confirm the first post-cut turn.");
		expect(rawPrefix()).toEqual(pinned);
		const state = await host.call("thread.get", { threadId: opsThreadId });
		process.kill((state.activeRunner as { pid: number }).pid, "SIGKILL");
		await until(async () =>
			!(await host.call("thread.get", { threadId: opsThreadId })).activeRunner ? true : undefined,
		);
		await host.crash();
		await host.restart();
		await send("Confirm after restarting the supervisor.");
		expect(rawPrefix()).toEqual(pinned);
		expect(cuts).toBe(2);
		if (fault === "length") {
			const [firstCap, secondCap] = caps;
			if (firstCap === undefined || secondCap === undefined)
				throw new Error(`Expected two compaction caps, got ${caps.length}`);
			expect(secondCap).toBeGreaterThan(firstCap);
		}
	}, 80000);
