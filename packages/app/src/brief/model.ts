import { asSentence } from "@hudson/protocol/decision-view";
import { type Measure, measured, type PictureKind } from "@hudson/protocol/leading";
import type { Development, Place, RecapEntry, ShownPicture } from "@hudson/protocol/ssp/inbox";
import { encodeReview } from "../review/model.ts";
import type { OwnerForm } from "./forms.ts";

export interface BriefAddress {
	readonly scope: string;
	readonly placeId: string | null;
	readonly since: string | null;
	readonly focus: string | null;
}

export interface BriefView {
	readonly address: BriefAddress;
	readonly status: "loading" | "ready" | "failed" | "gone";
	readonly label: string;
	readonly basis: "interval" | "since_last_read" | "first_use";
	readonly zone: string;
	readonly date: string;
	readonly untilMs: number;
	readonly developments: readonly Development[];
	readonly entries: readonly RecapEntry[];
	readonly cursor: string | null;
	readonly place: Place | null;
	readonly expanded: readonly string[];
	readonly comparing: string | null;
	readonly owner: OwnerForm | null;
	readonly posters: Readonly<Record<string, string | null>>;
}

export const EVERYWHERE = "all";

export const openingBrief = (address: BriefAddress): BriefView => ({
	address,
	status: "loading",
	label: "",
	basis: "interval",
	zone: "UTC",
	date: "",
	untilMs: 0,
	developments: [],
	entries: [],
	cursor: null,
	place: null,
	expanded: address.focus === null ? [] : [address.focus],
	comparing: null,
	owner: null,
	posters: {},
});

export const readBriefAddress = (
	raw: Readonly<Record<string, string | undefined>>,
): BriefAddress | null =>
	raw.brief
		? {
				scope: raw.brief,
				placeId: raw.place ?? null,
				since: /^\d{4}-\d{2}-\d{2}$/u.test(raw.since ?? "") ? (raw.since ?? null) : null,
				focus: raw.focus ?? null,
			}
		: null;

export const briefHref = (address: Partial<BriefAddress> & Pick<BriefAddress, "scope">): string => {
	const params = new URLSearchParams({ brief: address.scope });
	if (address.placeId) params.set("place", address.placeId);
	if (address.since) params.set("since", address.since);
	if (address.focus) params.set("focus", address.focus);
	return `/needs-you?${params}`;
};

export const encodeBrief = ({ focus, placeId, scope, since }: BriefAddress): string =>
	["brief", scope, placeId ?? "", since ?? "", focus ?? ""].join("~");

export const decodeBrief = (from: string): BriefAddress | null => {
	const [kind, scope = "", placeId, since, ...focus] = from.split("~");
	return kind === "brief" && scope !== ""
		? {
				scope,
				placeId: placeId || null,
				since: since || null,
				focus: focus.join("~") || null,
			}
		: null;
};

export const PICTURE: Readonly<Record<PictureKind, string>> = {
	build: "Running version",
	frame: "Captured from a running version",
	walk: "Recording",
	sketch: "Sketch",
	generated: "Generated picture, not built yet",
};

export const pictureAddress = (picture: ShownPicture, against?: string): string | null =>
	picture.artifact === null
		? null
		: encodeReview({
				source: picture.artifact.source,
				digest: picture.digest,
				view: "full",
				mode: "interact",
				...(against ? { against } : {}),
				...(picture.at === undefined ? {} : { route: `#t=${picture.at}` }),
			});

export const said = ({ measure, text }: Pick<Development, "measure" | "text">): string =>
	measure ? asSentence(text, measured(measure as Measure)) : text;

export const nobodyTried = (entries: readonly Development[]): boolean =>
	entries.some(({ measure }) => measure?.who === "agents") &&
	!entries.some(({ kind, measure }) => kind === "gap" || measure?.who === "people");
