import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import type { NoteAnchor, ReviewNote } from "@hudson/protocol/ssp/review";
import { mintUuidv7Sync, ulidFromUuid } from "@hudson/shared/identity";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { DeviceStorage } from "../inbox/drafts.ts";
import { inboxHref } from "../inbox/model.ts";
import { sharedPins } from "../shared/pins.ts";
import { attachShared } from "../shared/session.ts";
import { alternativesIn, attachSheet } from "../shared/sheet.ts";
import type { HudsonAppController } from "../shell/types.ts";
import { attachAiming } from "./aiming.ts";
import { PREVIEW_NEWS, type PreviewNewsDetail, previewLink, STAGE_FITTED } from "./link.ts";
import {
	decodeReview,
	encodeReview,
	FRAME_KEY,
	type ReviewComposer,
	type ReviewDevice,
	type ReviewEvent,
	type ReviewPlace,
	type ReviewViewData,
	returnedJob,
	reviewHref,
	sharedPlace,
	staged,
} from "./model.ts";
import { anchorAt, drawAim, drawPins, type PinnedNote } from "./pins.ts";

type Review = SspResult<"review.get">;
const decodeReviewResult: (value: unknown) => Review = Schema.decodeUnknownSync(
	sspMethodTable["review.get"].result as Schema.Decoder<Review>,
);
const decodeNote: (value: unknown) => SspResult<"review.note"> = Schema.decodeUnknownSync(
	sspMethodTable["review.note"].result as Schema.Decoder<SspResult<"review.note">>,
);
const decodePreview = Schema.decodeUnknownSync(
	Schema.Struct({ url: Schema.NullOr(Schema.String) }),
);
const LocalDraft = Schema.fromJsonString(
	Schema.Struct({ noteId: Schema.String, revision: Schema.Int, text: Schema.String }),
);
const readLocal = Schema.decodeUnknownOption(LocalDraft);
const SAVE_MS = 400;
const CLOSE_MS = 150;
const NUDGE = 400;

const blank = (): ReviewComposer => ({
	noteId: mintUuidv7Sync(),
	revision: 0,
	text: "",
	anchor: null,
});

const opening = (place: ReviewPlace, nowMs: number): ReviewViewData => ({
	place,
	status: "loading",
	artifact: null,
	url: null,
	before: null,
	names: ["Before", "Now"],
	together: true,
	versions: [],
	notes: [],
	jobs: [],
	team: "my agents",
	held: null,
	device: "desktop",
	actual: false,
	panel: place.mode === "comment",
	composer: blank(),
	selected: null,
	found: {},
	route: "",
	routes: [],
	targets: null,
	menu: "none",
	send: "idle",
	unfinished: false,
	message: null,
	shared: null,
	share: null,
	nowMs,
});

interface ReviewHost {
	readonly win: Window;
	readonly doc: Document;
	readonly controller: HudsonAppController;
	readonly query: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly mutate: (
		method: string,
		params: Record<string, unknown>,
		requestId?: string,
	) => Promise<unknown>;
	readonly post: (path: string, body: unknown) => Promise<Response>;
	readonly storage: DeviceStorage;
	readonly viewer: string;
	readonly signal: AbortSignal;
	readonly now: () => number;
	readonly codeOf: (error: unknown) => string | undefined;
	readonly go: (href: string, replace?: boolean) => void;
	readonly back: () => void;
	readonly changed: () => void;
}

