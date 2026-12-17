import type { Mark, Sitting } from "@hudson/protocol/ssp/studio";
import type { PreviewSpot } from "@hudson/shared/preview-bridge";

interface NoteDraft {
	readonly on: string;
	readonly detail: string;
	readonly spot: { readonly x: number; readonly y: number } | null;
	readonly text: string;
}

export interface BoardView {
	readonly threadId: string;
	readonly sitting: Sitting;
	readonly tool: "look" | "draw" | "note";
	readonly draft: NoteDraft | null;
	readonly details: readonly PreviewSpot[];
	readonly adding: boolean;
	readonly allowing: boolean;
	readonly posters: Readonly<Record<string, string | null>>;
	readonly message: string | null;
}

export const SHARE = 10_000;
export const frameKey = (markId: string): string => `board-${markId}`;

type Of<Kind extends Mark["body"]["kind"]> = Mark & {
	readonly body: Extract<Mark["body"], { readonly kind: Kind }>;
};
const isKind =
	<Kind extends Mark["body"]["kind"]>(kind: Kind) =>
	(mark: Mark): mark is Of<Kind> =>
		mark.body.kind === kind;
export type PictureMark = Of<"picture">;
export const picturesOn = ({ marks }: Sitting): readonly PictureMark[] =>
	marks.filter(isKind("picture"));
export const notesOn = ({ marks }: Sitting, on: string | null) =>
	marks.filter(isKind("note")).filter(({ body }) => body.on === on);
export const linesOn = ({ marks }: Sitting, on: string) =>
	marks.filter(isKind("line")).filter(({ body }) => body.on === on);

export const pathOf = (points: readonly (readonly [number, number])[]): string =>
	points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x} ${y}`).join(" ");
