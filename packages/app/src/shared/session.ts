import type { LivePacket, SharedAct } from "@hudson/protocol/shared-ops";
import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import type { NoteAnchor, ReviewNote } from "@hudson/protocol/ssp/review";
import type { Following, SavedDraft } from "@hudson/protocol/ssp/shared";
import { mintUuidv7Sync, ulidFromUuid } from "@hudson/shared/identity";
import * as Schema from "effect/Schema";
import type { DeviceStorage } from "../inbox/drafts.ts";
import { inboxHref } from "../inbox/model.ts";
import type { ReviewComposer, ReviewViewData } from "../review/model.ts";
import { audience, enteringRoom, pickedIn, type SharedRoom } from "./model.ts";
import { named } from "./words.ts";

const LIVE_MS = 50;
const BEAT_MS = 5_000;
const POINT_MS = 90;
const RETRY_MS = 1_000;

const decodeFollowing: (value: unknown) => Following = Schema.decodeUnknownSync(
	sspMethodTable["shared.follow"].result as Schema.Decoder<Following>,
);
const decodeActed: (value: unknown) => SspResult<"shared.act"> = Schema.decodeUnknownSync(
	sspMethodTable["shared.act"].result as Schema.Decoder<SspResult<"shared.act">>,
);

const decodeReview: (value: unknown) => SspResult<"review.get"> = Schema.decodeUnknownSync(
	sspMethodTable["review.get"].result as Schema.Decoder<SspResult<"review.get">>,
);

type Patch = (
	change: Partial<ReviewViewData> | ((data: ReviewViewData) => Partial<ReviewViewData>),
) => void;

export interface SharedDesk {
	readonly win: Window;
	readonly doc: Document;
	readonly signal: AbortSignal;
	readonly storage: DeviceStorage;
	readonly viewer: string;
	readonly view: () => ReviewViewData | null;
	readonly patch: Patch;
	readonly query: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly mutate: (
		method: string,
		params: Record<string, unknown>,
		requestId?: string,
	) => Promise<unknown>;
	readonly now: () => number;
	readonly codeOf: (error: unknown) => string | undefined;
	readonly show: (digest: string) => Promise<void>;
	readonly focus: (name: string) => void;
	readonly draw: () => void;
	readonly go: (href: string, replace?: boolean) => void;
	readonly changed: () => void;
}

const wordsOf = (error: unknown) =>
	error instanceof Error && error.message ? error.message : "That didn’t go through.";

