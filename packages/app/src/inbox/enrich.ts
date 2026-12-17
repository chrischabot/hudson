import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import * as Schema from "effect/Schema";
import { activityLines } from "./activity.ts";
import type { InboxDetail, InboxViewData } from "./model.ts";

const decodeArtifacts = Schema.decodeUnknownSync(
	sspMethodTable["artifact.list"].result as Schema.Decoder<SspResult<"artifact.list">>,
);
const decodePoster = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.NullOr(Schema.String) }));

export async function enrich(
	host: {
		readonly view: () => InboxViewData;
		readonly patchDetail: (
			itemId: string,
			change: Partial<InboxDetail> | ((detail: InboxDetail) => Partial<InboxDetail>),
		) => void;
		readonly query: (method: string, params: Record<string, unknown>) => Promise<unknown>;
		readonly post: (path: string, body: unknown) => Promise<Response>;
	},
	itemId: string,
): Promise<void> {
	const open = () => {
		const { detail } = host.view();
		return detail?.itemId === itemId ? detail : undefined;
	};
	const detail = open();
	if (!detail?.item) return;
	const { item, team } = detail;
	const source = item.actor.kind === "agent" ? item.actor.threadId : null;
	if (item.tab === "in_progress") {
		const working = team.filter((m) => m.here && m.role !== "orchestrator").slice(-3);
		const people =
			working.length > 0
				? working
				: source !== null
					? [{ name: item.actor.name, threadId: source }]
					: [];
		const pages = await Promise.all(
			people.map(async (who) =>
				activityLines(
					await host.query("thread.entries", {
						thread: who.threadId,
						conversation: "active",
						bodies: "full",
						limit: 60,
					}),
					who,
				),
			),
		);
		host.patchDetail(itemId, { activity: pages.flat().slice(-12) });
	}
	if (open()?.artifacts.length === 0 && source !== null) {
		const { artifacts } = decodeArtifacts(await host.query("artifact.list", { source }));
		host.patchDetail(itemId, { artifacts });
	}
	for (const { digest, source: from } of open()?.artifacts ?? []) {
		if (open()?.posters[digest] !== undefined) continue;
		const url = await host
			.post("/room/preview", { source: from, digest })
			.then(async (response) => decodePoster(await response.json()).url)
			.catch(() => null);
		host.patchDetail(itemId, ({ posters }) => ({ posters: { ...posters, [digest]: url } }));
	}
}
