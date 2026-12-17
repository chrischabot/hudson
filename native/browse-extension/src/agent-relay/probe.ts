// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/agent-relay/probe.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export type RelayProbe = "unknown" | "absent" | "found" | "install-waiting";

function isBrowseRelay(reply: Record<string, unknown>): boolean {
	return (
		typeof reply.version === "string" &&
		typeof reply.instanceId === "string" &&
		typeof reply.buildId === "string" &&
		typeof reply.startedAt === "string" &&
		typeof reply.shutdownProtocol === "number"
	);
}

export function relayProbeResult(
	status: number | undefined,
	body: unknown,
): Exclude<RelayProbe, "unknown"> {
	if (status === undefined || typeof body !== "object" || body === null) return "absent";
	const reply = body as Record<string, unknown>;
	if (
		(status === 200 && isBrowseRelay(reply)) ||
		(status === 403 &&
			typeof reply.error === "string" &&
			/Cross-origin browser requests/.test(reply.error))
	)
		return reply.installWaiting === true ? "install-waiting" : "found";
	return "absent";
}

export async function probeRelayPort(
	port: number,
	timeoutMs = 2_000,
): Promise<Exclude<RelayProbe, "unknown">> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/version`, {
			headers: { "x-browse-install": "probe" },
			cache: "no-store",
			credentials: "omit",
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});
		return relayProbeResult(response.status, await response.json().catch(() => undefined));
	} catch {
		return "absent";
	}
}
