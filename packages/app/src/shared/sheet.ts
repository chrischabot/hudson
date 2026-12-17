import type { SharedOption } from "@hudson/protocol/shared-ops";
import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import type { SharedMe } from "@hudson/protocol/ssp/shared";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Schema from "effect/Schema";
import type { InboxDetail } from "../inbox/model.ts";
import { type ReviewViewData, sharedPlace } from "../review/model.ts";
import type { ShareSheet } from "./model.ts";
import type { SharedDesk } from "./session.ts";
import { named } from "./words.ts";

const decodeMe: (value: unknown) => SharedMe = Schema.decodeUnknownSync(
	sspMethodTable["shared.me"].result as Schema.Decoder<SharedMe>,
);
const decodeStarted: (value: unknown) => SspResult<"shared.start"> = Schema.decodeUnknownSync(
	sspMethodTable["shared.start"].result as Schema.Decoder<SspResult<"shared.start">>,
);

const closed = (me: SharedMe): ShareSheet => ({
	open: false,
	me,
	picked: [],
	note: "",
	adding: null,
	name: me.name,
	address: me.address,
	busy: false,
	copied: false,
	message: null,
});

export const present = ({ shared }: ReviewViewData): readonly string[] =>
	shared?.view?.people.map(({ key }) => key) ?? [];

interface Alternatives {
	readonly title: string;
	readonly options: readonly SharedOption[];
}
export const alternativesIn = (detail: InboxDetail | null, digest: string): Alternatives | null => {
	const compared = detail?.proposal?.view;
	return detail?.item &&
		compared?.kind === "versions" &&
		compared.versions.some((version) => version.digest === digest)
		? {
				title: detail.item.subject,
				options: compared.versions.map(({ digest: page, name }) => ({ name, digest: page })),
			}
		: null;
};

export function attachSheet(
	desk: Pick<SharedDesk, "win" | "view" | "patch" | "query" | "mutate" | "focus" | "changed"> & {
		readonly alternatives: (digest: string) => Alternatives | null;
		readonly enter: (review: string, scope: string) => void;
	},
) {
	const { mutate, patch, query, view, win } = desk;
	let request = mintUuidv7Sync();
	const at = () => {
		const source = view()?.place.source ?? "";
		return { scope: sharedPlace(source)?.scope ?? source };
	};
	const update = (change: Partial<ShareSheet>) => {
		request = mintUuidv7Sync();
		patch(({ share }) => (share ? { share: { ...share, message: null, ...change } } : {}));
	};
	const fail = (error: unknown) =>
		patch(({ share }) =>
			share
				? {
						share: {
							...share,
							busy: false,
							message:
								error instanceof Error && error.message ? error.message : "Nothing was sent.",
						},
					}
				: {},
		);
	const send = async () => {
		const data = view();
		const share = data?.share;
		if (!data || !share || share.busy) return;
		const { digest, source } = data.place;
		const names = (keys: readonly string[]) =>
			named(keys.flatMap((key) => share.me.people.find((one) => one.key === key)?.name ?? []));
		patch({ share: { ...share, busy: true, message: null } });
		const joined = sharedPlace(source);
		if (joined?.scope) {
			const now = present(data);
			const add = share.picked.filter((key) => !now.includes(key));
			const remove = now.filter((key) => !share.picked.includes(key));
			await mutate("shared.people", { ...joined, add, remove });
			desk.changed();
			return patch({ share: closed(share.me) });
		}
		if (share.picked.length === 0) return patch({ share: { ...share, busy: false } });
		const compared = desk.alternatives(digest);
		const { review } = decodeStarted(
			await mutate(
				"shared.start",
				{
					scope: source,
					digest,
					question: share.note.trim() || "What do you think?",
					options: compared?.options ?? [],
					...(compared ? { title: compared.title } : {}),
					people: share.picked,
				},
				request,
			),
		);
		patch({ share: closed(share.me), message: `Sent to ${names(share.picked)}` });
		desk.changed();
		desk.enter(review, source);
	};
	return {
		load: async () => {
			const me = decodeMe(await query("shared.me", at()));
			patch({ share: me.enabled ? closed(me) : null });
		},
		handle: async (name: string, value: string): Promise<void> => {
			const data = view();
			const share = data?.share;
			if (!data || !share) return;
			try {
				switch (name) {
					case "share":
						if (share.open) return patch({ share: closed(share.me) });
						update({ open: true, picked: present(data) });
						return desk.focus("share");
					case "share-pick":
						return update({
							picked: share.picked.includes(value)
								? share.picked.filter((key) => key !== value)
								: [...share.picked, value],
						});
					case "share-note":
						return update({ note: value });
					case "share-name":
						return update({ name: value });
					case "share-address":
						return update({ address: value });
					case "share-add":
						update({ adding: share.adding === null ? "" : null });
						return desk.focus("card");
					case "share-card":
						return update({ adding: value });
					case "share-introduce": {
						if (share.name.trim() === "" || share.address.trim() === "") return;
						const me = decodeMe(
							await mutate("shared.introduce", {
								...at(),
								name: share.name.trim(),
								address: share.address.trim(),
							}),
						);
						return update({ me });
					}
					case "share-meet": {
						const known = new Set(share.me.people.map(({ key }) => key));
						const me = decodeMe(
							await mutate("shared.meet", { ...at(), card: share.adding?.trim() }),
						);
						const fresh = me.people.filter(({ key }) => !known.has(key)).map(({ key }) => key);
						return update({ me, adding: null, picked: [...share.picked, ...fresh] });
					}
					case "share-copy":
						await win.navigator.clipboard.writeText(share.me.card ?? "");
						return update({ copied: true });
					case "share-send":
						return await send();
				}
			} catch (error) {
				fail(error);
			}
		},
	};
}
