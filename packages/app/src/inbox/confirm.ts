import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import * as Schema from "effect/Schema";
import { otherMachine } from "./coverage.ts";
import type { InboxDetail, InboxViewData } from "./model.ts";

const decodeReceipt = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }));
const SETTLED = ["accepted", "verified", "declined", "running"];

// invariant(mission-control-05): an answer whose reply was lost stays "checking" until the computer that holds the request says what happened. Only then can the person send again.
export const answerConfirmation = (deps: {
	readonly query: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly view: () => InboxViewData;
	readonly patchDetail: (itemId: string, change: Partial<InboxDetail>) => void;
	readonly settled: () => void;
}) => {
	let waiting: { readonly item: InboxItem; readonly finish: () => void } | undefined;
	const check = async (item: InboxItem, finish: () => void, again = false) => {
		if (!again) deps.patchDetail(item.itemId, { send: "checking", message: null });
		const state = await deps
			.query("inbox.receipt", { itemId: item.itemId })
			.then((raw) => decodeReceipt(raw).state)
			.catch(() => "unknown");
		if (SETTLED.includes(state)) {
			waiting = undefined;
			return finish();
		}
		if (state !== "unknown") {
			waiting = undefined;
			deps.patchDetail(item.itemId, {
				send: "idle",
				message: "That didn’t go through. You can try again.",
			});
			return deps.settled();
		}
		waiting = { item, finish };
		const machine = otherMachine(deps.view().coverage, item.hostId);
		deps.patchDetail(item.itemId, {
			message: `${machine ? `${machine} isn’t answering` : "The connection was lost"}. Hudson will check whether your answer arrived.`,
		});
	};
	return {
		check,
		again: () => {
			if (waiting && deps.view().detail?.itemId === waiting.item.itemId)
				void check(waiting.item, waiting.finish, true);
			else waiting = undefined;
		},
	};
};
