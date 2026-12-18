import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import * as Schema from "effect/Schema";
import type { DraftDesk } from "../inbox/drafts.ts";
import type { InboxEvent, InboxViewData } from "../inbox/model.ts";
import { canSend, editForm, emptyForm, formCall, heldForm, openForm } from "./forms.ts";
import {
	type BriefAddress,
	type BriefView,
	briefHref,
	EVERYWHERE,
	encodeBrief,
	openingBrief,
	pictureAddress,
} from "./model.ts";

const decodeRecap: (value: unknown) => SspResult<"inbox.recap"> = Schema.decodeUnknownSync(
	sspMethodTable["inbox.recap"].result as Schema.Decoder<SspResult<"inbox.recap">>,
);
const decodePlace: (value: unknown) => SspResult<"inbox.place"> = Schema.decodeUnknownSync(
	sspMethodTable["inbox.place"].result as Schema.Decoder<SspResult<"inbox.place">>,
);
const decodePoster = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.NullOr(Schema.String) }));
const decodeOpened = Schema.decodeUnknownSync(Schema.Struct({ threadId: Schema.String }));
const PAGE = 30;
const KEPT = 24;

const dateIn = (zone: string, ms: number) =>
	new Intl.DateTimeFormat("en-CA", { timeZone: zone, dateStyle: "short" }).format(ms);

interface Kept {
	readonly view: BriefView;
	readonly top: number;
	readonly focus: string | null;
}

