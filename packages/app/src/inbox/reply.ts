import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Option from "effect/Option";
import { type DeviceStorage, type draftKeeper, readPendingReply } from "./drafts.ts";
import { exchangeIn, scenarioWords, seatOf } from "./explore.ts";
import type { InboxDetail, InboxViewData } from "./model.ts";
import { Refused } from "./refused.ts";

const LISTEN_MS = 1_500;

export function replyDesk(host: {
	readonly view: () => InboxViewData;
	readonly patchDetail: (
		itemId: string,
		change: Partial<InboxDetail> | ((detail: InboxDetail) => Partial<InboxDetail>),
	) => void;
	readonly query: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly mutate: (
		method: string,
		params: Record<string, unknown>,
		requestId?: string,
	) => Promise<unknown>;
	readonly drafts: ReturnType<typeof draftKeeper>;
	readonly storage: DeviceStorage;
	readonly win: Window;
}) {
	const { drafts, mutate, patchDetail, query, storage, view, win } = host;
	let listening: number | undefined;
	const converse = async (itemId: string) => {
		win.clearTimeout(listening);
		const { detail } = view();
		const thread = detail?.itemId === itemId ? seatOf(detail) : null;
		if (thread === null) return;
		const page = await query("thread.entries", {
			thread,
			conversation: "active",
			bodies: "full",
			limit: 80,
		}).catch(() => undefined);
		patchDetail(itemId, (now) => ({ exchange: exchangeIn(page, now) }));
		if (view().detail?.exchange.some(({ answer }) => answer === null))
			listening = win.setTimeout(() => void converse(itemId), LISTEN_MS);
	};
	const reply = async (detail: InboxDetail) => {
		const { item } = detail;
		const thread = seatOf(detail);
		if (item === null || detail.reply.trim() === "" || !thread) return;
		const key = `${drafts.key(item.itemId)}:request`;
		const asked = detail.reply.trim();
		const words = [`About “${item.ask}” ${scenarioWords(detail)}`.trim(), asked].join("\n\n");
		const earlier = Option.getOrUndefined(readPendingReply(storage.get(key)));
		const pending = earlier ?? { requestId: mintUuidv7Sync(), text: words };
		storage.set(key, JSON.stringify(pending));
		patchDetail(item.itemId, { replyState: "sending" });
		try {
			const about = { itemId: item.itemId, revision: item.revision, asked };
			await mutate(
				"thread.submit",
				{ thread, text: pending.text, data: { about } },
				pending.requestId,
			);
			storage.remove(key);
			if (pending.text !== words)
				return patchDetail(item.itemId, {
					replyState: "idle",
					message: "Your earlier words did go through. Send again to add this change.",
				});
			drafts.write(item.itemId, { text: "" });
			void drafts.flush();
			void converse(item.itemId);
			patchDetail(item.itemId, {
				reply: "",
				replyState: "idle",
				panel: "none",
				message: "Sent. This stays here until you decide.",
			});
		} catch (error) {
			const refused = error instanceof Refused && error.code !== "unavailable";
			if (refused) storage.remove(key);
			patchDetail(item.itemId, { replyState: refused ? "failed" : "checking" });
		}
	};
	return { converse, reply };
}
