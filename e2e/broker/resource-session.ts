import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBrokerRuntime } from "@hudson/broker";
import * as Effect from "effect/Effect";

export async function checkResources(
	selected: readonly { server: string; uri: string; contains: RegExp }[],
	command: string,
) {
	if (!selected.length) return [];
	const dataDir = await mkdtemp(join(tmpdir(), "hh-reads-"));
	try {
		return await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const entries = new Map(
						selected.map(({ server }) => [
							server,
							{ entry: { transport: { type: "codex" as const, server, command } } },
						]),
					);
					const { mcp } = yield* makeBrokerRuntime({
						dataDir,
						masterKey: crypto.getRandomValues(new Uint8Array(32)),
						mcp: { ownerServers: () => ({ servers: entries }) },
					});
					yield* mcp.syncOwnerServers();
					const threadId = "thr_01J9MANT000000000000000153";
					return yield* Effect.forEach(selected, ({ server, uri, contains }) =>
						Effect.gen(function* () {
							const start = performance.now();
							const listing = yield* mcp.resourcesList({ threadId, server, viewId: "profile" });
							if (!listing.resources.some((r) => r.uri === uri)) return { server, ok: false };
							const response = yield* mcp.resourcesRead({
								threadId,
								server,
								uri,
								callId: `read-${server}`,
							});
							const ok =
								response.state === "completed" &&
								!response.isError &&
								response.content.some((c) => c.type === "text" && contains.test(c.text));
							return { server, ok, ms: Number((performance.now() - start).toFixed(2)) };
						}).pipe(Effect.orElseSucceed(() => ({ server, ok: false }))),
					);
				}),
			),
		);
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
}
