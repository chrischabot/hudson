import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { type Morning, PROJECTS } from "./morning.ts";

export async function holdAction(
	{ homes }: Pick<Morning, "homes">,
	project: keyof typeof PROJECTS,
	key: string,
	brief: string,
	quote: {
		readonly target: string;
		readonly body: string;
		readonly domain?: string;
		readonly operation?: string;
		readonly recipients?: readonly string[];
	},
	held?: { readonly run: string; readonly token: string },
) {
	const { id: scope, ops } = PROJECTS[project];
	const home = homes[project];
	if (held) await home.op("fast_path_finish", { run: held.run }, held.token);
	const token =
		held?.token ?? (await home.grant({ role: "ops", threadId: ops, audience: ["owner"] }));
	const terms = { thread: ops, brief, durationMs: 120_000 };
	const { submission } = await home.submit(ops, `${brief} ${Bun.randomUUIDv7()}`, {
		objective: {
			operation: "fast_path_open",
			target: ops,
			payloadDigest: sha256Hex(canonicalJson({ scope, terms })),
		},
	});
	const { run } = await home.result<{ run: string }>("fast_path_open", {
		terms,
		owner_submission_ref: submission,
	});
	const { action } = await home.result<{ action: Record<string, unknown> }>("connector_prepare", {
		domain: "launch_board",
		operation: "update",
		recipients: [],
		...quote,
	});
	await home.op("fast_path", { run, effectKey: key, action }, token);
	return { run, token };
}
