import type { Artifact, NoteAnchor, ReviewJob, ReviewNote } from "@hudson/protocol/ssp/review";
import type { PreviewSpot } from "@hudson/shared/preview-bridge";
import type { SharedRoom, ShareSheet } from "../shared/model.ts";

export type ReviewDevice = NoteAnchor["viewport"];

export interface ReviewPlace {
	readonly source: string;
	readonly digest: string;
	readonly view: "side" | "full";
	readonly mode: "interact" | "comment";
	readonly against?: string;
	readonly route?: string;
}

export interface ReviewComposer {
	readonly noteId: string;
	readonly revision: number;
	readonly text: string;
	readonly anchor: NoteAnchor | null;
}

export interface ReviewViewData {
	readonly place: ReviewPlace;
	readonly status: "loading" | "ready" | "failed" | "unavailable";
	readonly artifact: Pick<Artifact, "digest" | "kind" | "name" | "title"> | null;
	readonly url: string | null;
	readonly before: { readonly digest: string; readonly url: string | null } | null;
	readonly names: readonly [string, string];
	readonly together: boolean;
	readonly versions: readonly Artifact[];
	readonly notes: readonly ReviewNote[];
	readonly jobs: readonly ReviewJob[];
	readonly team: string;
	readonly held: string | null;
	readonly device: ReviewDevice;
	readonly actual: boolean;
	readonly panel: boolean;
	readonly composer: ReviewComposer;
	readonly selected: string | null;
	readonly found: Readonly<Record<string, string | null>>;
	readonly route: string;
	readonly routes: readonly { readonly label: string; readonly route: string }[];
	readonly targets: readonly PreviewSpot[] | null;
	readonly menu: "none" | "routes" | "more" | "send";
	readonly send: "idle" | "sending" | "checking";
	readonly unfinished: boolean;
	readonly message: string | null;
	readonly shared: SharedRoom | null;
	readonly share: ShareSheet | null;
	readonly nowMs: number;
}

export interface ReviewEvent {
	readonly name: string;
	readonly value?: string;
}

export const DEVICES: Readonly<Record<ReviewDevice, readonly [number, number]>> = {
	desktop: [1440, 900],
	tablet: [768, 1024],
	phone: [390, 844],
};

const PARAM = "preview";

export const sharedPlace = (source: string) => {
	const [, review, scope] =
		/^shared:([0-9a-f-]{36})(?::((?:proj|acct)_[0-9A-Za-z]{26}))?$/u.exec(source) ?? [];
	return review === undefined ? null : { review, scope: scope ?? null };
};

export const encodeReview = (place: ReviewPlace): string => {
	const { against, digest, mode, route, source, view } = place;
	return [
		view,
		mode,
		digest,
		source,
		...(against || route ? [against ?? ""] : []),
		...(route ? [route] : []),
	].join("~");
};

export const decodeReview = (raw: string | undefined): ReviewPlace | null => {
	const [view, mode, digest = "", source = "", against = "", route = ""] = (raw ?? "").split("~");
	const known = /^[0-9a-f]{64}$/u.test(digest);
	return (known && /^(?:proj|acct|thr)_[0-9A-Za-z]{26}$/u.test(source)) ||
		((known || digest === "") && sharedPlace(source) !== null)
		? {
				source,
				digest,
				view: view === "side" ? "side" : "full",
				mode: mode === "comment" ? "comment" : "interact",
				...(/^[0-9a-f]{64}$/u.test(against) ? { against } : {}),
				...(route.startsWith("#") ? { route } : {}),
			}
		: null;
};

export const reviewHref = (href: string, place: ReviewPlace | null): string => {
	const url = new URL(href, "http://hudson.invalid");
	if (place === null) url.searchParams.delete(PARAM);
	else url.searchParams.set(PARAM, encodeReview(place));
	return `${url.pathname}${url.search}${url.hash}`;
};

export const staged = (notes: readonly ReviewNote[], digest: string) =>
	notes.filter((note) => note.state === "staged" && note.digest === digest);

export const earlier = (notes: readonly ReviewNote[], digest: string) =>
	notes.filter((note) => note.state === "staged" && note.digest !== digest);

export const returnedJob = ({ jobs, place }: ReviewViewData): ReviewJob | undefined =>
	jobs.find((job) => job.output === place.digest);

export const FRAME_KEY = { now: "review-now", before: "review-before" } as const;
