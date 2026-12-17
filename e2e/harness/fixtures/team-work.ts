import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Call = (
	name: string,
	args: Record<string, unknown>,
) => Promise<{ readonly text: string; readonly refused: boolean }>;

const digests = (line: string) => [...line.matchAll(/\b[0-9a-f]{64}\b/gu)].map(([hit]) => hit);

export const isTeamWork = (text: string) =>
	text.includes("How to work on this:") || text.includes("[answered]");

export async function doTeamWork(text: string, state: string, call: Call): Promise<string> {
	const brief = text.split("How to work on this:")[0] ?? "";
	while (text.includes("[wait]") && !existsSync(join(state, "go"))) await Bun.sleep(40);
	if (brief.includes("[ask]") && !text.includes("[answered]")) {
		await call("ask_coordinator", { question: "Should the plan include weekends?" });
		return "I asked the coordinator.";
	}
	if (text.includes("work_review")) {
		const digest = digests(text.split("mission_artifact_read:")[1] ?? "")[0] ?? "";
		const read = await call("mission_artifact_read", { digest });
		if (read.refused) return `Could not read it: ${read.text}`;
		const objection = join(state, "objection");
		const seen = existsSync(objection) ? readFileSync(objection, "utf8") : digest;
		const objects = brief.includes("[strict]") && seen === digest;
		if (objects) writeFileSync(objection, digest);
		const given = await call("work_review", {
			digest,
			disposition: objects ? "changes_requested" : "approved",
			findings: objects
				? [
						{
							id: "rounding",
							severity: "blocking",
							consequence: "The small preview says Friday and the page says Thursday.",
						},
					]
				: [],
			caveats: [],
		});
		return given.refused
			? `No verdict: ${given.text}`
			: objects
				? "It needs a fix."
				: "It holds up.";
	}
	for (const digest of digests(text.split("mission_artifact_read:")[1]?.split("\n")[0] ?? ""))
		await call("mission_artifact_read", { digest });
	const part = /part (\w+)/u.exec(text)?.[1] ?? "part";
	writeFileSync(join(process.cwd(), `${part}.txt`), `${part} is ready\n`);
	const sent = await call("mission_artifact_publish", { path: `${part}.txt` });
	return sent.refused ? `Could not return it: ${sent.text}` : `Built ${part}.`;
}