// invariant(mission-control-04): what this person writes reaches the others only while the audience is the one they saw. When somebody joins, or when a kept draft comes back, sharing waits for their word.
export function attachShared(desk: SharedDesk) {
	const { codeOf, doc, mutate, patch, query, signal, storage, view, win } = desk;
	let visit = 0;
	let agreed = 0;
	let expires = 0;
	let writer = 0;
	let seq = 0;
	let typing = false;
	let liveTimer: number | undefined;
	let coverTimer: number | undefined;
	let pointed = 0;
	let spoke = 0;
	let known: ReadonlySet<string> = new Set();
	const answers = new Map<string, string>();

	const room = () => view()?.shared ?? null;
	const update = (change: Partial<SharedRoom>) =>
		patch(({ shared }) => (shared ? { shared: { ...shared, ...change } } : {}));
	const place = () => {
		const { review, scope } = room() as SharedRoom;
		return { review, ...(scope === null ? {} : { scope }) };
	};
	const act = async (request: SharedAct) =>
		decodeActed(await mutate("shared.act", { ...place(), request }, mintUuidv7Sync())).state;

	const cover = () => {
		if (!room() || win.performance.now() < expires) return;
		update({ state: "offline", view: null, live: [], pointers: [] });
		patch({ url: null });
	};
	const lease = (leaseMs: number) => {
		win.clearTimeout(coverTimer);
		expires = win.performance.now() + leaseMs;
		coverTimer = win.setTimeout(cover, leaseMs + 5);
	};

	const send = (packet: Omit<LivePacket, "generation" | "writer" | "seq" | "digest">) => {
		const data = view();
		const shared = data?.shared;
		if (!data || shared?.state !== "ready" || shared.paused !== null || !shared.view?.open) return;
		seq += 1;
		void query("shared.live", {
			...place(),
			packet: { ...packet, generation: agreed, writer, seq, digest: data.place.digest },
		}).catch(() => undefined);
	};
	const caretIn = (text: string) => {
		const at = doc.activeElement as HTMLTextAreaElement | null;
		return at?.dataset?.reviewFocus === "composer"
			? Math.min(at.selectionStart ?? text.length, text.length)
			: text.length;
	};
	const gone = (draft: string) =>
		send({ draft, state: "gone", text: "", caret: 0, anchor: null, answers: null });
	const speak = ({ anchor, noteId, text }: ReviewComposer) => {
		if (text.trim() === "" && anchor === null) return gone(noteId);
		send({
			draft: noteId,
			state: "writing",
			text,
			caret: caretIn(text),
			anchor,
			answers: room()?.answering ?? null,
		});
	};
	const stand = ({ anchor, noteId, text }: ReviewNote) =>
		send({
			draft: noteId,
			state: "staged",
			text,
			caret: text.length,
			anchor,
			answers: answers.get(noteId) ?? null,
		});
	const waitingNotes = () => {
		const data = view();
		return (data?.notes ?? []).filter(
			(note) => note.state === "staged" && note.digest === data?.place.digest,
		);
	};
	const beat = () => {
		const data = view();
		if (!data || doc.visibilityState !== "visible") return;
		if (data.composer.text !== "" || data.composer.anchor) speak(data.composer);
		for (const note of waitingNotes()) stand(note);
	};
	win.setInterval(() => room() && beat(), BEAT_MS);

	const persist = async () => {
		const data = view();
		if (!data?.shared) return;
		const { anchor, noteId, text } = data.composer;
		const staged = data.notes
			.filter((note) => note.state === "staged")
			.map((note) => ({
				id: note.noteId,
				body: note.text,
				anchor: note.anchor,
				answers: answers.get(note.noteId) ?? null,
				digest: note.digest,
			}));
		const draft: SavedDraft | null =
			staged.length === 0 && text === "" && anchor === null
				? null
				: { composing: { id: noteId, body: text, anchor, answers: data.shared.answering }, staged };
		await mutate("shared.draft", { ...place(), draft });
	};

	const adopt = async (followed: Following, first: boolean) => {
		const { draft, leaseMs, state, unsent, view: seen, ...rest } = followed;
		if (state === "gone") {
			win.clearTimeout(coverTimer);
			patch({
				url: null,
				notes: [],
				composer: { noteId: "", revision: 0, text: "", anchor: null },
			});
			return update({ ...rest, state, view: null, unsent: [], paused: null });
		}
		if (state === "offline" || seen === null) {
			expires = 0;
			cover();
			return update({ sending: rest.sending, problem: rest.problem });
		}
		lease(leaseMs);
		const before = room();
		const people = new Set(seen.people.map(({ key }) => key));
		const joined = [...people].some((key) => !known.has(key));
		const resumed = first && draft !== null;
		const moved = seen.generation !== agreed;
		if (first || (moved && !joined && before?.paused !== "people")) agreed = seen.generation;
		const paused = resumed
			? ("draft" as const)
			: !first && moved && joined
				? ("people" as const)
				: (before?.paused ?? null);
		known = people;
		update({ ...rest, state, view: seen, unsent, paused });
		if (resumed) {
			const { composing, staged } = draft;
			answers.clear();
			for (const note of staged) if (note.answers) answers.set(note.id, note.answers);
			update({ answering: composing.answers });
			patch({
				composer: {
					noteId: composing.id,
					revision: 1,
					text: composing.body,
					anchor: composing.anchor,
				},
				notes: staged.map(({ anchor, body, digest, id }) => ({
					noteId: id,
					revision: 1,
					digest,
					state: "staged",
					text: body,
					anchor,
					jobId: null,
					createdAt: 0,
					updatedAt: 0,
				})),
			});
		}
		const arrived = new Set(seen.comments.map(({ id }) => id.slice(id.indexOf("/") + 1)));
		if (view()?.notes.some((note) => arrived.has(note.noteId)))
			patch(({ notes }) => ({ notes: notes.filter((note) => !arrived.has(note.noteId)) }));
		const { digest, url } = view() ? { ...view()?.place, url: view()?.url } : {};
		const pages = [seen.digest, ...seen.options.flatMap((option) => option.digest ?? [])];
		const current = digest && pages.includes(digest) ? digest : seen.digest;
		if (first || current !== digest || (url === null && before?.state === "offline"))
			await desk.show(current);
		if (first && seen.options.length > 0)
			patch(({ place: at }) => ({ place: { ...at, mode: "interact" }, panel: true }));
		if (first) void refresh().catch(() => undefined);
		desk.draw();
	};

	const follow = async (ticket: number) => {
		let after: number | undefined;
		let first = true;
		while (ticket === visit && !signal.aborted) {
			try {
				const followed = decodeFollowing(
					await query("shared.follow", { ...place(), ...(after === undefined ? {} : { after }) }),
				);
				if (ticket !== visit) return;
				after = followed.tick;
				await adopt(followed, first);
				if (followed.view) first = false;
				if (followed.state === "gone") return;
			} catch (error) {
				if (ticket !== visit) return;
				if (codeOf(error) === "not_found") {
					update({ state: "gone", view: null, live: [], pointers: [] });
					return patch({ url: null });
				}
				await new Promise((resolve) => win.setTimeout(resolve, RETRY_MS));
			}
		}
	};

	const submit = async () => {
		const data = view();
		const shared = data?.shared;
		if (!data || !shared || data.send !== "idle" || shared.sending) return;
		const notes = waitingNotes();
		if (notes.length === 0) return;
		const { digest } = data.place;
		const key = `hudson:shared-send:${desk.viewer}:${shared.review}:${notes.map((n) => `${n.noteId}@${n.revision}`).join(",")}`;
		const requestId = storage.get(key) ?? mintUuidv7Sync();
		storage.set(key, requestId);
		patch({ send: "sending", message: null, menu: "none" });
		try {
			const state = await act({
				op: "submit",
				review: shared.review,
				requestId,
				digest,
				words: "",
				comments: notes.map((note) => ({
					id: note.noteId,
					body: note.text,
					anchor: note.anchor,
					answers: answers.get(note.noteId) ?? null,
				})),
			});
			patch({ send: "idle" });
			if (state === "waiting") return update({ sending: true });
			storage.remove(key);
			const sent = new Set(notes.map((note) => note.noteId));
			patch(({ notes: all }) => ({
				notes: all.filter((note) => !sent.has(note.noteId)),
				message: `Sent to ${shared.role === "guest" ? shared.view?.owner.name : named(audience(shared))}`,
			}));
			await persist();
			desk.changed();
		} catch (error) {
			if (codeOf(error) === "conflict" || codeOf(error) === "invalid") storage.remove(key);
			patch({ send: "idle", message: wordsOf(error) });
		}
	};
	const apply = async () => {
		const shared = room();
		const seen = shared?.view;
		const picked = shared ? pickedIn(shared) : [];
		if (!shared?.scope || !seen || picked.length === 0 || view()?.send !== "idle") return;
		const chosen = picked.map(({ id, revision }) => ({ id, revision }));
		const key = `hudson:shared-apply:${desk.viewer}:${shared.review}:${chosen.map((c) => `${c.id}@${c.revision}`).join(",")}`;
		const requestId = storage.get(key) ?? mintUuidv7Sync();
		storage.set(key, requestId);
		patch({ send: "sending", message: null });
		try {
			await mutate(
				"shared.apply",
				{ ...place(), digest: seen.digest, comments: chosen, notes: [] },
				requestId,
			);
			storage.remove(key);
			desk.changed();
			desk.go(inboxHref("in_progress", `mission:${shared.scope}/${ulidFromUuid(requestId)}`), true);
		} catch (error) {
			if (codeOf(error) === "conflict" || codeOf(error) === "invalid") storage.remove(key);
			patch({ send: "idle", message: wordsOf(error) });
		}
	};
	const answer = async () => {
		const shared = room();
		if (!shared?.view || !shared.vote) return;
		const { option, words } = shared.vote;
		const { terms } = shared.view;
		if (shared.role === "owner") {
			if (option === null) return;
			await mutate("shared.choose", { ...place(), option, why: words, terms });
		} else await act({ op: "position", review: shared.review, terms, option, words });
		update({ vote: null });
	};

	const handle = async (name: string, value: string): Promise<void> => {
		const data = view();
		const shared = data?.shared;
		if (!data || !shared) return;
		const { review } = shared;
		try {
			switch (name) {
				case "shared-resume":
					agreed = shared.view?.generation ?? agreed;
					update({ paused: null });
					return beat();
				case "shared-quiet":
					return update({ quiet: !shared.quiet });
				case "shared-reply":
					update({ answering: shared.answering === value ? null : value });
					return desk.focus("composer");
				case "shared-resolve":
				case "shared-reopen":
					await act({
						op: "settle",
						review,
						comment: value,
						state: name === "shared-resolve" ? "resolved" : "submitted",
					});
					return;
				case "shared-withdraw":
					await act({ op: "withdraw", review, comment: value });
					return;
				case "shared-pick": {
					const now = pickedIn(shared).some(({ id }) => id === value);
					return update({ picks: { ...shared.picks, [value]: !now } });
				}
				case "shared-apply":
					return apply();
				case "shared-vote":
					return update({
						vote: { option: value === "" ? null : Number(value), words: shared.vote?.words ?? "" },
					});
				case "shared-vote-words":
					return update({ vote: { option: shared.vote?.option ?? null, words: value } });
				case "shared-answer":
					return await answer();
				case "shared-look":
					return await desk.show(value);
				case "shared-praise": {
					const text = "Looks good to me.";
					patch({ composer: { ...data.composer, text }, panel: true });
					speak({ ...data.composer, text });
					void persist();
					return desk.focus("composer");
				}
				case "shared-newer":
					await mutate("shared.move", { ...place(), digest: value, options: [] });
					return update({ newer: null });
				case "shared-close":
					await mutate("shared.close", place());
					desk.changed();
					return;
			}
		} catch (error) {
			patch({ message: wordsOf(error) });
		}
	};

	for (const [type, on] of [
		["compositionstart", true],
		["compositionend", false],
	] as const)
		doc.addEventListener(
			type,
			() => {
				typing = on;
				const data = view();
				if (!on && data?.shared) speak(data.composer);
			},
			{ signal, capture: true },
		);
	doc.addEventListener("visibilitychange", () => room()?.view && cover(), { signal });

	const refresh = async () => {
		const shared = room();
		if (!shared?.scope || !shared.view) return;
		const { digest } = shared.view;
		const { jobs } = decodeReview(await query("review.get", { source: shared.scope, digest }));
		const newer = jobs.find((job) => job.base === digest && job.state === "accepted")?.output;
		if (room()?.view?.digest === digest) update({ newer: newer ?? null });
	};

	return {
		handle,
		submit,
		refresh: () => refresh().catch(() => undefined),
		persist,
		enter: (review: string, scope: string | null) => {
			visit += 1;
			writer = desk.now();
			seq = 0;
			known = new Set();
			answers.clear();
			patch({ shared: enteringRoom(review, scope) });
			void follow(visit);
		},
		leave: () => {
			const data = view();
			if (data?.shared?.view) {
				gone(data.composer.noteId);
				for (const note of waitingNotes()) gone(note.noteId);
			}
			visit += 1;
			win.clearTimeout(coverTimer);
			win.clearTimeout(liveTimer);
			liveTimer = undefined;
		},
		wrote: (composer: ReviewComposer) => {
			if (typing || liveTimer !== undefined) return;
			const since = win.performance.now() - spoke;
			const speakNow = () => {
				liveTimer = undefined;
				spoke = win.performance.now();
				const now = view()?.composer;
				if (!typing && now) speak(now.noteId === composer.noteId ? now : composer);
			};
			if (since >= LIVE_MS) speakNow();
			else liveTimer = win.setTimeout(speakNow, LIVE_MS - since);
		},
		stage: (note: ReviewNote) => {
			win.clearTimeout(liveTimer);
			liveTimer = undefined;
			const answering = room()?.answering;
			if (answering) answers.set(note.noteId, answering);
			update({ answering: null });
			stand(note);
		},
		drop: gone,
		edit: (noteId: string) => update({ answering: answers.get(noteId) ?? null }),
		point: (at: NoteAnchor | null) => {
			const now = win.performance.now();
			const data = view();
			if (!data?.shared?.view?.open || (at !== null && now - pointed < POINT_MS)) return;
			pointed = now;
			void query("shared.point", {
				...place(),
				point: { generation: data.shared.view.generation, digest: data.place.digest, at },
			}).catch(() => undefined);
		},
	};
}