export function attachBrief(host: {
	readonly win: Window;
	readonly doc: Document;
	readonly view: () => InboxViewData;
	readonly patch: (change: Partial<InboxViewData>) => void;
	readonly query: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly mutate: (
		method: string,
		params: Record<string, unknown>,
		requestId?: string,
	) => Promise<unknown>;
	readonly drafts: DraftDesk;
	readonly now: () => number;
	readonly mint: () => string;
	readonly refusal: (error: unknown) => string | undefined;
	readonly post: (path: string, body: unknown) => Promise<Response>;
	readonly navigate: (href: string) => void;
	readonly leaveFor: (href: string) => void;
	readonly review: (address: string) => void;
}) {
	const { doc, win } = host;
	const kept = new Map<string, Kept>();
	let shown: string | null = null;
	let ticket = 0;
	let focusRequest = 0;

	const screen = () => doc.querySelector<HTMLElement>('[data-slot="inbox-screen"]');
	const focused = () =>
		doc.activeElement?.closest<HTMLElement>("[data-brief-id]")?.dataset.briefId ?? null;
	const patchBrief = (change: Partial<BriefView>) => {
		const { brief } = host.view();
		if (brief !== null) host.patch({ brief: { ...brief, ...change } });
	};
	// invariant(mission-control-17): every level of the brief keeps its own scroll position, open entries and focus. Going down to one place and back returns to the same line.
	const keep = () => {
		const { brief } = host.view();
		if (shown === null || brief === null || brief.status !== "ready") return;
		kept.delete(shown);
		kept.set(shown, { view: brief, top: screen()?.scrollTop ?? 0, focus: focused() });
		const oldest = kept.keys().next().value;
		if (kept.size > KEPT && oldest !== undefined) kept.delete(oldest);
	};
	const settle = (top: number | null, focus: string | null) => {
		const request = ++focusRequest;
		const previous = doc.activeElement;
		win.requestAnimationFrame(() =>
			win.requestAnimationFrame(() => {
				if (request !== focusRequest) return;
				if (doc.activeElement !== previous && doc.activeElement !== doc.body) return;
				const target =
					focus === null
						? null
						: doc.querySelector<HTMLElement>(`[data-brief-id="${CSS.escape(focus)}"]`);
				if (top !== null) screen()?.scrollTo({ top });
				else target?.scrollIntoView({ block: "center" });
				(target ?? doc.querySelector<HTMLElement>('[data-brief-id="title"]'))?.focus({
					preventScroll: true,
				});
			}),
		);
	};

	const draftId = (placeId: string) => `place:${placeId}`;
	const writeForm = (brief: BriefView, owner: BriefView["owner"]) => {
		if (brief.place)
			host.drafts.write(draftId(brief.place.placeId), {
				text: owner === null ? "" : JSON.stringify(owner.form),
			});
		patchBrief({ owner });
	};
	// invariant(mission-control-17): sending again after a lost reply repeats the same request, so the team never receives the same change twice.
	const send = async (brief: BriefView) => {
		const { owner, place } = brief;
		if (!owner || !place || owner.sending || !canSend(place, owner.form)) return;
		const requestId = owner.requestId ?? host.mint();
		const { method, params, sent } = formCall(place, owner.form, host.now());
		patchBrief({ owner: { ...owner, requestId, sending: true, message: null } });
		try {
			await host.mutate(method, params, requestId);
		} catch (error) {
			const message = host.refusal(error) ?? "That didn’t go through. Try again.";
			return patchBrief({ owner: { ...owner, requestId, message } });
		}
		writeForm(brief, null);
		host.patch({ announcement: sent });
		await load(brief.address);
		settle(null, owner.form.kind);
	};

	const read = async ({ placeId, scope, since }: BriefAddress): Promise<Partial<BriefView>> => {
		if (placeId !== null) {
			const { draft, place } = decodePlace(await host.query("inbox.place", { scope, placeId }));
			if (place === null) return { status: "gone", place };
			const { brief } = host.view();
			const local = host.drafts.local(draftId(placeId));
			const kind = brief?.address.focus ?? "";
			const asked = kind === "direct" || kind === "follow" ? emptyForm(kind, place) : null;
			const owner =
				brief?.owner ??
				heldForm(local && !local.synced ? local.text : draft?.text) ??
				(asked && brief?.status === "loading" ? openForm(asked) : null);
			return { status: "ready", place, owner, developments: place.developments };
		}
		const page = decodeRecap(
			await host.query("inbox.recap", {
				...(scope === EVERYWHERE ? {} : { scope }),
				...(since ? { since: { date: since } } : {}),
				limit: PAGE,
			}),
		);
		return {
			status: "ready",
			label: page.label,
			basis: page.basis,
			zone: page.zone,
			date: dateIn(page.zone, page.sinceMs),
			untilMs: page.untilMs,
			developments: page.developments,
			entries: page.entries,
			cursor: page.nextCursor ?? null,
		};
	};
	const load = async (address: BriefAddress) => {
		const mine = ++ticket;
		const change = await read(address).catch(() => ({ status: "failed" as const }));
		if (mine !== ticket) return false;
		if (change.status === "failed" && host.view().brief?.status === "ready") return false;
		patchBrief(change);
		void pictures(mine);
		return true;
	};
	const pictures = async (mine: number) => {
		for (const { artifact, digest } of host.view().brief?.place?.pictures ?? []) {
			if (artifact === null || host.view().brief?.posters[digest]) continue;
			const url = await host
				.post("/room/preview", { source: artifact.source, digest })
				.then(async (response) => decodePoster(await response.json()).url)
				.catch(() => null);
			if (mine !== ticket) return;
			patchBrief({ posters: { ...host.view().brief?.posters, [digest]: url } });
		}
	};
	const follow = (address: BriefAddress | null) => {
		const next = address === null ? null : briefHref(address);
		if (next === shown) return;
		focusRequest += 1;
		keep();
		shown = next;
		if (address === null) {
			ticket += 1;
			return host.patch({ brief: null });
		}
		const before = kept.get(next ?? "");
		host.patch({ brief: before ? { ...before.view, posters: {} } : openingBrief(address) });
		if (before) settle(before.top, before.focus);
		void load(address).then((loaded) => {
			if (loaded && !before) settle(address.focus === null ? 0 : null, address.focus);
		});
	};

	const handle = async (event: InboxEvent): Promise<void> => {
		const { brief } = host.view();
		const { id = "", value = "" } = event;
		if (id === "go") return host.navigate(value);
		if (brief === null) return;
		const { address, cursor, expanded } = brief;
		const leave = (threadId: string) =>
			host.leaveFor(
				`/t/${encodeURIComponent(threadId)}?from=${encodeURIComponent(encodeBrief({ ...address, focus: focused() }))}`,
			);
		switch (id) {
			case "since":
				return host.navigate(briefHref({ ...address, since: value || null, focus: null }));
			case "expand":
				return patchBrief({
					expanded: expanded.includes(value)
						? expanded.filter((entry) => entry !== value)
						: [...expanded, value],
				});
			case "retry":
				patchBrief({ status: "loading" });
				await load(address);
				return;
			case "compare": {
				const { comparing, place } = brief;
				if (comparing === null || comparing === value)
					return patchBrief({ comparing: comparing === null ? value : null });
				const picture = place?.pictures.find(({ digest }) => digest === value);
				const opened = picture && pictureAddress(picture, comparing);
				patchBrief({ comparing: null });
				return opened ? host.review(opened) : undefined;
			}
			case "form": {
				const form = brief.place && emptyForm(value, brief.place);
				if (!form) return;
				writeForm(brief, openForm(form));
				return void settle(null, value);
			}
			case "write": {
				if (!brief.owner) return;
				const cut = value.indexOf("=");
				const form = editForm(brief.owner.form, value.slice(0, cut), value.slice(cut + 1));
				return writeForm(brief, openForm(form));
			}
			case "cancel": {
				const kind = brief.owner?.form.kind ?? null;
				writeForm(brief, null);
				return void settle(null, kind);
			}
			case "send":
				return send(brief);
			case "sit": {
				if (address.placeId === null) return;
				const { threadId } = decodeOpened(
					await host.mutate("studio.open", {
						scope: address.scope,
						placeId: address.placeId,
						who: value,
					}),
				);
				return leave(threadId);
			}
			case "talk":
				return leave(value);
			case "more": {
				if (cursor === null) return;
				const page = decodeRecap(
					await host.query("inbox.recap", {
						...(address.scope === EVERYWHERE ? {} : { scope: address.scope }),
						...(address.since ? { since: { date: address.since } } : {}),
						limit: PAGE,
						cursor,
					}),
				);
				return patchBrief({
					entries: [...brief.entries, ...page.entries],
					cursor: page.nextCursor ?? null,
				});
			}
			case "read":
				await host.mutate("inbox.read", {
					...(address.scope === EVERYWHERE ? {} : { scope: address.scope }),
					through: brief.untilMs,
				});
				kept.clear();
				host.navigate("/needs-you");
				return host.patch({ announcement: "Marked as read." });
		}
	};
	return {
		follow,
		handle,
		refresh: async () => {
			const { brief } = host.view();
			if (brief?.status === "ready") await load(brief.address);
		},
	};
}
