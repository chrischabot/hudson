import type { SharedComment, SharedView } from "@hudson/protocol/shared-ops";
import type { Following, SharedMe } from "@hudson/protocol/ssp/shared";
import { openComments, sameSpot } from "./words.ts";

interface SharedVote {
	readonly option: number | null;
	readonly words: string;
}

export interface SharedRoom {
	readonly review: string;
	readonly scope: string | null;
	readonly role: Following["role"];
	readonly me: string;
	readonly state: "loading" | Following["state"];
	readonly view: SharedView | null;
	readonly live: Following["live"];
	readonly pointers: Following["pointers"];
	readonly unsent: readonly string[];
	readonly sending: boolean;
	readonly problem: string | null;
	readonly paused: "people" | "draft" | null;
	readonly answering: string | null;
	readonly picks: Readonly<Record<string, boolean>>;
	readonly vote: SharedVote | null;
	readonly newer: string | null;
	readonly quiet: boolean;
}

export interface ShareSheet {
	readonly open: boolean;
	readonly me: SharedMe;
	readonly picked: readonly string[];
	readonly note: string;
	readonly adding: string | null;
	readonly name: string;
	readonly address: string;
	readonly busy: boolean;
	readonly copied: boolean;
	readonly message: string | null;
}

export const enteringRoom = (review: string, scope: string | null): SharedRoom => ({
	review,
	scope,
	role: scope === null ? "guest" : "owner",
	me: "",
	state: "loading",
	view: null,
	live: [],
	pointers: [],
	unsent: [],
	sending: false,
	problem: null,
	paused: null,
	answering: null,
	picks: {},
	vote: null,
	newer: null,
	quiet: false,
});

export const pickedIn = ({ picks, view }: SharedRoom): readonly SharedComment[] => {
	if (!view) return [];
	const open = openComments(view).filter(({ digest }) => digest === view.digest);
	const clash = sameSpot(open);
	return open.filter(({ anchor, id }) => picks[id] ?? (anchor !== null && !clash.has(id)));
};

export const beingWritten = ({ live }: SharedRoom) =>
	live.filter(({ mine, text }) => !mine && text.trim() !== "");

export const audience = ({ me, view }: SharedRoom): readonly string[] =>
	view === null
		? []
		: [view.owner, ...view.people].flatMap(({ key, name }) => (key === me ? [] : [name]));
