import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type InboxScenario, tried } from "./model.ts";

const SYNC_MS = 400;
const AGAIN_MS = 5_000;

export interface DeviceStorage {
	readonly get: (key: string) => string | null | undefined;
	readonly set: (key: string, value: string) => void;
	readonly remove: (key: string) => void;
}

const LocalDraft = Schema.fromJsonString(
	Schema.Struct({
		text: Schema.String,
		scenario: Schema.optionalKey(Schema.String),
		synced: Schema.Boolean,
	}),
);
type LocalDraft = typeof LocalDraft.Type;
const readLocalDraft = Schema.decodeUnknownOption(LocalDraft);
export const readPendingReply = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ requestId: Schema.String, text: Schema.String })),
);

const Scenario = Schema.fromJsonString(
	Schema.Struct({
		revision: Schema.Int,
		numbers: Schema.Record(Schema.String, Schema.NullOr(Schema.Finite)),
		time: Schema.NullOr(Schema.Struct({ from: Schema.Int, until: Schema.Int })),
		detached: Schema.Array(Schema.String),
	}),
);
export const readScenario = (text: string | undefined): InboxScenario | undefined =>
	Option.getOrUndefined(Schema.decodeUnknownOption(Scenario)(text));
export const scenarioText = (scenario: InboxScenario): string =>
	tried(scenario) ? JSON.stringify(scenario) : "";

// invariant(mission-control-05): unsent words and private trials are kept on this device at once and on the owner's host shortly after, because each conversation room has its own browser storage. When neither can take them, the person is told, and saving goes on until one of them can.
export function draftKeeper(host: {
	readonly win: Window;
	readonly storage: DeviceStorage;
	readonly viewer: string;
	readonly save: (draft: {
		readonly itemId: string;
		readonly text: string;
		readonly scenario: string;
	}) => Promise<unknown>;
	readonly unsaved: (itemId: string, unsaved: boolean) => void;
}) {
	const { storage, win } = host;
	const words = new Map<string, LocalDraft>();
	const key = (itemId: string) => `hudson:inbox-draft:${host.viewer}:${itemId}`;
	const stored = (itemId: string) =>
		Option.getOrUndefined(readLocalDraft(storage.get(key(itemId))));
	const local = (itemId: string): LocalDraft | undefined => words.get(itemId) ?? stored(itemId);
	const keep = (itemId: string, text: string, scenario: string, synced: boolean) => {
		if (text === "" && scenario === "" && synced) {
			words.delete(itemId);
			return storage.remove(key(itemId));
		}
		const draft = { text, synced, ...(scenario === "" ? {} : { scenario }) };
		words.set(itemId, draft);
		storage.set(key(itemId), JSON.stringify(draft));
	};
	let waiting: { readonly itemId: string; readonly timer: number } | undefined;
	const sync = async (itemId: string) => {
		const draft = local(itemId);
		if (draft === undefined || draft.synced) return;
		const { scenario = "", text } = draft;
		await host.save({ itemId, text, scenario });
		const now = local(itemId);
		if (now?.text === text && (now.scenario ?? "") === scenario) keep(itemId, text, scenario, true);
		host.unsaved(itemId, false);
	};
	const later = (itemId: string, ms: number) => {
		waiting = { itemId, timer: win.setTimeout(() => void flush(), ms) };
	};
	const flush = async () => {
		if (waiting === undefined) return;
		win.clearTimeout(waiting.timer);
		const { itemId } = waiting;
		waiting = undefined;
		await sync(itemId).catch(() => {
			const kept = stored(itemId);
			const now = words.get(itemId);
			host.unsaved(itemId, kept?.text !== now?.text || kept?.scenario !== now?.scenario);
			if (waiting === undefined) later(itemId, AGAIN_MS);
		});
	};
	const write = (
		itemId: string,
		change: { readonly text: string } | { readonly scenario: string },
	) => {
		const { scenario = "", text } = { ...local(itemId), ...change };
		keep(itemId, text ?? "", scenario, false);
		if (waiting !== undefined && waiting.itemId !== itemId) void flush();
		if (waiting !== undefined) win.clearTimeout(waiting.timer);
		later(itemId, SYNC_MS);
	};
	return { key, local, keep, sync, flush, write };
}
export type DraftDesk = Pick<ReturnType<typeof draftKeeper>, "local" | "write">;
