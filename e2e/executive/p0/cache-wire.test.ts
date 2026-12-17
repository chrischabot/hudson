import { expect, test } from "bun:test";
import { makeOpenAIResponsesProvider } from "@hudson/inference/providers";
import { InferenceProfileId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { startHost, until } from "../driver/host.ts";
import { opsThreadId, profileId, projectId } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

for (const tier of ["unqualified", "30m", "12h"] as const) {
	test("the supervised Ops runner sends the " +
		tier +
		" subscription wire from its persisted catalogue", async () => {
		await using resources = new AsyncDisposableStack();
		let round = 0;
		const { requests, endpoint } = startResponses(() => `Cache verification ${++round}.`);
		resources.defer(() => endpoint.stop(true));
		const host = await startHost(endpoint.url.origin, tier);
		resources.defer(host.stop);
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
		const turn = async (n: number) => {
			await host.call("thread.submit", { thread: opsThreadId, text: `Cache case ${n}` });
			await until(async () =>
				JSON.stringify(
					await host.call("thread.entries", {
						thread: opsThreadId,
						conversation: "active",
						bodies: "full",
					}),
				).includes(`Cache verification ${n}.`)
					? true
					: undefined,
			);
		};
		await turn(1);
		const state = await host.call("thread.get", { threadId: opsThreadId });
		process.kill((state.activeRunner as { pid: number }).pid, "SIGKILL");
		await until(async () =>
			!(await host.call("thread.get", { threadId: opsThreadId })).activeRunner ? true : undefined,
		);
		await host.crash();
		await host.restart();
		await turn(2);
		expect(requests).toHaveLength(2);
		const bodies = requests.map((raw) => JSON.parse(raw));
		for (const body of bodies) {
			expect(body.prompt_cache_retention).toBe(tier === "30m" ? "30m" : undefined);
			expect(body.prompt_cache_options?.ttl).toBe(tier === "12h" ? "12h" : undefined);
			expect(body.tools.some((t: { name: string }) => t.name === "spawn_agent")).toBe(true);
		}
		expect(JSON.stringify(bodies[1].tools)).toEqual(JSON.stringify(bodies[0].tools));
		expect(bodies[1].instructions).toEqual(bodies[0].instructions);
	}, 30000);
}

test("final Responses bytes encode qualified developer breakpoints and omit utility retention", async () => {
	const { requests, endpoint } = startResponses();
	try {
		const provider = makeOpenAIResponsesProvider({
			baseURL: endpoint.url.origin,
			getGrant: () =>
				Effect.succeed({
					accessToken: Redacted.make("local-executive-fixture"),
					profileId: Schema.decodeUnknownSync(InferenceProfileId)(profileId),
					tokenId: "fixture",
					expiresAtMs: Date.now() + 3600000,
					generation: 1,
					shortGrant: false,
				}),
		});
		for (const tier of ["12h", "30m", "unqualified", "utility"] as const) {
			await Effect.runPromise(
				provider.complete({
					requestId: Bun.randomUUIDv7(),
					provider: "openai",
					model: "gpt-5.2-codex",
					promptCacheTtl: "12h",
					purpose: tier === "utility" ? "utility" : "turn",
					capabilities: {
						promptCacheOptionsExplicit: tier === "unqualified" ? "no" : "yes",
						promptCacheOptionsTtl: "yes",
						promptCacheOptionsTtl12h: tier === "12h" ? "yes" : "no",
					},
					messages: [
						{ role: "developer", content: "prefix" },
						{ role: "user", content: "task" },
						{ role: "developer", content: "delta" },
					],
				}),
			);
			const raw = requests.at(-1);
			if (raw === undefined) throw new Error(`Missing request for tier ${tier}`);
			const bytes = JSON.parse(raw);
			expect(bytes).not.toHaveProperty("prompt_cache_options");
			expect(bytes.prompt_cache_retention).toBe(
				tier === "utility" ? undefined : tier === "12h" ? "12h" : "30m",
			);
			const lead = bytes.input[0].content[0].prompt_cache_breakpoint,
				delta = bytes.input[2].content[0].prompt_cache_breakpoint;
			if (tier === "30m" || tier === "12h") {
				expect(lead).toEqual({ mode: "explicit", ttl: tier });
				expect(delta).toEqual({ mode: "explicit" });
			} else {
				expect(lead).toBeUndefined();
				expect(delta).toBeUndefined();
			}
		}
	} finally {
		endpoint.stop(true);
	}
});