export function attachReview(host: ReviewHost) {
	const { controller, doc, mutate, query, signal, storage, win } = host;
	let generation = 0;
	let openedHere = false;
	let lastPlace: string | null = null;
	let saving: Promise<void> = Promise.resolve();
	let saveTimer: number | undefined;
	let opener: HTMLElement | null = null;

	const view = () => controller.getState().workspace.review;
	const patch = (
		change: Partial<ReviewViewData> | ((data: ReviewViewData) => Partial<ReviewViewData>),
	) => {
		if (signal.aborted) return;
		controller.updateWorkspace((prev) =>
			prev.review === null
				? prev
				: {
						...prev,
						review: {
							...prev.review,
							nowMs: host.now(),
							...(typeof change === "function" ? change(prev.review) : change),
						},
					},
		);
	};
	const href = () => controller.getState().history.current.parsed.href;
	const move = (place: ReviewPlace | null) => {
		const current = place !== null && place.digest === view()?.shared?.view?.digest;
		host.go(reviewHref(href(), current ? { ...place, digest: "" } : place), true);
	};
	const focus = (name: string): void => {
		win.requestAnimationFrame(() =>
			doc
				.querySelector<HTMLElement>(`[data-review-focus="${name}"]`)
				?.focus({ preventScroll: true }),
		);
	};

	const preview = async (source: string, digest: string) => {
		const response = await host.post("/room/preview", { source, digest });
		if (!response.ok) throw new Error(String(response.status));
		return decodePreview(await response.json()).url;
	};
	const draftKey = (digest: string) => `hudson:review-draft:${host.viewer}:${digest}`;
	const sendKey = (digest: string) => `hudson:review-send:${host.viewer}:${digest}`;
	const refreshReview = async () => {
		const { place } = view() ?? {};
		if (!place) return;
		const ticket = generation;
		const { source, digest } = place;
		const review = decodeReviewResult(await query("review.get", { source, digest }));
		if (ticket !== generation) return;
		patch({
			artifact: review.artifact,
			versions: review.versions,
			notes: review.notes.filter((note) => note.state !== "draft"),
			jobs: review.jobs,
			team: review.team,
			held: review.held,
		});
		void draw();
		return review;
	};
	const restore = (review: Review, digest: string): ReviewComposer => {
		const local = Option.getOrUndefined(readLocal(storage.get(draftKey(digest))));
		const held = review.notes.find((note) => note.state === "draft" && note.digest === digest);
		if (held)
			return {
				noteId: held.noteId,
				revision: held.revision,
				text: local?.noteId === held.noteId ? local.text : held.text,
				anchor: held.anchor,
			};
		const used = review.notes.some((note) => note.noteId === local?.noteId);
		return local && !used ? { ...local, revision: 0, anchor: null } : blank();
	};
	const show = async (digest: string) => {
		const { place, url: old } = rest();
		if (old !== null && place.digest === digest) return;
		const ticket = generation;
		patch({ place: { ...place, digest }, url: null, status: "loading" });
		const url = await preview(place.source, digest);
		if (ticket !== generation || view()?.place.digest !== digest) return;
		const seen = view()?.shared?.view;
		const title =
			seen?.options.find((option) => option.digest === digest)?.name ?? seen?.title ?? "Page";
		patch({
			status: "ready",
			url,
			artifact: { digest, name: title, title, kind: "page" },
		});
		if (old === null) focus("composer");
	};
	const open = async (place: ReviewPlace) => {
		const ticket = ++generation;
		if (view() === null) opener = doc.activeElement as HTMLElement | null;
		controller.updateWorkspace((prev) => ({ ...prev, review: opening(place, host.now()) }));
		const joined = sharedPlace(place.source);
		if (!place.source.startsWith("thr_") && joined?.scope !== null)
			void sheet.load().catch(() => undefined);
		if (joined) return shared.enter(joined.review, joined.scope);
		try {
			const [url, review] = await Promise.all([
				preview(place.source, place.digest),
				refreshReview(),
			]);
			if (ticket !== generation || review === undefined) return;
			const composer = restore(review, place.digest);
			const returned = review.jobs.some(
				(job) => job.output === place.digest && job.state === "returned",
			);
			const before = place.against
				? { digest: place.against, url: await preview(place.source, place.against) }
				: null;
			if (ticket !== generation) return;
			patch(({ panel }) => ({
				status: "ready",
				url,
				...(before ? { before, names: namesOf(before.digest, place.digest) } : {}),
				composer,
				panel: panel || composer.text !== "" || (returned && place.view === "full"),
			}));
			focus(place.mode === "comment" ? "composer" : "close");
		} catch (error) {
			if (ticket !== generation) return;
			const code = host.codeOf(error) ?? (error instanceof Error ? error.message : "");
			patch({ status: ["not_found", "404"].includes(code) ? "unavailable" : "failed" });
			focus("close");
		}
	};
	const namesOf = (left: string, right: string): readonly [string, string] => {
		const { brief, detail } = controller.getState().workspace.inbox;
		const compared = detail?.proposal?.view;
		const pictures = brief?.place?.pictures;
		const name = (digest: string) =>
			compared?.kind === "versions"
				? compared.versions.find((version) => version.digest === digest)?.name
				: pictures?.find((picture) => picture.digest === digest)?.label;
		return [name(left) ?? "First", name(right) ?? "Second"];
	};
	// invariant(mission-control-04): a page can add its own steps to the browser history. Closing the preview goes back once, and leaves by address if the page took that step for itself.
	const close = () => {
		if (!openedHere) return move(null);
		const closing = generation;
		host.back();
		win.setTimeout(() => {
			if (generation === closing && view() !== null) move(null);
		}, CLOSE_MS);
	};

	const rest = () => view() as ReviewViewData;
	const shared = attachShared({
		win,
		doc,
		signal,
		storage,
		viewer: host.viewer,
		view,
		patch,
		query,
		mutate,
		now: host.now,
		codeOf: host.codeOf,
		show,
		focus,
		draw: () => void draw(),
		go: host.go,
		changed: host.changed,
	});
	const sheet = attachSheet({
		win,
		view,
		patch,
		query,
		mutate,
		focus,
		changed: host.changed,
		alternatives: (digest) => alternativesIn(controller.getState().workspace.inbox.detail, digest),
		enter: (review, scope) =>
			host.go(
				reviewHref(href(), {
					source: `shared:${review}:${scope}`,
					digest: "",
					view: "full",
					mode: "comment",
				}),
				true,
			),
	});
	const pinned = (data: ReviewViewData): readonly PinnedNote[] => {
		const { composer, notes, place } = data;
		return [
			...notes.flatMap((note) =>
				note.anchor && note.digest === place.digest && note.noteId !== composer.noteId
					? [{ id: note.noteId, anchor: note.anchor }]
					: [],
			),
			...(composer.anchor ? [{ id: "composer", anchor: composer.anchor }] : []),
			...sharedPins(data),
			...(returnedJob(data)?.changes ?? []).flatMap((change) =>
				change.anchor ? [{ id: change.noteId, anchor: change.anchor }] : [],
			),
		];
	};
	let drawing = false;
	let again = false;
	const draw = async (): Promise<void> => {
		if (drawing) {
			again = true;
			return;
		}
		drawing = true;
		try {
			do {
				again = false;
				const data = view();
				if (!data) return;
				const found = await drawPins(doc, pinned(data), data.route);
				const before = JSON.stringify(data.found);
				if (JSON.stringify(found) !== before) patch({ found });
			} while (again);
		} finally {
			drawing = false;
		}
	};

	const remember = ({ noteId, revision, text }: ReviewComposer, digest: string) => {
		if (text === "") storage.remove(draftKey(digest));
		else storage.set(draftKey(digest), JSON.stringify({ noteId, revision, text }));
	};
	const writeNote = async (
		note: Pick<ReviewNote, "noteId" | "text" | "anchor"> & { readonly revision: number },
		state: "draft" | "staged" | "removed",
	) => {
		const { place } = rest();
		if (sharedPlace(place.source))
			return state === "removed"
				? null
				: {
						...note,
						revision: note.revision + 1,
						digest: place.digest,
						state,
						jobId: null,
						createdAt: host.now(),
						updatedAt: host.now(),
					};
		return decodeNote(
			await mutate("review.note", {
				source: place.source,
				digest: place.digest,
				noteId: note.noteId,
				expectedRevision: note.revision,
				state,
				text: note.text,
				anchor: note.anchor,
			}),
		).note;
	};
	// invariant(mission-control-05): saves of one note run in order, each naming the revision the last one produced, so a slow save can never overwrite newer words.
	const save = () => {
		win.clearTimeout(saveTimer);
		saveTimer = undefined;
		saving = saving.then(async () => {
			const data = view();
			if (data?.status !== "ready") return;
			const { composer, place } = data;
			const empty = composer.text.trim() === "" && composer.anchor === null;
			if (empty && composer.revision === 0) return;
			try {
				const note = await writeNote(composer, empty ? "removed" : "draft");
				patch((now) =>
					now.composer.noteId === composer.noteId
						? { composer: note ? { ...now.composer, revision: note.revision } : blank() }
						: {},
				);
				const now = view()?.composer;
				if (now?.noteId === composer.noteId && now.text === composer.text)
					storage.remove(draftKey(place.digest));
				if (data.shared) await shared.persist();
			} catch (error) {
				if (host.codeOf(error) !== "conflict") return;
				patch((now) =>
					now.composer.noteId === composer.noteId
						? { composer: { ...now.composer, noteId: mintUuidv7Sync(), revision: 0 } }
						: {},
				);
				await refreshReview();
			}
		});
		return saving;
	};
	const compose = (change: Partial<ReviewComposer>) => {
		const data = view();
		if (!data) return;
		const composer = { ...data.composer, ...change };
		patch({ composer, message: null, unfinished: false });
		if (data.shared) shared.wrote(composer);
		else remember(composer, data.place.digest);
		win.clearTimeout(saveTimer);
		saveTimer = win.setTimeout(() => void save(), SAVE_MS);
		void draw();
	};
	const addNote = async (): Promise<boolean> => {
		if (rest().composer.text.trim() === "") return false;
		await save();
		const { composer, place } = rest();
		try {
			const note = await writeNote(composer, "staged");
			storage.remove(draftKey(place.digest));
			patch(({ notes }) => ({
				notes: [
					...notes.filter((other) => other.noteId !== composer.noteId),
					...(note ? [note] : []),
				].sort((a, b) => a.createdAt - b.createdAt),
				composer: blank(),
				message: null,
				unfinished: false,
			}));
			if (note && view()?.shared) {
				shared.stage(note);
				await shared.persist();
			}
			void draw();
			focus("composer");
			return true;
		} catch {
			patch({ message: "That note isn’t saved yet. Your words are still here." });
			return false;
		}
	};

	const send = async () => {
		const data = rest();
		const { digest, source } = data.place;
		const notes = staged(data.notes, digest).map(({ noteId, revision }) => ({ noteId, revision }));
		if (notes.length === 0 || data.held !== null || data.send !== "idle") return;
		if (data.composer.text.trim() !== "") return patch({ unfinished: true, menu: "none" });
		if (data.shared) return shared.submit();
		if (!win.navigator.onLine)
			return patch({ message: "You’re offline. Your notes are kept. Nothing was sent." });
		const key = `${sendKey(digest)}:${notes.map((n) => `${n.noteId}@${n.revision}`).join(",")}`;
		const requestId = storage.get(key) ?? mintUuidv7Sync();
		storage.set(key, requestId);
		patch({ send: "sending", message: null, menu: "none" });
		const finish = () => {
			storage.remove(key);
			host.changed();
			if (source.startsWith("thr_")) {
				patch({ send: "idle", message: "Sent. The new version will appear in this conversation." });
				return void refreshReview();
			}
			openedHere = false;
			host.go(inboxHref("in_progress", `mission:${source}/${ulidFromUuid(requestId)}`), true);
		};
		try {
			await mutate("review.apply", { source, digest, notes }, requestId);
			finish();
		} catch (error) {
			const code = host.codeOf(error);
			if (code === "conflict" || code === "invalid") {
				storage.remove(key);
				patch({ send: "idle", message: error instanceof Error ? error.message : null });
				return void (await refreshReview());
			}
			patch({ send: "checking" });
			const review = await refreshReview().catch(() => undefined);
			if (review?.jobs.some((job) => job.jobId === requestId)) return finish();
			patch({
				send: "idle",
				message: review
					? "That didn’t go through. Your notes are still here."
					: "Hudson can’t confirm this yet. Try again when the connection returns.",
			});
		}
	};
	const resolve = async (verdict: "accepted" | "set_aside") => {
		const data = rest();
		const job = returnedJob(data);
		if (!job) return;
		try {
			await mutate("review.resolve", {
				source: job.source,
				jobId: job.jobId,
				output: job.output,
				verdict,
			});
			host.changed();
			await refreshReview();
			close();
		} catch (error) {
			patch({ message: error instanceof Error ? error.message : "That didn’t go through." });
			await refreshReview();
		}
	};

	const attach = (anchor: NoteAnchor) => {
		drawAim(doc, null);
		patch({ panel: true, targets: null });
		compose({ anchor });
		focus("composer");
	};
	const handle = async ({ name, value = "" }: ReviewEvent): Promise<void> => {
		if (name.startsWith("shared-")) return shared.handle(name, value);
		if (name.startsWith("share")) return sheet.handle(name, value);
		if (name === "open") {
			const place = decodeReview(value);
			if (!place) return;
			openedHere = true;
			return host.go(reviewHref(href(), place));
		}
		const data = view();
		if (!data) return;
		const { place } = data;
		switch (name) {
			case "close":
				return close();
			case "view":
				return move({ ...place, view: value === "side" ? "side" : "full" });
			case "mode":
				return move({
					...place,
					view: value === "comment" ? "full" : place.view,
					mode: value === "comment" ? "comment" : "interact",
				});
			case "version":
				return move({ ...place, digest: value });
			case "device":
				return patch({ device: value as ReviewDevice });
			case "actual":
				return patch({ actual: !data.actual, menu: "none" });
			case "menu":
				return patch({ menu: data.menu === value ? "none" : (value as ReviewViewData["menu"]) });
			case "panel":
				if (place.view === "side") return move({ ...place, view: "full", mode: "comment" });
				return patch({ panel: !data.panel });
			case "reload": {
				patch({ url: null, menu: "none" });
				return patch({ url: await preview(place.source, place.digest) });
			}
			case "retry":
				return open(place);
			case "route":
				await previewLink(FRAME_KEY.now)?.ask("route", { route: value });
				return patch({ menu: "none", route: value });
			case "text":
				return compose({ text: value });
			case "add":
				await addNote();
				return;
			case "drop":
				return compose({ anchor: null });
			case "aim": {
				if (data.targets) return patch({ targets: null });
				const targets = (await previewLink(FRAME_KEY.now)?.ask("targets")) ?? [];
				patch({ targets });
				return focus("target");
			}
			case "target": {
				const spot = data.targets?.[Number(value)];
				return spot ? attach(anchorAt(spot, data.route, data.device)) : undefined;
			}
			case "nudge": {
				const { anchor } = data.composer;
				if (!anchor) return;
				const step = {
					ArrowLeft: [-1, 0],
					ArrowRight: [1, 0],
					ArrowUp: [0, -1],
					ArrowDown: [0, 1],
				}[value] ?? [0, 0];
				const at = (now: number, by: number) => Math.min(10_000, Math.max(0, now + by * NUDGE));
				return compose({
					anchor: { ...anchor, x: at(anchor.x, step[0] ?? 0), y: at(anchor.y, step[1] ?? 0) },
				});
			}
			case "select": {
				patch({ selected: data.selected === value ? null : value });
				const anchor =
					sharedPins(data).find((pin) => pin.id === value)?.anchor ??
					data.notes.find((note) => note.noteId === value)?.anchor ??
					returnedJob(data)?.changes.find((change) => change.noteId === value)?.anchor;
				if (!anchor) return;
				const { label, target } = anchor;
				if (anchor.route !== data.route)
					await previewLink(FRAME_KEY.now)?.ask("route", { route: anchor.route });
				await previewLink(FRAME_KEY.before)?.ask("reveal", { label, target });
				await previewLink(FRAME_KEY.now)?.ask("reveal", { label, target });
				return draw();
			}
			case "edit": {
				const note = data.notes.find((candidate) => candidate.noteId === value);
				if (note?.state !== "staged") return;
				await save();
				if (data.shared) shared.edit(note.noteId);
				patch({
					...(data.shared
						? { notes: data.notes.filter((other) => other.noteId !== note.noteId) }
						: {}),
					composer: {
						noteId: note.noteId,
						revision: note.revision,
						text: note.text,
						anchor: note.anchor,
					},
				});
				return focus("composer");
			}
			case "remove":
			case "bring": {
				const note = data.notes.find((candidate) => candidate.noteId === value);
				if (!note) return;
				const next = await writeNote(note, name === "remove" ? "removed" : "staged");
				patch(({ notes }) => ({
					notes: notes.flatMap((other) =>
						other.noteId === note.noteId ? (next ? [next] : []) : [other],
					),
				}));
				if (data.shared) {
					if (next) shared.stage(next);
					else shared.drop(note.noteId);
					await shared.persist();
				}
				return draw();
			}
			case "send":
				return send();
			case "add-send":
				patch({ unfinished: false });
				return (await addNote()) ? send() : undefined;
			case "keep-editing":
				patch({ unfinished: false });
				return focus("composer");
			case "compare": {
				if (data.before) return patch({ before: null });
				const base = returnedJob(data)?.base;
				if (!base) return;
				patch({ before: { digest: base, url: null } });
				const url = await preview(place.source, base);
				return patch({ before: { digest: base, url } });
			}
			case "together":
				return patch({ together: !data.together });
			case "accept":
				return resolve("accepted");
			case "set-aside":
				return resolve("set_aside");
		}
	};
	const run = (event: ReviewEvent) =>
		void handle(event).catch(() =>
			patch({ message: "That didn’t go through. Nothing was changed." }),
		);

	const stepBack = () => {
		const data = view();
		if (!data) return;
		const { anchor, text } = data.composer;
		if (data.share?.open) return run({ name: "share" });
		if (data.menu !== "none" || data.targets) patch({ menu: "none", targets: null });
		else if (data.unfinished) patch({ unfinished: false });
		else if (anchor && text.trim() === "") compose({ anchor: null });
		else close();
	};
	const within = (event: Event, slot: string) =>
		(event.target as Element | null)?.closest?.(`[data-slot="${slot}"]`) ?? null;
	const listen = <E extends Event>(type: string, handler: (event: E) => void, capture = true) =>
		doc.addEventListener(type, handler as (event: Event) => void, { signal, capture });

	listen<KeyboardEvent>("keydown", (event) => {
		const data = view();
		if (!data || event.isComposing) return;
		const stop = () => {
			event.preventDefault();
			event.stopPropagation();
		};
		const target = event.target as HTMLElement | null;
		const typing = target?.matches?.("textarea,input,select") === true;
		if (event.key === "Escape") {
			if (data.place.view === "side" && target?.closest?.('[data-slot="inbox-reply"]')) return;
			stop();
			return stepBack();
		}
		const send = event.key === "Enter" && (event.metaKey || event.ctrlKey);
		if (within(event, "review-composer") && event.key === "Enter" && !event.shiftKey) {
			stop();
			return run({ name: send ? "send" : "add" });
		}
		if (within(event, "review-chip") && event.key.startsWith("Arrow")) {
			stop();
			return run({ name: "nudge", value: event.key });
		}
		if (data.place.view !== "full") return;
		if (send) {
			stop();
			return run({ name: "send" });
		}
		if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
		if (event.key.toLowerCase() === "r") {
			stop();
			patch({ panel: true });
			return focus("composer");
		}
		if (!target?.closest?.('[data-slot="review-root"]') && event.key !== "Tab") stop();
	});
	attachAiming({
		doc,
		win,
		signal,
		view,
		attach,
		point: (at) => shared.point(at),
		openPage: (digest) => {
			const { activeThreadId } = controller.getState().workspace;
			if (!activeThreadId) return false;
			const place = { source: activeThreadId, digest, view: "full", mode: "interact" } as const;
			run({ name: "open", value: encodeReview(place) });
			return true;
		},
	});
	listen<CustomEvent<PreviewNewsDetail>>(PREVIEW_NEWS, ({ detail: { key, news } }) => {
		const data = view();
		const other = key === FRAME_KEY.now ? FRAME_KEY.before : FRAME_KEY.now;
		if (data?.before && data.together) {
			if (news.event === "act") void previewLink(other)?.ask("act", { ...news.act });
			if (news.event === "route" && news.route !== data.route)
				void previewLink(other)?.ask("route", { route: news.route });
		}
		if (news.event === "act") return;
		if (news.event === "escape") return stepBack();
		if (key !== FRAME_KEY.now) return;
		if (news.event === "route") patch({ route: news.route });
		if (news.event === "ready") {
			patch({ route: news.route, routes: news.routes });
			const { place: { route } = {} } = data ?? {};
			if (route && route !== news.route) void previewLink(key)?.ask("route", { route });
		}
		void draw();
	});
	listen(STAGE_FITTED, () => void draw());

	const follow = () => {
		const place = decodeReview(controller.getState().history.current.parsed.rawSearch.preview);
		const now = place === null ? null : encodeReview(place);
		if (now === lastPlace) return;
		lastPlace = now;
		const data = view();
		if (place === null) {
			if (data === null) return;
			if (saveTimer !== undefined) void save();
			if (data.shared) shared.leave();
			generation += 1;
			void saving.then(() => {
				if (lastPlace !== null) return;
				controller.updateWorkspace((prev) => ({ ...prev, review: null }));
			});
			openedHere = false;
			const target = opener;
			opener = null;
			win.requestAnimationFrame(() => target?.isConnected && target.focus({ preventScroll: true }));
			return;
		}
		const digest = place.digest || (data?.place.source === place.source ? data.place.digest : "");
		if (data && data.place.source === place.source && data.place.digest === digest) {
			patch(({ panel }) => ({
				place: { ...place, digest },
				panel: panel || place.mode === "comment",
			}));
			if (place.mode === "comment" && data.place.mode !== "comment") focus("composer");
			return;
		}
		void open(place);
	};
	const unsubscribe = controller.subscribe(follow);
	signal.addEventListener("abort", unsubscribe, { once: true });
	win.addEventListener("pagehide", () => void save(), { signal });
	follow();

	return {
		handle: run,
		covering: () => view()?.place.view === "full",
		refresh: async () => {
			const data = view();
			if (data?.shared) await shared.refresh();
			else if (data?.status === "ready") await refreshReview();
		},
	};
}
